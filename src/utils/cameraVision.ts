/**
 * 100% client-side TypeScript computer-vision engine for overhead/screen-mounted webcam
 * kana writing practice (no Python server required; runs natively in browser Canvas/TypedArrays).
 *
 * Includes:
 * - Lossless orientation (0/90/180/270), fine angle (-45..+45), independent H/V flips, contrast & sharpen
 * - Exact 3x3 projective homography warp for single sheet OR multi-cell mat grid (e.g. 6x3 water mat)
 * - Red-channel + red-excess suppression so red grid lines & printed red kanas vanish cleanly
 * - Separable O(N) morphological background reconstruction (solid thick Shodo brush strokes)
 * - Optical Laplacian sharpness metrics, lighting/glare telemetry & hand stability check
 * - Exact linear-time Felzenszwalb-Huttenlocher 2D Euclidean Distance Transform for handwriting scoring
 */

import type { KanaStrokeItem, WritingMode } from '../data/kanaStrokesData';

export type CornerPoint = [number, number];

export interface ProjectedCell {
  col: number;
  row: number;
  points: CornerPoint[];
}

export interface OrientOptions {
  rotation: number;
  fineAngle: number;
  flipH: boolean;
  flipV: boolean;
  sharpen: number;
  contrast: number;
}

export interface LiveCameraMetrics {
  sharpnessRaw: number;
  sharpnessScore: number;
  focusStatus: 'desenfocado' | 'aceptable' | 'enfocado';
  brightness: number;
  lightStatus: 'oscuro' | 'optimo' | 'sobreexpuesto';
  glarePct: number;
  inkPct: number;
  motionScore: number;
  isStable: boolean;
}

export interface CompareHandwritingResult {
  hasInk: boolean;
  score: number;
  precision: number;
  coverage: number;
  balance: number;
  inkPct: number;
  feedback: string;
  overlayDataUrl: string;
  inkPreviewDataUrl: string;
}

export const DEFAULT_CORNERS: CornerPoint[] = [
  [0.18, 0.14],
  [0.82, 0.14],
  [0.82, 0.86],
  [0.18, 0.86],
];

function createImageData(data: Uint8ClampedArray<ArrayBuffer>, width: number, height: number): ImageData {
  if (typeof ImageData !== 'undefined') {
    return new ImageData(data, width, height);
  }
  return { data, width, height, colorSpace: 'srgb' } as ImageData;
}

/** Order 4 arbitrary points consistently as [TL, TR, BR, BL]. */
export function orderQuadPoints(pts: CornerPoint[]): CornerPoint[] {
  if (pts.length !== 4) return pts;
  const sums = pts.map(([x, y]) => x + y);
  const diffs = pts.map(([x, y]) => y - x);
  const tl = pts[sums.indexOf(Math.min(...sums))];
  const br = pts[sums.indexOf(Math.max(...sums))];
  const tr = pts[diffs.indexOf(Math.min(...diffs))];
  const bl = pts[diffs.indexOf(Math.max(...diffs))];
  return [tl, tr, br, bl];
}

/** Compute 3x3 projective homography mapping unit square [0,1]^2 -> quad [TL, TR, BR, BL]. */
export function solveUnitSquareToQuad(quad: CornerPoint[]): Float64Array {
  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = quad;
  const dx1 = x1 - x2;
  const dx2 = x3 - x2;
  const dx3 = x0 - x1 + x2 - x3;
  const dy1 = y1 - y2;
  const dy2 = y3 - y2;
  const dy3 = y0 - y1 + y2 - y3;

  const det = dx1 * dy2 - dx2 * dy1;
  if (Math.abs(det) < 1e-9) {
    return new Float64Array([x1 - x0, x3 - x0, x0, y1 - y0, y3 - y0, y0, 0, 0, 1]);
  }

  const g = (dx3 * dy2 - dx2 * dy3) / det;
  const h = (dx1 * dy3 - dx3 * dy1) / det;
  const a = x1 - x0 + g * x1;
  const b = x3 - x0 + h * x3;
  const c = x0;
  const d = y1 - y0 + g * y1;
  const e = y3 - y0 + h * y3;
  const f = y0;
  return new Float64Array([a, b, c, d, e, f, g, h, 1]);
}

function applyH(H: Float64Array, u: number, v: number): CornerPoint {
  const w = H[6] * u + H[7] * v + H[8];
  return [(H[0] * u + H[1] * v + H[2]) / w, (H[3] * u + H[4] * v + H[5]) / w];
}

