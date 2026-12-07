import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import Icon from '../ui/Icon';
import { KanaDrawingCanvas, type KanaDrawingCanvasHandle } from './KanaDrawingCanvas';
import { KanaStrokeGuideSvg } from './KanaStrokeGuideSvg';
import { KanaSyllabaryDeck } from './KanaSyllabaryDeck';
import {
  ENDING_INFO,
  getFilteredKana,
  KANA_STROKE_BY_CHAR,
  type GroupFilter,
  type KanaStrokeItem,
  type ScriptType,
  type StrokeEnding,
  type WritingMode,
} from '../../data/kanaStrokesData';
import { useCameraStream } from '../../hooks/useCameraStream';
import {
  applySharpenInPlace,
  compareHandwritingMasks,
  computeLaplacianVariance,
  computeLiveMetrics,
  DEFAULT_CORNERS,
  detectPaperQuadBrowser,
  drawOrientedVideoFrame,
  findBestInkCell,
  projectMatGridCells,
  rasterizeKanaReferenceMask,
  renderLiveInkImageData,
  warpCellImageData,
  type CompareHandwritingResult,
  type CornerPoint,
  type LiveCameraMetrics,
} from '../../utils/cameraVision';

type InputSource = 'canvas' | 'camera';
type ViewKind = 'desk' | 'paper' | 'ink';
type GuideVisibility = 'full' | 'first' | 'hidden';

interface SavedCameraConfig {
  rotation: number;
  fineAngle: number;
  flipH: boolean;
  flipV: boolean;
  autofocus: boolean;
  focus: number;
  sharpen: number;
  contrast: number;
  autoExposure: boolean;
  exposureTime: number;
  inkSensitivity: number;
  ignoreRed: boolean;
  gridCols: number;
  gridRows: number;
  activeCell: [number, number];
  corners: CornerPoint[];
}

const STORAGE_INPUT_KEY = 'kanaquest-writing-input-v1';
const STORAGE_CONFIG_KEY = 'kanaquest-camera-writing-config-v1';
const STORAGE_PRACTICED_KEY = 'kanaquest-camera-writing-practiced-v1';
const SESSION_BETA_TOAST_KEY = 'kanaquest-writing-beta-toast-v1';
const MOBILE_SCAN_CORNERS: CornerPoint[] = [
  [0.14, 0.14],
  [0.86, 0.14],
  [0.86, 0.86],
  [0.14, 0.86],
];

const DEFAULT_CONFIG: SavedCameraConfig = {
  rotation: 180,
  fineAngle: 0,
  flipH: false,
  flipV: false,
  autofocus: false,
  focus: 5,
  sharpen: 20,
  contrast: 1.08,
  autoExposure: true,
  exposureTime: 300,
  inkSensitivity: 24,
  ignoreRed: true,
  gridCols: 6,
  gridRows: 3,
  activeCell: [0, 0],
  corners: DEFAULT_CORNERS,
};

function loadInputSource(): InputSource {
  try {
    const saved = localStorage.getItem(STORAGE_INPUT_KEY);
    return saved === 'camera' ? 'camera' : 'canvas';
  } catch {
    return 'canvas';
  }
}

function loadConfig(): SavedCameraConfig {
  try {
    const raw = localStorage.getItem(STORAGE_CONFIG_KEY);
    if (!raw) return DEFAULT_CONFIG;
    const parsed = JSON.parse(raw) as Partial<SavedCameraConfig>;
    return {
      ...DEFAULT_CONFIG,
      ...parsed,
      activeCell:
        Array.isArray(parsed.activeCell) && parsed.activeCell.length === 2
          ? [Number(parsed.activeCell[0]) || 0, Number(parsed.activeCell[1]) || 0]
          : DEFAULT_CONFIG.activeCell,
      corners:
        Array.isArray(parsed.corners) && parsed.corners.length === 4
          ? parsed.corners
          : DEFAULT_CORNERS,
    };
  } catch {
    return DEFAULT_CONFIG;
  }
}

function loadPracticed(): Set<string> {
  try {
    const raw = localStorage.getItem(STORAGE_PRACTICED_KEY);
    return raw ? new Set(JSON.parse(raw) as string[]) : new Set();
  } catch {
    return new Set();
  }
}

function speakKana(char: string) {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
  try {
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(char);
    utter.lang = 'ja-JP';
    utter.rate = 0.85;
    window.speechSynthesis.speak(utter);
  } catch {
    // Silent fallback when browser speech engine is unavailable
  }
}

