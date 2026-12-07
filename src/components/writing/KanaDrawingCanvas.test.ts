import { describe, expect, it } from 'vitest';
import { computeBrushPoint } from './KanaDrawingCanvas';

describe('KanaDrawingCanvas brush dynamics', () => {
  it('scales shodo stroke thickness with stylus pen pressure (including 0.5 mid-pressure)', () => {
    const light = computeBrushPoint(0.5, 0.5, 0.5, 'pen', 0.15, 'shodo', false);
    const medium = computeBrushPoint(0.5, 0.5, 0.5, 'pen', 0.5, 'shodo', false);
    const heavy = computeBrushPoint(0.5, 0.5, 0.5, 'pen', 0.95, 'shodo', false);

    expect(medium.r).toBeGreaterThan(light.r);
    expect(heavy.r).toBeGreaterThan(medium.r);
  });

  it('scales shodo stroke thickness by pointer velocity for mouse and touch input', () => {
    const slowTouch = computeBrushPoint(0.5, 0.5, 0.15, 'touch', 0.5, 'shodo', false);
    const fastTouch = computeBrushPoint(0.5, 0.5, 1.9, 'touch', 0.5, 'shodo', false);
    const slowMouse = computeBrushPoint(0.5, 0.5, 0.2, 'mouse', 0.5, 'shodo', false);
    const fastMouse = computeBrushPoint(0.5, 0.5, 1.8, 'mouse', 0.5, 'shodo', false);

    expect(slowTouch.r).toBeGreaterThan(fastTouch.r);
    expect(slowMouse.r).toBeGreaterThan(fastMouse.r);
  });

  it('keeps normal kohitsu strokes consistent for mouse/touch and gently responsive to stylus pressure', () => {
    const mousePt = computeBrushPoint(0.4, 0.4, 0.6, 'mouse', 0.5, 'normal', false);
    const penLight = computeBrushPoint(0.4, 0.4, 0.6, 'pen', 0.15, 'normal', false);
    const penHeavy = computeBrushPoint(0.4, 0.4, 0.6, 'pen', 0.95, 'normal', false);

    expect(mousePt.r).toBeGreaterThan(0.012);
    expect(mousePt.r).toBeLessThan(0.02);
    expect(penHeavy.r).toBeGreaterThan(penLight.r);
  });
});
