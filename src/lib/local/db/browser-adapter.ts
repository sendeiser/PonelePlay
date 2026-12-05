export interface LocalBrowserQueryError {
  message: string;
  code?: string;
}

export interface LocalBrowserQueryResult<T = unknown> {
  data: T;
  error: LocalBrowserQueryError | null;
  count?: number | null;
}

export interface LocalBrowserUser {
  id: string;
  email: string | null;
  name?: string;
  role?: "owner" | "staff";
  venueId?: string;
  venueSlug?: string;
  is_anonymous?: boolean;
  user_metadata?: Record<string, unknown>;
}

export interface LocalBrowserSession {
  user: LocalBrowserUser;
  access_token?: string;
  expiresAt?: number;
}

export interface LocalBrowserRealtimeChannel {
  topic: string;
  state: string;
  on: (...args: unknown[]) => LocalBrowserRealtimeChannel;
  subscribe: (cb?: (status: string) => void) => LocalBrowserRealtimeChannel;
  send: (msg: unknown) => Promise<"ok">;
  unsubscribe: () => Promise<"ok">;
}

type AuthChangeEvent = "INITIAL_SESSION" | "SIGNED_IN" | "SIGNED_OUT" | "TOKEN_REFRESHED";
type AuthStateListener = (event: AuthChangeEvent, session: LocalBrowserSession | null) => void;

type WireFilter =
  | { kind: "eq" | "neq" | "gt" | "gte" | "lt" | "lte"; col: string; value: unknown }
  | { kind: "in"; col: string; values: unknown[] }
  | { kind: "is"; col: string; value: null | boolean }
  | { kind: "not"; col: string; op: string; value: unknown }
  | { kind: "like" | "ilike"; col: string; pattern: string }
  | { kind: "or"; expr: string };

interface WireOrder {
  col: string;
  ascending?: boolean;
  nullsFirst?: boolean;
}

const ANON_STORAGE_KEY = "pp_local_anon_id";

