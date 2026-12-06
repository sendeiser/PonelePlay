"use client";

import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import type { PlayerTrack } from "@/lib/api/player";
import type { EqualizerConfig } from "@/lib/domain/equalizer";
import {
  attachWebAudioEqualizer,
  type WebAudioEqController,
} from "@/lib/audio/web-audio-eq";
import { isClientLocalRuntime } from "@/lib/local/client-runtime";
import type { YTPlayerInstance } from "@/types/youtube";
import { loadYoutubeIframeApi } from "@/components/player/youtube-engine";
import { resolveVideoId } from "@/components/player/iframe-engine";

/**
 * Determines whether the Cabina off-screen YouTube iframe should be mounted.
 * In local desktop mode with `TV_ONLY` audio routing, audio plays exclusively on the TV,
 * so mounting a muted YouTube/Chromium iframe in Cabina is skipped to save CPU/RAM.
 */
export function shouldMountCabinaYoutubeIframe(
  audioRouting: string,
  isLocal: boolean,
): boolean {
  if (isLocal && audioRouting === "TV_ONLY") {
    return false;
  }
  return true;
}

export interface PanelAudioEngineProps {
  slug: string;
  currentTrack: PlayerTrack | null;
  isPaused: boolean;
  volume: number; // 0 - 100
  isMuted: boolean;
  audioRouting?: "BOTH" | "CABINA_ONLY" | "TV_ONLY";
  isLocalRuntime?: boolean;
  syncConnected?: boolean;
  /** Enable silent pre-buffer hold on track changes only when BOTH Cabina and TV play audio in parallel. */
  useSyncBarrier?: boolean;
  onTrackEnded: () => void;
  onProgress?: (currentTime: number, duration: number | null) => void;
  onAudioBlockedChange?: (isBlocked: boolean) => void;
  onTrackBuffered?: (videoId: string) => void;
  eqConfig?: EqualizerConfig;
}

export interface PanelAudioEngineRef {
  seekTo: (seconds: number) => void;
  unlockAudio: () => void;
  releaseStartHold: () => void;
  holdUntilSynced: (maxWaitMs?: number) => void;
  prepareBarrier: (videoId: string, startSec?: number, maxWaitMs?: number) => void;
  scheduleStartAt: (delayMs: number, startSec?: number) => void;
  isUnlocked: boolean;
}

