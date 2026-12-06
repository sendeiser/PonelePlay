import { useEffect, useState } from "react";
import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TvStandbyScreen } from "@/components/player/tv-standby-screen";
import { TvPairingModal } from "@/components/player/tv-pairing-modal";
import { TV_PAIRING_BROADCAST_CHANNEL } from "@/lib/api/tv-pairing";

const mockRequestCode = vi.fn();
const mockCheckStatus = vi.fn();

vi.mock("@/lib/api/tv-pairing", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api/tv-pairing")>();
  return {
    ...actual,
    requestTvPairingCode: (...args: unknown[]) => mockRequestCode(...args),
    checkTvPairingStatus: (...args: unknown[]) => mockCheckStatus(...args),
  };
});

vi.mock("@/lib/api/supabase/browser", () => ({
  createBrowserSupabase: () => ({
    getChannels: () => [],
    removeChannel: vi.fn().mockResolvedValue(undefined),
    channel: () => ({
      on: function () {
        return this;
      },
      subscribe: function () {
        return this;
      },
    }),
  }),
}));

vi.mock("qrcode", () => ({
  default: {
    toDataURL: vi.fn().mockResolvedValue("data:image/png;base64,fakeqr"),
  },
}));

vi.mock("next/image", () => ({
  default: ({ alt, src }: { alt: string; src: string }) => (
    // eslint-disable-next-line @next/next/no-img-element
    <img alt={alt} src={src} />
  ),
}));

class FakeBroadcastChannel {
  static channels = new Map<string, Set<FakeBroadcastChannel>>();
  name: string;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  closed = false;

  constructor(name: string) {
    this.name = name;
    let set = FakeBroadcastChannel.channels.get(name);
    if (!set) {
      set = new Set();
      FakeBroadcastChannel.channels.set(name, set);
    }
    set.add(this);
  }

  postMessage(data: unknown) {
    const set = FakeBroadcastChannel.channels.get(this.name);
    if (!set) return;
    for (const peer of set) {
      if (peer !== this && !peer.closed && peer.onmessage) {
        peer.onmessage(new MessageEvent("message", { data }));
      }
    }
  }

  close() {
    this.closed = true;
    FakeBroadcastChannel.channels.get(this.name)?.delete(this);
  }
}

describe("Web TV pairing under 1s parent clock re-renders and BroadcastChannel", () => {
  const originalBroadcastChannel = globalThis.BroadcastChannel;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    FakeBroadcastChannel.channels.clear();
    globalThis.BroadcastChannel = FakeBroadcastChannel as unknown as typeof BroadcastChannel;
    mockRequestCode.mockResolvedValue({
      ok: true,
      code: "356605",
      deviceName: "TV Salón Principal",
      expiresInSeconds: 1800,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.BroadcastChannel = originalBroadcastChannel;
  });

  it("TvStandbyScreen still polls and unlocks even when parent clock ticks every 1000ms with a new inline onPaired function", async () => {
    const onPairedSpy = vi.fn();
    mockCheckStatus.mockResolvedValue({
      ok: true,
      paired: true,
      token: "paired-tv-token-xyz",
      deviceId: "dev-1",
    });

    function TickingHost() {
      const [tick, setTick] = useState(0);
      useEffect(() => {
        const id = setInterval(() => setTick((n) => n + 1), 1000);
        return () => clearInterval(id);
      }, []);

      return (
        <TvStandbyScreen
          slug="revlov"
          venueName="Revlov"
          clock={`22:01:0${tick}`}
          isFullscreen={false}
          toggleFullscreen={() => {}}
          onPaired={(tok) => onPairedSpy(tok, tick)}
        />
      );
    }

    render(<TickingHost />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText("0")).toBeInTheDocument();
    expect(screen.getAllByText("6").length).toBeGreaterThanOrEqual(2);

    // Advance across two 1s clock ticks past the 2000ms poll interval
    await act(async () => {
      vi.advanceTimersByTime(1000);
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(1500);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockCheckStatus).toHaveBeenCalledWith("revlov", "356605");
    expect(onPairedSpy).toHaveBeenCalledWith("paired-tv-token-xyz", expect.any(Number));
  });

  it("TvStandbyScreen unlocks instantaneously when BroadcastChannel delivers tv_paired", async () => {
    const onPairedSpy = vi.fn();
    mockCheckStatus.mockResolvedValue({ ok: true, paired: false });

    render(
      <TvStandbyScreen
        slug="revlov"
        venueName="Revlov"
        clock="22:01:00"
        isFullscreen={false}
        toggleFullscreen={() => {}}
        onPaired={onPairedSpy}
      />,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    act(() => {
      const sender = new FakeBroadcastChannel(TV_PAIRING_BROADCAST_CHANNEL);
      sender.postMessage({
        type: "tv_paired",
        code: "356605",
        slug: "revlov",
        token: "instant-bc-token",
      });
      sender.close();
    });

    expect(onPairedSpy).toHaveBeenCalledWith("instant-bc-token");
  });

  it("TvPairingModal still polls and closes when parent re-renders every 1000ms with new inline callbacks", async () => {
    const onPairedSpy = vi.fn();
    const onCloseSpy = vi.fn();
    mockCheckStatus.mockResolvedValue({
      ok: true,
      paired: true,
      token: "modal-paired-token",
      deviceId: "dev-2",
    });

    function TickingModalHost() {
      const [tick, setTick] = useState(0);
      useEffect(() => {
        const id = setInterval(() => setTick((n) => n + 1), 1000);
        return () => clearInterval(id);
      }, []);

      return (
        <TvPairingModal
          isOpen
          slug="revlov"
          onClose={() => onCloseSpy(tick)}
          onPaired={(tok) => onPairedSpy(tok, tick)}
        />
      );
    }

    render(<TickingModalHost />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      vi.advanceTimersByTime(1000);
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(1500);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockCheckStatus).toHaveBeenCalledWith("revlov", "356605");
    expect(onPairedSpy).toHaveBeenCalledWith("modal-paired-token", expect.any(Number));

    await act(async () => {
      vi.advanceTimersByTime(2600);
    });
    expect(onCloseSpy).toHaveBeenCalled();
  });
});