/** Project clickable mat grid squares matching true camera perspective at 60fps in SVG. */
export function projectMatGridCells(
  corners: CornerPoint[],
  cols: number,
  rows: number
): ProjectedCell[] {
  const ordered = orderQuadPoints(corners);
  const H = solveUnitSquareToQuad(ordered);
  const safeCols = Math.max(1, cols);
  const safeRows = Math.max(1, rows);
  const cells: ProjectedCell[] = [];

  for (let r = 0; r < safeRows; r++) {
    for (let c = 0; c < safeCols; c++) {
      const u0 = c / safeCols;
      const u1 = (c + 1) / safeCols;
      const v0 = r / safeRows;
      const v1 = (r + 1) / safeRows;
      cells.push({
        col: c,
        row: r,
        points: [applyH(H, u0, v0), applyH(H, u1, v0), applyH(H, u1, v1), applyH(H, u0, v1)],
      });
    }
  }
  return cells;
}

/** Draw live video frame onto a canvas applying rotation, fine angle, flips & CSS contrast. */
export function drawOrientedVideoFrame(
  video: HTMLVideoElement,
  targetCanvas: HTMLCanvasElement,
  opts: OrientOptions,
  applyEnhance = true
): { width: number; height: number } | null {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) return null;

  const rot = ((opts.rotation % 360) + 360) % 360;
  const swap = rot === 90 || rot === 270;
  const outW = swap ? vh : vw;
  const outH = swap ? vw : vh;

  if (targetCanvas.width !== outW || targetCanvas.height !== outH) {
    targetCanvas.width = outW;
    targetCanvas.height = outH;
  }

  const ctx = targetCanvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;

  ctx.save();
  ctx.filter = applyEnhance && Math.abs(opts.contrast - 1.0) >= 0.03
    ? `contrast(${Math.round(opts.contrast * 100)}%)`
    : 'none';
  ctx.translate(outW * 0.5, outH * 0.5);
  ctx.scale(opts.flipH ? -1 : 1, opts.flipV ? -1 : 1);
  ctx.rotate(((rot + opts.fineAngle) * Math.PI) / 180);
  ctx.drawImage(video, -vw * 0.5, -vh * 0.5, vw, vh);
  ctx.restore();

  return { width: outW, height: outH };
}

/** Fast unsharp-mask sharpen applied directly to RGBA ImageData. */
export function applySharpenInPlace(img: ImageData, sharpenPct: number): void {
  if (sharpenPct <= 0) return;
  const { width: w, height: h, data } = img;
  const amount = Math.min(1.6, Math.max(0, sharpenPct) / 60);
  const copy = new Uint8ClampedArray(data);

  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const idx = (row + x) * 4;
      for (let c = 0; c < 3; c++) {
        const center = copy[idx + c];
        const avg =
          (copy[idx - 4 + c] +
            copy[idx + 4 + c] +
            copy[idx - w * 4 + c] +
            copy[idx + w * 4 + c]) *
          0.25;
        const val = center + (center - avg) * amount;
        data[idx + c] = val < 0 ? 0 : val > 255 ? 255 : val;
      }
    }
  }
}

/**
 * Warp either the full calibrated mat (1x1) or a single mat cell (cellCol, cellRow)
 * directly from oriented source ImageData into a crisp outSize x outSize square
 * via exact single-pass inverse projective homography + bilinear interpolation.
 */
export function warpCellImageData(
  src: ImageData,
  normCorners: CornerPoint[],
  gridCols: number,
  gridRows: number,
  cellCol: number,
  cellRow: number,
  outSize: number
): ImageData {
  const sw = src.width;
  const sh = src.height;
  const sdata = src.data;

  const cols = Math.max(1, gridCols);
  const rows = Math.max(1, gridRows);
  const cIdx = Math.min(cols - 1, Math.max(0, cellCol));
  const rIdx = Math.min(rows - 1, Math.max(0, cellRow));

  const orderedNorm = orderQuadPoints(normCorners.length === 4 ? normCorners : DEFAULT_CORNERS);
  const pxQuad: CornerPoint[] = orderedNorm.map(([x, y]) => [x * (sw - 1), y * (sh - 1)]);
  const H = solveUnitSquareToQuad(pxQuad);

  const uStart = cIdx / cols;
  const uSpan = 1 / cols;
  const vStart = rIdx / rows;
  const vSpan = 1 / rows;
  const denom = Math.max(1, outSize - 1);

  const out = new Uint8ClampedArray(outSize * outSize * 4);
  const H0 = H[0], H1 = H[1], H2 = H[2];
  const H3 = H[3], H4 = H[4], H5 = H[5];
  const H6 = H[6], H7 = H[7], H8 = H[8];

  for (let dy = 0; dy < outSize; dy++) {
    const v = vStart + (dy / denom) * vSpan;
    const rowOut = dy * outSize * 4;
    const baseX = H1 * v + H2;
    const baseY = H4 * v + H5;
    const baseW = H7 * v + H8;

    for (let dx = 0; dx < outSize; dx++) {
      const u = uStart + (dx / denom) * uSpan;
      const w = H6 * u + baseW;
      const sx = (H0 * u + baseX) / w;
      const sy = (H3 * u + baseY) / w;

      const oIdx = rowOut + dx * 4;
      if (sx < 0 || sy < 0 || sx >= sw - 1 || sy >= sh - 1) {
        out[oIdx] = 248;
        out[oIdx + 1] = 244;
        out[oIdx + 2] = 240;
        out[oIdx + 3] = 255;
        continue;
      }

      const x0 = sx | 0;
      const y0 = sy | 0;
      const fx = sx - x0;
      const fy = sy - y0;
      const ifx = 1 - fx;
      const ify = 1 - fy;

      const i00 = (y0 * sw + x0) * 4;
      const i10 = i00 + 4;
      const i01 = i00 + sw * 4;
      const i11 = i01 + 4;

      const w00 = ifx * ify;
      const w10 = fx * ify;
      const w01 = ifx * fy;
      const w11 = fx * fy;

      out[oIdx] = sdata[i00] * w00 + sdata[i10] * w10 + sdata[i01] * w01 + sdata[i11] * w11;
      out[oIdx + 1] = sdata[i00 + 1] * w00 + sdata[i10 + 1] * w10 + sdata[i01 + 1] * w01 + sdata[i11 + 1] * w11;
      out[oIdx + 2] = sdata[i00 + 2] * w00 + sdata[i10 + 2] * w10 + sdata[i01 + 2] * w01 + sdata[i11 + 2] * w11;
      out[oIdx + 3] = 255;
    }
  }

  return createImageData(out, outSize, outSize);
}

