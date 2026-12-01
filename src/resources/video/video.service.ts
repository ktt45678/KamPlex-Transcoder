import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { EventEmitter } from 'events';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { InjectQueue } from '@nestjs/bullmq';
import { Job, Queue, UnrecoverableError } from 'bullmq';
import mongoose from 'mongoose';
import { stdout } from 'process';
import { createInterface } from 'readline';
import path from 'path';
import { WINSTON_MODULE_PROVIDER } from 'nest-winston';
import { Logger } from 'winston';
import { rimraf } from 'rimraf';
import sharp from 'sharp';

import { externalStorageModel, IExternalStorage } from '../../models/external-storage.model';
import { mediaStorageModel } from '../../models/media-storage.model';
import { settingModel } from '../../models/setting.model';
import { mediaModel } from '../../models/media.model';
import { IVideoData, IJobData, IStorage, IEncodingSetting, MediaQueueResult, EncodeAudioOptions, EncodeVideoOptions, VideoSourceInfo, CreateAudioEncodingArgsOptions, CreateVideoEncodingArgsOptions, EncodeAudioByTrackOptions, AdvancedVideoSettings, ResolveVideoFiltersOptions, ValidateSourceQualityOptions, ReadSourceMetadataOptions, SourceMetadata, CreateStillImagesOptions, CreateThumbnailsOptions, StillImagesInput, StillImagesResult, StillImageFrame, StillImageThumb, RunStillOnlyOptions } from './interfaces';
import { AudioCodec, StatusCode, VideoCodec, RejectCode, TaskQueue, HDRTonemap, HDRFormat } from '../../enums';
import { ENCODING_QUALITY, AUDIO_PARAMS, AUDIO_SURROUND_PARAMS, VIDEO_H264_PARAMS, VIDEO_H265_PARAMS, VIDEO_VP9_PARAMS, VIDEO_AV1_PARAMS, AUDIO_SPEED_PARAMS, AUDIO_SURROUND_OPUS_PARAMS, NEXT_GEN_ENCODING_QUALITY, SPLIT_SEGMENT_FOLDER, CONCAT_SEGMENT_FILE, CANCELED_JOBS_FILE, VIDEO_INPUT_PARAMS, STILL_IMAGE_FACE_MODEL_FILE, STILL_IMAGE_PERSON_MODEL_FILE, STILL_IMAGE_TEXT_MODEL_FILE, STILL_IMAGE_THREADS, STILL_IMAGE_PROGRESS_FOLDER, STILL_IMAGE_FRAMES_FILE } from '../../config';
import { FFProbeResult, HlsManifest, RcloneFile } from '../../common/interfaces';
import { KamplexApiService } from '../../common/modules/kamplex-api';
import { RedisPubSubService } from '../../common/modules/redis-pubsub';
import { TranscoderApiService } from '../../common/modules/transcoder-api';
import {
  createSnowFlakeId, diskSpaceUtil, ffmpegHelper, fileHelper, generateSprites, hdrMetadataHelper, mediaInfoHelper,
  MediaInfoResult, StringCrypto, stringHelper, StreamManifest, rcloneHelper, videoSourceHelper, isEqualShallow,
  HDRTransfer, hdrTonemapFilters, libplaceboTonemapFilters, ParsedHDRMetadataResult, pixelFormatForBitDepth,
  hdrDynamicMetadataHelper, ExtractedHDRDynamicMetadata, resolveHdr10PlusParamPath, planSegments,
  buildDownmixPlan, buildDownmixFilter, computeDownmixGain, audioLoudnessHelper, LoudnessMeasurement,
  LIBPLACEBO_HW_DEVICE_ARGS, parseSvtInfo, formatSvtInfoSummary, spawnUnshelled, createStillImageDetectors,
  releaseStillImageDetectors, pickStillImageTimes, extractStillImage, createThumbhash,
  STILL_IMAGE_MAIN_HEIGHT, STILL_IMAGE_PROGRESS_WIDTH
} from '../../utils';
import { Progress } from '../../common/entities';

type JobNameType = 'update-source' | 'add-stream-video' | 'add-stream-audio' | 'add-stream-manifest' | 'finished-encoding' |
  'cancelled-encoding' | 'retry-encoding' | 'failed-encoding' | 'add-still-images' | 'set-still-image';

@Injectable()
export class VideoService implements OnModuleInit {
  private AudioParams: string[];
  private AudioSpeedParams: string[];
  private AudioSurroundParams: string[];
  private AudioSurroundOpusParams: string[];
  private VideoH264Params: string[];
  private VideoH265Params: string[];
  private VideoVP9Params: string[];
  private VideoAV1Params: string[];
  private VideoInputParams: string[];
  private UseLibplacebo: boolean;
  private UseURLInput: boolean;
  private StillUseURLInput: boolean;
  private SplitEncoding: boolean;
  private cancelEmitter = new EventEmitter();
  private CanceledJobIds = new Map<string, number>();
  private canceledJobsFilePath: string;
  private activeJob: { job: Job<IVideoData>, codec: number } | undefined;
  private RetryEncoding: boolean;
  private CanRetryEncoding: boolean;
  private TranscoderPriority: number;
  private thumbnailFolder: string;
  private SuppressSvtConsole = false;

  constructor(@Inject(WINSTON_MODULE_PROVIDER) private readonly logger: Logger,
    @InjectQueue(TaskQueue.VIDEO_TRANSCODE_RESULT) private videoResultQueue: Queue<MediaQueueResult, any, JobNameType>,
    private configService: ConfigService, private kamplexApiService: KamplexApiService,
    private transcoderApiService: TranscoderApiService, private redisPubSubService: RedisPubSubService) {
    const audioParams = this.configService.get<string>('AUDIO_PARAMS');
    this.AudioParams = audioParams ? stringHelper.splitArgs(audioParams) : AUDIO_PARAMS;
    const audioSpeedParams = this.configService.get<string>('AUDIO_SPEED_PARAMS');
    this.AudioSpeedParams = audioSpeedParams ? stringHelper.splitArgs(audioSpeedParams) : AUDIO_SPEED_PARAMS;
    const audioSurroundParams = this.configService.get<string>('AUDIO_SURROUND_PARAMS');
    this.AudioSurroundParams = audioSurroundParams ? stringHelper.splitArgs(audioSurroundParams) : AUDIO_SURROUND_PARAMS;
    const audioSurroundOpusParams = this.configService.get<string>('AUDIO_SURROUND_OPUS_PARAMS');
    this.AudioSurroundOpusParams = audioSurroundOpusParams ? stringHelper.splitArgs(audioSurroundOpusParams) : AUDIO_SURROUND_OPUS_PARAMS;
    const videoH264Params = this.configService.get<string>('VIDEO_H264_PARAMS');
    this.VideoH264Params = videoH264Params ? stringHelper.splitArgs(videoH264Params) : VIDEO_H264_PARAMS;
    const videoH265Params = this.configService.get<string>('VIDEO_H265_PARAMS');
    this.VideoH265Params = videoH265Params ? stringHelper.splitArgs(videoH265Params) : VIDEO_H265_PARAMS;
    const videoVP9Params = this.configService.get<string>('VIDEO_VP9_PARAMS');
    this.VideoVP9Params = videoVP9Params ? stringHelper.splitArgs(videoVP9Params) : VIDEO_VP9_PARAMS;
    const videoAV1Params = this.configService.get<string>('VIDEO_AV1_PARAMS');
    this.VideoAV1Params = videoAV1Params ? stringHelper.splitArgs(videoAV1Params) : VIDEO_AV1_PARAMS;
    const videoInputParams = this.configService.get<string>('VIDEO_INPUT_PARAMS');
    this.VideoInputParams = videoInputParams !== undefined
      ? (videoInputParams.trim() ? videoInputParams.trim().split(/\s+/) : [])
      : VIDEO_INPUT_PARAMS;
    this.UseLibplacebo = this.configService.get<string>('VIDEO_HDR_TONEMAP') === HDRTonemap.LIBPLACEBO;
    this.UseURLInput = this.configService.get<string>('USE_URL_INPUT') === 'true';
    const stillUseURLInput = this.configService.get<string>('STILL_IMAGE_USE_URL_INPUT');
    if (stillUseURLInput === 'true' || stillUseURLInput === 'false')
      this.StillUseURLInput = stillUseURLInput === 'true';
    else
      this.StillUseURLInput = this.UseURLInput;
    this.SplitEncoding = this.configService.get<string>('SPLIT_ENCODING') === 'true';
    const transcodeDir = this.configService.get<string>('TRANSCODE_DIR');
    this.canceledJobsFilePath = `${transcodeDir}/${CANCELED_JOBS_FILE}`;
    this.RetryEncoding = false;
    this.CanRetryEncoding = false;
    this.TranscoderPriority = 0;
    this.thumbnailFolder = 'thumbnails';
  }

  async onModuleInit() {
    this.redisPubSubService.onReady(() => this.checkMissedCancel());
    try {
      const exists = await fileHelper.fileExists(this.canceledJobsFilePath);
      if (exists) {
        const data = await fileHelper.readAllText(this.canceledJobsFilePath, 'utf-8') as string;
        this.CanceledJobIds = new Map(Object.entries<number>(JSON.parse(data)));
      }
    } catch (e) {
      this.logger.error(`Failed to load canceled jobs list: ${e.message}`);
    }
  }

  async transcode(job: Job<IVideoData>, codec: number = 1) {
    this.activeJob = { job, codec };
    try {
      await this.checkMissedCancel();
      return await this.runTranscode(job, codec);
    } finally {
      this.activeJob = undefined;
    }
  }

  private async checkMissedCancel() {
    if (!this.activeJob)
      return;
    const { job, codec } = this.activeJob;
    try {
      const canceledAt = Number(await this.redisPubSubService.get(`video-cancel:${codec}:${job.id}`));
      // Queue ids can be reused, a cancel older than the job belongs to an earlier job with the same id
      if (canceledAt >= job.timestamp)
        this.addToCanceled({ id: job.id, canceledAt });
    } catch (e) {
      this.logger.error(`Failed to check job ${job.id} for a missed cancel: ${e.message}`);
    }
  }

