import { ArrayBufferTarget, Muxer } from 'mp4-muxer';
import { FPS, seekToTime } from './frames';

const FRAME_MICROS = 1_000_000 / FPS;

export type VideoQuality = 'high' | 'balanced' | 'small';

export type Mp4Options = {
  video: HTMLVideoElement;
  canvas: HTMLCanvasElement;
  file: File | null;
  startFrame: number;
  frameCount: number;
  width: number;
  height: number;
  bitrate: number;
  withAudio: boolean;
  /** Правки кадров: прозрачные слои с рисунком, ключ — номер кадра во всём видео. */
  overlays?: Map<number, HTMLCanvasElement> | null;
  onProgress: (done: number, total: number, phase: 'audio' | 'video') => void;
  isCancelled: () => boolean;
};

type AudioChunkItem = { chunk: EncodedAudioChunk; meta?: EncodedAudioChunkMetadata };

type AudioResult = {
  chunks: AudioChunkItem[];
  codec: 'aac' | 'opus';
  sampleRate: number;
  numberOfChannels: number;
};

type AudioSlice = {
  channels: Float32Array[];
  sampleRate: number;
  numberOfChannels: number;
};

export function isMp4ExportSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof (window as unknown as { VideoEncoder?: unknown }).VideoEncoder === 'function' &&
    typeof (window as unknown as { VideoFrame?: unknown }).VideoFrame === 'function'
  );
}

export function bitrateFor(width: number, height: number, quality: VideoQuality): number {
  const factor = quality === 'high' ? 0.2 : quality === 'balanced' ? 0.1 : 0.05;
  return Math.round(Math.max(700_000, width * height * FPS * factor));
}

function even(value: number): number {
  const v = Math.floor(value);
  return v % 2 === 0 ? v : v - 1;
}

async function pickVideoCodec(width: number, height: number, bitrate: number): Promise<string> {
  const list =
    width * height <= 1280 * 720
      ? ['avc1.42001f', 'avc1.4d001f', 'avc1.64001f']
      : width * height <= 1920 * 1080
        ? ['avc1.640028', 'avc1.4d0028', 'avc1.42001f']
        : ['avc1.640033', 'avc1.640034', 'avc1.4d0033', 'avc1.640028'];

  for (const codec of list) {
    try {
      const support = await VideoEncoder.isConfigSupported({
        codec,
        width,
        height,
        bitrate,
        framerate: FPS,
      });
      if (support.supported) return codec;
    } catch {
      /* пробуем следующий */
    }
  }
  throw new Error('Браузер не может кодировать H.264 с таким размером кадра. Уменьшите размер кадра.');
}

/** Читает звук отрезка из файла. Если звука нет, возвращает null. */
async function decodeSlice(file: File, startSecond: number, duration: number): Promise<AudioSlice | null> {
  const context = new AudioContext();
  let decoded: AudioBuffer;
  try {
    decoded = await context.decodeAudioData(await file.arrayBuffer());
  } catch {
    await context.close();
    return null;
  }
  await context.close();

  const sampleRate = decoded.sampleRate;
  const numberOfChannels = Math.min(2, decoded.numberOfChannels);
  const startSample = Math.max(0, Math.floor(startSecond * sampleRate));
  const endSample = Math.min(decoded.length, startSample + Math.round(duration * sampleRate));
  if (endSample - startSample < 256) return null;

  const channels: Float32Array[] = [];
  for (let ch = 0; ch < numberOfChannels; ch++) {
    channels.push(decoded.getChannelData(ch).slice(startSample, endSample));
  }
  return { channels, sampleRate, numberOfChannels };
}

async function resampleSlice(slice: AudioSlice, sampleRate: number): Promise<AudioSlice | null> {
  const length = slice.channels[0].length;
  const targetFrames = Math.max(1, Math.round((length / slice.sampleRate) * sampleRate));
  try {
    const context = new OfflineAudioContext(slice.numberOfChannels, targetFrames, sampleRate);
    const buffer = context.createBuffer(slice.numberOfChannels, length, slice.sampleRate);
    for (let ch = 0; ch < slice.numberOfChannels; ch++) buffer.copyToChannel(slice.channels[ch], ch);
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    source.start();
    const rendered = await context.startRendering();
    const channels: Float32Array[] = [];
    for (let ch = 0; ch < slice.numberOfChannels; ch++) {
      channels.push(new Float32Array(rendered.getChannelData(ch)));
    }
    return { channels, sampleRate, numberOfChannels: slice.numberOfChannels };
  } catch {
    return null;
  }
}

async function encodeSlice(
  slice: AudioSlice,
  config: AudioEncoderConfig,
): Promise<AudioChunkItem[] | null> {
  try {
    const support = await AudioEncoder.isConfigSupported(config);
    if (!support.supported) return null;
  } catch {
    return null;
  }

  const chunks: AudioChunkItem[] = [];
  let failed = false;
  const encoder = new AudioEncoder({
    output: (chunk, meta) => chunks.push({ chunk, meta }),
    error: () => {
      failed = true;
    },
  });

  try {
    encoder.configure(config);
    const { sampleRate, numberOfChannels } = slice;
    const totalFrames = slice.channels[0].length;
    const block = 4096;
    for (let offset = 0; offset < totalFrames; offset += block) {
      if (failed) break;
      const frames = Math.min(block, totalFrames - offset);
      const planar = new Float32Array(frames * numberOfChannels);
      for (let ch = 0; ch < numberOfChannels; ch++) {
        planar.set(slice.channels[ch].subarray(offset, offset + frames), ch * frames);
      }
      const data = new AudioData({
        format: 'f32-planar',
        sampleRate,
        numberOfFrames: frames,
        numberOfChannels,
        timestamp: Math.round((offset / sampleRate) * 1_000_000),
        data: planar,
      });
      encoder.encode(data);
      data.close();
    }
    await encoder.flush();
  } catch {
    failed = true;
  } finally {
    if (encoder.state !== 'closed') {
      try {
        encoder.close();
      } catch {
        /* уже закрыт */
      }
    }
  }

  if (failed || chunks.length === 0) return null;
  return chunks;
}

