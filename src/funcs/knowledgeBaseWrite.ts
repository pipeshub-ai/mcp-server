/*
 * Hand-written: the knowledge-base and connector calls the hand-written tools need. Speakeasy no
 * longer generates this package, so these share one request path instead of
 * copying a generated func per endpoint.
 */

import { PipeshubCore } from "../core.js";
import { encodeFormQuery, encodeSimple } from "../lib/encodings.js";
import { RequestOptions } from "../lib/sdks.js";
import { extractSecurity, resolveGlobalSecurity } from "../lib/security.js";
import { pathToFunc } from "../lib/url.js";
import { APIError } from "../models/errors/apierror.js";
import {
  ConnectionError,
  InvalidRequestError,
  RequestAbortedError,
  RequestTimeoutError,
  UnexpectedClientError,
} from "../models/errors/httpclienterrors.js";
import { Result } from "../types/fp.js";

type SendResult = Result<
  Response,
  | APIError
  | UnexpectedClientError
  | InvalidRequestError
  | RequestAbortedError
  | RequestTimeoutError
  | ConnectionError
>;

async function send(
  client$: PipeshubCore,
  req: {
    operationID: string;
    oAuth2Scopes: string[];
    method: "GET" | "POST" | "PUT";
    path: string;
    query?: string;
    body?: BodyInit | null;
    json?: boolean;
    accept?: string;
  },
  options?: RequestOptions,
): Promise<SendResult> {
  const headers$ = new Headers({ Accept: req.accept ?? "application/json" });
  // A FormData body must not get a Content-Type here: fetch adds the boundary.
  if (req.json) headers$.set("Content-Type", "application/json");
  const requestSecurity = resolveGlobalSecurity(
    await extractSecurity(client$._options.security),
  );
  const context = {
    options: client$._options,
    baseURL: options?.serverURL ?? client$._baseURL ?? "",
    operationID: req.operationID,
    oAuth2Scopes: req.oAuth2Scopes,
    resolvedSecurity: requestSecurity,
    securitySource: client$._options.security,
    // Writes are not retried: a retried upload would store the files twice.
    retryConfig: options?.retries
      || (req.method === "GET" ? client$._options.retryConfig : undefined)
      || { strategy: "none" as const },
    retryCodes: options?.retryCodes || ["429", "500", "502", "503", "504"],
  };
  const requestRes = client$._createRequest(context, {
    security: requestSecurity,
    method: req.method,
    baseURL: options?.serverURL,
    path: req.path,
    headers: headers$,
    query: req.query ?? "",
    body: req.body ?? null,
    userAgent: client$._options.userAgent,
    timeoutMs: options?.timeoutMs || client$._options.timeoutMs || -1,
  }, options);
  if (!requestRes.ok) return requestRes;
  return client$._do(requestRes.value, {
    context,
    errorCodes: [],
    retryConfig: context.retryConfig,
    retryCodes: context.retryCodes,
  });
}

/** `POST /knowledgeBase` → `{ id, name, … }`. */
export function knowledgeBaseCreate(
  client$: PipeshubCore,
  kbName: string,
  options?: RequestOptions,
): Promise<SendResult> {
  return send(client$, {
    operationID: "createKnowledgeBase",
    oAuth2Scopes: ["kb:write"],
    method: "POST",
    path: pathToFunc("/knowledgeBase")(),
    body: JSON.stringify({ kbName }),
    json: true,
  }, options);
}

/**
 * `GET /knowledgeBase/record/{recordId}` → `{ record: { recordType, updatedAtTimestamp, … } }`:
 * the record's details, without its content. The header asks for the refusals
 * the content route gives as well, such as a source that is turned off.
 */
export function knowledgeBaseGetRecord(
  client$: PipeshubCore,
  recordId: string,
  options?: RequestOptions,
): Promise<SendResult> {
  return send(client$, {
    operationID: "getRecordById",
    oAuth2Scopes: ["kb:read"],
    method: "GET",
    path: pathToFunc("/knowledgeBase/record/{recordId}")({
      recordId: encodeSimple("recordId", recordId, { explode: false, charEncoding: "percent" }),
    }),
  }, { ...options, headers: { "X-Record-Content-Open": "1" } });
}

/** `name` may be a `/`-separated path; the collection stores the file in those folders. */
export type UploadFile = { name: string; bytes: Uint8Array; type: string };

