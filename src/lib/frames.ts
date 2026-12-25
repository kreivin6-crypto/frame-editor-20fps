/** Видео делится на кадры ровно 20 раз в секунду. */
export const FPS = 20;

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Сколько кадров при 20 fps содержит видео такой длины. */
export function frameCount(duration: number): number {
  if (!Number.isFinite(duration) || duration <= 0) return 0;
  return Math.max(1, Math.floor(duration * FPS + 1e-6));
}

/** Время начала кадра с номером index. */
export function frameTime(index: number): number {
  return index / FPS;
}

export function formatTime(seconds: number): string {
  const total = Math.max(0, seconds);
  const m = Math.floor(total / 60);
  const s = Math.floor(total % 60);
  const ms = Math.floor((total % 1) * 1000);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

type VideoWithFrameCallback = HTMLVideoElement & {
  requestVideoFrameCallback?: (cb: () => void) => number;
};

function waitForPaint(video: HTMLVideoElement, timeoutMs = 250): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    const el = video as VideoWithFrameCallback;
    if (typeof el.requestVideoFrameCallback === 'function') {
      el.requestVideoFrameCallback(finish);
    }
    globalThis.setTimeout(finish, timeoutMs);
  });
}

/** Переходит ко времени time и ждёт, пока браузер покажет этот кадр. */
export async function seekToTime(video: HTMLVideoElement, time: number): Promise<void> {
  if (video.readyState < 1) {
    await new Promise<void>((resolve) => {
      const onLoaded = () => {
        video.removeEventListener('loadedmetadata', onLoaded);
        resolve();
      };
      video.addEventListener('loadedmetadata', onLoaded);
    });
  }

  const target = Math.min(Math.max(time, 0), Math.max(0, (video.duration || 0) - 0.001));
  if (Math.abs(video.currentTime - target) < 0.001) return;

  await new Promise<void>((resolve, reject) => {
    const timer = globalThis.setTimeout(() => {
      video.removeEventListener('seeked', onSeeked);
      reject(new Error('Браузер не смог перейти к этому кадру'));
    }, 8000);
    const onSeeked = () => {
      globalThis.clearTimeout(timer);
      video.removeEventListener('seeked', onSeeked);
      resolve();
    };
    video.addEventListener('seeked', onSeeked);
    video.currentTime = target;
  });

  await waitForPaint(video);
}

/** Рисует кадр в canvas и отдаёт его как файл-изображение. */
export async function grabFrame(
  video: HTMLVideoElement,
  canvas: HTMLCanvasElement,
  time: number,
  width: number,
  type: 'image/jpeg' | 'image/png',
  quality: number,
  overlay?: HTMLCanvasElement | null,
): Promise<Blob> {
  await seekToTime(video, time);

  const sourceWidth = video.videoWidth || 1280;
  const sourceHeight = video.videoHeight || 720;
  const w = Math.max(2, Math.round(width));
  const h = Math.max(2, Math.round((w * sourceHeight) / sourceWidth));
  canvas.width = w;
  canvas.height = h;

  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Браузер не дал холст для рисования');
  ctx.drawImage(video, 0, 0, w, h);
  if (overlay) ctx.drawImage(overlay, 0, 0, w, h);

  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('Не удалось сохранить кадр'))),
      type,
      quality,
    );
  });
}

/** Возвращает длину видео. Для записей браузера (WebM) она бывает NaN или Infinity — тогда её находят смещением курсора. */
export async function readDuration(video: HTMLVideoElement): Promise<number> {
  const valid = () => Number.isFinite(video.duration) && video.duration > 0;

  if (video.readyState < 1) {
    await new Promise<void>((resolve) => {
      const done = () => {
        video.removeEventListener('loadedmetadata', done);
        resolve();
      };
      video.addEventListener('loadedmetadata', done);
      globalThis.setTimeout(done, 3000);
    });
  }

  if (valid()) return video.duration;

  await new Promise<void>((resolve) => {
    const done = () => {
      video.removeEventListener('durationchange', done);
      resolve();
    };
    video.addEventListener('durationchange', done);
    try {
      video.currentTime = 1e7;
    } catch {
      /* браузер не дал перейти */
    }
    globalThis.setTimeout(done, 1500);
  });

  if (!valid()) return 0;
  const duration = video.duration;
  video.currentTime = 0;
  return duration;
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  globalThis.setTimeout(() => URL.revokeObjectURL(url), 4000);
}
