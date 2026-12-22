import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as z from "zod";
import { createConsoleLogger } from "../src/mcp-server/console-logger.js";
import { createMCPServer } from "../src/mcp-server/server.js";
import { PIPESHUB_INSTRUCTIONS, pipeshubInstructions, SHOW_CITATIONS_STEP } from "../src/mcp-server/instructions.js";
import { CHAT_ENV } from "../src/mcp-server/chat-setting.js";
import { tool$pipeshubAgents } from "../src/mcp-server/tools/pipeshubAgents.js";
import { tool$pipeshubChat } from "../src/mcp-server/tools/pipeshubChat.js";
import { tool$pipeshubDirectory } from "../src/mcp-server/tools/pipeshubDirectory.js";
import { tool$pipeshubDownloadRecord } from "../src/mcp-server/tools/pipeshubDownloadRecord.js";
import { tool$pipeshubGetRecordContent } from "../src/mcp-server/tools/pipeshubGetRecordContent.js";
import { tool$pipeshubSearch } from "../src/mcp-server/tools/pipeshubSearch.js";
import { tool$pipeshubSources } from "../src/mcp-server/tools/pipeshubSources.js";
import { tool$pipeshubCreateCollection } from "../src/mcp-server/tools/pipeshubCreateCollection.js";
import { tool$pipeshubUpload } from "../src/mcp-server/tools/pipeshubUpload.js";
import { tool$pipeshubIndexingStatus } from "../src/mcp-server/tools/pipeshubIndexingStatus.js";
import { tool$pipeshubAddWebSource } from "../src/mcp-server/tools/pipeshubAddWebSource.js";
import { tool$pipeshubConnectSource } from "../src/mcp-server/tools/pipeshubConnectSource.js";
import { tool$pipeshubPreviewRecord } from "../src/mcp-server/tools/pipeshubPreviewRecord.js";
import { tool$pipeshubShowCitations } from "../src/mcp-server/tools/pipeshubShowCitations.js";
import { GetAllUsersRequest$zodSchema } from "../src/models/getallusersop.js";
import { GetUserTeamsRequest$zodSchema } from "../src/models/getuserteamsop.js";
import { PaginationInfo$zodSchema } from "../src/models/paginationinfo.js";
import { CompactPaginationInfo$zodSchema } from "../src/models/compactpaginationinfo.js";

const { tools } = createMCPServer({ logger: createConsoleLogger("error") });

const byName = new Map(tools.map((t: any) => [t.name, t.description as string]));
const names = new Set(byName.keys());

// `tools` carries only name and description, so arg text comes from the
// definitions. A test below keeps this list equal to the registered tools.
const definitions: any[] = [
  tool$pipeshubSources,
  tool$pipeshubChat,
  tool$pipeshubSearch,
  tool$pipeshubDownloadRecord,
  tool$pipeshubGetRecordContent,
  tool$pipeshubDirectory,
  tool$pipeshubAgents,
  tool$pipeshubCreateCollection,
  tool$pipeshubUpload,
  tool$pipeshubIndexingStatus,
  tool$pipeshubConnectSource,
  tool$pipeshubAddWebSource,
  tool$pipeshubPreviewRecord,
  tool$pipeshubShowCitations,
];

/** The JSON schema a host sees for a tool's args, which carries each `.describe()`. */
const argSchema = (name: string): any => {
  const def = definitions.find((d) => d.name === name);
  return def?.args
    ? z.toJSONSchema(z.object(def.args), { unrepresentable: "any" })
    : {};
};

