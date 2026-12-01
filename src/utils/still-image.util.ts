import { Logger } from 'winston';
import sharp from 'sharp';
import path from 'path';

import { ffmpegHelper, spawnUnshelled } from './ffmpeg-helper.util';
import { hdrTonemapFilters, HDRTonemapSource } from './hdr-tonemap.util';
import { HDRTransfer } from './mediainfo.util';
import { BoxDetector } from './still-image/box-detector.util';
import { TextDetector } from './still-image/text-detector.util';
import { DetectionBox, RgbFrame } from './still-image/detection.interface';
import { faceScore, greyDiff, isCloseUp, isCrossFade, personScore, relativeExposure, textPenalty } from './still-image/still-score.util';

export const STILL_IMAGE_PROGRESS_COUNT = 10;
export const STILL_IMAGE_MAIN_HEIGHT = 720;
export const STILL_IMAGE_PROGRESS_WIDTH = 480;

const EDGE = 0.05;
const MAIN_RANGE_END = 0.4;
const WEAK_SCORE = 0.3;
const STATS_BATCH = 8;
const DARK_FLOOR = 0.08;
const DARK_PART_MIN_FRAMES = 20;
const STEADY_MIN = 0.5;
const CANDIDATE_MIN_DIFF = 0.04;
const NEAR_COPY_DIFF = 0.06;
const FADE_GAP = 2;
const FACE_MIN_SCORE = 0.4;
const PERSON_MIN_SCORE = 0.5;
const AVIF_QUALITY = 58;
const AVIF_EFFORT = 6;

export interface StillImagePicks {
  main: number;
  progress: number[];
  /** Frames that went through the face and person models. */
  modelFrames: number;
  textChecks: number;
}

export interface StillImageDetectors {
  face: BoxDetector | null;
  person: BoxDetector | null;
  text: TextDetector | null;
}

export interface StillImageModelFiles {
  face: string;
  person: string;
  text: string;
}

export interface ExtractStillImageOptions {
  source: string;
  time: number;
  /** Fixed width, or fixed height when width is not set. */
  width?: number;
  height?: number;
  isHDR: boolean;
  hdrSource?: HDRTonemapSource;
  ffmpegDir: string;
  useURLInput: boolean;
}

interface FrameStats {
  time: number;
  mean: number;
  stdev: number;
  entropy: number;
  sharpness: number;
  colorful: number;
  grey: Buffer;
}

interface ScoredFrame extends FrameStats {
  steady: number;
  usable: boolean;
  base: number;
  exposure: number;
  fade: boolean;
}

interface Pick {
  frame: ScoredFrame;
  score: number;
}

export async function createStillImageDetectors(files: StillImageModelFiles, threads: number, logger?: Logger): Promise<StillImageDetectors> {
  return {
    face: await BoxDetector.create(files.face, FACE_MIN_SCORE, threads, logger),
    person: await BoxDetector.create(files.person, PERSON_MIN_SCORE, threads, logger),
    text: await TextDetector.create(files.text, threads, logger)
  };
}

export async function releaseStillImageDetectors(detectors: StillImageDetectors) {
  await detectors.face?.release();
  await detectors.person?.release();
  await detectors.text?.release();
}

async function readFrameStats(file: string, time: number): Promise<FrameStats> {
  const [stats, small] = await Promise.all([
    sharp(file).stats(),
    sharp(file).resize(64).greyscale().raw().toBuffer({ resolveWithObject: true })
  ]);
  const grey = small.data;
  let sum = 0;
  for (const value of grey)
    sum += value;
  const mean = sum / grey.length;
  let variance = 0;
  for (const value of grey)
    variance += (value - mean) ** 2;
  const [r, g, b] = stats.channels;
  return {
    time,
    mean: mean / 255,
    stdev: Math.sqrt(variance / grey.length) / 255,
    entropy: stats.entropy,
    sharpness: stats.sharpness,
    colorful: Math.hypot(r.mean - g.mean, g.mean - b.mean, r.mean - b.mean) / 255,
    grey
  };
}

async function readRgbFrame(file: string): Promise<RgbFrame> {
  const { data, info } = await sharp(file).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

function percentile(sorted: number[], share: number) {
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))];
}

function darkFloors(frames: FrameStats[], partOf: (frame: FrameStats) => number) {
  // A part with too few frames above the floor, as in a very dark film, lowers the floor to its own median
  const floors: number[] = [];
  for (let part = 0; part < STILL_IMAGE_PROGRESS_COUNT; part++) {
    const means = frames.filter(f => partOf(f) === part).map(f => f.mean).sort((a, b) => a - b);
    const bright = means.filter(m => m > DARK_FLOOR).length;
    floors.push(bright < DARK_PART_MIN_FRAMES && means.length ? Math.min(DARK_FLOOR, percentile(means, 0.5)) : DARK_FLOOR);
  }
  return floors;
}

