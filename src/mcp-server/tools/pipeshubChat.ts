// `POST /conversations/stream` (and
// `POST /conversations/{conversationId}/messages/stream` for follow-ups),
// accumulate the frames server-side, and hand the LLM a single trimmed
// `CallToolResult` once the stream reaches a terminal frame.
//
// The wire protocol is AG-UI. The legacy `connected` / `answer_chunk` /
// `complete` / `error` vocabulary was removed with the new agent loop and is
// never emitted. The frames that matter — CUSTOM{conversation_created},
// TEXT_MESSAGE_CONTENT, RUN_FINISHED, RUN_ERROR — are folded by `./_agui.js`,
// which is kept separate so the fold stays a pure function over frames.

import type { ShapeOutput } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { CallToolResult, ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import { PipeshubCore } from "../../core.js";
import { SHOW_CITATIONS_HINT } from "../cite.js";
import { conversationsStreamConversation } from "../../funcs/conversationsStreamConversation.js";
import { conversationsStreamMessage } from "../../funcs/conversationsStreamMessage.js";
import { agentsStreamConversation } from "../../funcs/agentsStreamConversation.js";
import { agentsStreamMessage } from "../../funcs/agentsStreamMessage.js";
import { ToolDefinition } from "../tools.js";
import {
  applyAGUIFrame,
  newChatStreamState,
  salvagedText,
} from "./_agui.js";
import {
  errorResult,
  failedRunResult,
  httpErrorResult,
  isFailedConversation,
  iterateSSE,
  jsonResult,
  resolveSourceScope,
  trimConversation,
  withScopeAdvice,
} from "./_helpers.js";

const FiltersShape = z.object({
  apps: z.array(z.string()).optional().describe(
    "Connector ids to use. Get them from `pipeshub_sources`, where `kind` is "
      + "\"connector\". Collection ids go in `kb`, not here.",
  ),
  kb: z.array(z.string()).optional().describe(
    "Collection (knowledge base) ids to use. Get them from "
      + "`pipeshub_sources`, where `kind` is \"knowledgeBase\".",
  ),
}).optional();

const args = {
  query: z.string().min(1).describe(
    "The user's question or message for this turn.",
  ),
  conversationId: z.string().optional().describe(
    "Existing conversation id to continue. Omit on the FIRST turn; on every "
      + "subsequent turn pass the `conversationId` returned by the previous "
      + "call. Server-side message history is preserved — do NOT replay "
      + "prior messages.",
  ),
  filters: FiltersShape.describe(
    "Which sources the answer may use. Leave out to use all sources. Only "
      + "works on the FIRST turn; later turns keep the first turn's sources.",
  ),
  modelKey: z.string().optional().describe(
    "Model id to use (from `pipeshub_sources` `llmModels[*].modelKey`). "
      + "Defaults to the org's default LLM.",
  ),
  modelName: z.string().optional(),
  modelFriendlyName: z.string().optional(),
  agentId: z.string().optional().describe(
    "Optional PipesHub agent to converse with — the `agentId` from "
      + "`pipeshub_agents`. When set, this turn runs against that agent's "
      + "configuration (prompt, tools, knowledge). On follow-up turns pass the "
      + "SAME `agentId` together with the `conversationId` returned by the "
      + "previous call. Omit for a plain (non-agent) conversation. If unsure "
      + "which agent to use, call `pipeshub_agents` first to see the options.",
  ),
};

/** The parts of the description that say chat can act, and what replaces them when it cannot. */
const ACTION_TEXT = [
  [
    `, or to take an action the user asked for through their
connected tools, with no \`agentId\` when no agent fits.`,
    ".",
  ],
  [
    `**It can also act.** Actions are on unless an admin turns them off: the
assistant may use the user's connected tools (e.g. create a Jira ticket,
send an email) with their credentials. Never ask it to write unless the
user asked for that.`,
    `**It cannot act here:** this server runs it, and any agent, without the
user's connected tools, so it only answers.`,
  ],
] as const;

/**
 * `pipeshub_chat`. With `actions: false` it sends an empty tool list on every
 * turn, which the assistant and agents read as "no connected tools", and its
 * description no longer says it can act.
 */
export function createChatTool({ actions }: { actions: boolean }): ToolDefinition<typeof args> {
  if (actions) return chatTool;
  let description = CHAT_DESCRIPTION;
  for (const [from, to] of ACTION_TEXT) {
    if (!description.includes(from)) throw new Error("pipeshub_chat: action text to cut not found");
    description = description.replace(from, to);
  }
  return {
    ...chatTool,
    description,
    annotations: { ...chatTool.annotations, destructiveHint: false },
    // Omitted, the backend gives the assistant every action the user has
    // connected; `[]` gives it none (Node ai-chat-payload.ts assignToolsToPayload).
    tool: (client, a, ctx) => runChat(client, a, ctx, { tools: [] }),
  };
}

const CHAT_DESCRIPTION = `Optional. Ask PipesHub's own assistant. Its answer is a synthesis of a
few retrieved passages — never a whole document, never a complete list.

**If you can call tools, answer the question yourself:** \`pipeshub_search\`,
then read the records that matter with \`pipeshub_get_record_content\`
(\`mode:"navigate"\` for what is under an epic, space or folder, and for
every "how many" / "all"). That is as accurate as adding this tool, with fewer wrong claims,
at lower cost and latency.

Use this tool only when you cannot run your own search-and-read loop, when
the user asks for PipesHub's answer, to run an org agent (pass an
\`agentId\` from \`pipeshub_agents\` to use that agent's own prompt, tools
and knowledge), or to take an action the user asked for through their
connected tools, with no \`agentId\` when no agent fits. Do NOT call it to
cross-check or fill gaps in what you searched and read; search again
instead.

It answers from the org's indexed sources (Drive, Box, Confluence, Slack,
Gmail, Jira, the org's KB, ...) and from the live web. It undercounts
"how many" / "all" and will not say so.

**It can also act.** Actions are on unless an admin turns them off: the
assistant may use the user's connected tools (e.g. create a Jira ticket,
send an email) with their credentials. Never ask it to write unless the
user asked for that.

**Conversation lifecycle**: omit \`conversationId\` on the first turn and
capture it from the response. Pass it on follow-ups: the server keeps the
context, so do NOT replay earlier messages, and \`filters\` is ignored.
Omit it again only when the user asks to start over.

The response holds the AI's \`answer\`; \`citations\`, each with its
\`number\` (the [N] in the answer) and the cited \`passage\`; \`claims\`,
each cited sentence with \`quotes\` copied from its cited text; and
\`uncitedSentences\`. Treat the answer as a lead: before stating a specific
ID, status, date, owner, or that something merged or shipped, check the
claim's quotes, else confirm it in the cited record (\`recordId\` →
\`mode:"content"\`). A quote shows where to look, not that the claim is
right. "Not found" means not in what it read, not that it does not exist.
To download a cited document, call \`pipeshub_download_record\`.`;

const chatTool: ToolDefinition<typeof args> = {
  name: "pipeshub_chat",
  description: CHAT_DESCRIPTION,
  scopes: ["read"],
  annotations: {
    title: "Chat with PipesHub",
    // The assistant agent may run the user's connected actions (create a
    // ticket, send an email), so clients should confirm before calling.
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
    readOnlyHint: false,
  },
  args,
  tool: (client, a, ctx) => runChat(client, a, ctx, {}),
};

export const tool$pipeshubChat = createChatTool({ actions: true });

type ChatArgs = ShapeOutput<typeof args>;

async function runChat(
  client: PipeshubCore,
  args: ChatArgs,
  ctx: RequestHandlerExtra<ServerRequest, ServerNotification>,
  tools: { tools?: string[] },
): Promise<CallToolResult> {
  const fetchOptions = { signal: ctx.signal };
  // Plain chat runs in agent mode. With no `agentCapabilities` in the body,
  // the backend turns on both internal search and web search, and with no
  // `tools` it gives the assistant every action the user has connected.
  // Actions default on (ENABLE_ACTIONS); an admin can turn them off in Labs.
  const plainChatMode = "agent" as const;
  // Each search inside the assistant waits at most 5 s for its keyword
  // (grep) matches once its vector results are in, and keeps what it found
  // by then, instead of up to 35 s. A calling agent can search again
  // itself, so a faster answer is worth more to it than the slowest
  // matches. The backend ignores it under HIGH_ACCURACY_MODE.
  const keywordSearchBudget = "short" as const;
  let response: Response;

  // Filters apply only when a conversation starts. Each id is sent in the
  // list the backend reads it from (collection ids in `kb`, connector ids in
  // `apps`). Both keys go out: on agent chat a missing key falls back to the
  // agent's own sources. An explicit empty `{ apps: [], kb: [] }` passes
  // through unchanged.
  let filters = args.filters;
  let notes: string[] = [];
  if (!args.conversationId && filters) {
    const resolved = await resolveSourceScope(
      client,
      filters.apps,
      filters.kb,
      { signal: ctx.signal },
    );
    notes = resolved.notes;
    if (resolved.scope.apps.length > 0 || resolved.scope.kb.length > 0) {
      filters = { apps: resolved.scope.apps, kb: resolved.scope.kb };
    }
  }

  if (args.agentId) {
    // `quick` is the only value the agent stream schemas accept, and it is
    // required.
    const agentChatMode = "quick" as const;
    if (args.conversationId) {
      // Continue an existing agent conversation.
      const [result] = await agentsStreamMessage(client, {
        agentKey: args.agentId,
        conversationId: args.conversationId,
        body: {
          query: args.query,
          modelKey: args.modelKey,
          modelName: args.modelName,
          modelFriendlyName: args.modelFriendlyName,
          chatMode: agentChatMode,
          keywordSearchBudget,
          ...tools,
        },
      }, { fetchOptions }).$inspect();
      if (!result.ok) return errorResult(result.error.message);
      response = result.value;
    } else {
      // Start a new agent conversation.
      const [result] = await agentsStreamConversation(client, {
        agentKey: args.agentId,
        body: {
          query: args.query,
          filters,
          modelKey: args.modelKey,
          modelName: args.modelName,
          modelFriendlyName: args.modelFriendlyName,
          chatMode: agentChatMode,
          keywordSearchBudget,
          ...tools,
        },
      }, { fetchOptions }).$inspect();
      if (!result.ok) return errorResult(result.error.message);
      response = result.value;
    }
  } else if (args.conversationId) {
    // Continue an existing (non-agent) conversation.
    const [result] = await conversationsStreamMessage(client, {
      conversationId: args.conversationId,
      body: {
        query: args.query,
        modelKey: args.modelKey,
        modelName: args.modelName,
        modelFriendlyName: args.modelFriendlyName,
        chatMode: plainChatMode,
        keywordSearchBudget,
        ...tools,
      },
    }, { fetchOptions }).$inspect();
    if (!result.ok) return errorResult(result.error.message);
    response = result.value;
  } else {
    // Start a new (non-agent) conversation.
    const [result] = await conversationsStreamConversation(client, {
      query: args.query,
      filters,
      modelKey: args.modelKey,
      modelName: args.modelName,
      modelFriendlyName: args.modelFriendlyName,
      chatMode: plainChatMode,
      keywordSearchBudget,
      ...tools,
    }, { fetchOptions }).$inspect();
    if (!result.ok) return errorResult(result.error.message);
    response = result.value;
  }

  // The streaming funcs accept any HTTP status as a "successful request",
  // so explicitly reject non-2xx (auth, not-found, server errors) with a
  // clear message before we try to read the body as SSE.
  const httpErr = await httpErrorResult(response, "PipesHub chat request");
  if (httpErr) return httpErr;

  // Drain the AG-UI stream. `applyAGUIFrame` returns true only on a
  // genuinely terminal frame — a sub-agent's RUN_FINISHED carries no
  // `result` and must not end the loop.
  const state = newChatStreamState();
  try {
    for await (const frame of iterateSSE(response)) {
      if (applyAGUIFrame(state, frame)) break;
    }
  } catch (e: unknown) {
    return errorResult(`SSE stream failed: ${(e as Error).message}`);
  }

  // A token without `agent:execute` gets past the gateway (which checks
  // `conversation:chat`) and is refused by the assistant one hop later, so
  // the refusal arrives here as a stream error rather than an HTTP 403.
  if (state.error) return errorResult(withScopeAdvice(state.error));

  if (state.conversation) {
    if (isFailedConversation(state.conversation)) {
      return failedRunResult(state.conversation);
    }
    return jsonResult({
      ...trimConversation(state.conversation),
      recordsUsed: state.recordsUsed,
      ...(notes.length > 0 ? { notes } : {}),
      next: SHOW_CITATIONS_HINT,
    });
  }

  // Stream ended without a terminal frame — unusual, but salvage what we
  // accumulated so the LLM has something to work with. `conversation_created`
  // arrives before any answer text, so a follow-up turn can still resume.
  const salvaged = salvagedText(state);
  if (salvaged) {
    return jsonResult({
      conversationId: state.conversationId,
      title: state.title,
      status: "Inprogress",
      answer: salvaged,
      confidence: null,
      citations: [],
      followUpQuestions: [],
      messageCount: 0,
      recordsUsed: state.recordsUsed,
      warning: "Stream ended without a terminal RUN_FINISHED; answer is the "
        + "accumulated TEXT_MESSAGE_CONTENT and citations are unavailable.",
      ...(notes.length > 0 ? { notes } : {}),
    });
  }

  return errorResult("Stream ended without any usable frames.");
}