describe("tool descriptions", () => {
  // navigate and lookup have no tool name of their own to be selected on, so
  // the mode literals are the only handle the model has. If a rewrite drops
  // one, the mode becomes unreachable in practice.
  test("every record mode is named in the record tool", () => {
    const desc = byName.get("pipeshub_get_record_content") ?? "";
    for (const mode of ['mode:"content"', 'mode:"thread"', 'mode:"navigate"', 'mode:"lookup"']) {
      expect(desc).toContain(mode);
    }
  });

  // Compensating for the tool name saying "content": other tools have to push
  // structural questions into navigate mode.
  test("search and chat both route structural questions to navigate", () => {
    for (const tool of ["pipeshub_search", "pipeshub_chat"]) {
      expect(byName.get(tool)).toContain('mode:"navigate"');
    }
  });

  // `POST /search` renders no caveat of its own — the "ranked sample" note the
  // agent toolset emits never reaches this path. If a rewrite drops this, the
  // model counts hits to answer "how many" and is silently wrong.
  test("search declares that its result set is incomplete", () => {
    expect(byName.get("pipeshub_search")).toContain("ranked sample");
  });

  // Collection ids in `apps` are dropped by the backend. The description has
  // to name `kb` or the model keeps putting every id in `apps`.
  test("search names the kb scope for collections", () => {
    expect(byName.get("pipeshub_search")).toContain("`kb`");
  });

  // Chat retrieval drops collection ids from `apps` the same way. Its `kb` arg
  // once said "Legacy / unused", which sent every id to `apps`.
  test("chat names the kb scope for collections", () => {
    const filters = argSchema("pipeshub_chat").properties?.filters;
    expect(filters?.properties?.kb?.description).toContain("knowledgeBase");
    expect(filters?.properties?.apps?.description).toContain("`kb`");
  });

  // Plain chat sends no `tools`, so the assistant gets every action the user
  // has connected, and actions default on. The model and the client both have
  // to be told. Fear of actions must not be the reason to avoid chat, so the
  // chat text never routes reading away on that ground.
  test("chat says it can act, that actions default on, and to write only when asked", () => {
    const chat = byName.get("pipeshub_chat") ?? "";
    expect(chat).toContain("It can also act");
    expect(chat).toContain("on unless an admin turns them off");
    expect(chat).toContain("Never ask it to write unless the");
    expect(chat).not.toMatch(/to read[^.]*use `pipeshub_search`/);
    expect(PIPESHUB_INSTRUCTIONS.replace(/\s+/g, " "))
      .toContain("Actions are on unless an admin has turned them off");
    expect(PIPESHUB_INSTRUCTIONS.replace(/\s+/g, " "))
      .toContain("never ask it to write unless the user asked");
    expect(tool$pipeshubChat.annotations?.destructiveHint).toBe(true);
  });

  test("the arg checks see every registered tool", () => {
    expect(definitions.map((d) => d.name).sort()).toEqual([...names].sort());
  });

  // The org-wide `knowledgeBase_<orgId>` hub app is deleted by the KB
  // migration and is not a UUID, so the gateway rejects it. Arg text counts
  // too: the chat `apps` arg carried it after every description was clean.
  test("no description, arg, or the instructions points at knowledgeBase_<orgId>", () => {
    const texts: Array<[string, string]> = [
      ...byName.entries(),
      ...definitions.map((d) =>
        [`${d.name} args`, JSON.stringify(argSchema(d.name))] as [string, string]
      ),
      ["instructions", PIPESHUB_INSTRUCTIONS],
    ];
    for (const [where, text] of texts) {
      expect(`${where}: ${text.includes("knowledgeBase_")}`).toBe(`${where}: false`);
    }
  });

  test("sources does not send modelKey to search, which has no such argument", () => {
    expect(byName.get("pipeshub_sources")).not.toMatch(/pipeshub_search`\s+as\s+`modelKey/);
  });

  // Download is the file as stored, not parsed text. If a rewrite drops the
  // sibling, hosts download a file to answer "what does this doc say?"
  test("download_record routes reading to get_record_content", () => {
    const desc = byName.get("pipeshub_download_record") ?? "";
    expect(desc).toContain("pipeshub_get_record_content");
    expect(desc).toContain('mode:"content"');
    expect(desc.toLowerCase()).toContain("summarize");
    expect(desc).not.toMatch(/opaque/i);
    expect(desc).toContain("application/pdf");
  });

  // Directory looks like "search" to a host. If a rewrite drops the sibling,
  // "find the file" and "who is X" collapse onto the same tool.
  test("directory routes documents to search", () => {
    const desc = byName.get("pipeshub_directory") ?? "";
    expect(desc).toContain("pipeshub_search");
    expect(desc).toContain("documents");
    expect(desc).toContain("empty");
    const search = argSchema("pipeshub_directory").properties?.search?.description
      ?? "";
    expect(search).toContain("list_users");
    expect(search).toContain("list_my_teams");
  });

  test("directory list defaults and next-page flags come from the SDK schemas", () => {
    const usersLimit = GetAllUsersRequest$zodSchema.parse({}).limit;
    const teamsLimit = GetUserTeamsRequest$zodSchema.parse({}).limit;
    expect(typeof usersLimit).toBe("number");
    expect(typeof teamsLimit).toBe("number");

    const limit = argSchema("pipeshub_directory").properties?.limit?.description
      ?? "";
    expect(limit).toContain(`${usersLimit} users`);
    expect(limit).toContain(`${teamsLimit} teams`);

    const userPageKeys = Object.keys(
      z.toJSONSchema(PaginationInfo$zodSchema).properties ?? {},
    );
    const teamPageKeys = Object.keys(
      z.toJSONSchema(CompactPaginationInfo$zodSchema).properties ?? {},
    );
    expect(userPageKeys).toContain("hasNextPage");
    expect(teamPageKeys).toContain("hasNext");

    const desc = byName.get("pipeshub_directory") ?? "";
    expect(desc).toContain("hasNextPage");
    expect(desc).toContain("`hasNext`");
  });
  test("every tool named in a description or in the instructions exists", () => {
    const sources: Array<[string, string]> = [
      ...tools.map((t: any) => [t.name, t.description as string] as [string, string]),
      ["instructions", PIPESHUB_INSTRUCTIONS],
    ];
    for (const [where, text] of sources) {
      for (const referenced of text.match(/pipeshub_[a-z_]+/g) ?? []) {
        expect(`${where} → ${referenced}`)
          .toBe(`${where} → ${names.has(referenced) ? referenced : "UNKNOWN TOOL"}`);
      }
    }
  });
});

