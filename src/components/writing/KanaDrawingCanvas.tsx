import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
} from 'react';
import type { WritingMode } from '../../data/kanaStrokesData';

interface InkPoint {
  x: number; // normalized 0..1
  y: number; // normalized 0..1
  r: number; // normalized radius 0..1
  a: number; // alpha 0..1
}

interface DrawnStroke {
  mode: WritingMode;
  points: InkPoint[];
}

export interface KanaDrawingCanvasHandle {
  clear: () => void;
  undo: () => void;
  exportPaperImageData: (size?: number) => ImageData | null;
}

interface KanaDrawingCanvasProps {
  mode: WritingMode;
  onStrokeCountChange: (count: number) => void;
  onFirstDraw?: () => void;
}

function drawSegmentOnCtx(
  ctx: CanvasRenderingContext2D,
  p0: InkPoint,
  p1: InkPoint,
  p2: InkPoint,
  strokeMode: WritingMode,
  size: number,
  inkRgb: [number, number, number]
) {
  const mx1 = (p0.x + p1.x) * 0.5 * size;
  const my1 = (p0.y + p1.y) * 0.5 * size;
  const cx = p1.x * size;
  const cy = p1.y * size;
  const mx2 = (p1.x + p2.x) * 0.5 * size;
  const my2 = (p1.y + p2.y) * 0.5 * size;
  const [ir, ig, ib] = inkRgb;

  if (strokeMode === 'normal') {
    ctx.beginPath();
    ctx.moveTo(mx1, my1);
    ctx.quadraticCurveTo(cx, cy, mx2, my2);
    ctx.strokeStyle = `rgba(${ir}, ${ig}, ${ib}, 0.95)`;
    ctx.lineWidth = Math.max(2.2, p1.r * 2 * size);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.stroke();
    return;
  }

  // Shodo calligraphic brush: dense elliptical sumi ink dabs along quadratic curve
  const dist = Math.hypot(mx2 - mx1, my2 - my1) + Math.hypot(cx - mx1, cy - my1) * 0.5;
  const steps = Math.max(2, Math.ceil(dist / 1.4));
  const rStart = (p0.r + p1.r) * 0.5 * size;
  const rEnd = (p1.r + p2.r) * 0.5 * size;
  const aStart = (p0.a + p1.a) * 0.5;
  const aEnd = (p1.a + p2.a) * 0.5;

  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const inv = 1 - t;
    const x = inv * inv * mx1 + 2 * inv * t * cx + t * t * mx2;
    const y = inv * inv * my1 + 2 * inv * t * cy + t * t * my2;
    const r = Math.max(1.2, rStart + (rEnd - rStart) * t);
    const alpha = aStart + (aEnd - aStart) * t;

    ctx.fillStyle = `rgba(${ir}, ${ig}, ${ib}, ${alpha.toFixed(3)})`;
    ctx.beginPath();
    ctx.ellipse(x, y, r * 1.06, r * 0.9, -0.66, 0, Math.PI * 2);
    ctx.fill();
  }
}

function drawSinglePointOnCtx(
  ctx: CanvasRenderingContext2D,
  p: InkPoint,
  strokeMode: WritingMode,
  size: number,
  inkRgb: [number, number, number]
) {
  const x = p.x * size;
  const y = p.y * size;
  const r = Math.max(1.5, p.r * size);
  const [ir, ig, ib] = inkRgb;
  ctx.fillStyle = `rgba(${ir}, ${ig}, ${ib}, 0.95)`;
  ctx.beginPath();
  if (strokeMode === 'shodo') {
    ctx.ellipse(x, y, r * 1.08, r * 0.92, -0.66, 0, Math.PI * 2);
  } else {
    ctx.arc(x, y, r, 0, Math.PI * 2);
  }
  ctx.fill();
}

function renderStrokesToCtx(
  ctx: CanvasRenderingContext2D,
  strokes: DrawnStroke[],
  size: number,
  inkRgb: [number, number, number]
) {
  for (const stroke of strokes) {
    const pts = stroke.points;
    if (pts.length === 0) continue;
    drawSinglePointOnCtx(ctx, pts[0], stroke.mode, size, inkRgb);
    if (pts.length === 2) {
      drawSegmentOnCtx(ctx, pts[0], pts[0], pts[1], stroke.mode, size, inkRgb);
    } else {
      for (let i = 1; i < pts.length - 1; i++) {
        drawSegmentOnCtx(ctx, pts[i - 1], pts[i], pts[i + 1], stroke.mode, size, inkRgb);
      }
      if (pts.length >= 2) {
        const last = pts[pts.length - 1];
        const prev = pts[pts.length - 2];
        drawSegmentOnCtx(ctx, prev, last, last, stroke.mode, size, inkRgb);
      }
    }
  }
}

const INK_RGB: [number, number, number] = [45, 28, 30]; // KanaQuest sumi #2d1c1e

