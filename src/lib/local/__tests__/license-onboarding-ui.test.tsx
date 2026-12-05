import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FirstRunWizardModal } from "@/components/local/FirstRunWizardModal";
import { LicenseBanner } from "@/components/local/LicenseBanner";
import { LogoutButton } from "@/components/panel/logout-button";
import { PanelShell } from "@/components/panel/panel-shell";
import PanelLoginPage from "@/app/panel/login/page";

const pushMock = vi.fn();
const replaceMock = vi.fn();
const refreshMock = vi.fn();
const prefetchMock = vi.fn();
const signOutOwnerMock = vi.fn().mockResolvedValue(undefined);

vi.mock("@/lib/api/auth", () => ({
  signOutOwner: (...args: unknown[]) => signOutOwnerMock(...args),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: pushMock,
    replace: replaceMock,
    refresh: refreshMock,
    prefetch: prefetchMock,
  }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/panel/bar-la-esquina",
}));

vi.mock("@/components/theme-toggle", () => ({
  ThemeToggle: () => <button type="button">Theme</button>,
}));

vi.mock("@/components/panel/panel-playback-footer", () => ({
  PanelPlaybackFooter: () => <div data-testid="playback-footer" />,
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
  }),
}));

describe("Task 8 UI: FirstRunWizardModal, LicenseBanner, /panel/login & PanelShell dual-runtime", () => {
  const originalFetch = globalThis.fetch;
  const originalClipboard = navigator.clipboard;

  beforeEach(() => {
    pushMock.mockReset();
    replaceMock.mockReset();
    refreshMock.mockReset();
    prefetchMock.mockReset();
    signOutOwnerMock.mockReset();
    signOutOwnerMock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    Object.defineProperty(navigator, "clipboard", {
      value: originalClipboard,
      configurable: true,
    });
    vi.restoreAllMocks();
  });

  it("FirstRunWizardModal completes 1-step setup, shows machineId with copy & activates PPL1 key offline", async () => {
    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: writeTextMock },
      configurable: true,
    });

    const machineId = "a".repeat(64);
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/local/auth") && init?.method === "POST") {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            slug: "bar-la-esquina",
            venueId: "v-1",
            user: { id: "u-1", role: "owner", venueSlug: "bar-la-esquina" },
          }),
        } as Response;
      }
      if (url.includes("/api/local/license") && (!init?.method || init.method === "GET")) {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            machineId,
            license: {
              valid: true,
              status: "trial",
              plan: "trial_7d",
              code: null,
              machineId,
              limits: { maxTvs: 1, maxGuests: 15 },
              maxTvs: 1,
              maxGuests: 15,
              activatedAt: Date.now(),
              expiresAt: Date.now() + 7 * 86_400_000,
              lastSeenAt: Date.now(),
              clockRollbackDetected: false,
              daysRemaining: 7,
            },
          }),
        } as Response;
      }
      if (url.includes("/api/local/license") && init?.method === "POST") {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            machineId,
            license: {
              valid: true,
              status: "active",
              plan: "monthly",
              code: null,
              machineId,
              limits: { maxTvs: 4, maxGuests: 150 },
              maxTvs: 4,
              maxGuests: 150,
              activatedAt: Date.now(),
              expiresAt: Date.now() + 30 * 86_400_000,
              lastSeenAt: Date.now(),
              clockRollbackDetected: false,
              daysRemaining: 30,
            },
          }),
        } as Response;
      }
      return { ok: false, status: 404, json: async () => ({ ok: false }) } as Response;
    });

    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const onComplete = vi.fn();

    render(<FirstRunWizardModal isOpen={true} onComplete={onComplete} />);

    fireEvent.change(screen.getByLabelText(/Nombre del local/i), {
      target: { value: "Bar La Esquina" },
    });
    fireEvent.change(screen.getByLabelText(/Email del dueño/i), {
      target: { value: "dueno@esquina.com" },
    });
    fireEvent.change(screen.getByLabelText(/Contraseña/i, { selector: "input" }), {
      target: { value: "secreto123" },
    });

    fireEvent.click(screen.getByRole("button", { name: /Crear local/i }));

    await waitFor(() => {
      expect(screen.getByText(machineId)).toBeInTheDocument();
    });

    // Copy machineId
    fireEvent.click(screen.getByRole("button", { name: /Copiar ID/i }));
    await waitFor(() => {
      expect(writeTextMock).toHaveBeenCalledWith(machineId);
    });

    // Paste PPL1 key & activate
    fireEvent.change(screen.getByPlaceholderText(/PPL1\./i), {
      target: { value: "PPL1.fakePayload.fakeSig" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Activar licencia/i }));

    await waitFor(() => {
      expect(
        screen.getByText(/¡Licencia activada! Plan Mensual · 4 TV\(s\) · 150 invitados\./i),
      ).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: /Ir al Panel/i }));
    expect(onComplete).toHaveBeenCalledWith("bar-la-esquina");
  });

  it("LicenseBanner renders trial-expiring warning, allows inline PPL1 activation, and hides when active", async () => {
    const machineId = "b".repeat(64);
    let currentStatus: "trial" | "active" = "trial";

    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        currentStatus = "active";
        return {
          ok: true,
          json: async () => ({
            ok: true,
            machineId,
            license: {
              valid: true,
              status: "active",
              plan: "lifetime",
              code: null,
              machineId,
              limits: { maxTvs: 5, maxGuests: 200 },
              maxTvs: 5,
              maxGuests: 200,
              activatedAt: Date.now(),
              expiresAt: null,
              lastSeenAt: Date.now(),
              clockRollbackDetected: false,
              daysRemaining: null,
            },
          }),
        } as Response;
      }
      return {
        ok: true,
        json: async () => ({
          ok: true,
          machineId,
          license: {
            valid: true,
            status: currentStatus,
            plan: "trial_7d",
            code: null,
            machineId,
            limits: { maxTvs: 1, maxGuests: 15 },
            maxTvs: 1,
            maxGuests: 15,
            activatedAt: Date.now(),
            expiresAt: Date.now() + 2 * 86_400_000,
            lastSeenAt: Date.now(),
            clockRollbackDetected: false,
            daysRemaining: 2,
          },
        }),
      } as Response;
    }) as unknown as typeof fetch;

    render(<LicenseBanner role="owner" />);

    await waitFor(() => {
      expect(screen.getByText(/2 días/i)).toBeInTheDocument();
    });

    // Open inline activation form
    fireEvent.click(screen.getByRole("button", { name: /Activar licencia/i }));
    expect(screen.getByText(machineId)).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText(/PPL1\./i), {
      target: { value: "PPL1.valid.token" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Confirmar activación/i }));

    await waitFor(() => {
      expect(screen.queryByText(/2 días/i)).not.toBeInTheDocument();
    });
  });

  it("/panel/login redirects to /login in cloud mode (404), shows wizard when !setupCompleted, and renders login when setupCompleted", async () => {
    // 1) Cloud mode -> 404 from /api/local/runtime-info -> redirect to /login
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      json: async () => ({ ok: false }),
    }) as unknown as typeof fetch;

    render(<PanelLoginPage />);
    await waitFor(() => {
      expect(replaceMock).toHaveBeenCalledWith("/login");
    });

    cleanup();
    replaceMock.mockReset();

    // 2) Local mode, !setupCompleted -> FirstRunWizardModal
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        runtime: "local",
        setupCompleted: false,
        venue: null,
      }),
    }) as unknown as typeof fetch;

    render(<PanelLoginPage />);
    await waitFor(() => {
      expect(screen.getByLabelText(/Nombre del local/i)).toBeInTheDocument();
    });

    cleanup();

    // 3) Local mode, setupCompleted -> Owner + Staff PIN login form
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/local/runtime-info")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            runtime: "local",
            setupCompleted: true,
            venue: { id: "v-1", name: "Bar Aurora", slug: "bar-aurora" },
          }),
        } as Response;
      }
      if (url.includes("/api/local/auth") && init?.method === "POST") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            user: { id: "u-1", role: "owner", venueSlug: "bar-aurora" },
          }),
        } as Response;
      }
      return { ok: false, status: 404, json: async () => ({ ok: false }) } as Response;
    }) as unknown as typeof fetch;

    render(<PanelLoginPage />);
    await waitFor(() => {
      expect(screen.getByText(/Bar Aurora/i)).toBeInTheDocument();
    });

    // Staff PIN tab switchable
    fireEvent.click(screen.getByRole("button", { name: /PIN/i }));
    expect(screen.getByLabelText(/PIN de personal/i)).toBeInTheDocument();

    // Back to Owner login
    fireEvent.click(screen.getByRole("button", { name: /Dueño/i }));
    fireEvent.change(screen.getByLabelText(/Email/i), {
      target: { value: "owner@aurora.com" },
    });
    fireEvent.change(screen.getByLabelText(/Contraseña/i, { selector: "input" }), {
      target: { value: "secret123" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Ingresar/i }));

    await waitFor(() => {
      expect(pushMock).toHaveBeenCalledWith("/panel/bar-aurora");
    });
  });

  it("PanelShell keeps cloud behavior untouched when isLocal=false (never calls /api/local/*)", async () => {
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    render(
      <PanelShell slug="billar-aurora" role="owner" isLocal={false}>
        <div>Cloud Panel Content</div>
      </PanelShell>,
    );

    expect(screen.getByText("Cloud Panel Content")).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock).not.toHaveBeenCalled();

    // Also detects server-injected window.__PONELEPLAY_RUNTIME__ === "local" without explicit isLocal prop
    cleanup();
    (globalThis as { __PONELEPLAY_RUNTIME__?: unknown }).__PONELEPLAY_RUNTIME__ = "local";
    try {
      const localFetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/local/runtime-info")) {
          return {
            ok: true,
            json: async () => ({ ok: true, runtime: "local", setupCompleted: true, venue: { id: "v", name: "B", slug: "mi-bar" } }),
          } as Response;
        }
        return {
          ok: true,
          json: async () => ({
            ok: true,
            machineId: "a".repeat(64),
            license: {
              valid: true,
              status: "trial",
              plan: "trial_7d",
              code: null,
              machineId: "a".repeat(64),
              maxTvs: 1,
              maxGuests: 15,
              clockRollbackDetected: false,
              daysRemaining: 7,
            },
          }),
        } as Response;
      });
      globalThis.fetch = localFetch as unknown as typeof fetch;

      render(
        <PanelShell slug="mi-bar" role="owner">
          <div>Injected Local Panel</div>
        </PanelShell>,
      );

      await waitFor(() => {
        expect(localFetch).toHaveBeenCalledWith("/api/local/runtime-info", { cache: "no-store" });
      });
    } finally {
      delete (globalThis as { __PONELEPLAY_RUNTIME__?: unknown }).__PONELEPLAY_RUNTIME__;
    }
  });

  it("PanelShell in local mode mounts LicenseBanner and opens FirstRunWizardModal when setupCompleted=false", async () => {
    const machineId = "c".repeat(64);
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/local/runtime-info")) {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            runtime: "local",
            setupCompleted: false,
            venue: null,
          }),
        } as Response;
      }
      if (url.includes("/api/local/license")) {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            machineId,
            license: {
              valid: false,
              status: "expired",
              plan: "trial_7d",
              code: "LICENSE_EXPIRED",
              machineId,
              maxTvs: 1,
              maxGuests: 15,
              clockRollbackDetected: false,
              daysRemaining: 0,
            },
          }),
        } as Response;
      }
      return { ok: false, status: 404, json: async () => ({ ok: false }) } as Response;
    }) as unknown as typeof fetch;

    render(
      <PanelShell slug="mi-bar" role="owner" isLocal={true}>
        <div>Local Panel Content</div>
      </PanelShell>,
    );

    await waitFor(() => {
      expect(screen.getByText(/Tu prueba gratuita de 7 días expiró/i)).toBeInTheDocument();
      expect(screen.getByLabelText(/Nombre del local/i)).toBeInTheDocument();
    });
  });

  it("LogoutButton clears /api/local/auth session cookie and skips signOutOwner when isLocal=true, and uses signOutOwner when isLocal=false", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true }),
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    // 1) Local mode: clears local session via /api/local/auth and redirects to /panel/login
    render(<LogoutButton isLocal={true} />);
    fireEvent.click(screen.getByRole("button", { name: /Cerrar sesión/i }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/local/auth",
        expect.objectContaining({
          method: "POST",
          credentials: "same-origin",
          body: JSON.stringify({ action: "signout" }),
        }),
      );
      expect(pushMock).toHaveBeenCalledWith("/panel/login");
      expect(refreshMock).toHaveBeenCalled();
    });
    expect(signOutOwnerMock).not.toHaveBeenCalled();

    // 2) Cloud mode: calls signOutOwner() and redirects to /login without hitting /api/local/auth
    cleanup();
    fetchMock.mockClear();
    pushMock.mockReset();
    refreshMock.mockReset();

    render(<LogoutButton isLocal={false} />);
    fireEvent.click(screen.getByRole("button", { name: /Cerrar sesión/i }));

    await waitFor(() => {
      expect(signOutOwnerMock).toHaveBeenCalledTimes(1);
      expect(pushMock).toHaveBeenCalledWith("/login");
      expect(refreshMock).toHaveBeenCalled();
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
