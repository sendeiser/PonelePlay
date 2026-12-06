"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { NightState } from "@/lib/api/contracts";

export interface NightStateSource {
  fetch: () => Promise<NightState>;
  subscribe: (onChange: () => void) => () => void;
  isPushConnected?: () => boolean;
  onTransportChange?: (cb: (connected: boolean) => void) => () => void;
}

export interface UseNightStateOptions {
  pollMs?: number;
  connectedPollMs?: number;
  debounceMs?: number;
}

export function useNightState(
  source: NightStateSource,
  options?: UseNightStateOptions,
) {
  const pollMs = options?.pollMs ?? 15_000;
  const connectedPollMs = options?.connectedPollMs ?? Math.max(pollMs, 120_000);
  const debounceMs = options?.debounceMs ?? 350;

  const [state, setState] = useState<NightState | null>(null);
  const [loading, setLoading] = useState(true);
  const [offline, setOffline] = useState(false);
  const [pushConnected, setPushConnected] = useState<boolean>(
    () => source.isPushConnected?.() ?? false,
  );

  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const doFetch = useCallback(async () => {
    try {
      const data = await source.fetch();
      setState(data);
      setOffline(false);
    } catch {
      setOffline(true);
    } finally {
      setLoading(false);
    }
  }, [source]);

  const debouncedFetch = useCallback(() => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
    }
    debounceTimerRef.current = setTimeout(() => {
      void doFetch();
    }, debounceMs);
  }, [debounceMs, doFetch]);

  useEffect(() => {
    void doFetch();

    const unsub = source.subscribe(() => {
      debouncedFetch();
    });

    const unsubTransport = source.onTransportChange?.((connected) => {
      setPushConnected(connected);
    });

    const onQueueUpdated = () => {
      void doFetch();
    };
    if (typeof window !== "undefined") {
      window.addEventListener("poneleplay:queue-updated", onQueueUpdated);
    }

    return () => {
      unsub();
      unsubTransport?.();
      if (typeof window !== "undefined") {
        window.removeEventListener("poneleplay:queue-updated", onQueueUpdated);
      }
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
      }
    };
  }, [doFetch, debouncedFetch, source]);

  const effectivePollMs = pushConnected ? connectedPollMs : pollMs;
  useEffect(() => {
    const interval = setInterval(() => {
      void doFetch();
    }, effectivePollMs);
    return () => {
      clearInterval(interval);
    };
  }, [doFetch, effectivePollMs]);

  const refresh = useCallback(async () => {
    await doFetch();
  }, [doFetch]);

  return { state, loading, offline, refresh };
}
