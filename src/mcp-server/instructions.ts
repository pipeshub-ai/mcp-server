// Shared routing guidance for the host LLM. Surfaced two ways:
//   1. As the server `instructions` (always present at `initialize`).
//   2. As the body of the user-invokable `pipeshub-assistant` prompt.
// Keeping it in one place avoids the two copies drifting apart.

export interface InstructionOptions {
  /** Whether \`pipeshub_chat\` and \`pipeshub_agents\` are mounted. */
  chat: boolean;
  /** Whether chat may run the user's connected actions. Defaults to true. */
  actions?: boolean;
}

/**
 * The guidance for a server with or without chat. Without it, every section
 * that names \`pipeshub_chat\` or \`pipeshub_agents\` is left out, so the
 * text never points at a tool the host cannot see.
 */
/**
 * The step that asks for the citations card. A client that shows no MCP Apps
 * views is sent the instructions without it (server.ts).
 */
export const SHOW_CITATIONS_STEP = `4. Before answering, call \`pipeshub_show_citations\` once with the
   \`cite\` and \`quote\` of each passage you rely on.
`;

// Claude Code keeps only the first 4,096 characters of a server's instructions,
// and PipesHub's /mcp appends its code and entity sections, so the rules that
// most change an answer come first. Budget: __tests__/toolDescriptions.test.ts.
export function pipeshubInstructions({ chat, actions = true }: InstructionOptions): string {
  const orChat = chat ? " or trust a chat answer" : "";
  return `PipesHub searches the user's company Slack, Drive, Jira, Confluence, Gmail
and 50+ other sources with their permissions. For company docs, tickets,
chats or people, do NOT answer from your own knowledge.

## Say only what you read

- Sources giving different values for the same item: say they disagree and
  cite each; never pick one silently.
- Several versions of a document: say which is latest or final and why
  (date, status, stated replacement), citing both, or that nothing shows it.
- Current state: the later decision by the date its own text gives, not
  when a record was last changed. A vote's outcome is its result.
- Every number, date, name or cause comes from a record you cite; confirm
  \`Summary\` and \`Topics\` lines (model-written) in its text.
- Missing: search its exact name or number, then say "not found in what I
  searched". Say a record does not mention it only when its \`Read:\` line
  says the whole record was shown and no gap (\`Lost:\`, unread replies or
  threads) is reported. An extract is not a whole read; navigate shows which
  records exist, not what they say.
- A read ending in \`Next:\` is unfinished: read on. Never finish a passage
  cut off with "…".

## Default: search, then read

1. \`pipeshub_search\`: one entry per record with up to 3 passages, a
   sample, not a full list.
2. \`pipeshub_get_record_content\` on the records that matter.
3. List the parts of the question and confirm each is answered from what
   you read. For "all", "every" or "how many", do not stop at the first
   matches.
${SHOW_CITATIONS_STEP}
A named record starts with \`mode:"lookup"\`, and "how many / all / every"
with \`mode:"navigate"\`: do NOT count search hits${orChat}. Never guess a
\`recordId\`. Over a span of time, use \`timeline\` and date filters
widened past its end; on a plain search they match when a record was
written. For "has this changed?", search for both the current state and the
earlier one. Read whole (\`mode:"content"\`) to summarize, list or compare.
${chat ? chatSection(actions) : ""}`;
}

const chatSection = (actions: boolean) => `
## \`pipeshub_chat\` is optional

Your own search and read is as accurate, so a client may leave chat out. Use
it only if you cannot search yourself, for PipesHub's answer, an org agent
(\`agentId\` from \`pipeshub_agents\`)${actions ? " or an action the user asked for" : ""}. Treat its answer as a lead: confirm IDs, statuses and dates in the
cited record; "not found" means not in what it read.${
  actions
    ? ` Actions are on unless an
admin has turned them off; never ask it to write unless the user asked.`
    : " It cannot act here:\nit runs without the user's connected tools."
}
`;

export const PIPESHUB_INSTRUCTIONS = pipeshubInstructions({ chat: true });