export function computeBrushPoint(
  x: number,
  y: number,
  speed: number,
  pointerType: string,
  pressure: number,
  mode: WritingMode,
  isStart: boolean
): InkPoint {
  const hasPenPressure = pointerType === 'pen' && pressure > 0;

  if (mode === 'normal') {
    const base = 0.016;
    const pressureFactor = hasPenPressure
      ? 0.68 + Math.min(1, pressure) * 0.64
      : Math.max(0.86, Math.min(1.08, 1.04 - speed * 0.08));
    return { x, y, r: base * pressureFactor, a: 0.95 };
  }

  // Shodo: responsive pressure (Wacom/Huion/Apple Pencil) + velocity brush dynamics
  const speedFactor = Math.max(0, Math.min(1, 1 - speed / 2.2));
  const combined = hasPenPressure
    ? Math.min(1, pressure) * 0.78 + speedFactor * 0.22
    : speedFactor;
  const minR = 0.009;
  const maxR = 0.032;
  const radius = isStart
    ? hasPenPressure
      ? minR + (maxR - minR) * Math.max(0.35, Math.min(1, pressure))
      : 0.025
    : minR + (maxR - minR) * Math.pow(combined, 0.85);
  const alpha = isStart ? 0.96 : Math.max(0.78, Math.min(0.96, 0.95 - speed * 0.055));
  return { x, y, r: radius, a: alpha };
}

