/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const EQUALIZER_BAND_SPECS = [
  { id: "60", frequency: 60, type: "lowshelf", q: 0.7 },
  { id: "170", frequency: 170, type: "peaking", q: 1.1 },
  { id: "400", frequency: 400, type: "peaking", q: 1.1 },
  { id: "1000", frequency: 1000, type: "peaking", q: 1.1 },
  { id: "3500", frequency: 3500, type: "peaking", q: 1.1 },
  { id: "10000", frequency: 10000, type: "highshelf", q: 0.7 },
];

const DEFAULT_EQ_CONFIG = {
  enabled: false,
  preampDb: 0,
  bands: {
    "60": 0,
    "170": 0,
    "400": 0,
    "1000": 0,
    "3500": 0,
    "10000": 0,
  },
  limiterEnabled: true,
  preset: "flat",
  boostDisclaimerAccepted: false,
  boostDisclaimerAcceptedAt: null,
};

function clampNumber(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(max, Math.max(min, n));
}

function roundHalf(value) {
  return Math.round(value * 2) / 2;
}

/**
 * Normalizes EQ payloads in Electron main, enforcing the +6 dB cap unless the
 * speaker-damage liability disclaimer was explicitly accepted.
 */
function sanitizeDesktopEqConfig(raw) {
  const obj = raw && typeof raw === "object" ? raw : {};
  const boostDisclaimerAccepted = obj.boostDisclaimerAccepted === true;
  const maxPreamp = boostDisclaimerAccepted ? 18 : 6;
  const rawBands = obj.bands && typeof obj.bands === "object" ? obj.bands : {};

  const bands = {};
  for (const spec of EQUALIZER_BAND_SPECS) {
    bands[spec.id] = roundHalf(clampNumber(rawBands[spec.id] ?? 0, -12, 12));
  }

  return {
    enabled: Boolean(obj.enabled),
    preampDb: roundHalf(clampNumber(obj.preampDb ?? 0, -12, maxPreamp)),
    bands,
    limiterEnabled: obj.limiterEnabled === undefined ? true : Boolean(obj.limiterEnabled),
    preset: typeof obj.preset === "string" ? obj.preset : "flat",
    boostDisclaimerAccepted,
    boostDisclaimerAcceptedAt:
      boostDisclaimerAccepted && typeof obj.boostDisclaimerAcceptedAt === "string"
        ? obj.boostDisclaimerAcceptedAt
        : null,
  };
}

function isYoutubeFrameUrl(urlString) {
  if (typeof urlString !== "string" || !urlString.trim()) return false;
  let parsed;
  try {
    parsed = new URL(urlString.trim());
  } catch {
    return false;
  }
  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  return (
    hostname === "youtube.com" ||
    hostname.endsWith(".youtube.com") ||
    hostname === "youtube-nocookie.com" ||
    hostname.endsWith(".youtube-nocookie.com")
  );
}

/**
 * Generates an idempotent browser snippet injected into YouTube embed iframes to
 * attach a Web Audio API GainNode + 6-band BiquadFilter equalizer + DynamicsCompressorNode
 * limiter to the active <video> element and update parameters smoothly.
 */
function buildYoutubeFrameEqScript(rawConfig) {
  const cfg = sanitizeDesktopEqConfig(rawConfig);
  const serializedCfg = JSON.stringify(cfg);
  const serializedSpecs = JSON.stringify(EQUALIZER_BAND_SPECS);

  return `(() => {
    try {
      const cfg = ${serializedCfg};
      const specs = ${serializedSpecs};
      const KEY = "__PONELEPLAY_YT_EQ__";
      let state = window[KEY];
      if (!state) {
        state = {
          cfg,
          ctx: null,
          sources: new WeakSet(),
          preamp: null,
          filters: {},
          limiter: null,
          observer: null,
          boundVideos: new WeakSet(),
        };
        window[KEY] = state;
      } else {
        state.cfg = cfg;
      }

      const setSmooth = (param, val) => {
        if (!param || !state.ctx) return;
        const now = state.ctx.currentTime;
        if (typeof param.setTargetAtTime === "function") {
          param.setTargetAtTime(val, now, 0.015);
        } else {
          param.value = val;
        }
      };

      const applyParams = () => {
        if (!state.preamp || !state.limiter) return;
        const c = state.cfg || ${serializedCfg};
        if (!c.enabled) {
          setSmooth(state.preamp.gain, 1);
          for (const s of specs) {
            if (state.filters[s.id]) setSmooth(state.filters[s.id].gain, 0);
          }
          setSmooth(state.limiter.threshold, 0);
          setSmooth(state.limiter.ratio, 1);
        } else {
          const linearGain = Math.pow(10, Math.max(-24, Math.min(18, Number(c.preampDb) || 0)) / 20);
          setSmooth(state.preamp.gain, linearGain);
          for (const s of specs) {
            if (state.filters[s.id]) {
              setSmooth(state.filters[s.id].gain, Math.max(-12, Math.min(12, Number(c.bands[s.id]) || 0)));
            }
          }
          setSmooth(state.limiter.threshold, c.limiterEnabled ? -1 : 0);
          setSmooth(state.limiter.ratio, c.limiterEnabled ? 12 : 1);
        }
        if (state.ctx && state.ctx.state === "suspended" && typeof state.ctx.resume === "function") {
          state.ctx.resume().catch(() => {});
        }
      };

      const ensureGraph = (video) => {
        if (!video) return false;
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return false;
        if (!state.ctx) {
          state.ctx = new Ctx();
          state.preamp = state.ctx.createGain();
          let tail = state.preamp;
          for (const s of specs) {
            const f = state.ctx.createBiquadFilter();
            f.type = s.type;
            f.frequency.value = s.frequency;
            f.Q.value = s.q;
            f.gain.value = 0;
            tail.connect(f);
            tail = f;
            state.filters[s.id] = f;
          }
          const lim = state.ctx.createDynamicsCompressor();
          lim.threshold.value = -1;
          lim.knee.value = 6;
          lim.ratio.value = 12;
          lim.attack.value = 0.003;
          lim.release.value = 0.15;
          tail.connect(lim);
          lim.connect(state.ctx.destination);
          state.limiter = lim;
        }
        if (!state.sources.has(video)) {
          const src = state.ctx.createMediaElementSource(video);
          src.connect(state.preamp);
          state.sources.add(video);
        }
        if (!state.boundVideos.has(video)) {
          state.boundVideos.add(video);
          video.addEventListener("play", () => {
            if (state.ctx && state.ctx.state === "suspended") {
              state.ctx.resume().catch(() => {});
            }
          });
        }
        applyParams();
        return true;
      };

      const v = document.querySelector("video");
      if (v) {
        ensureGraph(v);
      }
      if (!state.observer && document.documentElement) {
        state.observer = new MutationObserver(() => {
          const vid = document.querySelector("video");
          if (vid && !state.sources.has(vid)) {
            ensureGraph(vid);
          }
        });
        state.observer.observe(document.documentElement, { childList: true, subtree: true });
      }
      return { ok: Boolean(document.querySelector("video")), enabled: cfg.enabled, preampDb: cfg.preampDb };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  })();`;
}

module.exports = {
  EQUALIZER_BAND_SPECS,
  DEFAULT_EQ_CONFIG,
  sanitizeDesktopEqConfig,
  isYoutubeFrameUrl,
  buildYoutubeFrameEqScript,
};
