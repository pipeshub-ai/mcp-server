/*
 * Ambient per-tool-call request-id context (AsyncLocalStorage). Mirrors the
 * pipeshub-ai backend's own request-context pattern (same header name,
 * `x-request-id`) so a single id traces one MCP tool/resource/prompt
 * invocation across every backend HTTP call it makes.
 *
 * `tools.ts` / `resources.ts` / `prompts.ts` are Speakeasy-generated and
 * regenerated on every build, so there is no `next()`-style wrapper point to
 * bind context around a call. Instead `bindNewRequestId` is called from the
 * hand-written `getClient` closure in `server.ts`, which every generated
 * dispatch site calls synchronously as the first thing before invoking a
 * tool/resource/prompt handler — `enterWith` binds the store for the rest of
 * that handler's execution (sync remainder + everything it awaits).
 *
 * Only the random part is fixed here; `requestid.ts`'s hook composes the
 * final id (`mcp-<random>`) on the first outbound request and every later
 * call in the same tool invocation reuses it.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { nanoid } from "nanoid";

export interface RequestContextStore {
  random: string;
  finalId?: string;
  /** The id the latest request of this call went out with: an error that names no id quotes it. */
  sentId?: string;
}

const storage = new AsyncLocalStorage<RequestContextStore>();

/** Bind a fresh request-id context for the remainder of the current async chain. */
export function bindNewRequestId(): void {
  storage.enterWith({ random: nanoid() });
}

export function getRequestContextStore(): RequestContextStore | undefined {
  return storage.getStore();
}

/** One-off id for the rare case a backend call happens with no bound tool-call context. */
export function newRequestId(): string {
  return `mcp-${nanoid()}`;
}