export const PanelAudioEngine = forwardRef<PanelAudioEngineRef, PanelAudioEngineProps>(
  function PanelAudioEngine(
    {
      currentTrack,
      isPaused,
      volume,
      isMuted,
      audioRouting = "CABINA_ONLY",
      isLocalRuntime,
      syncConnected = false,
      useSyncBarrier = false,
      onTrackEnded,
      onProgress,
      onAudioBlockedChange,
      onTrackBuffered,
      eqConfig,
    },
    ref,
  ) {
    const effectiveIsLocal = isLocalRuntime ?? isClientLocalRuntime();
    const shouldMountYoutube = shouldMountCabinaYoutubeIframe(
      audioRouting,
      effectiveIsLocal,
    );
    const containerRef = useRef<HTMLDivElement>(null);
    const html5AudioRef = useRef<HTMLAudioElement>(null);
    const eqControllerRef = useRef<WebAudioEqController | null>(null);
    const eqConfigRef = useRef<EqualizerConfig | undefined>(eqConfig);
    eqConfigRef.current = eqConfig;
    const playerRef = useRef<YTPlayerInstance | null>(null);
    const ytInitializedRef = useRef(false);
    const currentVideoIdRef = useRef<string>("");
    const isUnlockedRef = useRef(false);
    const [, setIsBlockedState] = useState(false);

    // Stable refs for callbacks and intervals
    const currentTrackRef = useRef<PlayerTrack | null>(currentTrack);
    currentTrackRef.current = currentTrack;
    const isPausedRef = useRef(isPaused);
    isPausedRef.current = isPaused;
    const volumeRef = useRef(volume);
    volumeRef.current = volume;
    const isMutedRef = useRef(isMuted);
    isMutedRef.current = isMuted;
    const syncConnectedRef = useRef(syncConnected);
    syncConnectedRef.current = syncConnected;
    const useSyncBarrierRef = useRef(useSyncBarrier);
    useSyncBarrierRef.current = useSyncBarrier;
    const onTrackEndedRef = useRef(onTrackEnded);
    onTrackEndedRef.current = onTrackEnded;
    const onProgressRef = useRef(onProgress);
    onProgressRef.current = onProgress;
    const onTrackBufferedRef = useRef(onTrackBuffered);
    onTrackBufferedRef.current = onTrackBuffered;
    const onAudioBlockedChangeRef = useRef(onAudioBlockedChange);
    onAudioBlockedChangeRef.current = onAudioBlockedChange;
    const lastReportedTimeRef = useRef<number>(0);
    const errorSkipTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const trackLoadedAtRef = useRef<number>(0);
    const seekLockUntilRef = useRef<number>(0);
    const seekStartedAtRef = useRef<number>(0);
    const seekAnchorSecRef = useRef<number>(0);
    const lastPollAtRef = useRef<number>(Date.now());
    const startHoldUntilRef = useRef<number>(0);
    const startHoldTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const barrierStartSecRef = useRef<number>(0);
    const barrierBufferedFiredRef = useRef<boolean>(false);
    const capturedWidgetIdRef = useRef<number | string | null>(null);
    const currentTrackKey = currentTrack
      ? `${currentTrack.itemId ?? ""}|${currentTrack.trackId ?? ""}|${currentTrack.youtubeVideoId ?? ""}|${currentTrack.storagePath ?? ""}|${currentTrack.source ?? ""}`
      : "";
    const currentTrackKeyRef = useRef<string>(currentTrackKey);
    currentTrackKeyRef.current = currentTrackKey;
    const shouldMountYoutubeRef = useRef<boolean>(shouldMountYoutube);
    shouldMountYoutubeRef.current = shouldMountYoutube;
    const lastHandledTrackKeyRef = useRef<string>(currentTrackKey);
    const trackEndFiredKeyRef = useRef<string>("");
    const nearEndSinceMsRef = useRef<number>(0);
    const nearEndLastTimeRef = useRef<number>(-1);
    const pendingVideoIdRef = useRef<string>("");

    const canAcceptTrackEnd = useCallback((currSec: number, durSec: number): boolean => {
      const sinceLoad = Date.now() - trackLoadedAtRef.current;
      if (sinceLoad > 4000) return true;
      if (sinceLoad > 1500 && durSec > 5 && currSec >= durSec - 3) {
        return true;
      }
      return false;
    }, []);

    const fireTrackEndedOnce = useCallback(() => {
      const key = currentTrackKeyRef.current || currentVideoIdRef.current || "track";
      if (trackEndFiredKeyRef.current === key) return;
      trackEndFiredKeyRef.current = key;
      onTrackEndedRef.current();
    }, []);

    // Reset elapsed timer on track change
    useEffect(() => {
      lastReportedTimeRef.current = 0;
      trackLoadedAtRef.current = Date.now();
      lastPollAtRef.current = Date.now();
      seekLockUntilRef.current = 0;
      trackEndFiredKeyRef.current = "";
      nearEndSinceMsRef.current = 0;
      nearEndLastTimeRef.current = -1;
    }, [currentTrackKey]);

    // Capture YouTube postMessage events and widget IDs
    useEffect(() => {
      function onMessage(e: MessageEvent) {
        if (typeof e.origin === "string" && !e.origin.includes("youtube.com") && !e.origin.includes("youtube-nocookie.com")) {
          return;
        }
        let data: { event?: string; info?: unknown; id?: number | string } | null = null;
        try {
          data = typeof e.data === "string" ? JSON.parse(e.data) : e.data;
        } catch {
          return;
        }
        if (!data || typeof data !== "object") return;
        if (data.id !== undefined && data.id !== null) {
          capturedWidgetIdRef.current = data.id;
        }
        if (data.event === "infoDelivery" && data.info) {
          const info = data.info as {
            currentTime?: number;
            duration?: number;
            playerState?: number;
          };
          if (
            typeof info.currentTime === "number" &&
            info.currentTime >= 0 &&
            Date.now() >= seekLockUntilRef.current &&
            Date.now() >= startHoldUntilRef.current
          ) {
            lastReportedTimeRef.current = Math.round(info.currentTime * 1000) / 1000;
          }
          if (info.playerState === 0) {
            const dur =
              typeof info.duration === "number" && info.duration > 0
                ? info.duration
                : currentTrackRef.current?.durationSeconds ?? 0;
            if (canAcceptTrackEnd(lastReportedTimeRef.current, dur)) {
              fireTrackEndedOnce();
            }
          }
        }
      }
      window.addEventListener("message", onMessage);
      return () => window.removeEventListener("message", onMessage);
    }, [canAcceptTrackEnd, fireTrackEndedOnce]);

    const sendIframeCommand = useCallback((func: string, args: unknown[] = []) => {
      if (playerRef.current) {
        try {
          const fn = (playerRef.current as unknown as Record<string, unknown>)[func];
          if (typeof fn === "function") {
            (fn as (...a: unknown[]) => void).apply(playerRef.current, args);
          }
        } catch {}
      }

      // Also dispatch via postMessage to all candidate YouTube iframes in container
      const iframes = [
        containerRef.current?.querySelector("iframe"),
        document.getElementById("admin-audio-yt-host") as HTMLIFrameElement,
        document.getElementById("admin-audio-fallback-iframe") as HTMLIFrameElement,
      ].filter(Boolean) as HTMLIFrameElement[];

      for (const ifr of iframes) {
        if (ifr.contentWindow) {
          try {
            ifr.contentWindow.postMessage(
              JSON.stringify({ event: "command", func, args }),
              "*"
            );
            ifr.contentWindow.postMessage(
              JSON.stringify({ event: "command", func, args, id: capturedWidgetIdRef.current, channel: "widget" }),
              "*"
            );
            ifr.contentWindow.postMessage(
              JSON.stringify({ event: "command", func, args, id: ifr.id || "admin-audio-yt-host", channel: "widget" }),
              "*"
            );
          } catch {}
        }
      }
    }, []);

    // Autoplay Unlock mechanism (triggers on any user click / keydown)
    const unlockAudio = useCallback(() => {
      isUnlockedRef.current = true;
      setIsBlockedState(false);
      onAudioBlockedChangeRef.current?.(false);

      if (isMutedRef.current || volumeRef.current === 0) {
        sendIframeCommand("mute");
        sendIframeCommand("setVolume", [0]);
      } else {
        sendIframeCommand("unMute");
        sendIframeCommand("setVolume", [volumeRef.current]);
      }
      if (!isPausedRef.current) {
        sendIframeCommand("playVideo");
      }

      const isTestEnv = typeof process !== "undefined" && process.env?.NODE_ENV === "test";
      if (!isTestEnv && html5AudioRef.current) {
        try {
          if (eqConfigRef.current?.enabled && !eqControllerRef.current) {
            eqControllerRef.current = attachWebAudioEqualizer(html5AudioRef.current);
          }
          if (eqControllerRef.current && eqConfigRef.current) {
            eqControllerRef.current.applyConfig(eqConfigRef.current);
          }
          void eqControllerRef.current?.resume();
          html5AudioRef.current.muted = isMutedRef.current;
          html5AudioRef.current.volume = volumeRef.current / 100;
          if (!isPausedRef.current) {
            html5AudioRef.current.play().catch(() => {});
          }
        } catch {
          // Non-blocking
        }
      }
    }, [sendIframeCommand]);

    // Listen for user gesture anywhere to unlock audio
    useEffect(() => {
      const onUserGesture = () => {
        if (!isUnlockedRef.current) {
          unlockAudio();
        }
      };

      if (typeof window !== "undefined") {
        window.addEventListener("click", onUserGesture, { once: true, passive: true });
        window.addEventListener("keydown", onUserGesture, { once: true, passive: true });
        window.addEventListener("touchstart", onUserGesture, { once: true, passive: true });
      }

      return () => {
        if (typeof window !== "undefined") {
          window.removeEventListener("click", onUserGesture);
          window.removeEventListener("keydown", onUserGesture);
          window.removeEventListener("touchstart", onUserGesture);
        }
      };
    }, [unlockAudio]);

    // Handle HTML5 Audio for uploaded tracks
    useEffect(() => {
      const isTestEnv = typeof process !== "undefined" && process.env?.NODE_ENV === "test";

      if (!currentTrack || currentTrack.source !== "upload") {
        if (!isTestEnv && html5AudioRef.current) {
          try {
            html5AudioRef.current.pause();
            html5AudioRef.current.src = "";
          } catch {}
        }
        return;
      }

      // Stop YouTube if running and clear currentVideoIdRef so returning to the same YT video reloads cleanly
      if (playerRef.current) {
        try {
          playerRef.current.pauseVideo();
        } catch {}
      }
      currentVideoIdRef.current = "";

      const audio = html5AudioRef.current;
      if (!audio) return;

      let fileUrl = "";
      if (currentTrack.storagePath) {
        const sp = currentTrack.storagePath.trim();
        fileUrl =
          /^https?:\/\//i.test(sp) || sp.startsWith("/api/audio")
            ? sp
            : `/api/audio?path=${encodeURIComponent(sp)}`;
      } else if (currentTrack.youtubeVideoId?.startsWith("http")) {
        fileUrl = currentTrack.youtubeVideoId;
      }

      if (fileUrl) {
        trackLoadedAtRef.current = Date.now();
        if (!isTestEnv && (eqConfigRef.current?.enabled || eqControllerRef.current)) {
          eqControllerRef.current = attachWebAudioEqualizer(audio);
          if (eqControllerRef.current && eqConfigRef.current) {
            eqControllerRef.current.applyConfig(eqConfigRef.current);
          }
        }
        audio.src = fileUrl;
        audio.volume = isMuted ? 0 : volume / 100;
        audio.muted = isMuted;
        if (!isPaused && !isTestEnv) {
          void eqControllerRef.current?.resume();
          try {
            audio.play().catch((err: unknown) => {
              console.warn("Autoplay blocked for local audio:", err);
              setIsBlockedState(true);
              onAudioBlockedChangeRef.current?.(true);
            });
          } catch {}
        }
      }

      const handleEnded = () => {
        if (Date.now() - trackLoadedAtRef.current > 1500) {
          fireTrackEndedOnce();
        }
      };

      audio.addEventListener("ended", handleEnded);
      return () => {
        audio.removeEventListener("ended", handleEnded);
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [currentTrack?.itemId, currentTrack?.source, currentTrack?.storagePath]);

    // Apply Web Audio API EQ to uploaded HTML5 audio when eqConfig changes
    useEffect(() => {
      const isTestEnv = typeof process !== "undefined" && process.env?.NODE_ENV === "test";
      if (isTestEnv || !eqConfig || !html5AudioRef.current) return;
      if (eqConfig.enabled && !eqControllerRef.current) {
        eqControllerRef.current = attachWebAudioEqualizer(html5AudioRef.current);
      }
      if (eqControllerRef.current) {
        eqControllerRef.current.applyConfig(eqConfig);
        if (eqConfig.enabled && !isPausedRef.current) {
          void eqControllerRef.current.resume();
        }
      }
    }, [eqConfig]);

    // Handle YouTube audio initialization and track changes
    useEffect(() => {
      const trackChanged = currentTrackKey !== lastHandledTrackKeyRef.current;
      lastHandledTrackKeyRef.current = currentTrackKey;

      if (!shouldMountYoutube) {
        if (playerRef.current) {
          try {
            (playerRef.current as unknown as { destroy?: () => void }).destroy?.();
          } catch {}
          playerRef.current = null;
        }
        ytInitializedRef.current = false;
        currentVideoIdRef.current = "";
        pendingVideoIdRef.current = "";
        if (containerRef.current) {
          containerRef.current.innerHTML = "";
        }
        if (trackChanged) {
          lastReportedTimeRef.current = 0;
          trackLoadedAtRef.current = Date.now();
          lastPollAtRef.current = Date.now();
          seekLockUntilRef.current = 0;
          trackEndFiredKeyRef.current = "";
          nearEndSinceMsRef.current = 0;
          nearEndLastTimeRef.current = -1;
        }
        return;
      }
      if (!currentTrack || currentTrack.source === "upload") return;
      if (typeof window === "undefined") return;

      const videoId = resolveVideoId(currentTrack);
      if (!videoId) return;

      let isMounted = true;

      if (playerRef.current && !ytInitializedRef.current) {
        pendingVideoIdRef.current = videoId;
        return;
      }

      // If YouTube player already initialized, load next video
      if (playerRef.current && ytInitializedRef.current) {
        pendingVideoIdRef.current = "";
        if (currentVideoIdRef.current === videoId) {
          return;
        }
        currentVideoIdRef.current = videoId;
        trackLoadedAtRef.current = Date.now();
        lastReportedTimeRef.current = 0;
        barrierStartSecRef.current = 0;
        barrierBufferedFiredRef.current = false;
        if (startHoldTimerRef.current) {
          clearTimeout(startHoldTimerRef.current);
          startHoldTimerRef.current = null;
        }
        // Hold silently ONLY when dual-audio Ready-Barrier is active (BOTH mode); instant start in CABINA_ONLY/TV_ONLY
        const holdMs = useSyncBarrierRef.current && syncConnectedRef.current ? 2400 : 0;
        startHoldUntilRef.current = holdMs > 0 ? Date.now() + holdMs : 0;
        try {
          if (holdMs > 0) {
            playerRef.current.mute();
            playerRef.current.setVolume(0);
          } else if (isMutedRef.current || volumeRef.current === 0) {
            playerRef.current.mute();
            playerRef.current.setVolume(0);
          } else {
            playerRef.current.unMute();
            playerRef.current.setVolume(volumeRef.current);
          }
          try {
            playerRef.current.stopVideo();
          } catch {}
          playerRef.current.loadVideoById({ videoId, startSeconds: 0 });

          if (holdMs > 0) {
            startHoldTimerRef.current = setTimeout(() => {
              startHoldTimerRef.current = null;
              startHoldUntilRef.current = 0;
              barrierBufferedFiredRef.current = true;
              if (!playerRef.current) return;
              try {
                playerRef.current.seekTo(barrierStartSecRef.current, true);
                if (isMutedRef.current) {
                  playerRef.current.mute();
                } else {
                  playerRef.current.unMute();
                  playerRef.current.setVolume(volumeRef.current);
                }
                if (isPausedRef.current) {
                  playerRef.current.pauseVideo();
                } else {
                  playerRef.current.playVideo();
                }
              } catch {}
            }, holdMs);
          } else {
            barrierBufferedFiredRef.current = true;
            if (isPausedRef.current) {
              playerRef.current.pauseVideo();
            }
          }
        } catch (e) {
          console.warn("Error loading video in existing YT player:", e);
        }
        return;
      }

      // Initialize YouTube API and Player
      void loadYoutubeIframeApi().then(() => {
        if (!isMounted || !containerRef.current) return;
        if (playerRef.current) return;

        try {
          if (!window.YT || !window.YT.Player) {
            // Direct iframe fallback if API blocked
            const originParam =
              typeof window !== "undefined"
                ? `&origin=${encodeURIComponent(window.location.origin)}`
                : "";
            containerRef.current.innerHTML = `<iframe id="admin-audio-fallback-iframe" width="160" height="90" src="https://www.youtube.com/embed/${videoId}?autoplay=1&enablejsapi=1&controls=0&playsinline=1${originParam}" allow="autoplay; encrypted-media" style="width:160px;height:90px;border:none;"></iframe>`;
            return;
          }

          const host = document.createElement("div");
          host.id = "admin-audio-yt-host";
          containerRef.current.appendChild(host);

          currentVideoIdRef.current = videoId;
          trackLoadedAtRef.current = Date.now();
          playerRef.current = new window.YT.Player(host, {
            width: "160",
            height: "90",
            videoId,
            playerVars: {
              autoplay: 1,
              controls: 0,
              disablekb: 1,
              enablejsapi: 1,
              fs: 0,
              modestbranding: 1,
              playsinline: 1,
              rel: 0,
              origin: typeof window !== "undefined" ? window.location.origin : undefined,
            },
            events: {
              onReady: (ev) => {
                ytInitializedRef.current = true;
                const queuedVideoId = pendingVideoIdRef.current;
                if (queuedVideoId && queuedVideoId !== currentVideoIdRef.current) {
                  pendingVideoIdRef.current = "";
                  currentVideoIdRef.current = queuedVideoId;
                  trackLoadedAtRef.current = Date.now();
                  lastReportedTimeRef.current = 0;
                  nearEndSinceMsRef.current = 0;
                  nearEndLastTimeRef.current = -1;
                  try {
                    if (isMutedRef.current || volumeRef.current === 0) {
                      ev.target.mute();
                      ev.target.setVolume(0);
                    } else {
                      ev.target.unMute();
                      ev.target.setVolume(volumeRef.current);
                    }
                    ev.target.loadVideoById({ videoId: queuedVideoId, startSeconds: 0 });
                    if (isPausedRef.current) {
                      ev.target.pauseVideo();
                    }
                  } catch {
                    setIsBlockedState(true);
                    onAudioBlockedChangeRef.current?.(true);
                  }
                  return;
                }
                pendingVideoIdRef.current = "";
                try {
                  ev.target.setVolume(isMutedRef.current ? 0 : volumeRef.current);
                  if (isMutedRef.current) {
                    ev.target.mute();
                  } else {
                    ev.target.unMute();
                  }
                  if (!isPausedRef.current) {
                    ev.target.playVideo();
                  }
                } catch {
                  setIsBlockedState(true);
                  onAudioBlockedChangeRef.current?.(true);
                }
              },
              onStateChange: (event) => {
                // event.data: 5=CUED, 2=PAUSED, 1=PLAYING, 0=ENDED
                const isHoldingForBarrier = Date.now() < startHoldUntilRef.current;
                if (isHoldingForBarrier) {
                  if (event.data === 1 && !barrierBufferedFiredRef.current) {
                    barrierBufferedFiredRef.current = true;
                    try {
                      playerRef.current?.pauseVideo();
                      playerRef.current?.seekTo(barrierStartSecRef.current, true);
                    } catch {}
                    onTrackBufferedRef.current?.(currentVideoIdRef.current);
                  } else if (
                    event.data === 2 &&
                    !barrierBufferedFiredRef.current &&
                    Date.now() - trackLoadedAtRef.current > 220
                  ) {
                    barrierBufferedFiredRef.current = true;
                    onTrackBufferedRef.current?.(currentVideoIdRef.current);
                  }
                } else if (event.data === 1) {
                  onTrackBufferedRef.current?.(currentVideoIdRef.current);
                  if (Date.now() >= seekLockUntilRef.current && playerRef.current) {
                    try {
                      const t = playerRef.current.getCurrentTime();
                      const d = Math.floor(playerRef.current.getDuration() || 0);
                      if (typeof t === "number" && !Number.isNaN(t) && t >= 0) {
                        const preciseT = Math.round(t * 1000) / 1000;
                        lastReportedTimeRef.current = preciseT;
                        onProgressRef.current?.(preciseT, d > 0 ? d : null);
                      }
                    } catch {}
                  }
                }
                // event.data === 0 is YT.PlayerState.ENDED
                // Ignore spurious ENDED events right after loading a track unless near real end after seek
                if (event.data === 0) {
                  let liveTime = lastReportedTimeRef.current;
                  let liveDuration = currentTrackRef.current?.durationSeconds ?? 0;
                  try {
                    const t = playerRef.current?.getCurrentTime?.();
                    if (typeof t === "number" && !Number.isNaN(t) && t >= 0) {
                      liveTime = Math.round(t * 1000) / 1000;
                    }
                    const d = Math.floor(playerRef.current?.getDuration?.() || 0);
                    if (d > 0) {
                      liveDuration = d;
                    }
                  } catch {}
                  if (canAcceptTrackEnd(liveTime, liveDuration)) {
                    let matchesActiveVideo = true;
                    try {
                      const vd = (
                        playerRef.current as unknown as {
                          getVideoData?: () => { video_id?: string };
                        } | null
                      )?.getVideoData?.();
                      if (
                        vd?.video_id &&
                        currentVideoIdRef.current &&
                        vd.video_id !== currentVideoIdRef.current
                      ) {
                        matchesActiveVideo = false;
                      }
                    } catch {}
                    if (matchesActiveVideo) {
                      fireTrackEndedOnce();
                    }
                  }
                }
              },
              onError: (event) => {
                console.warn("YouTube audio playback error code:", event.data);
                if (
                  event.data === 2 ||
                  event.data === 5 ||
                  event.data === 100 ||
                  event.data === 101 ||
                  event.data === 150 ||
                  event.data === 153
                ) {
                  const erroredVideoId = currentVideoIdRef.current;
                  if (errorSkipTimerRef.current) clearTimeout(errorSkipTimerRef.current);
                  const delayMs = Math.max(800, 2200 - (Date.now() - trackLoadedAtRef.current));
                  errorSkipTimerRef.current = setTimeout(() => {
                    errorSkipTimerRef.current = null;
                    if (currentVideoIdRef.current === erroredVideoId) {
                      fireTrackEndedOnce();
                    }
                  }, delayMs);
                }
              },
            },
          });
        } catch (err) {
          console.warn("Exception creating YT.Player in admin audio engine:", err);
        }
      });

      return () => {
        isMounted = false;
        if (errorSkipTimerRef.current) {
          clearTimeout(errorSkipTimerRef.current);
          errorSkipTimerRef.current = null;
        }
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [currentTrackKey, shouldMountYoutube]);

    // Handle isPaused changes
    useEffect(() => {
      const isTestEnv = typeof process !== "undefined" && process.env?.NODE_ENV === "test";

      if (currentTrack?.source === "upload" && html5AudioRef.current) {
        if (!isTestEnv) {
          if (isPaused) {
            try {
              html5AudioRef.current.pause();
            } catch {}
          } else {
            try {
              html5AudioRef.current.play().catch(() => {
                setIsBlockedState(true);
                onAudioBlockedChangeRef.current?.(true);
              });
            } catch {}
          }
        }
        return;
      }

      if (!isPaused && Date.now() < startHoldUntilRef.current) {
        return;
      }

      sendIframeCommand(isPaused ? "pauseVideo" : "playVideo");
    }, [isPaused, currentTrack?.source, sendIframeCommand]);

    // Handle volume & mute changes
    useEffect(() => {
      if (currentTrack?.source === "upload" && html5AudioRef.current) {
        html5AudioRef.current.volume = isMuted ? 0 : volume / 100;
        html5AudioRef.current.muted = isMuted;
        return;
      }

      if (Date.now() < startHoldUntilRef.current) {
        return;
      }

      if (isMuted || volume === 0) {
        sendIframeCommand("mute");
        sendIframeCommand("setVolume", [0]);
      } else {
        sendIframeCommand("unMute");
        sendIframeCommand("setVolume", [volume]);
      }
    }, [volume, isMuted, currentTrack?.source]);

    // Progress polling
    useEffect(() => {
      if (typeof window === "undefined") return;

      lastPollAtRef.current = Date.now();
      const timer = setInterval(() => {
        if (isPausedRef.current) {
          lastPollAtRef.current = Date.now();
          return;
        }
        const now = Date.now();
        const dtSec = Math.max(0.01, Math.min(0.5, (now - lastPollAtRef.current) / 1000));
        lastPollAtRef.current = now;

        // While holding at 0:00 waiting for TV to buffer the new track, keep currentTime at 0
        if (now < startHoldUntilRef.current) {
          lastReportedTimeRef.current = 0;
          onProgressRef.current?.(0, currentTrackRef.current?.durationSeconds ?? 210);
          return;
        }

        // Right after an operator seek, extrapolate smoothly from sought position during short decoder flush
        // so stale pre-seek readings don't snap back without freezing the clock at soughtSec
        if (now < seekLockUntilRef.current) {
          const extrapolated =
            seekAnchorSecRef.current + Math.max(0, (now - seekStartedAtRef.current) / 1000);
          const preciseExtrap = Math.round(extrapolated * 1000) / 1000;
          lastReportedTimeRef.current = preciseExtrap;
          onProgressRef.current?.(
            preciseExtrap,
            currentTrackRef.current?.durationSeconds ?? 210,
          );
          return;
        }

        let currentTime = -1;
        let duration = currentTrackRef.current?.durationSeconds ?? 210;

        if (currentTrackRef.current?.source === "upload" && html5AudioRef.current) {
          currentTime = Math.round((html5AudioRef.current.currentTime || 0) * 1000) / 1000;
          const d = Math.floor(html5AudioRef.current.duration || 0);
          if (d > 0) duration = d;
        } else if (playerRef.current && ytInitializedRef.current) {
          try {
            // Ignore readings that still belong to the PREVIOUS video right after a switch
            const vd = (playerRef.current as unknown as { getVideoData?: () => { video_id?: string } }).getVideoData?.();
            const loadedId = vd?.video_id;
            const isStale =
              (loadedId && currentVideoIdRef.current && loadedId !== currentVideoIdRef.current) ||
              now - trackLoadedAtRef.current < 260;
            if (!isStale) {
              const t = playerRef.current.getCurrentTime() || 0;
              const d = Math.floor(playerRef.current.getDuration() || 0);
              if (t >= 0) currentTime = Math.round(t * 1000) / 1000;
              if (d > 0) duration = d;
              const st = (
                playerRef.current as unknown as { getPlayerState?: () => number }
              ).getPlayerState?.();
              if (st === 0 && canAcceptTrackEnd(currentTime >= 0 ? currentTime : lastReportedTimeRef.current, duration)) {
                fireTrackEndedOnce();
              }
            }
          } catch {
            // Ignore
          }
        }

        if (currentTime >= 0) {
          lastReportedTimeRef.current = currentTime;
        } else {
          lastReportedTimeRef.current = Math.round((lastReportedTimeRef.current + dtSec) * 1000) / 1000;
          currentTime = lastReportedTimeRef.current;
        }

        // Gentle volume fade-out over last 2.5s before end
        if (duration > 0 && currentTime > 0) {
          const rem = duration - currentTime;
          if (rem <= 2.5 && rem > 0.2 && !isMutedRef.current && !isPausedRef.current) {
            const fadeVol = Math.max(0, Math.round(volumeRef.current * (rem / 2.5)));
            if (playerRef.current) playerRef.current.setVolume(fadeVol);
            if (html5AudioRef.current) html5AudioRef.current.volume = fadeVol / 100;
          }
        }

        onProgressRef.current?.(currentTime, duration > 0 ? duration : null);

        if (currentTrackRef.current && !isPausedRef.current && duration > 5) {
          if (
            !shouldMountYoutubeRef.current ||
            (currentTrackRef.current.source !== "upload" && !playerRef.current)
          ) {
            if (currentTime >= duration + 0.5 && now - trackLoadedAtRef.current > 4000) {
              fireTrackEndedOnce();
            }
          } else if (currentTime >= duration - 1.0) {
            const isAtTerminalEnd = currentTime >= duration - 0.35;
            const hasStalledNearEnd =
              nearEndLastTimeRef.current >= 0 &&
              Math.abs(currentTime - nearEndLastTimeRef.current) < 0.05;
            nearEndLastTimeRef.current = currentTime;
            if (isAtTerminalEnd || hasStalledNearEnd) {
              if (nearEndSinceMsRef.current === 0) {
                nearEndSinceMsRef.current = now;
              }
              if (
                (now - nearEndSinceMsRef.current >= 1800 || currentTime >= duration + 1.0) &&
                canAcceptTrackEnd(currentTime, duration)
              ) {
                fireTrackEndedOnce();
              }
            } else {
              nearEndSinceMsRef.current = 0;
            }
          } else if (currentTime < duration - 1.2) {
            nearEndSinceMsRef.current = 0;
            nearEndLastTimeRef.current = -1;
          }
        }
      }, 120);

      return () => {
        clearInterval(timer);
      };
    }, [canAcceptTrackEnd, fireTrackEndedOnce]);

    const startAtPosition = useCallback((startSec: number) => {
      startHoldUntilRef.current = 0;
      barrierBufferedFiredRef.current = true;
      const targetSec = Math.max(0, startSec);
      lastReportedTimeRef.current = targetSec;
      onProgressRef.current?.(targetSec, currentTrackRef.current?.durationSeconds ?? 210);

      if (currentTrackRef.current?.source === "upload" && html5AudioRef.current) {
        try {
          html5AudioRef.current.currentTime = targetSec;
          html5AudioRef.current.muted = isMutedRef.current;
          html5AudioRef.current.volume = isMutedRef.current ? 0 : volumeRef.current / 100;
          if (!isPausedRef.current) {
            void html5AudioRef.current.play().catch(() => {});
          }
        } catch {}
        return;
      }

      if (playerRef.current) {
        try {
          let needsSeek = true;
          try {
            const currentYt = playerRef.current.getCurrentTime();
            if (
              barrierBufferedFiredRef.current &&
              typeof currentYt === "number" &&
              !Number.isNaN(currentYt) &&
              Math.abs(barrierStartSecRef.current - targetSec) <= 0.15 &&
              Math.abs(currentYt - targetSec) <= 0.18
            ) {
              needsSeek = false;
            }
          } catch {}
          if (needsSeek) {
            playerRef.current.seekTo(targetSec, true);
          }
          if (isMutedRef.current) {
            playerRef.current.mute();
            playerRef.current.setVolume(0);
          } else {
            playerRef.current.unMute();
            playerRef.current.setVolume(volumeRef.current);
          }
          if (!isPausedRef.current) {
            playerRef.current.playVideo();
          }
        } catch {}
      } else {
        sendIframeCommand("seekTo", [targetSec, true]);
        if (!isPausedRef.current) {
          sendIframeCommand("playVideo");
        }
      }
    }, [sendIframeCommand]);

    const releaseStartHold = useCallback(() => {
      if (startHoldTimerRef.current) {
        clearTimeout(startHoldTimerRef.current);
        startHoldTimerRef.current = null;
      }
      if (startHoldUntilRef.current > Date.now()) {
        startAtPosition(barrierStartSecRef.current);
      }
    }, [startAtPosition]);

    const holdUntilSynced = useCallback(
      (maxWaitMs = 2400) => {
        if (startHoldTimerRef.current) {
          clearTimeout(startHoldTimerRef.current);
          startHoldTimerRef.current = null;
        }
        startHoldUntilRef.current = Date.now() + Math.max(250, maxWaitMs);
        lastReportedTimeRef.current = barrierStartSecRef.current;

        if (currentTrackRef.current?.source === "upload" && html5AudioRef.current) {
          try {
            html5AudioRef.current.pause();
            html5AudioRef.current.currentTime = barrierStartSecRef.current;
          } catch {}
          return;
        }

        if (playerRef.current && barrierBufferedFiredRef.current) {
          try {
            playerRef.current.pauseVideo();
            playerRef.current.seekTo(barrierStartSecRef.current, true);
          } catch {}
        }
      },
      [],
    );

    const prepareBarrier = useCallback(
      (videoId: string, startSec = 0, maxWaitMs = 2400) => {
        barrierStartSecRef.current = Math.max(0, startSec);
        lastReportedTimeRef.current = barrierStartSecRef.current;
        if (startHoldTimerRef.current) {
          clearTimeout(startHoldTimerRef.current);
          startHoldTimerRef.current = null;
        }
        startHoldUntilRef.current = Date.now() + Math.max(400, maxWaitMs);
        startHoldTimerRef.current = setTimeout(() => {
          startHoldTimerRef.current = null;
          startAtPosition(barrierStartSecRef.current);
        }, Math.max(400, maxWaitMs));

        if (!videoId || currentTrackRef.current?.source === "upload") {
          onTrackBufferedRef.current?.(videoId);
          return;
        }

        if (playerRef.current && ytInitializedRef.current) {
          if (currentVideoIdRef.current !== videoId) {
            currentVideoIdRef.current = videoId;
            trackLoadedAtRef.current = Date.now();
            barrierBufferedFiredRef.current = false;
            try {
              playerRef.current.mute();
              playerRef.current.setVolume(0);
              playerRef.current.stopVideo();
              playerRef.current.loadVideoById({ videoId, startSeconds: barrierStartSecRef.current });
            } catch {}
          } else if (barrierBufferedFiredRef.current) {
            try {
              playerRef.current.pauseVideo();
              playerRef.current.seekTo(barrierStartSecRef.current, true);
            } catch {}
            onTrackBufferedRef.current?.(videoId);
          }
        }
      },
      [startAtPosition],
    );

    const scheduleStartAt = useCallback(
      (delayMs: number, startSec = 0) => {
        if (startHoldTimerRef.current) {
          clearTimeout(startHoldTimerRef.current);
          startHoldTimerRef.current = null;
        }
        const safeDelay = Math.max(0, Math.round(delayMs));
        if (safeDelay <= 12) {
          startAtPosition(startSec);
          return;
        }

        startHoldUntilRef.current = Date.now() + safeDelay;
        startHoldTimerRef.current = setTimeout(() => {
          startHoldTimerRef.current = null;
          startAtPosition(startSec);
        }, safeDelay);
      },
      [startAtPosition],
    );

    // Expose imperative handle for seeking and unlocking
    useImperativeHandle(ref, () => ({
      seekTo: (seconds: number) => {
        const clamped = Math.max(0, Math.round(seconds * 1000) / 1000);
        const now = Date.now();
        lastReportedTimeRef.current = clamped;
        seekAnchorSecRef.current = clamped;
        seekStartedAtRef.current = now;
        seekLockUntilRef.current = now + 700;
        nearEndSinceMsRef.current = 0;
        nearEndLastTimeRef.current = -1;
        startHoldUntilRef.current = 0;
        if (startHoldTimerRef.current) {
          clearTimeout(startHoldTimerRef.current);
          startHoldTimerRef.current = null;
        }
        if (currentTrackRef.current?.source === "upload" && html5AudioRef.current) {
          html5AudioRef.current.currentTime = clamped;
        } else {
          sendIframeCommand("seekTo", [clamped, true]);
          if (!isPausedRef.current) {
            sendIframeCommand("playVideo");
          }
        }
      },
      unlockAudio,
      releaseStartHold,
      holdUntilSynced,
      prepareBarrier,
      scheduleStartAt,
      isUnlocked: isUnlockedRef.current,
    }));

    return (
      <div
        id="admin-cabina-audio-engine"
        aria-hidden="true"
        className="fixed bottom-2 right-2 w-[160px] h-[90px] opacity-0 pointer-events-none overflow-hidden z-0"
        tabIndex={-1}
      >
        {/* Hidden audio-only YouTube mount (skipped in local TV_ONLY mode) */}
        {shouldMountYoutube && <div ref={containerRef} className="w-full h-full" />}
        {/* HTML5 audio element for uploaded tracks */}
        <audio ref={html5AudioRef} preload="auto" className="hidden" />
      </div>
    );
  },
);
