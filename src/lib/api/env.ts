import { z } from "zod";

export const PublicEnvSchema = z.object({
  NEXT_PUBLIC_SUPABASE_URL: z.string().url(),
  NEXT_PUBLIC_SUPABASE_ANON_KEY: z.string().min(1),
  NEXT_PUBLIC_APP_URL: z.string().url().optional(),
  PONELEPLAY_RUNTIME: z.string().optional(),
  NEXT_PUBLIC_PONELEPLAY_RUNTIME: z.string().optional(),
});

const emptyToUndefined = (val: unknown) =>
  typeof val === "string" && val.trim() === "" ? undefined : val;

export const LocalPublicEnvSchema = z.object({
  NEXT_PUBLIC_SUPABASE_URL: z.preprocess(emptyToUndefined, z.string().url().optional()),
  NEXT_PUBLIC_SUPABASE_ANON_KEY: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  NEXT_PUBLIC_APP_URL: z.preprocess(emptyToUndefined, z.string().url().optional()),
  PONELEPLAY_RUNTIME: z.string().optional(),
  NEXT_PUBLIC_PONELEPLAY_RUNTIME: z.string().optional(),
});

function resolveRuntimeFlag(source: Record<string, string | undefined>): string | undefined {
  if (source.PONELEPLAY_RUNTIME !== undefined) return source.PONELEPLAY_RUNTIME;
  if (source.NEXT_PUBLIC_PONELEPLAY_RUNTIME !== undefined) {
    return source.NEXT_PUBLIC_PONELEPLAY_RUNTIME;
  }
  if (typeof process !== "undefined" && process.env) {
    return process.env.PONELEPLAY_RUNTIME ?? process.env.NEXT_PUBLIC_PONELEPLAY_RUNTIME;
  }
  return undefined;
}

export function parsePublicEnv(source: Record<string, string | undefined>) {
  const isLocal = resolveRuntimeFlag(source) === "local";
  const schema = isLocal ? LocalPublicEnvSchema : PublicEnvSchema;
  const result = schema.safeParse(source);
  if (!result.success) {
    const missing = result.error.issues.map((i) => i.path.join(".")).join(", ");
    throw new Error(`Missing environment variable: ${missing}`);
  }
  return result.data;
}