/**
 * `POST /knowledgeBase/{kbId}/upload` (multipart `files`). The answer is an
 * SSE stream of `file:succeeded` / `file:failed` frames, then `done`.
 */
export function knowledgeBaseUpload(
  client$: PipeshubCore,
  kbId: string,
  files: UploadFile[],
  options?: RequestOptions,
): Promise<SendResult> {
  const form = new FormData();
  const now = Date.now();
  for (const f of files) {
    form.append("files", new Blob([f.bytes], { type: f.type }), f.name.slice(f.name.lastIndexOf("/") + 1));
  }
  form.append(
    "files_metadata",
    JSON.stringify(files.map((f) => ({ file_path: f.name, last_modified: now }))),
  );
  return send(client$, {
    operationID: "uploadRecords",
    oAuth2Scopes: ["kb:upload"],
    method: "POST",
    path: pathToFunc("/knowledgeBase/{kbId}/upload")({ kbId }),
    body: form,
    accept: "text/event-stream",
  }, options);
}

/**
 * `GET /knowledgeBase/knowledge-hub/nodes/app/{kbId}?flattened=true` — one page
 * of a collection's records, optionally only those in `indexingStatus`. The
 * response's `pagination.totalItems` counts every match, not just the page.
 */
export function knowledgeHubCollectionRecords(
  client$: PipeshubCore,
  kbId: string,
  query: { limit: number; indexingStatus?: readonly string[] },
  options?: RequestOptions,
): Promise<SendResult> {
  return send(client$, {
    operationID: "getKnowledgeHubChildNodes",
    oAuth2Scopes: ["kb:read"],
    method: "GET",
    path: pathToFunc("/knowledgeBase/knowledge-hub/nodes/app/{kbId}")({ kbId }),
    query: encodeFormQuery({
      flattened: true,
      nodeTypes: "record",
      page: 1,
      limit: query.limit,
      indexingStatus: query.indexingStatus?.join(","),
    }),
  }, options);
}

/** `POST /connectors` → `{ connector: { connectorId, … } }`. */
export function connectorCreate(
  client$: PipeshubCore,
  body: { connectorType: string; instanceName: string; scope: "personal"; authType: string },
  options?: RequestOptions,
): Promise<SendResult> {
  return send(client$, {
    operationID: "createConnectorInstance",
    oAuth2Scopes: ["connector:write"],
    method: "POST",
    path: pathToFunc("/connectors")(),
    body: JSON.stringify({ ...body, config: { auth: {} } }),
    json: true,
  }, options);
}

/** `PUT /connectors/{connectorId}/config/filters-sync`: what the connector syncs and when. */
export function connectorSaveSyncConfig(
  client$: PipeshubCore,
  connectorId: string,
  body: { sync: Record<string, unknown>; filters: Record<string, unknown> },
  options?: RequestOptions,
): Promise<SendResult> {
  return send(client$, {
    operationID: "updateConnectorInstanceFiltersSyncConfig",
    oAuth2Scopes: ["connector:write"],
    method: "PUT",
    path: pathToFunc("/connectors/{connectorId}/config/filters-sync")({ connectorId }),
    body: JSON.stringify(body),
    json: true,
  }, options);
}

/** `POST /connectors/{connectorId}/toggle` with `type: "sync"`: turns syncing on (or off). */
export function connectorToggleSync(
  client$: PipeshubCore,
  connectorId: string,
  options?: RequestOptions,
): Promise<SendResult> {
  return send(client$, {
    operationID: "toggleConnectorInstance",
    oAuth2Scopes: ["connector:sync"],
    method: "POST",
    path: pathToFunc("/connectors/{connectorId}/toggle")({ connectorId }),
    body: JSON.stringify({ type: "sync" }),
    json: true,
  }, options);
}

/** `GET /connectors/{connectorId}` → `{ connector: { status, … } }`; `status` is the sync state. */
export function connectorGetInstance(
  client$: PipeshubCore,
  connectorId: string,
  options?: RequestOptions,
): Promise<SendResult> {
  return send(client$, {
    operationID: "getConnectorInstance",
    oAuth2Scopes: ["connector:read"],
    method: "GET",
    path: pathToFunc("/connectors/{connectorId}")({ connectorId }),
  }, options);
}
