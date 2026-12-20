/*
 * Stamp an x-request-id trace header onto every outbound SDK request, reusing
 * the id bound for the current MCP tool/resource/prompt call (see
 * request-context.ts) so all backend calls from one invocation share it.
 *
 * Format: `mcp-<nanoid>`. No user id: the id is written to every log line, so
 * it must not identify anyone. An id the request already carries (one a host
 * set for its own request) is kept.
 */

import { getRequestContextStore, newRequestId } from "./request-context.js";
import { BeforeRequestContext, BeforeRequestHook } from "./types.js";

const REQUEST_ID_HEADER = "x-request-id";

export class RequestIDHook implements BeforeRequestHook {
  beforeRequest(_hookCtx: BeforeRequestContext, request: Request): Request {
    const store = getRequestContextStore();
    const carried = request.headers.get(REQUEST_ID_HEADER);
    if (carried) {
      if (store) store.sentId = carried;
      return request;
    }

    if (!store) {
      // No bound tool-call context (shouldn't happen in practice).
      request.headers.set(REQUEST_ID_HEADER, newRequestId());
      return request;
    }

    store.finalId ??= `mcp-${store.random}`;
    store.sentId = store.finalId;
    request.headers.set(REQUEST_ID_HEADER, store.finalId);
    return request;
  }
}
