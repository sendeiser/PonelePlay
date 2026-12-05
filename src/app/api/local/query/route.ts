import { NextRequest, NextResponse } from "next/server";
import { isLocalRuntime } from "@/lib/local/runtime";
import { getLocalDb } from "@/lib/local/db/connection";
import { ensureDbSchemaReady } from "@/lib/local/db/rpc-schema";
import { createLocalQueryClient, type LocalQueryBuilder } from "@/lib/local/db/query-builder";
import { getLocalSessionFromRequest } from "@/lib/local/auth/session";
import { resolveActiveSessionUser } from "@/lib/local/auth/local-auth-service";

export const dynamic = "force-dynamic";

const ALLOWED_QUERY_TABLES = new Set([
  "venues",
  "venue_settings",
  "venue_playlists",
  "playlist_tracks",
  "tracks",
  "fallback_tracks",
  "queue_items",
  "votes",
  "player_devices",
  "venue_playback_state",
  "night_sessions",
]);

const OPERATOR_ONLY_READ_TABLES = new Set(["player_devices"]);

const OWNER_ONLY_WRITE_TABLES = new Set([
  "venues",
  "venue_settings",
  "venue_playlists",
  "playlist_tracks",
  "tracks",
  "fallback_tracks",
  "player_devices",
]);

type QueryOperation = "select" | "insert" | "update" | "upsert" | "delete";

interface WireFilter {
  kind: "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "in" | "is" | "not" | "like" | "ilike" | "or";
  col?: string;
  op?: string;
  value?: unknown;
  values?: unknown[];
  pattern?: string;
  expr?: string;
}

interface WireOrder {
  col: string;
  ascending?: boolean;
  nullsFirst?: boolean;
}

interface WireQueryPayload {
  table?: unknown;
  operation?: unknown;
  select?: unknown;
  selectOptions?: { count?: "exact" | "planned" | "estimated"; head?: boolean };
  returnRows?: unknown;
  values?: unknown;
  upsertOptions?: { onConflict?: string; ignoreDuplicates?: boolean };
  filters?: unknown;
  orders?: unknown;
  limit?: unknown;
  range?: { from?: unknown; to?: unknown } | null;
  singleMode?: unknown;
}

function stripSensitiveColumns(table: string, data: unknown): unknown {
  if (table !== "player_devices" || !data) return data;
  const cleanRow = (row: unknown) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) return row;
    const copy = { ...(row as Record<string, unknown>) };
    delete copy.token_hash;
    return copy;
  };
  return Array.isArray(data) ? data.map(cleanRow) : cleanRow(data);
}

function applyFilters(builder: LocalQueryBuilder, filters: WireFilter[]): void {
  for (const f of filters) {
    if (!f || typeof f !== "object") continue;
    switch (f.kind) {
      case "eq":
        if (typeof f.col === "string") builder.eq(f.col, f.value);
        break;
      case "neq":
        if (typeof f.col === "string") builder.neq(f.col, f.value);
        break;
      case "gt":
        if (typeof f.col === "string") builder.gt(f.col, f.value);
        break;
      case "gte":
        if (typeof f.col === "string") builder.gte(f.col, f.value);
        break;
      case "lt":
        if (typeof f.col === "string") builder.lt(f.col, f.value);
        break;
      case "lte":
        if (typeof f.col === "string") builder.lte(f.col, f.value);
        break;
      case "in":
        if (typeof f.col === "string" && Array.isArray(f.values)) builder.in(f.col, f.values);
        break;
      case "is":
        if (typeof f.col === "string" && (f.value === null || typeof f.value === "boolean")) {
          builder.is(f.col, f.value);
        }
        break;
      case "not":
        if (typeof f.col === "string" && typeof f.op === "string") {
          builder.not(f.col, f.op, f.value);
        }
        break;
      case "like":
        if (typeof f.col === "string" && typeof f.pattern === "string") builder.like(f.col, f.pattern);
        break;
      case "ilike":
        if (typeof f.col === "string" && typeof f.pattern === "string") builder.ilike(f.col, f.pattern);
        break;
      case "or":
        if (typeof f.expr === "string") builder.or(f.expr);
        break;
    }
  }
}