  private async runTranscode(job: Job<IVideoData>, codec: number) {
    // A job that failed mid segment leaves the flags set
    this.resetRetryEncoding();
    const jobIdStr = String(job.id);
    const canceledAt = this.CanceledJobIds.get(jobIdStr);
    if (canceledAt != undefined) {
      this.CanceledJobIds.delete(jobIdStr);
      this.saveCanceledJobIds();
      // Find the true job to cancel
      if (job.timestamp <= canceledAt) {
        this.logger.info(`Received cancel signal from job id: ${job.id}`);
        return {};
      }
      this.logger.info(`Ignored a stale cancel signal for job id: ${job.id}`);
    }

    // Connect to MongoDB
    await mongoose.connect(this.configService.get<string>('DATABASE_URL'), { family: 4, useBigInt64: true });
    const appSettings = await settingModel.findOne({}).lean().exec();
    const mediaInfo = await mediaModel.findOne({ _id: BigInt(job.data.media) }, { _id: 1, originalLang: 1 }).lean().exec();
    const streamStorage = await externalStorageModel.findOne({ _id: BigInt(job.data.storage) }, { _id: 1, folderId: 1, publicUrl: 1 }).lean().exec();

    const audioParams = appSettings.audioParams ? stringHelper.splitArgs(appSettings.audioParams) : this.AudioParams;
    const audioSpeedParams = appSettings.audioSpeedParams ? stringHelper.splitArgs(appSettings.audioSpeedParams) : this.AudioSpeedParams;
    const audioSurroundParams = appSettings.audioSurroundParams ? stringHelper.splitArgs(appSettings.audioSurroundParams) : this.AudioSurroundParams;
    const audioSurroundOpusParams = appSettings.audioSurroundOpusParams ? stringHelper.splitArgs(appSettings.audioSurroundOpusParams) : this.AudioSurroundOpusParams;
    const videoH264Params = appSettings.videoH264Params ? stringHelper.splitArgs(appSettings.videoH264Params) : this.VideoH264Params;
    const videoH265Params = appSettings.videoH265Params ? stringHelper.splitArgs(appSettings.videoH265Params) : this.VideoH265Params;
    const videoVP9Params = appSettings.videoVP9Params ? stringHelper.splitArgs(appSettings.videoVP9Params) : this.VideoVP9Params;
    const videoAV1Params = appSettings.videoAV1Params ? stringHelper.splitArgs(appSettings.videoAV1Params) : this.VideoAV1Params;
    const qualityList = VideoCodec.H264 === codec ?
      (Array.isArray(appSettings.videoQualityList) && appSettings.videoQualityList.length ? appSettings.videoQualityList : ENCODING_QUALITY) :
      (Array.isArray(appSettings.videoNextGenQualityList) && appSettings.videoNextGenQualityList.length ? appSettings.videoNextGenQualityList : NEXT_GEN_ENCODING_QUALITY);
    const encodingSettings = appSettings.videoEncodingSettings || [];

    const rcloneDir = this.configService.get<string>('RCLONE_DIR');
    const rcloneConfigFile = this.configService.get<string>('RCLONE_CONFIG_FILE');
    const transcodeDir = `${this.configService.get<string>('TRANSCODE_DIR')}/${job.id}`;
    const ffmpegDir = this.configService.get<string>('FFMPEG_DIR');
    const mediainfoDir = this.configService.get<string>('MEDIAINFO_DIR');
    await this.ensureRcloneConfigExist(rcloneConfigFile, job.data.storage, job);
    if (job.data.linkedStorage)
      await this.ensureRcloneConfigExist(rcloneConfigFile, job.data.linkedStorage, job);

    const stillOnly = !!job.data.advancedOptions?.stillOnly;
    // Use streams when source is not available
    const input: StillImagesInput = stillOnly ? await this.findStillImagesInput(job) :
      { remote: job.data.linkedStorage || job.data.storage, folder: job.data.path, file: job.data.filename, isLinked: !!job.data.linkedStorage };
    const trimmedFileName = input.isLinked ? stringHelper.trimSlugFilename(input.file) : input.file; // Trim saved file name
    const inputFile = `${transcodeDir}/${trimmedFileName}`;
    const parsedInput = path.parse(inputFile);

    const useURLInput = stillOnly ? this.StillUseURLInput : this.UseURLInput;
    let linkedInputUrl = useURLInput ? await this.getLinkedSourceUrl(job, input) : null;

    // Retry if the transcoder was interrupted before
    const retryFromInterruption = await fileHelper.fileExists(transcodeDir);
    if (retryFromInterruption) {
      this.logger.notice('Transcode directory detected, maybe the transcoder was not exited properly before, cleaning up...');
      if (!stillOnly) {
        const status = { jobId: job.id, ...job.data };
        await this.videoResultQueue.add('retry-encoding', status);
      }
      await fileHelper.deleteFolder(transcodeDir);
    }

    let availableQualityList: number[] | null = null;
    const forcedQualityList = job.data.advancedOptions?.forceVideoQuality || [];
    // Find and validate source quality if the quality is available on db
    {
      const sourceInfo = await mediaStorageModel.findOne({ _id: BigInt(job.data._id) }, { _id: 1, name: 1, quality: 1 }).lean().exec();
      if (!stillOnly && sourceInfo?.quality) {
        try {
          availableQualityList = await this.validateSourceQuality({
            parsedInput, quality: sourceInfo.quality, qualityList, forcedQualityList, fallbackQualityList: [Math.min(...qualityList)],
            codec, retryFromInterruption, job
          });
          if (availableQualityList === null)
            return {}; // There's nothing to encode
        } finally {
          if (availableQualityList === null)
            await fileHelper.deleteFolder(transcodeDir);
        }
      }
    }

    // Disconnect MongoDB
    await mongoose.disconnect();

    await fileHelper.createDir(transcodeDir);
    // Still need to download for audio encoding
    const shouldDownloadSource = stillOnly ? !linkedInputUrl : (!this.UseURLInput || codec === VideoCodec.H264);
    if (shouldDownloadSource) {
      this.logger.info(`Downloading file from media id: ${job.data._id}`);
      try {
        const downloadedFileStats = await fileHelper.statFile(inputFile);
        if (!downloadedFileStats || downloadedFileStats.size !== job.data.size) {
          if (downloadedFileStats)
            await fileHelper.deleteFile(inputFile); // Delete file if exist
          await rcloneHelper.downloadFile(rcloneConfigFile, rcloneDir, input.remote, input.folder, input.file, transcodeDir,
            input.isLinked, (args => {
              this.logger.info('rclone ' + args.join(' '));
            }));
          if (input.isLinked) {
            // Trim file name and create folder on remote
            await Promise.all([
              fileHelper.renameFile(`${transcodeDir}/${input.file}`, inputFile),
              rcloneHelper.mkdirRemote(rcloneConfigFile, rcloneDir, job.data.storage, job.data._id)
            ]);
          }
        }
      } catch (e) {
        console.error(e);
        this.logger.error(e);
        await fileHelper.deleteFolder(transcodeDir);
        const statusError = await this.generateStatusError(StatusCode.DOWNLOAD_FAILED, job);
        throw new Error(statusError.errorCode);
      }
    }

    let videoInfo: FFProbeResult;
    let videoMIInfo: MediaInfoResult;
    try {
      if (!linkedInputUrl && (!this.UseURLInput || stillOnly)) {
        this.logger.info(`Processing input file: ${inputFile}`);
        videoInfo = await ffmpegHelper.probeMedia(inputFile, ffmpegDir);
        videoMIInfo = await mediaInfoHelper.getMediaInfo(inputFile, mediainfoDir);
      } else {
        this.logger.info(`Processing input file: ${linkedInputUrl}`);
        videoInfo = await ffmpegHelper.probeMedia(linkedInputUrl, ffmpegDir, true);
        videoMIInfo = await mediaInfoHelper.getMediaInfo(linkedInputUrl, mediainfoDir);
      }
    } catch (e) {
      console.error(e);
      this.logger.error(e);
      await fileHelper.deleteFolder(transcodeDir);
      const statusError = await this.generateStatusError(StatusCode.PROBE_FAILED, job, { discard: true });
      throw new UnrecoverableError(statusError.errorCode);
    }

    const videoTrack = videoInfo.streams.find(s => s.codec_type === 'video');
    const videoMITrack = videoMIInfo.media.track.find(s => s['@type'] === 'Video');
    if (!videoTrack || !videoMITrack) {
      this.logger.error('Video track not found');
      await fileHelper.deleteFolder(transcodeDir);
      const statusError = await this.generateStatusError(StatusCode.NO_VIDEO_TRACK, job, { discard: true });
      throw new UnrecoverableError(statusError.errorCode);
    }

    if (stillOnly)
      return this.runStillOnly(job, { source: linkedInputUrl || inputFile, useURLInput: !!linkedInputUrl, transcodeDir, videoInfo, videoTrack });

    const audioTracks = videoInfo.streams.filter(s => s.codec_type === 'audio');
    if (!audioTracks.length) {
      this.logger.error('Audio track not found');
      await fileHelper.deleteFolder(transcodeDir);
      const statusError = await this.generateStatusError(StatusCode.NO_AUDIO_TRACK, job, { discard: true });
      throw new UnrecoverableError(statusError.errorCode);
    }

    const runtime = videoInfo.format.duration ? Math.trunc(+videoInfo.format.duration) : 0;
    const videoDuration = videoTrack.duration ? Math.trunc(+videoTrack.duration) : runtime;
    const videoFps = mediaInfoHelper.getVideoFrameRate(videoTrack.avg_frame_rate, videoTrack.r_frame_rate, videoMITrack.FrameRate);
    const videoExactFps = videoTrack.avg_frame_rate || videoTrack.r_frame_rate || videoMITrack.FrameRate;
    const videoBitrate = videoTrack.bit_rate ? Math.round(+videoTrack.bit_rate / 1000) :
      videoMITrack.BitRate ? Math.round(+videoMITrack.BitRate / 1000) : 0; // Bitrate in Kbps
    const videoCodec = videoTrack.codec_name || '';
    const videoSourceH264Params = (videoCodec === 'h264' && videoMITrack.Encoded_Library_Settings) ?
      videoMITrack.Encoded_Library_Settings : '';

    // Validate source file by reading the local file
    if (!availableQualityList) {
      try {
        availableQualityList = await this.validateSourceQuality({
          parsedInput, quality: videoTrack.height, qualityList, forcedQualityList, fallbackQualityList: [Math.min(...qualityList)],
          codec, retryFromInterruption, job
        });
        if (availableQualityList === null)
          return {}; // There's nothing to encode
      } finally {
        if (availableQualityList === null)
          await fileHelper.deleteFolder(transcodeDir);
      }
    }

    const srcWidth = videoTrack.width || 0;
    const srcHeight = videoTrack.height || 0;

    this.logger.info(`Video resolution: ${srcWidth}x${srcHeight}`);

    await this.kamplexApiService.ensureProducerAppIsOnline(job.data.producerUrl);
    await this.videoResultQueue.add('update-source', {
      ...job.data,
      jobId: job.id,
      progress: {
        sourceId: job.data._id,
        quality: srcHeight,
        runtime: runtime
      }
    });

    const manifest = new StreamManifest();
    // Load manifest if encode audio or video only
    if (job.data.advancedOptions?.audioOnly || job.data.advancedOptions?.videoOnly) {
      const existingManifestData = await this.findExistingManifest(job.data.storage, job.data._id, codec);
      if (existingManifestData !== null) {
        manifest.load(existingManifestData);
        job.data.advancedOptions?.audioOnly && manifest.clearTracks('audio');
        job.data.advancedOptions?.videoOnly && manifest.clearTracks('video');
      }
    }

    // Skip audio encoding for other codecs
    // Only encode if there's no audio track inside the manifest data
    if (codec === VideoCodec.H264 && !job.data.advancedOptions?.videoOnly /*&& manifest.manifest.audioTracks.length === 0*/) {
      this.logger.info('Processing audio');
      const defaultAudioTrack = audioTracks.find(a => a.disposition.default) || audioTracks[0];
      const allowedAudioTracks = new Set(job.data.advancedOptions?.selectAudioTracks || []);
      if (allowedAudioTracks.size === 0)
        allowedAudioTracks.add(defaultAudioTrack.index);

      const audioNormalTrack = audioTracks.find(a => a.channels <= 2 && allowedAudioTracks.has(a.index));
      const audioSurroundTrack = audioTracks.find(a => a.channels > 2 && allowedAudioTracks.has(a.index));
      const audioPrimaryTracks = [audioNormalTrack, audioSurroundTrack].filter(a => a != null);
      const allowedExtraAudioTracks = new Set(job.data.advancedOptions?.extraAudioTracks || []);
      const audioExtraTracks = audioTracks.filter(a => !audioPrimaryTracks.includes(a) && allowedExtraAudioTracks.has(a.index));

      const firstAudioTrack = audioNormalTrack || audioSurroundTrack || defaultAudioTrack;
      const secondAudioTrack = audioSurroundTrack;

      try {
        // Audio language for primary track
        const audioOriginalLang = mediaInfo.originalLang;
        // Encode surround audio track
        if (secondAudioTrack != null) {
          this.logger.info(`Audio track index ${secondAudioTrack.index} (surround)`);
          await this.encodeAudioByTrack({
            inputFile, parsedInput, type: 'surround', audioTrack: secondAudioTrack,
            audioAACParams: audioSurroundParams, audioOpusParams: audioSurroundOpusParams, isDefault: true, downmix: false,
            language: audioOriginalLang, manifest, job
          });
        }
        // Encode stereo or mono audio track
        this.logger.info(`Audio track index ${firstAudioTrack.index} (normal)`);
        await this.encodeAudioByTrack({
          inputFile, parsedInput, type: 'normal', audioTrack: firstAudioTrack,
          audioAACParams: audioParams, audioOpusParams: audioSpeedParams, isDefault: !secondAudioTrack,
          downmix: firstAudioTrack.channels > 2, language: audioOriginalLang, manifest, job
        });
        // Encode any others audio tracks
        for (let i = 0; i < audioExtraTracks.length; i++) {
          const extraAudioTrack = audioExtraTracks[i];
          const extraTrackLang = extraAudioTrack.tags?.language || 'N/A';
          const extraTrackType = extraAudioTrack.channels > 2 ? 'surround' : 'normal';
          const extraAACParams = extraAudioTrack.channels > 2 ? audioSurroundParams : audioParams;
          const extraOpusParams = extraAudioTrack.channels > 2 ? audioSurroundOpusParams : audioSpeedParams;
          this.logger.info(`Audio track index ${extraAudioTrack.index} (others, channels: ${extraAudioTrack.channels}, language: ${extraTrackLang})`);
          await this.encodeAudioByTrack({
            inputFile, parsedInput, type: extraTrackType, audioTrack: extraAudioTrack,
            audioAACParams: extraAACParams, audioOpusParams: extraOpusParams, isDefault: false, downmix: false, manifest, job
          });
        }
        // Save and update manifest file when encoding audio only
        if (job.data.advancedOptions?.audioOnly) {
          await this.saveManifestFile(manifest, parsedInput.dir, codec, job);
        }
        // Delete the downloaded source file after the audio is processed, continue using URL
        if (this.UseURLInput)
          await fileHelper.deleteFile(inputFile);
      } catch (e) {
        console.error(e);
        this.logger.error(JSON.stringify(e));
        await fileHelper.deleteFolder(transcodeDir);
        if (e === RejectCode.JOB_CANCEL) {
          this.logger.info(`Received cancel signal from job id: ${job.id}`);
          return {};
        }
        const statusError = await this.generateStatusError(StatusCode.ENCODE_AUDIO_FAILED, job);
        throw new Error(statusError.errorCode);
      }
    }

    let remuxFileName: string | null = null;
    let sourceMetadata: SourceMetadata = { hdrDynamicMetadata: { hdr10PlusJsonFile: null }, frameIndex: null };
    try {
      if (!job.data.advancedOptions?.audioOnly) {
        const hdrTransfer = mediaInfoHelper.getHDRTransfer(videoTrack.color_transfer);
        const isHDRVideo = hdrTransfer !== HDRTransfer.SDR;
        let hdrParams: ParsedHDRMetadataResult | null = null;
        if (isHDRVideo) {
          try {
            hdrParams = await hdrMetadataHelper.getHdrMetadata(linkedInputUrl || inputFile, 0, ffmpegDir, this.logger, !!linkedInputUrl);
          } catch (e) {
            this.logger.warning(`Failed to read HDR metadata: ${e.message}`);
          }
        }
        const metadataOptions = {
          inputFile, transcodeDir, parsedInput, videoCodec, hdrParams,
          exactFps: videoExactFps, job
        };
        // Only remux when enable SplitEncoding, UseURLInput, source is not mkv
        if (this.SplitEncoding && this.UseURLInput && !['.mkv'].includes(parsedInput.ext)) {
          await this.transcoderApiService.checkAndWaitForTranscoderPriority();
          this.logger.info(`Remuxing file: ${inputFile}`);
          remuxFileName = `${parsedInput.name}_remux_${codec}.mkv`;
          const remuxFilePath = `${parsedInput.dir}/${remuxFileName}`;
          const remuxUrlFolder = `${job.data.storage}:${job.data._id}`;
          //const remuxUrlPath = `/${job.data._id}/${remuxFileName}`;
          await videoSourceHelper.remuxSourceMKV(linkedInputUrl, remuxFilePath, {
            ffmpegDir: ffmpegDir,
            duration: videoDuration,
            videoOnly: true,
            //audioCodec: (videoInfo.format.format_name === 'mpegts' ||
            // audioTracks[0].codec_name === 'pcm_bluray') ? 'pcm_s24le' : 'copy',
            useURLInput: this.UseURLInput,
            jobId: job.id,
            onCancel: (stop) => this.createCancelJobChecker(job.id, stop),
            logFn: (message) => { this.logger.info(message) }
          });
          // Read metadata before uploading
          sourceMetadata = await this.readSourceMetadata({
            ...metadataOptions, source: remuxFilePath, isURL: false, allowTemporaryCopy: false
          });
          const moveRemuxFileArgs = this.createRcloneMoveArgs(remuxFilePath, remuxUrlFolder);
          await this.uploadMedia(moveRemuxFileArgs, job.id);
          linkedInputUrl = this.getLinkedSourceRemuxUrl(streamStorage, job.data._id, remuxFileName);
        } else {
          sourceMetadata = await this.readSourceMetadata({
            ...metadataOptions, source: linkedInputUrl || inputFile, isURL: !!linkedInputUrl,
            allowTemporaryCopy: true
          });
        }
        const sourceInfo: VideoSourceInfo = {
          duration: videoDuration, fps: videoFps, exactFps: videoExactFps,
          bitrate: videoBitrate, codec: videoCodec, sourceH264Params: videoSourceH264Params,
          width: srcWidth, height: srcHeight, language: mediaInfo.originalLang, isHDR: isHDRVideo, hdrTransfer: hdrTransfer,
          hdrParams: hdrParams, hdrDynamicMetadata: sourceMetadata.hdrDynamicMetadata, frameIndex: sourceMetadata.frameIndex
        };
        if (codec === VideoCodec.H264) {
          this.logger.info('Video codec: H264');
          await this.encodeByCodec({
            inputFile, parsedInput, inputFileUrl: linkedInputUrl, sourceInfo, qualityList: availableQualityList, encodingSettings,
            advancedSettings: job.data.advancedOptions, codec: VideoCodec.H264, videoParams: videoH264Params, manifest, job
          });
        } else if (codec === VideoCodec.H265) {
          this.logger.info('Video codec: H265');
          await this.encodeByCodec({
            inputFile, parsedInput, inputFileUrl: linkedInputUrl, sourceInfo, qualityList: availableQualityList, encodingSettings,
            advancedSettings: job.data.advancedOptions, codec: VideoCodec.H265, videoParams: videoH265Params, manifest, job
          });
        } else if (codec === VideoCodec.VP9) {
          this.logger.info('Video codec: VP9');
          await this.encodeByCodec({
            inputFile, parsedInput, inputFileUrl: linkedInputUrl, sourceInfo, qualityList: availableQualityList, encodingSettings,
            advancedSettings: job.data.advancedOptions, codec: VideoCodec.VP9, videoParams: videoVP9Params, manifest, job
          });
        } else if (codec === VideoCodec.AV1) {
          this.logger.info('Video codec: AV1');
          await this.encodeByCodec({
            inputFile, parsedInput, inputFileUrl: linkedInputUrl, sourceInfo, qualityList: availableQualityList, encodingSettings,
            advancedSettings: job.data.advancedOptions, codec: VideoCodec.AV1, videoParams: videoAV1Params, manifest, job
          });
        }

        if (codec === VideoCodec.H264) {
          const stillImages = await this.createThumbnails({
            source: linkedInputUrl || inputFile, useURLInput: this.UseURLInput, outputDir: parsedInput.dir, duration: videoDuration, isHDR: isHDRVideo,
            hdrSource: { transfer: hdrTransfer, maxCll: hdrParams?.maxCll, masteringMaxLuminance: hdrParams?.masteringMaxLuminance }, jobId: job.id
          });
          const syncThumbnails = !!job.data.update;
          const rcloneMoveThumbArgs = this.createRcloneMoveThumbArgs(transcodeDir, job.data.storage, job.data._id, syncThumbnails);
          await this.uploadMedia(rcloneMoveThumbArgs, job.id);
          if (stillImages)
            await this.videoResultQueue.add('add-still-images', { ...this.generateStatus(job), stillImages });
        }
      }

      if (job.data.replaceStreams?.length) {
        this.logger.info('Removing old streams');
        for (let i = 0; i < job.data.replaceStreams.length; i++) {
          await rcloneHelper.deletePath(rcloneConfigFile, rcloneDir,
            job.data.storage, `${job.data._id}/${job.data.replaceStreams[i]}`, (args => {
              this.logger.info('rclone ' + args.join(' '));
            }))
        }
      }
      // Check uploaded files
      this.logger.info('Checking uploaded files');
      const checkFilesExclusion = `${this.thumbnailFolder}/**`;
      let uploadedFiles = await this.findUploadedFiles(job.data.storage, job.data._id, job.id, checkFilesExclusion);
      let listAttempt = 1;
      // 1 source file (0 for linked source), 3 audio files, and video files
      const expectedVideoFiles = !job.data.advancedOptions?.audioOnly ? availableQualityList.length : 0;
      const expectedAudioFiles = !job.data.advancedOptions?.videoOnly ? 3 : 0;
      const totalExpectedFiles = expectedVideoFiles + (job.data.linkedStorage ? 0 : 1) + expectedAudioFiles;
      const maxTries = 5;
      while (uploadedFiles.length < totalExpectedFiles && listAttempt < maxTries) {
        uploadedFiles = await this.findUploadedFiles(job.data.storage, job.data._id, job.id, checkFilesExclusion);
        listAttempt++;
      }
      this.logger.info(`${uploadedFiles.length}/${totalExpectedFiles} files uploaded`);
    } catch (e) {
      console.error(e);
      this.logger.error(JSON.stringify(e));
      if (e === RejectCode.JOB_CANCEL) {
        this.logger.info(`Received cancel signal from job id: ${job.id}`);
        //await this.kamplexApiService.ensureProducerAppIsOnline(job.data.producerUrl);
        //await this.videoResultQueue.add('cancelled-encoding', this.generateStatus(job));
        return {};
      }
      const statusError = await this.generateStatusError(StatusCode.ENCODE_VIDEO_FAILED, job);
      throw new Error(statusError.errorCode);
    } finally {
      this.logger.info('Cleaning up');
      await hdrDynamicMetadataHelper.cleanup(sourceMetadata.hdrDynamicMetadata);
      await fileHelper.deleteFolder(transcodeDir);
      // Remove remux file if exist
      if (remuxFileName) {
        this.logger.info(`Removing remux file: ${remuxFileName}`);
        await rcloneHelper.deleteFile(rcloneConfigFile, rcloneDir, job.data.storage, `${job.data._id}/${remuxFileName}`, (args => {
          this.logger.info('rclone ' + args.join(' '));
        }));
      }
      this.setTranscoderPriority(0);
      this.logger.info('Completed');
    }
    await this.kamplexApiService.ensureProducerAppIsOnline(job.data.producerUrl);
    await this.videoResultQueue.add('finished-encoding', this.generateStatus(job));
    return {};
  }