function scoreFrames(frames: FrameStats[], partOf: (frame: FrameStats) => number): ScoredFrame[] {
  const changes = frames.map((f, i) => i ? greyDiff(f.grey, frames[i - 1].grey) : 0);
  const floors = darkFloors(frames, partOf);
  const sharpMax = Math.max(...frames.map(f => f.sharpness)) || 1;
  const scored = frames.map((f, i): ScoredFrame => {
    const steady = Math.max(0, 1 - 6 * Math.max(changes[i], changes[i + 1] ?? 0));
    const exposure = Math.max(0, 1 - Math.abs(f.mean - 0.45) / 0.4);
    const contrast = Math.min(1, f.stdev / 0.22);
    const detail = Math.min(1, f.entropy / 7.5);
    const usable = f.mean > floors[partOf(f)] && f.mean < 0.9 && f.stdev > 0.05;
    const base = 0.35 * (f.sharpness / sharpMax) + 0.2 * exposure + 0.2 * contrast + 0.15 * detail + 0.1 * Math.min(1, f.colorful * 4);
    const fade = i >= FADE_GAP && i + FADE_GAP < frames.length && isCrossFade(f.grey, frames[i - FADE_GAP].grey, frames[i + FADE_GAP].grey);
    return { ...f, steady, usable, base: usable ? base * (0.4 + 0.6 * steady) : 0, exposure: 1, fade };
  });
  // Exposure against the film's own brightness, so a dark film is not judged against a bright one
  const means = scored.filter(f => f.usable).map(f => f.mean).sort((a, b) => a - b);
  if (means.length) {
    const low = percentile(means, 0.1);
    const full = Math.min(0.45, percentile(means, 0.75));
    for (const f of scored)
      f.exposure = relativeExposure(f.mean, low, full);
  }
  return scored;
}

function candidatesOf(part: ScoredFrame[]) {
  // Steady frames that are not a near copy of the one kept before them
  const kept: ScoredFrame[] = [];
  for (const f of part) {
    if (!f.usable || f.steady < STEADY_MIN)
      continue;
    if (kept.length && greyDiff(kept[kept.length - 1].grey, f.grey) < CANDIDATE_MIN_DIFF)
      continue;
    kept.push(f);
  }
  return kept.length ? kept : part;
}

