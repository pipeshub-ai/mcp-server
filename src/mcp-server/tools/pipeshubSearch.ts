
import * as z from "zod";
import { SHOW_CITATIONS_HINT } from "../cite.js";
import { PipeshubCore } from "../../core.js";
import { knowledgeBaseGetRecord } from "../../funcs/knowledgeBaseWrite.js";
import { semanticSearchSearchWithDates } from "../../funcs/semanticSearchSearchWithDates.js";
import { SemanticSearchDateBounds } from "../../models/semanticsearchwithdatesrequest.js";
import { ToolDefinition } from "../tools.js";
import {
  errorResult,
  jsonResult,
  readJson,
  resolveSecurity,
  citedRecordShape,
  resolveSourceScope,
  searchFilters,
} from "./_helpers.js";
import {
  groupSearchResults,
  OUTSIDE_DATES_MAX_CHARS,
  OUTSIDE_DATES_MAX_RECORDS,
  pageNote,
  pageSearchRecords,
  recallSearch,
  rememberSearch,
  SEARCH_RESULT_MAX_CHARS,
  searchCacheKey,
  SearchRecordEntry,
  TIMELINE_PASSAGES_PER_RECORD,
  TIMELINE_RESULT_MAX_CHARS,
} from "./_searchResults.js";

/** Matches the SDK request default (`src/models/semanticsearchrequest.ts`). */
const DEFAULT_LIMIT = 10;

const args = {
  query: z.string().min(1).describe(
    "Natural language query. Vector search across the org's indexed records.",
  ),
  limit: z.number().int().min(1).max(100).optional().describe(
    "Vector matches to fetch. Default 10. The tool asks for the query to be "
      + "searched as written. A PipesHub server that ignores that option "
      + "rewrites it instead and searches the rewrite plus a few variants, "
      + "`limit` matches each, so one call can return more records than "
      + "`limit`. 5–10 is enough to find a `recordId`.",
  ),
  offset: z.number().int().min(0).max(10_000).optional().describe(
    "Records to skip. To read the next page of the same results, pass the "
      + "previous call's `nextOffset` with the same other arguments.",
  ),
  apps: z.array(z.string()).optional().describe(
    "Connector ids to search (for example a Jira or Google Drive connection). "
      + "Get them from `pipeshub_sources`, where `kind` is \"connector\". "
      + "Collection ids go in `kb`, not here.",
  ),
  kb: z.array(z.string()).optional().describe(
    "Collection (knowledge base) ids to search. Get them from "
      + "`pipeshub_sources`, where `kind` is \"knowledgeBase\".",
  ),
  createdAfter: dateArg(
    "Only records created in their source on or after this date: when the "
      + "record was written, not when an event in it happened. "
      + "`YYYY-MM-DD` (that whole day, UTC) or an ISO 8601 datetime with a "
      + "timezone, such as `2026-09-01T09:00:00Z`.",
  ),
  createdBefore: dateArg(
    "Only records created in their source on or before this date. A "
      + "`YYYY-MM-DD` value includes that whole day.",
  ),
  modifiedAfter: dateArg(
    "Only records last changed in their source on or after this date. Use "
      + "it for \"what changed since …\" and to leave out superseded documents.",
  ),
  modifiedBefore: dateArg(
    "Only records last changed in their source on or before this date.",
  ),
  timeline: z.enum(["created", "modified", "off"]).optional().describe(
    "Search a span of time period by period, for how something evolved, "
      + "what changed between two dates, or a summary over weeks or months. "
      + "A plain search returns the best matches, which bunch around one "
      + "moment; this searches each period (a month, or a week within one "
      + "month, up to 6) and returns records oldest first, each with its "
      + "`period`. `\"created\"` places records by when they were created at "
      + "their source, `\"modified\"` by their last change. The span is "
      + "`createdAfter`/`createdBefore` (`modifiedAfter`/`modifiedBefore` "
      + "for `\"modified\"`); with no start it covers the year before the "
      + "end. Records are placed by when they were written, so widen the span "
      + "to take in write-ups made after the event. `limit` is then the "
      + "matches per period. A newer server also searches a range of more "
      + "than a month period by period when this is left out; `\"off\"` "
      + "asks for one ranked search instead. Send `\"off\"` only when a "
      + "result's `notes` offer it: an older server refuses it.",
  ),
};

