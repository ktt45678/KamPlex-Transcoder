import { Logger } from 'winston';
import sharp from 'sharp';

import { DetectionBox, RgbFrame } from './detection.interface';
import { loadOnnxModel, OnnxModel } from './onnx-model.util';

/** Text regions with the PP-OCR DB detection model, as bounding boxes of the probability map regions. */
export class TextDetector {
  private static readonly INPUT_WIDTH = 640;
  private static readonly STRIDE = 32;
  private static readonly MAP_THRESHOLD = 0.3;
  private static readonly MIN_AREA = 30;
  private static readonly MIN_MEAN = 0.5;
  private static readonly MEAN = [0.485, 0.456, 0.406];
  private static readonly STD = [0.229, 0.224, 0.225];

  private constructor(private readonly model: OnnxModel) { }

  static async create(modelFile: string, threads: number, logger?: Logger): Promise<TextDetector | null> {
    const model = await loadOnnxModel(modelFile, threads, logger);
    return model ? new TextDetector(model) : null;
  }

  async detect(frame: RgbFrame): Promise<DetectionBox[]> {
    const w = TextDetector.INPUT_WIDTH;
    const h = Math.max(TextDetector.STRIDE, Math.round(frame.height * w / frame.width / TextDetector.STRIDE) * TextDetector.STRIDE);
    const raw = await sharp(frame.data, { raw: { width: frame.width, height: frame.height, channels: 3 } })
      .resize(w, h, { fit: 'fill' }).removeAlpha().raw().toBuffer();
    const plane = w * h;
    const input = new Float32Array(3 * plane);
    // BGR order, RGB input gives many false boxes
    for (let i = 0; i < plane; i++) {
      for (let c = 0; c < 3; c++)
        input[c * plane + i] = (raw[i * 3 + 2 - c] / 255 - TextDetector.MEAN[c]) / TextDetector.STD[c];
    }
    const { ort, session } = this.model;
    const output = await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, h, w]) });
    const map = output[session.outputNames[0]].data as Float32Array;
    return TextDetector.regions(map, w, h).map(b => {
      const sx = frame.width / w;
      const sy = frame.height / h;
      return { x: b.x * sx, y: b.y * sy, w: b.w * sx, h: b.h * sy, score: b.score };
    });
  }

  release() {
    return this.model.session.release();
  }

  // 4-connected regions above the threshold, as boxes in map pixels
  private static regions(map: Float32Array, w: number, h: number) {
    const plane = w * h;
    const seen = new Uint8Array(plane);
    const boxes: DetectionBox[] = [];
    for (let start = 0; start < plane; start++) {
      if (seen[start] || map[start] < TextDetector.MAP_THRESHOLD)
        continue;
      let minX = w;
      let maxX = 0;
      let minY = h;
      let maxY = 0;
      let area = 0;
      let sum = 0;
      const stack = [start];
      seen[start] = 1;
      while (stack.length) {
        const p = stack.pop();
        const x = p % w;
        const y = (p - x) / w;
        area++;
        sum += map[p];
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
        const next = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, p - w, p + w];
        for (const q of next) {
          if (q < 0 || q >= plane || seen[q] || map[q] < TextDetector.MAP_THRESHOLD)
            continue;
          seen[q] = 1;
          stack.push(q);
        }
      }
      if (area < TextDetector.MIN_AREA || sum / area < TextDetector.MIN_MEAN)
        continue;
      boxes.push({ x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1, score: sum / area });
    }
    return boxes;
  }
}
