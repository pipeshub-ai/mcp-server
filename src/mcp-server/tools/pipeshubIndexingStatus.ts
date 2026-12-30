// pipeshub_indexing_status — has a collection or a connector (a crawled website)
// finished indexing? The counts are the source's stats, exact at any size and
// without the folder placeholders a web crawl stores (they never index); two
// filtered listings name the pending and failed records.

import { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import { PipeshubCore } from "../../core.js";
import { connectorGetConnectorStats } from "../../funcs/connectorGetConnectorStats.js";
import { connectorGetInstance, knowledgeHubCollectionRecords } from "../../funcs/knowledgeBaseWrite.js";
import { ToolDefinition } from "../tools.js";
import { countsWithheld, errorResult, httpErrorResult, jsonResult, readJson } from "./_helpers.js";

/** Records still in flight, or failed, that the answer names. */
const MAX_LISTED = 25;
const PENDING = ["NOT_STARTED", "QUEUED", "IN_PROGRESS", "PAUSED"] as const;
const FAILED = ["FAILED", "FILE_TYPE_NOT_SUPPORTED", "EMPTY", "ENABLE_MULTIMODAL_MODELS"] as const;
/** Indexing is over for these, and nothing went wrong. An older server ignores a status it does not know. */
const SETTLED = ["COMPLETED", "AUTO_INDEX_OFF", "SKIPPED", "PASSWORD_PROTECTED"] as const;
/** How far a listing is read past internal records before the answer is "unknown". */
const SCAN_PAGE_SIZE = 200;
const SCAN_MAX_PAGES = 5;

const args = {
  collectionId: z.string().uuid().describe(
    "The collection to check (`collectionId` from create or upload), or a web source's `connectorId`.",
  ),
};

type Node = { id?: string; name?: string; indexingStatus?: string | null; reason?: string | null; isInternal?: boolean };

type Listing =
  | { ok: true; records: object[]; preparing: boolean; hasNext: boolean; nextCursor?: string }
  | { ok: false; result: CallToolResult };

/** One page of the matching records, without internal ones (a crawl's folder placeholders). */
async function listRecords(
  client: PipeshubCore,
  kbId: string,
  query: { limit: number; indexingStatus: readonly string[]; cursor?: string },
  signal: AbortSignal,
): Promise<Listing> {
  const r = await knowledgeHubCollectionRecords(client, kbId, query, { fetchOptions: { signal } });
  if (!r.ok) return { ok: false, result: errorResult(`Indexing status: ${r.error.message}`) };
  const httpErr = await httpErrorResult(r.value, "Indexing status");
  if (httpErr) return { ok: false, result: httpErr };
  const body = await readJson<{
    items?: Node[];
    preparing?: boolean;
    pagination?: { hasNext?: boolean; nextCursor?: string | null };
  }>(r.value, "Indexing status");
  if (!body.ok) return { ok: false, result: body.result };
  const page = body.value.items ?? [];
  const { hasNext, nextCursor } = body.value.pagination ?? {};
  return {
    ok: true,
    // The server's copy of the source is not finished: an empty page that names nothing.
    preparing: body.value.preparing === true,
    records: page.filter((n) => n.isInternal !== true).map((n) => ({
      recordId: n.id,
      name: n.name,
      status: n.indexingStatus ?? "UNKNOWN",
      ...(n.reason ? { reason: n.reason } : {}),
    })),
    hasNext: hasNext ?? page.length >= query.limit,
    ...(nextCursor ? { nextCursor } : {}),
  };
}

/**
 * The first matching records that are not internal. The server filters by
 * status only, so a page can hold nothing but a crawl's folder placeholders
 * with a real record behind them. Reads at most `SCAN_MAX_PAGES` pages and
 * stops at the first one with a real record; `complete` is false when pages
 * were left and none was found, so "none" is not known.
 */
async function findRecords(
  client: PipeshubCore,
  kbId: string,
  indexingStatus: readonly string[],
  signal: AbortSignal,
): Promise<{ ok: true; records: object[]; complete: boolean; preparing: boolean } | { ok: false; result: CallToolResult }> {
  let cursor: string | undefined;
  for (let page = 0; page < SCAN_MAX_PAGES; page++) {
    const r = await listRecords(
      client,
      kbId,
      { limit: SCAN_PAGE_SIZE, indexingStatus, ...(cursor ? { cursor } : {}) },
      signal,
    );
    if (!r.ok) return r;
    // An empty page of a source still being prepared says nothing about its records.
    if (r.preparing) return { ok: true, records: [], complete: false, preparing: true };
    if (r.records.length > 0 || !r.hasNext) {
      return { ok: true, records: r.records.slice(0, MAX_LISTED), complete: true, preparing: false };
    }
    if (!r.nextCursor) break;
    cursor = r.nextCursor;
  }
  return { ok: true, records: [], complete: false, preparing: false };
}

type Stats = { total: number; byStatus: Record<string, number>; collection: boolean | undefined };

/**
 * `GET /connectors/{id}/stats`: the same counts the source's settings page shows.
 * `stats: null` when the route withholds them (a 403 `countsWithheld` reads:
 * a server that keeps the counts for the source's managers sends it).
 */
async function sourceStats(
  client: PipeshubCore,
  id: string,
  signal: AbortSignal,
): Promise<{ ok: true; stats: Stats | null } | { ok: false; result: CallToolResult }> {
  const r = await connectorGetConnectorStats(client, { connectorId: id }, { fetchOptions: { signal } });
  if (!r.ok) return { ok: false, result: errorResult(`Indexing status: ${r.error.message}`) };
  if (await countsWithheld(r.value)) {
    await r.value.body?.cancel();
    return { ok: true, stats: null };
  }
  const body = await readJson<{
    data?: { origin?: string; stats?: { total?: number; indexingStatus?: Record<string, number> } };
  }>(
    r.value,
    "Indexing status",
  );
  if (!body.ok) return { ok: false, result: body.result };
  const stats = body.value.data?.stats;
  if (typeof stats?.total !== "number") return { ok: false, result: errorResult("Indexing status: the response carried no counts.") };
  const origin = body.value.data?.origin;
  return {
    ok: true,
    stats: {
      total: stats.total,
      byStatus: stats.indexingStatus ?? {},
      collection: origin === "COLLECTION" ? true : origin === "CONNECTOR" ? false : undefined,
    },
  };
}

/** Said when the stats route withholds the counts from this caller. */
export const COUNTS_WITHHELD_NOTE =
  "The server withholds this source's record counts here: they are for its managers, or the connected app's limit "
  + "leaves out part of the source. So total, pendingCount and failedCount are left out. "
  + "`pending` and `failed` list the records you can open (25 at most each).";

const PREPARING_NOTE =
  "The source is still being prepared, so its records cannot be named yet. Ask again in a moment.";
const NO_RECORDS_NOTE = "No records yet: an upload or a crawl may still be adding them. Keep polling.";
const NONE_VISIBLE_NOTE =
  "No records you can open yet: an upload or a crawl may still be adding them. Keep polling.";
const DONE_UNKNOWN_NOTE =
  "Whether indexing is finished could not be determined, so `done` is left out: the source holds too many "
  + "internal folder records to look past. Stop polling; search it, or ask one of its managers.";
const SYNC_UNKNOWN_NOTE =
  "Whether the source is still syncing could not be read, so `done` is left out: a crawl may still be adding "
  + "records. Stop polling and search what is indexed.";

/** A connector in these states may store more records (a crawl writes pages in batches). */
const RUNNING = new Set(["QUEUED", "SYNCING", "FULL_SYNCING"]);

/**
 * `absent`: no connector by this id for this caller (a 404), which is what a
 * collection answers. `unknown`: the read was refused (a token without
 * connector:read) or failed, so the source may still be syncing.
 */
type SyncState = "syncing" | "idle" | "absent" | "unknown";

async function syncState(client: PipeshubCore, id: string, signal: AbortSignal): Promise<SyncState> {
  const r = await connectorGetInstance(client, id, { fetchOptions: { signal } });
  if (!r.ok) return "unknown";
  if (!r.value.ok) {
    await r.value.body?.cancel();
    return r.value.status === 404 ? "absent" : "unknown";
  }
  const body = await readJson<{ connector?: { status?: string | null } }>(r.value, "Indexing status");
  if (!body.ok) return "unknown";
  return RUNNING.has(body.value.connector?.status ?? "") ? "syncing" : "idle";
}

const sum = (byStatus: Record<string, number>, statuses: readonly string[]) =>
  statuses.reduce((n, s) => n + (byStatus[s] ?? 0), 0);

/** No counts for this caller: answer from the records they can open alone. */
async function answerWithoutCounts(
  client: PipeshubCore,
  id: string,
  firstPending: { records: object[]; hasNext: boolean },
  failed: object[],
  state: SyncState,
  preparingFirst: boolean,
  signal: AbortSignal,
): Promise<CallToolResult> {
  let pending = firstPending.records;
  let done: boolean | undefined = false;
  let note = "";
  let preparing = preparingFirst;
  const syncing = state === "syncing";
  if (pending.length === 0 && !syncing && !preparing) {
    const more = firstPending.hasNext
      ? await findRecords(client, id, PENDING, signal)
      : { ok: true as const, records: [], complete: true, preparing: false };
    if (!more.ok) return more.result;
    pending = more.records;
    if (more.preparing) {
      preparing = true;
    } else if (!more.complete) {
      done = undefined;
      note = DONE_UNKNOWN_NOTE;
    } else if (pending.length === 0) {
      // Nothing pending is also what an empty source looks like, before its first record is stored.
      const settled = failed.length > 0
        ? { ok: true as const, records: failed, complete: true, preparing: false }
        : await findRecords(client, id, SETTLED, signal);
      if (!settled.ok) return settled.result;
      preparing = settled.preparing;
      done = preparing ? false : settled.records.length > 0 ? true : settled.complete ? false : undefined;
      if (done !== true && !preparing) note = settled.complete ? NONE_VISIBLE_NOTE : DONE_UNKNOWN_NOTE;
    }
  }
  // Its records cannot be named yet, so nothing pending proves nothing: keep polling, as the counted answer says.
  if (preparing) {
    done = false;
    note = PREPARING_NOTE;
  } else if (done === true && state === "unknown") {
    // Not `done: false`: the read keeps failing, so a caller would poll a finished source for ever.
    done = undefined;
    note = SYNC_UNKNOWN_NOTE;
  }
  return jsonResult({
    ...(done === undefined ? {} : { done }),
    ...(syncing ? { syncing: true } : {}),
    ...(preparing ? { preparing: true } : {}),
    pending,
    failed,
    note: note ? `${COUNTS_WITHHELD_NOTE} ${note}` : COUNTS_WITHHELD_NOTE,
  });
}

const outputSchema = {
  done: z.boolean().optional(),
  total: z.number().optional(),
  pendingCount: z.number().optional(),
  failedCount: z.number().optional(),
  pending: z.array(z.looseObject({})).optional(),
  failed: z.array(z.looseObject({})).optional(),
};

export const tool$pipeshubIndexingStatus: ToolDefinition<typeof args> = {
  name: "pipeshub_indexing_status",
  description:
    `Indexing progress of a collection or web source. Call after
\`pipeshub_upload\`, then every 15–30 s while \`done\` is false: search
finds only COMPLETED documents. Returns \`{ done, total, pendingCount,
failedCount, pending, failed }\`; tell the user about \`failed\` entries (FAILED,
FILE_TYPE_NOT_SUPPORTED, EMPTY, ENABLE_MULTIMODAL_MODELS, with a \`reason\`).
AUTO_INDEX_OFF and SKIPPED count in \`total\` only. A server may
withhold the counts: \`note\` says so. No \`done\` means unknown:
stop polling and read \`note\`.`,
  scopes: ["read"],
  annotations: {
    title: "Check a PipesHub collection's indexing progress",
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
    readOnlyHint: true,
  },
  args,
  outputSchema,
  tool: async (client, args, ctx) => {
    const [stats, pending, failed, state] = await Promise.all([
      sourceStats(client, args.collectionId, ctx.signal),
      listRecords(client, args.collectionId, { limit: MAX_LISTED, indexingStatus: PENDING }, ctx.signal),
      listRecords(client, args.collectionId, { limit: MAX_LISTED, indexingStatus: FAILED }, ctx.signal),
      syncState(client, args.collectionId, ctx.signal),
    ]);
    if (!stats.ok) return stats.result;
    if (!pending.ok) return pending.result;
    if (!failed.ok) return failed.result;
    if (stats.stats === null) {
      return answerWithoutCounts(
        client, args.collectionId, pending, failed.records, state, pending.preparing || failed.preparing, ctx.signal,
      );
    }
    const { total, byStatus, collection } = stats.stats;
    const pendingCount = sum(byStatus, PENDING);
    const preparing = pending.preparing || failed.preparing;
    // A collection never syncs. A connector's stats with no connector behind them is one this caller cannot see.
    const known: SyncState = collection === true ? "idle"
      : state === "absent" ? (collection === false ? "unknown" : "idle")
      : state;
    const syncing = known === "syncing";
    // Nothing stored is not done: a crawl stores its first page some time after it
    // starts, and while it runs it may store more after these are indexed.
    const done = total > 0 && pendingCount === 0 && !syncing;
    const stateUnread = done && known === "unknown";
    return jsonResult({
      ...(stateUnread ? {} : { done }),
      ...(syncing ? { syncing: true } : {}),
      ...(preparing ? { preparing: true } : {}),
      total,
      pendingCount,
      failedCount: sum(byStatus, FAILED),
      pending: pending.records,
      failed: failed.records,
      ...(preparing ? { note: PREPARING_NOTE }
        : total === 0 ? { note: NO_RECORDS_NOTE }
        : stateUnread ? { note: SYNC_UNKNOWN_NOTE }
        : {}),
    });
  },
};
