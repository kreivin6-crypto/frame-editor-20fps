import { useEffect, useRef, useState } from 'react';
import { frameTime, seekToTime } from './lib/frames';

type Tool = 'pencil' | 'eraser';

type Props = {
  video: HTMLVideoElement;
  frameIndex: number;
  existingOverlay: HTMLCanvasElement | null;
  onSave: (overlay: HTMLCanvasElement | null) => void;
  onCancel: () => void;
};

const MAX_UNDO = 10;

function hasVisiblePixels(canvas: HTMLCanvasElement): boolean {
  const ctx = canvas.getContext('2d');
  if (!ctx) return false;
  const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] !== 0) return true;
  }
  return false;
}

export default function FrameEditor({ video, frameIndex, existingOverlay, onSave, onCancel }: Props) {
  const displayRef = useRef<HTMLCanvasElement | null>(null);
  const baseRef = useRef<HTMLCanvasElement | null>(null);
  const overlayRef = useRef<HTMLCanvasElement | null>(null);
  const undoRef = useRef<ImageData[]>([]);
  const drawingRef = useRef(false);

  const [tool, setTool] = useState<Tool>('pencil');
  const [color, setColor] = useState('#ff3b3b');
  const [brushSize, setBrushSize] = useState(12);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  const [undoCount, setUndoCount] = useState(0);

  const render = () => {
    const display = displayRef.current;
    const base = baseRef.current;
    const overlay = overlayRef.current;
    if (!display || !base || !overlay) return;
    const ctx = display.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, display.width, display.height);
    ctx.drawImage(base, 0, 0);
    ctx.drawImage(overlay, 0, 0);
  };

  useEffect(() => {
    let cancelled = false;
    const init = async () => {
      try {
        video.pause();
        await seekToTime(video, frameTime(frameIndex));
        if (cancelled) return;

        const w = video.videoWidth || 1280;
        const h = video.videoHeight || 720;

        const base = document.createElement('canvas');
        base.width = w;
        base.height = h;
        const baseCtx = base.getContext('2d');
        if (!baseCtx) throw new Error('Браузер не дал холст для рисования');
        baseCtx.drawImage(video, 0, 0, w, h);

        const overlay = document.createElement('canvas');
        overlay.width = w;
        overlay.height = h;
        const overlayCtx = overlay.getContext('2d');
        if (!overlayCtx) throw new Error('Браузер не дал холст для рисования');
        if (existingOverlay) overlayCtx.drawImage(existingOverlay, 0, 0, w, h);

        const display = displayRef.current;
        if (!display) return;
        display.width = w;
        display.height = h;

        baseRef.current = base;
        overlayRef.current = overlay;
        render();
        setReady(true);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Не удалось открыть кадр.');
      }
    };
    void init();
    return () => {
      cancelled = true;
    };
    // кадр открывается один раз: компонент пересоздаётся через key
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const pushUndo = () => {
    const overlay = overlayRef.current;
    const ctx = overlay?.getContext('2d');
    if (!overlay || !ctx) return;
    undoRef.current.push(ctx.getImageData(0, 0, overlay.width, overlay.height));
    if (undoRef.current.length > MAX_UNDO) undoRef.current.shift();
    setUndoCount(undoRef.current.length);
  };

  const undo = () => {
    const overlay = overlayRef.current;
    const ctx = overlay?.getContext('2d');
    const snapshot = undoRef.current.pop();
    if (!overlay || !ctx || !snapshot) return;
    ctx.putImageData(snapshot, 0, 0);
    setUndoCount(undoRef.current.length);
    render();
  };

  const clear = () => {
    const overlay = overlayRef.current;
    const ctx = overlay?.getContext('2d');
    if (!overlay || !ctx) return;
    pushUndo();
    ctx.clearRect(0, 0, overlay.width, overlay.height);
    render();
  };

  const getPoint = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = e.currentTarget;
    const rect = canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    const scale = canvas.width / rect.width;
    return {
      x: (e.clientX - rect.left) * scale,
      y: (e.clientY - rect.top) * scale,
      scale,
    };
  };

  const drawStroke = (
    from: { x: number; y: number },
    to: { x: number; y: number },
    scale: number,
  ) => {
    const overlay = overlayRef.current;
    const ctx = overlay?.getContext('2d');
    if (!overlay || !ctx) return;

    const lineWidth = Math.max(1, brushSize * scale);
    ctx.save();
    ctx.globalCompositeOperation = tool === 'eraser' ? 'destination-out' : 'source-over';
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = lineWidth;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (from.x === to.x && from.y === to.y) {
      ctx.beginPath();
      ctx.arc(to.x, to.y, lineWidth / 2, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.beginPath();
      ctx.moveTo(from.x, from.y);
      ctx.lineTo(to.x, to.y);
      ctx.stroke();
    }
    ctx.restore();
    render();
  };

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!ready) return;
    const point = getPoint(e);
    if (!point) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* захват указателя недоступен */
    }
    pushUndo();
    drawingRef.current = true;
    lastPointRef.current = point;
    drawStroke(point, point, point.scale);
  };

  const lastPointRef = useRef<{ x: number; y: number; scale: number } | null>(null);

  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current) return;
    const point = getPoint(e);
    const last = lastPointRef.current;
    if (!point || !last) return;
    drawStroke(last, point, point.scale);
    lastPointRef.current = point;
  };

  const endStroke = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current) return;
    drawingRef.current = false;
    lastPointRef.current = null;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      /* захват уже снят */
    }
  };

  const save = () => {
    const overlay = overlayRef.current;
    if (!overlay) return;
    onSave(hasVisiblePixels(overlay) ? overlay : null);
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Редактор кадра">
      <div className="editor-modal">
        <div className="editor-head">
          <h2>Редактор кадра {frameIndex + 1}</h2>
          <button className="ghost" onClick={onCancel}>
            Закрыть
          </button>
        </div>

        <div className="editor-canvas-wrap">
          <canvas
            ref={displayRef}
            className="editor-canvas"
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={endStroke}
            onPointerCancel={endStroke}
            onPointerLeave={endStroke}
          />
          {!ready && !error && <div className="editor-loading">Загружаю кадр…</div>}
        </div>

        {error && <p className="error">{error}</p>}

        <div className="editor-tools">
          <button
            className={`tool-btn ${tool === 'pencil' ? 'active' : ''}`}
            onClick={() => setTool('pencil')}
          >
            ✏️ Карандаш
          </button>
          <button
            className={`tool-btn ${tool === 'eraser' ? 'active' : ''}`}
            onClick={() => setTool('eraser')}
          >
            🧽 Ластик
          </button>
          <label className="editor-color">
            Цвет
            <input type="color" value={color} onChange={(e) => setColor(e.target.value)} />
          </label>
          <label className="editor-size">
            Размер кисти: {brushSize} px
            <input
              type="range"
              min={2}
              max={60}
              value={brushSize}
              onChange={(e) => setBrushSize(Number(e.target.value))}
            />
          </label>
          <button className="ghost" onClick={undo} disabled={undoCount === 0}>
            ↩ Отменить
          </button>
          <button className="ghost" onClick={clear} disabled={!ready}>
            Очистить
          </button>
          <button className="primary" onClick={save} disabled={!ready}>
            Сохранить кадр
          </button>
        </div>

        <p className="hint">
          Рисуйте мышью или пальцем. Ластик стирает только нарисованное: под ним снова виден исходный кадр.
          Размер кисти указан для экрана.
        </p>
      </div>
    </div>
  );
}