// A description that promises more than a tool returns is worse than a short
// one: the model reads the promise and stops looking. Each test below pins a
// sentence that says what the backend actually hands back.
describe("descriptions say what the tools actually return", () => {
  // Descriptions are hard-wrapped, so a phrase can straddle a line break.
  const flat = (name: string) => (byName.get(name) ?? "").replace(/\s+/g, " ");
  // The tool asks for the query as written. A server that ignores that option
  // searches a rewritten and expanded form instead and fetches `limit` vector
  // matches for each one, then expands a match inside a section (a thread, a
  // PR's file change, a table) into every passage of that section. "Number of
  // results" made `limit: 10` look like ten hits.
  test("search's limit is per query, not a cap on records", () => {
    const limit = argSchema("pipeshub_search").properties?.limit?.description ?? "";
    expect(limit).not.toContain("Number of results");
    expect(limit).toContain("searched as written");
    expect(limit).toContain("rewrite plus a few variants, `limit` matches each");
    expect(limit).toContain("more records than `limit`");
  });

  // One entry per record, bounded in size: an agent has to know the list can
  // be cut and how to read the rest.
  test("search says it returns records as text, stays bounded, and pages", () => {
    const desc = flat("pipeshub_search");
    expect(desc).toContain("Returns text, one numbered entry per record");
    expect(desc).toContain("passages (`> `) of `passagesFound`");
    expect(desc).toContain("under 20,000 characters");
    expect(desc).toContain("`offset` set to `nextOffset`");
    const offset = argSchema("pipeshub_search").properties?.offset?.description ?? "";
    expect(offset).toContain("`nextOffset`");
  });

  // Chat's answer is a synthesis of a few passages. Calling it "grounded"
  // invites the model to repeat it as fact.
  test("search does not call chat's answer grounded", () => {
    const desc = flat("pipeshub_search");
    expect(desc).not.toContain("grounds the answer");
    expect(desc).toContain("returns an answer with citations to check");
  });

  test("chat says to confirm specifics in the cited record, and what not found means", () => {
    const chat = flat("pipeshub_chat");
    expect(chat).toContain("synthesis of a few retrieved passages");
    expect(chat).toContain("confirm it in the cited record");
    expect(chat).toMatch(/IDs?, status(es)?, dates?, owners?/);
    expect(chat).toContain("merged or shipped");
    expect(chat).toContain("not in what it read");
  });

  // Content mode reads one record. A Slack record is one burst of messages;
  // thread replies are separate records, and the parent carries only
  // "Reply Count: N". A GitHub PR record carries diffs and changed files.
  test("record content does not promise a complete conversation", () => {
    const desc = flat("pipeshub_get_record_content");
    expect(desc).not.toContain("COMPLETE text");
    expect(desc).toContain("one record");
    expect(desc).toContain("Reply Count: N");
    expect(desc).toContain("separate records");
    expect(desc).toContain("diffs");
    expect(desc).toContain("tool-output limit");
  });

  // `Related` is built from relation edges a connector writes from inside one
  // source. A Slack message that pastes a PR's URL creates no such edge.
  test("navigate's Related is qualified, and discussion is found by search", () => {
    const desc = flat("pipeshub_get_record_content");
    expect(desc).toContain("`Related` lists only links recorded inside a source");
    expect(desc).toContain("not Slack messages or pages that mention");
    expect(desc).toMatch(/search[^.]*number or URL[^.]*Slack/);
    // A Slack-scoped search finds discussion, not a Confluence or Drive page.
    expect(desc).toContain("for pages, search without `apps`");
  });

  // The server instructions go to the host on every initialize, alongside the
  // tool text. A promise retracted from a description but kept here is still
  // made, so each caveat has to be in both places.
  test("the instructions make none of the retracted promises", () => {
    const text = PIPESHUB_INSTRUCTIONS.replace(/\s+/g, " ");
    expect(text).not.toContain("grounds the answer");
    expect(text).not.toContain("COMPLETE content");
    expect(text).not.toContain("never all blocks of a record");
    expect(text).not.toContain("one whole record");
  });

  // The Slack, `Related` and long-record caveats live in the tool text (tested above): the instructions have no
  // room for them once /mcp appends its sections (the budget below).
  test("the instructions carry the same caveats as the tool text", () => {
    const text = PIPESHUB_INSTRUCTIONS.replace(/\s+/g, " ");
    expect(text).toContain("as a lead");
    expect(text).toContain("in the cited record");
    expect(text).toContain("not in what it read");
    expect(text).toContain("one entry per record with up to 3 passages");
  });

  // Most real wrong claims in an evaluation on public Apache data came from
  // the agent going past what it had read (2026-11-01). Each rule here
  // answers one way that happened.
  test("the instructions say to state only what was read", () => {
    const text = PIPESHUB_INSTRUCTIONS.replace(/\s+/g, " ");
    expect(text).toContain("## Say only what you read");
    expect(text).toContain("\"not found in what I searched\"");
    // A complete thread read says "the whole thread (N records)", so the rule names both.
    expect(text).toContain("its `Read:` line says the whole record or thread was shown");
    // A thread read can say "the whole thread" and still report records it
    // could not load, or a channel note that more threads were not read.
    expect(text).toContain("no gap (`Lost:`, unread replies or threads) is reported");
    expect(text).toContain("An extract is not a whole read");
    expect(text).toContain("navigate shows which records exist, not what they say");
    // Lookup resolves only these (the tool's `mode` text, connectorLookupRecordByIdentifier): a title goes to search.
    expect(text).toContain('An issue key, link or ID starts with `mode:"lookup"`');
    expect(text).toContain("A read ending in `Next:` is unfinished");
    expect(text).toContain("Never finish a passage cut off");
    expect(text).toContain("by the date in its own text, not a record's last change");
    expect(text).toContain("A vote's outcome is its result");
    expect(text).toContain("`Summary` and `Topics` lines (model-written)");
    expect(pipeshubInstructions({ chat: false })).toContain("## Say only what you read");
  });

  // Search and read is the default; chat is optional. Decided 2026-10-17 from
  // the v3 eval: with Opus as the agent, search-and-read alone and all tools
  // both found 88% of facts, but adding chat raised wrong claims per answer
  // (0.39 → 0.47), cost (~$0.54 → ~$0.73) and median time (78 s → 97 s).
  // Chat stays registered for clients that cannot run their own loop.
  test("search and read is the default and chat is optional", () => {
    const text = PIPESHUB_INSTRUCTIONS.replace(/\s+/g, " ");
    expect(text).toContain("## Default: search, then read");
    expect(text).toContain("## `pipeshub_chat` is optional");
    expect(text).not.toContain("Default tool: `pipeshub_chat`");
    expect(text).toContain("do NOT answer from your own knowledge");
    expect(flat("pipeshub_chat")).toMatch(/^Optional\./);
    expect(flat("pipeshub_chat")).toContain("answer the question yourself");
    expect(flat("pipeshub_search")).toContain("default first step for a question");
    expect(flat("pipeshub_agents")).not.toContain("use `pipeshub_chat` WITHOUT");
  });

  // Clients may leave chat out (see README "Leaving pipeshub_chat out"). The
  // guidance has to read as a whole without it, so it says so outright.
  test("the instructions allow a client to leave chat out", () => {
    expect(PIPESHUB_INSTRUCTIONS.replace(/\s+/g, " "))
      .toContain("a client may leave chat out");
  });

  // Hosts that show tools in order see search and read before chat.
  test("search and read are registered before chat", () => {
    const order = tools.map((t: any) => t.name as string);
    const at = (n: string) => order.indexOf(n);
    expect(at("pipeshub_search")).toBeLessThan(at("pipeshub_chat"));
    expect(at("pipeshub_get_record_content")).toBeLessThan(at("pipeshub_chat"));
  });

  // The README documents the switch by name; a rename here must not leave it
  // pointing at a variable the server ignores.
  test("the README names the chat switch the server reads", () => {
    const readme = readFileSync(join(import.meta.dir, "..", "README.md"), "utf8");
    const section = readme.split("## Leaving `pipeshub_chat` out")[1]?.split("\n## ")[0] ?? "";
    expect(section).toContain(`${CHAT_ENV}=off`);
    expect(section).toContain(`"${CHAT_ENV}": "off"`);
  });
});