/** Separable 1D max or min sliding window filter (for fast morphological closing). */
function morph1D(
  src: Uint8Array,
  w: number,
  h: number,
  radius: number,
  isMax: boolean
): Uint8Array {
  const tmp = new Uint8Array(w * h);
  const dst = new Uint8Array(w * h);

  // Horizontal pass
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(w - 1, x + radius);
      let best = src[row + x0];
      if (isMax) {
        for (let k = x0 + 1; k <= x1; k++) {
          if (src[row + k] > best) best = src[row + k];
        }
      } else {
        for (let k = x0 + 1; k <= x1; k++) {
          if (src[row + k] < best) best = src[row + k];
        }
      }
      tmp[row + x] = best;
    }
  }

  // Vertical pass
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      const y0 = Math.max(0, y - radius);
      const y1 = Math.min(h - 1, y + radius);
      let best = tmp[y0 * w + x];
      if (isMax) {
        for (let k = y0 + 1; k <= y1; k++) {
          if (tmp[k * w + x] > best) best = tmp[k * w + x];
        }
      } else {
        for (let k = y0 + 1; k <= y1; k++) {
          if (tmp[k * w + x] < best) best = tmp[k * w + x];
        }
      }
      dst[y * w + x] = best;
    }
  }

  return dst;
}

/**
 * Extract solid ink binary mask (0 or 255) resilient to uneven desk lighting and red-grid mats.
 * When ignoreRed=true, uses Red-channel + red-excess suppression so printed red grids/guides vanish.
 */
