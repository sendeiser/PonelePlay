"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { signOutOwner } from "@/lib/api/auth";

interface LogoutButtonProps {
  isCollapsed?: boolean;
  isLocal?: boolean;
}

export function LogoutButton({ isCollapsed, isLocal = false }: LogoutButtonProps) {
  const router = useRouter();
  const [loading, setLoading] = useState(false);

  const handleSignOut = async () => {
    setLoading(true);
    try {
      if (isLocal) {
        const res = await fetch("/api/local/auth", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "signout" }),
        });
        if (!res.ok) {
          throw new Error("No se pudo cerrar la sesión local.");
        }
        router.push("/panel/login");
      } else {
        await signOutOwner();
        router.push("/login");
      }
      router.refresh();
    } catch {
      setLoading(false);
    }
  };

  if (isCollapsed) {
    return (
      <button
        type="button"
        onClick={handleSignOut}
        disabled={loading}
        title={loading ? "Cerrando sesión..." : "Cerrar sesión"}
        aria-label="Cerrar sesión"
        className="mt-auto flex items-center justify-center size-9 mx-auto rounded-xl text-th-danger hover:bg-th-danger-soft transition-colors disabled:opacity-50 cursor-pointer"
      >
        <span className="material-symbols-outlined text-lg">logout</span>
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={handleSignOut}
      disabled={loading}
      className="mt-auto flex items-center gap-2 px-3 py-2 rounded-xl text-left text-xs font-semibold text-th-danger hover:bg-th-danger-soft transition-colors disabled:opacity-50 cursor-pointer"
    >
      <span className="material-symbols-outlined text-base">logout</span>
      <span>{loading ? "Cerrando sesión..." : "Cerrar sesión"}</span>
    </button>
  );
}