  addToCanceled(jobData: IJobData) {
    const jobIds = jobData.id ? [jobData.id] : (jobData.ids || []);
    const ids = Array.from(new Set(jobIds));
    // The time comes from the API so it is on the same clock as job.timestamp
    const canceledAt = jobData.canceledAt ?? Date.now();
    for (const id of ids) {
      const strId = String(id);
      // Set again so a repeated cancel moves to the end of the list
      this.CanceledJobIds.delete(strId);
      this.CanceledJobIds.set(strId, canceledAt);
      if (this.CanceledJobIds.size > 1000) {
        const firstItem = this.CanceledJobIds.keys().next().value;
        if (firstItem)
          this.CanceledJobIds.delete(firstItem);
      }
      this.cancelEmitter.emit(`cancel-${strId}`);
    }
    this.saveCanceledJobIds();
    return jobData;
  }

  private async saveCanceledJobIds() {
    try {
      await fileHelper.writeAllText(this.canceledJobsFilePath, JSON.stringify(Object.fromEntries(this.CanceledJobIds)), 'utf-8');
    } catch (e) {
      this.logger.error(`Failed to save canceled jobs list: ${e.message}`)
    }
  }

  // Only a split segment can be retried, a request at any other time is refused so it cannot hit a later encode
  setRetryEncoding() {
    if (!this.CanRetryEncoding)
      return false;
    this.RetryEncoding = true;
    return true;
  }

  private resetRetryEncoding() {
    this.CanRetryEncoding = false;
    this.RetryEncoding = false;
  }

  getTranscoderPriority() {
    return this.TranscoderPriority;
  }

  private setTranscoderPriority(priority: number) {
    this.TranscoderPriority = priority;
  }

  private async readSourceMetadata(options: ReadSourceMetadataOptions): Promise<SourceMetadata> {
    const { inputFile, transcodeDir, parsedInput, videoCodec, exactFps, hdrParams, allowTemporaryCopy, job } = options;
    let source = options.source;
    let isURL = options.isURL;
    let temporaryFile: string | null = null;

    if (isURL && allowTemporaryCopy) {
      const alreadyDownloaded = await fileHelper.fileExists(inputFile);
      if (!alreadyDownloaded && this.SplitEncoding)
        temporaryFile = await this.downloadMetadataSource(inputFile, transcodeDir, job);
      if (alreadyDownloaded || temporaryFile) {
        source = inputFile;
        isURL = false;
      }
    }

    const needsPipe = isURL || path.extname(source).toLowerCase() !== '.mkv';

    try {
      const hdrDynamicMetadata = await this.extractHdrDynamicMetadata(source, needsPipe, isURL, parsedInput,
        videoCodec, hdrParams, job);
      const frameIndex = await this.createSourceFrameIndex(source, isURL, exactFps);
      return { hdrDynamicMetadata, frameIndex };
    } finally {
      if (temporaryFile) {
        this.logger.info(`Removing temporary source copy: ${temporaryFile}`);
        await fileHelper.deleteFile(temporaryFile);
      }
    }
  }

  private async downloadMetadataSource(inputFile: string, transcodeDir: string, job: Job<IVideoData>) {
    // File size + 2GB reserved
    const hasFreeSpace = await diskSpaceUtil.hasFreeSpaceForSize(job.data.size, transcodeDir, 2147483648);
    if (!hasFreeSpace) {
      this.logger.warning('Not enough disk space for a temporary source copy, reading metadata from URL');
      return null;
    }
    this.logger.info(`Downloading source for metadata: ${job.data.filename}`);
    try {
      const downloadStorage = job.data.linkedStorage || job.data.storage;
      await rcloneHelper.downloadFile(this.configService.get<string>('RCLONE_CONFIG_FILE'),
        this.configService.get<string>('RCLONE_DIR'), downloadStorage, job.data.path, job.data.filename,
        transcodeDir, !!job.data.linkedStorage, (args => {
          this.logger.info('rclone ' + args.join(' '));
        }));
      if (job.data.linkedStorage)
        await fileHelper.renameFile(`${transcodeDir}/${job.data.filename}`, inputFile);
      return inputFile;
    } catch (e) {
      this.logger.warning(`Failed to download the source for metadata: ${e.message}`);
      await fileHelper.deleteFile(inputFile);
      return null;
    }
  }

  private async createSourceFrameIndex(inputFile: string, useURLInput: boolean, exactFps: string) {
    if (!this.SplitEncoding)
      return null;
    this.logger.info(`Reading frame timestamps: ${inputFile}`);
    return hdrDynamicMetadataHelper.createFrameIndex({
      inputFile,
      ffmpegDir: this.configService.get<string>('FFMPEG_DIR'),
      exactFps,
      useURLInput,
      logFn: (message) => { this.logger.info(message) }
    });
  }

  private async extractHdrDynamicMetadata(inputFile: string, useFFmpegPipe: boolean, useURLInput: boolean, parsedInput: path.ParsedPath,
    videoCodec: string, hdrParams: ParsedHDRMetadataResult | null, job: Job<IVideoData>): Promise<ExtractedHDRDynamicMetadata> {
    const empty: ExtractedHDRDynamicMetadata = { hdr10PlusJsonFile: null };
    const hdrToolsDir = this.configService.get<string>('HDRTOOLS_DIR');
    if (!hdrToolsDir || !hdrParams || !(hdrParams.hdrFormat & HDRFormat.HDR10_PLUS))
      return empty;
    if (!['hevc', 'h265'].includes(videoCodec)) {
      this.logger.info(`Source codec '${videoCodec}' is not H265, skipping dynamic HDR metadata extraction`);
      return empty;
    }
    this.logger.info(`Extracting dynamic HDR metadata from: ${inputFile}`);
    this.setTranscoderPriority(1);
    try {
      return await hdrDynamicMetadataHelper.extract({
        inputFile,
        outputDir: parsedInput.dir,
        outputBaseName: parsedInput.name,
        hdrFormat: hdrParams.hdrFormat,
        hdrToolsDir,
        ffmpegDir: this.configService.get<string>('FFMPEG_DIR'),
        useFFmpegPipe,
        useURLInput,
        onCancel: (stop) => this.createCancelJobChecker(job.id, stop),
        logFn: (message) => { this.logger.info(message) }
      });
    } catch (e) {
      if (e === RejectCode.JOB_CANCEL)
        throw e;
      const message = (<{ message?: string }>e)?.message || e.toString();
      this.logger.warning(`Failed to extract dynamic HDR metadata: ${message}`);
      return empty;
    } finally {
      this.setTranscoderPriority(0);
    }
  }