export function extractInkMask(
  img: ImageData,
  sensitivity = 24,
  ignoreRed = true,
  borderMargin = 0.055
): { mask: Uint8Array; normalized: Uint8Array; gray: Uint8Array; inkPct: number } {
  const { width: w, height: h, data } = img;
  const n = w * h;
  const luma = new Uint8Array(n);
  const gray = new Uint8Array(n);

  for (let i = 0; i < n; i++) {
    const p = i * 4;
    const r = data[p];
    const g = data[p + 1];
    const b = data[p + 2];
    gray[i] = (r * 77 + g * 150 + b * 29) >> 8;
    if (ignoreRed) {
      const minGB = g < b ? g : b;
      const redExcess = r > minGB ? r - minGB : 0;
      const lifted = r + redExcess * 0.55;
      luma[i] = lifted > 255 ? 255 : lifted | 0;
    } else {
      luma[i] = gray[i];
    }
  }

  // Downsample 4x for fast morphological closing (reconstructs pure paper/cloth illumination)
  const sw = Math.max(24, (w >> 2));
  const sh = Math.max(24, (h >> 2));
  const small = new Uint8Array(sw * sh);
  for (let sy = 0; sy < sh; sy++) {
    const y = Math.min(h - 1, Math.floor((sy + 0.5) * (h / sh)));
    for (let sx = 0; sx < sw; sx++) {
      const x = Math.min(w - 1, Math.floor((sx + 0.5) * (w / sw)));
      small[sy * sw + sx] = luma[y * w + x];
    }
  }

  const rad = Math.max(7, Math.floor(Math.min(sw, sh) / 7));
  const dilated = morph1D(small, sw, sh, rad, true);
  const closed = morph1D(dilated, sw, sh, rad, false);

  // Normalize luma against reconstructed smooth background
  const normalized = new Uint8Array(n);
  const rawMask = new Uint8Array(n);
  const dropThresh = Math.min(65, Math.max(10, Math.round(56 - sensitivity)));
  const mx = Math.floor(w * borderMargin);
  const my = Math.floor(h * borderMargin);

  for (let y = 0; y < h; y++) {
    const syf = (y / h) * (sh - 1);
    const sy0 = syf | 0;
    const sy1 = Math.min(sh - 1, sy0 + 1);
    const fy = syf - sy0;
    const inY = y >= my && y < h - my;

    for (let x = 0; x < w; x++) {
      const sxf = (x / w) * (sw - 1);
      const sx0 = sxf | 0;
      const sx1 = Math.min(sw - 1, sx0 + 1);
      const fx = sxf - sx0;

      const bg =
        closed[sy0 * sw + sx0] * (1 - fx) * (1 - fy) +
        closed[sy0 * sw + sx1] * fx * (1 - fy) +
        closed[sy1 * sw + sx0] * (1 - fx) * fy +
        closed[sy1 * sw + sx1] * fx * fy;

      const idx = y * w + x;
      const normVal = Math.min(255, (luma[idx] / Math.max(1, bg)) * 245);
      normalized[idx] = normVal | 0;

      if (inY && x >= mx && x < w - mx && 245 - normVal > dropThresh) {
        rawMask[idx] = 255;
      }
    }
  }

  // Remove isolated tiny noise speckles (< minArea px) via fast stack flood-fill
  const minArea = Math.max(10, Math.round((w * h) / 11000));
  const visited = new Uint8Array(n);
  const mask = new Uint8Array(n);
  const stack = new Int32Array(n);
  const compPixels = new Int32Array(n);
  let fgCount = 0;

  for (let i = 0; i < n; i++) {
    if (rawMask[i] === 0 || visited[i]) continue;
    let sp = 0;
    let cp = 0;
    stack[sp++] = i;
    visited[i] = 1;

    while (sp > 0) {
      const cur = stack[--sp];
      compPixels[cp++] = cur;
      const cx = cur % w;
      const cy = (cur / w) | 0;

      if (cx > 0) {
        const nb = cur - 1;
        if (rawMask[nb] && !visited[nb]) { visited[nb] = 1; stack[sp++] = nb; }
      }
      if (cx + 1 < w) {
        const nb = cur + 1;
        if (rawMask[nb] && !visited[nb]) { visited[nb] = 1; stack[sp++] = nb; }
      }
      if (cy > 0) {
        const nb = cur - w;
        if (rawMask[nb] && !visited[nb]) { visited[nb] = 1; stack[sp++] = nb; }
      }
      if (cy + 1 < h) {
        const nb = cur + w;
        if (rawMask[nb] && !visited[nb]) { visited[nb] = 1; stack[sp++] = nb; }
      }
    }

    if (cp >= minArea) {
      fgCount += cp;
      for (let k = 0; k < cp; k++) {
        mask[compPixels[k]] = 255;
      }
    }
  }

  return {
    mask,
    normalized,
    gray,
    inkPct: (fgCount / n) * 100,
  };
}

/** Render live extracted black sumi ink on warm KanaQuest washi paper for instant visual tuning. */
export function renderLiveInkImageData(
  warpedCell: ImageData,
  sensitivity: number,
  ignoreRed: boolean
): ImageData {
  const { width: w, height: h } = warpedCell;
  const { mask, normalized } = extractInkMask(warpedCell, sensitivity, ignoreRed);
  const out = new Uint8ClampedArray(w * h * 4);

  for (let i = 0; i < w * h; i++) {
    const p = i * 4;
    if (mask[i]) {
      // Deep KanaQuest sumi/neutral ink #2d1c1e
      out[p] = 45;
      out[p + 1] = 28;
      out[p + 2] = 30;
      out[p + 3] = 255;
    } else {
      const nv = normalized[i];
      // Warm washi #fdfbf7 blended lightly with normalized cloth brightness
      out[p] = Math.round(253 * 0.82 + nv * 0.18);
      out[p + 1] = Math.round(251 * 0.82 + nv * 0.18);
      out[p + 2] = Math.round(247 * 0.82 + nv * 0.18);
      out[p + 3] = 255;
    }
  }
  return createImageData(out, w, h);
}

