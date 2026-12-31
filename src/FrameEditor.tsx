import { useEffect, useRef, useState } from 'react';
import { clamp, frameTime, seekToTime } from './lib/frames';

type Tool = 'pencil' | 'eraser' | 'image' | 'select';
type Rect = { x: number; y: number; w: number; h: number };

type Props = {
  video: HTMLVideoElement;
  frameIndex: number;
  existingOverlay: HTMLCanvasElement | null;
  onSave: (overlay: HTMLCanvasElement | null) => void;
  onCancel: () => void;
};

type PlacedImage = { el: HTMLImageElement; x: number; y: number; w: number; h: number };
type ImageDrag = {
  mode: 'move' | 'resize';
  startX: number;
  startY: number;
  x: number;
  y: number;
  w: number;
  h: number;
  aspect: number;
};

type PieceDrag = {
  canvas: HTMLCanvasElement;
  startX: number;
  startY: number;
  origX: number;
  origY: number;
  x: number;
  y: number;
  w: number;
  h: number;
};

type PieceResize = {
  startX: number;
  w: number;
  x: number;
  y: number;
  aspect: number;
};

type PieceMove = {
  startX: number;
  startY: number;
  origX: number;
  origY: number;
};

type SelHover = 'piece' | 'frame' | 'resize' | null;

const MAX_UNDO = 10;
const MIN_IMAGE_PERCENT = 10;
const MAX_IMAGE_PERCENT = 400;

function isNearSelEdge(sel: Rect, point: { x: number; y: number }, scale: number): boolean {
  const edge = Math.min(Math.max(4, 8 * scale), sel.w / 3, sel.h / 3);
  return (
    point.x - sel.x <= edge ||
    sel.x + sel.w - point.x <= edge ||
    point.y - sel.y <= edge ||
    sel.y + sel.h - point.y <= edge
  );
}

