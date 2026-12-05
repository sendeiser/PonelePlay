import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

const { cookiesMock, nightDashboardMock, panelShellMock } = vi.hoisted(() => ({
  cookiesMock: vi.fn(),
  nightDashboardMock: vi.fn(({ slug, role }: { slug: string; role: string }) => (
    <div data-testid="night-dashboard" data-slug={slug} data-role={role} />
  )),
  panelShellMock: vi.fn(
    ({
      slug,
      role,
      isLocal,
      children,
    }: {
      slug: string;
      role: string;
      isLocal?: boolean;
      children?: React.ReactNode;
    }) => (
      <div
        data-testid="panel-shell"
        data-slug={slug}
        data-role={role}
        data-local={String(Boolean(isLocal))}
      >
        {children}
      </div>
    ),
  ),
}));

vi.mock("@/app/globals.css", () => ({}));
vi.mock("next/font/google", () => ({
  DM_Sans: () => ({ variable: "--font-dm-sans" }),
  Outfit: () => ({ variable: "--font-outfit" }),
  Space_Mono: () => ({ variable: "--font-space-mono" }),
}));
vi.mock("next/headers", () => ({
  cookies: (...args: unknown[]) => cookiesMock(...args),
}));
vi.mock("@/components/pwa-provider", () => ({
  PwaProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock("@/components/theme-provider", () => ({
  ThemeProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock("@/components/panel/night-dashboard", () => ({
  NightDashboard: (props: { slug: string; role: string }) => nightDashboardMock(props),
}));
vi.mock("@/components/panel/panel-shell", () => ({
  PanelShell: (props: {
    slug: string;
    role: string;
    isLocal?: boolean;
    children?: React.ReactNode;
  }) => panelShellMock(props),
}));
vi.mock("next/image", () => ({
  // eslint-disable-next-line @next/next/no-img-element
  default: (props: Record<string, unknown>) => <img alt={String(props.alt ?? "")} />,
}));
vi.mock("@/lib/api/owner-ops", () => ({
  fetchNightSummary: vi.fn().mockResolvedValue(null),
  venueQrUrl: (origin: string, slug: string) => `${origin}/p/${slug}`,
}));
vi.mock("@/lib/api/party-control", () => ({
  fetchServerPartyConfig: vi.fn().mockResolvedValue({
    partyConfig: {
      venueType: "bar",
      partyMode: "hybrid_turbo",
      votesPerGuest: 0,
      minVotesToQueue: 1,
      allowDedications: true,
      allowGuestKaraoke: true,
      turboCooldownSeconds: 180,
      dedicationStyle: "neon",
      dedicationRepeats: 2,
    },
  }),
  getStoredPartyConfig: vi.fn().mockReturnValue({
    venueType: "bar",
    partyMode: "hybrid_turbo",
    votesPerGuest: 0,
    minVotesToQueue: 1,
    allowDedications: true,
    allowGuestKaraoke: true,
    turboCooldownSeconds: 180,
    dedicationStyle: "neon",
    dedicationRepeats: 2,
  }),
  normalizePartyConfigPatch: vi.fn((p: unknown) => p),
  saveStoredPartyConfig: vi.fn(),
  updatePartyConfig: vi.fn().mockResolvedValue({ ok: true }),
}));
vi.mock("@/lib/api/supabase/browser", () => ({
  createBrowserSupabase: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
        }),
      }),
    }),
  }),
}));

import { LanQrCard } from "@/components/local/LanQrCard";
import { PanelAudioEngine } from "@/components/panel/panel-audio-engine";
import { SettingsManager } from "@/components/panel/settings-manager";
import RootLayout from "@/app/layout";
import PanelLayout from "@/app/panel/[slug]/layout";
import PanelPage from "@/app/panel/[slug]/page";
import { LOCAL_SESSION_COOKIE_NAME, signSessionToken } from "@/lib/local/auth/session";
import type { PlayerTrack } from "@/lib/api/player";

vi.mock("qrcode", () => ({
  default: {
    toDataURL: vi.fn().mockResolvedValue("data:image/png;base64,AAA"),
    toString: vi.fn().mockResolvedValue("<svg></svg>"),
  },
}));

const TRACK_1: PlayerTrack = {
  itemId: "qi-1",
  trackId: "t-1",
  title: "Track One",
  artist: "Artist One",
  source: "youtube",
  durationSeconds: 210,
  youtubeVideoId: "vidOne11111",
  voteCount: 1,
};

const TRACK_2: PlayerTrack = {
  itemId: "qi-2",
  trackId: "t-2",
  title: "Track Two",
  artist: "Artist Two",
  source: "youtube",
  durationSeconds: 180,
  youtubeVideoId: "vidTwo22222",
  voteCount: 2,
};