export async function pickStillImageTimes(framesDir: string, frameCount: number, duration: number, detectors: StillImageDetectors): Promise<StillImagePicks | null> {
  // framesDir holds the 1 fps frames named thumb_<n>.png where frame n is at second n - 1
  const frameFile = (time: number) => path.join(framesDir, `thumb_${time + 1}.png`);
  const from = Math.floor(duration * EDGE);
  const to = Math.min(frameCount - 1, Math.floor(duration * (1 - EDGE)));
  if (to - from + 1 < STILL_IMAGE_PROGRESS_COUNT)
    return null;
  const stats: FrameStats[] = [];
  for (let start = from; start <= to; start += STATS_BATCH) {
    const times = Array.from({ length: Math.min(STATS_BATCH, to - start + 1) }, (_, i) => start + i);
    stats.push(...await Promise.all(times.map(t => readFrameStats(frameFile(t), t))));
  }
  const { width, height } = await sharp(frameFile(from)).metadata();

  const partLength = (to - from + 1) / STILL_IMAGE_PROGRESS_COUNT;
  const partOf = (f: FrameStats) => Math.min(STILL_IMAGE_PROGRESS_COUNT - 1, Math.floor((f.time - from) / partLength));
  const scored = scoreFrames(stats, partOf);
  const parts = Array.from({ length: STILL_IMAGE_PROGRESS_COUNT }, (_, i) => scored.filter(f => partOf(f) === i));
  const mainPart = scored.filter(f => f.time <= duration * MAIN_RANGE_END);
  if (!mainPart.length)
    return null;
  const partCandidates = parts.map(candidatesOf);
  const mainCandidates = candidatesOf(mainPart);

  // Face and person run once per candidate, on one decode of the frame
  const faces = new Map<number, DetectionBox[]>();
  const persons = new Map<number, DetectionBox[]>();
  if (detectors.face || detectors.person) {
    const times = new Set([...partCandidates.flat(), ...mainCandidates].map(f => f.time));
    for (const time of times) {
      const frame = await readRgbFrame(frameFile(time));
      faces.set(time, detectors.face ? await detectors.face.detect(frame) : []);
      persons.set(time, detectors.person ? await detectors.person.detect(frame) : []);
    }
  }
  const textPenalties = new Map<number, number>();
  const penaltyOf = async (f: ScoredFrame) => {
    if (!detectors.text)
      return 0;
    if (!textPenalties.has(f.time))
      textPenalties.set(f.time, textPenalty(await detectors.text.detect(await readRgbFrame(frameFile(f.time))), width, height));
    return textPenalties.get(f.time);
  };

  const value = (f: ScoredFrame) => {
    if (!f.usable)
      return 0;
    const subject = Math.max(faceScore(faces.get(f.time) ?? [], width, height), 0.55 * personScore(persons.get(f.time) ?? [], width, height));
    const fade = f.fade ? 0.6 : 1;
    return (0.5 * f.base + 0.6 * subject) * (0.5 + 0.5 * f.steady) * (0.6 + 0.4 * f.exposure) * fade;
  };
  const closeUp = (f: ScoredFrame) => isCloseUp(faces.get(f.time) ?? [], width, height);
  const progress: ScoredFrame[] = [];
  let main: ScoredFrame | null = null;
  const varied = (f: ScoredFrame) => {
    let result = value(f);
    if ([main, ...progress].some(p => p && greyDiff(p.grey, f.grey) < NEAR_COPY_DIFF))
      result *= 0.5;
    // Keeps the progress stills from being all close-ups of one face
    const recent = progress.slice(-2);
    if (recent.length === 2 && recent.every(closeUp) && closeUp(f))
      result *= 0.8;
    return result;
  };
  // Text is checked from the best frame down and stops once no later frame can win, since the penalty only lowers a score
  const pickFrom = async (list: ScoredFrame[]): Promise<Pick> => {
    const ranked = list.map(frame => ({ frame, score: varied(frame) })).sort((a, b) => b.score - a.score);
    let best: Pick = { frame: list[0], score: -1 };
    for (const item of ranked) {
      if (item.score <= best.score)
        break;
      const score = item.score * (1 - 0.9 * await penaltyOf(item.frame));
      if (score > best.score)
        best = { frame: item.frame, score };
    }
    return best;
  };

  main = (await pickFrom(mainCandidates)).frame;
  const unused = (list: ScoredFrame[]) => list.filter(f => !progress.includes(f));
  for (let i = 0; i < parts.length; i++) {
    let own = unused(partCandidates[i]);
    if (!own.length)
      own = unused(parts[i]);
    if (!own.length)
      continue;
    let pick = await pickFrom(own);
    // A weak tenth takes the best frame of the next one, or the one before for the last
    const neighbour = unused(partCandidates[i + 1] ?? partCandidates[i - 1] ?? []);
    if (pick.score < WEAK_SCORE && neighbour.length) {
      const other = await pickFrom(neighbour);
      pick = other.score > pick.score ? other : pick;
    }
    progress.push(pick.frame);
  }
  if (progress.length < STILL_IMAGE_PROGRESS_COUNT)
    return null;
  return {
    main: main.time,
    progress: progress.map(f => f.time).sort((a, b) => a - b),
    modelFrames: faces.size,
    textChecks: textPenalties.size
  };
}

export function extractStillImage(options: ExtractStillImageOptions): Promise<Buffer> {
  // Seeks the source again so the still is not limited to the 320 px sprite frame
  const filters = [options.width ? `scale=min(${options.width}\\,iw):-2` : `scale=-2:min(${options.height}\\,ih)`];
  if (options.isHDR)
    filters.unshift(...hdrTonemapFilters(options.hdrSource ?? { transfer: HDRTransfer.PQ }));
  const args = ['-hide_banner', '-loglevel', 'error'];
  if (options.useURLInput)
    args.push(...ffmpegHelper.urlInputArgs());
  args.push('-ss', String(options.time), '-i', options.source, '-frames:v', '1', '-vf', filters.join(','), '-f', 'image2pipe', '-c:v', 'png', 'pipe:1');
  return new Promise((resolve, reject) => {
    const ffmpeg = spawnUnshelled(options.ffmpegDir, 'ffmpeg', args);
    const chunks: Buffer[] = [];
    let errors = '';
    ffmpeg.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    ffmpeg.stderr.setEncoding('utf8');
    ffmpeg.stderr.on('data', (data: string) => errors += data);
    ffmpeg.on('error', reject);
    ffmpeg.on('close', async (code: number) => {
      const png = Buffer.concat(chunks);
      if (code !== 0 || !png.length)
        return reject(new Error(`FFmpeg could not extract a still at ${options.time}s: ${errors.trim() || code}`));
      try {
        resolve(await sharp(png).avif({ quality: AVIF_QUALITY, effort: AVIF_EFFORT }).toBuffer());
      } catch (e) {
        reject(e);
      }
    });
  });
}
