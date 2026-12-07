import { describe, expect, it } from 'vitest';
import {
  compareHandwritingMasks,
  computeLaplacianVariance,
  euclideanDistanceToForeground,
  extractInkMask,
  orderQuadPoints,
  projectMatGridCells,
  type CornerPoint,
} from './cameraVision';

function makeImageData(w: number, h: number, fill: [number, number, number]): ImageData {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = fill[0];
    data[i * 4 + 1] = fill[1];
    data[i * 4 + 2] = fill[2];
    data[i * 4 + 3] = 255;
  }
  return { width: w, height: h, data, colorSpace: 'srgb' } as ImageData;
}

describe('cameraVision browser CV engine', () => {
  it('orders quad points consistently as TL, TR, BR, BL', () => {
    const shuffled: CornerPoint[] = [
      [0.8, 0.85],
      [0.15, 0.2],
      [0.18, 0.82],
      [0.82, 0.18],
    ];
    const ordered = orderQuadPoints(shuffled);
    expect(ordered[0]).toEqual([0.15, 0.2]);
    expect(ordered[1]).toEqual([0.82, 0.18]);
    expect(ordered[2]).toEqual([0.8, 0.85]);
    expect(ordered[3]).toEqual([0.18, 0.82]);
  });

  it('projects 6x3 mat grid into 18 ordered perspective cells', () => {
    const corners: CornerPoint[] = [
      [0.1, 0.1],
      [0.9, 0.1],
      [0.9, 0.9],
      [0.1, 0.9],
    ];
    const cells = projectMatGridCells(corners, 6, 3);
    expect(cells).toHaveLength(18);
    expect(cells[0].col).toBe(0);
    expect(cells[0].row).toBe(0);
    expect(cells[17].col).toBe(5);
    expect(cells[17].row).toBe(2);
  });

  it('suppresses red grid lines while preserving dark brush ink when ignoreRed is true', () => {
    const size = 128;
    const img = makeImageData(size, size, [235, 232, 228]);

    // Draw bright red printed grid cross (R high, G/B low)
    for (let x = 10; x < size - 10; x++) {
      const p = (64 * size + x) * 4;
      img.data[p] = 215;
      img.data[p + 1] = 95;
      img.data[p + 2] = 95;
    }

    // Draw dark neutral sumi stroke square (20x20)
    for (let y = 26; y < 46; y++) {
      for (let x = 26; x < 46; x++) {
        const p = (y * size + x) * 4;
        img.data[p] = 35;
        img.data[p + 1] = 34;
        img.data[p + 2] = 33;
      }
    }

    const withRedFilter = extractInkMask(img, 24, true);
    const withoutRedFilter = extractInkMask(img, 24, false);

    // Dark stroke pixel stays detected in both, red grid line vanishes when ignoreRed=true
    expect(withRedFilter.mask[36 * size + 36]).toBe(255);
    expect(withRedFilter.mask[64 * size + 90]).toBe(0);
    expect(withoutRedFilter.mask[64 * size + 90]).toBe(255);
  });

  it('computes exact Euclidean distance transform and high comparison score for matching ink', () => {
    const size = 128;
    const refMask = new Uint8Array(size * size);
    const img = makeImageData(size, size, [238, 235, 230]);

    for (let y = 30; y < 98; y++) {
      for (let x = 58; x < 70; x++) {
        refMask[y * size + x] = 255;
        const p = (y * size + x) * 4;
        img.data[p] = 32;
        img.data[p + 1] = 30;
        img.data[p + 2] = 30;
      }
    }

    const dt = euclideanDistanceToForeground(refMask, size, size);
    expect(dt[50 * size + 64]).toBe(0);
    expect(Math.round(dt[50 * size + 79])).toBe(10);

    const res = compareHandwritingMasks(img, refMask, 24, true, 12);
    expect(res.hasInk).toBe(true);
    expect(res.score).toBeGreaterThanOrEqual(92);
  });

  it('distinguishes sharp edges from flat blurry images via Laplacian variance', () => {
    const size = 64;
    const flat = new Uint8Array(size * size).fill(180);
    const sharp = new Uint8Array(size * size).fill(220);
    for (let y = 16; y < 48; y++) {
      for (let x = 28; x < 36; x++) {
        sharp[y * size + x] = 20;
      }
    }
    expect(computeLaplacianVariance(sharp, size, size)).toBeGreaterThan(
      computeLaplacianVariance(flat, size, size) + 200
    );
  });
});