describe("description budget", () => {
  // Every byte here ships to the host on every session and competes with the
  // host's own tools. These ceilings are deliberately close to current size —
  // raising one should be a decision, not a side effect.
  //
  // Raised 2026-08-04, deliberately. Trimming descriptions to fit the previous
  // ceilings cost the concrete routing vocabulary — "epic / story / page /
  // file", "project / space / drive", the "how many / all / every" cases — and
  // hosts measurably stopped selecting navigate, falling back to chat for
  // everything. Selection is lexical: those nouns are what match a user's
  // wording. Budget pressure must not come out of routing text again.
  // Raised again 2026-08-06, deliberately, to carry the routing the platform's
  // own agent loop uses. That loop puts cross-tool arbitration in the system
  // prompt rather than in schemas, so matching it meant a `## Knowledge
  // Sources` block in the instructions (+~1550) plus the "ranked sample"
  // caveat on search (+~400) and depth/pagination guidance on navigate (+~370).
  // Without those, hosts count search hits to answer "how many" and never
  // reach for navigate at all.
  // Raised 2026-10-12, deliberately, by ~600 per tool and ~1000 in total, so
  // the descriptions stop overpromising: content mode reads one record (a
  // Slack burst, not its thread replies; a PR with diffs that can overflow the
  // client), navigate's `Related` holds only in-source links, search returns
  // more hits than `limit`, and chat's answer is a lead to confirm. Every
  // sentence of that replaced a promise the tools did not keep; none of it
  // came out of routing text.
  const PER_TOOL_MAX = 4600;
  // Raised 2026-09-15 by ~100 so directory can name pipeshub_search and
  // empty-list / next-page behaviour. Limit defaults live on the arg, not
  // in this budget.
  // Raised 2026-10-19 by 500, deliberately, for search: when to use
  // `timeline`, that date filters match when a record was written rather
  // than when an event happened, searching both sides of "has this
  // changed?", and checking every part of the question before answering.
  // The 19 Oct eval found summaries and change questions were where agents
  // with PipesHub fell short; the detail lives on the `timeline` argument.
  // Raised 2026-10-24 by 1700, deliberately, for four new tools that let an
  // agent fill an empty workspace (create a collection, upload, wait for
  // indexing, link the user to connect a source): ~425 chars each, after
  // trimming. A server started with `--scope read` does not mount the two
  // that write.
  // Raised 2026-10-30 by 100 for `pipeshub_preview_record`, the citation
  // viewer's app-only tool: MCP Apps hosts hide it from the model, others
  // see one sentence telling the model not to call it.
  // Raised 2026-10-30 by 250 for `pipeshub_show_citations`, which the agent
  // calls after its answer so the user sees the passages it relied on: when
  // to call it, what to pass, and in what order, in about 260 characters.
  // Raised 2026-11-03 by 200 for `pipeshub_add_web_source`: what it crawls,
  // how often, and how to watch progress, in about 210 characters. A token
  // without the connector scopes is not shown it.
  const TOTAL_MAX = 15050;
  // Claude Code keeps only the first 4,096 characters of a server's
  // instructions. PipesHub's /mcp appends its code section and its entity
  // section to this text; pipeshub-ai holds the two together to APPENDED_MAX
  // (backend/nodejs/apps/tests/modules/mcp/instructions-budget.test.ts). What
  // is served must leave 300 characters spare, so a client's own preamble or
  // a later line does not push the end out. Cut from 3,747 on 2026-12-22.
  const CLIENT_CUT = 4096;
  const HEADROOM = 300;
  const APPENDED_MAX = 1225;
  const INSTRUCTIONS_MAX = CLIENT_CUT - HEADROOM - APPENDED_MAX;

  test.each([...byName.entries()])("%s stays under the per-tool ceiling", (name, desc) => {
    expect({ name, chars: desc.length <= PER_TOOL_MAX })
      .toEqual({ name, chars: true });
  });

  test("the combined description budget holds", () => {
    const total = [...byName.values()].reduce((n, d) => n + d.length, 0);
    expect(total).toBeLessThanOrEqual(TOTAL_MAX);
  });

  // Every text the server can send: with and without chat, with chat that can
  // and cannot act, with and without the citations step (server.ts drops it
  // for a client without MCP Apps).
  const variants = [true, false].flatMap((chat) => [true, false].flatMap((actions) => {
    const full = pipeshubInstructions({ chat, actions });
    return [[`chat ${chat}, actions ${actions}`, full], [`chat ${chat}, actions ${actions}, no card`, full.replace(SHOW_CITATIONS_STEP, "")]];
  }));

  test.each(variants)("the instructions fit beside the appended sections (%s)", (_name, text) => {
    expect(text.length).toBeLessThanOrEqual(INSTRUCTIONS_MAX);
  });

  test("the instructions open with what PipesHub is for", () => {
    expect(PIPESHUB_INSTRUCTIONS).toMatch(/^PipesHub searches the user's company/);
  });
});

describe("the instructions keep every value when sources disagree", () => {
  // The host writes the answer from its own search and read, so no PipesHub
  // prompt reaches it: the server instructions are the only place to say it.
  test.each([true, false])("chat %p: say they disagree and cite each; name the latest version and why", (chat) => {
    const text = pipeshubInstructions({ chat }).replace(/\s+/g, " ");
    expect(text).toContain("Sources giving different values for the same item: say they disagree and cite each");
    expect(text).toContain("Several versions of a document: say which is latest or final and why");
    expect(text).toContain("citing both, or that nothing shows it");
  });

  // A client that cuts the text keeps its start: both rules sit in the first 1,000 characters.
  test.each([true, false])("chat %p: the two rules come first", (chat) => {
    const text = pipeshubInstructions({ chat });
    expect(text.indexOf("say they disagree")).toBeLessThan(1000);
    expect(text.indexOf("nothing shows it")).toBeLessThan(1000);
  });
});
