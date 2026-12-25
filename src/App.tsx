import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import JSZip from 'jszip';
import {
  FPS,
  clamp,
  downloadBlob,
  formatTime,
  frameCount,
  frameTime,
  grabFrame,
  readDuration,
} from './lib/frames';
import {
  bitrateFor,
  exportMp4Segment,
  isMp4ExportSupported,
  type VideoQuality,
} from './lib/videoExport';
import FrameEditor from './FrameEditor';
import './styles.css';

type Format = 'image/jpeg' | 'image/png';
type Thumb = { index: number; url: string };

const THUMB_WIDTH = 160;
const MAX_THUMBS = 400;

export default function App() {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const cancelRef = useRef(false);
  const thumbUrlsRef = useRef<string[]>([]);
  const editsRef = useRef<Map<number, HTMLCanvasElement>>(new Map());
  const previewOverlayRef = useRef<HTMLCanvasElement | null>(null);

  const [file, setFile] = useState<File | null>(null);
  const [fileName, setFileName] = useState('');
  const [videoUrl, setVideoUrl] = useState('');
  const [duration, setDuration] = useState(0);
  const [size, setSize] = useState({ width: 0, height: 0 });

  const [current, setCurrent] = useState(0);
  const [start, setStart] = useState(0);
  const [end, setEnd] = useState(0);

  const [format, setFormat] = useState<Format>('image/jpeg');
  const [imageQuality, setImageQuality] = useState(0.92);
  const [scale, setScale] = useState(1);

  const [videoQuality, setVideoQuality] = useState<VideoQuality>('balanced');
  const [withAudio, setWithAudio] = useState(true);

  const [thumbs, setThumbs] = useState<Thumb[]>([]);
  const [progress, setProgress] = useState<{ done: number; total: number; phase: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [playing, setPlaying] = useState(false);
  const [editFrame, setEditFrame] = useState<number | null>(null);
  const [editVersion, setEditVersion] = useState(0);
  const mp4Supported = useMemo(() => isMp4ExportSupported(), []);

  const total = useMemo(() => frameCount(duration), [duration]);
  const selectedCount = total > 0 ? Math.max(0, end - start + 1) : 0;
  const outWidth = useMemo(() => {
    const base = size.width || 1280;
    return Math.round(base * scale);
  }, [size.width, scale]);

  const clearThumbs = useCallback(() => {
    thumbUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
    thumbUrlsRef.current = [];
    setThumbs([]);
  }, []);

  useEffect(() => {
    return () => {
      if (videoUrl) URL.revokeObjectURL(videoUrl);
    };
  }, [videoUrl]);

  useEffect(() => {
    return () => {
      thumbUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
    };
  }, []);

  const onPickFile = (file: File | undefined) => {
    if (!file) return;
    if (!file.type.startsWith('video/')) {
      setError('Это не видеофайл. Выберите MP4, WebM, MOV или другой видеофайл.');
      return;
    }
    cancelRef.current = true;
    clearThumbs();
    editsRef.current.clear();
    setEditVersion((v) => v + 1);
    setEditFrame(null);
    setProgress(null);
    setError('');
    setNote('');
    setFile(file);
    setBusy(false);
    setPlaying(false);
    setDuration(0);
    setSize({ width: 0, height: 0 });
    setCurrent(0);
    setStart(0);
    setEnd(0);
    setFileName(file.name);
    setVideoUrl((old) => {
      if (old) URL.revokeObjectURL(old);
      return URL.createObjectURL(file);
    });
  };

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !videoUrl) return;

    const applyMetadata = async () => {
      const dur = await readDuration(video);
      if (dur <= 0) return;
      const frames = frameCount(dur);
      setDuration(dur);
      setSize({ width: video.videoWidth, height: video.videoHeight });
      setStart(0);
      setEnd(Math.max(0, frames - 1));
    };

    void applyMetadata();
    video.addEventListener('loadedmetadata', applyMetadata);
    video.addEventListener('durationchange', applyMetadata);

    return () => {
      video.removeEventListener('loadedmetadata', applyMetadata);
      video.removeEventListener('durationchange', applyMetadata);
    };
  }, [videoUrl]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !videoUrl) return;
    if (Math.abs(video.currentTime - frameTime(current)) > 0.01) {
      video.currentTime = frameTime(current);
    }
  }, [current, videoUrl]);

  useEffect(() => {
    const canvas = previewOverlayRef.current;
    if (!canvas) return;
    const overlay = editsRef.current.get(current);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    if (!overlay) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }
    if (canvas.width !== overlay.width || canvas.height !== overlay.height) {
      canvas.width = overlay.width;
      canvas.height = overlay.height;
    }
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(overlay, 0, 0);
  }, [current, editVersion, total]);

  const currentOverlay = videoUrl ? editsRef.current.get(current) ?? null : null;

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !videoUrl) return;
    const onTime = () => {
      if (!video.paused) setCurrent(clamp(Math.floor(video.currentTime * FPS), 0, Math.max(0, total - 1)));
    };
    video.addEventListener('timeupdate', onTime);
    return () => video.removeEventListener('timeupdate', onTime);
  }, [total, videoUrl]);

  const goTo = (index: number) => {
    videoRef.current?.pause();
    setPlaying(false);
    setCurrent(clamp(index, 0, Math.max(0, total - 1)));
  };

  const togglePlay = async () => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) {
      try {
        await video.play();
        setPlaying(true);
      } catch {
        setError('Браузер не смог воспроизвести это видео.');
      }
    } else {
      video.pause();
      setPlaying(false);
    }
  };

  const makeThumbs = async () => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas || selectedCount === 0) return;
    if (selectedCount > MAX_THUMBS) {
      setError(`Слишком много кадров для просмотра (${selectedCount}). Выберите не больше ${MAX_THUMBS}.`);
      return;
    }

    video.pause();
    setPlaying(false);
    cancelRef.current = false;
    clearThumbs();
    setError('');
    setNote('');
    setBusy(true);
    setProgress({ done: 0, total: selectedCount, phase: 'images' });

    const batch: Thumb[] = [];
    try {
      for (let i = 0; i < selectedCount; i++) {
        if (cancelRef.current) break;
        const index = start + i;
        const blob = await grabFrame(
          video,
          canvas,
          frameTime(index),
          THUMB_WIDTH,
          'image/jpeg',
          0.75,
          editsRef.current.get(index) ?? null,
        );
        const url = URL.createObjectURL(blob);
        thumbUrlsRef.current.push(url);
        batch.push({ index, url });
        if (batch.length >= 6 || i === selectedCount - 1) {
          const added = batch.splice(0, batch.length);
          setThumbs((prev) => [...prev, ...added]);
        }
        setProgress({ done: i + 1, total: selectedCount, phase: 'images' });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось собрать кадры.');
    } finally {
      setBusy(false);
      setProgress(null);
    }
  };

  const exportZip = async () => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas || selectedCount === 0) return;

    video.pause();
    setPlaying(false);
    cancelRef.current = false;
    setError('');
    setNote('');
    setBusy(true);
    setProgress({ done: 0, total: selectedCount, phase: 'images' });

    const ext = format === 'image/png' ? 'png' : 'jpg';
    const zip = new JSZip();
    const folder = zip.folder('frames');
    const pad = String(total).length;

    try {
      for (let i = 0; i < selectedCount; i++) {
        if (cancelRef.current) break;
        const index = start + i;
        const blob = await grabFrame(
          video,
          canvas,
          frameTime(index),
          outWidth,
          format,
          imageQuality,
          editsRef.current.get(index) ?? null,
        );
        folder?.file(`frame_${String(index).padStart(pad, '0')}.${ext}`, blob);
        setProgress({ done: i + 1, total: selectedCount, phase: 'images' });
      }
      if (cancelRef.current) return;
      const archive = await zip.generateAsync({ type: 'blob' });
      const baseName = fileName.replace(/\.[^.]+$/, '') || 'video';
      downloadBlob(archive, `${baseName}_20fps_frames.zip`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось сохранить кадры.');
    } finally {
      setBusy(false);
      setProgress(null);
    }
  };

  const saveCurrentFrame = async () => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas) return;
    setBusy(true);
    setError('');
    try {
      const blob = await grabFrame(
        video,
        canvas,
        frameTime(current),
        outWidth,
        format,
        imageQuality,
        editsRef.current.get(current) ?? null,
      );
      const ext = format === 'image/png' ? 'png' : 'jpg';
      downloadBlob(blob, `frame_${String(current).padStart(5, '0')}.${ext}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось сохранить кадр.');
    } finally {
      setBusy(false);
    }
  };

  const exportVideo = async () => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas || selectedCount === 0) return;

    video.pause();
    setPlaying(false);
    cancelRef.current = false;
    setError('');
    setNote('');
    setBusy(true);
    setProgress({ done: 0, total: selectedCount, phase: 'video' });

    try {
      const result = await exportMp4Segment({
        video,
        canvas,
        file,
        startFrame: start,
        frameCount: selectedCount,
        width: outWidth,
        height: Math.round(((size.height || 720) * outWidth) / (size.width || 1280)),
        bitrate: bitrateFor(
          outWidth,
          Math.round(((size.height || 720) * outWidth) / (size.width || 1280)),
          videoQuality,
        ),
        withAudio,
        overlays: editsRef.current,
        onProgress: (done, total, phase) => setProgress({ done, total, phase }),
        isCancelled: () => cancelRef.current,
      });
      const baseName = fileName.replace(/\.[^.]+$/, '') || 'video';
      downloadBlob(result.blob, `${baseName}_${start}-${end}_20fps.mp4`);
      setNote(
        result.audioSkipped
          ? 'MP4 сохранён без звука: звуковую дорожку не удалось прочитать.'
          : `MP4 сохранён: ${result.frames} кадров, ${FPS} кадров в секунду${
              result.audioCodec === 'opus' ? ', звук в Opus' : ', звук в AAC'
            }.`,
      );
    } catch (err) {
      if (cancelRef.current) {
        setNote('Экспорт остановлен.');
      } else {
        setError(err instanceof Error ? err.message : 'Не удалось сохранить MP4.');
      }
    } finally {
      setBusy(false);
      setProgress(null);
    }
  };

  const cancel = () => {
    cancelRef.current = true;
    setPlaying(false);
  };

  const setStartFromCurrent = () => setStart(clamp(current, 0, Math.max(0, end)));
  const setEndFromCurrent = () => setEnd(clamp(current, start, Math.max(0, total - 1)));

  const openEditor = () => {
    const video = videoRef.current;
    if (!video || total <= 0) return;
    video.pause();
    setPlaying(false);
    setEditFrame(current);
  };

  const updateThumb = async (index: number) => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas) return;
    if (!thumbs.some((thumb) => thumb.index === index)) return;
    try {
      video.pause();
      const blob = await grabFrame(
        video,
        canvas,
        frameTime(index),
        THUMB_WIDTH,
        'image/jpeg',
        0.75,
        editsRef.current.get(index) ?? null,
      );
      const url = URL.createObjectURL(blob);
      thumbUrlsRef.current.push(url);
      setThumbs((prev) =>
        prev.map((thumb) => {
          if (thumb.index !== index) return thumb;
          URL.revokeObjectURL(thumb.url);
          return { index, url };
        }),
      );
    } catch {
      /* миниатюра останется старой */
    }
  };

  const saveEditedFrame = (overlay: HTMLCanvasElement | null) => {
    const index = editFrame;
    if (index === null) return;
    if (overlay) editsRef.current.set(index, overlay);
    else editsRef.current.delete(index);
    setEditVersion((v) => v + 1);
    setEditFrame(null);
    void updateThumb(index);
  };

  return (
    <div className="app">
      <header className="topbar">
        <div>
          <h1>Кадры из видео</h1>
          <p className="subtitle">Ровно {FPS} кадров в секунду — просмотр, обрезка и сохранение</p>
        </div>
        <label className="file-button">
          <input
            type="file"
            accept="video/*"
            onChange={(e) => onPickFile(e.target.files?.[0])}
          />
          {videoUrl ? 'Другое видео' : 'Выбрать видео'}
        </label>
      </header>

      {!videoUrl && (
        <section
          className="dropzone"
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            onPickFile(e.dataTransfer.files?.[0]);
          }}
        >
          <span className="dropzone-icon">🎞️</span>
          <h2>Перетащите видео сюда</h2>
          <p>MP4, WebM, MOV или другой формат, который открывает ваш браузер.</p>
        </section>
      )}

      {videoUrl && (
        <div className="layout">
          <section className="panel viewer">
            <div className="video-frame">
              <div
                className="video-stage"
                style={{ aspectRatio: size.width && size.height ? `${size.width} / ${size.height}` : '16 / 9' }}
              >
                <video
                  ref={videoRef}
                  src={videoUrl}
                  preload="auto"
                  muted
                  playsInline
                  onEnded={() => setPlaying(false)}
                />
                <canvas
                  ref={previewOverlayRef}
                  className="edit-overlay"
                  style={{ display: currentOverlay ? 'block' : 'none' }}
                />
              </div>
            </div>

            <div className="transport">
              <button onClick={() => goTo(current - 1)} title="Предыдущий кадр">
                ⏮
              </button>
              <button className="play" onClick={togglePlay} title="Воспроизвести / пауза">
                {playing ? '⏸' : '▶'}
              </button>
              <button onClick={() => goTo(current + 1)} title="Следующий кадр">
                ⏭
              </button>
              <button onClick={saveCurrentFrame} disabled={busy}>
                Скачать этот кадр
              </button>
              <button onClick={openEditor} disabled={busy || total === 0} title="Карандаш и ластик">
                ✏️ Редактировать кадр
              </button>
            </div>

            <div className="readout">
              <span>
                Кадр <strong>{current + 1}</strong> из {total || '—'}
              </span>
              {currentOverlay && <span className="edit-badge">изменён</span>}
              <span>{formatTime(frameTime(current))}</span>
              <span className="muted">шаг {(1 / FPS).toFixed(3)} с</span>
            </div>

            <input
              className="scrubber"
              type="range"
              min={0}
              max={Math.max(0, total - 1)}
              value={current}
              onChange={(e) => goTo(Number(e.target.value))}
            />

            <div className="range-row">
              <label>
                Начало, кадр
                <input
                  type="number"
                  min={0}
                  max={Math.max(0, end)}
                  value={start}
                  onChange={(e) => setStart(clamp(Number(e.target.value) || 0, 0, Math.max(0, end)))}
                />
              </label>
              <label>
                Конец, кадр
                <input
                  type="number"
                  min={start}
                  max={Math.max(0, total - 1)}
                  value={end}
                  onChange={(e) =>
                    setEnd(clamp(Number(e.target.value) || 0, start, Math.max(0, total - 1)))
                  }
                />
              </label>
              <button className="ghost" onClick={setStartFromCurrent}>
                Начало = текущий
              </button>
              <button className="ghost" onClick={setEndFromCurrent}>
                Конец = текущий
              </button>
              <button
                className="ghost"
                onClick={() => {
                  setStart(0);
                  setEnd(Math.max(0, total - 1));
                }}
              >
                Весь ролик
              </button>
            </div>
          </section>

          <aside className="panel side">
            <div className="summary">
              <div>
                <span className="label">Длина</span>
                <strong>{duration ? formatTime(duration) : '—'}</strong>
              </div>
              <div>
                <span className="label">Всего кадров</span>
                <strong>{total || '—'}</strong>
              </div>
              <div>
                <span className="label">В отрезке</span>
                <strong>{selectedCount}</strong>
              </div>
            </div>

            <label className="field">
              Формат
              <select value={format} onChange={(e) => setFormat(e.target.value as Format)}>
                <option value="image/jpeg">JPEG (меньше размер)</option>
                <option value="image/png">PNG (без потерь)</option>
              </select>
            </label>

            {format === 'image/jpeg' && (
              <label className="field">
                Качество: {Math.round(imageQuality * 100)}%
                <input
                  type="range"
                  min={0.4}
                  max={1}
                  step={0.01}
                  value={imageQuality}
                  onChange={(e) => setImageQuality(Number(e.target.value))}
                />
              </label>
            )}

            <label className="field">
              Размер кадра
              <select value={scale} onChange={(e) => setScale(Number(e.target.value))}>
                <option value={1}>Как в видео{size.width ? ` (${size.width}×${size.height})` : ''}</option>
                <option value={0.5}>Половина</option>
                <option value={0.25}>Четверть</option>
              </select>
            </label>

            <button className="primary" onClick={exportZip} disabled={busy || selectedCount === 0}>
              Скачать {selectedCount} кадров в ZIP
            </button>
            <button className="secondary" onClick={makeThumbs} disabled={busy || selectedCount === 0}>
              Показать кадры отрезка
            </button>

            <div className="divider" />
            <h3 className="section-title">Видео MP4</h3>
            <p className="hint no-gap">
              Готовый файл ровно с {FPS} кадрами в секунду за выбранный отрезок.
            </p>
            <label className="field">
              Качество видео
              <select value={videoQuality} onChange={(e) => setVideoQuality(e.target.value as VideoQuality)}>
                <option value="high">Высокое (больше файл)</option>
                <option value="balanced">Среднее</option>
                <option value="small">Низкое (меньше файл)</option>
              </select>
            </label>
            <label className="check">
              <input
                type="checkbox"
                checked={withAudio}
                onChange={(e) => setWithAudio(e.target.checked)}
                disabled={busy}
              />
              Сохранить звук
            </label>
            <button className="primary" onClick={exportVideo} disabled={busy || selectedCount === 0 || !mp4Supported}>
              Скачать MP4 ({(selectedCount / FPS).toFixed(1)} с)
            </button>
            {!mp4Supported && (
              <p className="error">Этот браузер не умеет кодировать MP4. Откройте страницу в Chrome или Edge.</p>
            )}

            {busy && (
              <div className="progress">
                <div className="progress-bar">
                  <span
                    style={{
                      width: progress ? `${(progress.done / Math.max(1, progress.total)) * 100}%` : '100%',
                    }}
                  />
                </div>
                <div className="progress-text">
                  {progress
                    ? `${progress.phase === 'video' ? 'Видео' : progress.phase === 'audio' ? 'Звук' : 'Кадры'}: ${
                        progress.done
                      } / ${progress.total}`
                    : 'Работаю…'}
                  <button className="ghost small" onClick={cancel}>
                    Остановить
                  </button>
                </div>
              </div>
            )}

            {error && <p className="error">{error}</p>}
            {note && <p className="note">{note}</p>}
            <p className="hint">
              Каждый кадр берётся в момент {`k / ${FPS}`} секунды. Файлы в ZIP нумеруются по номеру кадра.
            </p>
          </aside>
        </div>
      )}

      {thumbs.length > 0 && (
        <section className="panel gallery">
          <div className="gallery-head">
            <h2>Кадры отрезка ({thumbs.length})</h2>
            <button className="ghost" onClick={clearThumbs}>
              Очистить
            </button>
          </div>
          <div className="grid">
            {thumbs.map((thumb) => (
              <button
                key={thumb.index}
                className={`thumb ${thumb.index === current ? 'active' : ''}`}
                onClick={() => goTo(thumb.index)}
                title={`Кадр ${thumb.index + 1}`}
              >
                <img src={thumb.url} alt={`Кадр ${thumb.index + 1}`} />
                <span>{thumb.index + 1}</span>
              </button>
            ))}
          </div>
        </section>
      )}

      <canvas ref={canvasRef} className="hidden-canvas" />

      {editFrame !== null && videoRef.current && (
        <FrameEditor
          key={`${fileName}-${editFrame}`}
          video={videoRef.current}
          frameIndex={editFrame}
          existingOverlay={editsRef.current.get(editFrame) ?? null}
          onSave={saveEditedFrame}
          onCancel={() => setEditFrame(null)}
        />
      )}
    </div>
  );
}
