import { useCallback, useEffect, useRef, useState } from 'react';

export interface CameraDeviceOption {
  deviceId: string;
  label: string;
}

export interface CameraHardwareCapabilities {
  supportsManualFocus: boolean;
  focusMin: number;
  focusMax: number;
  focusStep: number;
  supportsManualExposure: boolean;
  exposureMin: number;
  exposureMax: number;
  exposureStep: number;
  deviceLabel: string;
}

interface ExtendedCapabilities extends MediaTrackCapabilities {
  focusMode?: string[];
  focusDistance?: { min: number; max: number; step?: number };
  exposureMode?: string[];
  exposureTime?: { min: number; max: number; step?: number };
}

interface ExtendedConstraint {
  focusMode?: 'continuous' | 'manual';
  focusDistance?: number;
  exposureMode?: 'continuous' | 'manual';
  exposureTime?: number;
}

const EMPTY_CAPS: CameraHardwareCapabilities = {
  supportsManualFocus: false,
  focusMin: 0,
  focusMax: 250,
  focusStep: 5,
  supportsManualExposure: false,
  exposureMin: 5,
  exposureMax: 2500,
  exposureStep: 5,
  deviceLabel: '',
};

function pickPreferredDevice(devices: CameraDeviceOption[]): string {
  if (devices.length === 0) return '';
  const c920 = devices.find((d) => /c920|logitech/i.test(d.label));
  if (c920) return c920.deviceId;
  const physical = devices.find((d) => !/obs|virtual|snap|manycam/i.test(d.label));
  return physical ? physical.deviceId : devices[0].deviceId;
}

