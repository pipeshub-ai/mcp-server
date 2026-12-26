import { createHash } from "node:crypto";
import * as z from "zod";
import { PipeshubCore } from "../../core.js";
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
  as: z.enum(["pdf"]).optional().describe(
    "`pdf`: the file as the PDF PipesHub converts it to (presentations).",
  ),
};

type StoredFile = { bytes: Uint8Array; mimeType: string };

/**
 * Files fetched for a preview, kept briefly so the slices of one file come
 * from one download, not one each. Keyed by the caller's credential, so one
 * user's file never answers another's request; bounded in time and bytes.
 */
const fileCache = new Map<string, { file: Promise<StoredFile>; at: number; size: number }>();
/** How long a fetched file serves its slices. */
export const FILE_CACHE_TTL_MS = 2 * 60_000;
/** Bytes all cached files may hold together; the oldest go first. */
export const FILE_CACHE_MAX_BYTES = 200 * 1024 * 1024;

/**
 * Who is asking and for what: the bearer token's digest, the server, the
 * record. A caller without a bearer token (OAuth client credentials, which
 * this server does not recommend) is not cached: its secret stays out of keys.
 */
async function cacheKey(client: PipeshubCore, recordId: string, as: string): Promise<string | undefined> {
  const security: any = await extractSecurity(client._options.security as any);
  const token = typeof security?.bearerAuth === "string" ? security.bearerAuth : "";
  if (!token) return undefined;
  const who = createHash("sha256").update(token).digest("hex");
  // The variant too: the original and its PDF never answer each other.
  return `${who}|${client._baseURL ?? ""}|${recordId}|${as}`;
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
  as: "pdf" | undefined,
  signal: AbortSignal,
): Promise<StoredFile> {
  const request = { recordId, ...(as === "pdf" ? { convertTo: "application/pdf" } : {}) };
  const [result] = await recordsStreamRecordBuffer(client, request, {
    fetchOptions: { signal },
  }).$inspect();
  if (!result.ok) throw new Error(result.error.message);
  const response = result.value;
  if (!response.ok) throw new Error(`Could not load the record (HTTP ${response.status}).`);
  // A file the cache cannot hold would be evicted at once and downloaded
  // again for every slice, so it is refused; the viewer shows the quote.
  const tooLarge = new Error("The file is too large to preview here. Open it in PipesHub.");
  if (Number(response.headers.get("content-length")) > FILE_CACHE_MAX_BYTES) {
    await response.body?.cancel();
    throw tooLarge;
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > FILE_CACHE_MAX_BYTES) throw tooLarge;
  return {
    bytes,
    mimeType: (response.headers.get("content-type") ?? "").split(";")[0] ?? "",
  };
}

/** The record's file: from the cache while it is fresh, else downloaded once. */
export async function previewFile(
  client: PipeshubCore,
  recordId: string,
  signal: AbortSignal,
  as?: "pdf",
): Promise<StoredFile> {
  const key = await cacheKey(client, recordId, as ?? "");
  if (!key) return download(client, recordId, as, signal);
  const now = Date.now();
  evict(now);
  const hit = fileCache.get(key);
  if (hit) return hit.file;
  // The first slice's request may be cancelled; the download must not be
  // tied to it, or the next slice would find a failed entry.
  const file = download(client, recordId, as, AbortSignal.timeout(FILE_CACHE_TTL_MS));
  const entry = { file, at: now, size: 0 };
  fileCache.set(key, entry);
  file.then((f) => {
    entry.size = f.bytes.length;
    evict(Date.now());
  }, () => fileCache.delete(key));
  return file;
}

/** Empties the preview cache: for tests. */
export function clearPreviewCache() {
  fileCache.clear();
}

/**
 * Only the citation viewer calls this: `ui.visibility: ["app"]` hides it
 * from the model in MCP Apps hosts. It returns the record's file as stored,
 * or with `as: "pdf"` converted by PipesHub, in slices that fit in one tool result.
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
      stored = await previewFile(client, args.recordId, ctx.signal, args.as);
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
        bytes: await valueToBase64(slice) ?? "",
        ...(nextOffset < file.length ? { nextOffset } : {}),
      },
    };
  },
};
