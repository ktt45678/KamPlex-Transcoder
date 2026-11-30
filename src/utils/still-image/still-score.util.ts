import { DetectionBox } from './detection.interface';

const CLOSE_UP_SHARE = 0.08;
const FADE_MIN_SPAN = 0.06;
const FADE_BLEND_LIMIT = 0.3;

function share(box: DetectionBox, width: number, height: number) {
  return (box.w * box.h) / (width * height);
}

function visibleShare(box: DetectionBox, width: number, height: number) {
  const w = Math.min(width, box.x + box.w) - Math.max(0, box.x);
  const h = Math.min(height, box.y + box.h) - Math.max(0, box.y);
  return Math.max(0, w * h) / (box.w * box.h);
}

/** 0 to 1: how well the best face works as the subject of a still. */
export function faceScore(faces: DetectionBox[], width: number, height: number) {
  let best = 0;
  for (const face of faces) {
    const s = share(face, width, height);
    let size = 1;
    if (s >= 0.25)
      size = Math.max(0.3, 1 - (s - 0.25) / 0.4);
    else if (s < 0.02)
      size = Math.max(0, (s - 0.003) / 0.017);
    const centreX = (face.x + face.w / 2) / width;
    const centre = 1 - 0.4 * Math.min(1, Math.abs(centreX - 0.5) / 0.5);
    best = Math.max(best, Math.min(1, face.score / 0.7) * size * visibleShare(face, width, height) * centre);
  }
  return best;
}

/** 0 to 1: a clearly visible figure, for frames without a readable face. */
export function personScore(persons: DetectionBox[], width: number, height: number) {
  let best = 0;
  for (const person of persons) {
    const s = share(person, width, height);
    const tall = Math.min(1, (person.h / height) / 0.35);
    const size = s > 0.6 ? 0.4 : Math.min(1, s / 0.04);
    best = Math.max(best, Math.min(1, person.score / 0.75) * tall * size * visibleShare(person, width, height));
  }
  return best;
}

export function isCloseUp(faces: DetectionBox[], width: number, height: number) {
  return faces.some(face => share(face, width, height) >= CLOSE_UP_SHARE);
}

/** 0 to 1: how much of the frame is line shaped text, such as credits, title cards and subtitles. */
export function textPenalty(boxes: DetectionBox[], width: number, height: number) {
  let area = 0;
  let lines = 0;
  for (const box of boxes) {
    // Small in-world text and stray squarish boxes do not count
    const ratio = box.w / box.h;
    if (ratio < 2.5 && ratio > 0.4)
      continue;
    area += share(box, width, height);
    lines++;
  }
  const byArea = Math.min(1, Math.max(0, (area - 0.01) / 0.03));
  const byLines = Math.min(1, Math.max(0, (lines - 1) / 3));
  return Math.max(byArea, byLines);
}

/** Mean absolute difference of two grey thumbnails, 0 to 1. */
export function greyDiff(a: Buffer, b: Buffer) {
  let diff = 0;
  for (let p = 0; p < a.length; p++)
    diff += Math.abs(a[p] - b[p]);
  return diff / a.length / 255;
}

/** A frame in a slow cross-fade sits near the average of the frames before and after it, while those two differ. */
export function isCrossFade(frame: Buffer, before: Buffer, after: Buffer) {
  const span = greyDiff(before, after);
  if (span < FADE_MIN_SPAN)
    return false;
  let blend = 0;
  for (let p = 0; p < frame.length; p++)
    blend += Math.abs(frame[p] - (before[p] + after[p]) / 2);
  blend /= frame.length * 255;
  const nearest = Math.min(greyDiff(frame, before), greyDiff(frame, after));
  return blend <= FADE_BLEND_LIMIT * span && nearest >= FADE_BLEND_LIMIT * span;
}

/** 0 to 1: brightness against the film's own range, full at `full` and above, 0 at `low` and below. */
export function relativeExposure(mean: number, low: number, full: number) {
  const bright = mean > 0.75 ? Math.max(0, 1 - (mean - 0.75) / 0.15) : 1;
  if (mean >= full || full <= low)
    return bright;
  return Math.max(0, (mean - low) / (full - low)) * bright;
}