function isNearSelHandle(sel: Rect, point: { x: number; y: number }, scale: number): boolean {
  const handle = Math.max(10 * scale, Math.max(sel.w, sel.h) * 0.08);
  return (
    Math.abs(point.x - (sel.x + sel.w)) <= handle && Math.abs(point.y - (sel.y + sel.h)) <= handle
  );
}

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
  const toolRef = useRef<Tool>('pencil');
  // Вставленная картинка и слой без неё (чтобы перерисовывать картинку при перетаскивании и изменении размера).
  const imgRef = useRef<PlacedImage | null>(null);
  const cleanRef = useRef<ImageData | null>(null);
  const baseImgRef = useRef<{ w: number; h: number; aspect: number } | null>(null);
  const imgDragRef = useRef<ImageDrag | null>(null);
  // Рамка выделения: selRef — готовая рамка, selStartRef — точка, с которой тянут.
  const selRef = useRef<Rect | null>(null);
  const selStartRef = useRef<{ x: number; y: number } | null>(null);
  // Перетаскивание готовой рамки: selMoveRef хранит точку захвата и начало рамки.
  const selMoveRef = useRef<{ startX: number; startY: number; x: number; y: number } | null>(null);
  // Вырезанный кусок кадра. Пока он не вставлен, его можно таскать и менять размер.
  const pieceRef = useRef<PieceDrag | null>(null);
  const pieceResizeRef = useRef<PieceResize | null>(null);
  // Точка захвата куска мышью; не null только пока кнопка мыши зажата.
  const pieceMoveRef = useRef<PieceMove | null>(null);

  const [tool, setTool] = useState<Tool>('pencil');
  const [color, setColor] = useState('#ff3b3b');
  const [brushSize, setBrushSize] = useState(12);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  const [undoCount, setUndoCount] = useState(0);
  const [imgPercent, setImgPercent] = useState(100);
  const [hasImage, setHasImage] = useState(false);
  const [hasSelection, setHasSelection] = useState(false);
  const [selHover, setSelHover] = useState<SelHover>(null);

  const chooseTool = (next: Tool) => {
    if (next !== toolRef.current) commitPiece();
    selRef.current = null;
    selStartRef.current = null;
    selMoveRef.current = null;
    pieceResizeRef.current = null;
    pieceMoveRef.current = null;
    setHasSelection(false);
    setSelHover(null);
    if (next !== toolRef.current) {
      // Картинка уже врисована в слой: при смене инструмента она остаётся на кадре.
      imgRef.current = null;
      cleanRef.current = null;
      imgDragRef.current = null;
      setHasImage(false);
    }
    toolRef.current = next;
    setTool(next);
  };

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

    // Вырезанный кусок, пока он не вставлен, рисуется поверх слоя в своём месте и размере.
    const piece = pieceRef.current;
    if (toolRef.current === 'select' && piece) {
      ctx.drawImage(piece.canvas, piece.x, piece.y, piece.w, piece.h);
    }

    const img = imgRef.current;
    if (toolRef.current === 'image' && img) {
      const unit = Math.max(6, Math.round(Math.max(display.width, display.height) * 0.014));
      ctx.save();
      ctx.lineWidth = Math.max(2, unit / 3);
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.75)';
      ctx.setLineDash([unit, unit * 0.7]);
      ctx.strokeRect(img.x, img.y, img.w, img.h);
      ctx.setLineDash([]);
      ctx.fillStyle = '#7c9cff';
      ctx.strokeStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(img.x + img.w, img.y + img.h, unit * 1.3, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    const sel = selRef.current;
    if (toolRef.current === 'select' && sel) {
      const unit = Math.max(4, Math.round(Math.max(display.width, display.height) * 0.008));
      ctx.save();
      ctx.fillStyle = 'rgba(124, 156, 255, 0.18)';
      ctx.fillRect(sel.x, sel.y, sel.w, sel.h);
      ctx.lineWidth = Math.max(2, unit / 2);
      ctx.strokeStyle = '#7c9cff';
      ctx.strokeRect(sel.x, sel.y, sel.w, sel.h);
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
      ctx.setLineDash([unit * 1.5, unit * 1.2]);
      ctx.strokeRect(sel.x, sel.y, sel.w, sel.h);
      if (pieceRef.current) {
        // Синяя точка в углу — за неё меняют размер куска.
        const hu = Math.max(6, Math.round(Math.max(display.width, display.height) * 0.014));
        ctx.setLineDash([]);
        ctx.fillStyle = '#7c9cff';
        ctx.strokeStyle = '#ffffff';
        ctx.beginPath();
        ctx.arc(sel.x + sel.w, sel.y + sel.h, hu * 1.3, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      ctx.restore();
    }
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
    // После отмены вставленная картинка считается закреплённой в слое.
    imgRef.current = null;
    cleanRef.current = null;
    imgDragRef.current = null;
    selRef.current = null;
    selStartRef.current = null;
    selMoveRef.current = null;
    pieceRef.current = null;
    pieceResizeRef.current = null;
    pieceMoveRef.current = null;
    setHasSelection(false);
    setSelHover(null);
    setHasImage(false);
    setUndoCount(undoRef.current.length);
    render();
  };

  const clear = () => {
    const overlay = overlayRef.current;
    const ctx = overlay?.getContext('2d');
    if (!overlay || !ctx) return;
    pushUndo();
    ctx.clearRect(0, 0, overlay.width, overlay.height);
    imgRef.current = null;
    cleanRef.current = null;
    imgDragRef.current = null;
    selRef.current = null;
    selStartRef.current = null;
    selMoveRef.current = null;
    pieceRef.current = null;
    pieceResizeRef.current = null;
    pieceMoveRef.current = null;
    setHasSelection(false);
    setSelHover(null);
    setHasImage(false);
    render();
  };

  /** Вклеивает плавающий кусок в слой на его текущее место. */
  const commitPiece = () => {
    const piece = pieceRef.current;
    const overlay = overlayRef.current;
    const ctx = overlay?.getContext('2d');
    if (overlay && ctx && piece) {
      const px = Math.round(clamp(piece.x, 0, Math.max(0, overlay.width - piece.w)));
      const py = Math.round(clamp(piece.y, 0, Math.max(0, overlay.height - piece.h)));
      const pw = Math.max(1, Math.round(Math.min(piece.w, overlay.width - px)));
      const ph = Math.max(1, Math.round(Math.min(piece.h, overlay.height - py)));
      ctx.drawImage(piece.canvas, px, py, pw, ph);
    }
    pieceRef.current = null;
    pieceResizeRef.current = null;
    pieceMoveRef.current = null;
  };

  /** Вырезает участок рамки (кадр вместе с рисунком) в плавающий кусок. */
  const cutSelected = () => {
    const overlay = overlayRef.current;
    const ctx = overlay?.getContext('2d');
    const sel = selRef.current;
    if (!overlay || !ctx || !sel) return false;
    pushUndo();
    const rx = clamp(Math.round(sel.x), 0, overlay.width - 1);
    const ry = clamp(Math.round(sel.y), 0, overlay.height - 1);
    const rw = Math.max(1, Math.min(Math.round(sel.w), overlay.width - rx));
    const rh = Math.max(1, Math.min(Math.round(sel.h), overlay.height - ry));
    const piece = document.createElement('canvas');
    piece.width = rw;
    piece.height = rh;
    const pctx = piece.getContext('2d');
    if (pctx) {
      // В кусок берётся сам кадр (видео), а сверху — нарисованное в слое.
      const baseNow = baseRef.current;
      if (baseNow) pctx.drawImage(baseNow, rx, ry, rw, rh, 0, 0, rw, rh);
      pctx.drawImage(overlay, rx, ry, rw, rh, 0, 0, rw, rh);
    }
    ctx.save();
    ctx.globalCompositeOperation = 'destination-out';
    ctx.fillStyle = '#000';
    ctx.fillRect(rx, ry, rw, rh);
    ctx.restore();
    pieceRef.current = {
      canvas: piece,
      startX: 0,
      startY: 0,
      origX: rx,
      origY: ry,
      x: rx,
      y: ry,
      w: rw,
      h: rh,
    };
    selRef.current = { x: rx, y: ry, w: rw, h: rh };
    return true;
  };

  const resizePieceTo = (wishW: number) => {
    const piece = pieceRef.current;
    const overlay = overlayRef.current;
    if (!piece || !overlay) return;
    const aspect = piece.canvas.width / piece.canvas.height;
    const maxW = Math.min(overlay.width, overlay.height * aspect);
    const w = clamp(wishW, 16, Math.max(16, maxW));
    const h = w / aspect;
    const cx = piece.x + piece.w / 2;
    const cy = piece.y + piece.h / 2;
    const nx = clamp(cx - w / 2, 0, overlay.width - w);
    const ny = clamp(cy - h / 2, 0, overlay.height - h);
    pieceRef.current = { ...piece, x: nx, y: ny, w, h };
    selRef.current = { x: nx, y: ny, w, h };
    render();
  };

  /** Кнопки «Мельче» / «Крупнее»: сначала вырезают кусок, если он ещё не вырезан. */
  const stepPiece = (delta: number) => {
    if (!pieceRef.current && !cutSelected()) return;
    const piece = pieceRef.current;
    if (!piece) return;
    resizePieceTo(piece.w * (1 + delta / 100));
  };

  /** Стирает нарисованное внутри рамки или выбрасывает вырезанный кусок: под ними снова виден исходный кадр. */
  const deleteSelected = () => {
    const overlay = overlayRef.current;
    const ctx = overlay?.getContext('2d');
    const sel = selRef.current;
    if (!overlay || !ctx || !sel) return;
    if (pieceRef.current) {
      // Кусок уже вырезан из слоя — просто выбрасываем его.
      pieceRef.current = null;
      pieceResizeRef.current = null;
      pieceMoveRef.current = null;
    } else {
      pushUndo();
      ctx.save();
      ctx.globalCompositeOperation = 'destination-out';
      ctx.fillStyle = '#000';
      ctx.fillRect(sel.x, sel.y, sel.w, sel.h);
      ctx.restore();
    }
    selRef.current = null;
    selStartRef.current = null;
    selMoveRef.current = null;
    setHasSelection(false);
    setSelHover(null);
    render();
  };

  const clearSelection = () => {
    // Вставленный кусок остаётся на кадре, снимается только рамка.
    commitPiece();
    selRef.current = null;
    selStartRef.current = null;
    selMoveRef.current = null;
    setHasSelection(false);
    setSelHover(null);
    render();
  };

  /** Перерисовывает слой: рисунок без картинки + картинка в новом месте и размере. */
  const applyImage = () => {
    const overlay = overlayRef.current;
    const ctx = overlay?.getContext('2d');
    const img = imgRef.current;
    const clean = cleanRef.current;
    if (!overlay || !ctx || !img || !clean) return;
    ctx.putImageData(clean, 0, 0);
    ctx.drawImage(img.el, img.x, img.y, img.w, img.h);
    render();
  };

  const onPickImage = (file: File | undefined) => {
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setError('Это не картинка. Выберите PNG, JPEG, WebP или GIF.');
      return;
    }
    const url = URL.createObjectURL(file);
    const el = new Image();
    el.onload = () => {
      URL.revokeObjectURL(url);
      const overlay = overlayRef.current;
      const ctx = overlay?.getContext('2d');
      if (!overlay || !ctx) return;
      const natW = el.naturalWidth || 1;
      const natH = el.naturalHeight || 1;
      const aspect = natW / natH;

      pushUndo();
      setError('');
      cleanRef.current = ctx.getImageData(0, 0, overlay.width, overlay.height);

      let w = overlay.width * 0.5;
      let h = w / aspect;
      if (h > overlay.height * 0.9) {
        h = overlay.height * 0.9;
        w = h * aspect;
      }
      baseImgRef.current = { w, h, aspect };
      imgRef.current = {
        el,
        x: (overlay.width - w) / 2,
        y: (overlay.height - h) / 2,
        w,
        h,
      };
      imgDragRef.current = null;
      toolRef.current = 'image';
      setTool('image');
      setImgPercent(100);
      setHasImage(true);
      applyImage();
    };
    el.onerror = () => {
      URL.revokeObjectURL(url);
      setError('Не удалось открыть эту картинку.');
    };
    el.src = url;
  };

  const resizeImageTo = (percent: number) => {
    const img = imgRef.current;
    const overlay = overlayRef.current;
    const base = baseImgRef.current;
    if (!img || !overlay || !base) return;
    const pct = clamp(percent, MIN_IMAGE_PERCENT, MAX_IMAGE_PERCENT);
    const cx = img.x + img.w / 2;
    const cy = img.y + img.h / 2;
    const w = Math.max(16, (base.w * pct) / 100);
    const h = Math.max(16, w / base.aspect);
    const nx = clamp(cx - w / 2, -w / 2, overlay.width - w / 2);
    const ny = clamp(cy - h / 2, -h / 2, overlay.height - h / 2);
    imgRef.current = { ...img, x: nx, y: ny, w, h };
    setImgPercent(Math.round(pct));
    applyImage();
  };

  const stepImage = (delta: number) => {
    if (!imgRef.current) return;
    pushUndo();
    resizeImageTo(imgPercent + delta);
  };

  const removeImage = () => {
    const overlay = overlayRef.current;
    const ctx = overlay?.getContext('2d');
    const clean = cleanRef.current;
    if (!overlay || !ctx || !clean) return;
    pushUndo();
    ctx.putImageData(clean, 0, 0);
    imgRef.current = null;
    cleanRef.current = null;
    imgDragRef.current = null;
    toolRef.current = 'pencil';
    setTool('pencil');
    setHasImage(false);
    setImgPercent(100);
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
    ctx.globalCompositeOperation = toolRef.current === 'eraser' ? 'destination-out' : 'source-over';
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

    if (toolRef.current === 'select') {
      e.preventDefault();
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        /* захват указателя недоступен */
      }
      const current = selRef.current;
      if (
        current &&
        point.x >= current.x &&
        point.x <= current.x + current.w &&
        point.y >= current.y &&
        point.y <= current.y + current.h
      ) {
        const pieceNow = pieceRef.current;
        if (pieceNow) {
          // Кусок уже вырезан: угол рамки — меняем размер, середина — тащим кусок.
          if (isNearSelHandle(current, point, point.scale)) {
            pieceResizeRef.current = {
              startX: point.x,
              w: pieceNow.w,
              x: pieceNow.x,
              y: pieceNow.y,
              aspect: pieceNow.canvas.width / pieceNow.canvas.height,
            };
            render();
            return;
          }
          pieceMoveRef.current = { startX: point.x, startY: point.y, origX: pieceNow.x, origY: pieceNow.y };
          render();
          return;
        }
        if (isNearSelEdge(current, point, point.scale)) {
          // Захватили за край — двигается только рамка.
          selMoveRef.current = { startX: point.x, startY: point.y, x: current.x, y: current.y };
          render();
          return;
        }
        // Захватили за середину — вырезаем кусок кадра и тащим его.
        if (cutSelected()) {
          const p0 = pieceRef.current;
          if (p0) pieceMoveRef.current = { startX: point.x, startY: point.y, origX: p0.x, origY: p0.y };
          selMoveRef.current = null;
          render();
          return;
        }
      }
      // Начинаем новую рамку: прошлый плавающий кусок вклеиваем на место.
      commitPiece();
      selMoveRef.current = null;
      selStartRef.current = { x: point.x, y: point.y };
      selRef.current = { x: point.x, y: point.y, w: 0, h: 0 };
      setHasSelection(false);
      render();
      return;
    }

    const img = imgRef.current;
    if (toolRef.current === 'image' && img && cleanRef.current) {
      const handle = Math.max(18 * point.scale, Math.max(img.w, img.h) * 0.08);
      const inHandle =
        Math.abs(point.x - (img.x + img.w)) <= handle && Math.abs(point.y - (img.y + img.h)) <= handle;
      const inside = point.x >= img.x && point.x <= img.x + img.w && point.y >= img.y && point.y <= img.y + img.h;
      if (!inHandle && !inside) return;
      e.preventDefault();
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        /* захват указателя недоступен */
      }
      pushUndo();
      imgDragRef.current = {
        mode: inHandle ? 'resize' : 'move',
        startX: point.x,
        startY: point.y,
        x: img.x,
        y: img.y,
        w: img.w,
        h: img.h,
        aspect: img.w / img.h,
      };
      return;
    }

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
    const overlayForSel = overlayRef.current;
    const pieceResize = pieceResizeRef.current;
    if (toolRef.current === 'select' && pieceResize && pieceRef.current && overlayForSel) {
      const point = getPoint(e);
      if (!point) return;
      const p = pieceRef.current;
      const maxW = Math.max(
        16,
        Math.min(overlayForSel.width - pieceResize.x, (overlayForSel.height - pieceResize.y) * pieceResize.aspect),
      );
      const w = clamp(pieceResize.w + (point.x - pieceResize.startX), 16, maxW);
      const h = w / pieceResize.aspect;
      pieceRef.current = { ...p, x: pieceResize.x, y: pieceResize.y, w, h };
      selRef.current = { x: pieceResize.x, y: pieceResize.y, w, h };
      render();
      return;
    }

    const piece = pieceRef.current;
    const pieceMove = pieceMoveRef.current;
    if (toolRef.current === 'select' && piece && pieceMove && overlayForSel) {
      const point = getPoint(e);
      if (!point) return;
      const nx = clamp(pieceMove.origX + (point.x - pieceMove.startX), 0, Math.max(0, overlayForSel.width - piece.w));
      const ny = clamp(pieceMove.origY + (point.y - pieceMove.startY), 0, Math.max(0, overlayForSel.height - piece.h));
      pieceRef.current = { ...piece, x: nx, y: ny };
      selRef.current = { x: nx, y: ny, w: piece.w, h: piece.h };
      render();
      return;
    }

    const selMove = selMoveRef.current;
    if (toolRef.current === 'select' && selMove && selRef.current && overlayForSel) {
      const point = getPoint(e);
      if (!point) return;
      const sel = selRef.current;
      const nx = clamp(selMove.x + (point.x - selMove.startX), 0, Math.max(0, overlayForSel.width - sel.w));
      const ny = clamp(selMove.y + (point.y - selMove.startY), 0, Math.max(0, overlayForSel.height - sel.h));
      selRef.current = { ...sel, x: nx, y: ny };
      render();
      return;
    }

    const selStart = selStartRef.current;
    if (toolRef.current === 'select' && selStart) {
      const point = getPoint(e);
      if (!point) return;
      selRef.current = {
        x: Math.min(selStart.x, point.x),
        y: Math.min(selStart.y, point.y),
        w: Math.abs(point.x - selStart.x),
        h: Math.abs(point.y - selStart.y),
      };
      render();
      return;
    }

    if (toolRef.current === 'select') {
      // Курсор: «изменить размер» над синей точкой, «переместить» в середине, «схватить» над краем рамки.
      const sel = selRef.current;
      const point = getPoint(e);
      let next: SelHover = null;
      if (
        sel &&
        point &&
        point.x >= sel.x &&
        point.x <= sel.x + sel.w &&
        point.y >= sel.y &&
        point.y <= sel.y + sel.h
      ) {
        if (pieceRef.current) {
          next = isNearSelHandle(sel, point, point.scale) ? 'resize' : 'piece';
        } else {
          next = isNearSelEdge(sel, point, point.scale) ? 'frame' : 'piece';
        }
      }
      if (next !== selHover) setSelHover(next);
      return;
    }

    const drag = imgDragRef.current;
    const img = imgRef.current;
    const overlay = overlayRef.current;
    if (drag && img && overlay) {
      const point = getPoint(e);
      if (!point) return;
      if (drag.mode === 'move') {
        const nx = clamp(drag.x + (point.x - drag.startX), -img.w / 2, overlay.width - img.w / 2);
        const ny = clamp(drag.y + (point.y - drag.startY), -img.h / 2, overlay.height - img.h / 2);
        imgRef.current = { ...img, x: nx, y: ny };
      } else {
        const w = clamp(drag.w + (point.x - drag.startX), Math.max(16, overlay.width * 0.03), overlay.width * 5);
        const h = w / drag.aspect;
        imgRef.current = { ...img, w, h };
        const base = baseImgRef.current;
        if (base) setImgPercent(Math.round(clamp((w / base.w) * 100, MIN_IMAGE_PERCENT, MAX_IMAGE_PERCENT)));
      }
      applyImage();
      return;
    }

    if (!drawingRef.current) return;
    const point = getPoint(e);
    const last = lastPointRef.current;
    if (!point || !last) return;
    drawStroke(last, point, point.scale);
    lastPointRef.current = point;
  };

  const endStroke = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (pieceResizeRef.current) {
      pieceResizeRef.current = null;
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        /* захват уже снят */
      }
      render();
      return;
    }
    if (pieceMoveRef.current) {
      // Отпустили мышь — кусок остаётся плавающим: его можно таскать и менять размер,
      // пока не нажата «Снять выделение», «Удалить выделенное», «Сохранить кадр» или другой инструмент.
      pieceMoveRef.current = null;
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        /* захват уже снят */
      }
      render();
      return;
    }
    if (selMoveRef.current) {
      selMoveRef.current = null;
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        /* захват уже снят */
      }
      render();
      return;
    }
    if (selStartRef.current) {
      selStartRef.current = null;
      const overlay = overlayRef.current;
      const minSize = Math.max(8, (overlay ? Math.max(overlay.width, overlay.height) : 720) * 0.01);
      const sel = selRef.current;
      if (sel && (sel.w < minSize || sel.h < minSize)) selRef.current = null;
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        /* захват уже снят */
      }
      setHasSelection(!!selRef.current);
      render();
      return;
    }
    if (imgDragRef.current) {
      imgDragRef.current = null;
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        /* захват уже снят */
      }
      return;
    }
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
    commitPiece();
    onSave(hasVisiblePixels(overlay) ? overlay : null);
  };

  const imageMode = tool === 'image' && hasImage;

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
            className={`editor-canvas ${imageMode ? 'image-mode' : ''} ${
              tool === 'select' ? 'select-mode' : ''
            } ${tool === 'select' && selHover === 'piece' ? 'sel-move' : ''            } ${tool === 'select' && selHover === 'frame' ? 'sel-frame' : ''} ${
              tool === 'select' && selHover === 'resize' ? 'sel-resize' : ''
            }`}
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
            onClick={() => chooseTool('pencil')}
          >
            ✏️ Карандаш
          </button>
          <button
            className={`tool-btn ${tool === 'eraser' ? 'active' : ''}`}
            onClick={() => chooseTool('eraser')}
          >
            🧽 Ластик
          </button>
          <button
            className={`tool-btn ${tool === 'select' ? 'active' : ''}`}
            onClick={() => chooseTool('select')}
            title="Выделить прямоугольник: удалить, перенести или изменить размер куска кадра"
          >
            ▭ Рамка
          </button>
          <label className={`tool-btn tool-file ${tool === 'image' ? 'active' : ''}`}>
            🖼 Картинка
            <input
              type="file"
              accept="image/*"
              onChange={(e) => {
                const picked = e.target.files?.[0];
                e.target.value = '';
                onPickImage(picked);
              }}
            />
          </label>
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

        <div className="editor-tools">
          {tool === 'select' ? (
            <>
              <button className="primary" onClick={deleteSelected} disabled={!hasSelection}>
                🗑 Удалить выделенное
              </button>
              <button className="ghost" onClick={() => stepPiece(-10)} disabled={!hasSelection} title="Уменьшить кусок">
                ➖ Мельче
              </button>
              <button className="ghost" onClick={() => stepPiece(10)} disabled={!hasSelection} title="Увеличить кусок">
                ➕ Крупнее
              </button>
              <button className="ghost" onClick={clearSelection} disabled={!hasSelection}>
                Снять выделение
              </button>
              <p className="hint no-gap">
                Проведите рамку мышью по кадру. Потяните рамку за середину — кусок кадра (картинка вместе с
                рисунком) вырежется и поедет за мышью. Пока кусок не вставлен, его размер меняют кнопки
                «Мельче» / «Крупнее» и синяя точка в углу рамки. «Снять выделение» или смена инструмента
                вставляют кусок на место. «Удалить выделенное» стирает кусок или нарисованное внутри рамки.
              </p>
            </>
          ) : imageMode ? (
            <>
              <button className="ghost" onClick={() => stepImage(-10)} title="Уменьшить картинку">
                ➖ Уменьшить
              </button>
              <button className="ghost" onClick={() => stepImage(10)} title="Увеличить картинку">
                ➕ Увеличить
              </button>
              <label className="editor-size">
                Размер картинки: {imgPercent}%
                <input
                  type="range"
                  min={MIN_IMAGE_PERCENT}
                  max={MAX_IMAGE_PERCENT}
                  value={imgPercent}
                  onPointerDown={pushUndo}
                  onChange={(e) => resizeImageTo(Number(e.target.value))}
                />
              </label>
              <button className="ghost" onClick={removeImage}>
                🗑 Убрать картинку
              </button>
            </>
          ) : (
            <p className="hint no-gap">
              Картинка встанет в центр кадра. Потом её можно перетаскивать мышью, менять размер кнопками
              «Уменьшить» / «Увеличить», ползунком или за синюю точку в углу.
            </p>
          )}
        </div>

        <p className="hint">
          Рисуйте мышью или пальцем. Ластик и рамка стирают только нарисованное: под ними снова виден
          исходный кадр. Размер кисти указан для экрана.
        </p>
      </div>
    </div>
  );
}