export function CameraWritingStudio() {
  const navigate = useNavigate();
  const [inputSource, setInputSource] = useState<InputSource>(loadInputSource);
  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.matchMedia('(max-width: 1023px)').matches : false
  );
  const [showBetaToast, setShowBetaToast] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    try {
      return sessionStorage.getItem(SESSION_BETA_TOAST_KEY) !== '1';
    } catch {
      return true;
    }
  });

  const {
    videoRef,
    isSupported,
    active: camActive,
    devices,
    selectedDeviceId,
    setSelectedDeviceId,
    capabilities,
    error: camError,
    setError: setCamError,
    startCamera,
    stopCamera,
    applyHardwareControls,
    runFocusSweep,
  } = useCameraStream();

  // Syllabary & stroke state
  const [script, setScript] = useState<ScriptType>('hiragana');
  const [group, setGroup] = useState<GroupFilter>('seion');
  const [rowFilter, setRowFilter] = useState<string>('all');
  const [mode, setMode] = useState<WritingMode>('shodo');
  const [activeChar, setActiveChar] = useState<string>('あ');
  const [practicedChars, setPracticedChars] = useState<Set<string>>(loadPracticed);
  const [challenge, setChallenge] = useState<{ revealed: boolean; hintStrokes: number } | null>(null);
  const [focusedStroke, setFocusedStroke] = useState<number | null>(null);
  const [focusedEnding, setFocusedEnding] = useState<StrokeEnding | null>(null);
  const [showEndings, setShowEndings] = useState<boolean>(true);
  const [guideMode, setGuideMode] = useState<GuideVisibility>('full');
  const [showGhostOnPaper, setShowGhostOnPaper] = useState<boolean>(true);
  const [animNonce, setAnimNonce] = useState<number>(0);
  const [drawnStrokes, setDrawnStrokes] = useState<number>(0);
  const [mobileShowDeck, setMobileShowDeck] = useState<boolean>(false);

  // Camera calibration & view state
  const [config, setConfig] = useState<SavedCameraConfig>(loadConfig);
  const [view, setView] = useState<ViewKind>('desk');
  const [rightPanel, setRightPanel] = useState<'calibrate' | 'deck' | 'result'>(() =>
    loadInputSource() === 'camera' ? 'calibrate' : 'deck'
  );
  const [metrics, setMetrics] = useState<LiveCameraMetrics | null>(null);
  const [compareResult, setCompareResult] = useState<CompareHandwritingResult | null>(null);
  const [resultTab, setResultTab] = useState<'overlay' | 'ink'>('overlay');
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [draggingCorner, setDraggingCorner] = useState<number | null>(null);

  const drawingCanvasRef = useRef<KanaDrawingCanvasHandle | null>(null);
  const displayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const orientedCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const frameBoxRef = useRef<HTMLDivElement | null>(null);
  const prevCellGrayRef = useRef<Uint8Array | null>(null);
  const configRef = useRef<SavedCameraConfig>(config);
  const viewRef = useRef<ViewKind>(view);
  const isMobileRef = useRef<boolean>(isMobileViewport);
  const stableInkTicksRef = useRef<number>(0);
  const hwDebounceRef = useRef<number | null>(null);

  configRef.current = config;
  viewRef.current = view;
  isMobileRef.current = isMobileViewport;

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_INPUT_KEY, inputSource);
    } catch {
      // Ignore storage quota issues
    }
  }, [inputSource]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_CONFIG_KEY, JSON.stringify(config));
    } catch {
      // Ignore storage quota issues
    }
  }, [config]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia('(max-width: 1023px)');
    const onChange = (e: MediaQueryListEvent) => setIsMobileViewport(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    if (!showBetaToast) return;
    try {
      sessionStorage.setItem(SESSION_BETA_TOAST_KEY, '1');
    } catch {
      // Ignore storage errors
    }
    const timer = window.setTimeout(() => setShowBetaToast(false), 7500);
    return () => window.clearTimeout(timer);
  }, [showBetaToast]);

  useEffect(() => {
    return () => {
      if (hwDebounceRef.current !== null) window.clearTimeout(hwDebounceRef.current);
    };
  }, []);

  const activePool = useMemo(
    () => getFilteredKana(script, group, rowFilter),
    [script, group, rowFilter]
  );

  const activeKana: KanaStrokeItem =
    KANA_STROKE_BY_CHAR[activeChar] ?? activePool[0] ?? KANA_STROKE_BY_CHAR['あ'];

  const isKatakana = script === 'katakana';
  const hasGrid = config.gridCols > 1 || config.gridRows > 1;
  const totalStrokes = activeKana.shodo.length;
  const isChallengeUnrevealed = challenge !== null && !challenge.revealed;
  const isChallengeRevealed = challenge !== null && challenge.revealed;
  const isFocusMode = challenge !== null;

  // Guide stroke count logic shared across Lienzo and Cámara
  let visibleGuideCount = totalStrokes;
  let partialFirstStroke = false;
  if (challenge !== null) {
    if (challenge.revealed) {
      visibleGuideCount = totalStrokes;
      partialFirstStroke = false;
    } else {
      visibleGuideCount = Math.min(challenge.hintStrokes, totalStrokes);
      partialFirstStroke = totalStrokes === 1 && challenge.hintStrokes === 1;
    }
  } else if (inputSource === 'canvas') {
    if (guideMode === 'hidden') {
      visibleGuideCount = 0;
    } else if (guideMode === 'first') {
      visibleGuideCount = 1;
      partialFirstStroke = totalStrokes === 1;
    } else {
      visibleGuideCount = totalStrokes;
    }
  } else {
    visibleGuideCount = showGhostOnPaper ? totalStrokes : 0;
  }

  const clearDrawingCanvas = useCallback(() => {
    drawingCanvasRef.current?.clear();
    setDrawnStrokes(0);
  }, []);

  const markPracticed = useCallback((char: string) => {
    setPracticedChars((prev) => {
      if (prev.has(char)) return prev;
      const next = new Set(prev);
      next.add(char);
      try {
        localStorage.setItem(STORAGE_PRACTICED_KEY, JSON.stringify([...next]));
      } catch {
        // Ignore storage quota errors
      }
      return next;
    });
  }, []);

  const handleInputSourceChange = (next: InputSource) => {
    if (next === inputSource) return;
    if (next === 'canvas') {
      stopCamera();
      setMetrics(null);
      setRightPanel('deck');
    } else {
      clearDrawingCanvas();
      setRightPanel('calibrate');
    }
    setCompareResult(null);
    setStatusNote(null);
    setCamError(null);
    setMobileShowDeck(false);
    setInputSource(next);
  };

  const updateConfig = useCallback(
    (patch: Partial<SavedCameraConfig>, hwDebounced = false) => {
      setConfig((prev) => {
        const next = { ...prev, ...patch };
        if (patch.gridCols !== undefined || patch.gridRows !== undefined) {
          const cols = Math.max(1, next.gridCols);
          const rows = Math.max(1, next.gridRows);
          next.activeCell = [
            Math.min(cols - 1, Math.max(0, next.activeCell[0])),
            Math.min(rows - 1, Math.max(0, next.activeCell[1])),
          ];
        }
        return next;
      });

      const hasHw =
        patch.autofocus !== undefined ||
        patch.focus !== undefined ||
        patch.autoExposure !== undefined ||
        patch.exposureTime !== undefined;
      if (!camActive || !hasHw) return;

      const sendHw = () => {
        const latest = { ...configRef.current, ...patch };
        void applyHardwareControls({
          autofocus: latest.autofocus,
          focus: latest.focus,
          autoExposure: latest.autoExposure,
          exposureTime: latest.exposureTime,
        });
      };

      if (!hwDebounced) {
        sendHw();
      } else {
        if (hwDebounceRef.current !== null) window.clearTimeout(hwDebounceRef.current);
        hwDebounceRef.current = window.setTimeout(() => {
          hwDebounceRef.current = null;
          sendHw();
        }, 70);
      }
    },
    [applyHardwareControls, camActive]
  );

  const captureOrientedImageData = useCallback((applyEnhance = true): ImageData | null => {
    const video = videoRef.current;
    if (!video || video.readyState < 2 || !video.videoWidth) return null;
    if (!orientedCanvasRef.current) {
      orientedCanvasRef.current = document.createElement('canvas');
    }
    const cfg = configRef.current;
    const mobile = isMobileRef.current;
    const dims = drawOrientedVideoFrame(
      video,
      orientedCanvasRef.current,
      mobile
        ? {
            rotation: 0,
            fineAngle: 0,
            flipH: false,
            flipV: false,
            sharpen: 15,
            contrast: 1.08,
          }
        : {
            rotation: cfg.rotation,
            fineAngle: cfg.fineAngle,
            flipH: cfg.flipH,
            flipV: cfg.flipV,
            sharpen: cfg.sharpen,
            contrast: cfg.contrast,
          },
      applyEnhance
    );
    if (!dims) return null;
    const ctx = orientedCanvasRef.current.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    return ctx.getImageData(0, 0, dims.width, dims.height);
  }, [videoRef]);

  // Real-time client-side camera render & telemetry loop
  useEffect(() => {
    if (inputSource !== 'camera' || !camActive) {
      prevCellGrayRef.current = null;
      stableInkTicksRef.current = 0;
      return;
    }

    let rafId = 0;
    let lastRender = 0;
    let lastMetric = 0;

    const tick = (now: number) => {
      rafId = window.requestAnimationFrame(tick);
      if (now - lastRender < 45) return;
      lastRender = now;

      const video = videoRef.current;
      const outCanvas = displayCanvasRef.current;
      if (!video || !outCanvas || video.readyState < 2 || !video.videoWidth) return;

      if (!orientedCanvasRef.current) {
        orientedCanvasRef.current = document.createElement('canvas');
      }
      const cfg = configRef.current;
      const mobile = isMobileRef.current;
      const curView: ViewKind = mobile ? 'paper' : viewRef.current;

      const dims = drawOrientedVideoFrame(
        video,
        orientedCanvasRef.current,
        mobile
          ? {
              rotation: 0,
              fineAngle: 0,
              flipH: false,
              flipV: false,
              sharpen: 15,
              contrast: 1.08,
            }
          : {
              rotation: cfg.rotation,
              fineAngle: cfg.fineAngle,
              flipH: cfg.flipH,
              flipV: cfg.flipV,
              sharpen: cfg.sharpen,
              contrast: cfg.contrast,
            },
        true
      );
      if (!dims) return;

      const outCtx = outCanvas.getContext('2d');
      const orientCtx = orientedCanvasRef.current.getContext('2d', { willReadFrequently: true });
      if (!outCtx || !orientCtx) return;

      const activeCorners = mobile ? MOBILE_SCAN_CORNERS : cfg.corners;
      const cols = mobile ? 1 : cfg.gridCols;
      const rows = mobile ? 1 : cfg.gridRows;
      const cellCol = mobile ? 0 : cfg.activeCell[0];
      const cellRow = mobile ? 0 : cfg.activeCell[1];

      if (curView === 'desk') {
        if (outCanvas.width !== dims.width || outCanvas.height !== dims.height) {
          outCanvas.width = dims.width;
          outCanvas.height = dims.height;
        }
        outCtx.drawImage(orientedCanvasRef.current, 0, 0);
      } else {
        const previewSize = 320;
        if (outCanvas.width !== previewSize || outCanvas.height !== previewSize) {
          outCanvas.width = previewSize;
          outCanvas.height = previewSize;
        }
        const srcData = orientCtx.getImageData(0, 0, dims.width, dims.height);
        const warped = warpCellImageData(
          srcData,
          activeCorners,
          cols,
          rows,
          cellCol,
          cellRow,
          previewSize
        );
        if (!mobile && cfg.sharpen > 0) applySharpenInPlace(warped, cfg.sharpen);
        const finalImg =
          curView === 'ink'
            ? renderLiveInkImageData(warped, cfg.inkSensitivity, cfg.ignoreRed)
            : warped;
        outCtx.putImageData(finalImg, 0, 0);
      }

      if (now - lastMetric >= 450) {
        lastMetric = now;
        const rawSrc = captureOrientedImageData(false);
        const enhSrc =
          curView === 'desk' ? orientCtx.getImageData(0, 0, dims.width, dims.height) : rawSrc;
        if (rawSrc && enhSrc) {
          const fullMat = warpCellImageData(rawSrc, activeCorners, 1, 1, 0, 0, 240);
          const cellEnh = warpCellImageData(
            enhSrc,
            activeCorners,
            cols,
            rows,
            cellCol,
            cellRow,
            200
          );
          const { metrics: nextMetrics, nextCellGray } = computeLiveMetrics(
            fullMat,
            cellEnh,
            prevCellGrayRef.current,
            cfg.inkSensitivity,
            cfg.ignoreRed
          );
          prevCellGrayRef.current = nextCellGray;
          setMetrics(nextMetrics);
        }
      }
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [camActive, captureOrientedImageData, inputSource, videoRef]);

  const handleStartCamera = async () => {
    setBusyAction('start');
    setStatusNote(null);
    const ok = await startCamera({
      deviceId: selectedDeviceId,
      preferRearCamera: isMobileViewport,
      autofocus: isMobileViewport ? true : config.autofocus,
      focus: config.focus,
      autoExposure: config.autoExposure,
      exposureTime: config.exposureTime,
    });
    if (ok && !isMobileViewport) {
      setStatusNote(
        'Cámara activa directo en tu navegador (sin servidor externo). Ajusta esquinas o pulsa Auto-enfocar.'
      );
    }
    setBusyAction(null);
  };

  const handleStopCamera = () => {
    stopCamera();
    setMetrics(null);
    setStatusNote(null);
  };

  const handleFocusSweep = async () => {
    if (!camActive) return;
    setBusyAction('focus');
    setCamError(null);
    setStatusNote('Barriendo enfoque del lente (0–175) sobre todo el tapete…');
    try {
      const res = await runFocusSweep(() => {
        const rawSrc = captureOrientedImageData(false);
        if (!rawSrc) return 0;
        const cfg = configRef.current;
        const fullMat = warpCellImageData(rawSrc, cfg.corners, 1, 1, 0, 0, 320);
        const n = fullMat.width * fullMat.height;
        const gray = new Uint8Array(n);
        for (let i = 0; i < n; i++) {
          const p = i * 4;
          gray[i] =
            (fullMat.data[p] * 77 + fullMat.data[p + 1] * 150 + fullMat.data[p + 2] * 29) >> 8;
        }
        return computeLaplacianVariance(gray, fullMat.width, fullMat.height);
      });
      setConfig((prev) => ({ ...prev, autofocus: false, focus: res.bestFocus }));
      setStatusNote(
        `Enfoque bloqueado en ${res.bestFocus} (nitidez ${res.bestSharpness}). Ya no oscilará al escribir.`
      );
    } catch (err) {
      setCamError(err instanceof Error ? err.message : 'No se pudo calibrar el enfoque.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleDetectPaper = () => {
    if (!camActive) return;
    const rawSrc = captureOrientedImageData(false);
    if (!rawSrc) return;
    const det = detectPaperQuadBrowser(rawSrc);
    if (det.found) {
      updateConfig({ corners: det.corners });
      setView('desk');
    }
    setStatusNote(det.message);
  };

  const handleFindInkCell = () => {
    if (!camActive) return;
    const src = captureOrientedImageData(true);
    if (!src) return;
    const res = findBestInkCell(
      src,
      config.corners,
      config.gridCols,
      config.gridRows,
      config.inkSensitivity,
      config.ignoreRed
    );
    if (res.found) {
      updateConfig({ activeCell: res.bestCell });
      setStatusNote(
        `Trazo detectado en Col ${res.bestCell[0] + 1}, Fila ${res.bestCell[1] + 1} (${res.bestInkPct}% tinta).`
      );
    } else {
      setStatusNote('No se detectó tinta suficiente en ningún cuadro. Sube Sensibilidad de tinta.');
    }
  };

  const handleNextCell = () => {
    const total = config.gridCols * config.gridRows;
    if (total > 1) {
      const flat = config.activeCell[1] * config.gridCols + config.activeCell[0];
      const nextFlat = (flat + 1) % total;
      updateConfig({
        activeCell: [nextFlat % config.gridCols, Math.floor(nextFlat / config.gridCols)],
      });
    }

    if (activePool.length > 0) {
      const candidates =
        activePool.length > 1
          ? activePool.filter((k) => k.char !== activeChar)
          : activePool;
      const picked = candidates[Math.floor(Math.random() * candidates.length)];
      setActiveChar(picked.char);
      if (challenge !== null) {
        setChallenge({ revealed: false, hintStrokes: 1 });
      }
    }

    setCompareResult(null);
    setFocusedStroke(null);
    setFocusedEnding(null);
    setRightPanel((prev) => (prev === 'result' ? 'deck' : prev));
  };

  // Unified compare handler: works on BOTH Lienzo (finger/mouse/stylus) AND Cámara!
  const handleCompare = useCallback(async () => {
    setBusyAction('compare');
    setCamError(null);
    try {
      let paperImg: ImageData | null = null;
      let sensitivity = 20;
      let ignoreRed = false;

      if (inputSource === 'canvas') {
        paperImg = drawingCanvasRef.current?.exportPaperImageData(512) ?? null;
        if (!paperImg) throw new Error('Dibuja un carácter antes de comparar.');
      } else {
        if (!camActive) return;
        const src = captureOrientedImageData(true);
        if (!src) throw new Error('Esperando imagen de la cámara…');
        const mobile = isMobileRef.current;
        paperImg = warpCellImageData(
          src,
          mobile ? MOBILE_SCAN_CORNERS : config.corners,
          mobile ? 1 : config.gridCols,
          mobile ? 1 : config.gridRows,
          mobile ? 0 : config.activeCell[0],
          mobile ? 0 : config.activeCell[1],
          512
        );
        if (!mobile && config.sharpen > 0) applySharpenInPlace(paperImg, config.sharpen);
        sensitivity = config.inkSensitivity;
        ignoreRed = config.ignoreRed;
      }

      const refMask = await rasterizeKanaReferenceMask(activeKana, mode, 512);
      const res = compareHandwritingMasks(
        paperImg,
        refMask,
        sensitivity,
        ignoreRed,
        mode === 'shodo' ? 23 : 19
      );
      setCompareResult(res);
      setResultTab('overlay');
      setRightPanel('result');
      if (res.hasInk) {
        markPracticed(activeKana.char);
        if (challenge && !challenge.revealed) {
          setChallenge({ revealed: true, hintStrokes: totalStrokes });
        }
      }
    } catch (err) {
      setCamError(err instanceof Error ? err.message : 'Error al comparar trazos.');
    } finally {
      setBusyAction(null);
    }
  }, [
    activeKana,
    camActive,
    captureOrientedImageData,
    challenge,
    config.activeCell,
    config.corners,
    config.gridCols,
    config.gridRows,
    config.ignoreRed,
    config.inkSensitivity,
    config.sharpen,
    inputSource,
    markPracticed,
    mode,
    setCamError,
    totalStrokes,
  ]);

  // Mobile rear-camera auto-scan when held steady over written ink (~1.4s)
  useEffect(() => {
    if (
      inputSource !== 'camera' ||
      !isMobileViewport ||
      !camActive ||
      compareResult !== null ||
      busyAction !== null ||
      !metrics
    ) {
      stableInkTicksRef.current = 0;
      return;
    }
    if (metrics.isStable && metrics.inkPct >= 1.2) {
      stableInkTicksRef.current += 1;
      if (stableInkTicksRef.current >= 3) {
        stableInkTicksRef.current = 0;
        void handleCompare();
      }
    } else {
      stableInkTicksRef.current = 0;
    }
  }, [busyAction, camActive, compareResult, handleCompare, inputSource, isMobileViewport, metrics]);

  const handleSelectKana = useCallback(
    (item: KanaStrokeItem) => {
      setActiveChar(item.char);
      setChallenge(null);
      setCompareResult(null);
      setFocusedStroke(null);
      setFocusedEnding(null);
      setAnimNonce(0);
      setMobileShowDeck(false);
      clearDrawingCanvas();
      setRightPanel((prev) => (prev === 'result' ? 'deck' : prev));
    },
    [clearDrawingCanvas]
  );

  const handleScriptChange = (nextScript: ScriptType) => {
    if (nextScript === script) return;
    setScript(nextScript);
    setRowFilter('all');
    const nextPool = getFilteredKana(nextScript, group, 'all');
    if (nextPool[0]) setActiveChar(nextPool[0].char);
    setChallenge(null);
    setCompareResult(null);
    setRightPanel((prev) => (prev === 'result' ? 'deck' : prev));
    setFocusedStroke(null);
    setFocusedEnding(null);
    setAnimNonce(0);
    clearDrawingCanvas();
  };

  const handleGroupChange = (nextGroup: GroupFilter) => {
    setGroup(nextGroup);
    setRowFilter('all');
    const nextPool = getFilteredKana(script, nextGroup, 'all');
    if (nextPool.length > 0 && !nextPool.some((k) => k.char === activeChar)) {
      setActiveChar(nextPool[0].char);
      setChallenge(null);
      setCompareResult(null);
      clearDrawingCanvas();
    }
  };

  const handleRowFilterChange = (nextRow: string) => {
    setRowFilter(nextRow);
    const nextPool = getFilteredKana(script, group, nextRow);
    if (nextPool.length > 0 && !nextPool.some((k) => k.char === activeChar)) {
      setActiveChar(nextPool[0].char);
      setChallenge(null);
      setCompareResult(null);
      clearDrawingCanvas();
    }
  };

  const handleRandom = useCallback(() => {
    if (activePool.length === 0) return;
    const candidates =
      activePool.length > 1
        ? activePool.filter((k) => k.char !== activeChar)
        : activePool;
    const picked = candidates[Math.floor(Math.random() * candidates.length)];
    setActiveChar(picked.char);
    setChallenge({ revealed: false, hintStrokes: 1 });
    setCompareResult(null);
    setFocusedStroke(null);
    setFocusedEnding(null);
    setMobileShowDeck(false);
    clearDrawingCanvas();
    setAnimNonce((n) => n + 1);
    if (inputSource === 'camera' && camActive) setView('paper');
  }, [activeChar, activePool, camActive, clearDrawingCanvas, inputSource]);

  const handleAnimate = useCallback(() => {
    if (visibleGuideCount === 0) setGuideMode('full');
    setFocusedEnding(null);
    setAnimNonce((n) => n + 1);
  }, [visibleGuideCount]);

  const cycleGuideMode = () => {
    setChallenge(null);
    setFocusedStroke(null);
    setGuideMode((prev) => (prev === 'full' ? 'first' : prev === 'first' ? 'hidden' : 'full'));
  };

  // Keyboard shortcuts on desktop Lienzo mode
  useEffect(() => {
    if (inputSource !== 'canvas' || isMobileViewport) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const key = e.key.toLowerCase();
      if (key === 'r') {
        e.preventDefault();
        handleRandom();
      } else if (e.code === 'Space') {
        e.preventDefault();
        handleAnimate();
      } else if (key === 'z') {
        e.preventDefault();
        drawingCanvasRef.current?.undo();
      } else if (key === 'c' || e.key === 'Escape') {
        e.preventDefault();
        clearDrawingCanvas();
        setCompareResult(null);
        setRightPanel((prev) => (prev === 'result' ? 'deck' : prev));
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (drawnStrokes > 0) void handleCompare();
        else if (isChallengeUnrevealed) setChallenge({ revealed: true, hintStrokes: totalStrokes });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    clearDrawingCanvas,
    drawnStrokes,
    handleAnimate,
    handleCompare,
    handleRandom,
    inputSource,
    isChallengeUnrevealed,
    isMobileViewport,
    totalStrokes,
  ]);

  const handleMobileCameraRandom = async () => {
    if (!camActive) {
      await handleStartCamera();
    }
    handleRandom();
  };

  const handleExitMobile = () => {
    stopCamera();
    navigate('/');
  };

  const updateCornerFromPointer = (clientX: number, clientY: number, cornerIndex: number) => {
    const box = frameBoxRef.current;
    if (!box) return;
    const rect = box.getBoundingClientRect();
    const nx = Math.min(0.98, Math.max(0.02, (clientX - rect.left) / rect.width));
    const ny = Math.min(0.98, Math.max(0.02, (clientY - rect.top) / rect.height));
    setConfig((prev) => ({
      ...prev,
      corners: prev.corners.map((pt, i) =>
        i === cornerIndex ? ([Number(nx.toFixed(4)), Number(ny.toFixed(4))] as CornerPoint) : pt
      ),
    }));
  };

  const projectedCells = useMemo(
    () => projectMatGridCells(config.corners, config.gridCols, config.gridRows),
    [config.corners, config.gridCols, config.gridRows]
  );

  const visibleStrokes = activeKana.shodo.slice(0, visibleGuideCount || totalStrokes);
  const guideLabel =
    guideMode === 'full' ? 'Guía 100%' : guideMode === 'first' ? '1 trazo' : 'Sin guía';
  const focusLabel =
    metrics?.focusStatus === 'enfocado'
      ? 'Enfocado'
      : metrics?.focusStatus === 'aceptable'
        ? 'Aceptable'
        : 'Desenfocado';
  const lightLabel =
    metrics?.lightStatus === 'optimo'
      ? 'Óptima'
      : metrics?.lightStatus === 'oscuro'
        ? 'Oscura'
        : 'Exceso de luz';

  const showRightColumn = !isFocusMode || compareResult !== null;

  const betaToastEl = showBetaToast ? (
    <div
      role="status"
      aria-live="polite"
      className="fixed bottom-20 lg:bottom-6 left-3 right-3 sm:left-auto sm:right-6 z-40 sm:max-w-sm rounded-2xl border border-[#e7cfa3] bg-[#fffbf2]/95 px-3.5 py-2.5 shadow-lg backdrop-blur-md animate-fadeIn"
    >
      <div className="flex items-start gap-2.5">
        <Icon name="lightbulb" className="mt-0.5 h-4 w-4 shrink-0 text-[#c98a2c]" />
        <div className="min-w-0 flex-1">
          <p className="text-xs font-bold text-[#7a4d11]">Modo beta · Solo práctica</p>
          <p className="text-[11px] leading-snug text-[#7a4d11]/85">
            Aún en pruebas: sirve para practicar, sin sumar progreso a tu perfil.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setShowBetaToast(false)}
          aria-label="Cerrar aviso"
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-xs font-bold text-[#7a4d11]/70 hover:bg-[#f6ead0]"
        >
          ✕
        </button>
      </div>
    </div>
  ) : null;

  // ============================================================================
  // MOBILE LAYOUT (< 1024px): Touch Drawing Pad (Lienzo) OR 2-Button Rear Camera
  // ============================================================================
  if (isMobileViewport) {
    return (
      <div className="mx-auto w-full max-w-md space-y-3.5 py-1">
        <video ref={videoRef} playsInline muted className="hidden" aria-hidden="true" />
        {betaToastEl}

        {/* Clean mobile header: Row 1 (Input + Syllabary) & Row 2 (Kana prompt) — zero crowding at 320px */}
        <div className="space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            {/* Input mode switch: Lienzo vs Cámara */}
            <div className="flex items-center gap-0.5 rounded-xl border border-[#eaded6] bg-white p-0.5 text-xs font-bold shadow-2xs">
              <span
                role="button"
                tabIndex={0}
                onClick={() => handleInputSourceChange('canvas')}
                onKeyDown={(e) => e.key === 'Enter' && handleInputSourceChange('canvas')}
                className={[
                  'inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 rounded-lg px-3 transition',
                  inputSource === 'canvas'
                    ? 'bg-[#6b2832] text-white'
                    : 'text-[#2d1c1e]/65',
                ].join(' ')}
              >
                <Icon name="pencil" className="h-3.5 w-3.5" />
                <span>Lienzo</span>
              </span>
              <span
                role="button"
                tabIndex={0}
                onClick={() => handleInputSourceChange('camera')}
                onKeyDown={(e) => e.key === 'Enter' && handleInputSourceChange('camera')}
                className={[
                  'inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 rounded-lg px-3 transition',
                  inputSource === 'camera'
                    ? 'bg-[#6b2832] text-white'
                    : 'text-[#2d1c1e]/65',
                ].join(' ')}
              >
                <Icon name="camera" className="h-3.5 w-3.5" />
                <span>Cámara</span>
              </span>
            </div>

            {/* Quiet syllabary switch */}
            <div className="flex items-center gap-0.5 rounded-xl border border-[#eaded6] bg-white p-0.5 text-xs font-bold shadow-2xs">
              <span
                role="button"
                tabIndex={0}
                onClick={() => handleScriptChange('hiragana')}
                onKeyDown={(e) => e.key === 'Enter' && handleScriptChange('hiragana')}
                className={[
                  'font-jp inline-flex min-h-[38px] min-w-[38px] cursor-pointer items-center justify-center rounded-lg px-2.5 transition',
                  script === 'hiragana' ? 'bg-[#6b2832] text-white' : 'text-[#2d1c1e]/60',
                ].join(' ')}
              >
                あ
              </span>
              <span
                role="button"
                tabIndex={0}
                onClick={() => handleScriptChange('katakana')}
                onKeyDown={(e) => e.key === 'Enter' && handleScriptChange('katakana')}
                className={[
                  'font-jp inline-flex min-h-[38px] min-w-[38px] cursor-pointer items-center justify-center rounded-lg px-2.5 transition',
                  script === 'katakana' ? 'bg-[#1e8289] text-white' : 'text-[#2d1c1e]/60',
                ].join(' ')}
              >
                ア
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2.5 min-w-0">
            <div
              role="button"
              tabIndex={0}
              onClick={() => speakKana(activeKana.char)}
              onKeyDown={(e) => e.key === 'Enter' && speakKana(activeKana.char)}
              title="Toca para escuchar pronunciación"
              className={[
                'font-jp flex h-12 w-12 shrink-0 cursor-pointer items-center justify-center rounded-2xl border text-2xl font-bold shadow-2xs active:scale-95 transition',
                isChallengeUnrevealed
                  ? 'border-[#eaded6] bg-white text-[#2d1c1e]/35'
                  : isKatakana
                    ? 'border-[#1e8289]/30 bg-[#ebf6f7] text-[#15666d]'
                    : 'border-[#e3b8b1] bg-[#fbf0ec] text-[#6b2832]',
              ].join(' ')}
            >
              {isChallengeUnrevealed ? '？' : activeKana.char}
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="text-lg font-extrabold leading-tight text-[#2d1c1e]">
                  {activeKana.romaji}
                </span>
                <Icon name="volume-high" className="h-3.5 w-3.5 text-[#6b2832]/50" />
              </div>
              <p className="text-xs font-medium text-[#2d1c1e]/65 truncate">
                {inputSource === 'canvas'
                  ? `${totalStrokes} ${totalStrokes === 1 ? 'trazo' : 'trazos'} · Dibuja con tu dedo`
                  : camActive
                    ? compareResult
                      ? `${compareResult.score}% · Toca para re-escanear`
                      : 'Apunta a tu papel y mantén quieto'
                    : 'Toca Random o el cuadro'}
              </p>
            </div>
          </div>
        </div>

        {/* MOBILE LIENZO (FINGER DRAWING) */}
        {inputSource === 'canvas' ? (
          <>
            <div className="relative mx-auto w-full max-w-[360px] aspect-square overflow-hidden rounded-2xl border-2 border-[#e3b8b1] bg-[#fdfbf7] shadow-sm select-none">
              {/* Koshimei crosshair */}
              <div className="pointer-events-none absolute inset-0" aria-hidden="true">
                <span className="absolute inset-x-0 top-1/2 border-t border-dashed border-[#6b2832]/25" />
                <span className="absolute inset-y-0 left-1/2 border-l border-dashed border-[#6b2832]/25" />
              </div>

              <KanaStrokeGuideSvg
                kana={activeKana}
                mode={mode}
                visibleCount={visibleGuideCount}
                partialFirstStroke={partialFirstStroke}
                showNumbers={true}
                showEndings={mode === 'shodo' && showEndings}
                focusedStroke={focusedStroke}
                focusedEnding={focusedEnding}
                animNonce={animNonce}
                isRevealedOverlay={isChallengeRevealed}
              />

              <KanaDrawingCanvas
                ref={drawingCanvasRef}
                mode={mode}
                onStrokeCountChange={setDrawnStrokes}
                onFirstDraw={() => markPracticed(activeKana.char)}
              />

              {isChallengeUnrevealed && (
                <span className="pointer-events-none absolute bottom-2.5 left-2.5 z-30 rounded-lg border border-[#e3b8b1] bg-[#fdfbf7]/95 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-[#6b2832]">
                  {partialFirstStroke ? 'Inicio · trazo 1' : `Trazo 1 / ${totalStrokes}`}
                </span>
              )}

              {drawnStrokes > 0 && (
                <span className="pointer-events-none absolute bottom-2.5 right-3 z-30 font-mono text-xs font-bold text-[#6b2832]/65">
                  {drawnStrokes} / {totalStrokes}
                </span>
              )}
            </div>

            {/* Compact mobile drawing tools */}
            <div className="flex flex-wrap items-center justify-center gap-1.5">
              <button
                type="button"
                onClick={() => setMode((m) => (m === 'shodo' ? 'normal' : 'shodo'))}
                className="min-h-[40px] rounded-xl border border-[#eaded6] bg-white px-3 text-xs font-semibold text-[#6b2832] active:scale-95"
              >
                {mode === 'shodo' ? 'Shodō · 書道' : 'Normal'}
              </button>
              <button
                type="button"
                onClick={handleAnimate}
                className="min-h-[40px] rounded-xl border border-[#eaded6] bg-white px-3 text-xs font-semibold text-[#2d1c1e] active:scale-95"
              >
                Animar
              </button>
              {isChallengeUnrevealed && (
                <button
                  type="button"
                  onClick={() => {
                    setChallenge({ revealed: true, hintStrokes: totalStrokes });
                    setAnimNonce((n) => n + 1);
                  }}
                  className="min-h-[40px] rounded-xl border border-[#6b2832] bg-[#fbf0ec] px-3 text-xs font-bold text-[#6b2832] active:scale-95"
                >
                  Completar
                </button>
              )}
              <button
                type="button"
                onClick={() => drawingCanvasRef.current?.undo()}
                disabled={drawnStrokes === 0}
                className="min-h-[40px] rounded-xl border border-[#eaded6] bg-white px-3 text-xs font-semibold text-[#2d1c1e] disabled:opacity-35 active:scale-95"
              >
                Deshacer
              </button>
              <button
                type="button"
                onClick={() => {
                  clearDrawingCanvas();
                  setCompareResult(null);
                }}
                disabled={drawnStrokes === 0}
                className="min-h-[40px] rounded-xl border border-[#eaded6] bg-white px-3 text-xs font-semibold text-[#2d1c1e] disabled:opacity-35 active:scale-95"
              >
                Limpiar
              </button>
              <button
                type="button"
                onClick={() => void handleCompare()}
                disabled={drawnStrokes === 0 || busyAction !== null}
                className="min-h-[40px] rounded-xl border border-[#6b2832]/40 bg-[#fbf0ec] px-3 text-xs font-bold text-[#6b2832] disabled:opacity-35 active:scale-95"
              >
                Comparar
              </button>
            </div>

            {compareResult && (
              <div className="bg-washi flex items-center gap-3 rounded-2xl border border-[#eaded6] p-3 shadow-2xs">
                <img
                  src={compareResult.overlayDataUrl}
                  alt="Comparación de trazos"
                  className="h-20 w-20 shrink-0 rounded-xl border border-[#eaded6]"
                />
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="text-xs font-bold text-[#6b2832]">
                    {activeKana.char} ({activeKana.romaji}) · {compareResult.score}%
                  </div>
                  <p className="text-[11px] text-[#2d1c1e]/75 leading-snug">
                    {compareResult.feedback}
                  </p>
                  <div className="flex items-center gap-2.5 text-[10px] font-semibold text-[#2d1c1e]/65">
                    <span className="inline-flex items-center gap-1">
                      <i className="h-2 w-2 rounded-xs bg-[#15803d]" /> Acierto
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <i className="h-2 w-2 rounded-xs bg-[#9e3444]" /> Modelo
                    </span>
                  </div>
                </div>
              </div>
            )}

            {/* Primary Mobile Bottom Actions: Random + Silabario */}
            <div className="grid grid-cols-2 gap-3 pt-1">
              <button
                type="button"
                onClick={handleRandom}
                className={[
                  'min-h-[48px] inline-flex items-center justify-center gap-2 rounded-xl px-4 text-sm font-bold text-white active:scale-98',
                  isKatakana ? 'btn-game-asagi' : 'btn-game-primary',
                ].join(' ')}
              >
                <Icon name="shuffle" className="h-4 w-4" />
                <span>Random</span>
              </button>

              <button
                type="button"
                onClick={() => setMobileShowDeck((v) => !v)}
                className="min-h-[48px] inline-flex items-center justify-center gap-1.5 rounded-xl border border-[#eaded6] bg-white px-4 text-sm font-bold text-[#6b2832] hover:bg-[#faf4f2] transition active:scale-98"
              >
                <Icon name="book-open" className="h-4 w-4" />
                <span>{mobileShowDeck ? 'Ocultar' : 'Silabario'}</span>
              </button>
            </div>

            {mobileShowDeck && (
              <div className="bg-washi rounded-2xl border border-[#eaded6] p-3.5 shadow-2xs">
                <KanaSyllabaryDeck
                  script={script}
                  group={group}
                  rowFilter={rowFilter}
                  activeChar={activeKana.char}
                  hideActiveSelection={isChallengeUnrevealed}
                  practicedChars={practicedChars}
                  poolCount={activePool.length}
                  onGroupChange={handleGroupChange}
                  onRowFilterChange={handleRowFilterChange}
                  onSelectKana={handleSelectKana}
                />
              </div>
            )}
          </>
        ) : (
          /* MOBILE CÁMARA: Streamlined Rear-Camera Scanner with STRICTLY 2 buttons (Random & Salir) */
          <>
            <div
              role="button"
              tabIndex={0}
              onClick={() => {
                if (!camActive) void handleStartCamera();
                else void handleCompare();
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  if (!camActive) void handleStartCamera();
                  else void handleCompare();
                }
              }}
              aria-label={camActive ? 'Toca para escanear y comparar tu trazo' : 'Toca para activar cámara trasera'}
              className="relative mx-auto w-full max-w-[360px] aspect-square overflow-hidden rounded-2xl border-2 border-[#e3b8b1] bg-[#fdfbf7] shadow-sm active:scale-99 transition"
            >
              {camActive ? (
                <>
                  <canvas ref={displayCanvasRef} className="block h-full w-full object-cover" />
                  <div className="pointer-events-none absolute inset-0" aria-hidden="true">
                    <span className="absolute inset-x-0 top-1/2 border-t border-dashed border-[#6b2832]/25" />
                    <span className="absolute inset-y-0 left-1/2 border-l border-dashed border-[#6b2832]/25" />
                    <span className="absolute left-3 top-3 h-5 w-5 border-l-2 border-t-2 border-[#6b2832]/70 rounded-tl-sm" />
                    <span className="absolute right-3 top-3 h-5 w-5 border-r-2 border-t-2 border-[#6b2832]/70 rounded-tr-sm" />
                    <span className="absolute bottom-3 left-3 h-5 w-5 border-b-2 border-l-2 border-[#6b2832]/70 rounded-bl-sm" />
                    <span className="absolute bottom-3 right-3 h-5 w-5 border-b-2 border-r-2 border-[#6b2832]/70 rounded-br-sm" />
                  </div>

                  {visibleGuideCount > 0 && (
                    <div className="pointer-events-none absolute inset-0 z-10">
                      <KanaStrokeGuideSvg
                        kana={activeKana}
                        mode={mode}
                        visibleCount={visibleGuideCount}
                        partialFirstStroke={partialFirstStroke}
                        showNumbers={true}
                        showEndings={false}
                        isRevealedOverlay={isChallengeRevealed}
                      />
                    </div>
                  )}

                  {compareResult && (
                    <div className="absolute inset-x-3 top-3 z-20 flex items-center justify-between gap-2 rounded-xl border border-[#eaded6] bg-white/95 px-3 py-1.5 shadow-sm backdrop-blur-xs">
                      <span
                        className={[
                          'text-sm font-extrabold',
                          compareResult.score >= 80
                            ? 'text-emerald-700'
                            : compareResult.score >= 55
                              ? 'text-[#6b2832]'
                              : 'text-amber-700',
                        ].join(' ')}
                      >
                        {compareResult.score}%
                      </span>
                      <span className="truncate text-[11px] font-medium text-[#2d1c1e]/80">
                        {compareResult.feedback}
                      </span>
                    </div>
                  )}
                </>
              ) : (
                <div className="flex h-full w-full flex-col items-center justify-center gap-2 p-6 text-center">
                  <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-[#eaded6] bg-white text-[#6b2832]">
                    <Icon name="camera" className="h-6 w-6" />
                  </div>
                  <p className="text-sm font-bold text-[#6b2832]">Toca aquí para abrir la cámara</p>
                  <p className="text-xs text-[#2d1c1e]/60">
                    Usa la cámara trasera apuntando a tu papel para leer tu trazo.
                  </p>
                </div>
              )}
            </div>

            {compareResult && (
              <div className="bg-washi flex items-center gap-3 rounded-2xl border border-[#eaded6] p-3 shadow-2xs">
                <img
                  src={compareResult.overlayDataUrl}
                  alt="Comparación de trazos"
                  className="h-20 w-20 shrink-0 rounded-xl border border-[#eaded6]"
                />
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="text-xs font-bold text-[#6b2832]">
                    {activeKana.char} ({activeKana.romaji}) · {compareResult.score}%
                  </div>
                  <p className="text-[11px] text-[#2d1c1e]/75 leading-snug">
                    Precisión {compareResult.precision}% · Cobertura {compareResult.coverage}%
                  </p>
                  <div className="flex items-center gap-2.5 text-[10px] font-semibold text-[#2d1c1e]/65">
                    <span className="inline-flex items-center gap-1">
                      <i className="h-2 w-2 rounded-xs bg-[#15803d]" /> Acierto
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <i className="h-2 w-2 rounded-xs bg-[#9e3444]" /> Modelo
                    </span>
                  </div>
                </div>
              </div>
            )}

            {camError && (
              <p className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-800">
                {camError}
              </p>
            )}

            {/* STRICTLY 2 BUTTONS ON MOBILE CAMERA: Random & Salir */}
            <div className="grid grid-cols-2 gap-3 pt-1">
              <button
                type="button"
                onClick={() => void handleMobileCameraRandom()}
                disabled={busyAction !== null}
                className={[
                  'min-h-[48px] inline-flex items-center justify-center gap-2 rounded-xl px-4 text-sm font-bold text-white active:scale-98 disabled:opacity-50',
                  isKatakana ? 'btn-game-asagi' : 'btn-game-primary',
                ].join(' ')}
              >
                <Icon name="shuffle" className="h-4 w-4" />
                <span>Random</span>
              </button>

              <button
                type="button"
                onClick={handleExitMobile}
                className="min-h-[48px] inline-flex items-center justify-center rounded-xl border border-[#eaded6] bg-white px-4 text-sm font-bold text-[#6b2832] hover:bg-[#faf4f2] transition active:scale-98"
              >
                Salir
              </button>
            </div>
          </>
        )}
      </div>
    );
  }

  // ============================================================================
  // DESKTOP LAYOUT (>= 1024px): Lienzo (Mouse / Stylus) & Cámara (C920 + Tapete)
  // ============================================================================
  return (
    <div className="w-full max-w-6xl mx-auto space-y-5 py-1">
      <video ref={videoRef} playsInline muted className="hidden" aria-hidden="true" />
      {betaToastEl}

      {/* Editorial header directly on Seigaiha background */}
      <div className="flex flex-wrap items-end justify-between gap-3 border-b border-[#eaded6] pb-3">
        <div>
          <span className="text-[10px] font-bold uppercase tracking-[0.2em] text-[#6b2832]/65">
            {inputSource === 'canvas'
              ? 'Dibujo libre · Mouse, lápiz óptico o táctil'
              : 'Caligrafía con cámara · 100% en navegador'}
          </span>
          <h1 className="text-xl sm:text-2xl font-extrabold tracking-tight text-[#6b2832]">
            Práctica de Escritura y Shodō
          </h1>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Input Source Switcher: Lienzo vs Cámara */}
          <div
            className="flex items-center gap-1 rounded-xl border border-[#eaded6] bg-white/90 p-1 shadow-2xs"
            role="group"
            aria-label="Método de entrada"
          >
            <button
              type="button"
              onClick={() => handleInputSourceChange('canvas')}
              aria-pressed={inputSource === 'canvas'}
              className={[
                'min-h-[38px] inline-flex items-center gap-1.5 rounded-lg px-3 text-xs font-bold transition-all active:scale-98',
                inputSource === 'canvas'
                  ? 'bg-[#6b2832] text-white shadow-xs'
                  : 'text-[#2d1c1e]/70 hover:text-[#6b2832]',
              ].join(' ')}
            >
              <Icon name="pencil" className="h-3.5 w-3.5" />
              <span>Lienzo</span>
            </button>
            <button
              type="button"
              onClick={() => handleInputSourceChange('camera')}
              aria-pressed={inputSource === 'camera'}
              className={[
                'min-h-[38px] inline-flex items-center gap-1.5 rounded-lg px-3 text-xs font-bold transition-all active:scale-98',
                inputSource === 'camera'
                  ? 'bg-[#6b2832] text-white shadow-xs'
                  : 'text-[#2d1c1e]/70 hover:text-[#6b2832]',
              ].join(' ')}
            >
              <Icon name="camera" className="h-3.5 w-3.5" />
              <span>Cámara</span>
            </button>
          </div>

          {/* Syllabary switcher (Hiragana Wine / Katakana Asagi) */}
          <div className="flex items-center gap-1 rounded-xl border border-[#eaded6] bg-white/90 p-1 shadow-2xs">
            <button
              type="button"
              onClick={() => handleScriptChange('hiragana')}
              aria-pressed={script === 'hiragana'}
              className={[
                'font-jp min-h-[38px] rounded-lg px-3.5 text-sm font-bold transition-all active:scale-98',
                script === 'hiragana'
                  ? 'bg-[#6b2832] text-white shadow-xs'
                  : 'text-[#2d1c1e]/70 hover:text-[#6b2832]',
              ].join(' ')}
            >
              ひらがな
            </button>
            <button
              type="button"
              onClick={() => handleScriptChange('katakana')}
              aria-pressed={script === 'katakana'}
              className={[
                'font-jp min-h-[38px] rounded-lg px-3.5 text-sm font-bold transition-all active:scale-98',
                script === 'katakana'
                  ? 'bg-[#1e8289] text-white shadow-xs'
                  : 'text-[#2d1c1e]/70 hover:text-[#1e8289]',
              ].join(' ')}
            >
              カタカナ
            </button>
          </div>
        </div>
      </div>

      {/* Main asymmetric grid — centered on Random until compared, then side-by-side without scrolling */}
      <div
        className={
          showRightColumn
            ? 'grid grid-cols-1 lg:grid-cols-12 gap-6 items-start'
            : 'mx-auto grid w-full max-w-2xl grid-cols-1 gap-5'
        }
      >
        {/* LEFT COLUMN: Interactive Lienzo OR Live Overhead Camera */}
        <section
          className={showRightColumn ? 'lg:col-span-7 space-y-4 min-w-0' : 'space-y-4 min-w-0'}
          aria-label={inputSource === 'canvas' ? 'Lienzo de práctica' : 'Visor de práctica con cámara'}
        >
          {/* Active kana identity + Normal / Shodo toggle */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <div
                className={[
                  'font-jp flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl border text-3xl font-bold shadow-2xs',
                  isChallengeUnrevealed
                    ? 'border-[#eaded6] bg-white text-[#2d1c1e]/35'
                    : isKatakana
                      ? 'border-[#1e8289]/30 bg-[#ebf6f7] text-[#15666d]'
                      : 'border-[#e3b8b1] bg-[#fbf0ec] text-[#6b2832]',
                ].join(' ')}
                aria-live="polite"
              >
                {isChallengeUnrevealed ? '？' : activeKana.char}
              </div>

              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="text-xl font-extrabold text-[#2d1c1e]">
                    {activeKana.romaji}
                  </span>
                  <button
                    type="button"
                    onClick={() => speakKana(activeKana.char)}
                    className="flex h-9 w-9 items-center justify-center rounded-xl text-[#6b2832]/70 hover:bg-[#faf4f2] hover:text-[#6b2832] transition active:scale-95"
                    aria-label={`Escuchar pronunciación de ${activeKana.romaji}`}
                    title="Escuchar pronunciación"
                  >
                    <Icon name="volume-high" className="h-4 w-4" />
                  </button>
                </div>
                <p className="text-xs font-medium text-[#2d1c1e]/60 truncate">
                  {isChallengeUnrevealed
                    ? `Reto · 1 de ${totalStrokes} trazos`
                    : `${totalStrokes} ${totalStrokes === 1 ? 'trazo' : 'trazos'}${
                        inputSource === 'camera' && camActive && hasGrid
                          ? ` · Cuadro ${config.activeCell[0] + 1},${config.activeCell[1] + 1}`
                          : ''
                      }`}
                </p>
              </div>
            </div>

            <div
              className="inline-flex rounded-xl border border-[#eaded6] bg-white p-1 shadow-2xs"
              role="group"
              aria-label="Estilo de trazos"
            >
              <button
                type="button"
                onClick={() => {
                  setMode('normal');
                  setFocusedEnding(null);
                }}
                aria-pressed={mode === 'normal'}
                className={[
                  'min-h-[38px] rounded-lg px-3 text-xs font-semibold transition-all active:scale-98',
                  mode === 'normal'
                    ? 'bg-[#fbf0ec] text-[#6b2832] font-bold'
                    : 'text-[#2d1c1e]/65 hover:text-[#2d1c1e]',
                ].join(' ')}
              >
                Normal
              </button>
              <button
                type="button"
                onClick={() => setMode('shodo')}
                aria-pressed={mode === 'shodo'}
                className={[
                  'min-h-[38px] rounded-lg px-3 text-xs font-semibold transition-all active:scale-98',
                  mode === 'shodo'
                    ? 'bg-[#fbf0ec] text-[#6b2832] font-bold'
                    : 'text-[#2d1c1e]/65 hover:text-[#2d1c1e]',
                ].join(' ')}
              >
                Shodō · 書道
              </button>
            </div>
          </div>

          {/* VIEWPORT: Interactive Drawing Pad (Lienzo) OR Live Camera */}
          {inputSource === 'canvas' ? (
            <div className="rounded-2xl border border-[#eaded6] bg-[#f4ece5] p-3 sm:p-4 flex justify-center">
              <div className="relative w-full max-w-[440px] aspect-square overflow-hidden rounded-xl border border-[#e3d5cc] bg-[#fdfbf7] shadow-2xs select-none">
                {/* Japanese Koshimei 4-quadrant guide */}
                <div className="pointer-events-none absolute inset-0" aria-hidden="true">
                  <span className="absolute inset-x-0 top-1/2 border-t border-dashed border-[#6b2832]/25" />
                  <span className="absolute inset-y-0 left-1/2 border-l border-dashed border-[#6b2832]/25" />
                  <span className="absolute inset-[10%] border border-[#6b2832]/10" />
                </div>

                <KanaStrokeGuideSvg
                  kana={activeKana}
                  mode={mode}
                  visibleCount={visibleGuideCount}
                  partialFirstStroke={partialFirstStroke}
                  showNumbers={true}
                  showEndings={mode === 'shodo' && showEndings}
                  focusedStroke={focusedStroke}
                  focusedEnding={focusedEnding}
                  animNonce={animNonce}
                  isRevealedOverlay={isChallengeRevealed}
                />

                <KanaDrawingCanvas
                  ref={drawingCanvasRef}
                  mode={mode}
                  onStrokeCountChange={setDrawnStrokes}
                  onFirstDraw={() => markPracticed(activeKana.char)}
                />

                {isChallengeUnrevealed && (
                  <span className="pointer-events-none absolute bottom-2.5 left-2.5 z-30 rounded-lg border border-[#e3b8b1] bg-[#fdfbf7]/95 px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-[#6b2832]">
                    {partialFirstStroke ? 'Inicio · trazo 1' : `Ejemplo · trazo 1 / ${totalStrokes}`}
                  </span>
                )}
                {isChallengeRevealed && (
                  <span className="pointer-events-none absolute bottom-2.5 left-2.5 z-30 rounded-lg border border-[#6b2832] bg-[#fdfbf7]/95 px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-[#6b2832]">
                    Comparando
                  </span>
                )}
                {drawnStrokes > 0 && (
                  <span className="pointer-events-none absolute bottom-2.5 right-3 z-30 font-mono text-xs font-bold text-[#6b2832]/65">
                    {drawnStrokes} / {totalStrokes}
                  </span>
                )}
              </div>
            </div>
          ) : (
            <>
              {camActive && (
                <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Vista de cámara">
                  <button
                    type="button"
                    onClick={() => setView('desk')}
                    className={[
                      'min-h-[36px] rounded-xl border px-3 text-xs font-semibold transition-all active:scale-98',
                      view === 'desk'
                        ? 'border-[#6b2832]/40 bg-[#fbf0ec] text-[#6b2832]'
                        : 'border-[#eaded6] bg-white text-[#2d1c1e]/70 hover:border-[#dfc3be]',
                    ].join(' ')}
                  >
                    Escritorio y marco
                  </button>
                  <button
                    type="button"
                    onClick={() => setView('paper')}
                    className={[
                      'min-h-[36px] rounded-xl border px-3 text-xs font-semibold transition-all active:scale-98',
                      view === 'paper'
                        ? 'border-[#6b2832]/40 bg-[#fbf0ec] text-[#6b2832]'
                        : 'border-[#eaded6] bg-white text-[#2d1c1e]/70 hover:border-[#dfc3be]',
                    ].join(' ')}
                  >
                    {hasGrid
                      ? `Cuadro (${config.activeCell[0] + 1},${config.activeCell[1] + 1})`
                      : 'Hoja 1:1'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setView('ink')}
                    className={[
                      'min-h-[36px] rounded-xl border px-3 text-xs font-semibold transition-all active:scale-98',
                      view === 'ink'
                        ? 'border-[#6b2832]/40 bg-[#fbf0ec] text-[#6b2832]'
                        : 'border-[#eaded6] bg-white text-[#2d1c1e]/70 hover:border-[#dfc3be]',
                    ].join(' ')}
                  >
                    Tinta en vivo
                  </button>
                </div>
              )}

              <div className="rounded-2xl border border-[#eaded6] bg-[#f4ece5] p-2.5 sm:p-3.5 flex justify-center">
                <div
                  ref={frameBoxRef}
                  onPointerMove={(e) => {
                    if (draggingCorner !== null) {
                      updateCornerFromPointer(e.clientX, e.clientY, draggingCorner);
                    }
                  }}
                  onPointerUp={() => setDraggingCorner(null)}
                  onPointerCancel={() => setDraggingCorner(null)}
                  className={[
                    'relative overflow-hidden rounded-xl border border-[#e3d5cc] bg-[#fdfbf7] select-none touch-none',
                    !camActive
                      ? 'w-full aspect-video'
                      : view === 'desk'
                        ? 'w-full h-auto'
                        : 'w-full max-w-[440px] aspect-square',
                  ].join(' ')}
                >
                  {camActive ? (
                    <>
                      <canvas
                        ref={displayCanvasRef}
                        className={
                          view === 'desk'
                            ? 'block w-full h-auto'
                            : 'block w-full h-full object-contain'
                        }
                      />

                      {view === 'desk' && (
                        <svg
                          viewBox="0 0 100 100"
                          preserveAspectRatio="none"
                          className="absolute inset-0 h-full w-full z-10"
                          aria-label="Cuadrícula del tapete"
                        >
                          {projectedCells.map((cell) => {
                            const isSel =
                              cell.col === config.activeCell[0] && cell.row === config.activeCell[1];
                            const pts = cell.points.map(([x, y]) => `${x * 100},${y * 100}`).join(' ');
                            return (
                              <polygon
                                key={`cell-${cell.col}-${cell.row}`}
                                points={pts}
                                fill={
                                  isSel ? 'rgba(107, 40, 50, 0.22)' : 'rgba(107, 40, 50, 0.03)'
                                }
                                stroke={isSel ? '#6b2832' : 'rgba(107, 40, 50, 0.45)'}
                                strokeWidth={isSel ? 0.55 : 0.25}
                                className="cursor-pointer transition-colors hover:fill-[#6b2832]/15"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  if (draggingCorner !== null) return;
                                  updateConfig({ activeCell: [cell.col, cell.row] });
                                  setCompareResult(null);
                                }}
                              />
                            );
                          })}
                          <polygon
                            points={config.corners.map(([x, y]) => `${x * 100},${y * 100}`).join(' ')}
                            fill="none"
                            stroke="#6b2832"
                            strokeWidth="0.45"
                            strokeDasharray="1.6 1.2"
                            pointerEvents="none"
                          />
                        </svg>
                      )}

                      {view === 'desk' &&
                        config.corners.map(([x, y], idx) => (
                          <button
                            key={`c-${idx}`}
                            type="button"
                            style={{ left: `${x * 100}%`, top: `${y * 100}%` }}
                            onPointerDown={(e) => {
                              e.stopPropagation();
                              e.currentTarget.setPointerCapture(e.pointerId);
                              setDraggingCorner(idx);
                            }}
                            aria-label={`Esquina ${idx + 1} del tapete`}
                            className={[
                              'absolute z-20 flex h-8 w-8 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border-2 text-xs font-bold shadow-sm transition-colors touch-none',
                              draggingCorner === idx
                                ? 'border-[#6b2832] bg-[#6b2832] text-white cursor-grabbing'
                                : 'border-[#6b2832] bg-[#fdfbf7] text-[#6b2832] hover:bg-[#6b2832] hover:text-white cursor-grab',
                            ].join(' ')}
                          >
                            {idx + 1}
                          </button>
                        ))}

                      {(view === 'paper' || view === 'ink') && (
                        <>
                          <div className="pointer-events-none absolute inset-0" aria-hidden="true">
                            <span className="absolute inset-x-0 top-1/2 border-t border-dashed border-[#6b2832]/25" />
                            <span className="absolute inset-y-0 left-1/2 border-l border-dashed border-[#6b2832]/25" />
                          </div>
                          {visibleGuideCount > 0 && (
                            <div className="pointer-events-none absolute inset-0 z-10">
                              <KanaStrokeGuideSvg
                                kana={activeKana}
                                mode={mode}
                                visibleCount={visibleGuideCount}
                                partialFirstStroke={partialFirstStroke}
                                showNumbers={true}
                                showEndings={mode === 'shodo' && showEndings}
                                focusedStroke={focusedStroke}
                                focusedEnding={focusedEnding}
                                isRevealedOverlay={isChallengeRevealed}
                              />
                            </div>
                          )}
                          {isChallengeUnrevealed && (
                            <span className="pointer-events-none absolute bottom-2.5 left-2.5 z-20 rounded-lg border border-[#e3b8b1] bg-[#fdfbf7]/95 px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-[#6b2832]">
                              {partialFirstStroke
                                ? 'Inicio · trazo 1'
                                : `Ejemplo · trazo 1 / ${totalStrokes}`}
                            </span>
                          )}
                        </>
                      )}
                    </>
                  ) : (
                    <div className="flex h-full w-full flex-col items-center justify-center gap-2 p-6 text-center">
                      <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-[#eaded6] bg-white text-[#6b2832]/70 shadow-2xs">
                        <Icon name="camera" className="h-6 w-6" />
                      </div>
                      <p className="text-sm font-bold text-[#6b2832]">
                        {isSupported ? 'Cámara en espera' : 'Cámara no disponible'}
                      </p>
                      <p className="max-w-xs text-xs text-[#2d1c1e]/65">
                        {isSupported
                          ? 'Todo el análisis corre en tu navegador. Tu cámara se apaga automáticamente al salir.'
                          : 'Abre KanaQuest por HTTPS o localhost para permitir acceso a la cámara.'}
                      </p>
                    </div>
                  )}
                </div>
              </div>

              {camActive && metrics && (
                <div className="grid grid-cols-3 gap-2 rounded-2xl border border-[#eaded6] bg-washi px-3.5 py-2.5 shadow-2xs">
                  <div className="min-w-0">
                    <div className="text-[10px] font-bold uppercase tracking-wider text-[#2d1c1e]/50">
                      Enfoque
                    </div>
                    <div
                      className={[
                        'truncate text-xs font-bold',
                        metrics.focusStatus === 'enfocado'
                          ? 'text-emerald-700'
                          : metrics.focusStatus === 'aceptable'
                            ? 'text-amber-700'
                            : 'text-rose-700',
                      ].join(' ')}
                    >
                      {focusLabel} · {metrics.sharpnessScore}%
                    </div>
                  </div>
                  <div className="min-w-0">
                    <div className="text-[10px] font-bold uppercase tracking-wider text-[#2d1c1e]/50">
                      Luz
                    </div>
                    <div
                      className={[
                        'truncate text-xs font-bold',
                        metrics.lightStatus === 'optimo' ? 'text-emerald-700' : 'text-amber-700',
                      ].join(' ')}
                    >
                      {lightLabel}
                    </div>
                  </div>
                  <div className="min-w-0">
                    <div className="text-[10px] font-bold uppercase tracking-wider text-[#2d1c1e]/50">
                      Tinta cuadro
                    </div>
                    <div className="truncate text-xs font-bold text-[#2d1c1e]">
                      {metrics.inkPct.toFixed(1)}% · {metrics.isStable ? 'Quieto' : 'Mov.'}
                    </div>
                  </div>
                </div>
              )}
            </>
          )}

          {/* Action Bar */}
          <div className="flex flex-wrap items-center gap-2">
            {inputSource === 'canvas' ? (
              <>
                <button
                  type="button"
                  onClick={() => void handleCompare()}
                  disabled={drawnStrokes === 0 || busyAction !== null}
                  className={[
                    'min-h-[44px] inline-flex items-center justify-center gap-2 rounded-xl px-5 text-xs sm:text-sm font-bold text-white active:scale-98 disabled:opacity-45',
                    isKatakana ? 'btn-game-asagi' : 'btn-game-primary',
                  ].join(' ')}
                  title="Evaluar tu trazo contra el modelo (Enter)"
                >
                  <Icon name="check-circle" className="h-4 w-4" />
                  <span>{busyAction === 'compare' ? 'Comparando…' : 'Comparar'}</span>
                </button>

                <button
                  type="button"
                  onClick={handleRandom}
                  className="min-h-[44px] inline-flex items-center gap-1.5 rounded-xl border border-[#eaded6] bg-white px-3.5 text-xs font-semibold text-[#6b2832] hover:bg-[#faf4f2] transition active:scale-98"
                  title="Carácter al azar con 1 trazo de ejemplo (tecla R)"
                >
                  <Icon name="shuffle" className="h-3.5 w-3.5" />
                  <span>Random</span>
                </button>

                {isChallengeUnrevealed ? (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        setChallenge({ revealed: true, hintStrokes: totalStrokes });
                        setAnimNonce((n) => n + 1);
                      }}
                      className="min-h-[44px] rounded-xl border border-[#6b2832] bg-[#fbf0ec] px-3.5 text-xs font-bold text-[#6b2832] hover:bg-[#f4e2dc] transition active:scale-98"
                    >
                      Completar
                    </button>
                    {totalStrokes > 1 && challenge.hintStrokes < totalStrokes && (
                      <button
                        type="button"
                        onClick={() => {
                          setChallenge((prev) =>
                            prev
                              ? prev.hintStrokes + 1 >= totalStrokes
                                ? { revealed: true, hintStrokes: totalStrokes }
                                : { ...prev, hintStrokes: prev.hintStrokes + 1 }
                              : null
                          );
                          setAnimNonce((n) => n + 1);
                        }}
                        className="min-h-[44px] rounded-xl border border-[#eaded6] bg-white px-3 text-xs font-semibold text-[#2d1c1e] hover:bg-[#faf4f2] transition active:scale-98"
                      >
                        +1 trazo
                      </button>
                    )}
                  </>
                ) : (
                  <button
                    type="button"
                    onClick={cycleGuideMode}
                    className="min-h-[44px] rounded-xl border border-[#eaded6] bg-white px-3.5 text-xs font-semibold text-[#2d1c1e] hover:bg-[#faf4f2] transition active:scale-98"
                  >
                    {guideLabel}
                  </button>
                )}

                {isFocusMode && (
                  <button
                    type="button"
                    onClick={() => {
                      setChallenge(null);
                      setRightPanel('deck');
                    }}
                    className="min-h-[44px] rounded-xl border border-[#eaded6] bg-white px-3.5 text-xs font-semibold text-[#2d1c1e] hover:bg-[#faf4f2] transition active:scale-98"
                  >
                    Silabario
                  </button>
                )}

                <button
                  type="button"
                  onClick={handleAnimate}
                  className="min-h-[44px] rounded-xl border border-[#eaded6] bg-white px-3.5 text-xs font-semibold text-[#2d1c1e] hover:bg-[#faf4f2] transition active:scale-98"
                  title="Animar orden de trazos (Espacio)"
                >
                  Animar
                </button>

                <button
                  type="button"
                  onClick={() => drawingCanvasRef.current?.undo()}
                  disabled={drawnStrokes === 0}
                  className="min-h-[44px] rounded-xl border border-[#eaded6] bg-white px-3.5 text-xs font-semibold text-[#2d1c1e] hover:bg-[#faf4f2] disabled:opacity-35 transition active:scale-98"
                  title="Deshacer último trazo (Z)"
                >
                  Deshacer
                </button>

                <button
                  type="button"
                  onClick={() => {
                    clearDrawingCanvas();
                    setCompareResult(null);
                    setRightPanel((prev) => (prev === 'result' ? 'deck' : prev));
                  }}
                  disabled={drawnStrokes === 0}
                  className="min-h-[44px] rounded-xl border border-[#eaded6] bg-white px-3.5 text-xs font-semibold text-[#2d1c1e] hover:bg-[#faf4f2] disabled:opacity-35 transition active:scale-98"
                  title="Limpiar lienzo (C)"
                >
                  Limpiar
                </button>
              </>
            ) : camActive ? (
              <>
                <button
                  type="button"
                  onClick={() => void handleCompare()}
                  disabled={busyAction !== null}
                  className={[
                    'min-h-[44px] inline-flex items-center justify-center gap-2 rounded-xl px-5 text-xs sm:text-sm font-bold text-white active:scale-98 disabled:opacity-50',
                    isKatakana ? 'btn-game-asagi' : 'btn-game-primary',
                  ].join(' ')}
                >
                  <Icon name="check-circle" className="h-4 w-4" />
                  <span>{busyAction === 'compare' ? 'Comparando…' : 'Comparar'}</span>
                </button>

                <button
                  type="button"
                  onClick={handleRandom}
                  className="min-h-[44px] inline-flex items-center gap-1.5 rounded-xl border border-[#eaded6] bg-white px-3.5 text-xs font-semibold text-[#6b2832] hover:bg-[#faf4f2] transition active:scale-98"
                >
                  <Icon name="shuffle" className="h-3.5 w-3.5" />
                  <span>Random</span>
                </button>

                {isChallengeUnrevealed && (
                  <>
                    <button
                      type="button"
                      onClick={() => setChallenge({ revealed: true, hintStrokes: totalStrokes })}
                      className="min-h-[44px] rounded-xl border border-[#6b2832] bg-[#fbf0ec] px-3.5 text-xs font-bold text-[#6b2832] hover:bg-[#f4e2dc] transition active:scale-98"
                    >
                      Completar
                    </button>
                    {totalStrokes > 1 && challenge.hintStrokes < totalStrokes && (
                      <button
                        type="button"
                        onClick={() =>
                          setChallenge((prev) =>
                            prev
                              ? prev.hintStrokes + 1 >= totalStrokes
                                ? { revealed: true, hintStrokes: totalStrokes }
                                : { ...prev, hintStrokes: prev.hintStrokes + 1 }
                              : null
                          )
                        }
                        className="min-h-[44px] rounded-xl border border-[#eaded6] bg-white px-3 text-xs font-semibold text-[#2d1c1e] hover:bg-[#faf4f2] transition active:scale-98"
                      >
                        +1 trazo
                      </button>
                    )}
                  </>
                )}

                {isFocusMode && (
                  <button
                    type="button"
                    onClick={() => {
                      setChallenge(null);
                      setRightPanel('deck');
                    }}
                    className="min-h-[44px] rounded-xl border border-[#eaded6] bg-white px-3.5 text-xs font-semibold text-[#2d1c1e] hover:bg-[#faf4f2] transition active:scale-98"
                  >
                    Silabario
                  </button>
                )}

                {hasGrid && (
                  <>
                    <button
                      type="button"
                      onClick={handleNextCell}
                      className="min-h-[44px] rounded-xl border border-[#eaded6] bg-white px-3.5 text-xs font-semibold text-[#2d1c1e] hover:bg-[#faf4f2] transition active:scale-98"
                    >
                      Sig. cuadro
                    </button>
                    <button
                      type="button"
                      onClick={handleFindInkCell}
                      className="min-h-[44px] rounded-xl border border-[#eaded6] bg-white px-3.5 text-xs font-semibold text-[#2d1c1e] hover:bg-[#faf4f2] transition active:scale-98"
                    >
                      Buscar trazo
                    </button>
                  </>
                )}

                {(view === 'paper' || view === 'ink') && !isChallengeUnrevealed && (
                  <button
                    type="button"
                    onClick={() => setShowGhostOnPaper((v) => !v)}
                    className="min-h-[44px] rounded-xl border border-[#eaded6] bg-white px-3.5 text-xs font-semibold text-[#2d1c1e] hover:bg-[#faf4f2] transition active:scale-98"
                  >
                    {showGhostOnPaper ? 'Ocultar guía' : 'Ver guía'}
                  </button>
                )}

                <button
                  type="button"
                  onClick={handleStopCamera}
                  className="min-h-[44px] rounded-xl px-3 text-xs font-semibold text-rose-700 hover:bg-rose-50 transition active:scale-98"
                >
                  Apagar
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => void handleStartCamera()}
                  disabled={!isSupported || busyAction !== null}
                  className={[
                    'min-h-[44px] inline-flex items-center justify-center gap-2 rounded-xl px-5 text-xs sm:text-sm font-bold text-white active:scale-98 disabled:opacity-50',
                    isKatakana ? 'btn-game-asagi' : 'btn-game-primary',
                  ].join(' ')}
                >
                  <Icon name="camera" className="h-4 w-4" />
                  <span>{busyAction === 'start' ? 'Iniciando…' : 'Activar cámara'}</span>
                </button>

                <button
                  type="button"
                  onClick={handleRandom}
                  className="min-h-[44px] inline-flex items-center gap-1.5 rounded-xl border border-[#eaded6] bg-white px-3.5 text-xs font-semibold text-[#6b2832] hover:bg-[#faf4f2] transition active:scale-98"
                >
                  <Icon name="shuffle" className="h-3.5 w-3.5" />
                  <span>Random</span>
                </button>
              </>
            )}
          </div>

          {/* Stroke pills & Shodo Tome/Hane/Harai micro-legend */}
          <div className="space-y-2 border-t border-[#eaded6] pt-3">
            <div className="flex flex-wrap items-center gap-1.5">
              {visibleStrokes.map((stroke, idx) => {
                const ending = ENDING_INFO[stroke.ending];
                const isSelected = focusedStroke === idx;
                const hideTag = partialFirstStroke && idx === 0;
                return (
                  <button
                    key={`${activeKana.char}-st-${idx}`}
                    type="button"
                    onClick={() => {
                      setFocusedEnding(null);
                      if (focusedStroke === idx) {
                        setFocusedStroke(null);
                      } else {
                        setFocusedStroke(idx);
                        if (inputSource === 'canvas') setAnimNonce((n) => n + 1);
                      }
                    }}
                    className={[
                      'min-h-[34px] inline-flex items-center gap-1.5 rounded-xl border px-2.5 text-xs font-semibold transition-all active:scale-95',
                      isSelected
                        ? 'border-[#6b2832] bg-[#6b2832] text-white'
                        : 'border-[#eaded6] bg-white text-[#2d1c1e] hover:border-[#dfc3be]',
                    ].join(' ')}
                  >
                    <span>{idx + 1}</span>
                    {mode === 'shodo' && !hideTag && (
                      <span
                        className="font-jp text-[11px]"
                        style={{ color: isSelected ? '#ffffff' : ending.color }}
                      >
                        {ending.jp}
                      </span>
                    )}
                  </button>
                );
              })}
              {isChallengeUnrevealed && totalStrokes > visibleGuideCount && (
                <span className="text-xs font-medium text-[#2d1c1e]/50 pl-1">
                  +{totalStrokes - visibleGuideCount} ocultos
                </span>
              )}
            </div>

            {mode === 'shodo' && (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  {(['tome', 'hane', 'harai'] as StrokeEnding[]).map((key) => {
                    const info = ENDING_INFO[key];
                    const active = focusedEnding === key;
                    return (
                      <button
                        key={key}
                        type="button"
                        onClick={() => {
                          setFocusedStroke(null);
                          setFocusedEnding((prev) => (prev === key ? null : key));
                        }}
                        className={[
                          'min-h-[32px] inline-flex items-center gap-1.5 rounded-lg border px-2.5 text-[11px] font-semibold transition-all',
                          active
                            ? 'border-[#6b2832]/40 bg-[#fbf0ec] text-[#2d1c1e]'
                            : 'border-transparent bg-transparent text-[#2d1c1e]/70 hover:border-[#eaded6] hover:bg-white',
                        ].join(' ')}
                      >
                        <span
                          className="h-2 w-2 rounded-full shrink-0"
                          style={{ backgroundColor: info.color }}
                          aria-hidden="true"
                        />
                        <span className="font-jp font-bold text-[#2d1c1e]">{info.jp}</span>
                        <span className="text-[#2d1c1e]/55">
                          {info.romaji} · {info.es}
                        </span>
                      </button>
                    );
                  })}
                </div>

                <button
                  type="button"
                  onClick={() => setShowEndings((v) => !v)}
                  className="text-[11px] font-semibold text-[#6b2832]/75 hover:underline underline-offset-2"
                >
                  Marcas: {showEndings ? 'Sí' : 'No'}
                </button>
              </div>
            )}

            {mode === 'shodo' && focusedEnding && (
              <p className="rounded-xl border-l-2 border-[#6b2832] bg-[#fbf0ec]/70 px-3 py-2 text-xs text-[#2d1c1e]/85">
                <strong className="font-jp text-[#6b2832]">
                  {ENDING_INFO[focusedEnding].jp} ({ENDING_INFO[focusedEnding].romaji})
                </strong>
                {' — '}
                {ENDING_INFO[focusedEnding].cue}.
              </p>
            )}
          </div>

          {camError && (
            <p className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-medium text-rose-800">
              {camError}
            </p>
          )}
          {statusNote && !camError && (
            <p className="rounded-xl border border-[#eaded6] bg-white/80 px-3.5 py-2 text-xs text-[#2d1c1e]/75">
              {statusNote}
            </p>
          )}
        </section>

        {/* RIGHT COLUMN: Side-by-side Result (zero scroll), Calibration (Camera only), or Syllabary */}
        {showRightColumn && (
          <aside className="lg:col-span-5 lg:sticky lg:top-4 space-y-4 min-w-0">
            {!isFocusMode && (
              <div className="flex flex-wrap items-center gap-1 border-b border-[#eaded6] pb-2" role="tablist">
                {compareResult && (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={rightPanel === 'result'}
                    onClick={() => setRightPanel('result')}
                    className={[
                      'min-h-[40px] inline-flex items-center gap-1.5 rounded-xl px-3 text-xs font-bold transition-all active:scale-98',
                      rightPanel === 'result'
                        ? 'bg-[#6b2832] text-white shadow-2xs'
                        : 'bg-[#fbf0ec] text-[#6b2832] hover:bg-[#f4e2dc]',
                    ].join(' ')}
                  >
                    <Icon name="check-circle" className="h-3.5 w-3.5" />
                    <span>Resultado · {compareResult.score}%</span>
                  </button>
                )}
                {inputSource === 'camera' && (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={rightPanel === 'calibrate'}
                    onClick={() => setRightPanel('calibrate')}
                    className={[
                      'min-h-[40px] inline-flex items-center gap-1.5 rounded-xl px-3 text-xs font-bold transition-all active:scale-98',
                      rightPanel === 'calibrate'
                        ? 'bg-[#fbf0ec] text-[#6b2832]'
                        : 'text-[#2d1c1e]/65 hover:text-[#6b2832]',
                    ].join(' ')}
                  >
                    <Icon name="sliders" className="h-3.5 w-3.5" />
                    <span>Calibrar</span>
                  </button>
                )}
                <button
                  type="button"
                  role="tab"
                  aria-selected={rightPanel === 'deck'}
                  onClick={() => setRightPanel('deck')}
                  className={[
                    'min-h-[40px] inline-flex items-center gap-1.5 rounded-xl px-3 text-xs font-bold transition-all active:scale-98',
                    rightPanel === 'deck'
                      ? 'bg-[#fbf0ec] text-[#6b2832]'
                      : 'text-[#2d1c1e]/65 hover:text-[#6b2832]',
                  ].join(' ')}
                >
                  <Icon name="book-open" className="h-3.5 w-3.5" />
                  <span>Silabario ({activePool.length})</span>
                </button>
              </div>
            )}

            {(isFocusMode || rightPanel === 'result') && compareResult ? (
              <div
                className="bg-washi rounded-2xl border border-[#eaded6] p-4 shadow-sm space-y-3.5 animate-fadeIn"
                aria-live="polite"
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <span className="text-[10px] font-bold uppercase tracking-wider text-[#6b2832]/65">
                      Comparación · {activeKana.char} ({activeKana.romaji})
                    </span>
                    <div className="flex items-baseline gap-2 mt-0.5">
                      <span
                        className={[
                          'text-3xl font-extrabold leading-none',
                          compareResult.score >= 80
                            ? 'text-emerald-700'
                            : compareResult.score >= 55
                              ? 'text-[#6b2832]'
                              : 'text-amber-700',
                        ].join(' ')}
                      >
                        {compareResult.score}%
                      </span>
                      <span className="text-xs font-medium text-[#2d1c1e]/65">
                        {mode === 'shodo' ? 'Shodō' : 'Normal'}
                      </span>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => {
                      setCompareResult(null);
                      if (!isFocusMode) setRightPanel('deck');
                    }}
                    className="flex h-8 w-8 items-center justify-center rounded-lg text-[#2d1c1e]/55 hover:bg-[#faf4f2] hover:text-[#6b2832] transition"
                    aria-label="Cerrar comparación"
                    title="Cerrar resultado"
                  >
                    ✕
                  </button>
                </div>

                <div className="grid grid-cols-3 gap-2 rounded-xl border border-[#f0e4de] bg-white/80 px-3 py-2 text-center">
                  <div>
                    <div className="text-[10px] font-bold uppercase tracking-wider text-[#2d1c1e]/50">
                      Precisión
                    </div>
                    <div className="text-sm font-extrabold text-[#2d1c1e]">
                      {compareResult.precision}%
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] font-bold uppercase tracking-wider text-[#2d1c1e]/50">
                      Cobertura
                    </div>
                    <div className="text-sm font-extrabold text-[#2d1c1e]">
                      {compareResult.coverage}%
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] font-bold uppercase tracking-wider text-[#2d1c1e]/50">
                      Encuadre
                    </div>
                    <div className="text-sm font-extrabold text-[#2d1c1e]">
                      {compareResult.balance}%
                    </div>
                  </div>
                </div>

                <p className="text-xs font-medium text-[#2d1c1e]/85 leading-relaxed">
                  {compareResult.feedback}
                </p>

                <div className="flex items-center justify-between gap-2">
                  <div className="inline-flex rounded-xl border border-[#eaded6] bg-white p-0.5">
                    <button
                      type="button"
                      onClick={() => setResultTab('overlay')}
                      className={[
                        'min-h-[32px] rounded-lg px-2.5 text-xs font-semibold transition',
                        resultTab === 'overlay'
                          ? 'bg-[#6b2832] text-white'
                          : 'text-[#2d1c1e]/65 hover:text-[#6b2832]',
                      ].join(' ')}
                    >
                      Diferencias
                    </button>
                    <button
                      type="button"
                      onClick={() => setResultTab('ink')}
                      className={[
                        'min-h-[32px] rounded-lg px-2.5 text-xs font-semibold transition',
                        resultTab === 'ink'
                          ? 'bg-[#6b2832] text-white'
                          : 'text-[#2d1c1e]/65 hover:text-[#6b2832]',
                      ].join(' ')}
                    >
                      Tinta vista
                    </button>
                  </div>

                  <button
                    type="button"
                    onClick={() => void handleCompare()}
                    disabled={busyAction !== null}
                    className="min-h-[32px] rounded-lg px-2.5 text-xs font-semibold text-[#6b2832] hover:bg-[#fbf0ec] transition"
                  >
                    Re-evaluar
                  </button>
                </div>

                <div className="flex flex-col items-center gap-2">
                  <img
                    src={
                      resultTab === 'overlay'
                        ? compareResult.overlayDataUrl
                        : compareResult.inkPreviewDataUrl
                    }
                    alt="Resultado de comparación de trazos"
                    className="w-full max-w-[300px] aspect-square rounded-xl border border-[#eaded6]"
                  />
                  {resultTab === 'overlay' && (
                    <div className="flex flex-wrap items-center justify-center gap-3.5 text-[11px] font-semibold text-[#2d1c1e]/70">
                      <span className="inline-flex items-center gap-1.5">
                        <i className="h-2.5 w-2.5 rounded-xs bg-[#15803d]" /> Acierto
                      </span>
                      <span className="inline-flex items-center gap-1.5">
                        <i className="h-2.5 w-2.5 rounded-xs bg-[#9e3444]" /> Falta / modelo
                      </span>
                      <span className="inline-flex items-center gap-1.5">
                        <i className="h-2.5 w-2.5 rounded-xs bg-[#c98a2c]" /> Desviado
                      </span>
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2 border-t border-[#f0e4de] pt-3">
                  {isFocusMode ? (
                    <>
                      <button
                        type="button"
                        onClick={handleRandom}
                        className={[
                          'min-h-[42px] flex-1 inline-flex items-center justify-center gap-1.5 rounded-xl px-4 text-xs font-bold text-white active:scale-98',
                          isKatakana ? 'btn-game-asagi' : 'btn-game-primary',
                        ].join(' ')}
                      >
                        <Icon name="shuffle" className="h-3.5 w-3.5" />
                        <span>Siguiente Random</span>
                      </button>
                      {inputSource === 'camera' && hasGrid && (
                        <button
                          type="button"
                          onClick={handleNextCell}
                          className="min-h-[42px] rounded-xl border border-[#eaded6] bg-white px-3 text-xs font-semibold text-[#2d1c1e] hover:bg-[#faf4f2] transition active:scale-98"
                        >
                          Sig. cuadro
                        </button>
                      )}
                    </>
                  ) : (
                    <>
                      {inputSource === 'canvas' ? (
                        <button
                          type="button"
                          onClick={() => {
                            clearDrawingCanvas();
                            setCompareResult(null);
                            setRightPanel('deck');
                          }}
                          className="min-h-[40px] flex-1 rounded-xl border border-[#eaded6] bg-white px-3 text-xs font-semibold text-[#2d1c1e] hover:bg-[#faf4f2] transition active:scale-98"
                        >
                          Limpiar y repetir
                        </button>
                      ) : (
                        hasGrid && (
                          <button
                            type="button"
                            onClick={handleNextCell}
                            className="min-h-[40px] flex-1 rounded-xl border border-[#eaded6] bg-white px-3 text-xs font-semibold text-[#2d1c1e] hover:bg-[#faf4f2] transition active:scale-98"
                          >
                            Sig. cuadro
                          </button>
                        )
                      )}
                      <button
                        type="button"
                        onClick={() => setRightPanel('deck')}
                        className="min-h-[40px] flex-1 rounded-xl border border-[#eaded6] bg-white px-3 text-xs font-semibold text-[#6b2832] hover:bg-[#fbf0ec] transition active:scale-98"
                      >
                        Elegir otro kana
                      </button>
                    </>
                  )}
                </div>
              </div>
            ) : inputSource === 'camera' && rightPanel === 'calibrate' ? (
              <div className="bg-washi rounded-2xl border border-[#eaded6] p-4 space-y-4 shadow-2xs">
                {devices.length > 1 && (
                  <div className="space-y-2 border-b border-[#f0e4de] pb-3">
                    <span className="text-[10px] font-bold uppercase tracking-wider text-[#6b2832]/70">
                      Cámara detectada
                    </span>
                    <select
                      value={selectedDeviceId}
                      onChange={(e) => {
                        const nextId = e.target.value;
                        setSelectedDeviceId(nextId);
                        if (camActive) {
                          void startCamera({
                            deviceId: nextId,
                            autofocus: config.autofocus,
                            focus: config.focus,
                            autoExposure: config.autoExposure,
                            exposureTime: config.exposureTime,
                          });
                        }
                      }}
                      className="min-h-[40px] w-full rounded-xl border border-[#eaded6] bg-white px-3 text-xs font-medium text-[#2d1c1e] focus:border-[#6b2832] focus:outline-none"
                    >
                      {devices.map((d) => (
                        <option key={d.deviceId} value={d.deviceId}>
                          {d.label}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                <div className="space-y-2.5 border-b border-[#f0e4de] pb-3.5">
                  <span className="text-[10px] font-bold uppercase tracking-wider text-[#6b2832]/70">
                    1 · Orientación y ángulo
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {[0, 90, 180, 270].map((deg) => (
                      <button
                        key={deg}
                        type="button"
                        onClick={() => updateConfig({ rotation: deg })}
                        className={[
                          'min-h-[36px] rounded-xl border px-2.5 text-xs font-semibold transition active:scale-95',
                          config.rotation === deg
                            ? 'border-[#6b2832] bg-[#fbf0ec] text-[#6b2832]'
                            : 'border-[#eaded6] bg-white text-[#2d1c1e]/75 hover:border-[#dfc3be]',
                        ].join(' ')}
                      >
                        {deg}°
                      </button>
                    ))}
                    <button
                      type="button"
                      onClick={() => updateConfig({ flipH: !config.flipH })}
                      className={[
                        'min-h-[36px] rounded-xl border px-2.5 text-xs font-semibold transition active:scale-95',
                        config.flipH
                          ? 'border-[#6b2832] bg-[#fbf0ec] text-[#6b2832]'
                          : 'border-[#eaded6] bg-white text-[#2d1c1e]/75 hover:border-[#dfc3be]',
                      ].join(' ')}
                    >
                      Espejo H
                    </button>
                    <button
                      type="button"
                      onClick={() => updateConfig({ flipV: !config.flipV })}
                      className={[
                        'min-h-[36px] rounded-xl border px-2.5 text-xs font-semibold transition active:scale-95',
                        config.flipV
                          ? 'border-[#6b2832] bg-[#fbf0ec] text-[#6b2832]'
                          : 'border-[#eaded6] bg-white text-[#2d1c1e]/75 hover:border-[#dfc3be]',
                      ].join(' ')}
                    >
                      Voltear V
                    </button>
                  </div>

                  <label className="block space-y-1 text-xs text-[#2d1c1e]/80">
                    <div className="flex items-center justify-between">
                      <span>
                        Ángulo fino:{' '}
                        <strong>
                          {config.fineAngle > 0 ? `+${config.fineAngle}°` : `${config.fineAngle}°`}
                        </strong>
                      </span>
                      {config.fineAngle !== 0 && (
                        <button
                          type="button"
                          onClick={() => updateConfig({ fineAngle: 0 })}
                          className="text-[11px] font-semibold text-[#6b2832] hover:underline"
                        >
                          0°
                        </button>
                      )}
                    </div>
                    <input
                      type="range"
                      min={-45}
                      max={45}
                      step={1}
                      value={config.fineAngle}
                      onChange={(e) => updateConfig({ fineAngle: Number(e.target.value) })}
                      className="w-full accent-[#6b2832]"
                    />
                  </label>
                </div>

                <div className="space-y-2.5 border-b border-[#f0e4de] pb-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[10px] font-bold uppercase tracking-wider text-[#6b2832]/70">
                      2 · Enfoque y nitidez
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleFocusSweep()}
                      disabled={!camActive || !capabilities.supportsManualFocus || busyAction !== null}
                      className="min-h-[34px] rounded-xl border border-[#6b2832] bg-[#fbf0ec] px-2.5 text-[11px] font-bold text-[#6b2832] hover:bg-[#f4e2dc] disabled:opacity-40 transition active:scale-98"
                    >
                      {busyAction === 'focus' ? 'Barriendo…' : 'Auto-enfocar óptimo'}
                    </button>
                  </div>

                  {camActive && !capabilities.supportsManualFocus ? (
                    <p className="text-[11px] text-[#2d1c1e]/60">
                      Tu cámara o navegador no expone enfoque manual UVC (usa Brave/Chrome/Edge con C920 para bloquear lente).
                    </p>
                  ) : (
                    <>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => updateConfig({ autofocus: false })}
                          className={[
                            'min-h-[34px] rounded-xl border px-3 text-xs font-semibold transition',
                            !config.autofocus
                              ? 'border-[#6b2832] bg-[#fbf0ec] text-[#6b2832]'
                              : 'border-[#eaded6] bg-white text-[#2d1c1e]/70',
                          ].join(' ')}
                        >
                          Manual (fijo)
                        </button>
                        <button
                          type="button"
                          onClick={() => updateConfig({ autofocus: true })}
                          className={[
                            'min-h-[34px] rounded-xl border px-3 text-xs font-semibold transition',
                            config.autofocus
                              ? 'border-[#6b2832] bg-[#fbf0ec] text-[#6b2832]'
                              : 'border-[#eaded6] bg-white text-[#2d1c1e]/70',
                          ].join(' ')}
                        >
                          Automático
                        </button>
                      </div>

                      {!config.autofocus && (
                        <div className="space-y-1 text-xs text-[#2d1c1e]/80">
                          <div className="flex items-center justify-between gap-2">
                            <span>
                              Enfoque lente: <strong>{config.focus}</strong>{' '}
                              <span className="text-[#2d1c1e]/45">(monitor ≈ 5–20)</span>
                            </span>
                            <div className="flex items-center gap-1">
                              <button
                                type="button"
                                onClick={() =>
                                  updateConfig({
                                    focus: Math.max(
                                      capabilities.focusMin,
                                      config.focus - capabilities.focusStep
                                    ),
                                  })
                                }
                                className="min-h-[30px] rounded-lg border border-[#eaded6] bg-white px-2 text-xs font-bold hover:border-[#6b2832]"
                              >
                                −{capabilities.focusStep}
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  updateConfig({
                                    focus: Math.min(
                                      capabilities.focusMax,
                                      config.focus + capabilities.focusStep
                                    ),
                                  })
                                }
                                className="min-h-[30px] rounded-lg border border-[#eaded6] bg-white px-2 text-xs font-bold hover:border-[#6b2832]"
                              >
                                +{capabilities.focusStep}
                              </button>
                            </div>
                          </div>
                          <input
                            type="range"
                            min={capabilities.focusMin}
                            max={capabilities.focusMax}
                            step={capabilities.focusStep}
                            value={config.focus}
                            onChange={(e) => updateConfig({ focus: Number(e.target.value) }, true)}
                            className="w-full accent-[#6b2832]"
                          />
                        </div>
                      )}
                    </>
                  )}

                  <label className="block space-y-1 text-xs text-[#2d1c1e]/80">
                    <span>
                      Realce de nitidez: <strong>{config.sharpen}%</strong>
                    </span>
                    <input
                      type="range"
                      min={0}
                      max={100}
                      step={5}
                      value={config.sharpen}
                      onChange={(e) => updateConfig({ sharpen: Number(e.target.value) })}
                      className="w-full accent-[#6b2832]"
                    />
                  </label>
                </div>

                <div className="space-y-2.5 border-b border-[#f0e4de] pb-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[10px] font-bold uppercase tracking-wider text-[#6b2832]/70">
                      3 · Tapete y tinta
                    </span>
                    <button
                      type="button"
                      onClick={() => updateConfig({ ignoreRed: !config.ignoreRed })}
                      className={[
                        'min-h-[32px] rounded-xl border px-2.5 text-[11px] font-bold transition',
                        config.ignoreRed
                          ? 'border-[#6b2832] bg-[#fbf0ec] text-[#6b2832]'
                          : 'border-[#eaded6] bg-white text-[#2d1c1e]/70',
                      ].join(' ')}
                    >
                      Ignorar rojo: {config.ignoreRed ? 'Sí' : 'No'}
                    </button>
                  </div>

                  {(!camActive || capabilities.supportsManualExposure) && (
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => updateConfig({ autoExposure: true })}
                        className={[
                          'min-h-[32px] rounded-xl border px-2.5 text-xs font-semibold',
                          config.autoExposure
                            ? 'border-[#6b2832] bg-[#fbf0ec] text-[#6b2832]'
                            : 'border-[#eaded6] bg-white text-[#2d1c1e]/70',
                        ].join(' ')}
                      >
                        Luz Auto
                      </button>
                      <button
                        type="button"
                        onClick={() => updateConfig({ autoExposure: false })}
                        className={[
                          'min-h-[32px] rounded-xl border px-2.5 text-xs font-semibold',
                          !config.autoExposure
                            ? 'border-[#6b2832] bg-[#fbf0ec] text-[#6b2832]'
                            : 'border-[#eaded6] bg-white text-[#2d1c1e]/70',
                        ].join(' ')}
                      >
                        Luz Manual
                      </button>
                    </div>
                  )}

                  {!config.autoExposure && capabilities.supportsManualExposure && (
                    <label className="block space-y-1 text-xs text-[#2d1c1e]/80">
                      <span>
                        Exposición: <strong>{Math.round(config.exposureTime)}</strong>
                      </span>
                      <input
                        type="range"
                        min={capabilities.exposureMin}
                        max={Math.min(1200, capabilities.exposureMax)}
                        step={Math.max(5, Math.round(capabilities.exposureStep))}
                        value={config.exposureTime}
                        onChange={(e) =>
                          updateConfig({ exposureTime: Number(e.target.value) }, true)
                        }
                        className="w-full accent-[#6b2832]"
                      />
                    </label>
                  )}

                  <label className="block space-y-1 text-xs text-[#2d1c1e]/80">
                    <span>
                      Contraste: <strong>{config.contrast.toFixed(2)}×</strong>
                    </span>
                    <input
                      type="range"
                      min={0.8}
                      max={2.0}
                      step={0.05}
                      value={config.contrast}
                      onChange={(e) => updateConfig({ contrast: Number(e.target.value) })}
                      className="w-full accent-[#6b2832]"
                    />
                  </label>

                  <label className="block space-y-1 text-xs text-[#2d1c1e]/80">
                    <span>
                      Sensibilidad de tinta: <strong>{config.inkSensitivity}</strong>
                    </span>
                    <input
                      type="range"
                      min={6}
                      max={44}
                      step={1}
                      value={config.inkSensitivity}
                      onChange={(e) => updateConfig({ inkSensitivity: Number(e.target.value) })}
                      className="w-full accent-[#6b2832]"
                    />
                  </label>
                </div>

                <div className="space-y-2.5">
                  <span className="text-[10px] font-bold uppercase tracking-wider text-[#6b2832]/70">
                    4 · Cuadrícula del tapete
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {[
                      { label: '1×1 Hoja', c: 1, r: 1 },
                      { label: '4×3', c: 4, r: 3 },
                      { label: '6×3 Tapete', c: 6, r: 3 },
                    ].map((preset) => {
                      const active =
                        config.gridCols === preset.c && config.gridRows === preset.r;
                      return (
                        <button
                          key={preset.label}
                          type="button"
                          onClick={() =>
                            updateConfig({
                              gridCols: preset.c,
                              gridRows: preset.r,
                              activeCell: [0, 0],
                            })
                          }
                          className={[
                            'min-h-[34px] rounded-xl border px-2.5 text-xs font-semibold transition',
                            active
                              ? 'border-[#6b2832] bg-[#fbf0ec] text-[#6b2832]'
                              : 'border-[#eaded6] bg-white text-[#2d1c1e]/75',
                          ].join(' ')}
                        >
                          {preset.label}
                        </button>
                      );
                    })}
                  </div>

                  <div className="flex flex-wrap items-center gap-4 text-xs text-[#2d1c1e]/80">
                    <div className="flex items-center gap-1.5">
                      <span>Col</span>
                      <button
                        type="button"
                        onClick={() => updateConfig({ gridCols: Math.max(1, config.gridCols - 1) })}
                        className="h-8 w-8 rounded-lg border border-[#eaded6] bg-white font-bold hover:border-[#6b2832]"
                      >
                        −
                      </button>
                      <strong className="w-4 text-center">{config.gridCols}</strong>
                      <button
                        type="button"
                        onClick={() => updateConfig({ gridCols: Math.min(8, config.gridCols + 1) })}
                        className="h-8 w-8 rounded-lg border border-[#eaded6] bg-white font-bold hover:border-[#6b2832]"
                      >
                        +
                      </button>
                    </div>

                    <div className="flex items-center gap-1.5">
                      <span>Filas</span>
                      <button
                        type="button"
                        onClick={() => updateConfig({ gridRows: Math.max(1, config.gridRows - 1) })}
                        className="h-8 w-8 rounded-lg border border-[#eaded6] bg-white font-bold hover:border-[#6b2832]"
                      >
                        −
                      </button>
                      <strong className="w-4 text-center">{config.gridRows}</strong>
                      <button
                        type="button"
                        onClick={() => updateConfig({ gridRows: Math.min(6, config.gridRows + 1) })}
                        className="h-8 w-8 rounded-lg border border-[#eaded6] bg-white font-bold hover:border-[#6b2832]"
                      >
                        +
                      </button>
                    </div>
                  </div>

                  <div className="flex flex-wrap gap-1.5 pt-1">
                    <button
                      type="button"
                      onClick={handleDetectPaper}
                      disabled={!camActive}
                      className="min-h-[36px] rounded-xl border border-[#eaded6] bg-white px-3 text-xs font-semibold text-[#2d1c1e] hover:border-[#6b2832] disabled:opacity-40 transition"
                    >
                      Detectar tapete
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setView('desk');
                        updateConfig({ corners: DEFAULT_CORNERS });
                      }}
                      className="min-h-[36px] rounded-xl border border-[#eaded6] bg-white px-3 text-xs font-semibold text-[#2d1c1e] hover:border-[#6b2832] transition"
                    >
                      Reiniciar esquinas
                    </button>
                  </div>
                </div>
              </div>
            ) : (
              <div className="bg-washi rounded-2xl border border-[#eaded6] p-3.5 sm:p-4 shadow-2xs">
                <KanaSyllabaryDeck
                  script={script}
                  group={group}
                  rowFilter={rowFilter}
                  activeChar={activeKana.char}
                  hideActiveSelection={isChallengeUnrevealed}
                  practicedChars={practicedChars}
                  poolCount={activePool.length}
                  onGroupChange={handleGroupChange}
                  onRowFilterChange={handleRowFilterChange}
                  onSelectKana={handleSelectKana}
                />
              </div>
            )}
          </aside>
        )}
      </div>
    </div>
  );
}
