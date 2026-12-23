// pipeshub_indexing_status: the stats route withholds a source's counts from a caller who opens it but does not
// manage it (a 403 whose error.reasonCode is MANAGERS_ONLY or OUTSIDE_APP_LIMIT). Only that answer becomes the
// note; every other refusal or failure stays an error.
import { describe, expect, test } from "bun:test";
import { PipeshubCore } from "../src/core.js";
import { HTTPClient } from "../src/lib/http.js";
import { COUNTS_WITHHELD_NOTE, tool$pipeshubIndexingStatus } from "../src/mcp-server/tools/pipeshubIndexingStatus.js";

const KB = "3f2a9c1e-5b7d-4e8a-9c21-7d4e5f6a8b90";
const ctx = () => ({ signal: new AbortController().signal }) as never;
const textOf = (r: { content: Array<{ text?: string }> }) => r.content.map((c) => c.text ?? "").join("");

function core(stats: () => Response) {
  const fetcher = async (input: RequestInfo | URL) => {
    const url = new URL((input as Request).url);
    if (url.pathname === `/api/v1/connectors/${KB}`) return Response.json({ success: true, connector: { status: "IDLE" } });
    if (url.pathname === `/api/v1/connectors/${KB}/stats`) return stats();
    return Response.json({ items: [], pagination: { totalItems: 0 } });
  };
  return new PipeshubCore({ serverURL: "https://pipeshub.test/api/v1", security: { bearerAuth: "t" }, httpClient: new HTTPClient({ fetcher }) });
}
const run = (stats: () => Response) => tool$pipeshubIndexingStatus.tool(core(stats), { collectionId: KB }, ctx());
const err403 = (error: unknown) => () => Response.json({ error }, { status: 403 });

describe("pipeshub_indexing_status: withheld counts", () => {
  for (const code of ["MANAGERS_ONLY", "OUTSIDE_APP_LIMIT"]) {
    test(`${code} becomes the note, no totals`, async () => {
      const out = await run(err403({ code: "HTTP_FORBIDDEN", message: "m", reasonCode: code }));
      expect(out.isError).toBeUndefined();
      const body = JSON.parse(textOf(out));
      expect(body.note).toBe(COUNTS_WITHHELD_NOTE);
      expect(body.done).toBe(true);
      for (const k of ["total", "pendingCount", "failedCount"]) expect(k in body).toBe(false);
    });
  }
  const errors: Array<[string, () => Response]> = [
    ["another reason code", err403({ code: "HTTP_FORBIDDEN", message: "m", reasonCode: "mcp_tool_unapproved" })],
    ["lower-case code", err403({ message: "m", reasonCode: "managers_only" })],
    ["code at the top level, not under error", () => Response.json({ reasonCode: "MANAGERS_ONLY" }, { status: 403 })],
    ["non-JSON 403", () => new Response("Forbidden", { status: 403 })],
    ["no code", err403({ message: "Insufficient KB permissions" })],
    ["typed code on a 404", () => Response.json({ error: { message: "m", reasonCode: "MANAGERS_ONLY" } }, { status: 404 })],
    ["typed code on a 500", () => Response.json({ error: { message: "m", reasonCode: "MANAGERS_ONLY" } }, { status: 500 })],
  ];
  for (const [name, stats] of errors) {
    test(`${name} stays an error`, async () => {
      const out = await run(stats);
      expect(out.isError).toBe(true);
      expect(textOf(out)).not.toContain(COUNTS_WITHHELD_NOTE);
    });
  }
});