export function useCameraStream() {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const trackRef = useRef<MediaStreamTrack | null>(null);

  const [isSupported] = useState<boolean>(
    () => typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia)
  );
  const [active, setActive] = useState<boolean>(false);
  const [devices, setDevices] = useState<CameraDeviceOption[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>('');
  const [capabilities, setCapabilities] = useState<CameraHardwareCapabilities>(EMPTY_CAPS);
  const [error, setError] = useState<string | null>(null);

  const refreshDevices = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    try {
      const list = await navigator.mediaDevices.enumerateDevices();
      const videoInputs: CameraDeviceOption[] = list
        .filter((d) => d.kind === 'videoinput')
        .map((d, idx) => ({
          deviceId: d.deviceId,
          label: d.label || `Cámara ${idx + 1}`,
        }));
      setDevices(videoInputs);
      setSelectedDeviceId((prev) => {
        if (prev && videoInputs.some((d) => d.deviceId === prev)) return prev;
        return pickPreferredDevice(videoInputs);
      });
      return videoInputs;
    } catch {
      return [];
    }
  }, []);

  useEffect(() => {
    if (isSupported) {
      void refreshDevices();
    }
  }, [isSupported, refreshDevices]);

  const stopCamera = useCallback(() => {
    if (streamRef.current) {
      for (const t of streamRef.current.getTracks()) {
        t.stop();
      }
      streamRef.current = null;
    }
    trackRef.current = null;
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setActive(false);
  }, []);

  useEffect(() => {
    return () => {
      stopCamera();
    };
  }, [stopCamera]);

  const applyHardwareControls = useCallback(
    async (opts: {
      autofocus?: boolean;
      focus?: number;
      autoExposure?: boolean;
      exposureTime?: number;
    }) => {
      const track = trackRef.current;
      if (!track || !track.applyConstraints) return;
      const caps = (track.getCapabilities?.() ?? {}) as ExtendedCapabilities;
      const adv: ExtendedConstraint = {};

      if (opts.autofocus !== undefined || opts.focus !== undefined) {
        if (caps.focusMode?.includes('manual') && caps.focusDistance) {
          if (opts.autofocus) {
            adv.focusMode = 'continuous';
          } else {
            adv.focusMode = 'manual';
            if (opts.focus !== undefined) {
              const step = caps.focusDistance.step || 5;
              const clamped = Math.min(
                caps.focusDistance.max,
                Math.max(caps.focusDistance.min, Math.round(opts.focus / step) * step)
              );
              adv.focusDistance = clamped;
            }
          }
        }
      }

      if (opts.autoExposure !== undefined || opts.exposureTime !== undefined) {
        if (caps.exposureMode?.includes('manual') && caps.exposureTime) {
          if (opts.autoExposure) {
            adv.exposureMode = 'continuous';
          } else {
            adv.exposureMode = 'manual';
            if (opts.exposureTime !== undefined) {
              adv.exposureTime = Math.min(
                caps.exposureTime.max,
                Math.max(caps.exposureTime.min, opts.exposureTime)
              );
            }
          }
        }
      }

      if (Object.keys(adv).length === 0) return;
      try {
        await track.applyConstraints({ advanced: [adv as MediaTrackConstraintSet] });
      } catch {
        // Silently ignore unsupported browser constraint subsets
      }
    },
    []
  );

  const startCamera = useCallback(
    async (opts: {
      deviceId?: string;
      preferRearCamera?: boolean;
      autofocus: boolean;
      focus: number;
      autoExposure: boolean;
      exposureTime: number;
    }) => {
      if (!isSupported) {
        setError('Tu navegador no permite acceso a la cámara (requiere HTTPS o localhost).');
        return false;
      }

      stopCamera();
      setError(null);

      try {
        let constraints: MediaStreamConstraints;

        if (opts.preferRearCamera) {
          constraints = {
            audio: false,
            video: {
              facingMode: { ideal: 'environment' },
              width: { ideal: 1280 },
              height: { ideal: 720 },
              frameRate: { ideal: 30 },
            },
          };
        } else {
          let targetId = opts.deviceId || selectedDeviceId;
          if (!targetId) {
            const list = await refreshDevices();
            targetId = pickPreferredDevice(list);
          }

          constraints = {
            audio: false,
            video: {
              ...(targetId ? { deviceId: { exact: targetId } } : {}),
              width: { ideal: 1280 },
              height: { ideal: 720 },
              frameRate: { ideal: 30 },
            },
          };
        }

        let stream: MediaStream;
        try {
          stream = await navigator.mediaDevices.getUserMedia(constraints);
        } catch {
          // Fallback without exact deviceId if previously stored device was unplugged
          stream = await navigator.mediaDevices.getUserMedia({
            audio: false,
            video: { width: { ideal: 1280 }, height: { ideal: 720 } },
          });
        }

        const track = stream.getVideoTracks()[0];
        if (!track) {
          throw new Error('No se encontró pista de video activa.');
        }

        streamRef.current = stream;
        trackRef.current = track;

        // Refresh device labels now that permission is granted
        const updatedList = await refreshDevices();
        const activeId = track.getSettings?.().deviceId;
        if (activeId && updatedList.some((d) => d.deviceId === activeId)) {
          setSelectedDeviceId(activeId);
        }

        // Attach to hidden/backing video element and await real dimensions
        const video = videoRef.current;
        if (video) {
          video.srcObject = stream;
          await video.play();
        }

        const rawCaps = (track.getCapabilities?.() ?? {}) as ExtendedCapabilities;
        const parsedCaps: CameraHardwareCapabilities = {
          supportsManualFocus: Boolean(
            rawCaps.focusMode?.includes('manual') && rawCaps.focusDistance
          ),
          focusMin: rawCaps.focusDistance?.min ?? 0,
          focusMax: rawCaps.focusDistance?.max ?? 250,
          focusStep: rawCaps.focusDistance?.step ?? 5,
          supportsManualExposure: Boolean(
            rawCaps.exposureMode?.includes('manual') && rawCaps.exposureTime
          ),
          exposureMin: rawCaps.exposureTime?.min ?? 5,
          exposureMax: rawCaps.exposureTime?.max ?? 2500,
          exposureStep: rawCaps.exposureTime?.step ?? 5,
          deviceLabel: track.label || 'Cámara web',
        };
        setCapabilities(parsedCaps);

        // Apply initial manual focus / exposure controls cleanly
        await applyHardwareControls({
          autofocus: opts.autofocus,
          focus: opts.focus,
          autoExposure: opts.autoExposure,
          exposureTime: opts.exposureTime,
        });

        setActive(true);
        return true;
      } catch (err) {
        stopCamera();
        const msg =
          err instanceof Error && err.name === 'NotAllowedError'
            ? 'Permiso de cámara denegado. Permite el acceso en tu navegador e inténtalo de nuevo.'
            : err instanceof Error && err.name === 'NotReadableError'
              ? 'La cámara está en uso por otra aplicación. Ciérrala e inténtalo de nuevo.'
              : err instanceof Error
                ? err.message
                : 'No se pudo iniciar la cámara web.';
        setError(msg);
        return false;
      }
    },
    [applyHardwareControls, isSupported, refreshDevices, selectedDeviceId, stopCamera]
  );

  const runFocusSweep = useCallback(
    async (measureOpticalSharpness: () => number) => {
      const track = trackRef.current;
      if (!track || !capabilities.supportsManualFocus) {
        throw new Error(
          'Tu navegador o cámara no expone enfoque manual por hardware (compatible con Brave/Chrome/Edge + C920).'
        );
      }

      const step = Math.max(1, capabilities.focusStep || 5);
      const rawSteps = [0, 5, 10, 15, 20, 25, 30, 35, 45, 55, 70, 90, 115, 145, 175];
      const candidates = Array.from(
        new Set(
          rawSteps
            .map((v) => Math.round(v / step) * step)
            .filter((v) => v >= capabilities.focusMin && v <= capabilities.focusMax)
        )
      );

      let bestFocus = candidates[0] ?? 5;
      let bestSharp = -1;

      const wait = (ms: number) => new Promise((r) => window.setTimeout(r, ms));

      for (const fval of candidates) {
        await applyHardwareControls({ autofocus: false, focus: fval });
        await wait(200);
        const sharp = measureOpticalSharpness();
        if (sharp > bestSharp) {
          bestSharp = sharp;
          bestFocus = fval;
        }
      }

      // Fine refine ±10 around peak
      const fine = [-10, -5, 5, 10]
        .map((delta) => bestFocus + delta)
        .filter(
          (v) =>
            v >= capabilities.focusMin &&
            v <= capabilities.focusMax &&
            !candidates.includes(v)
        );
      for (const fval of fine) {
        await applyHardwareControls({ autofocus: false, focus: fval });
        await wait(200);
        const sharp = measureOpticalSharpness();
        if (sharp > bestSharp) {
          bestSharp = sharp;
          bestFocus = fval;
        }
      }

      await applyHardwareControls({ autofocus: false, focus: bestFocus });
      await wait(160);
      return { bestFocus, bestSharpness: Math.round(bestSharp * 10) / 10 };
    },
    [applyHardwareControls, capabilities]
  );

  return {
    videoRef,
    isSupported,
    active,
    devices,
    selectedDeviceId,
    setSelectedDeviceId,
    capabilities,
    error,
    setError,
    startCamera,
    stopCamera,
    applyHardwareControls,
    runFocusSweep,
  };
}
