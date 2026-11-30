/** A detected box in frame pixels. */
export interface DetectionBox {
  x: number;
  y: number;
  w: number;
  h: number;
  score: number;
}

/** A decoded frame, RGB, 3 bytes per pixel. */
export interface RgbFrame {
  data: Buffer;
  width: number;
  height: number;
}