export const KanaDrawingCanvas = forwardRef<KanaDrawingCanvasHandle, KanaDrawingCanvasProps>(
  function KanaDrawingCanvas({ mode, onStrokeCountChange, onFirstDraw }, ref) {
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const strokesRef = useRef<DrawnStroke[]>([]);
    const activeStrokeRef = useRef<DrawnStroke | null>(null);
    const activePointerIdRef = useRef<number | null>(null);
    const activePointerTypeRef = useRef<string | null>(null);
    const isDrawingRef = useRef(false);
    const lastTimeRef = useRef(0);
    const smoothedSpeedRef = useRef(0);
    const sizeRef = useRef(400);

    const redrawAll = useCallback(() => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const dpr = window.devicePixelRatio || 1;
      const size = sizeRef.current;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, size, size);

      const all = activeStrokeRef.current
        ? [...strokesRef.current, activeStrokeRef.current]
        : strokesRef.current;
      renderStrokesToCtx(ctx, all, size, INK_RGB);
    }, []);

    useEffect(() => {
      const canvas = canvasRef.current;
      if (!canvas) return;

      const syncSize = () => {
        const rect = canvas.getBoundingClientRect();
        const size = Math.max(180, Math.round(rect.width));
        sizeRef.current = size;
        const dpr = window.devicePixelRatio || 1;
        canvas.width = Math.round(size * dpr);
        canvas.height = Math.round(size * dpr);
        redrawAll();
      };

      syncSize();
      const observer = new ResizeObserver(syncSize);
      observer.observe(canvas);
      return () => observer.disconnect();
    }, [redrawAll]);

    const undoLastStroke = useCallback(() => {
      if (strokesRef.current.length === 0) return;
      strokesRef.current = strokesRef.current.slice(0, -1);
      redrawAll();
      onStrokeCountChange(strokesRef.current.length);
    }, [onStrokeCountChange, redrawAll]);

    useImperativeHandle(
      ref,
      () => ({
        clear: () => {
          strokesRef.current = [];
          activeStrokeRef.current = null;
          activePointerIdRef.current = null;
          activePointerTypeRef.current = null;
          isDrawingRef.current = false;
          redrawAll();
          onStrokeCountChange(0);
        },
        undo: undoLastStroke,
        exportPaperImageData: (size = 512) => {
          const off = document.createElement('canvas');
          off.width = size;
          off.height = size;
          const ctx = off.getContext('2d');
          if (!ctx) return null;
          // Warm paper background so extractInkMask / compareHandwritingMasks scores cleanly
          ctx.fillStyle = '#fdfbf7';
          ctx.fillRect(0, 0, size, size);
          renderStrokesToCtx(ctx, strokesRef.current, size, [24, 20, 22]);
          return ctx.getImageData(0, 0, size, size);
        },
      }),
      [onStrokeCountChange, redrawAll, undoLastStroke]
    );

    const normalizeClientCoords = (
      clientX: number,
      clientY: number,
      rect: DOMRect
    ) => ({
      x: Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)),
      y: Math.min(1, Math.max(0, (clientY - rect.top) / rect.height)),
    });

    const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
      // Physical stylus eraser end triggers undo instead of drawing ink
      if (e.pointerType === 'pen' && (e.button === 5 || (e.buttons & 32) !== 0)) {
        e.preventDefault();
        undoLastStroke();
        return;
      }

      if (e.button !== 0 && e.pointerType !== 'touch') return;

      // Multi-touch & palm rejection: ignore secondary touches, but let stylus take over from palm touch
      if (activePointerIdRef.current !== null && activePointerIdRef.current !== e.pointerId) {
        if (e.pointerType === 'pen' && activePointerTypeRef.current === 'touch') {
          activeStrokeRef.current = null;
          redrawAll();
        } else {
          return;
        }
      }

      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      activePointerIdRef.current = e.pointerId;
      activePointerTypeRef.current = e.pointerType;

      const rect = e.currentTarget.getBoundingClientRect();
      const { x, y } = normalizeClientCoords(e.clientX, e.clientY, rect);
      isDrawingRef.current = true;
      lastTimeRef.current = performance.now();
      smoothedSpeedRef.current = 0;

      const firstPt = computeBrushPoint(x, y, 0, e.pointerType, e.pressure, mode, true);
      activeStrokeRef.current = { mode, points: [firstPt] };

      const canvas = canvasRef.current;
      const ctx = canvas?.getContext('2d');
      if (ctx) {
        const dpr = window.devicePixelRatio || 1;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        drawSinglePointOnCtx(ctx, firstPt, mode, sizeRef.current, INK_RGB);
      }

      if (strokesRef.current.length === 0) {
        onFirstDraw?.();
      }
    };

    const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (
        !isDrawingRef.current ||
        !activeStrokeRef.current ||
        activePointerIdRef.current !== e.pointerId
      ) {
        return;
      }

      const canvas = canvasRef.current;
      const ctx = canvas?.getContext('2d');
      if (!ctx) return;

      const rect = e.currentTarget.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const nativeEv = e.nativeEvent as PointerEvent;
      const rawEvents =
        typeof nativeEv.getCoalescedEvents === 'function' ? nativeEv.getCoalescedEvents() : [];
      const samples = rawEvents.length > 0 ? rawEvents : [nativeEv];

      const pts = activeStrokeRef.current.points;
      for (const sample of samples) {
        const { x, y } = normalizeClientCoords(sample.clientX, sample.clientY, rect);
        const prev = pts[pts.length - 1];
        const dist = Math.hypot(x - prev.x, y - prev.y);
        if (dist < 0.0028) continue;

        const now = sample.timeStamp || performance.now();
        const dt = Math.max(3, now - lastTimeRef.current);
        lastTimeRef.current = now;
        const instantSpeed = (dist * 1000) / dt;
        smoothedSpeedRef.current = smoothedSpeedRef.current * 0.65 + instantSpeed * 0.35;

        const pt = computeBrushPoint(
          x,
          y,
          smoothedSpeedRef.current,
          sample.pointerType || e.pointerType,
          sample.pressure,
          mode,
          false
        );
        pt.r = prev.r * 0.56 + pt.r * 0.44;
        pts.push(pt);

        const n = pts.length;
        if (n === 2) {
          drawSegmentOnCtx(ctx, pts[0], pts[0], pts[1], mode, sizeRef.current, INK_RGB);
        } else {
          drawSegmentOnCtx(ctx, pts[n - 3], pts[n - 2], pts[n - 1], mode, sizeRef.current, INK_RGB);
        }
      }
    };

    const finishStroke = (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (
        !isDrawingRef.current ||
        !activeStrokeRef.current ||
        activePointerIdRef.current !== e.pointerId
      ) {
        return;
      }

      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }

      const stroke = activeStrokeRef.current;
      const pts = stroke.points;

      if (stroke.mode === 'shodo' && pts.length >= 3 && smoothedSpeedRef.current > 0.72) {
        const last = pts[pts.length - 1];
        const prev = pts[pts.length - 2];
        const tail: InkPoint = {
          x: Math.min(1, Math.max(0, last.x + (last.x - prev.x) * 0.45)),
          y: Math.min(1, Math.max(0, last.y + (last.y - prev.y) * 0.45)),
          r: Math.max(0.005, last.r * 0.42),
          a: Math.max(0.65, last.a * 0.84),
        };
        pts.push(tail);
        const canvas = canvasRef.current;
        const ctx = canvas?.getContext('2d');
        if (ctx) {
          const dpr = window.devicePixelRatio || 1;
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          drawSegmentOnCtx(ctx, prev, last, tail, stroke.mode, sizeRef.current, INK_RGB);
        }
      }

      strokesRef.current = [...strokesRef.current, stroke];
      activeStrokeRef.current = null;
      activePointerIdRef.current = null;
      activePointerTypeRef.current = null;
      isDrawingRef.current = false;
      onStrokeCountChange(strokesRef.current.length);
    };

    return (
      <canvas
        ref={canvasRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={finishStroke}
        onPointerCancel={finishStroke}
        onContextMenu={(e) => e.preventDefault()}
        style={{ touchAction: 'none', WebkitUserSelect: 'none' }}
        aria-label="Lienzo táctil de escritura"
        className="absolute inset-0 z-20 h-full w-full cursor-crosshair touch-none select-none"
      />
    );
  }
);
