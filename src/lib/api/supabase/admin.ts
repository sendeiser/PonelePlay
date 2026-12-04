import "server-only";
import { createClient } from "@supabase/supabase-js";
import type { Database } from "../../database.types";
import { isLocalRuntime } from "@/lib/local/runtime";
import { createLocalAdminClient } from "@/lib/local/db/admin-adapter";

export function createAdminSupabase() {
  if (isLocalRuntime()) {
    return createLocalAdminClient() as unknown as ReturnType<typeof createClient<Database>>;
  }

  return createClient<Database>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  );
}
