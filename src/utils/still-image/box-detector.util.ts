import { Logger } from 'winston';
import sharp from 'sharp';

import { DetectionBox, RgbFrame } from './detection.interface';
import { loadOnnxModel, OnnxModel } from './onnx-model.util';

/** Face or person detection with a YOLO export: input [1, 3, H, W] RGB 0 to 1, output [1, 5, N] as cx, cy, w, h, score. */
export class BoxDetector {
  private static readonly LONG_SIDE = 320;
  private static readonly STRIDE = 32;
  private static readonly NMS_IOU = 0.5;

  private constructor(private readonly model: OnnxModel, private readonly minScore: number) { }

  static async create(modelFile: string, minScore: number, threads: number, logger?: Logger): Promise<BoxDetector | null> {
    const model = await loadOnnxModel(modelFile, threads, logger);
    return model ? new BoxDetector(model, minScore) : null;
  }

  async detect(frame: RgbFrame): Promise<DetectionBox[]> {
    const scale = BoxDetector.LONG_SIDE / Math.max(frame.width, frame.height);
    const width = Math.round(frame.width * scale);
    const height = Math.round(frame.height * scale);
    // The axes are dynamic, so pad to the next multiple of the stride instead of a square
    const inputWidth = Math.ceil(width / BoxDetector.STRIDE) * BoxDetector.STRIDE;
    const inputHeight = Math.ceil(height / BoxDetector.STRIDE) * BoxDetector.STRIDE;
    const raw = await sharp(frame.data, { raw: { width: frame.width, height: frame.height, channels: 3 } })
      .resize(width, height)
      .extend({ right: inputWidth - width, bottom: inputHeight - height, background: '#000' })
      .removeAlpha().raw().toBuffer();
    const plane = inputWidth * inputHeight;
    const input = new Float32Array(3 * plane);
    for (let i = 0; i < plane; i++) {
      input[i] = raw[i * 3] / 255;
      input[plane + i] = raw[i * 3 + 1] / 255;
      input[2 * plane + i] = raw[i * 3 + 2] / 255;
    }
    const { ort, session } = this.model;
    const output = await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, inputHeight, inputWidth]) });
    const tensor = output[session.outputNames[0]];
    const anchors = tensor.dims[2];
    const data = tensor.data as Float32Array;
    const boxes: DetectionBox[] = [];
    for (let i = 0; i < anchors; i++) {
      const score = data[4 * anchors + i];
      if (score < this.minScore)
        continue;
      const w = data[2 * anchors + i];
      const h = data[3 * anchors + i];
      boxes.push({ x: (data[i] - w / 2) / scale, y: (data[anchors + i] - h / 2) / scale, w: w / scale, h: h / scale, score });
    }
    return BoxDetector.suppress(boxes);
  }

  release() {
    return this.model.session.release();
  }

  private static suppress(boxes: DetectionBox[]) {
    boxes.sort((a, b) => b.score - a.score);
    const kept: DetectionBox[] = [];
    for (const box of boxes) {
      if (kept.every(k => BoxDetector.overlap(box, k) < BoxDetector.NMS_IOU))
        kept.push(box);
    }
    return kept;
  }

  private static overlap(a: DetectionBox, b: DetectionBox) {
    const x = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
    const y = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
    return (x * y) / (a.w * a.h + b.w * b.h - x * y);
  }
}
