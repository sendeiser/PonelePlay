import { cookies } from "next/headers";
import { PanelShell } from "@/components/panel/panel-shell";
import type { PanelRole } from "@/lib/domain/permissions";
import { isLocalRuntime } from "@/lib/local/runtime";
import {
  LOCAL_SESSION_COOKIE_NAME,
  verifySessionToken,
} from "@/lib/local/auth/session";

export default async function PanelLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const isLocal = isLocalRuntime();
  let role: PanelRole = isLocal ? "staff" : "owner";

  if (isLocal) {
    const cookieStore = await cookies();
    const token = cookieStore.get(LOCAL_SESSION_COOKIE_NAME)?.value;
    const session = token ? verifySessionToken(token) : null;
    if (session?.role === "owner" || session?.role === "staff") {
      role = session.role;
    }
  }

  return (
    <PanelShell slug={slug} role={role} isLocal={isLocal}>
      {children}
    </PanelShell>
  );
}