export async function POST(req: NextRequest) {
  if (!isLocalRuntime()) {
    return NextResponse.json({ data: null, error: { message: "Not found" } }, { status: 404 });
  }

  let body: WireQueryPayload;
  try {
    body = (await req.json()) as WireQueryPayload;
  } catch {
    return NextResponse.json(
      { data: null, error: { message: "Invalid JSON body", code: "400" } },
      { status: 400 },
    );
  }

  const table = typeof body.table === "string" ? body.table.trim() : "";
  if (!table || !ALLOWED_QUERY_TABLES.has(table)) {
    return NextResponse.json(
      { data: null, error: { message: `Table '${table}' is not allowed`, code: "42501" } },
      { status: 403 },
    );
  }

  const rawOp = typeof body.operation === "string" ? body.operation.trim().toLowerCase() : "select";
  if (
    rawOp !== "select" &&
    rawOp !== "insert" &&
    rawOp !== "update" &&
    rawOp !== "upsert" &&
    rawOp !== "delete"
  ) {
    return NextResponse.json(
      { data: null, error: { message: `Unsupported query operation '${rawOp}'`, code: "400" } },
      { status: 400 },
    );
  }
  const operation: QueryOperation = rawOp;

  const db = getLocalDb();
  ensureDbSchemaReady(db);

  const sessionPayload = getLocalSessionFromRequest(req);
  const activeUser = sessionPayload ? resolveActiveSessionUser(sessionPayload, db) : null;

  if (operation !== "select" || OPERATOR_ONLY_READ_TABLES.has(table)) {
    if (!sessionPayload || !activeUser) {
      return NextResponse.json(
        { data: null, error: { message: "Authentication required", code: "401" } },
        { status: 401 },
      );
    }
    if (activeUser.role === "staff" && OWNER_ONLY_WRITE_TABLES.has(table) && operation !== "select") {
      return NextResponse.json(
        { data: null, error: { message: "Owner permission required", code: "42501" } },
        { status: 403 },
      );
    }
  }

  const client = createLocalQueryClient(db);
  const builder = client.from(table);

  if (operation === "insert") {
    builder.insert(body.values as Record<string, unknown> | Array<Record<string, unknown>>);
  } else if (operation === "update") {
    builder.update((body.values ?? {}) as Record<string, unknown>);
  } else if (operation === "upsert") {
    builder.upsert(
      body.values as Record<string, unknown> | Array<Record<string, unknown>>,
      body.upsertOptions,
    );
  } else if (operation === "delete") {
    builder.delete();
  }

  if (operation === "select" || body.returnRows === true) {
    const selectCols = typeof body.select === "string" ? body.select : "*";
    builder.select(selectCols, body.selectOptions);
  }

  if (Array.isArray(body.filters)) {
    applyFilters(builder, body.filters as WireFilter[]);
  }

  if (Array.isArray(body.orders)) {
    for (const o of body.orders as WireOrder[]) {
      if (o && typeof o.col === "string") {
        builder.order(o.col, {
          ascending: o.ascending,
          nullsFirst: o.nullsFirst,
        });
      }
    }
  }

  if (typeof body.limit === "number" && Number.isFinite(body.limit)) {
    builder.limit(body.limit);
  }

  if (body.range && typeof body.range.from === "number" && typeof body.range.to === "number") {
    builder.range(body.range.from, body.range.to);
  }

  if (body.singleMode === "single") {
    builder.single();
  } else if (body.singleMode === "maybeSingle") {
    builder.maybeSingle();
  }

  const result = await builder;
  return NextResponse.json({
    ...result,
    data: stripSensitiveColumns(table, result.data),
  });
}
