import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LanQrCard } from "@/components/local/LanQrCard";
import { PanelAudioEngine } from "@/components/panel/panel-audio-engine";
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

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
    delete (window as unknown as { YT?: unknown }).YT;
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
});
