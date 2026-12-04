import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { getLocalDataDir } from "../runtime";
import { getLocalDb } from "./connection";
import { createLocalQueryClient, type LocalQueryBuilder } from "./query-builder";
import { ensureDbSchemaReady } from "./rpc-schema";
import { executeLocalRpc, type LocalRpcContext, type LocalRpcResult } from "./rpcs";

export interface LocalStorageError {
  message: string;
}

export interface LocalStorageBucket {
  createSignedUrl: (
    storagePath: string,
    expiresInSeconds?: number,
  ) => Promise<{ data: { signedUrl: string } | null; error: LocalStorageError | null }>;
  getPublicUrl: (storagePath: string) => { data: { publicUrl: string } };
  upload: (
    storagePath: string,
    body: Uint8Array | ArrayBuffer | Blob | string,
    options?: { upsert?: boolean; contentType?: string },
  ) => Promise<{
    data: { path: string; id: string; fullPath: string } | null;
    error: LocalStorageError | null;
  }>;
  remove: (
    paths: string[],
  ) => Promise<{ data: Array<{ name: string }> | null; error: LocalStorageError | null }>;
}

export interface LocalRealtimeChannelStub {
  topic: string;
  state: string;
  on: (...args: unknown[]) => LocalRealtimeChannelStub;
  subscribe: (cb?: (status: string) => void) => LocalRealtimeChannelStub;
  send: (msg: unknown) => Promise<"ok">;
  unsubscribe: () => Promise<"ok">;
}

export interface LocalAdminClient {
  from: <Row = Record<string, unknown>>(table: string) => LocalQueryBuilder<Row, Row[]>;
  rpc: (
    fnName: string,
    params?: Record<string, unknown>,
    context?: LocalRpcContext,
  ) => Promise<LocalRpcResult>;
  storage: {
    from: (bucket: string) => LocalStorageBucket;
  };
  channel: (topic: string) => LocalRealtimeChannelStub;
  removeChannel: (channel: LocalRealtimeChannelStub) => Promise<"ok">;
  getChannels: () => LocalRealtimeChannelStub[];
}

const SAFE_BUCKET_RE = /^[a-zA-Z0-9_-]+$/;

function resolveBucketRoot(bucket: string): string {
  const cleanBucket = bucket.trim();
  if (!SAFE_BUCKET_RE.test(cleanBucket)) {
    throw new Error(`Invalid storage bucket: ${bucket}`);
  }
  const mediaRoot = path.resolve(getLocalDataDir(), "media");
  return cleanBucket === "track-audio" ? mediaRoot : path.resolve(mediaRoot, cleanBucket);
}

function resolveSafeObjectPath(bucketRoot: string, rawPath: string): {
  absPath: string;
  relPath: string;
} {
  if (typeof rawPath !== "string") {
    throw new Error("Invalid storage path");
  }
  const normalizedInput = rawPath.replace(/\\/g, "/").trim();
  if (
    !normalizedInput ||
    normalizedInput.includes("\0") ||
    normalizedInput.startsWith("/") ||
    /^[a-zA-Z]:/.test(normalizedInput)
  ) {
    throw new Error(`Unsafe storage path: ${rawPath}`);
  }

  const segments = normalizedInput.split("/").filter(Boolean);
  if (segments.length === 0 || segments.some((seg) => seg === "." || seg === "..")) {
    throw new Error(`Path traversal is not allowed: ${rawPath}`);
  }

  const absRoot = path.resolve(bucketRoot);
  const absPath = path.resolve(absRoot, ...segments);
  const rootPrefix = absRoot.endsWith(path.sep) ? absRoot : `${absRoot}${path.sep}`;
  if (!absPath.startsWith(rootPrefix)) {
    throw new Error(`Resolved storage path escapes media root: ${rawPath}`);
  }

  return {
    absPath,
    relPath: segments.join("/"),
  };
}

async function bodyToBuffer(
  body: Uint8Array | ArrayBuffer | Blob | string,
): Promise<Buffer> {
  if (Buffer.isBuffer(body)) {
    return body;
  }
  if (body instanceof Uint8Array) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  if (body instanceof ArrayBuffer) {
    return Buffer.from(body);
  }
  if (typeof body === "string") {
    return Buffer.from(body, "utf8");
  }
  if (body && typeof (body as Blob).arrayBuffer === "function") {
    const ab = await (body as Blob).arrayBuffer();
    return Buffer.from(ab);
  }
  throw new Error("Unsupported upload body type");
}