/** Compute Laplacian variance across interior ROI of a grayscale buffer (optical sharpness). */
export function computeLaplacianVariance(gray: Uint8Array, w: number, h: number): number {
  const x0 = Math.max(1, Math.floor(w * 0.08));
  const x1 = Math.min(w - 2, Math.floor(w * 0.92));
  const y0 = Math.max(1, Math.floor(h * 0.08));
  const y1 = Math.min(h - 2, Math.floor(h * 0.92));

  let sum = 0;
  let sumSq = 0;
  let count = 0;

  for (let y = y0; y <= y1; y++) {
    const row = y * w;
    for (let x = x0; x <= x1; x++) {
      const i = row + x;
      const lap = gray[i - 1] + gray[i + 1] + gray[i - w] + gray[i + w] - 4 * gray[i];
      sum += lap;
      sumSq += lap * lap;
      count++;
    }
  }
  if (count === 0) return 0;
  const mean = sum / count;
  return Math.max(0, sumSq / count - mean * mean);
}

/** Compute real-time focus (on full mat), lighting, active-cell ink %, and stability. */
export function computeLiveMetrics(
  fullMatImg: ImageData,
  activeCellImg: ImageData,
  prevCellGray: Uint8Array | null,
  sensitivity: number,
  ignoreRed: boolean
): { metrics: LiveCameraMetrics; nextCellGray: Uint8Array } {
  // Grayscale of full mat for truthful optical lens focus even when active cell is blank
  const fw = fullMatImg.width;
  const fh = fullMatImg.height;
  const fGray = new Uint8Array(fw * fh);
  for (let i = 0; i < fw * fh; i++) {
    const p = i * 4;
    fGray[i] = (fullMatImg.data[p] * 77 + fullMatImg.data[p + 1] * 150 + fullMatImg.data[p + 2] * 29) >> 8;
  }

  const lapVar = computeLaplacianVariance(fGray, fw, fh);
  const sharpnessScore = Math.min(
    100,
    Math.max(0, Math.round((Math.log1p(lapVar) / Math.log1p(320)) * 100))
  );
  const focusStatus: LiveCameraMetrics['focusStatus'] =
    lapVar >= 90 ? 'enfocado' : lapVar >= 32 ? 'aceptable' : 'desenfocado';

  const { gray: cellGray, inkPct } = extractInkMask(activeCellImg, sensitivity, ignoreRed);
  const n = cellGray.length;
  let brightSum = 0;
  let glareCount = 0;
  for (let i = 0; i < n; i++) {
    const v = cellGray[i];
    brightSum += v;
    if (v >= 249) glareCount++;
  }
  const brightness = brightSum / n;
  const glarePct = (glareCount / n) * 100;
  const lightStatus: LiveCameraMetrics['lightStatus'] =
    brightness < 85 ? 'oscuro' : brightness > 238 || glarePct > 25 ? 'sobreexpuesto' : 'optimo';

  let motionScore = 0;
  if (prevCellGray && prevCellGray.length === n) {
    let diffSum = 0;
    for (let i = 0; i < n; i++) {
      diffSum += Math.abs(cellGray[i] - prevCellGray[i]);
    }
    motionScore = diffSum / n;
  }

  return {
    metrics: {
      sharpnessRaw: Math.round(lapVar * 10) / 10,
      sharpnessScore,
      focusStatus,
      brightness: Math.round(brightness * 10) / 10,
      lightStatus,
      glarePct: Math.round(glarePct * 10) / 10,
      inkPct: Math.round(inkPct * 100) / 100,
      motionScore: Math.round(motionScore * 100) / 100,
      isStable: motionScore < 4.5,
    },
    nextCellGray: cellGray,
  };
}

