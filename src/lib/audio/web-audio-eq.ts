import {
  EQUALIZER_BANDS,
  dbToLinearGain,
  sanitizeEqualizerConfig,
  type EqualizerBandId,
  type EqualizerConfig,
} from "@/lib/domain/equalizer";

export interface WebAudioEqController {
  applyConfig: (config: EqualizerConfig) => void;
  resume: () => Promise<void>;
}

const controllersByElement = new WeakMap<HTMLMediaElement, WebAudioEqController>();

function resolveAudioContextCtor(): typeof AudioContext | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  return win.AudioContext || win.webkitAudioContext || null;
}

/**
 * Lazily attaches a 6-band Web Audio API BiquadFilter chain + dB preamp GainNode + protective
 * DynamicsCompressorNode limiter to an HTMLMediaElement (cached per element via WeakMap).
 */
export function attachWebAudioEqualizer(
  mediaEl: HTMLMediaElement | null | undefined,
): WebAudioEqController | null {
  if (!mediaEl) return null;

  const existing = controllersByElement.get(mediaEl);
  if (existing) return existing;

  const AudioCtx = resolveAudioContextCtor();
  if (!AudioCtx) return null;

  try {
    const ctx = new AudioCtx();
    const source = ctx.createMediaElementSource(mediaEl);
    const preampGain = ctx.createGain();
    const filters = new Map<EqualizerBandId, BiquadFilterNode>();

    let tail: AudioNode = preampGain;
    source.connect(preampGain);

    for (const spec of EQUALIZER_BANDS) {
      const filter = ctx.createBiquadFilter();
      filter.type = spec.type;
      filter.frequency.value = spec.frequency;
      filter.Q.value = spec.q;
      filter.gain.value = 0;
      tail.connect(filter);
      tail = filter;
      filters.set(spec.id, filter);
    }

    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -1;
    limiter.knee.value = 6;
    limiter.ratio.value = 12;
    limiter.attack.value = 0.003;
    limiter.release.value = 0.15;

    tail.connect(limiter);
    limiter.connect(ctx.destination);

    const setParamSmooth = (param: AudioParam, value: number) => {
      const now = ctx.currentTime;
      if (typeof param.setTargetAtTime === "function") {
        param.setTargetAtTime(value, now, 0.015);
      } else {
        param.value = value;
      }
    };

    const controller: WebAudioEqController = {
      applyConfig(rawConfig: EqualizerConfig) {
        const safe = sanitizeEqualizerConfig(rawConfig);
        if (!safe.enabled) {
          setParamSmooth(preampGain.gain, 1);
          for (const spec of EQUALIZER_BANDS) {
            const filter = filters.get(spec.id);
            if (filter) setParamSmooth(filter.gain, 0);
          }
          setParamSmooth(limiter.threshold, 0);
          setParamSmooth(limiter.ratio, 1);
          return;
        }

        setParamSmooth(preampGain.gain, dbToLinearGain(safe.preampDb));
        for (const spec of EQUALIZER_BANDS) {
          const filter = filters.get(spec.id);
          if (filter) setParamSmooth(filter.gain, safe.bands[spec.id]);
        }
        setParamSmooth(limiter.threshold, safe.limiterEnabled ? -1 : 0);
        setParamSmooth(limiter.ratio, safe.limiterEnabled ? 12 : 1);
      },
      async resume() {
        if (ctx.state === "suspended" && typeof ctx.resume === "function") {
          try {
            await ctx.resume();
          } catch {
            // Non-blocking
          }
        }
      },
    };

    controllersByElement.set(mediaEl, controller);
    return controller;
  } catch {
    return null;
  }
}
