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

type Rec = { id: string; indexingStatus: string; isInternal?: boolean };
const recs = (n: number, indexingStatus: string, isInternal = false): Rec[] =>
  Array.from({ length: n }, (_, i) => ({ id: `${indexingStatus}-${isInternal ? "folder" : "r"}-${i}`, indexingStatus, isInternal }));

/** A server that pages as Knowledge Hub does: filters by status only, and `nextCursor` names the next page. */
const idle = () => Response.json({ success: true, connector: { status: "IDLE" } });
function core(
  stats: () => Response, records: Rec[] = recs(1, "COMPLETED"), listings: URL[] = [], cursors = true, preparing = false,
  instance: () => Response = idle,
) {
  const fetcher = async (input: RequestInfo | URL) => {
    const url = new URL((input as Request).url);
    if (url.pathname === `/api/v1/connectors/${KB}`) return instance();
    if (url.pathname === `/api/v1/connectors/${KB}/stats`) return stats();
    listings.push(url);
    if (preparing) return Response.json({ items: [], pagination: { hasNext: false }, preparing: true });
    const q = url.searchParams;
    const limit = Number(q.get("limit"));
    const start = Number(q.get("cursor") ?? 0);
    const matching = records.filter((r) => q.get("indexingStatus")!.split(",").includes(r.indexingStatus));
    const hasNext = start + limit < matching.length;
    return Response.json({
      items: matching.slice(start, start + limit),
      pagination: { hasNext, ...(hasNext && cursors ? { nextCursor: String(start + limit) } : {}) },
    });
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
      // One note for both codes, so it names both reasons.
      expect(body.note).toContain("its managers");
      expect(body.note).toContain("connected app's limit");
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

describe("pipeshub_indexing_status: done without counts", () => {
  const withheld = err403({ code: "HTTP_FORBIDDEN", message: "m", reasonCode: "MANAGERS_ONLY" });
  const ask = async (records: Rec[], cursors = true) => {
    const listings: URL[] = [];
    const out = await tool$pipeshubIndexingStatus.tool(core(withheld, records, listings, cursors), { collectionId: KB }, ctx());
    expect(out.isError).toBeUndefined();
    return { body: JSON.parse(textOf(out)), listings };
  };

  // A crawl's folder placeholders stay NOT_STARTED, and a page of them hid the real record behind it.
  test("a queued record behind a page of folder placeholders is found, so it is not done", async () => {
    for (const folders of [25, 450]) {
      const { body } = await ask([...recs(folders, "NOT_STARTED", true), ...recs(1, "QUEUED"), ...recs(3, "COMPLETED")]);
      expect(body.done).toBe(false);
      expect(body.pending).toEqual([{ recordId: "QUEUED-r-0", status: "QUEUED" }]);
    }
  });

  test("an indexed source with only placeholders left is done", async () => {
    const { body } = await ask([...recs(450, "NOT_STARTED", true), ...recs(3, "COMPLETED")]);
    expect(body).toMatchObject({ done: true, pending: [], note: COUNTS_WITHHELD_NOTE });
  });

  test("a source with no record to open yet is not done", async () => {
    for (const records of [[], recs(30, "NOT_STARTED", true)]) {
      const { body } = await ask(records);
      expect(body.done).toBe(false);
      expect(body.note).toContain("Keep polling");
    }
  });

  test("a source whose only records failed is done", async () => {
    const { body } = await ask(recs(1, "FAILED"));
    expect(body.done).toBe(true);
    expect(body.failed).toHaveLength(1);
  });

  test("more placeholders than it reads past: done is unknown, after a bounded number of requests", async () => {
    const { body, listings } = await ask([...recs(5000, "NOT_STARTED", true), ...recs(1, "QUEUED")]);
    expect("done" in body).toBe(false);
    expect(body.note).toContain("Stop polling");
    expect(listings).toHaveLength(2 + 5);
  });

  test("a server that gives no cursor for the next page leaves done unknown", async () => {
    const { body, listings } = await ask([...recs(450, "NOT_STARTED", true), ...recs(1, "COMPLETED")], false);
    expect("done" in body).toBe(false);
    expect(listings).toHaveLength(3);
  });

  // While the server's copy of the source is not finished every listing is empty: that is not "nothing pending".
  test("a source still being prepared is not done, and says so", async () => {
    const out = await tool$pipeshubIndexingStatus.tool(core(withheld, [], [], true, true), { collectionId: KB }, ctx());
    const body = JSON.parse(textOf(out));
    expect(body).toMatchObject({ done: false, preparing: true, pending: [], failed: [] });
    expect(body.note).toContain(COUNTS_WITHHELD_NOTE);
    expect(body.note).toContain("still being prepared");
  });

  // An outage is never an absence: a refused or failed sync-state read may hide a crawl still storing pages.
  test("a sync state that cannot be read leaves done out and says so, never done: false", async () => {
    const unread: Array<[string, () => Response]> = [
      ["refused (no connector:read)", () => Response.json({ error: { message: "Insufficient scope" } }, { status: 403 })],
      ["failed", () => new Response("bad gateway", { status: 502 })],
      ["unreadable body", () => new Response("not json", { status: 200 })],
    ];
    for (const [name, instance] of unread) {
      const out = await tool$pipeshubIndexingStatus.tool(
        core(withheld, recs(3, "COMPLETED"), [], true, false, instance), { collectionId: KB }, ctx(),
      );
      const body = JSON.parse(textOf(out));
      expect({ name, hasDone: "done" in body }).toEqual({ name, hasDone: false });
      expect(body.note).toContain(COUNTS_WITHHELD_NOTE);
      expect(body.note).toContain("could not be read");
      expect(body.note).toContain("Stop polling");
    }
  });

  test("an unread sync state keeps a pending record not done", async () => {
    const instance = () => Response.json({ error: { message: "Insufficient scope" } }, { status: 403 });
    const out = await tool$pipeshubIndexingStatus.tool(
      core(withheld, [...recs(1, "QUEUED"), ...recs(3, "COMPLETED")], [], true, false, instance), { collectionId: KB }, ctx(),
    );
    const body = JSON.parse(textOf(out));
    expect(body.done).toBe(false);
    expect(body.note).not.toContain("could not be read");
  });

  // A collection is not a connector: its sync-state read is a 404, and it never syncs.
  test("no connector behind the id (a collection) is done on the records alone", async () => {
    const instance = () => Response.json({ error: { message: "Not found" } }, { status: 404 });
    const out = await tool$pipeshubIndexingStatus.tool(
      core(withheld, recs(3, "COMPLETED"), [], true, false, instance), { collectionId: KB }, ctx(),
    );
    expect(JSON.parse(textOf(out))).toMatchObject({ done: true, note: COUNTS_WITHHELD_NOTE });
  });
});