  private async encodeAudioByTrack(options: EncodeAudioByTrackOptions) {
    const { inputFile, parsedInput, inputFileUrl, type, audioTrack, audioAACParams, audioOpusParams, isDefault, downmix, language, manifest, job } = options;
    const aacType = type === 'normal' ? AudioCodec.AAC : AudioCodec.AAC_SURROUND;
    const opusType = type === 'normal' ? AudioCodec.OPUS : AudioCodec.OPUS_SURROUND;
    this.logger.info('Audio codec: AAC');
    const audioDuration = audioTrack.duration ? Math.trunc(+audioTrack.duration) : 0;
    const audioChannels = audioTrack.channels || (type === 'normal' ? 2 : 0);
    const audioTitle = audioTrack.tags?.title || null;
    let downmixFilter: string | undefined;
    if (downmix) {
      const plan = buildDownmixPlan(audioTrack.channel_layout, audioChannels);
      if (!plan.supported)
        this.logger.warning(`Downmix layout '${plan.layout}' has unmapped channels: ${plan.unmappedChannels.join(', ')}, skipping deterministic matrix in favour of automatic stereo fold`);
      let measurement: LoudnessMeasurement | null = null;
      this.setTranscoderPriority(1);
      try {
        measurement = await audioLoudnessHelper.measureDownmix({
          inputFile: inputFileUrl || inputFile,
          audioStreamIndex: audioTrack.index,
          matrix: plan.matrix,
          ffmpegDir: this.configService.get<string>('FFMPEG_DIR'),
          useURLInput: this.UseURLInput,
          onCancel: (stop) => this.createCancelJobChecker(job.id, stop),
          logFn: (message) => { this.logger.info(message) }
        });
      } catch (e) {
        if (e === RejectCode.JOB_CANCEL)
          throw e;
        this.logger.warning(`Failed to measure downmix loudness: ${e.message}`);
      } finally {
        this.setTranscoderPriority(0);
      }
      const gain = computeDownmixGain(measurement);
      downmixFilter = buildDownmixFilter(plan, gain);
      this.logger.info(`Downmix layout: ${plan.layout}, source I: ${measurement?.sourceI ?? 'n/a'}, downmix I: ${measurement?.downmixI ?? 'n/a'}, downmix TP: ${measurement?.downmixTP ?? 'n/a'}, gain: ${gain}dB`);
    }
    await this.encodeAudio({
      inputFile, parsedInput, inputFileUrl, sourceInfo: { duration: audioDuration, channels: audioChannels, language, title: audioTitle },
      audioTrackIndex: audioTrack.index, codec: aacType, isDefault, downmix, downmixFilter, audioParams: audioAACParams,
      manifest, job
    });
    // Only encode opus surround if the source audio has 5 (4.1), 6 (5.1), 7 (6.1) or 8 (7.1) channels
    if (type === 'normal' || [5, 6, 7, 8].includes(audioChannels)) {
      this.logger.info('Audio codec: OPUS');
      await this.encodeAudio({
        inputFile, parsedInput, inputFileUrl, sourceInfo: { duration: audioDuration, channels: audioChannels, language, title: audioTitle },
        audioTrackIndex: audioTrack.index, codec: opusType, isDefault: false, downmix, downmixFilter, audioParams: audioOpusParams,
        manifest, job
      });
    }
  }

  private async encodeAudio(options: EncodeAudioOptions) {
    const { inputFile, parsedInput, inputFileUrl, sourceInfo, audioTrackIndex, codec, isDefault, downmix, downmixFilter, audioParams, manifest, job } = options;
    const streamId = await createSnowFlakeId();

    const audioBaseName = `${parsedInput.name}_audio_${audioTrackIndex}`;
    const encodedAudioFileName = `${audioBaseName}.mp4`;
    const preparedAudioFileName = `${audioBaseName}.mp4`;
    const manifestFileName = `${audioBaseName}.m3u8`;
    const mpdManifestFileName = `${audioBaseName}.mpd`;
    const playlistFileName = `${audioBaseName}_1.m3u8`;

    const audioArgs = this.createAudioEncodingArgs({
      inputFile: inputFileUrl || inputFile, parsedInput, audioParams, codec, channels: sourceInfo.channels,
      downmix, downmixFilter, audioIndex: audioTrackIndex, outputFileName: encodedAudioFileName
    });

    this.setTranscoderPriority(1);
    await this.encodeMedia(audioArgs, sourceInfo.duration, job.id);
    await this.prepareMediaFile(encodedAudioFileName, preparedAudioFileName, parsedInput, `${audioBaseName}_temp`, manifestFileName, job);
    this.setTranscoderPriority(0);

    this.logger.info(`Reading audio data: ${preparedAudioFileName}, ${mpdManifestFileName}, ${playlistFileName} and ${manifestFileName}`);
    const audioInfo = await ffmpegHelper.probeMedia(`${parsedInput.dir}/${preparedAudioFileName}`, this.configService.get<string>('FFMPEG_DIR'));
    const audioTrack = audioInfo.streams.find(s => s.codec_type === 'audio');
    const audioMIInfo = await mediaInfoHelper.getMediaInfo(`${parsedInput.dir}/${preparedAudioFileName}`,
      this.configService.get<string>('MEDIAINFO_DIR'));
    const audioMITrack = audioMIInfo.media.track.find(s => s['@type'] === 'Audio');
    if (!audioTrack || !audioMITrack)
      throw new Error('Failed to get encoded audio info');
    await manifest.appendAudioPlaylist({
      mpdPath: `${parsedInput.dir}/${mpdManifestFileName}`,
      m3u8PlaylistPath: `${parsedInput.dir}/${playlistFileName}`,
      format: audioMITrack.Format,
      mimeType: 'audio/mp4',
      isDefault: isDefault,
      language: sourceInfo.language || audioMITrack.Language,
      title: sourceInfo.title,
      channels: +audioMITrack.Channels || audioTrack.channels || 2,
      samplingRate: +audioMITrack.SamplingRate || +audioTrack.sample_rate || 0,
      codec: codec,
      uri: `${streamId}/${preparedAudioFileName}`
    });

    const rcloneMoveArgs = this.createRcloneMoveArgs(`${parsedInput.dir}/${preparedAudioFileName}`,
      `${job.data.storage}:${job.data._id}/${streamId}`);
    await this.uploadMedia(rcloneMoveArgs, job.id);

    await this.kamplexApiService.ensureProducerAppIsOnline(job.data.producerUrl);
    await this.videoResultQueue.add('add-stream-audio', {
      ...job.data,
      jobId: job.id,
      progress: {
        sourceId: job.data._id,
        streamId: streamId,
        fileName: preparedAudioFileName,
        codec: codec,
        channels: +audioMITrack.Channels || audioTrack.channels || 2,
      }
    });
  }

  private async encodeByCodec(options: EncodeVideoOptions) {
    const {
      inputFile, parsedInput, inputFileUrl, sourceInfo, qualityList, encodingSettings, advancedSettings = {}, codec, videoParams,
      manifest, job
    } = options;
    this.SuppressSvtConsole = false;
    // Merge default encoding settings with override settings
    if (advancedSettings.overrideSettings) {
      advancedSettings.overrideSettings.forEach(os => {
        const qualitySettings = encodingSettings.find(s => s.quality === os.quality);
        if (qualitySettings)
          Object.assign(qualitySettings, os);
      });
    }
    for (let i = 0; i < qualityList.length; i++) {
      await this.transcoderApiService.checkAndWaitForTranscoderPriority();
      this.logger.info(`Processing video quality: ${qualityList[i]}`);
      const streamId = await createSnowFlakeId();
      const perQualitySettings = encodingSettings.find(s => s.quality === qualityList[i]);
      const videoBaseName = `${parsedInput.name}_${qualityList[i]}`;
      const encodedVideoFileName = codec === VideoCodec.AV1 && sourceInfo.isHDR ? `${videoBaseName}.mkv` : `${videoBaseName}.mp4`;
      const preparedVideoFileName = `${videoBaseName}.mp4`;
      const manifestFileName = `${videoBaseName}.m3u8`;
      const mpdManifestFileName = `${videoBaseName}.mpd`;
      const playlistFileName = `${videoBaseName}_1.m3u8`;
      try {
        if (!this.SplitEncoding) {
          this.setTranscoderPriority(1);
          if (codec === VideoCodec.H264 || codec === VideoCodec.H265 || codec === VideoCodec.AV1) {
            const crfKey = codec === VideoCodec.AV1 ? 'cq' : 'crf';
            const videoArgs = this.createVideoEncodingArgs({
              inputFile: inputFileUrl || inputFile, parsedInput, codec, quality: qualityList[i], videoParams,
              sourceInfo, crfKey, advancedSettings, encodingSetting: perQualitySettings, outputFileName: encodedVideoFileName
            });
            await this.encodeMedia(videoArgs, sourceInfo.duration, job.id);
          } else {
            // Pass 1 params
            const videoPass1Args = this.createTwoPassesVideoEncodingArgs({
              inputFile: inputFileUrl || inputFile, parsedInput, codec, quality: qualityList[i], videoParams,
              sourceInfo, crfKey: 'cq', advancedSettings, encodingSetting: perQualitySettings, pass: 1,
              outputFileName: encodedVideoFileName
            });
            // Pass 2 params
            const videoPass2Args = this.createTwoPassesVideoEncodingArgs({
              inputFile: inputFileUrl || inputFile, parsedInput, codec, quality: qualityList[i], videoParams,
              sourceInfo, crfKey: 'cq', advancedSettings, encodingSetting: perQualitySettings, pass: 2,
              outputFileName: encodedVideoFileName
            });

            await this.encodeMedia(videoPass1Args, sourceInfo.duration, job.id);
            await this.encodeMedia(videoPass2Args, sourceInfo.duration, job.id);
          }
          this.setTranscoderPriority(0);
        } else {
          const segmentDuration = +this.configService.get('SPLIT_SEGMENT_DURATION') || 30;
          await this.splitAndEncodeVideo(options, qualityList[i], perQualitySettings, segmentDuration, encodedVideoFileName);
        }

        this.setTranscoderPriority(1);
        await this.prepareMediaFile(encodedVideoFileName, preparedVideoFileName, parsedInput, `${videoBaseName}_temp`, manifestFileName, job);
        this.setTranscoderPriority(0);

        this.logger.info(`Reading video data: ${preparedVideoFileName}, ${mpdManifestFileName}, ${playlistFileName} and ${manifestFileName}`);
        const videoMIInfo = await mediaInfoHelper.getMediaInfo(`${parsedInput.dir}/${preparedVideoFileName}`,
          this.configService.get<string>('MEDIAINFO_DIR'));
        const generalMITrack = videoMIInfo.media.track.find(s => s['@type'] === 'General');
        const videoMITrack = videoMIInfo.media.track.find(s => s['@type'] === 'Video');
        if (!videoMITrack)
          throw new Error('Failed to get encoded video info');
        manifest.appendVideoPlaylist({
          mpdPath: `${parsedInput.dir}/${mpdManifestFileName}`,
          m3u8PlaylistPath: `${parsedInput.dir}/${playlistFileName}`,
          width: +videoMITrack.Width || 0,
          height: +videoMITrack.Height || 0,
          format: videoMITrack.Format,
          mimeType: 'video/mp4',
          language: sourceInfo.language || videoMITrack.Language,
          frameRate: +videoMITrack.FrameRate || +generalMITrack?.FrameRate,
          codec: codec,
          uri: `${streamId}/${preparedVideoFileName}`
        });

        const rcloneMoveArgs = this.createRcloneMoveArgs(`${parsedInput.dir}/${preparedVideoFileName}`,
          `${job.data.storage}:${job.data._id}/${streamId}`);
        await this.uploadMedia(rcloneMoveArgs, job.id);

        // Save and upload manifest file
        await this.saveManifestFile(manifest, parsedInput.dir, codec, job, sourceInfo);
      } catch (e) {
        const rcloneDir = this.configService.get<string>('RCLONE_DIR');
        const rcloneConfig = this.configService.get<string>('RCLONE_CONFIG_FILE');
        console.error(e);
        this.logger.error(JSON.stringify(e));
        this.logger.info('Removing unprocessed file');
        try {
          await rcloneHelper.deletePath(rcloneConfig, rcloneDir, job.data.storage, `${job.data._id}/${streamId}`, (args => {
            this.logger.info('rclone ' + args.join(' '));
          }));
        } catch (e) {
          console.error(e);
          this.logger.error(JSON.stringify(e));
        }
        throw e;
      }

      await this.kamplexApiService.ensureProducerAppIsOnline(job.data.producerUrl);
      await this.videoResultQueue.add('add-stream-video', {
        ...job.data,
        jobId: job.id,
        progress: {
          sourceId: job.data._id,
          streamId: streamId,
          fileName: preparedVideoFileName,
          codec: codec,
          quality: qualityList[i],
          hdrFormat: sourceInfo.hdrParams?.hdrFormat
        }
      });
    }
  }

