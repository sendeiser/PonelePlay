import type { Metadata } from "next";
import { cookies } from "next/headers";
import { NightDashboard } from "@/components/panel/night-dashboard";
import type { PanelRole } from "@/lib/domain/permissions";
import { isLocalRuntime } from "@/lib/local/runtime";
import {
  LOCAL_SESSION_COOKIE_NAME,
  verifySessionToken,
} from "@/lib/local/auth/session";

export const metadata: Metadata = {
  title: "Panel del bar · PonelePlay",
  description: "Noche, códigos, cola y reproductor en un solo lugar.",
};

export default async function PanelPage({
  params,
}: {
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

  return <NightDashboard slug={slug} role={role} />;
}