/** Detect bright sheet / mat corners automatically using Otsu on the Red channel + extremal corners. */
export function detectPaperQuadBrowser(img: ImageData): {
  found: boolean;
  corners: CornerPoint[];
  message: string;
} {
  const { width: w, height: h, data } = img;
  const step = Math.max(1, Math.floor(Math.max(w, h) / 240));
  const sw = Math.floor(w / step);
  const sh = Math.floor(h / step);
  const red = new Uint8Array(sw * sh);
  const hist = new Uint32Array(256);

  for (let sy = 0; sy < sh; sy++) {
    for (let sx = 0; sx < sw; sx++) {
      const p = (sy * step * w + sx * step) * 4;
      const r = data[p];
      red[sy * sw + sx] = r;
      hist[r]++;
    }
  }

  // Otsu threshold
  const total = sw * sh;
  let sumAll = 0;
  for (let t = 0; t < 256; t++) sumAll += t * hist[t];
  let sumB = 0;
  let wB = 0;
  let maxVar = -1;
  let thresh = 140;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sumAll - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > maxVar) {
      maxVar = between;
      thresh = t;
    }
  }

  // Find largest bright connected component
  const visited = new Uint8Array(total);
  const stack = new Int32Array(total);
  let bestPixels: number[] = [];

  for (let i = 0; i < total; i++) {
    if (red[i] <= thresh || visited[i]) continue;
    let sp = 0;
    const comp: number[] = [];
    stack[sp++] = i;
    visited[i] = 1;

    while (sp > 0) {
      const cur = stack[--sp];
      comp.push(cur);
      const cx = cur % sw;
      const cy = (cur / sw) | 0;
      if (cx > 0 && red[cur - 1] > thresh && !visited[cur - 1]) { visited[cur - 1] = 1; stack[sp++] = cur - 1; }
      if (cx + 1 < sw && red[cur + 1] > thresh && !visited[cur + 1]) { visited[cur + 1] = 1; stack[sp++] = cur + 1; }
      if (cy > 0 && red[cur - sw] > thresh && !visited[cur - sw]) { visited[cur - sw] = 1; stack[sp++] = cur - sw; }
      if (cy + 1 < sh && red[cur + sw] > thresh && !visited[cur + sw]) { visited[cur + sw] = 1; stack[sp++] = cur + sw; }
    }
    if (comp.length > bestPixels.length) bestPixels = comp;
  }

  const ratio = bestPixels.length / total;
  if (ratio < 0.08 || ratio > 0.94) {
    return {
      found: false,
      corners: DEFAULT_CORNERS,
      message: 'No se distinguió un borde claro; arrastra las 4 esquinas sobre tu tapete o cuadro.',
    };
  }

  let tl: CornerPoint = [1, 1];
  let tr: CornerPoint = [0, 1];
  let br: CornerPoint = [0, 0];
  let bl: CornerPoint = [1, 0];
  let minSum = Infinity, maxSum = -Infinity, minDiff = Infinity, maxDiff = -Infinity;

  for (const idx of bestPixels) {
    const nx = (idx % sw) / (sw - 1);
    const ny = ((idx / sw) | 0) / (sh - 1);
    const s = nx + ny;
    const d = ny - nx;
    if (s < minSum) { minSum = s; tl = [nx, ny]; }
    if (s > maxSum) { maxSum = s; br = [nx, ny]; }
    if (d < minDiff) { minDiff = d; tr = [nx, ny]; }
    if (d > maxDiff) { maxDiff = d; bl = [nx, ny]; }
  }

  const clampPt = ([x, y]: CornerPoint): CornerPoint => [
    Math.round(Math.min(0.98, Math.max(0.02, x)) * 10000) / 10000,
    Math.round(Math.min(0.98, Math.max(0.02, y)) * 10000) / 10000,
  ];

  return {
    found: true,
    corners: [clampPt(tl), clampPt(tr), clampPt(br), clampPt(bl)],
    message: 'Tapete detectado. Ajusta las esquinas si quieres encuadrar solo la zona de cuadros.',
  };
}

/** Scan all cells in the mat grid and return the cell with the highest ink percentage. */
export function findBestInkCell(
  orientedImg: ImageData,
  corners: CornerPoint[],
  gridCols: number,
  gridRows: number,
  sensitivity: number,
  ignoreRed: boolean
): { found: boolean; bestCell: [number, number]; bestInkPct: number } {
  const cols = Math.max(1, gridCols);
  const rows = Math.max(1, gridRows);
  let bestCell: [number, number] = [0, 0];
  let bestPct = -1;

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const cellImg = warpCellImageData(orientedImg, corners, cols, rows, c, r, 160);
      const { inkPct } = extractInkMask(cellImg, sensitivity, ignoreRed);
      if (inkPct > bestPct) {
        bestPct = inkPct;
        bestCell = [c, r];
      }
    }
  }

  return {
    found: bestPct >= 0.35,
    bestCell,
    bestInkPct: Math.round(Math.max(0, bestPct) * 100) / 100,
  };
}

/**
 * Exact O(N) 1D squared Euclidean distance transform (Felzenszwalb & Huttenlocher, 2012).
 */
function dt1d(f: Float32Array, n: number, out: Float32Array, v: Int32Array, z: Float32Array): void {
  let k = 0;
  v[0] = 0;
  z[0] = -Infinity;
  z[1] = Infinity;

  for (let q = 1; q < n; q++) {
    let s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    while (s <= z[k]) {
      k--;
      s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    }
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = Infinity;
  }

  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    const d = q - v[k];
    out[q] = d * d + f[v[k]];
  }
}

/** Exact linear-time 2D Euclidean Distance Transform to nearest foreground pixel (mask > 0). */
export function euclideanDistanceToForeground(mask: Uint8Array, w: number, h: number): Float32Array {
  const INF = 1e12;
  const maxDim = Math.max(w, h);
  const f = new Float32Array(maxDim);
  const d = new Float32Array(maxDim);
  const v = new Int32Array(maxDim);
  const z = new Float32Array(maxDim + 1);
  const grid = new Float32Array(w * h);

  // Transform along columns
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      f[y] = mask[y * w + x] > 0 ? 0 : INF;
    }
    dt1d(f, h, d, v, z);
    for (let y = 0; y < h; y++) {
      grid[y * w + x] = d[y];
    }
  }

  // Transform along rows
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      f[x] = grid[row + x];
    }
    dt1d(f, w, d, v, z);
    for (let x = 0; x < w; x++) {
      grid[row + x] = Math.sqrt(d[x]);
    }
  }

  return grid;
}

