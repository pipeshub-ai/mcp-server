import { createHash } from "node:crypto";
import * as z from "zod";
import { PipeshubCore } from "../../core.js";
import { knowledgeBaseGetRecord } from "../../funcs/knowledgeBaseWrite.js";
import { recordsStreamRecordBuffer } from "../../funcs/recordsStreamRecordBuffer.js";
import { extractSecurity } from "../../lib/security.js";
import { valueToBase64 } from "../shared.js";
import { ToolDefinition } from "../tools.js";
import { errorResult } from "./_helpers.js";

/** Largest slice of a file one call returns, before base64. */
export const PREVIEW_CHUNK_BYTES = 512 * 1024;

const args = {
  recordId: z.string().min(1).describe("Record to preview."),
  offset: z.number().int().min(0).default(0).describe(
    "Byte offset of the slice. Pass the previous call's `nextOffset`.",
  ),
};

type StoredFile = { bytes: Uint8Array; mimeType: string; digest: string };

/**
 * Files fetched for a preview, kept briefly so the slices of one file come
 * from one download, not one each. Keyed by the caller's credential, so one
 * user's file never answers another's request; bounded in time and bytes. A
 * file is used again only while the server still gives this caller the record
 * at the same `revision`.
 */
const fileCache = new Map<
  string,
  { file: Promise<StoredFile>; revision: string; at: number; size: number }
>();
/** How long a fetched file serves its slices. */
export const FILE_CACHE_TTL_MS = 2 * 60_000;
/** Bytes all cached files may hold together; the oldest go first. */
export const FILE_CACHE_MAX_BYTES = 200 * 1024 * 1024;
/** Largest file previewed when it cannot be kept, so every slice downloads it again. */
export const UNKEPT_MAX_BYTES = 16 * 1024 * 1024;

/**
 * Who is asking and for what: the bearer token's digest, the server, the
 * record. A caller without a bearer token (OAuth client credentials, which
 * this server does not recommend) is not cached: its secret stays out of keys.
 */
async function cacheKey(client: PipeshubCore, recordId: string): Promise<string | undefined> {
  const security: any = await extractSecurity(client._options.security as any);
  const token = typeof security?.bearerAuth === "string" ? security.bearerAuth : "";
  if (!token) return undefined;
  const who = createHash("sha256").update(token).digest("hex");
  return `${who}|${client._baseURL ?? ""}|${recordId}`;
}

function evict(now: number) {
  let total = 0;
  for (const [key, entry] of [...fileCache].reverse()) {
    if (now - entry.at > FILE_CACHE_TTL_MS || total + entry.size > FILE_CACHE_MAX_BYTES) {
      fileCache.delete(key);
    } else {
      total += entry.size;
    }
  }
}

async function download(
  client: PipeshubCore,
  recordId: string,
  signal: AbortSignal,
  maxBytes = FILE_CACHE_MAX_BYTES,
): Promise<StoredFile> {
  const [result] = await recordsStreamRecordBuffer(client, { recordId }, {
    fetchOptions: { signal },
  }).$inspect();
  if (!result.ok) throw new Error(result.error.message);
  const response = result.value;
  if (!response.ok) throw new Error(`Could not load the record (HTTP ${response.status}).`);
  // A file the cache cannot hold would be evicted at once and downloaded
  // again for every slice, so it is refused; the viewer shows the quote.
  const tooLarge = new Error("The file is too large to preview here. Open it in PipesHub.");
  if (Number(response.headers.get("content-length")) > maxBytes) {
    await response.body?.cancel();
    throw tooLarge;
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > maxBytes) throw tooLarge;
  return {
    bytes,
    mimeType: (response.headers.get("content-type") ?? "").split(";")[0] ?? "",
    digest: createHash("sha256").update(bytes).digest("hex"),
  };
}

/**
 * What the server says now about the record's version, for this caller.
 * `undefined` when it refuses, fails or names no version: the file is then
 * downloaded, so the answer is the content route's own. An artifact always
 * is, because that route has checks for artifacts that this read lacks.
 */
async function currentRevision(
  client: PipeshubCore,
  recordId: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  const result = await knowledgeBaseGetRecord(client, recordId, { fetchOptions: { signal } });
  if (!result.ok) return undefined;
  if (!result.value.ok) {
    // A body that broke off cannot be cancelled; the answer is still "no".
    await result.value.body?.cancel().catch(() => {});
    return undefined;
  }
  const body: any = await result.value.json().catch(() => undefined);
  const { recordType, externalRevisionId, updatedAtTimestamp } = body?.record ?? {};
  if (recordType === "ARTIFACT" || (externalRevisionId ?? updatedAtTimestamp) == null) {
    return undefined;
  }
  return JSON.stringify([externalRevisionId, updatedAtTimestamp]);
}

/** The record's file: from the cache while the record is unchanged, else downloaded once. */
export async function previewFile(
  client: PipeshubCore,
  recordId: string,
  signal: AbortSignal,
): Promise<StoredFile> {
  const key = await cacheKey(client, recordId);
  if (!key) return download(client, recordId, signal);
  // Read before the download: a file replaced in between is then kept under
  // the older revision and downloaded again, never the other way round.
  const revision = await currentRevision(client, recordId, signal);
  const now = Date.now();
  evict(now);
  const hit = fileCache.get(key);
  if (hit && hit.revision === revision) return hit.file;
  fileCache.delete(key);
  if (revision === undefined) return download(client, recordId, signal, UNKEPT_MAX_BYTES);
  // The first slice's request may be cancelled; the download must not be
  // tied to it, or the next slice would find a failed entry.
  const file = download(client, recordId, AbortSignal.timeout(FILE_CACHE_TTL_MS));
  const entry = { file, revision, at: now, size: 0 };
  fileCache.set(key, entry);
  file.then((f) => {
    entry.size = f.bytes.length;
    evict(Date.now());
  }, () => {
    if (fileCache.get(key) === entry) fileCache.delete(key);
  });
  return file;
}

/** Empties the preview cache: for tests. */
export function clearPreviewCache() {
  fileCache.clear();
}

/**
 * Only the citation viewer calls this: `ui.visibility: ["app"]` hides it
 * from the model in MCP Apps hosts. It returns the record's file as stored,
 * in slices that fit in one tool result.
 */
export const tool$pipeshubPreviewRecord: ToolDefinition<typeof args> = {
  name: "pipeshub_preview_record",
  description: "Used by PipesHub's citation viewer only. Do not call it.",
  scopes: ["read"],
  _meta: { ui: { visibility: ["app"] } },
  annotations: {
    title: "Preview a record (citation viewer)",
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
    readOnlyHint: true,
  },
  args,
  tool: async (client, args, ctx) => {
    let stored: StoredFile;
    try {
      stored = await previewFile(client, args.recordId, ctx.signal);
    } catch (err) {
      return errorResult((err as Error).message);
    }
    const file = stored.bytes;
    const offset = Math.min(args.offset, file.length);
    const slice = file.subarray(offset, offset + PREVIEW_CHUNK_BYTES);
    const nextOffset = offset + slice.length;
    return {
      content: [{
        type: "text",
        text: `${slice.length} bytes at ${offset} of ${file.length}.`,
      }],
      structuredContent: {
        mimeType: stored.mimeType,
        totalBytes: file.length,
        offset,
        digest: stored.digest,
        bytes: await valueToBase64(slice) ?? "",
        ...(nextOffset < file.length ? { nextOffset } : {}),
      },
    };
  },
};
