import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerTrack } from "@/lib/api/player";
import { PanelAudioEngine } from "@/components/panel/panel-audio-engine";

vi.mock("@/components/player/youtube-engine", () => ({
  loadYoutubeIframeApi: vi.fn().mockResolvedValue(undefined),
}));

interface FakePlayerEvents {
  onReady?: (ev: { target: FakePlayerInstance }) => void;
  onStateChange?: (ev: { data: number; target: FakePlayerInstance }) => void;
  onError?: (ev: { data: number; target: FakePlayerInstance }) => void;
}

interface FakePlayerInstance {
  loadVideoById: ReturnType<typeof vi.fn>;
  stopVideo: ReturnType<typeof vi.fn>;
  playVideo: ReturnType<typeof vi.fn>;
  pauseVideo: ReturnType<typeof vi.fn>;
  mute: ReturnType<typeof vi.fn>;
  unMute: ReturnType<typeof vi.fn>;
  setVolume: ReturnType<typeof vi.fn>;
  seekTo: ReturnType<typeof vi.fn>;
  getCurrentTime: ReturnType<typeof vi.fn>;
  getDuration: ReturnType<typeof vi.fn>;
  getPlayerState: ReturnType<typeof vi.fn>;
  getVideoData: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
}

const TRACK_1: PlayerTrack = {
  itemId: "item-1",
  trackId: "track-1",
  title: "Soy Favela",
  artist: "La T y La M",
  source: "youtube",
  youtubeVideoId: "4BXIuQWhrZ8",
  durationSeconds: 168,
  voteCount: 0,
};

const TRACK_2: PlayerTrack = {
  itemId: "item-2",
  trackId: "track-2",
  title: "LA VILLA",
  artist: "Ryan Castro",
  source: "youtube",
  youtubeVideoId: "EochZ-iyrqQ",
  durationSeconds: 202,
  voteCount: 0,
};

describe("PanelAudioEngine track auto-advance & recovery", () => {
  let latestEvents: FakePlayerEvents = {};
  let latestPlayer: FakePlayerInstance | null = null;
  let fakeTime = 0;
  let fakeDuration = 168;
  let fakeState = 1;
  let fakeVideoId = "4BXIuQWhrZ8";

  beforeEach(() => {
    vi.useFakeTimers();
    fakeTime = 0;
    fakeDuration = 168;
    fakeState = 1;
    fakeVideoId = "4BXIuQWhrZ8";
    latestEvents = {};
    latestPlayer = null;

    class MockYTPlayer implements FakePlayerInstance {
      loadVideoById = vi.fn(({ videoId }: { videoId: string }) => {
        fakeVideoId = videoId;
      });
      stopVideo = vi.fn();
      playVideo = vi.fn();
      pauseVideo = vi.fn();
      mute = vi.fn();
      unMute = vi.fn();
      setVolume = vi.fn();
      seekTo = vi.fn();
      getCurrentTime = vi.fn(() => fakeTime);
      getDuration = vi.fn(() => fakeDuration);
      getPlayerState = vi.fn(() => fakeState);
      getVideoData = vi.fn(() => ({ video_id: fakeVideoId }));
      destroy = vi.fn();

      constructor(
        _el: unknown,
        opts: { videoId?: string; events?: FakePlayerEvents },
      ) {
        if (opts.videoId) fakeVideoId = opts.videoId;
        latestEvents = opts.events || {};
        latestPlayer = this;
      }
    }

    (window as unknown as { YT: unknown }).YT = {
      Player: MockYTPlayer,
      PlayerState: { ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 },
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete (window as unknown as { YT?: unknown }).YT;
  });

  it("auto-skips after immediate YouTube onError(150) fired 300ms after load", async () => {
    const onTrackEnded = vi.fn();
    render(
      <PanelAudioEngine
        slug="revlov"
        currentTrack={TRACK_1}
        isPaused={false}
        volume={60}
        isMuted={false}
        audioRouting="CABINA_ONLY"
        isLocalRuntime={true}
        onTrackEnded={onTrackEnded}
      />,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latestPlayer).not.toBeNull();

    // Error arrives immediately at 300ms after load (previously dropped because 1200ms < 2000ms)
    await act(async () => {
      vi.advanceTimersByTime(300);
      latestEvents.onError?.({ data: 150, target: latestPlayer! });
    });

    expect(onTrackEnded).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(2200);
    });

    expect(onTrackEnded).toHaveBeenCalledTimes(1);
  });

  it("fires onTrackEnded when YouTube progress stops just below rounded duration (167.52s / 168s)", async () => {
    const onTrackEnded = vi.fn();
    render(
      <PanelAudioEngine
        slug="revlov"
        currentTrack={TRACK_1}
        isPaused={false}
        volume={60}
        isMuted={false}
        audioRouting="CABINA_ONLY"
        isLocalRuntime={true}
        onTrackEnded={onTrackEnded}
      />,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    act(() => {
      latestEvents.onReady?.({ target: latestPlayer! });
    });

    // Simulate playing cleanly well past the 4s initial load guard, then stopping at 167.52s of 168s
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    fakeTime = 167.52;
    fakeDuration = 168;
    fakeState = 2;

    await act(async () => {
      vi.advanceTimersByTime(2400);
    });

    expect(onTrackEnded).toHaveBeenCalledTimes(1);
  });

  it("loads newer pending track inside onReady when track switches before YT.Player finishes initializing", async () => {
    const onTrackEnded = vi.fn();
    const { rerender } = render(
      <PanelAudioEngine
        slug="revlov"
        currentTrack={TRACK_1}
        isPaused={false}
        volume={60}
        isMuted={false}
        audioRouting="CABINA_ONLY"
        isLocalRuntime={true}
        onTrackEnded={onTrackEnded}
      />,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latestPlayer).not.toBeNull();

    // Operator skips to TRACK_2 before onReady has fired on TRACK_1
    rerender(
      <PanelAudioEngine
        slug="revlov"
        currentTrack={TRACK_2}
        isPaused={false}
        volume={60}
        isMuted={false}
        audioRouting="CABINA_ONLY"
        isLocalRuntime={true}
        onTrackEnded={onTrackEnded}
      />,
    );

    act(() => {
      latestEvents.onReady?.({ target: latestPlayer! });
    });

    expect(latestPlayer!.loadVideoById).toHaveBeenCalledWith({
      videoId: "EochZ-iyrqQ",
      startSeconds: 0,
    });
  });
});
