import { stdout } from 'process';
import child_process from 'child_process';
import path from 'path';
import chokidar from 'chokidar';

import { fileHelper } from './file-helper.util';
import { ffmpegHelper, spawnUnshelled } from './ffmpeg-helper.util';
import { RejectCode } from '../enums';

export interface ConvertOptions {
  ffmpegDir: string;
  rcloneDir: string;
  rcloneConfigFile: string;
  duration: number;
  remote: string;
  remoteParentFolder: string;
  remoteFolder: string;
  keepAudio?: boolean;
  videoOnly?: boolean;
  useURLInput?: boolean;
  jobId: string | number;
  onCancel?: (stop: () => void) => (() => void);
  logFn?: (message: string) => void;
}

export interface RemuxOptions {
  ffmpegDir: string;
  duration: number;
  keepAudio?: boolean;
  videoOnly?: boolean;
  audioCodec?: string;
  useURLInput?: boolean;
  jobId: string | number;
  onCancel?: (stop: () => void) => (() => void);
  logFn?: (message: string) => void;
}

export class VideoSourceHelper {
  async fragmentSourceAndUpload(inputFile: string, outputFolder: string, outputFile: string, options: ConvertOptions) {
    await fileHelper.createDir(outputFolder);
    await new Promise<void>((resolve, reject) => {
      let isCancelled = false;
      let rclone: child_process.ChildProcessWithoutNullStreams | null = null;

      const args = [
        '-hide_banner', '-y',
        '-progress', 'pipe:1',
        '-loglevel', 'error'
      ];

      if (options.useURLInput) {
        args.push(...ffmpegHelper.urlInputArgs());
      }

      args.push(
        '-i', inputFile,
        '-c', 'copy'
      );

      if (!options.keepAudio)
        args.push('-an');
      if (options.videoOnly)
        args.push('-map', '0:v:0');
      args.push(
        '-f', 'fragment',
        '-reset_timestamps', '1',
        `${outputFolder}/${outputFile}_%03d.mkv`
      );

      const ffmpeg = spawnUnshelled(options.ffmpegDir, 'ffmpeg', args);
      ffmpeg.stdout.setEncoding('utf8');
      ffmpeg.stdout.on('data', async (data: string) => {
        const progress = ffmpegHelper.parseProgress(data);
        const percent = ffmpegHelper.progressPercent(progress.outTimeMs, options.duration * 1000000);
        stdout.write(`${ffmpegHelper.getProgressMessage(progress, percent)}\x1b[K\r`);
      });

      ffmpeg.stderr.setEncoding('utf8');
      ffmpeg.stderr.on('data', (data) => {
        stdout.write(data);
      });

      const cancelCleanup = options.onCancel?.(() => {
        isCancelled = true;
        ffmpeg.stdin.write('q');
        ffmpeg.stdin.end();
        rclone?.kill('SIGINT');
      });

      // chokidar 4+ has no globs: watch the folder itself and keep only segment_*.mkv files
      const watcher = chokidar.watch(outputFolder, {
        depth: 0,
        ignored: (filePath, stats) => !!stats?.isFile() && !/^segment_.*\.mkv$/.test(path.basename(filePath)),
        persistent: true,
        awaitWriteFinish: {
          stabilityThreshold: 5000,
          pollInterval: 100
        }
      });

      const uploadSegment = (filePath: string) => {
        const rcloneArgs = [
          '--config', options.rcloneConfigFile,
          '--low-level-retries', '5',
          'move',
          filePath,
          `${options.remote}:${options.remoteParentFolder}/${options.remoteFolder}`
        ];
        return spawnUnshelled(options.rcloneDir, 'rclone', rcloneArgs);
      }

      watcher.on('add', (filePath) => {
        stdout.write(`Segment created: ${filePath}\n`);
        rclone = uploadSegment(filePath);
      });

      ffmpeg.on('exit', (code: number) => {
        stdout.write('\n');
        if (isCancelled) {
          cancelCleanup?.();
          reject(RejectCode.JOB_CANCEL);
        } else if (code !== 0) {
          cancelCleanup?.();
          reject({ code, message: `FFmpeg exited with status code: ${code}` });
        } else {
          stdout.write(`Uploading remaining segments\n`);
          rclone = uploadSegment(outputFolder);
          rclone.on('exit', (code: number) => {
            cancelCleanup?.();
            if (isCancelled) {
              reject(RejectCode.JOB_CANCEL);
            } else if (code !== 0) {
              reject(`Rclone exited with status code: ${code}`);
            } else {
              resolve();
            }
          });
        }
      });
    });
    await fileHelper.deleteFolder(outputFolder);
  }

  async remuxSourceMKV(inputFile: string, outputFile: string, options: RemuxOptions) {
    return new Promise<void>((resolve, reject) => {
      let isCancelled = false;

      const args = [
        '-hide_banner', '-y',
        '-progress', 'pipe:1',
        '-loglevel', 'error'
      ];

      if (options.useURLInput) {
        args.push(...ffmpegHelper.urlInputArgs());
      }

      args.push(
        '-i', inputFile,
        '-c:v', 'copy'
      );

      if (!options.keepAudio)
        args.push('-an');
      else if (!options.audioCodec)
        args.push('-c:a', 'copy');
      else
        args.push('-c:a', options.audioCodec);
      if (options.videoOnly)
        args.push('-map', '0:v:0');
      args.push(outputFile);

      options.logFn && options.logFn('ffmpeg ' + args.join(' '));
      const ffmpeg = spawnUnshelled(options.ffmpegDir, 'ffmpeg', args);
      ffmpeg.stdout.setEncoding('utf8');
      ffmpeg.stdout.on('data', async (data: string) => {
        const progress = ffmpegHelper.parseProgress(data);
        const percent = ffmpegHelper.progressPercent(progress.outTimeMs, options.duration * 1000000);
        stdout.write(`${ffmpegHelper.getProgressMessage(progress, percent)}\x1b[K\r`);
      });

      ffmpeg.stderr.setEncoding('utf8');
      ffmpeg.stderr.on('data', (data) => {
        stdout.write(data);
      });

      const cancelCleanup = options.onCancel?.(() => {
        isCancelled = true;
        ffmpeg.stdin.write('q');
        ffmpeg.stdin.end();
      });

      ffmpeg.on('exit', (code: number) => {
        stdout.write('\n');
        cancelCleanup?.();
        if (isCancelled) {
          reject(RejectCode.JOB_CANCEL);
        } else if (code !== 0) {
          reject({ code, message: `FFmpeg exited with status code: ${code}` });
        } else {
          resolve();
        }
      });
    });
  }
}

export const videoSourceHelper = new VideoSourceHelper();