import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_EQUALIZER_CONFIG,
  EQ_PREAMP_EXTREME_MAX_DB,
  EQ_PREAMP_SAFE_MAX_DB,
  FLAT_BANDS,
  applyEqualizerPreset,
  computePeakBoostDb,
  dbToLinearGain,
  isHighRiskGain,
  loadEqualizerConfig,
  sanitizeEqualizerConfig,
  saveEqualizerConfig,
  type EqualizerConfig,
} from "@/lib/domain/equalizer";
import { AudioEqualizerModal } from "@/components/panel/audio-equalizer-modal";

describe("Equalizer domain helpers", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("converts dB to accurate linear amplitude gain", () => {
    expect(dbToLinearGain(0)).toBeCloseTo(1, 4);
    expect(dbToLinearGain(6)).toBeCloseTo(1.99526, 4);
    expect(dbToLinearGain(12)).toBeCloseTo(3.98107, 4);
    expect(dbToLinearGain(-6)).toBeCloseTo(0.50118, 4);
  });

  it("clamps preampDb at +6 dB unless boostDisclaimerAccepted is explicitly true", () => {
    const blocked = sanitizeEqualizerConfig({
      enabled: true,
      preampDb: 15,
      boostDisclaimerAccepted: false,
      bands: { "60": 20, "170": -20 },
    });
    expect(blocked.preampDb).toBe(EQ_PREAMP_SAFE_MAX_DB);
    expect(blocked.bands["60"]).toBe(12);
    expect(blocked.bands["170"]).toBe(-12);

    const unlocked = sanitizeEqualizerConfig({
      enabled: true,
      preampDb: 15,
      boostDisclaimerAccepted: true,
      boostDisclaimerAcceptedAt: "2026-12-06T03:00:00Z",
      bands: { ...FLAT_BANDS },
    });
    expect(unlocked.preampDb).toBe(15);

    const cappedExtreme = sanitizeEqualizerConfig({
      enabled: true,
      preampDb: 40,
      boostDisclaimerAccepted: true,
    });
    expect(cappedExtreme.preampDb).toBe(EQ_PREAMP_EXTREME_MAX_DB);
  });

  it("computes peak boost, high-risk state, presets, and localStorage persistence", () => {
    const club = applyEqualizerPreset(DEFAULT_EQUALIZER_CONFIG, "club");
    expect(club.enabled).toBe(true);
    expect(club.preset).toBe("club");
    expect(club.bands["60"]).toBe(5);
    expect(computePeakBoostDb(club)).toBe(7);
    expect(isHighRiskGain(club)).toBe(false);

    const extreme = sanitizeEqualizerConfig({
      ...club,
      preampDb: 8,
      boostDisclaimerAccepted: true,
    });
    expect(isHighRiskGain(extreme)).toBe(true);

    saveEqualizerConfig("revlov", extreme);
    expect(loadEqualizerConfig("revlov")).toEqual(extreme);
  });
});

describe("AudioEqualizerModal speaker-damage caution & disclaimer gate", () => {
  it("caps gain at +6 dB, displays mandatory speaker disclaimer, requires checkbox confirmation, and unlocks up to +18 dB", () => {
    const onChangeSpy = vi.fn();

    function Harness() {
      const [cfg, setCfg] = useState<EqualizerConfig>(DEFAULT_EQUALIZER_CONFIG);
      return (
        <AudioEqualizerModal
          isOpen
          onClose={() => {}}
          config={cfg}
          onChange={(next) => {
            onChangeSpy(next);
            setCfg(next);
          }}
        />
      );
    }

    render(<Harness />);

    const preampSlider = screen.getByLabelText("Ganancia master en dB") as HTMLInputElement;
    // Try dragging above +6 dB without accepting disclaimer -> blocked at +6 dB and prompt appears
    fireEvent.change(preampSlider, { target: { value: "12" } });

    expect(onChangeSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        enabled: true,
        preampDb: 6,
        boostDisclaimerAccepted: false,
      }),
    );

    const dialog = screen.getByRole("alertdialog", {
      name: /Precaución por daño a parlantes/i,
    });
    expect(dialog).toBeInTheDocument();
    expect(dialog.textContent).toMatch(/no se hace cargo/i);

    const acceptBtn = screen.getByRole("button", {
      name: /Aceptar y desbloquear hasta \+18 dB/i,
    });
    expect(acceptBtn).toBeDisabled();

    const checkbox = screen.getByRole("checkbox");
    fireEvent.click(checkbox);
    expect(acceptBtn).toBeEnabled();

    fireEvent.click(acceptBtn);

    expect(onChangeSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        enabled: true,
        preampDb: 12,
        boostDisclaimerAccepted: true,
      }),
    );
    expect(screen.getByText(/Ganancia extrema activa/i)).toBeInTheDocument();
    expect(screen.getByText(/no se hace cargo/i)).toBeInTheDocument();
  });
});

describe("desktop/lib/eq-bridge.js", () => {
  it("sanitizes preamp bounds, detects YouTube URLs, and builds idempotent frame injection script", async () => {
    const eqBridge = require("../../desktop/lib/eq-bridge.js");

    expect(eqBridge.isYoutubeFrameUrl("https://www.youtube.com/embed/4BXIuQWhrZ8")).toBe(true);
    expect(eqBridge.isYoutubeFrameUrl("https://www.youtube-nocookie.com/embed/abc")).toBe(true);
    expect(eqBridge.isYoutubeFrameUrl("http://127.0.0.1:3000/panel/revlov")).toBe(false);

    const safe = eqBridge.sanitizeDesktopEqConfig({
      enabled: true,
      preampDb: 14,
      boostDisclaimerAccepted: false,
      bands: { "60": 15, "10000": -18 },
    });
    expect(safe.preampDb).toBe(6);
    expect(safe.bands["60"]).toBe(12);
    expect(safe.bands["10000"]).toBe(-12);

    const script = eqBridge.buildYoutubeFrameEqScript({
      enabled: true,
      preampDb: 9,
      boostDisclaimerAccepted: true,
      bands: { "60": 6, "170": 3, "400": 0, "1000": 0, "3500": 2, "10000": 4 },
      limiterEnabled: true,
    });
    expect(script).toContain("__PONELEPLAY_YT_EQ__");
    expect(script).toContain("createMediaElementSource");
    expect(script).toContain("createDynamicsCompressor");
    expect(script).toContain('"preampDb":9');
  });
});
