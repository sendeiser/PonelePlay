import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  acquireSyncClient,
  getSavedSyncPreferenceMode,
  releaseSyncClient,
  setSavedSyncPreferenceMode,
  SYNC_PREFERENCE_STORAGE_KEY,
  triggerRoomSyncRefresh,
} from "./client";
import { getRtcConfiguration } from "./webrtc-direct";
import {
  getCachedPartyConfig,
  getCachedTvFeed,
  invalidateVenueSyncCache,
  notifySyncRoom,
  setCachedPartyConfig,
  setCachedTvFeed,
} from "./server-notify";

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  readyState = FakeWebSocket.CONNECTING;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }

  simulateOpen() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  simulateMessage(obj: unknown) {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }
}

describe("PoneleSyncClient & server-notify", () => {
  const originalWebSocket = globalThis.WebSocket;
  const originalFetch = globalThis.fetch;
  const origSyncWsUrl = process.env.NEXT_PUBLIC_SYNC_WS_URL;
  const origLanPort = process.env.NEXT_PUBLIC_LAN_HUB_PORT;
  const origSyncHttp = process.env.SYNC_HTTP_URL;
  const origSyncSecret = process.env.SYNC_SHARED_SECRET;
  const origRuntime = process.env.PONELEPLAY_RUNTIME;
  const origPublicRuntime = process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME;

  beforeEach(() => {
    FakeWebSocket.instances = [];
    delete (globalThis as { __PONELEPLAY_RUNTIME__?: unknown }).__PONELEPLAY_RUNTIME__;
    delete (globalThis as { __PONELEPLAY_LAN_PORT__?: unknown }).__PONELEPLAY_LAN_PORT__;
    delete (globalThis as { __poneleplayLocalSyncNotifier?: unknown })
      .__poneleplayLocalSyncNotifier;
    delete process.env.PONELEPLAY_RUNTIME;
    delete process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME;
    if (typeof window !== "undefined") {
      try {
        window.localStorage?.clear();
      } catch {
        // ignore
      }
    }
    vi.stubGlobal("WebSocket", FakeWebSocket as unknown as typeof WebSocket);
    process.env.NEXT_PUBLIC_SYNC_WS_URL = "wss://poneleplay-sync.workers.dev";
    process.env.NEXT_PUBLIC_LAN_HUB_PORT = "4321";
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (originalWebSocket) globalThis.WebSocket = originalWebSocket;
    if (originalFetch) globalThis.fetch = originalFetch;
    delete (globalThis as { __PONELEPLAY_RUNTIME__?: unknown }).__PONELEPLAY_RUNTIME__;
    delete (globalThis as { __PONELEPLAY_LAN_PORT__?: unknown }).__PONELEPLAY_LAN_PORT__;
    delete (globalThis as { __poneleplayLocalSyncNotifier?: unknown })
      .__poneleplayLocalSyncNotifier;
    if (origRuntime === undefined) delete process.env.PONELEPLAY_RUNTIME;
    else process.env.PONELEPLAY_RUNTIME = origRuntime;
    if (origPublicRuntime === undefined) delete process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME;
    else process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME = origPublicRuntime;
    if (origSyncWsUrl === undefined) delete process.env.NEXT_PUBLIC_SYNC_WS_URL;
    else process.env.NEXT_PUBLIC_SYNC_WS_URL = origSyncWsUrl;
    if (origLanPort === undefined) delete process.env.NEXT_PUBLIC_LAN_HUB_PORT;
    else process.env.NEXT_PUBLIC_LAN_HUB_PORT = origLanPort;
    if (origSyncHttp === undefined) delete process.env.SYNC_HTTP_URL;
    else process.env.SYNC_HTTP_URL = origSyncHttp;
    if (origSyncSecret === undefined) delete process.env.SYNC_SHARED_SECRET;
    else process.env.SYNC_SHARED_SECRET = origSyncSecret;
    invalidateVenueSyncCache("bar-test");
  });

  it("prioritizes local LAN 127.0.0.1 for master role when LAN mode is selected and passes cloudUrl hint, then fails over to Cloud WS", () => {
    const client = acquireSyncClient({ slug: "bar-test", role: "master", mode: "lan" });

    expect(FakeWebSocket.instances.length).toBe(1);
    const firstUrl = FakeWebSocket.instances[0].url;
    expect(firstUrl).toContain("ws://127.0.0.1:4321/ws/bar-test");
    expect(firstUrl).toContain("role=master");
    expect(firstUrl).toContain("cloudUrl=wss%3A%2F%2Fponeleplay-sync.workers.dev");

    // Simulate LAN not running: close fails cleanly -> schedules failover to Cloud
    vi.useFakeTimers();
    FakeWebSocket.instances[0].close();
    vi.advanceTimersByTime(150);

    expect(FakeWebSocket.instances.length).toBe(2);
    expect(FakeWebSocket.instances[1].url).toContain("wss://poneleplay-sync.workers.dev/ws/bar-test");

    FakeWebSocket.instances[1].simulateOpen();
    expect(client.getStatus().transport).toBe("cloud");
    expect(client.isConnected()).toBe(true);

    vi.useRealTimers();
    releaseSyncClient(client);
  });

  it("converges clock offset via clock:pong and triggers active room sync refresh", () => {
    const client = acquireSyncClient({ slug: "bar-test", role: "client" });
    expect(FakeWebSocket.instances.length).toBe(1);
    const ws = FakeWebSocket.instances[0];
    ws.simulateOpen();

    const pingRaw = ws.sent.find((m) => m.includes('"clock:ping"'));
    expect(pingRaw).toBeDefined();
    const ping = JSON.parse(pingRaw!) as { clientSentMs: number };

    vi.spyOn(Date, "now").mockReturnValue(ping.clientSentMs + 40); // rtt = 40ms
    ws.simulateMessage({
      type: "clock:pong",
      clientSentMs: ping.clientSentMs,
      serverNowMs: ping.clientSentMs + 20 + 1500, // server is +1500ms ahead
    });

    expect(client.getStatus().rttMs).toBe(40);
    expect(client.getStatus().offsetMs).toBe(1500);
    expect(client.msUntilServerTime(ping.clientSentMs + 40 + 2500)).toBe(1000);

    triggerRoomSyncRefresh("bar-test", {
      partyEvent: { type: "live_dedication", dedication: "Feliz cumple!" },
    });

    expect(ws.sent.some((m) => m.includes('"party:event"') && m.includes("live_dedication"))).toBe(true);
    expect(ws.sent.some((m) => m.includes('"state:refresh_request"'))).toBe(true);

    releaseSyncClient(client);
  });

  it("caches and invalidates venue tvFeed (${slug}:*) and partyConfig, and notifies Cloudflare endpoint", async () => {
    setCachedTvFeed("bar-test:default", { ok: true, id: 1 });
    setCachedTvFeed("bar-test:tv-9", { ok: true, id: 2 });
    setCachedTvFeed("other-bar:default", { ok: true, id: 3 });
    setCachedPartyConfig("bar-test", { venueType: "party" });

    expect(getCachedTvFeed("bar-test:default")).toEqual({ ok: true, id: 1 });
    expect(getCachedTvFeed("bar-test:tv-9")).toEqual({ ok: true, id: 2 });
    expect(getCachedPartyConfig("bar-test")).toEqual({ venueType: "party" });

    process.env.SYNC_HTTP_URL = "https://poneleplay-sync.workers.dev";
    process.env.SYNC_SHARED_SECRET = "secret-xyz";

    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await notifySyncRoom("bar-test", {
      partyEvent: { type: "party_duel_start" },
      refreshFromOrigin: true,
    });

    expect(getCachedTvFeed("bar-test:default")).toBeNull();
    expect(getCachedTvFeed("bar-test:tv-9")).toBeNull();
    expect(getCachedPartyConfig("bar-test")).toBeNull();
    expect(getCachedTvFeed("other-bar:default")).toEqual({ ok: true, id: 3 });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://poneleplay-sync.workers.dev/internal/room/bar-test/notify");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer secret-xyz");
  });

  it("accepts runtime cloudWsUrl when env var is missing and stores lanEndpoints from room:presence", () => {
    delete process.env.NEXT_PUBLIC_SYNC_WS_URL;
    vi.stubGlobal("location", new URL("https://poneleplay.netlify.app/tv/disco-vip"));
    vi.useFakeTimers();

    const client = acquireSyncClient({ slug: "disco-vip", role: "tv" });
    expect(FakeWebSocket.instances).toHaveLength(0);

    client.setRuntimeCloudWsUrl("https://poneleplay-sync.martinsgons709.workers.dev/");
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(FakeWebSocket.instances[0].url).toContain(
      "wss://poneleplay-sync.martinsgons709.workers.dev/ws/disco-vip",
    );

    FakeWebSocket.instances[0].simulateOpen();
    FakeWebSocket.instances[0].simulateMessage({
      type: "room:presence",
      connectedClients: { total: 2, master: 1, tv: 1, guest: 0 },
      lanEndpoints: ["ws://192.168.1.44:4321"],
      serverNowMs: Date.now(),
    });

    expect(client.getStatus().lanEndpoints).toEqual(["ws://192.168.1.44:4321"]);
    vi.useRealTimers();
    releaseSyncClient(client);
  });

  it("defaults master role to pure Cloud WS without probing 127.0.0.1, keeping Netlify safe", () => {
    const client = acquireSyncClient({ slug: "bar-cloud", role: "master" });
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(FakeWebSocket.instances[0].url).toContain("wss://poneleplay-sync.workers.dev/ws/bar-cloud");
    expect(FakeWebSocket.instances[0].url).not.toContain("127.0.0.1");

    FakeWebSocket.instances[0].simulateOpen();
    expect(client.getStatus().transport).toBe("cloud");
    expect(client.getStatus().preferenceMode).toBe("cloud");

    releaseSyncClient(client);
  });

  it("runs Direct P2P mode over BroadcastChannel alongside Cloud mirror without leaving Cloud", () => {
    const channels = new Map<string, Set<{ onmessage: ((ev: { data: unknown }) => void) | null }>>();
    class FakeBroadcastChannel {
      name: string;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      constructor(name: string) {
        this.name = name;
        if (!channels.has(name)) channels.set(name, new Set());
        channels.get(name)!.add(this);
      }
      postMessage(data: unknown) {
        for (const peer of channels.get(this.name) ?? []) {
          if (peer !== this) peer.onmessage?.({ data });
        }
      }
      close() {
        channels.get(this.name)?.delete(this);
      }
    }
    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel as unknown as typeof BroadcastChannel);

    const master = acquireSyncClient({ slug: "direct-room", role: "master", mode: "direct" });
    const tv = acquireSyncClient({ slug: "direct-room", role: "tv", mode: "direct" });
    expect(FakeWebSocket.instances).toHaveLength(2);
    const masterWs = FakeWebSocket.instances[0];
    const tvWs = FakeWebSocket.instances[1];
    masterWs.simulateOpen();
    tvWs.simulateOpen();

    expect(masterWs.url).toContain("direct=1");
    expect(master.getStatus().transport).toBe("direct");

    const tvPreloads: string[] = [];
    const tvGos: string[] = [];
    tv.on("sync:preload", (m) => {
      tvPreloads.push(m.barrierId);
      tv.sendReady(m.barrierId);
    });
    tv.on("sync:go", (m) => {
      tvGos.push(m.barrierId);
    });
    master.on("sync:preload", (m) => {
      master.sendReady(m.barrierId);
    });

    master.sendCommand("play_now", {
      track: {
        itemId: "i1",
        trackId: "t1",
        title: "Tema Directo",
        artist: "PonelePlay",
        youtubeVideoId: "abc123xyz",
        durationSeconds: 180,
      },
    });

    expect(tvPreloads).toHaveLength(1);
    expect(tvGos).toEqual(tvPreloads);
    // Cloud WS stayed open and received a snapshot_sync mirror, never disconnected
    expect(masterWs.sent.some((m) => m.includes('"room:snapshot_sync"') && m.includes('"direct"'))).toBe(true);

    releaseSyncClient(master);
    releaseSyncClient(tv);
  });

  it("connects PoneleSyncClient to window.location host/port (not 4321 or Cloudflare) when __PONELEPLAY_RUNTIME__='local'", () => {
    delete process.env.NEXT_PUBLIC_SYNC_WS_URL;
    delete process.env.NEXT_PUBLIC_LAN_HUB_PORT;
    (globalThis as { __PONELEPLAY_RUNTIME__?: string }).__PONELEPLAY_RUNTIME__ = "local";
    (globalThis as { __PONELEPLAY_LAN_PORT__?: number }).__PONELEPLAY_LAN_PORT__ = 3004;
    vi.stubGlobal("location", new URL("http://192.168.1.77:3004/panel/bar-local"));

    const master = acquireSyncClient({ slug: "bar-local", role: "master" });
    expect(master.hasTargetsConfigured()).toBe(true);
    expect(FakeWebSocket.instances).toHaveLength(1);
    const wsUrl = FakeWebSocket.instances[0].url;
    expect(wsUrl).toContain("ws://192.168.1.77:3004/ws/bar-local");
    expect(wsUrl).not.toContain(":4321");
    expect(wsUrl).not.toContain("workers.dev");

    FakeWebSocket.instances[0].simulateOpen();
    expect(master.getStatus().transport).toBe("lan");
    releaseSyncClient(master);
  });

  it("uses localhost/127.0.0.1 window.location for master and wss: on https LAN proxy when local runtime is active", () => {
    (globalThis as { __PONELEPLAY_RUNTIME__?: string }).__PONELEPLAY_RUNTIME__ = "local";
    vi.stubGlobal("location", new URL("https://salon.local/tv/bar-tls"));

    const tv = acquireSyncClient({ slug: "bar-tls", role: "tv" });
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(FakeWebSocket.instances[0].url).toContain("wss://salon.local:443/ws/bar-tls");
    releaseSyncClient(tv);

    FakeWebSocket.instances = [];
    vi.stubGlobal("location", new URL("http://localhost:3007/panel/bar-local"));
    const master = acquireSyncClient({ slug: "bar-local", role: "master" });
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(FakeWebSocket.instances[0].url).toContain("ws://localhost:3007/ws/bar-local");
    releaseSyncClient(master);
  });

  it("notifySyncRoom invokes __poneleplayLocalSyncNotifier and skips external HTTP when PONELEPLAY_RUNTIME='local'", async () => {
    process.env.PONELEPLAY_RUNTIME = "local";
    const fetchMock = vi.fn().mockRejectedValue(new Error("Should never fetch Cloudflare in local mode"));
    vi.stubGlobal("fetch", fetchMock);

    const localCalls: Array<{ slug: string; options: unknown }> = [];
    (globalThis as { __poneleplayLocalSyncNotifier?: unknown }).__poneleplayLocalSyncNotifier = (
      slug: string,
      options: unknown,
    ) => {
      localCalls.push({ slug, options });
    };

    const result = await notifySyncRoom("bar-local", {
      partyEvent: { type: "party_duel_start" },
      refreshFromOrigin: true,
    });

    expect(result).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(localCalls).toEqual([
      {
        slug: "bar-local",
        options: {
          partyEvent: { type: "party_duel_start" },
          refreshFromOrigin: true,
        },
      },
    ]);
  });

  it("enforces strict local-only sync preferences and empty STUN servers when local runtime is active", () => {
    process.env.NEXT_PUBLIC_SYNC_WS_URL = "wss://poneleplay-sync.workers.dev";
    (globalThis as { __PONELEPLAY_RUNTIME__?: string }).__PONELEPLAY_RUNTIME__ = "local";
    (globalThis as { __PONELEPLAY_LAN_PORT__?: number }).__PONELEPLAY_LAN_PORT__ = 3005;
    vi.stubGlobal("location", new URL("http://127.0.0.1:3005/panel/bar-local"));

    // Simulate stale "cloud" value left in localStorage from a prior cloud session
    const store = new Map<string, string>([[SYNC_PREFERENCE_STORAGE_KEY, "cloud"]]);
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
      clear: () => {
        store.clear();
      },
    });

    expect(getSavedSyncPreferenceMode()).toBe("lan");

    setSavedSyncPreferenceMode("cloud");
    expect(store.get(SYNC_PREFERENCE_STORAGE_KEY)).toBe("lan");

    const client = acquireSyncClient({ slug: "bar-local", role: "master", mode: "cloud" });
    expect(client.getPreferenceMode()).toBe("lan");
    client.setPreferenceMode("cloud");
    expect(client.getPreferenceMode()).toBe("lan");
    client.setRuntimeCloudWsUrl("wss://poneleplay-sync.workers.dev");

    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(FakeWebSocket.instances[0].url).toContain("ws://127.0.0.1:3005/ws/bar-local");
    expect(FakeWebSocket.instances[0].url).not.toContain("workers.dev");

    // Local WebRTC must not ping Cloudflare/Google STUN servers
    const rtcConfig = getRtcConfiguration();
    expect(rtcConfig.iceServers).toEqual([]);

    releaseSyncClient(client);
  });
});