/**
 * Creates a server-side Supabase-compatible admin client backed by local SQLite and local disk storage.
 */
export function createLocalAdminClient(explicitDb?: DatabaseSync): LocalAdminClient {
  const resolveDb = (): DatabaseSync => {
    const db = explicitDb ?? getLocalDb();
    ensureDbSchemaReady(db);
    return db;
  };

  return {
    from<T = Record<string, unknown>>(table: string) {
      return createLocalQueryClient(resolveDb()).from<T>(table);
    },

    async rpc(
      fnName: string,
      params: Record<string, unknown> = {},
      context?: LocalRpcContext,
    ): Promise<LocalRpcResult> {
      return executeLocalRpc(resolveDb(), fnName, params, context);
    },

    storage: {
      from(bucket: string): LocalStorageBucket {
        return {
          async createSignedUrl(storagePath: string) {
            try {
              const root = resolveBucketRoot(bucket);
              const { relPath } = resolveSafeObjectPath(root, storagePath);
              const db = resolveDb();
              const track = db
                .prepare("SELECT id FROM tracks WHERE storage_path = ? OR storage_path = ? LIMIT 1")
                .get(storagePath, relPath) as { id: string } | undefined;

              const signedUrl = track?.id
                ? `/api/audio?trackId=${encodeURIComponent(track.id)}`
                : `/api/audio?path=${encodeURIComponent(relPath)}`;

              return { data: { signedUrl }, error: null };
            } catch (err) {
              return {
                data: null,
                error: { message: err instanceof Error ? err.message : "sign_failed" },
              };
            }
          },

          getPublicUrl(storagePath: string) {
            try {
              const root = resolveBucketRoot(bucket);
              const { relPath } = resolveSafeObjectPath(root, storagePath);
              const db = resolveDb();
              const track = db
                .prepare("SELECT id FROM tracks WHERE storage_path = ? OR storage_path = ? LIMIT 1")
                .get(storagePath, relPath) as { id: string } | undefined;

              const publicUrl = track?.id
                ? `/api/audio?trackId=${encodeURIComponent(track.id)}`
                : `/api/audio?path=${encodeURIComponent(relPath)}`;

              return { data: { publicUrl } };
            } catch {
              return { data: { publicUrl: "" } };
            }
          },

          async upload(storagePath, body, options) {
            try {
              const root = resolveBucketRoot(bucket);
              const { absPath, relPath } = resolveSafeObjectPath(root, storagePath);
              if (!options?.upsert && fs.existsSync(absPath)) {
                return {
                  data: null,
                  error: { message: "The resource already exists" },
                };
              }

              const buf = await bodyToBuffer(body);
              fs.mkdirSync(path.dirname(absPath), { recursive: true });
              const tmpPath = `${absPath}.${process.pid}.${Date.now()}.tmp`;
              fs.writeFileSync(tmpPath, buf);
              fs.renameSync(tmpPath, absPath);

              return {
                data: {
                  path: relPath,
                  id: relPath,
                  fullPath: `${bucket}/${relPath}`,
                },
                error: null,
              };
            } catch (err) {
              return {
                data: null,
                error: { message: err instanceof Error ? err.message : "upload_failed" },
              };
            }
          },

          async remove(paths: string[]) {
            try {
              const root = resolveBucketRoot(bucket);
              const removed: Array<{ name: string }> = [];
              for (const raw of paths) {
                const { absPath, relPath } = resolveSafeObjectPath(root, raw);
                if (fs.existsSync(absPath)) {
                  fs.unlinkSync(absPath);
                }
                removed.push({ name: relPath });
              }
              return { data: removed, error: null };
            } catch (err) {
              return {
                data: null,
                error: { message: err instanceof Error ? err.message : "remove_failed" },
              };
            }
          },
        };
      },
    },

    channel(topic: string): LocalRealtimeChannelStub {
      const stub: LocalRealtimeChannelStub = {
        topic,
        state: "joined",
        on() {
          return stub;
        },
        subscribe(cb) {
          cb?.("SUBSCRIBED");
          return stub;
        },
        async send() {
          return "ok";
        },
        async unsubscribe() {
          return "ok";
        },
      };
      return stub;
    },

    async removeChannel() {
      return "ok";
    },

    getChannels() {
      return [];
    },
  };
}