describe("Task 6 UI regressions: LanQrCard fetch loop & PanelAudioEngine local TV_ONLY progress reset", () => {
  const originalFetch = globalThis.fetch;
  const origRuntime = process.env.PONELEPLAY_RUNTIME;
  const origPublicRuntime = process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME;
  const origLanPort = process.env.PONELEPLAY_LAN_PORT;
  const origSessionSecret = process.env.PONELEPLAY_SESSION_SECRET;

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
    delete (window as unknown as { YT?: unknown }).YT;
    delete (globalThis as { __PONELEPLAY_RUNTIME__?: unknown }).__PONELEPLAY_RUNTIME__;
    delete (globalThis as { __PONELEPLAY_LAN_PORT__?: unknown }).__PONELEPLAY_LAN_PORT__;
    if (origRuntime === undefined) delete process.env.PONELEPLAY_RUNTIME;
    else process.env.PONELEPLAY_RUNTIME = origRuntime;
    if (origPublicRuntime === undefined) delete process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME;
    else process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME = origPublicRuntime;
    if (origLanPort === undefined) delete process.env.PONELEPLAY_LAN_PORT;
    else process.env.PONELEPLAY_LAN_PORT = origLanPort;
    if (origSessionSecret === undefined) delete process.env.PONELEPLAY_SESSION_SECRET;
    else process.env.PONELEPLAY_SESSION_SECRET = origSessionSecret;
    cookiesMock.mockReset();
    nightDashboardMock.mockClear();
    panelShellMock.mockClear();
    vi.restoreAllMocks();
  });

  it("LanQrCard fetches /api/local/runtime-info only once on mount and does not re-fetch when switching interface", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        ok: true,
        runtime: "local",
        lanIp: "192.168.1.50",
        lanUrl: "http://192.168.1.50:3000",
        lanHosts: ["192.168.1.50", "10.0.0.12"],
        port: 3000,
      }),
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    render(<LanQrCard slug="billar-aurora" venueName="Billar Aurora" />);

    await waitFor(() => {
      expect(screen.getByText("http://192.168.1.50:3000/p/billar-aurora")).toBeInTheDocument();
    });

    // Must not trigger a second fetch after setSelectedHost(data.lanIp)
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Switching interface in <select> updates URL locally without re-fetching
    const select = screen.getByRole("combobox");
    fireEvent.change(select, { target: { value: "10.0.0.12" } });

    await waitFor(() => {
      expect(screen.getByText("http://10.0.0.12:3000/p/billar-aurora")).toBeInTheDocument();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("PanelAudioEngine resets progress to 0 on track switch in local TV_ONLY mode and preserves elapsed when toggling CABINA_ONLY -> TV_ONLY", async () => {
    vi.useFakeTimers();

    const ytCtor = vi.fn();
    (window as unknown as { YT: unknown }).YT = { Player: ytCtor };

    const onProgress = vi.fn();
    const onTrackEnded = vi.fn();

    const { rerender, container } = render(
      <PanelAudioEngine
        slug="billar-aurora"
        currentTrack={TRACK_1}
        isPaused={false}
        volume={80}
        isMuted={true}
        audioRouting="TV_ONLY"
        isLocalRuntime={true}
        onTrackEnded={onTrackEnded}
        onProgress={onProgress}
      />,
    );

    // Local TV_ONLY skips YouTube iframe mount entirely
    expect(ytCtor).not.toHaveBeenCalled();
    expect(container.querySelector("iframe")).toBeNull();

    // Advance 5 seconds on TRACK_1 -> progress counts up
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    const lastBeforeSwitch = onProgress.mock.calls.at(-1)?.[0] as number;
    expect(lastBeforeSwitch).toBeGreaterThanOrEqual(4.5);

    // Switch to TRACK_2 while remaining in local TV_ONLY -> timer must reset to ~0
    onProgress.mockClear();
    rerender(
      <PanelAudioEngine
        slug="billar-aurora"
        currentTrack={TRACK_2}
        isPaused={false}
        volume={80}
        isMuted={true}
        audioRouting="TV_ONLY"
        isLocalRuntime={true}
        onTrackEnded={onTrackEnded}
        onProgress={onProgress}
      />,
    );

    act(() => {
      vi.advanceTimersByTime(240);
    });
    const firstAfterSwitch = onProgress.mock.calls[0]?.[0] as number;
    expect(firstAfterSwitch).toBeLessThan(1);

    // Switching routing CABINA_ONLY -> TV_ONLY on the SAME track does NOT reset elapsed time
    rerender(
      <PanelAudioEngine
        slug="billar-aurora"
        currentTrack={TRACK_2}
        isPaused={false}
        volume={80}
        isMuted={false}
        audioRouting="CABINA_ONLY"
        isLocalRuntime={true}
        onTrackEnded={onTrackEnded}
        onProgress={onProgress}
      />,
    );
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    const beforeRoutingToggle = onProgress.mock.calls.at(-1)?.[0] as number;
    expect(beforeRoutingToggle).toBeGreaterThanOrEqual(2.5);

    onProgress.mockClear();
    rerender(
      <PanelAudioEngine
        slug="billar-aurora"
        currentTrack={TRACK_2}
        isPaused={false}
        volume={80}
        isMuted={true}
        audioRouting="TV_ONLY"
        isLocalRuntime={true}
        onTrackEnded={onTrackEnded}
        onProgress={onProgress}
      />,
    );
    act(() => {
      vi.advanceTimersByTime(240);
    });
    const afterRoutingToggle = onProgress.mock.calls[0]?.[0] as number;
    expect(afterRoutingToggle).toBeGreaterThanOrEqual(beforeRoutingToggle);
  });

  it("SettingsManager makes zero /api/local/runtime-info fetches in Cloud mode", async () => {
    delete process.env.PONELEPLAY_RUNTIME;
    delete process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME;
    delete (globalThis as { __PONELEPLAY_RUNTIME__?: unknown }).__PONELEPLAY_RUNTIME__;

    const fetchSpy = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/panel/settings")) {
        return {
          ok: true,
          json: async () => ({
            venue: { id: "v-1", name: "Cloud Bar", accent_color: "#6366F1", join_message: "Hola" },
            settings: {
              explicit_filter_enabled: true,
              explicit_keywords: [],
              max_song_duration_seconds: 480,
              max_proposals_per_participant: 3,
              max_queue_size: 30,
              voting_rounds_enabled: true,
              voting_round_seconds: 180,
            },
          }),
        } as Response;
      }
      return { ok: false, status: 404, json: async () => ({ ok: false }) } as Response;
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    render(<SettingsManager slug="cloud-bar" />);

    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining("/api/panel/settings"),
        expect.anything(),
      );
    });

    const runtimeInfoCalls = fetchSpy.mock.calls.filter((c) =>
      String(c[0]).includes("/api/local/runtime-info"),
    );
    expect(runtimeInfoCalls).toHaveLength(0);
  });

  it("RootLayout injects window.__PONELEPLAY_RUNTIME__='local' ONLY when isLocalRuntime() is true", () => {
    delete process.env.PONELEPLAY_RUNTIME;
    delete process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME;
    const cloudHtml = renderToStaticMarkup(
      <RootLayout>
        <div>App</div>
      </RootLayout>,
    );
    expect(cloudHtml).not.toContain("__PONELEPLAY_RUNTIME__");

    process.env.PONELEPLAY_RUNTIME = "local";
    process.env.PONELEPLAY_LAN_PORT = "3006";
    const localHtml = renderToStaticMarkup(
      <RootLayout>
        <div>App</div>
      </RootLayout>,
    );
    expect(localHtml).toContain('window.__PONELEPLAY_RUNTIME__="local"');
    expect(localHtml).toContain("window.__PONELEPLAY_LAN_PORT__=3006");
  });

  it("PanelLayout & PanelPage default role to 'staff' when local without valid session and derive role from local session", async () => {
    process.env.PONELEPLAY_RUNTIME = "local";
    process.env.PONELEPLAY_SESSION_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    // 1. Missing session cookie in local mode -> least-privilege 'staff'
    cookiesMock.mockResolvedValue({ get: () => undefined });
    const unauthLayoutEl = await PanelLayout({
      params: Promise.resolve({ slug: "mi-bar" }),
      children: <div>Child</div>,
    });
    render(unauthLayoutEl);
    expect(panelShellMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ slug: "mi-bar", role: "staff", isLocal: true }),
    );
    cleanup();

    const unauthPageEl = await PanelPage({
      params: Promise.resolve({ slug: "mi-bar" }),
    });
    render(unauthPageEl);
    expect(nightDashboardMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ slug: "mi-bar", role: "staff" }),
    );
    cleanup();

    // 2. Staff cookie -> 'staff'; Owner cookie -> 'owner'
    const staffToken = signSessionToken({
      userId: "s-1",
      venueId: "v-1",
      role: "staff",
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    cookiesMock.mockResolvedValue({
      get: (name: string) =>
        name === LOCAL_SESSION_COOKIE_NAME ? { value: staffToken } : undefined,
    });
    const staffPageEl = await PanelPage({ params: Promise.resolve({ slug: "mi-bar" }) });
    render(staffPageEl);
    expect(nightDashboardMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ slug: "mi-bar", role: "staff" }),
    );
    cleanup();

    const ownerToken = signSessionToken({
      userId: "o-1",
      venueId: "v-1",
      role: "owner",
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    cookiesMock.mockResolvedValue({
      get: (name: string) =>
        name === LOCAL_SESSION_COOKIE_NAME ? { value: ownerToken } : undefined,
    });
    const ownerPageEl = await PanelPage({ params: Promise.resolve({ slug: "mi-bar" }) });
    render(ownerPageEl);
    expect(nightDashboardMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ slug: "mi-bar", role: "owner" }),
    );
  });
});