function dateArg(description: string) {
  return z.string().trim().min(1).max(64).optional().describe(description);
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

/**
 * A date bound as epoch milliseconds, read the way the server reads it: a
 * bare date is the start of that day (UTC) as a lower bound and its last
 * millisecond as an upper one. Undefined when it cannot be read here; the
 * server then decides.
 */
export function boundMs(value: string | undefined, upper: boolean): number | undefined {
  if (!value) return undefined;
  const text = value.trim();
  const ms = DATE_ONLY.test(text) ? calendarDayMs(text, upper) : Date.parse(text);
  return ms !== undefined && Number.isFinite(ms) ? ms : undefined;
}

/**
 * A `YYYY-MM-DD` bound as the server's `_calendar_date` reads it. A day past
 * its month's end ("2026-02-30") is the month's last day as an upper bound and
 * the next month's first as a lower one, where `Date.parse` would roll over by
 * the extra days. Undefined for a month or day the server refuses.
 */
function calendarDayMs(text: string, upper: boolean): number | undefined {
  const [year = 0, month = 0, day = 0] = text.split("-").map(Number);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const start = day <= lastDay
    ? Date.UTC(year, month - 1, day)
    : upper
    ? Date.UTC(year, month - 1, lastDay)
    : Date.UTC(year, month, 1);
  return upper ? start + DAY_MS - 1 : start;
}

/**
 * Whether a record from the search's `records` falls outside the bounds.
 *
 * A server that filters by date returns only records inside them, and never
 * one with no date on a bounded field. A server too old to know the bounds
 * ignores them and returns every date, so this is how the tool tells the two
 * apart.
 */
export function outsideDateBounds(record: any, bounds: SemanticSearchDateBounds): boolean {
  const checks: Array<[unknown, string | undefined, boolean]> = [
    [record?.sourceCreatedAtTimestamp, bounds.createdAfter, false],
    [record?.sourceCreatedAtTimestamp, bounds.createdBefore, true],
    [record?.sourceLastModifiedTimestamp, bounds.modifiedAfter, false],
    [record?.sourceLastModifiedTimestamp, bounds.modifiedBefore, true],
  ];
  return checks.some(([value, bound, upper]) => {
    const limit = boundMs(bound, upper);
    if (limit === undefined) return false;
    if (typeof value !== "number" || !Number.isFinite(value)) return true;
    return upper ? value > limit : value < limit;
  });
}

/** The search API's `outsideDates` object, on a server with the date-filter safety net. */
interface ServerOutsideDates {
  note?: string;
  searchResults?: any[];
  records?: any[];
}

/** A match outside the date bounds: enough to recognise it and read it. */
export type OutsideDatesRecord = Pick<
  SearchRecordEntry,
  "recordId" | "recordName" | "recordType" | "webUrl" | "createdAt" | "status" | "passages"
>;

/** What the agent is told about the matches the date bounds left out. */
export interface OutsideDates {
  note: string;
  records: OutsideDatesRecord[];
  /** Matches found outside the bounds, when more than were shown. */
  recordsFound?: number;
}

const OUTSIDE_DATES_NOTE =
  "Also matching, but written outside your dates, so the date filter left "
  + "them out of `records`. A later write-up, such as release notes, a "
  + "retrospective or a weekly summary, can still be about your period: if one "
  + "may answer the question, read it with `pipeshub_get_record_content` "
  + "before answering.";

/**
 * The best records a dated search's server found outside the bounds, each
 * with its name, link, date, status and best passage. A newer PipesHub server
 * runs the same search once without dates and sends its best matches outside
 * them apart from the results; an older one sends nothing and this is
 * undefined.
 */
export function shapeOutsideDates(server: ServerOutsideDates | undefined): OutsideDates | undefined {
  const hits = Array.isArray(server?.searchResults) ? server.searchResults : [];
  const records = Array.isArray(server?.records) ? server.records : [];
  if (hits.length === 0 && records.length === 0) return undefined;
  const entries = groupSearchResults(hits, records, {}, 1);
  if (entries.length === 0) return undefined;
  // Whole records only, up to the count and the size cap; the first is
  // always kept, so the agent learns that such matches exist.
  const shown: OutsideDatesRecord[] = [];
  let used = OUTSIDE_DATES_NOTE.length + 100;
  for (const e of entries.slice(0, OUTSIDE_DATES_MAX_RECORDS)) {
    const record: OutsideDatesRecord = {
      recordId: e.recordId,
      ...(e.recordName !== undefined ? { recordName: e.recordName } : {}),
      ...(e.recordType !== undefined ? { recordType: e.recordType } : {}),
      ...(e.webUrl !== undefined ? { webUrl: e.webUrl } : {}),
      ...(e.createdAt !== undefined ? { createdAt: e.createdAt } : {}),
      ...(e.status !== undefined ? { status: e.status } : {}),
      passages: e.passages,
    };
    const size = JSON.stringify(record).length + 1;
    if (shown.length > 0 && used + size > OUTSIDE_DATES_MAX_CHARS) break;
    shown.push(record);
    used += size;
  }
  return {
    note: OUTSIDE_DATES_NOTE,
    records: shown,
    ...(entries.length > shown.length ? { recordsFound: entries.length } : {}),
  };
}

/** The search API's `timeline` object, on a server that ran one. */
interface ServerTimeline {
  dateField?: string;
  start?: string;
  end?: string;
  periods?: Array<{
    label?: string;
    records?: number;
    searchFailed?: boolean;
    searchIncomplete?: string;
  }>;
  notes?: string[];
}

/** What the agent is told about the periods, ahead of the records. */
export interface TimelineSummary {
  dateField: string;
  start?: string;
  end?: string;
  periods: Array<{ label: string; records: number }>;
}

const NO_TIMELINE_NOTE =
  "This PipesHub server did not run a timeline search (it is older than the "
  + "option, or it is turned off), so these are a plain ranked search, best "
  + "first, which can bunch around one moment. To cover the span, search each "
  + "part of it with its own date bounds.";

const QUIET_PERIOD_NOTE =
  "A period with no records may only mean nothing matched this query then. "
  + "Before saying nothing happened, search that period with its own dates "
  + "or other wording.";

/**
 * The records of a timeline search labelled with their period, and the
 * periods themselves. The server sends its hits in date order, each with
 * `timelinePeriod`, its index in `timeline.periods`; a record takes the period
 * of its first hit. A server without the option sends no `timeline`, and the
 * records stay as ranked, with a note that says so.
 *
 * The records come back in tiers: every period's best record, oldest period
 * first, then every period's second best, and so on. A page is a run of
 * records, so in date order alone the first page held the oldest periods and
 * left the latest for a later call; in tiers it holds the best of each.
 * `dateOrder` gives each record's place in date order, to show a page in.
 * Each record keeps `TIMELINE_PASSAGES_PER_RECORD` passages.
 */
export function shapeTimeline(
  entries: SearchRecordEntry[],
  hits: any[],
  server: ServerTimeline | undefined,
): {
  entries: SearchRecordEntry[];
  timeline?: TimelineSummary;
  notes: string[];
  dateOrder?: Record<string, number>;
} {
  const periods = Array.isArray(server?.periods) ? server.periods : undefined;
  if (!server || !periods) return { entries, notes: [NO_TIMELINE_NOTE] };

  const periodOf = new Map<string, number>();
  for (const hit of hits) {
    const id = hit?.metadata?.recordId;
    const at = hit?.timelinePeriod;
    if (typeof id === "string" && Number.isInteger(at) && !periodOf.has(id)) {
      periodOf.set(id, at);
    }
  }
  const label = (at: number | undefined) => {
    const name = at === undefined ? undefined : periods[at]?.label;
    return typeof name === "string" && name ? name : undefined;
  };
  const rank = (e: SearchRecordEntry) => periodOf.get(e.recordId) ?? periods.length;
  const ordered = entries
    .map((entry, at) => ({ entry, at }))
    .sort((a, b) => rank(a.entry) - rank(b.entry) || a.at - b.at)
    .map(({ entry }) => {
      const period = label(periodOf.get(entry.recordId));
      const passages = entry.passages.slice(0, TIMELINE_PASSAGES_PER_RECORD);
      return period ? { period, ...entry, passages } : { ...entry, passages };
    });
  const dateOrder: Record<string, number> = {};
  ordered.forEach((entry, at) => { dateOrder[entry.recordId] = at; });
  const byPeriod = new Map<number, SearchRecordEntry[]>();
  for (const entry of ordered) {
    const at = rank(entry);
    if (!byPeriod.has(at)) byPeriod.set(at, []);
    byPeriod.get(at)!.push(entry);
  }
  const tiers: SearchRecordEntry[] = [];
  const groups = [...byPeriod.keys()].sort((a, b) => a - b).map((at) =>
    byPeriod.get(at)!
      .map((entry, i) => ({ entry, i }))
      .sort((a, b) => (b.entry.score ?? 0) - (a.entry.score ?? 0) || a.i - b.i)
      .map(({ entry }) => entry)
  );
  for (let tier = 0; tiers.length < ordered.length; tier++) {
    for (const group of groups) {
      if (tier < group.length) tiers.push(group[tier]!);
    }
  }

  const notes = (server.notes ?? []).filter((n) => typeof n === "string" && n);
  for (const p of periods) {
    if (p?.searchFailed) {
      notes.push(`${p.label}: its own search failed; search it again before drawing conclusions.`);
    } else if (typeof p?.searchIncomplete === "string" && p.searchIncomplete) {
      notes.push(`${p.label}: ${p.searchIncomplete}`);
    }
  }
  if (periods.some((p) => p?.records === 0 && !p?.searchFailed && !p?.searchIncomplete)) {
    notes.push(QUIET_PERIOD_NOTE);
  }

  return {
    entries: tiers,
    dateOrder,
    timeline: {
      dateField: typeof server.dateField === "string" ? server.dateField : "created",
      ...(typeof server.start === "string" ? { start: server.start } : {}),
      ...(typeof server.end === "string" ? { end: server.end } : {}),
      periods: periods.map((p, at) => ({
        label: label(at) ?? `Period ${at + 1}`,
        records: typeof p?.records === "number" ? p.records : 0,
      })),
    },
    notes,
  };
}

/**
 * The server's own sentence that this search did not run in full (part of its
 * index failed, ran out of time, or hit a cap): then "no records" is not
 * "nothing matches". The `searchDegraded` flag alone is not worded: it is also
 * set for complete answers (an exact read), so it cannot say records were missed.
 */
export function searchIncompleteNote(
  sr: { searchIncomplete?: unknown },
): string | undefined {
  return typeof sr.searchIncomplete === "string" && sr.searchIncomplete
    ? `${sr.searchIncomplete} ${SEARCH_AGAIN_NOTE}`
    : undefined;
}

/** Added to the server's incomplete-search sentence, with or without records: what was missed may be the record asked for. */
export const SEARCH_AGAIN_NOTE = "Search again before saying a record does not exist.";

/** Said on a search that matched nothing, so the model neither stops nor guesses. */
export const NO_RESULTS_NOTE = "No records matched. Try other wording or "
  + "fewer filters; an exact name, key or link can be looked up with "
  + "`pipeshub_get_record_content` `mode:\"lookup\"`. Not found here does not "
  + "mean it does not exist: only indexed records the user can open are searched.";

const outputSchema = {
  totalRecords: z.number().optional(),
  records: z.array(z.looseObject({
    ...citedRecordShape,
    recordType: z.string().optional(),
    createdAt: z.string().optional(),
    passages: z.array(z.looseObject({})).optional(),
  })).optional(),
  nextOffset: z.number().optional(),
  notes: z.array(z.string()).optional(),
};

/**
 * Whether the server still gives this caller every one of `records`. A token
 * that may search but not read records gets `false`: the search runs again.
 */
async function allReadable(
  client: PipeshubCore,
  records: SearchRecordEntry[],
  signal: AbortSignal,
): Promise<boolean> {
  const answers = await Promise.all(records.map(async ({ recordId }) => {
    const result = await knowledgeBaseGetRecord(client, recordId, { fetchOptions: { signal } });
    if (!result.ok) return false;
    // A body that broke off cannot be cancelled; the status is known already.
    await result.value.body?.cancel().catch(() => {});
    return result.value.ok;
  }));
  return answers.every(Boolean);
}

export const tool$pipeshubSearch: ToolDefinition<typeof args> = {
  name: "pipeshub_search",
  description:
    `Vector / semantic search across the org's indexed documents.

**The default first step for a question about the org's knowledge**, and
for locating a document by name, topic, or phrase. Then read the records
that matter with \`pipeshub_get_record_content\` and answer from them;
search again with other wording or sources if the first results miss.
\`pipeshub_chat\`, where offered, is optional: it runs PipesHub's assistant
and returns an answer with citations to check.

For a full-document task (summarize, extract, review, "what does the doc
say?"), read the top hit with \`mode:"content"\`. Also: resolve a filename
into a \`recordId\` for \`pipeshub_download_record\`, or show the user a
ranked list of matching files when they ask "find / search for X".

Not for structural questions — what is under this epic, which pages are
in this space, what links to this ticket. Ranking by content cannot show
how records relate; use \`pipeshub_get_record_content\` \`mode:"navigate"\`.

**A ranked sample, never a complete list.** It returns the best-matching
records and a few passages of each — not every record that matches, not
every passage. Never count them to answer "how many" / "all" / "every";
navigate the record group instead, which reports its real total.

By default it searches everything. To search only some sources, pass
connector ids in \`apps\` and collection ids in \`kb\`.

**Over a span of time** (how X evolved, what changed between dates, a
summary over months) set \`timeline\` and the date filters to that span,
widened past its end for later write-ups: it searches each period, so one
moment's matches do not crowd out the rest.

On a plain search, date filters match when a record was written or last
changed, not when an event happened. Leave them off unless the question
is about when records were written.
For "has this changed?", search for the current state and the earlier one.
Before answering, check each part of the question against what you read.

Returns text, one numbered entry per record, best first: name,
\`recordId\`, type, source dates, \`parent\`, \`webUrl\`, a ticket's or PR's
\`status\`, linked records (\`links\`), up to 3 passages (\`> \`) of
\`passagesFound\`; a timeline, 1 passage and each period's best records
first. Stays under 20,000 characters (timeline: 12,000); if cut, call
again with \`offset\` set to \`nextOffset\`.`,
  scopes: ["read"],
  annotations: {
    title: "Semantic search",
    destructiveHint: false,
    idempotentHint: true,
    // The query goes to this PipesHub server and searches its own index, never
    // the web. A host that reads `true` here treats every search as sending
    // data out, and asks the user before each one.
    openWorldHint: false,
    // Search changes nothing in the org's data, and the tool asks the server
    // not to save it to the user's search history. Hosts such as Claude Code
    // run tools side by side only when they are read-only, so `false` here
    // made an agent's batch of searches run one after another.
    readOnlyHint: true,
  },
  args,
  outputSchema,
  tool: async (client, args, ctx) => {
    const limit = args.limit ?? DEFAULT_LIMIT;
    const offset = args.offset ?? 0;
    const bounds: SemanticSearchDateBounds = {
      ...(args.createdAfter ? { createdAfter: args.createdAfter } : {}),
      ...(args.createdBefore ? { createdBefore: args.createdBefore } : {}),
      ...(args.modifiedAfter ? { modifiedAfter: args.modifiedAfter } : {}),
      ...(args.modifiedBefore ? { modifiedBefore: args.modifiedBefore } : {}),
    };
    // A later page reads the records this caller's same search returned,
    // rather than searching again (see `_searchResults.ts`).
    const key = searchCacheKey(await resolveSecurity(client), {
      query: args.query,
      limit,
      apps: args.apps ?? [],
      kb: args.kb ?? [],
      bounds,
      timeline: args.timeline ?? null,
    });
    const pagingNotes: string[] = [];
    let search = offset > 0 ? recallSearch(key) : undefined;
    // Without the envelope's share this holds every record the page can show.
    if (search && !(await allReadable(
      client,
      pageSearchRecords(search.entries, offset).records,
      ctx.signal,
    ))) {
      search = undefined;
    }
    if (offset > 0 && !search) {
      pagingNotes.push(
        "The earlier page's results were no longer held, so the search ran "
          + "again; it may rank records differently from that page.",
      );
    }

    if (!search) {
      // Each id is sent in the list the backend reads it from: a collection
      // id in `apps` or a connector id in `kb` is dropped by the backend.
      const { scope, notes } = await resolveSourceScope(
        client,
        args.apps,
        args.kb,
        { signal: ctx.signal },
      );

      const [result] = await semanticSearchSearchWithDates(client, {
        query: args.query,
        limit,
        filters: searchFilters(scope),
        ...bounds,
        // The calling agent writes its own queries, so the server's model
        // rewrite and expansion add about 4 s a search and little else. A
        // server older than the option ignores it and rewrites as before.
        rewriteQuery: false,
        // An agent's searches are not the user's own: saving each one would
        // fill their search history and store a citation per hit. A server
        // older than the option ignores it and saves as before.
        saveHistory: false,
        ...(args.timeline ? { timeline: args.timeline } : {}),
      }, { fetchOptions: { signal: ctx.signal } }).$inspect();
      if (!result.ok) return errorResult(result.error.message);

      const parsed = await readJson<{
        searchId?: string;
        searchResponse: {
          searchResults: any[];
          records?: any[];
          omittedPassages?: Record<string, unknown>;
          status?: string;
          message?: string;
          searchIncomplete?: string;
          timeline?: ServerTimeline;
          outsideDates?: ServerOutsideDates;
        };
      }>(result.value, "PipesHub search");
      if (!parsed.ok) return parsed.result;

      const sr = parsed.value.searchResponse ?? {};
      const incomplete = searchIncompleteNote(sr);
      if (incomplete) notes.push(incomplete);
      let hits = sr.searchResults ?? [];
      let records = sr.records ?? [];
      const outside = new Set(
        records.filter((r) => outsideDateBounds(r, bounds)).map((r) => r?._key),
      );
      if (outside.size > 0) {
        records = records.filter((r) => !outside.has(r?._key));
        hits = hits.filter((h) => !outside.has(h?.metadata?.recordId));
        notes.push(
          `${outside.size} record(s) came back outside the requested dates, so `
            + "this PipesHub server probably does not support date filters. "
            + "They were removed. The server ranked records from every date, so "
            + "fewer remain than a server that filters by date would find.",
        );
      }
      let entries: SearchRecordEntry[] = groupSearchResults(
        hits,
        records,
        sr.omittedPassages ?? {},
      );
      let timeline: TimelineSummary | undefined;
      let dateOrder: Record<string, number> | undefined;
      // A newer server may run a timeline on its own for a wide date range;
      // "off" asked for a ranked search, so nothing is shaped or noted.
      const asked = args.timeline === "created" || args.timeline === "modified";
      if (asked || (args.timeline !== "off" && Array.isArray(sr.timeline?.periods))) {
        const shaped = shapeTimeline(entries, hits, sr.timeline);
        entries = shaped.entries;
        timeline = shaped.timeline;
        dateOrder = shaped.dateOrder;
        notes.push(...shaped.notes);
      }
      const outsideDates = shapeOutsideDates(sr.outsideDates);
      search = {
        searchId: parsed.value.searchId,
        entries,
        notes,
        ...(timeline ? { timeline } : {}),
        ...(outsideDates ? { outsideDates } : {}),
        ...(dateOrder ? { dateOrder } : {}),
      };
      rememberSearch(key, search);
    }

    // On the first page only, inside the same size cap as the records.
    const outsideDates = offset === 0 ? search.outsideDates : undefined;
    const maxChars = search.timeline ? TIMELINE_RESULT_MAX_CHARS : SEARCH_RESULT_MAX_CHARS;
    // The periods, the notes so far and the outside-date matches share the
    // page with the records; the reserve in `pageSearchRecords` covers the
    // rest of the envelope and the page note.
    const besides = JSON.stringify({
      timeline: search.timeline,
      outsideDates,
      notes: [...search.notes, ...pagingNotes],
    }).length;
    const page = pageSearchRecords(search.entries, offset, maxChars - besides);
    // A timeline page is a tier or more of records, shown oldest first.
    const order = search.dateOrder;
    if (order) {
      page.records.sort((a, b) => (order[a.recordId] ?? 0) - (order[b.recordId] ?? 0));
    }
    const note = pageNote(
      offset,
      page.records.length,
      search.entries.length,
      page.nextOffset,
      maxChars,
    );
    const notes = [
      ...search.notes,
      ...pagingNotes,
      ...(note ? [note] : []),
      ...(search.entries.length === 0 ? [NO_RESULTS_NOTE] : []),
    ];
    return jsonResult({
      ...(search.searchId ? { searchId: search.searchId } : {}),
      ...(search.timeline ? { timeline: search.timeline } : {}),
      totalRecords: search.entries.length,
      records: page.records,
      ...(page.nextOffset !== undefined ? { nextOffset: page.nextOffset } : {}),
      ...(outsideDates ? { outsideDates } : {}),
      ...(notes.length > 0 ? { notes } : {}),
      ...(page.records.length > 0 ? { next: SHOW_CITATIONS_HINT } : {}),
    });
  },
};