function bboxOfMask(mask: Uint8Array, w: number, h: number): [number, number, number, number] | null {
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (mask[row + x] > 0) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  return x1 >= 0 ? [x0, y0, x1, y1] : null;
}

function softAlignMask(
  userMask: Uint8Array,
  refMask: Uint8Array,
  size: number
): { aligned: Uint8Array; balanceScore: number } {
  const ub = bboxOfMask(userMask, size, size);
  const rb = bboxOfMask(refMask, size, size);
  if (!ub || !rb) return { aligned: userMask, balanceScore: 0 };

  const [ux0, uy0, ux1, uy1] = ub;
  const [rx0, ry0, rx1, ry1] = rb;
  const uw = Math.max(1, ux1 - ux0 + 1);
  const uh = Math.max(1, uy1 - uy0 + 1);
  const rw = Math.max(1, rx1 - rx0 + 1);
  const rh = Math.max(1, ry1 - ry0 + 1);

  const ucx = (ux0 + ux1) * 0.5;
  const ucy = (uy0 + uy1) * 0.5;
  const rcx = (rx0 + rx1) * 0.5;
  const rcy = (ry0 + ry1) * 0.5;

  const centerErr = Math.hypot(ucx - rcx, ucy - rcy) / size;
  const scaleRatio = Math.sqrt((uw * uh) / (rw * rh));
  const sizeErr = Math.abs(Math.log(Math.max(0.2, Math.min(5, scaleRatio))));
  const aspectErr = Math.abs(Math.log(Math.max(0.25, Math.min(4, (uw / uh) / Math.max(0.1, rw / rh)))));
  const balanceScore = Math.min(
    100,
    Math.max(0, 100 * Math.exp(-(centerErr * 2.2 + sizeErr * 0.85 + aspectErr * 0.9)))
  );

  const rawScale = Math.max(rw, rh) / Math.max(uw, uh);
  const scale = Math.min(1.62, Math.max(0.62, rawScale));
  const tx = rcx - ucx * scale;
  const ty = rcy - ucy * scale;

  const aligned = new Uint8Array(size * size);
  for (let dy = 0; dy < size; dy++) {
    const sy = Math.round((dy - ty) / scale);
    if (sy < 0 || sy >= size) continue;
    for (let dx = 0; dx < size; dx++) {
      const sx = Math.round((dx - tx) / scale);
      if (sx >= 0 && sx < size && userMask[sy * size + sx] > 0) {
        aligned[dy * size + dx] = 255;
      }
    }
  }

  return { aligned, balanceScore };
}

/** Rasterize exact KanjiVG (normal) or AnimCJK (shodo) reference glyph onto a binary mask. */
export async function rasterizeKanaReferenceMask(
  kana: KanaStrokeItem,
  mode: WritingMode,
  size = 512
): Promise<Uint8Array> {
  const svgMarkup =
    mode === 'shodo'
      ? `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 1024 1024">${kana.shodo
          .flatMap((s) => s.segments.map((seg) => `<path d="${seg.outline}" fill="#000000"/>`))
          .join('')}</svg>`
      : `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 109 109">${kana.normal
          .map(
            (s) =>
              `<path d="${s.d}" fill="none" stroke="#000000" stroke-width="5.6" stroke-linecap="round" stroke-linejoin="round"/>`
          )
          .join('')}</svg>`;

  const blob = new Blob([svgMarkup], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('No se pudo rasterizar la referencia SVG.'));
      el.src = url;
    });
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D no disponible.');
    ctx.clearRect(0, 0, size, size);
    ctx.drawImage(img, 0, 0, size, size);
    const rgba = ctx.getImageData(0, 0, size, size).data;
    const mask = new Uint8Array(size * size);
    for (let i = 0; i < size * size; i++) {
      if (rgba[i * 4 + 3] > 35) mask[i] = 255;
    }
    return mask;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function imageDataToDataUrl(img: ImageData): string {
  if (typeof document === 'undefined') return '';
  const canvas = document.createElement('canvas');
  canvas.width = img.width;
  canvas.height = img.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';
  ctx.putImageData(img, 0, 0);
  return canvas.toDataURL('image/png');
}

/**
 * Full client-side handwriting comparison returning KanaQuest-styled visual diff overlay
 * (emerald = hit, wine = missing model stroke, ochre = stray stroke) + scores.
 */