  private async splitAndEncodeVideo(options: EncodeVideoOptions, quality: number, perQualitySettings: IEncodingSetting, segmentDuration: number = 30, outputFileName: string) {
    const { inputFile, parsedInput, inputFileUrl, sourceInfo, advancedSettings = {}, codec, videoParams, job } = options;
    this.SuppressSvtConsole = false;
    const segmentFolder = `${parsedInput.dir}/${SPLIT_SEGMENT_FOLDER}`;
    const concatSegmentFile = `${segmentFolder}/${CONCAT_SEGMENT_FILE}`;
    const segments = planSegments(sourceInfo.duration, segmentDuration, sourceInfo.frameIndex);
    const totalSegments = segments.length;
    this.logger.info(`Total segments: ${totalSegments}` +
      (segments[0]?.frameCount != null ? ` (cut by frame count, ${sourceInfo.frameIndex.source})` : ' (cut by duration)'));

    //Create segment folder
    await fileHelper.createDir(segmentFolder);
    this.setTranscoderPriority(1);

    for (const segment of segments) {
      const i = segment.index;
      // const handleSegmentError = () => {
      //   this.logger.info('Received error 139 from FFmpeg');
      //   const oldTotalSegments = totalSegments;
      //   // Reduce duration by 10 second, but not below 10
      //   segmentDuration = Math.max(10, segmentDuration - 10);
      //   totalSegments = Math.ceil(sourceInfo.duration / segmentDuration);
      //   if (totalSegments !== oldTotalSegments)
      //     i = Math.ceil(i * totalSegments / oldTotalSegments);
      //   this.logger.info(`New segment duration: ${segmentDuration}, total segments: ${totalSegments}, segment: ${i + 1}`);
      // };
      // Output mkv for dynamic HDR retention when muxing with mp4box, otherwise use mp4 due to H264 compability
      const segmentFileName = codec === VideoCodec.AV1 && sourceInfo.isHDR ? `${quality}_${i}.mkv` : `${quality}_${i}.mp4`;
      const segmentFileSubPath = `${SPLIT_SEGMENT_FOLDER}/${segmentFileName}`;
      // Create segment for HDR10+ JSON
      const segmentHdr10PlusJsonFile = await hdrDynamicMetadataHelper.createSegmentJson({
        jsonFile: sourceInfo.hdrDynamicMetadata?.hdr10PlusJsonFile,
        outputFile: `${segmentFolder}/${quality}_${i}_hdr10plus.json`,
        startFrame: segment.startFrame,
        frameCount: segment.frameCount,
        logFn: (message) => { this.logger.warning(`Segment ${i + 1}: ${message}`) }
      });
      let segmentFrames: number | null = null;
      // Wait until the primary transcoder is not busy
      while (true) {
        await this.transcoderApiService.checkAndWaitForTranscoderPriority();
        const startTime = segment.startTime;
        this.logger.info(`Segments ${i + 1}/${totalSegments}`);
        this.CanRetryEncoding = true;
        if (codec === VideoCodec.H264 || codec === VideoCodec.H265 || codec === VideoCodec.AV1) {
          const crfKey = codec === VideoCodec.AV1 ? 'cq' : 'crf';
          const videoArgs = this.createVideoEncodingArgs({
            inputFile: inputFileUrl || inputFile, parsedInput, codec, quality, videoParams,
            sourceInfo, crfKey, advancedSettings, encodingSetting: perQualitySettings, splitFrom: startTime.toString(),
            splitDuration: segmentDuration.toString(), splitFrames: segment.frameCount, segmentIndex: i,
            hdr10PlusJsonFile: segmentHdr10PlusJsonFile,
            outputFileName: segmentFileSubPath
          });
          try {
            const encodingResult = await this.encodeMedia(videoArgs, segmentDuration, job.id);
            segmentFrames = encodingResult?.frame ?? null;
          } catch (e) {
            if (e === RejectCode.RETRY_ENCODING) {
              this.logger.info('Retrying encoding (user input)');
              continue;
            } else if (e === RejectCode.ENCODING_TIMEOUT) {
              this.logger.info('Retrying encoding (timed out)');
              continue;
            } else if (e.code) {
              // Handle encoding error
              this.logger.info(`Received error ${e.code} from FFmpeg, retrying...`);
              await new Promise(r => setTimeout(r, 30_000));
              continue;
            }
            throw e;
          }
        } else {
          // Pass 1 params
          const videoPass1Args = this.createTwoPassesVideoEncodingArgs({
            inputFile: inputFileUrl || inputFile, parsedInput, codec, quality, videoParams,
            sourceInfo, crfKey: 'cq', advancedSettings, encodingSetting: perQualitySettings, pass: 1, splitFrom: startTime.toString(),
            splitDuration: segmentDuration.toString(), splitFrames: segment.frameCount, segmentIndex: i,
            hdr10PlusJsonFile: segmentHdr10PlusJsonFile,
            outputFileName: segmentFileSubPath
          });
          // Pass 2 params
          const videoPass2Args = this.createTwoPassesVideoEncodingArgs({
            inputFile: inputFileUrl || inputFile, parsedInput, codec, quality, videoParams,
            sourceInfo, crfKey: 'cq', advancedSettings, encodingSetting: perQualitySettings, pass: 2, splitFrom: startTime.toString(),
            splitDuration: segmentDuration.toString(), splitFrames: segment.frameCount, segmentIndex: i,
            hdr10PlusJsonFile: segmentHdr10PlusJsonFile,
            outputFileName: segmentFileSubPath
          });
          try {
            await this.encodeMedia(videoPass1Args, segmentDuration, job.id);
            const encodingResult = await this.encodeMedia(videoPass2Args, segmentDuration, job.id);
            segmentFrames = encodingResult?.frame ?? null;
          } catch (e) {
            if (e === RejectCode.RETRY_ENCODING) {
              this.logger.info('Retrying encoding (user input)');
              continue;
            } else if (e === RejectCode.ENCODING_TIMEOUT) {
              this.logger.info('Retrying encoding (timed out)');
              continue;
            } else if (e.code) {
              this.logger.info(`Received error ${e.code} from FFmpeg, retrying...`);
              await new Promise(r => setTimeout(r, 30_000));
              continue;
            }
            throw e;
          }
        }
        this.resetRetryEncoding();
        break;
      }

      // Skip merging empty segments
      if (segmentFrames === 0) {
        this.logger.warning(`Segment ${i + 1}/${totalSegments} encoded no frames, skipping merge`);
        continue;
      }
      await fileHelper.appendToFile(concatSegmentFile, `file ${segmentFileName}\n`);
    }

    // Merge back
    const concatSegmentArgs = this.createConcatSegmentArgs(concatSegmentFile, parsedInput, outputFileName);
    await this.encodeMedia(concatSegmentArgs, sourceInfo.duration, job.id);
    this.setTranscoderPriority(0);

    // Remove segment folder
    await fileHelper.deleteFolder(segmentFolder);
  }

  @Cron('0 0 */5 * *')
  async handleInactiveRefreshToken() {
    // Runs every 5 days
    // Try to refresh all inactive tokens
    this.logger.info('Running scheduled token refresh');
    const rcloneDir = this.configService.get<string>('RCLONE_DIR');
    const rcloneConfig = this.configService.get<string>('RCLONE_CONFIG_FILE');
    const remoteList = await rcloneHelper.findAllRemotes(rcloneConfig, rcloneDir);
    if (!remoteList.length) return;
    await rcloneHelper.refreshRemoteTokens(rcloneConfig, rcloneDir, remoteList, args => {
      this.logger.info('rclone ' + args.join(' '));
    });
  }

  private async prepareMediaFile(inputFileName: string, outputFileName: string, parsedInput: path.ParsedPath, tempFileName: string,
    playlistName: string, job: Job<IVideoData>) {
    this.logger.info(`Preparing media file: ${inputFileName}`);
    // Trim saved file name
    const trimmedFileName = job.data.linkedStorage ? stringHelper.trimSlugFilename(job.data.filename) : job.data.filename;
    const inputFilePath = `${parsedInput.dir}/${inputFileName}`;
    const outputFilePath = `${parsedInput.dir}/${outputFileName}`;
    const inputSourceFile = `${parsedInput.dir}/${trimmedFileName}`;
    const hasFreeSpace = await diskSpaceUtil.hasFreeSpaceToCopyFile(inputFilePath, parsedInput.dir);
    if (!hasFreeSpace) {
      this.logger.warning(`Not enough disk space to duplicate file, deleting: ${trimmedFileName} temporary`);
      await fileHelper.deleteFile(inputSourceFile);
    }
    const mp4boxPackArgs = this.createMP4BoxPackArgs(inputFilePath, parsedInput, tempFileName, playlistName);
    await this.packageMedia(mp4boxPackArgs, job.id);
    await fileHelper.deleteFile(inputFilePath);
    const tempFilePath = `${parsedInput.dir}/${tempFileName}.mp4`;
    await fileHelper.renameFile(tempFilePath, outputFilePath);
    if (!hasFreeSpace) {
      this.logger.info(`Redownloading: ${job.data.filename}`);
      const rcloneDir = this.configService.get<string>('RCLONE_DIR');
      const rcloneConfigFile = this.configService.get<string>('RCLONE_CONFIG_FILE');
      const downloadStorage = job.data.linkedStorage || job.data.storage;
      await rcloneHelper.downloadFile(rcloneConfigFile, rcloneDir, downloadStorage, job.data.path, job.data.filename,
        parsedInput.dir, !!job.data.linkedStorage,
        (args => {
          this.logger.info('rclone ' + args.join(' '));
        }));
      if (job.data.linkedStorage) {
        // Set trimmed file name
        await fileHelper.renameFile(`${parsedInput.dir}/${job.data.filename}`, inputSourceFile);
      }
    }
  }

  private async saveManifestFile(manifest: StreamManifest, transcodeDir: string, codec: number, job: Job<IVideoData>, sourceInfo?: VideoSourceInfo) {
    const manifestFileName = `manifest_${codec}.json`;
    const manifestFilePath = `${transcodeDir}/${manifestFileName}`;
    const streamId = await createSnowFlakeId();
    this.logger.info(`Generating manifest file: ${manifestFileName}`);
    await manifest.saveFile(manifestFilePath);
    const rcloneMoveManifestArgs = this.createRcloneMoveArgs(manifestFilePath, `${job.data.storage}:${job.data._id}/${streamId}`);
    await this.uploadMedia(rcloneMoveManifestArgs, job.id);
    await this.videoResultQueue.add('add-stream-manifest', {
      ...job.data,
      jobId: job.id,
      progress: {
        sourceId: job.data._id,
        streamId: streamId,
        fileName: manifestFileName,
        codec: codec,
        hdrFormat: sourceInfo?.hdrParams?.hdrFormat
      }
    });
  }

  private createAudioEncodingArgs(options: CreateAudioEncodingArgsOptions) {
    const { inputFile, parsedInput, audioParams, codec, channels, downmix, downmixFilter, audioIndex, outputFileName } = options;
    const bitrate = AudioCodec.OPUS === codec ? 128 : AudioCodec.OPUS_SURROUND === codec ? 64 * channels : 0;
    const args: string[] = [
      '-hide_banner', '-y',
      '-progress', 'pipe:1',
      '-loglevel', 'error',
      '-i', inputFile,
      '-vn'
    ];
    if (this.UseURLInput) {
      args.push(...ffmpegHelper.urlInputArgs());
    }
    if (bitrate > 0) {
      args.push('-b:a', `${bitrate}K`);
    }
    args.push(...audioParams);
    if (downmix) {
      if (downmixFilter)
        args.push('-af', downmixFilter);
      else
        args.push('-ac', '2');
    } else if (channels > 2) {
      if (channels >= 8) {
        args.push('-ch_layout', '7.1');
      } else {
        args.push('-ac', channels.toString());
      }
      if (codec === AudioCodec.OPUS_SURROUND) {
        args.push('-mapping_family', '1');
      }
    }
    args.push(
      '-map', `0:${audioIndex}`,
      //'-map_metadata', '-1',
      '-map_chapters', '-1',
      '-f', 'mp4',
      `${parsedInput.dir}/${outputFileName}`
    );
    return args;
  }

