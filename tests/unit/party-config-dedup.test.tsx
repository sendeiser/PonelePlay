import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NightState } from "@/lib/api/contracts";
import { DEFAULT_PARTY_CONFIG } from "@/lib/domain/party";
import { useNightState, type NightStateSource } from "@/hooks/use-night-state";
import {
  fetchServerPartyConfig,
  invalidateClientPartyConfigCache,
  saveStoredPartyConfig,
} from "@/lib/api/party-control";
import { createNightStateSource } from "@/lib/api/night-state";
import type { SyncRoomSnapshot } from "@/lib/sync/protocol";

const mockState = vi.hoisted(() => ({
  listeners: {
    "room:snapshot": new Set<(msg: { snapshot: SyncRoomSnapshot }) => void>(),
    "party:event": new Set<(msg: { payload: Record<string, unknown> }) => void>(),
  },
}));

vi.mock("@/lib/sync/client", () => ({
  acquireSyncClient: () => ({
    role: "client",
    slug: "snapshot-test",
    hasTargetsConfigured: () => true,
    isConnected: () => true,
    getStatus: () => ({ connected: true, transport: "cloud" }),
    onStatus: () => () => {},
    on: (event: "room:snapshot" | "party:event", cb: never) => {
      const set = mockState.listeners[event] as Set<never>;
      set.add(cb);
      return () => {
        set.delete(cb);
      };
    },
  }),
  releaseSyncClient: vi.fn(),
}));

describe("PartyConfig & NightState request deduplication", () => {
  beforeEach(() => {
    invalidateClientPartyConfigCache();
    mockState.listeners["room:snapshot"].clear();
    mockState.listeners["party:event"].clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    invalidateClientPartyConfigCache();
  });

  it("coalesces concurrent fetchServerPartyConfig calls, serves TTL cache, and respects invalidation", async () => {
    let resolveResponse!: (value: Response) => void;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveResponse = resolve;
        }),
    );

    const p1 = fetchServerPartyConfig("juntada-dedup");
    const p2 = fetchServerPartyConfig("juntada-dedup");
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    resolveResponse(
      new Response(
        JSON.stringify({
          ok: true,
          partyConfig: {
            venueType: "party",
            partyMode: "democratic",
            minVotesToQueue: 2,
          },
          itemMeta: {},
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.partyConfig.minVotesToQueue).toBe(2);
    expect(r2.partyConfig.minVotesToQueue).toBe(2);

    // Within TTL window -> 0 network calls
    const r3 = await fetchServerPartyConfig("juntada-dedup");
    expect(r3.partyConfig.minVotesToQueue).toBe(2);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // After invalidation -> fresh network call
    invalidateClientPartyConfigCache("juntada-dedup");
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          partyConfig: {
            venueType: "party",
            partyMode: "democratic",
            minVotesToQueue: 4,
          },
          itemMeta: {},
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const r4 = await fetchServerPartyConfig("juntada-dedup");
    expect(r4.partyConfig.minVotesToQueue).toBe(4);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("does not re-dispatch poneleplay:party-config-changed when saving identical config", () => {
    const listener = vi.fn();
    window.addEventListener("poneleplay:party-config-changed", listener);

    saveStoredPartyConfig("dedup-event-slug", DEFAULT_PARTY_CONFIG);
    saveStoredPartyConfig("dedup-event-slug", { ...DEFAULT_PARTY_CONFIG });

    expect(listener).toHaveBeenCalledTimes(1);
    window.removeEventListener("poneleplay:party-config-changed", listener);
  });

  it("does not re-run source.fetch or re-subscribe when transport toggles pushConnected", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({
      venue: { slug: "billar-aurora", name: "Aurora" },
    } as unknown as NightState);
    const subscribeSpy = vi.fn(() => () => {});
    let notifyTransport: (connected: boolean) => void = () => {};

    const source: NightStateSource = {
      fetch: fetchSpy,
      subscribe: subscribeSpy,
      isPushConnected: () => false,
      onTransportChange: (cb) => {
        notifyTransport = cb;
        return () => {};
      },
    };

    const { result } = renderHook(() =>
      useNightState(source, { pollMs: 30_000, connectedPollMs: 120_000 }),
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(subscribeSpy).toHaveBeenCalledTimes(1);

    act(() => {
      notifyTransport(true);
    });
    act(() => {
      notifyTransport(false);
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(subscribeSpy).toHaveBeenCalledTimes(1);
  });

  it("ignores pure room:snapshot revision bumps when queue/track/playback fingerprint is unchanged", () => {
    const source = createNightStateSource("snapshot-test", "client");
    const onChange = vi.fn();
    const unsub = source.subscribe(onChange);

    const makeSnapshot = (revision: number, voteCount: number): SyncRoomSnapshot => ({
      slug: "snapshot-test",
      revision,
      updatedAtServerMs: Date.now(),
      activeBarrier: null,
      connectedClients: { masterCount: 1, tvCount: 1, clientCount: revision, bridgeCount: 0 },
      anchor: {
        seq: 1,
        seekSeq: 0,
        lastCommand: "play_now",
        track: {
          itemId: "q1",
          trackId: "t1",
          title: "Track 1",
          artist: "Artist 1",
          source: "youtube",
          youtubeVideoId: "abc123",
          durationSeconds: 180,
          voteCount: 1,
        },
        anchorPositionSec: revision * 2,
        anchorServerMs: Date.now(),
        isPaused: false,
        volume: 85,
        cabinaMuted: false,
        tvMuted: true,
        karaokeMode: false,
        displayConfig: null,
      },
      tvFeed: {
        nowPlaying: { id: "q1" },
        queue: [{ id: "q2", voteCount }],
        candidates: [],
        playback: { commandSeq: 1, lastCommand: "play_now" },
      },
    });

    const emitSnapshot = (snap: SyncRoomSnapshot) => {
      for (const cb of mockState.listeners["room:snapshot"]) {
        cb({ snapshot: snap });
      }
    };

    // Initial non-zero snapshot hydrates once
    emitSnapshot(makeSnapshot(1, 3));
    expect(onChange).toHaveBeenCalledTimes(1);

    // Pure presence/progress revision bumps must NOT trigger refetches
    emitSnapshot(makeSnapshot(2, 3));
    emitSnapshot(makeSnapshot(3, 3));
    expect(onChange).toHaveBeenCalledTimes(1);

    // Meaningful voteCount bump triggers onChange once
    emitSnapshot(makeSnapshot(4, 4));
    expect(onChange).toHaveBeenCalledTimes(2);

    unsub();
  });
});