export function compareHandwritingMasks(
  warpedCell: ImageData,
  refMask: Uint8Array,
  sensitivity = 24,
  ignoreRed = true,
  tolerancePx = 20
): CompareHandwritingResult {
  const size = warpedCell.width;
  const n = size * size;
  const { mask: userMask, inkPct } = extractInkMask(warpedCell, sensitivity, ignoreRed);

  // Build clean ink preview on warm washi #fdfbf7
  const inkBuf = new Uint8ClampedArray(n * 4);
  for (let i = 0; i < n; i++) {
    const p = i * 4;
    if (userMask[i]) {
      inkBuf[p] = 45;
      inkBuf[p + 1] = 28;
      inkBuf[p + 2] = 30;
    } else {
      inkBuf[p] = 253;
      inkBuf[p + 1] = 251;
      inkBuf[p + 2] = 247;
    }
    inkBuf[p + 3] = 255;
  }
  const inkPreviewUrl = imageDataToDataUrl(createImageData(inkBuf, size, size));

  if (inkPct < 0.22) {
    return {
      hasInk: false,
      score: 0,
      precision: 0,
      coverage: 0,
      balance: 0,
      inkPct: Math.round(inkPct * 100) / 100,
      feedback: 'No se detectaron trazos en este cuadro. Escribe en el cuadro activo o sube Sensibilidad.',
      overlayDataUrl: inkPreviewUrl,
      inkPreviewDataUrl: inkPreviewUrl,
    };
  }

  const { aligned, balanceScore } = softAlignMask(userMask, refMask, size);
  const distToRef = euclideanDistanceToForeground(refMask, size, size);
  const distToUser = euclideanDistanceToForeground(aligned, size, size);

  let userSum = 0, userCount = 0;
  let refSum = 0, refCount = 0;
  const denom = tolerancePx * 1.15;

  for (let i = 0; i < n; i++) {
    if (aligned[i]) {
      const excess = Math.max(0, distToRef[i] - tolerancePx);
      userSum += Math.exp(-((excess / denom) ** 2));
      userCount++;
    }
    if (refMask[i]) {
      const excess = Math.max(0, distToUser[i] - tolerancePx);
      refSum += Math.exp(-((excess / denom) ** 2));
      refCount++;
    }
  }

  const precision = userCount > 0 ? (userSum / userCount) * 100 : 0;
  const coverage = refCount > 0 ? (refSum / refCount) * 100 : 0;
  const score = Math.round(
    Math.min(100, Math.max(0, 0.43 * precision + 0.43 * coverage + 0.14 * balanceScore))
  );

  let feedback = 'Buen avance; compara tu trazo frente al modelo en vino.';
  if (score >= 85) {
    feedback = 'Excelente trazo y proporción; muy fiel al modelo.';
  } else if (coverage < 62 && precision >= 72) {
    feedback = 'Buen trazo donde dibujaste, falta completar las zonas en vino.';
  } else if (precision < 62 && coverage >= 70) {
    feedback = 'Carácter completo; revisa la dirección de los trazos en ocre.';
  } else if (balanceScore < 58) {
    feedback = 'Forma reconocible; intenta centrar mejor el carácter en el cuadro.';
  }

  // Visual diff overlay using KanaQuest semantic palette on warm washi (#fdfbf7)
  const ovBuf = new Uint8ClampedArray(n * 4);
  const mid = size >> 1;
  for (let y = 0; y < size; y++) {
    const row = y * size;
    for (let x = 0; x < size; x++) {
      const i = row + x;
      const p = i * 4;
      let r = 253, g = 251, b = 247; // warm washi

      if (x === mid || y === mid) {
        r = 234; g = 222; b = 214; // #eaded6 crosshair
      }

      if (refMask[i]) {
        if (distToUser[i] > tolerancePx * 0.95) {
          // Missed reference stroke -> KanaQuest Wine #6b2832 (slightly brightened for clarity)
          r = 158; g = 52; b = 68;
        } else {
          // Soft emerald backing
          r = 204; g = 231; b = 214;
        }
      }

      if (aligned[i]) {
        if (distToRef[i] <= tolerancePx) {
          // Accurate ink -> KanaQuest Emerald #15803d
          r = 21; g = 128; b = 61;
        } else {
          // Stray ink -> KanaQuest Ochre #c98a2c
          r = 201; g = 138; b = 44;
        }
      }

      ovBuf[p] = r;
      ovBuf[p + 1] = g;
      ovBuf[p + 2] = b;
      ovBuf[p + 3] = 255;
    }
  }

  return {
    hasInk: true,
    score,
    precision: Math.round(precision),
    coverage: Math.round(coverage),
    balance: Math.round(balanceScore),
    inkPct: Math.round(inkPct * 100) / 100,
    feedback,
    overlayDataUrl: imageDataToDataUrl(createImageData(ovBuf, size, size)),
    inkPreviewDataUrl: inkPreviewUrl,
  };
}