  private createVideoEncodingArgs(options: CreateVideoEncodingArgsOptions) {
    const { inputFile, parsedInput, codec, quality, videoParams, sourceInfo, crfKey, advancedSettings, encodingSetting,
      splitFrom, splitDuration, splitFrames, hdr10PlusJsonFile, outputFileName } = options;
    const gopSize = Math.round(sourceInfo.fps ? sourceInfo.fps * 2 : 48).toString();
    const bitDepth = codec === VideoCodec.H264 ? 8 : 10;
    const hdrTonemap = codec === VideoCodec.H264 && sourceInfo.isHDR;
    const useLibplacebo = hdrTonemap && this.UseLibplacebo;
    const videoFilters = this.resolveVideoFilters({
      quality,
      hdrTonemap,
      bitDepth,
      sourceInfo,
      useLibplacebo
    });
    const args: string[] = [
      '-hide_banner', '-y',
      ...(useLibplacebo ? LIBPLACEBO_HW_DEVICE_ARGS : []),
      ...this.VideoInputParams,
      '-progress', 'pipe:1',
      '-loglevel', 'error'
    ];
    if (this.UseURLInput) {
      args.push(...ffmpegHelper.urlInputArgs());
    }
    splitFrom && args.push('-ss', splitFrom);
    args.push('-i', inputFile);;
    if (splitFrames) args.push('-frames:v', splitFrames.toString());
    else splitDuration && args.push('-t', splitDuration);
    args.push(
      ...videoParams,
      '-g', gopSize,
      '-keyint_min', gopSize,
      '-sc_threshold', '0'
    );
    if (encodingSetting)
      this.resolveEncodingSettings(args, encodingSetting, sourceInfo, crfKey);
    if (codec === VideoCodec.H264)
      this.resolveH264Params(args, advancedSettings, quality, sourceInfo);
    else if (codec === VideoCodec.H265)
      this.resolveH265Params(args, sourceInfo, advancedSettings, encodingSetting, hdr10PlusJsonFile);
    else if (codec === VideoCodec.AV1)
      this.resolveSVTAV1Params(args, sourceInfo, advancedSettings, hdr10PlusJsonFile);
    args.push(
      '-map', '0:v:0',
      //'-map_metadata', '-1',
      '-map_chapters', '-1',
      '-vf', videoFilters,
      //'-movflags', '+faststart',
      `${parsedInput.dir}/${outputFileName}`
    );
    return args;
  }

  private createTwoPassesVideoEncodingArgs(options: CreateVideoEncodingArgsOptions & { pass: number }) {
    const { inputFile, parsedInput, codec, quality, videoParams, sourceInfo, crfKey, advancedSettings, encodingSetting, pass,
      splitFrom, splitDuration, splitFrames, segmentIndex, hdr10PlusJsonFile, outputFileName } = options;
    const gopSize = Math.round(sourceInfo.fps ? sourceInfo.fps * 2 : 48).toString();
    const bitDepth = codec === VideoCodec.H264 ? 8 : 10;
    const videoFilters = this.resolveVideoFilters({ quality, hdrTonemap: false, bitDepth, sourceInfo });
    if (pass === 1) {
      const outputName = process.platform === 'win32' ? 'NUL' : '/dev/null';
      const args = [
        '-hide_banner', '-y',
        ...this.VideoInputParams,
        '-progress', 'pipe:1',
        '-loglevel', 'error'
      ];
      if (this.UseURLInput) {
        args.push(...ffmpegHelper.urlInputArgs());
      }
      splitFrom && args.push('-ss', splitFrom);
      args.push('-i', inputFile);
      if (splitFrames) args.push('-frames:v', splitFrames.toString());
      else splitDuration && args.push('-t', splitDuration);
      args.push(...videoParams,
        '-g', gopSize,
        '-keyint_min', gopSize,
        '-sc_threshold', '0'
      );
      if (encodingSetting)
        this.resolveEncodingSettings(args, encodingSetting, sourceInfo, crfKey);
      if (codec === VideoCodec.H264)
        this.resolveH264Params(args, advancedSettings, quality, sourceInfo);
      else if (codec === VideoCodec.H265)
        this.resolveH265Params(args, sourceInfo, advancedSettings, encodingSetting, hdr10PlusJsonFile);
      else if (codec === VideoCodec.AV1)
        this.resolveSVTAV1Params(args, sourceInfo, advancedSettings, hdr10PlusJsonFile);
      args.push(
        '-map', '0:v:0',
        '-vf', videoFilters,
        //'-movflags', '+faststart'
      );
      if (segmentIndex != null) {
        args.push('-passlogfile', `${parsedInput.dir}/${SPLIT_SEGMENT_FOLDER}/${parsedInput.name}_2pass.log`);
      } else {
        args.push('-passlogfile', `${parsedInput.dir}/${parsedInput.name}_2pass.log`);
      }
      args.push(
        '-pass', '1', '-an',
        '-f', 'null', outputName
      );
      return args;
    }
    const args = [
      '-hide_banner', '-y',
      ...this.VideoInputParams,
      '-progress', 'pipe:1',
      '-loglevel', 'error'
    ];
    if (this.UseURLInput) {
      args.push(...ffmpegHelper.urlInputArgs());
    }
    splitFrom && args.push('-ss', splitFrom);
    args.push('-i', inputFile);
    if (splitFrames) args.push('-frames:v', splitFrames.toString());
    else splitDuration && args.push('-t', splitDuration);
    args.push(
      ...videoParams,
      '-g', gopSize,
      '-keyint_min', gopSize,
      '-sc_threshold', '0'
    );
    if (encodingSetting)
      this.resolveEncodingSettings(args, encodingSetting, sourceInfo, crfKey);
    if (codec === VideoCodec.H264)
      this.resolveH264Params(args, advancedSettings, quality, sourceInfo);
    else if (codec === VideoCodec.H265)
      this.resolveH265Params(args, sourceInfo, advancedSettings, encodingSetting, hdr10PlusJsonFile);
    else if (codec === VideoCodec.AV1)
      this.resolveSVTAV1Params(args, sourceInfo, advancedSettings, hdr10PlusJsonFile);
    args.push(
      '-map', '0:v:0',
      //'-map_metadata', '-1',
      '-map_chapters', '-1',
      '-vf', videoFilters,
      //'-movflags', '+faststart'
    );
    if (segmentIndex != null) {
      args.push('-passlogfile', `${parsedInput.dir}/${SPLIT_SEGMENT_FOLDER}/${parsedInput.name}_2pass.log`);
    } else {
      args.push('-passlogfile', `${parsedInput.dir}/${parsedInput.name}_2pass.log`);
    }
    args.push(
      '-pass', '2',
      `${parsedInput.dir}/${outputFileName}`
    );
    return args;
  }

  private resolveEncodingSettings(args: string[], encodingSetting: IEncodingSetting, sourceInfo: VideoSourceInfo,
    crfKey: 'crf' | 'cq' = 'crf') {
    let crfValue = null;
    if (crfKey === 'crf')
      if (sourceInfo.codec === 'h265' || sourceInfo.codec === 'hevc')
        crfValue = encodingSetting.h265Crf;
      else
        crfValue = encodingSetting.crf;
    else if (crfKey === 'cq')
      crfValue = encodingSetting.cq;
    crfValue && args.push('-crf', crfValue.toString());
    // Should double the bitrate when the source codec isn't h264 (could be h265, vp9 or av1)
    const baseBitrate = sourceInfo.codec === 'h264' ? sourceInfo.bitrate : sourceInfo.bitrate * 2;
    if (encodingSetting.useLowerRate && baseBitrate > 0 && baseBitrate < encodingSetting.maxrate) {
      encodingSetting.maxrate && args.push('-maxrate', `${baseBitrate}K`);
      encodingSetting.bufsize && args.push('-bufsize', `${baseBitrate * 2}K`);
    } else {
      encodingSetting.maxrate && args.push('-maxrate', `${encodingSetting.maxrate}K`);
      encodingSetting.bufsize && args.push('-bufsize', `${encodingSetting.bufsize}K`);
    }
  }

  private resolveH264Params(args: string[], advancedSettings: AdvancedVideoSettings, quality: number, sourceInfo: VideoSourceInfo) {
    if (advancedSettings.h264Tune) {
      args.push('-tune', advancedSettings.h264Tune);
    }
    if (quality >= 1440) {
      // Find the best h264 profile level for > 2k resolution
      const level = ffmpegHelper.findH264ProfileLevel(sourceInfo.width, sourceInfo.height, quality, sourceInfo.fps);
      if (level !== null) {
        args.push('-level:v', level);
      }
    }
    if (sourceInfo.sourceH264Params) {
      const x264Params = mediaInfoHelper.createH264Params(sourceInfo.sourceH264Params, sourceInfo.height === quality);
      args.push('-x264-params', x264Params);
    }
  }

  private resolveH265Params(args: string[], sourceInfo: VideoSourceInfo, advancedSettings: AdvancedVideoSettings,
    encodingSetting?: IEncodingSetting, hdr10PlusJsonFile?: string | null) {
    if (advancedSettings.h264Tune === 'grain')
      args.push('-tune', 'grain');
    if (!sourceInfo.hdrParams)
      return;
    args.push(...sourceInfo.hdrParams.ffmpegParams);
    const x265Params: string[] = [];
    if (sourceInfo.hdrParams.x265Params)
      x265Params.push(sourceInfo.hdrParams.x265Params);
    const hdr10PlusParamPath = resolveHdr10PlusParamPath(hdr10PlusJsonFile,
      sourceInfo.hdrDynamicMetadata?.hdr10PlusJsonFile, (message) => { this.logger.warning(message) });
    if (hdr10PlusParamPath)
      x265Params.push(`dhdr10-info=${hdr10PlusParamPath}`);
    if (x265Params.length)
      args.push('-x265-params', x265Params.join(':'));
    if ((sourceInfo.hdrParams.hdrFormat & HDRFormat.DOLBY_VISION) && !encodingSetting?.maxrate) {
      const fallbackMaxrate = sourceInfo.bitrate > 0 ? sourceInfo.bitrate : 20000;
      this.logger.info(`Dolby Vision requires VBV, applying a ${fallbackMaxrate}K rate cap`);
      args.push('-maxrate', `${fallbackMaxrate}K`, '-bufsize', `${fallbackMaxrate * 2}K`);
    }
  }

  private resolveSVTAV1Params(args: string[], sourceInfo: VideoSourceInfo, advancedSettings: AdvancedVideoSettings,
    hdr10PlusJsonFile?: string | null) {
    const svtAv1Preset = this.configService.get<string>('SVT_AV1_PRESET');
    const svtAv1PsyDefaults = [
      'ac-bias=0.25', 'sharp-tx=0', 'qm-min=2', 'chroma-qm-min=4', 'tf-strength=1', 'qp-scale-compress-strength=1',
      'enable-variance-boost=1', 'variance-boost-strength=1', 'variance-octile=4', 'sharpness=1'
    ];
    const svtAV1PresetParams = {
      main: [
        'enable-overlays=1', 'film-grain=0', 'film-grain-denoise=0', 'scd=1', 'sharpness=0', 'enable-qm=1', 'qm-min=0',
        'enable-variance-boost=1',
      ],
      tritium: [...svtAv1PsyDefaults],
      hdr: [...svtAv1PsyDefaults]
    };
    const isGrainTune = advancedSettings.h264Tune === 'grain';
    const isPsyFork = svtAv1Preset === 'tritium' || svtAv1Preset === 'hdr';
    let svtAV1Params: string[];
    if (isGrainTune && isPsyFork) {
      svtAV1Params = ['tune=5'];
    } else {
      svtAV1Params = svtAv1Preset === 'tritium' ? svtAV1PresetParams.tritium :
        svtAv1Preset === 'hdr' ? svtAV1PresetParams.hdr : svtAV1PresetParams.main;
      svtAV1Params.push('tune=0');
    }
    if (sourceInfo.hdrParams) {
      args.push(...sourceInfo.hdrParams.ffmpegParams);
      svtAV1Params.push(sourceInfo.hdrParams.libsvtav1Params);
      const hdr10PlusParamPath = svtAv1Preset === 'tritium' ?
        resolveHdr10PlusParamPath(hdr10PlusJsonFile, sourceInfo.hdrDynamicMetadata?.hdr10PlusJsonFile,
          (message) => { this.logger.warning(message) }) : null;
      if (hdr10PlusParamPath)
        svtAV1Params.push(`hdr10plus-json=${hdr10PlusParamPath}`);
    } else {
      svtAV1Params.push(svtAv1Preset === 'main' ? 'luminance-qp-bias=30' : 'luminance-qp-bias=10');
    }
    const gopSize = Math.round(sourceInfo.fps ? sourceInfo.fps * 2 : 48).toString();
    svtAV1Params.push(`keyint=${gopSize}`);
    args.push('-svtav1-params', svtAV1Params.join(':'));
  }

  private resolveVideoFilters(options: ResolveVideoFiltersOptions) {
    const videoFilters: string[] = [];
    const useLibplacebo = options.hdrTonemap && options.useLibplacebo;
    const pixelFormat = pixelFormatForBitDepth(options.bitDepth);

    if (options.quality && !useLibplacebo) {
      videoFilters.push(`scale=-2:${options.quality}`);
    }
    if (options.hdrTonemap) {
      const hdrParams = options.sourceInfo?.hdrParams;
      if (useLibplacebo) {
        videoFilters.push(...libplaceboTonemapFilters(options.quality, pixelFormat));
      } else {
        videoFilters.push(...hdrTonemapFilters({
          transfer: options.sourceInfo?.hdrTransfer ?? HDRTransfer.PQ,
          maxCll: hdrParams?.maxCll,
          masteringMaxLuminance: hdrParams?.masteringMaxLuminance
        }, pixelFormat));
      }
    } else {
      videoFilters.push(`format=${pixelFormat}`);
    }
    return videoFilters.join(',');
  }

  private createConcatSegmentArgs(inputFile: string, parsedInput: path.ParsedPath, outputFile: string) {
    const args = [
      '-hide_banner', '-y',
      '-progress', 'pipe:1',
      '-loglevel', 'error',
      '-f', 'concat',
      '-safe', '0',
      '-i', inputFile,
      '-c', 'copy',
      `${parsedInput.dir}/${outputFile}`
    ];
    return args;
  }