/** Вырезает звук отрезка. Сначала пробует AAC, затем Opus. */
async function encodeAudio(file: File, startSecond: number, duration: number): Promise<AudioResult | null> {
  if (typeof AudioEncoder !== 'function') return null;

  const slice = await decodeSlice(file, startSecond, duration);
  if (!slice) return null;

  const aacChunks = await encodeSlice(slice, {
    codec: 'mp4a.40.2',
    sampleRate: slice.sampleRate,
    numberOfChannels: slice.numberOfChannels,
    bitrate: 128_000,
  });
  if (aacChunks) {
    return {
      chunks: aacChunks,
      codec: 'aac',
      sampleRate: slice.sampleRate,
      numberOfChannels: slice.numberOfChannels,
    };
  }

  const opusSlice = slice.sampleRate === 48_000 ? slice : await resampleSlice(slice, 48_000);
  if (!opusSlice) return null;

  const opusChunks = await encodeSlice(opusSlice, {
    codec: 'opus',
    sampleRate: 48_000,
    numberOfChannels: opusSlice.numberOfChannels,
    bitrate: 128_000,
  });
  if (opusChunks) {
    return {
      chunks: opusChunks,
      codec: 'opus',
      sampleRate: 48_000,
      numberOfChannels: opusSlice.numberOfChannels,
    };
  }

  return null;
}

function waitForQueue(encoder: VideoEncoder, limit: number): Promise<void> {
  return new Promise((resolve) => {
    const check = () => {
      if (encoder.encodeQueueSize <= limit) resolve();
      else globalThis.setTimeout(check, 8);
    };
    check();
  });
}

export type Mp4Result = {
  blob: Blob;
  audioSkipped: boolean;
  audioCodec: 'aac' | 'opus' | null;
  frames: number;
};

/** Собирает MP4 ровно с 20 кадрами в секунду за выбранный отрезок. */
export async function exportMp4Segment(options: Mp4Options): Promise<Mp4Result> {
  const { video, canvas, file, startFrame, frameCount, bitrate, withAudio, overlays, onProgress, isCancelled } = options;
  const width = Math.max(2, even(options.width));
  const height = Math.max(2, even(options.height));
  const startSecond = startFrame / FPS;
  const duration = frameCount / FPS;

  let audio: AudioResult | null = null;
  if (withAudio && file) {
    onProgress(0, frameCount, 'audio');
    audio = await encodeAudio(file, startSecond, duration);
  }

  const muxer = new Muxer({
    target: new ArrayBufferTarget(),
    fastStart: audio
      ? { expectedVideoChunks: frameCount, expectedAudioChunks: audio.chunks.length }
      : { expectedVideoChunks: frameCount },
    video: { codec: 'avc', width, height, frameRate: FPS },
    ...(audio
      ? {
          audio: {
            codec: audio.codec,
            numberOfChannels: audio.numberOfChannels,
            sampleRate: audio.sampleRate,
          },
        }
      : {}),
  });

  const codec = await pickVideoCodec(width, height, bitrate);
  let encoderError: Error | null = null;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: (err) => {
      encoderError = err instanceof Error ? err : new Error(String(err));
    },
  });
  encoder.configure({ codec, width, height, bitrate, framerate: FPS });

  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Браузер не дал холст для рисования');
  canvas.width = width;
  canvas.height = height;

  const keyEvery = Math.max(1, FPS * 2);
  let rendered = 0;

  try {
    for (let i = 0; i < frameCount; i++) {
      if (isCancelled()) throw new Error('Экспорт остановлен');
      if (encoderError) throw encoderError;

      await seekToTime(video, startSecond + i / FPS);
      ctx.drawImage(video, 0, 0, width, height);
      const overlay = overlays?.get(startFrame + i);
      if (overlay) ctx.drawImage(overlay, 0, 0, width, height);

      const frame = new VideoFrame(canvas, {
        timestamp: Math.round(i * FRAME_MICROS),
        duration: Math.round(FRAME_MICROS),
      });
      encoder.encode(frame, { keyFrame: i % keyEvery === 0 });
      frame.close();
      rendered = i + 1;
      onProgress(rendered, frameCount, 'video');

      if (encoder.encodeQueueSize > 6) await waitForQueue(encoder, 3);
    }

    await encoder.flush();
    if (encoderError) throw encoderError;

    if (audio) {
      for (const item of audio.chunks) muxer.addAudioChunk(item.chunk, item.meta);
    }

    muxer.finalize();
    const buffer = muxer.target.buffer;
    return {
      blob: new Blob([buffer], { type: 'video/mp4' }),
      audioSkipped: withAudio && audio === null,
      audioCodec: audio?.codec ?? null,
      frames: rendered,
    };
  } finally {
    if (encoder.state !== 'closed') encoder.close();
  }
}