function generateBrowserUuid(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `guest-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

function readStoredAnonId(): string | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage.getItem(ANON_STORAGE_KEY);
    }
  } catch {
    // Ignore storage access errors
  }
  return null;
}

function writeStoredAnonId(id: string | null): void {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      if (id) window.localStorage.setItem(ANON_STORAGE_KEY, id);
      else window.localStorage.removeItem(ANON_STORAGE_KEY);
    }
  } catch {
    // Ignore storage access errors
  }
}

class LocalBrowserQueryBuilder<Row = Record<string, unknown>, Result = Row[]>
  implements PromiseLike<LocalBrowserQueryResult<Result>>
{
  private readonly table: string;
  private operation: "select" | "insert" | "update" | "upsert" | "delete" = "select";
  private selectExpr = "*";
  private selectOptions: { count?: "exact" | "planned" | "estimated"; head?: boolean } | undefined;
  private returnRows = false;
  private values: unknown = undefined;
  private upsertOptions: { onConflict?: string; ignoreDuplicates?: boolean } | undefined;
  private filters: WireFilter[] = [];
  private orders: WireOrder[] = [];
  private limitValue: number | null = null;
  private rangeValue: { from: number; to: number } | null = null;
  private singleMode: "none" | "single" | "maybeSingle" = "none";
  private cachedPromise: Promise<LocalBrowserQueryResult<Result>> | null = null;

  constructor(table: string) {
    this.table = table;
  }

  select(
    columns = "*",
    options?: { count?: "exact" | "planned" | "estimated"; head?: boolean },
  ): LocalBrowserQueryBuilder<Row, Row[]> {
    this.selectExpr = columns || "*";
    this.selectOptions = options;
    this.returnRows = true;
    return this as unknown as LocalBrowserQueryBuilder<Row, Row[]>;
  }

  insert(values: Record<string, unknown> | Array<Record<string, unknown>>): this {
    this.operation = "insert";
    this.values = values;
    return this;
  }

  update(values: Record<string, unknown>): this {
    this.operation = "update";
    this.values = values;
    return this;
  }

  upsert(
    values: Record<string, unknown> | Array<Record<string, unknown>>,
    options?: { onConflict?: string; ignoreDuplicates?: boolean },
  ): this {
    this.operation = "upsert";
    this.values = values;
    this.upsertOptions = options;
    return this;
  }

  delete(): this {
    this.operation = "delete";
    return this;
  }

  eq(col: string, value: unknown): this {
    this.filters.push({ kind: "eq", col, value });
    return this;
  }

  neq(col: string, value: unknown): this {
    this.filters.push({ kind: "neq", col, value });
    return this;
  }

  gt(col: string, value: unknown): this {
    this.filters.push({ kind: "gt", col, value });
    return this;
  }

  gte(col: string, value: unknown): this {
    this.filters.push({ kind: "gte", col, value });
    return this;
  }

  lt(col: string, value: unknown): this {
    this.filters.push({ kind: "lt", col, value });
    return this;
  }

  lte(col: string, value: unknown): this {
    this.filters.push({ kind: "lte", col, value });
    return this;
  }

  in(col: string, values: unknown[]): this {
    this.filters.push({ kind: "in", col, values });
    return this;
  }

  is(col: string, value: null | boolean): this {
    this.filters.push({ kind: "is", col, value });
    return this;
  }

  not(col: string, op: string, value: unknown): this {
    this.filters.push({ kind: "not", col, op, value });
    return this;
  }

  like(col: string, pattern: string): this {
    this.filters.push({ kind: "like", col, pattern });
    return this;
  }

  ilike(col: string, pattern: string): this {
    this.filters.push({ kind: "ilike", col, pattern });
    return this;
  }

  or(expr: string): this {
    this.filters.push({ kind: "or", expr });
    return this;
  }

  order(col: string, options?: { ascending?: boolean; nullsFirst?: boolean }): this {
    this.orders.push({
      col,
      ascending: options?.ascending,
      nullsFirst: options?.nullsFirst,
    });
    return this;
  }

  limit(count: number): this {
    this.limitValue = count;
    return this;
  }

  range(from: number, to: number): this {
    this.rangeValue = { from, to };
    return this;
  }

  single(): LocalBrowserQueryBuilder<Row, Row | null> {
    this.singleMode = "single";
    return this as unknown as LocalBrowserQueryBuilder<Row, Row | null>;
  }

  maybeSingle(): LocalBrowserQueryBuilder<Row, Row | null> {
    this.singleMode = "maybeSingle";
    return this as unknown as LocalBrowserQueryBuilder<Row, Row | null>;
  }

  then<TResult1 = LocalBrowserQueryResult<Result>, TResult2 = never>(
    onfulfilled?:
      | ((value: LocalBrowserQueryResult<Result>) => TResult1 | PromiseLike<TResult1>)
      | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    if (!this.cachedPromise) {
      this.cachedPromise = this.execute();
    }
    return this.cachedPromise.then(onfulfilled, onrejected);
  }

  private async execute(): Promise<LocalBrowserQueryResult<Result>> {
    try {
      const res = await fetch("/api/local/query", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({
          table: this.table,
          operation: this.operation,
          select: this.selectExpr,
          selectOptions: this.selectOptions,
          returnRows: this.returnRows,
          values: this.values,
          upsertOptions: this.upsertOptions,
          filters: this.filters,
          orders: this.orders,
          limit: this.limitValue,
          range: this.rangeValue,
          singleMode: this.singleMode,
        }),
      });

      const body = (await res.json().catch(() => null)) as LocalBrowserQueryResult<Result> | null;
      if (!body) {
        return {
          data: null as unknown as Result,
          error: { message: `Query failed (${res.status})`, code: String(res.status) },
        };
      }
      if (!res.ok && !body.error) {
        return {
          data: null as unknown as Result,
          error: { message: `Query failed (${res.status})`, code: String(res.status) },
        };
      }
      return body;
    } catch (err) {
      return {
        data: null as unknown as Result,
        error: {
          message: err instanceof Error ? err.message : "Network error",
          code: "FETCH_ERROR",
        },
      };
    }
  }
}

/**
 * Browser-safe local runtime client compatible with Supabase's `.from()`, `.rpc()`, `.auth`,
 * `.channel()`, and `.storage` surface. Routes queries/RPCs/auth via `/api/local/*` over `fetch`.
 */
export function createLocalBrowserClient() {
  const listeners = new Set<AuthStateListener>();
  const channels = new Map<string, LocalBrowserRealtimeChannel>();
  let memoryAnonId: string | null = readStoredAnonId();

  function notifyListeners(event: AuthChangeEvent, session: LocalBrowserSession | null): void {
    for (const listener of listeners) {
      try {
        listener(event, session);
      } catch {
        // Ignore subscriber errors
      }
    }
  }

  async function fetchAuthState(): Promise<{
    user: LocalBrowserUser | null;
    session: LocalBrowserSession | null;
  }> {
    try {
      const res = await fetch("/api/local/auth", {
        method: "GET",
        credentials: "same-origin",
      });
      if (!res.ok) {
        return { user: null, session: null };
      }
      const data = (await res.json().catch(() => null)) as {
        user?: LocalBrowserUser | null;
        session?: LocalBrowserSession | null;
      } | null;
      return {
        user: data?.user ?? null,
        session: data?.session ?? null,
      };
    } catch {
      return { user: null, session: null };
    }
  }

  function getOrKeepAnonId(): string | null {
    if (!memoryAnonId) {
      memoryAnonId = readStoredAnonId();
    }
    return memoryAnonId;
  }

  return {
    from<Row = Record<string, unknown>>(table: string) {
      return new LocalBrowserQueryBuilder<Row, Row[]>(table);
    },

    async rpc(
      fnName: string,
      params: Record<string, unknown> = {},
    ): Promise<{ data: unknown; error: LocalBrowserQueryError | null }> {
      try {
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
        };
        const anonId = getOrKeepAnonId();
        if (anonId) {
          headers["x-poneleplay-participant-id"] = anonId;
        }

        const res = await fetch("/api/local/rpc", {
          method: "POST",
          headers,
          credentials: "same-origin",
          body: JSON.stringify({ fnName, params }),
        });

        const body = (await res.json().catch(() => null)) as {
          data?: unknown;
          error?: LocalBrowserQueryError | null;
        } | null;

        if (!body) {
          return {
            data: null,
            error: { message: `RPC failed (${res.status})`, code: String(res.status) },
          };
        }
        return {
          data: body.data ?? null,
          error: body.error ?? (!res.ok ? { message: `RPC failed (${res.status})`, code: String(res.status) } : null),
        };
      } catch (err) {
        return {
          data: null,
          error: {
            message: err instanceof Error ? err.message : "Network error",
            code: "FETCH_ERROR",
          },
        };
      }
    },

    auth: {
      async getSession(): Promise<{
        data: { session: LocalBrowserSession | null };
        error: LocalBrowserQueryError | null;
      }> {
        const authState = await fetchAuthState();
        if (authState.session) {
          return { data: { session: authState.session }, error: null };
        }
        const anonId = getOrKeepAnonId();
        if (anonId) {
          return {
            data: {
              session: {
                user: { id: anonId, email: null, is_anonymous: true },
                access_token: "local-anon",
              },
            },
            error: null,
          };
        }
        return { data: { session: null }, error: null };
      },

      async getUser(): Promise<{
        data: { user: LocalBrowserUser | null };
        error: LocalBrowserQueryError | null;
      }> {
        const authState = await fetchAuthState();
        return { data: { user: authState.user }, error: null };
      },

      async signInWithPassword(credentials: {
        email: string;
        password: string;
      }): Promise<{
        data: { user: LocalBrowserUser | null; session: LocalBrowserSession | null };
        error: LocalBrowserQueryError | null;
      }> {
        try {
          const res = await fetch("/api/local/auth", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "same-origin",
            body: JSON.stringify({
              action: "login",
              email: credentials.email,
              password: credentials.password,
            }),
          });
          const body = (await res.json().catch(() => null)) as {
            ok?: boolean;
            error?: string;
            code?: string;
            user?: LocalBrowserUser;
            session?: LocalBrowserSession;
          } | null;

          if (!res.ok || !body?.ok || !body.user || !body.session) {
            return {
              data: { user: null, session: null },
              error: {
                message: body?.error || "Invalid login credentials",
                code: body?.code || String(res.status),
              },
            };
          }

          notifyListeners("SIGNED_IN", body.session);
          return {
            data: { user: body.user, session: body.session },
            error: null,
          };
        } catch (err) {
          return {
            data: { user: null, session: null },
            error: {
              message: err instanceof Error ? err.message : "Failed to fetch",
              code: "FETCH_ERROR",
            },
          };
        }
      },

      async signInAnonymously(): Promise<{
        data: { user: LocalBrowserUser; session: LocalBrowserSession };
        error: null;
      }> {
        let anonId = getOrKeepAnonId();
        if (!anonId) {
          anonId = generateBrowserUuid();
          memoryAnonId = anonId;
          writeStoredAnonId(anonId);
        }
        const user: LocalBrowserUser = { id: anonId, email: null, is_anonymous: true };
        const session: LocalBrowserSession = { user, access_token: "local-anon" };
        return { data: { user, session }, error: null };
      },

      async signUp(input: {
        email: string;
        password: string;
        options?: { data?: { venue_name?: string; venue_slug?: string } };
      }): Promise<{
        data: { user: LocalBrowserUser | null; session: LocalBrowserSession | null };
        error: LocalBrowserQueryError | null;
      }> {
        try {
          const res = await fetch("/api/local/auth", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "same-origin",
            body: JSON.stringify({
              action: "setup",
              email: input.email,
              password: input.password,
              venueName: input.options?.data?.venue_name || "Mi Local",
              slug: input.options?.data?.venue_slug,
            }),
          });
          const body = (await res.json().catch(() => null)) as {
            ok?: boolean;
            error?: string;
            code?: string;
            user?: LocalBrowserUser;
            session?: LocalBrowserSession;
          } | null;

          if (!res.ok || !body?.ok || !body.user || !body.session) {
            return {
              data: { user: null, session: null },
              error: {
                message: body?.error || "Error al crear la cuenta",
                code: body?.code || String(res.status),
              },
            };
          }

          notifyListeners("SIGNED_IN", body.session);
          return {
            data: { user: body.user, session: body.session },
            error: null,
          };
        } catch (err) {
          return {
            data: { user: null, session: null },
            error: {
              message: err instanceof Error ? err.message : "Failed to fetch",
              code: "FETCH_ERROR",
            },
          };
        }
      },

      async signOut(): Promise<{ error: null }> {
        try {
          await fetch("/api/local/auth", {
            method: "DELETE",
            credentials: "same-origin",
          });
        } catch {
          // Proceed with local cleanup even if network fails
        }
        memoryAnonId = null;
        writeStoredAnonId(null);
        notifyListeners("SIGNED_OUT", null);
        return { error: null };
      },

      onAuthStateChange(callback: AuthStateListener): {
        data: { subscription: { unsubscribe: () => void } };
      } {
        listeners.add(callback);
        void fetchAuthState().then(({ session }) => {
          if (listeners.has(callback)) {
            callback("INITIAL_SESSION", session);
          }
        });
        return {
          data: {
            subscription: {
              unsubscribe() {
                listeners.delete(callback);
              },
            },
          },
        };
      },
    },

    storage: {
      from(bucket: string) {
        void bucket;
        return {
          getPublicUrl(storagePath: string) {
            return {
              data: {
                publicUrl: `/api/audio?path=${encodeURIComponent(storagePath)}`,
              },
            };
          },
          async createSignedUrl(storagePath: string) {
            return {
              data: {
                signedUrl: `/api/audio?path=${encodeURIComponent(storagePath)}`,
              },
              error: null,
            };
          },
          async upload(
            storagePath: string,
            fileBody: Blob | File | Uint8Array | ArrayBuffer | string,
            options?: { upsert?: boolean; contentType?: string },
          ) {
            try {
              const formData = new FormData();
              const blob =
                typeof Blob !== "undefined" && fileBody instanceof Blob
                  ? fileBody
                  : new Blob([fileBody as BlobPart], {
                      type: options?.contentType || "audio/mpeg",
                    });
              const fileName = storagePath.split("/").pop() || "track.mp3";
              formData.append("file", blob, fileName);
              formData.append("path", storagePath);
              if (options?.upsert) {
                formData.append("upsert", "1");
              }

              const res = await fetch("/api/local/upload", {
                method: "POST",
                credentials: "same-origin",
                body: formData,
              });
              const json = (await res.json().catch(() => null)) as {
                ok?: boolean;
                path?: string;
                error?: string;
              } | null;

              if (!res.ok || !json?.ok || !json.path) {
                return {
                  data: null,
                  error: {
                    message: json?.error || `Upload failed (${res.status})`,
                  },
                };
              }

              return {
                data: {
                  path: json.path,
                  id: json.path,
                  fullPath: `${bucket}/${json.path}`,
                },
                error: null,
              };
            } catch (err) {
              return {
                data: null,
                error: {
                  message: err instanceof Error ? err.message : "Upload failed",
                },
              };
            }
          },
          async remove() {
            return {
              data: [],
              error: null,
            };
          },
        };
      },
    },

    channel(topic: string): LocalBrowserRealtimeChannel {
      const existing = channels.get(topic);
      if (existing) return existing;

      const stub: LocalBrowserRealtimeChannel = {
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
          channels.delete(topic);
          return "ok";
        },
      };
      channels.set(topic, stub);
      return stub;
    },

    async removeChannel(ch: LocalBrowserRealtimeChannel) {
      if (ch?.topic) {
        channels.delete(ch.topic);
      }
      return "ok" as const;
    },

    getChannels(): LocalBrowserRealtimeChannel[] {
      return Array.from(channels.values());
    },
  };
}