  private createMP4BoxPackArgs(input: string, parsedInput: path.ParsedPath, tempFileName: string, playlistName: string) {
    const args: string[] = [
      '-dash', '6000',
      '-profile', 'onDemand',
      // MP4Box template, $Init=$ is passed as is now that no shell expands it
      '-segment-name', `${tempFileName}$Init=$`,
      '-out', `${parsedInput.dir}/${playlistName}:dual`,
      input
    ];
    return args;
  }

  private createRcloneMoveArgs(source: string, dest: string, include?: string) {
    const rcloneConfigFile = this.configService.get<string>('RCLONE_CONFIG_FILE');
    const args: string[] = [
      '--config', rcloneConfigFile,
      '--low-level-retries', '5',
      '-v', '--use-json-log',
      '--stats', '3s',
      'move', source, dest
    ];
    if (include) {
      args.push('--include', include);
    }
    return args;
  }

  private createRcloneMoveThumbArgs(transcodeDir: string, remote: string, parentFolder: string, sync: boolean = false) {
    const targetCommand = sync ? 'sync' : 'move';
    const rcloneConfigFile = this.configService.get<string>('RCLONE_CONFIG_FILE');
    const args: string[] = [
      '--config', rcloneConfigFile,
      '--low-level-retries', '5',
      '-v', '--use-json-log',
      '--stats', '3s',
      targetCommand,
      `${transcodeDir}/${this.thumbnailFolder}`,
      `${remote}:${parentFolder}/${this.thumbnailFolder}`
    ];
    return args;
  }

  private encodeMedia(args: string[], videoDuration: number, jobId: string | number) {
    return new Promise<Progress | null>((resolve, reject) => {
      let isCancelled = false;
      let isRetryEncoding = false;
      let isProgressTimeout = false;
      let lastProgress: Progress | null = null;

      this.logger.info('ffmpeg ' + args.join(' '));
      const ffmpeg = spawnUnshelled(this.configService.get<string>('FFMPEG_DIR'), 'ffmpeg', args);

      ffmpeg.stdout.setEncoding('utf8');
      ffmpeg.stdout.on('data', async (data: string) => {
        const progress = ffmpegHelper.parseProgress(data);
        if (!isEqualShallow(lastProgress, progress))
          isProgressTimeout = false;
        lastProgress = { ...progress };
        const percent = ffmpegHelper.progressPercent(progress.outTimeMs, videoDuration * 1000000);
        stdout.write(`${ffmpegHelper.getProgressMessage(progress, percent)}\x1b[K\r`);
      });

      let stderrLineBuf: string[] = [];
      let svtLines: string[] = [];

      const flushSvtBanner = () => {
        if (!svtLines.length || this.SuppressSvtConsole) return;
        this.logger.info('SVT-AV1 Encoder:\n' + svtLines.join('\n'), { _hideFromConsole: true });
        const summary = formatSvtInfoSummary(parseSvtInfo(svtLines));
        if (summary) stdout.write(summary + '\n');
        this.SuppressSvtConsole = true;
        svtLines = [];
      };

      ffmpeg.stderr.setEncoding('utf8');
      ffmpeg.stderr.on('data', (data: string) => {
        const parts = ((stderrLineBuf.pop() ?? '') + data).split('\n');
        const partial = parts.pop()!;
        for (const line of parts) {
          if (!this.SuppressSvtConsole && line.startsWith('Svt[info]:')) {
            svtLines.push(line);
          } else {
            flushSvtBanner();
            stdout.write(line + '\n');
          }
        }
        if (partial) stderrLineBuf.push(partial);
      });

      const cancelledJobChecker = this.createCancelJobChecker(jobId, () => {
        isCancelled = true;
        ffmpeg.stdin.write('q');
        ffmpeg.stdin.end();
      });

      const retryEncodingChecker = this.createRetryEncodingChecker(() => {
        isRetryEncoding = true;
        ffmpeg.kill('SIGINT');
        ffmpeg.kill('SIGTERM');
      });

      const progressTimeoutChecker = this.createTimeoutChecker(() => {
        if (isProgressTimeout) {
          ffmpeg.kill('SIGINT');
          ffmpeg.kill('SIGTERM');
          return;
        }
        isProgressTimeout = true;
      });

      ffmpeg.on('exit', (code: number) => {
        if (stderrLineBuf.length) stdout.write(stderrLineBuf.join('\n') + '\n');
        flushSvtBanner();
        stdout.write('\n');
        cancelledJobChecker();
        clearInterval(retryEncodingChecker);
        clearInterval(progressTimeoutChecker);
        if (isCancelled) {
          reject(RejectCode.JOB_CANCEL);
        } else if (isRetryEncoding) {
          reject(RejectCode.RETRY_ENCODING)
        } else if (isProgressTimeout) {
          reject(RejectCode.ENCODING_TIMEOUT)
        } else if (code !== 0) {
          reject({ code, message: `FFmpeg exited with status code: ${code}` });
        } else {
          resolve(lastProgress);
        }
      });
    });
  }

  private packageMedia(args: string[], jobId: string | number) {
    return new Promise<void>((resolve, reject) => {
      let isCancelled = false;

      this.logger.info('MP4Box ' + args.join(' '));
      const mp4box = spawnUnshelled(this.configService.get<string>('MP4BOX_DIR'), 'MP4Box', args);

      mp4box.stderr.setEncoding('utf8');
      mp4box.stderr.on('data', (data) => {
        stdout.write(data);
      });

      const cancelledJobChecker = this.createCancelJobChecker(jobId, () => {
        isCancelled = true;
        mp4box.kill('SIGINT'); // Stop key
      });

      mp4box.on('exit', (code: number) => {
        stdout.write('\n');
        cancelledJobChecker();
        if (isCancelled) {
          reject(RejectCode.JOB_CANCEL);
        } else if (code !== 0) {
          reject(`MP4Box exited with status code: ${code}`);
        } else {
          resolve();
        }
      });
    });
  }

  private uploadMedia(args: string[], jobId: string | number) {
    return new Promise<void>((resolve, reject) => {
      let isCancelled = false;

      this.logger.info('rclone ' + args.join(' '));
      const rclone = spawnUnshelled(this.configService.get<string>('RCLONE_DIR'), 'rclone', args);

      rclone.stderr.setEncoding('utf8');
      createInterface({ input: rclone.stderr }).on('line', (line) => {
        const progress = rcloneHelper.parseRcloneUploadProgress(line);
        if (progress) {
          const end = progress.level === 'error' ? '\n' : '\r';
          stdout.write(`${progress.msg}\x1b[K${end}`);
        }
      });

      const cancelledJobChecker = this.createCancelJobChecker(jobId, () => {
        isCancelled = true;
        rclone.kill('SIGINT'); // Stop key
      });

      rclone.on('exit', (code: number) => {
        stdout.write('\n');
        cancelledJobChecker();
        if (isCancelled) {
          reject(RejectCode.JOB_CANCEL);
        } else if (code !== 0) {
          reject(`Rclone exited with status code: ${code}`);
        } else {
          resolve();
        }
      });
    });
  }

  private createCancelJobChecker(jobId: string | number, exec: () => void) {
    const jobIdStr = String(jobId);
    if (this.CanceledJobIds.has(jobIdStr)) {
      this.CanceledJobIds.delete(jobIdStr);
      this.saveCanceledJobIds();
      exec();
      return () => { };
    }
    const listener = () => {
      this.CanceledJobIds.delete(jobIdStr);
      this.saveCanceledJobIds();
      // Exec callback
      exec();
    };
    const eventName = `cancel-${jobIdStr}`;
    this.cancelEmitter.once(eventName, listener);
    return () => {
      this.cancelEmitter.off(eventName, listener);
    };
  }

  private createRetryEncodingChecker(exec: () => void, ms: number = 5000) {
    if (!this.CanRetryEncoding) return null;
    return setInterval(() => {
      if (!this.RetryEncoding) return;
      this.RetryEncoding = false;
      // Exec callback
      exec();
    }, ms)
  }

  private createTimeoutChecker(exec: () => void, ms: number = 600_000) {
    return setInterval(() => {
      exec();
    }, ms)
  }

  private findUploadedFiles(remote: string, parentFolder: string, jobId: string | number, exclude?: string) {
    const rcloneConfigFile = this.configService.get<string>('RCLONE_CONFIG_FILE');
    const args: string[] = [
      '--config', rcloneConfigFile,
      'lsjson', `${remote}:${parentFolder}`,
      '--recursive', '--files-only'
    ];
    if (exclude) {
      args.push('--exclude', exclude);
    }
    return new Promise<RcloneFile[]>((resolve, reject) => {
      let isCancelled = false;
      this.logger.info('rclone ' + args.join(' '));
      const rclone = spawnUnshelled(this.configService.get<string>('RCLONE_DIR'), 'rclone', args);

      let listJson = '';

      rclone.stdout.setEncoding('utf8');
      rclone.stdout.on('data', (data) => {
        listJson += data;
      });

      rclone.stderr.setEncoding('utf8');
      rclone.stderr.on('data', (data) => {
        stdout.write(data);
      });

      const cancelledJobChecker = this.createCancelJobChecker(jobId, () => {
        isCancelled = true;
        rclone.kill('SIGINT');
      });

      rclone.on('exit', (code: number) => {
        cancelledJobChecker();
        if (isCancelled) {
          reject(RejectCode.JOB_CANCEL);
        } else if (code === 3) {
          // Return an empty array if directory not found
          resolve([]);
        } else if (code !== 0) {
          reject(`Error listing files, rclone exited with status code: ${code}`);
        } else {
          const fileData = JSON.parse(listJson);
          resolve(fileData);
        }
      });
    });
  }

  private async ensureRcloneConfigExist(configFile: string, storage: string, job: Job<IVideoData>) {
    const configExists = await fileHelper.findInFile(configFile, `[${storage}]`);
    if (!configExists) {
      this.logger.info(`Config for remote "${storage}" not found, generating...`);
      let externalStorage = await externalStorageModel.findOne({ _id: BigInt(storage) }).lean().exec();
      if (!externalStorage) {
        const statusError = await this.generateStatusError(StatusCode.STORAGE_NOT_FOUND, job);
        throw new Error(statusError.errorCode);
      }
      externalStorage = await this.decryptToken(externalStorage);
      const newConfig = rcloneHelper.createRcloneConfig(externalStorage);
      await fileHelper.appendToFile(configFile, newConfig);
      this.logger.info(`Generated config for remote "${storage}"`);
    }
  }

  private async getLinkedSourceUrl(job: Job<IVideoData>, input: StillImagesInput) {
    const externalStorage = await externalStorageModel.findOne({ _id: BigInt(input.remote) }, { publicUrl: 1, folderId: 1 }).lean().exec();
    if (!externalStorage) {
      const statusError = await this.generateStatusError(StatusCode.STORAGE_NOT_FOUND, job);
      throw new Error(statusError.errorCode);
    }
    if (!externalStorage.publicUrl)
      return null;
    const sourcePathItems = [externalStorage.folderId || '', input.folder, input.file];
    const sourcePath = path.posix.join(...sourcePathItems.map(value => encodeURIComponent(value)));
    return externalStorage.publicUrl.replace(':service_path', 's3').replace(':path', sourcePath);
  }

  private getLinkedSourceRemuxUrl(externalStorage: Pick<IExternalStorage, 'folderId' | 'publicUrl'>, remuxPath: string, filename: string) {
    if (!externalStorage.publicUrl)
      return null;
    const sourcePathItems = [externalStorage.folderId || '', remuxPath, filename];
    const sourcePath = path.posix.join(...sourcePathItems.map(value => encodeURIComponent(value)));
    return externalStorage.publicUrl.replace(':service_path', 's3').replace(':path', sourcePath);
  }

  private async findAvailableQuality(uploadedFiles: string[], allQualityList: number[], parsedInput: path.ParsedPath,
    codec: number, replaceStreams: string[] = [], job: Job<IVideoData>) {
    const fileIds: bigint[] = [];
    for (let i = 0; i < uploadedFiles.length; i++) {
      const uploadedFileName = uploadedFiles[i].split('/').pop();
      if (!allQualityList.find(q => uploadedFileName === `${parsedInput.name}_${q}.mp4`))
        continue;
      const stringId = uploadedFiles[i].split('/')[0];
      if (replaceStreams.includes(stringId))
        continue;
      if (isNaN(<any>stringId))
        continue;
      fileIds.push(BigInt(stringId));
    }
    await mongoose.connect(this.configService.get<string>('DATABASE_URL'), { family: 4, useBigInt64: true });
    const sourceFileMeta = await mediaStorageModel.findOne({ _id: BigInt(job.data._id) }).lean().exec();
    await mongoose.disconnect();
    const qualityList = sourceFileMeta.streams
      .filter(file => file.codec === codec && fileIds.includes(file._id))
      .map(file => file.quality);
    const availableQualityList = allQualityList.filter(quality => !qualityList.includes(quality));
    return availableQualityList;
  }

  private calculateQuality(height: number, qualityList: number[], forcedQualityList: number[] = [], fallbackQualityList: number[] = []) {
    const availableQualityList: number[] = [];
    if (!height) return availableQualityList;
    for (let i = 0; i < qualityList.length; i++) {
      if (height >= qualityList[i] || forcedQualityList.includes(qualityList[i])) {
        availableQualityList.push(qualityList[i]);
      }
    }
    // Use the lowest quality when there is no suitable one
    if (!availableQualityList.length)
      availableQualityList.push(...fallbackQualityList);
    return availableQualityList;
  }

  private async validateSourceQuality(options: ValidateSourceQualityOptions): Promise<number[] | null> {
    const { parsedInput, quality, qualityList, forcedQualityList, fallbackQualityList, codec, retryFromInterruption, job } = options;
    const allQualityList = this.calculateQuality(quality, qualityList, forcedQualityList, fallbackQualityList);
    this.logger.info(`All quality: ${allQualityList.length ? allQualityList.join(', ') : 'None'}`);
    // if (!allQualityList.length) {
    //   const statusError = await this.generateStatusError(StatusCode.LOW_QUALITY_VIDEO, job, { discard: true });
    //   throw new UnrecoverableError(statusError.errorCode);
    // }
    let availableQualityList: number[];
    if (!retryFromInterruption) {
      // Check already encoded files
      this.logger.info('Checking already encoded files');
      let alreadyEncodedFiles: string[] = [];
      const existingManifestData = await this.findExistingManifest(job.data.storage, job.data._id, codec);
      if (existingManifestData?.videoTracks)
        alreadyEncodedFiles = existingManifestData.videoTracks.map(t => t.uri);
      availableQualityList = await this.findAvailableQuality(alreadyEncodedFiles, allQualityList, parsedInput, codec,
        job.data.replaceStreams, job);
      this.logger.info(`Available quality: ${availableQualityList.length ? availableQualityList.join(', ') : 'None'}`);
      if (!availableQualityList.length && !job.data.advancedOptions?.audioOnly) {
        this.logger.info('Everything is already encoded, no need to continue');
        await this.kamplexApiService.ensureProducerAppIsOnline(job.data.producerUrl);
        await this.videoResultQueue.add('cancelled-encoding', { ...job.data, jobId: job.id, keepStreams: true });
        return null;
      }
    } else {
      availableQualityList = [...allQualityList];
    }
    // Ensure the folder is empty if we need to encode all the qualities
    if (allQualityList.length === availableQualityList.length && retryFromInterruption) {
      const rcloneConfigFile = this.configService.get<string>('RCLONE_CONFIG_FILE');
      const rcloneDir = this.configService.get<string>('RCLONE_DIR');
      this.logger.info('Cleanning source folder');
      await rcloneHelper.emptyPath(rcloneConfigFile, rcloneDir, job.data.storage, `${job.data._id}/*`, args => {
        this.logger.info('rclone ' + args.join(' '));
      }, {
        include: '*/**'
      });
    }
    return availableQualityList;
  }

  private async findExistingManifest(remote: string, parentFolder: string, codec: number) {
    const rcloneConfigFile = this.configService.get<string>('RCLONE_CONFIG_FILE');
    const rcloneDir = this.configService.get<string>('RCLONE_DIR');
    const isFolderExist = await rcloneHelper.isPathExist(rcloneConfigFile, rcloneDir, remote, parentFolder);
    if (!isFolderExist)
      return null;
    const [manifestFileInfo] = await rcloneHelper.listRemoteJson(rcloneConfigFile, rcloneDir, remote, parentFolder, {
      filesOnly: true,
      recursive: true,
      include: `*/manifest_${codec}.json`
    });
    if (!manifestFileInfo)
      return null;
    this.logger.info(`Found existing manifest from ${manifestFileInfo.Path}, reading data...`);
    const manifestContent = await rcloneHelper.readRemoteFile(rcloneConfigFile, rcloneDir, remote, parentFolder,
      manifestFileInfo.Path, args => {
        this.logger.info('rclone ' + args.join(' '));
      });
    if (!manifestContent)
      return null;
    return <HlsManifest>JSON.parse(manifestContent);
  }

  private async decryptToken<T extends Pick<IStorage, 'clientSecret'>>(storage: T) {
    const stringCrypto = new StringCrypto(this.configService.get<string>('CRYPTO_SECRET_KEY'));
    storage.clientSecret = await stringCrypto.decrypt(storage.clientSecret);
    return storage;
  }

  private async generateStatusError(errorCode: string, job: Job<IVideoData>, options: { discard: boolean } = { discard: false }) {
    const status = { errorCode, jobId: job.id, ...job.data };
    const statusJson = JSON.stringify(status);
    this.logger.error(`Error: ${errorCode} - ${statusJson}`);
    if (job.data.advancedOptions?.stillOnly)
      return status;
    await this.kamplexApiService.ensureProducerAppIsOnline(job.data.producerUrl);
    // Callers that discard also throw UnrecoverableError, which stops BullMQ from retrying
    if (options.discard || job.attemptsMade >= job.opts.attempts)
      await this.videoResultQueue.add('failed-encoding', status);
    else if (job.attemptsMade < job.opts.attempts)
      await this.videoResultQueue.add('retry-encoding', status);
    return status;
  }

  private async createThumbnails(options: CreateThumbnailsOptions) {
    this.logger.info(`Generating preview thumbnail: ${options.source}`);
    this.setTranscoderPriority(1);
    try {
      const sprites = await generateSprites({
        source: options.source,
        output: `${options.outputDir}/${this.thumbnailFolder}`,
        duration: options.duration,
        isHDR: options.isHDR,
        hdrSource: options.hdrSource,
        ffmpegDir: this.configService.get<string>('FFMPEG_DIR'),
        useURLInput: options.useURLInput,
        jobId: options.jobId,
        keepFrames: true,
        onCancel: (stop) => this.createCancelJobChecker(options.jobId, stop),
        logger: this.logger
      }, [
        { tw: 160, th: 160, pageCols: 10, pageRows: 10, prefix: 'M', format: 'jpeg' },
        { tw: 320, th: 320, pageCols: 5, pageRows: 5, prefix: 'L', format: 'jpeg' }
      ]);
      try {
        return await this.createStillImages({
          source: options.source, framesPath: sprites.framesPath, frameCount: sprites.frameCount, duration: options.duration,
          outputFolder: `${options.outputDir}/${this.thumbnailFolder}/${STILL_IMAGE_PROGRESS_FOLDER}`, isHDR: options.isHDR,
          hdrSource: options.hdrSource, ffmpegDir: this.configService.get<string>('FFMPEG_DIR'), useURLInput: options.useURLInput
        });
      } finally {
        await rimraf(sprites.framesPath);
      }
    } finally {
      this.setTranscoderPriority(0);
    }
  }

  private async runStillOnly(job: Job<IVideoData>, options: RunStillOnlyOptions) {
    const { source, useURLInput, transcodeDir, videoInfo, videoTrack } = options;
    const ffmpegDir = this.configService.get<string>('FFMPEG_DIR');
    const { storage, _id: sourceId, advancedOptions } = job.data;
    try {
      const hdrTransfer = mediaInfoHelper.getHDRTransfer(videoTrack.color_transfer);
      const isHDR = hdrTransfer !== HDRTransfer.SDR;
      let hdrParams: ParsedHDRMetadataResult | null = null;
      if (isHDR) {
        try {
          hdrParams = await hdrMetadataHelper.getHdrMetadata(source, 0, ffmpegDir, this.logger, useURLInput);
        } catch (e) {
          this.logger.warning(`Failed to read HDR metadata: ${e.message}`);
        }
      }
      const hdrSource = { transfer: hdrTransfer, maxCll: hdrParams?.maxCll, masteringMaxLuminance: hdrParams?.masteringMaxLuminance };

      if (advancedOptions.stillOnlyTime != undefined) {
        const main = await extractStillImage({
          source, time: advancedOptions.stillOnlyTime, height: STILL_IMAGE_MAIN_HEIGHT, isHDR, hdrSource, ffmpegDir, useURLInput
        });
        const mainFile = this.createMainStillFileName(advancedOptions.stillOnlyTime);
        await fileHelper.writeFile(`${transcodeDir}/${mainFile}`, main);
        await this.uploadMedia(this.createRcloneMoveArgs(`${transcodeDir}/${mainFile}`, `${storage}:${sourceId}/${this.thumbnailFolder}/${STILL_IMAGE_PROGRESS_FOLDER}`), job.id);
        await this.videoResultQueue.add('set-still-image', {
          ...this.generateStatus(job), stillImages: { thumbs: [], mainTime: advancedOptions.stillOnlyTime, mainFile }
        });
        return {};
      }

      const duration = Math.trunc(+videoTrack.duration || +videoInfo.format.duration || 0);
      const stillImages = await this.createThumbnails({ source, useURLInput, outputDir: transcodeDir, duration, isHDR, hdrSource, jobId: job.id });
      await this.uploadMedia(this.createRcloneMoveThumbArgs(transcodeDir, storage, sourceId, true), job.id);
      if (stillImages)
        await this.videoResultQueue.add('add-still-images', { ...this.generateStatus(job), stillImages });
      return {};
    } catch (e) {
      if (e === RejectCode.JOB_CANCEL) {
        this.logger.info(`Received cancel signal from job id: ${job.id}`);
        return {};
      }
      this.logger.error(`Still only job failed: ${e.message || JSON.stringify(e)}`);
      throw e instanceof Error ? e : new Error(JSON.stringify(e));
    } finally {
      await fileHelper.deleteFolder(transcodeDir);
    }
  }

  private async findStillImagesInput(job: Job<IVideoData>): Promise<StillImagesInput> {
    // Find the uploaded source or the highest resolution encoded stream
    const { storage, linkedStorage, _id: sourceId, path: folder, filename } = job.data;
    const source = await mediaStorageModel.findOne({ _id: BigInt(sourceId) }, { streams: 1 }).lean().exec();
    if (!source)
      throw new UnrecoverableError(`Source ${sourceId} not found`);
    const remote = linkedStorage || storage;
    const files = await rcloneHelper.listRemoteJson(this.configService.get<string>('RCLONE_CONFIG_FILE'), this.configService.get<string>('RCLONE_DIR'),
      remote, folder, { filesOnly: true }).catch((): RcloneFile[] => []);
    if (files.some(f => f.Name === filename))
      return { remote, folder, file: filename, isLinked: !!linkedStorage };
    const best = (source.streams || []).filter(s => s.quality > 0).sort((a, b) => b.quality - a.quality || a.codec - b.codec)[0];
    if (!best)
      throw new UnrecoverableError(`Source ${sourceId} has no source file and no video stream`);
    this.logger.info(`Source file not found, using the ${best.quality}p stream`);
    return { remote: storage, folder: `${sourceId}/${best._id}`, file: best.name, isLinked: false };
  }

  private async createStillImages(options: CreateStillImagesOptions): Promise<StillImagesResult | null> {
    try {
      this.logger.info('Generating still images');
      const detectors = await createStillImageDetectors({
        face: this.configService.get<string>('STILL_IMAGE_FACE_MODEL_FILE') || STILL_IMAGE_FACE_MODEL_FILE,
        person: this.configService.get<string>('STILL_IMAGE_PERSON_MODEL_FILE') || STILL_IMAGE_PERSON_MODEL_FILE,
        text: this.configService.get<string>('STILL_IMAGE_TEXT_MODEL_FILE') || STILL_IMAGE_TEXT_MODEL_FILE
      }, Number(this.configService.get<string>('STILL_IMAGE_THREADS')) || STILL_IMAGE_THREADS, this.logger);
      const started = Date.now();
      const picks = await pickStillImageTimes(options.framesPath, options.frameCount, options.duration, detectors)
        .finally(() => releaseStillImageDetectors(detectors));
      if (!picks) {
        this.logger.info('The video is too short for stills');
        return null;
      }
      const active = Object.entries(detectors).filter(([, detector]) => detector).map(([name]) => name);
      this.logger.info(`Still checks: ${active.join(', ') || 'none'}. ${picks.modelFrames} frames, ${picks.textChecks} text checks, ${((Date.now() - started) / 1000).toFixed(1)}s`);
      const extract = (time: number, width?: number) => extractStillImage({
        source: options.source, time, width, height: STILL_IMAGE_MAIN_HEIGHT, isHDR: options.isHDR, hdrSource: options.hdrSource, ffmpegDir: options.ffmpegDir, useURLInput: options.useURLInput
      });
      await fileHelper.createDir(options.outputFolder);
      const frames: StillImageFrame[] = [];
      const thumbs: StillImageThumb[] = [];
      for (let i = 0; i < picks.progress.length; i++) {
        const still = await extract(picks.progress[i], STILL_IMAGE_PROGRESS_WIDTH);
        const file = `${i}.avif`;
        await fileHelper.writeFile(`${options.outputFolder}/${file}`, still);
        const info = await sharp(still).metadata();
        const thumbhash = await createThumbhash(still, info.width, info.height);
        frames.push({ file, placeholder: thumbhash });
        thumbs.push({ time: picks.progress[i], file });
      }
      await fileHelper.writeAllText(`${options.outputFolder}/${STILL_IMAGE_FRAMES_FILE}`, JSON.stringify(frames));
      const mainFile = this.createMainStillFileName(picks.main);
      await fileHelper.writeFile(`${options.outputFolder}/${mainFile}`, await extract(picks.main));
      return { thumbs, mainTime: picks.main, mainFile };
    } catch (e) {
      this.logger.error(`Failed to create stills: ${e.message || e}`);
      return null;
    }
  }

  // The time is in the name so the CDN cannot serve an older pick
  private createMainStillFileName(time: number) {
    return `main-${time}.avif`;
  }

  private generateStatus(job: Job<IVideoData>) {
    return { jobId: job.id, ...job.data };
  }
}