import { describe, expect, test } from "bun:test";
import { PipeshubCore } from "../src/core.js";
import { HTTPClient } from "../src/lib/http.js";
import { createChatTool, tool$pipeshubChat } from "../src/mcp-server/tools/pipeshubChat.js";

// The answer arrives as a stream of frames rather than one response, so this
// tool has to decide what to hand back when the stream does not end the way it
// should. Those endings were the untested part, and they are the ones a person
// notices: a partial answer, no answer, or a connection that dropped.

/** A server that streams `frames` as server-sent events. */
function streaming(frames: Array<[string, unknown]>, opts: { cut?: boolean } = {}) {
  const body = frames
    .map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    .join("");
  const fetcher = async () =>
    new Response(
      opts.cut
        ? new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode(body));
              c.error(new Error("connection reset"));
            },
          })
        : body,
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  return new PipeshubCore({
    serverURL: "http://pipeshub.test/api/v1",
    security: { bearerAuth: "t" },
    httpClient: new HTTPClient({ fetcher }),
  });
}

const ask = (core: PipeshubCore, extra: Record<string, unknown> = {}) =>
  tool$pipeshubChat.tool(
    core,
    { query: "what is the leave policy?", ...extra } as never,
    { mcpReq: { signal: new AbortController().signal } } as never,
  );

const textOf = (r: { content: Array<{ text?: string }> }) =>
  r.content.map((c) => c.text ?? "").join("");
const jsonOf = (r: { content: Array<{ text?: string }> }) => JSON.parse(textOf(r));

const CONVERSATION = {
  _id: "c-1",
  title: "Leave policy",
  status: "complete",
  messages: [
    { messageType: "user_query", content: "what is the leave policy?" },
    { messageType: "bot_response", content: "Twenty-five days.", citations: [] },
  ],
};

describe("a stream that ends properly", () => {
  test("returns the answer and the records behind it", async () => {
    const out = await ask(streaming([
      ["RUN_STARTED", { threadId: "t-1" }],
      ["RUN_FINISHED", { result: { conversation: CONVERSATION, recordsUsed: 3 } }],
    ]));

    expect(out.isError).toBeUndefined();
    expect(jsonOf(out)).toMatchObject({
      conversationId: "c-1",
      answer: "Twenty-five days.",
      recordsUsed: 3,
    });
  });
});

describe("a stream that ends badly", () => {
  test("an answer with no closing frame is handed over, labelled unfinished", async () => {
    // Throwing away a partial answer would be worse than returning it: the
    // person asked a question and the assistant has most of the reply. But it
    // has to say so, because the citations are missing and a model that assumes
    // otherwise will present an unsourced answer as a sourced one.
    // The conversation id arrives as a CUSTOM frame named `conversation_created`
    // carrying a `value`, not as an event of that name. Sending the wrong shape
    // is silently ignored, and the assertions on the answer still pass -- so the
    // id has to be asserted too, or the test says nothing about the one thing
    // this path exists for.
    const out = await ask(streaming([
      ["RUN_STARTED", { threadId: "t-1" }],
      ["CUSTOM", { name: "conversation_created", value: { conversationId: "c-9", title: "Leave" } }],
      ["TEXT_MESSAGE_CONTENT", { delta: "Twenty-five " }],
      ["TEXT_MESSAGE_CONTENT", { delta: "days." }],
    ]));

    expect(out.isError).toBeUndefined();
    const body = jsonOf(out);
    expect(body.answer).toBe("Twenty-five days.");
    expect(body.status).toBe("Inprogress");
    expect(body.citations).toEqual([]);
    expect(body.warning).toContain("RUN_FINISHED");
    // What makes the partial answer useful: a follow-up turn can resume the
    // same conversation instead of starting a new one.
    expect(body.conversationId).toBe("c-9");
    expect(body.title).toBe("Leave");
  });

  test("a stream carrying nothing at all says so rather than answering emptily", async () => {
    // An empty answer read as a real one is the worst outcome here: it tells
    // the person the organisation has nothing to say on the subject.
    const out = await ask(streaming([["RUN_STARTED", { threadId: "t-1" }]]));

    expect(out.isError).toBe(true);
    expect(textOf(out)).toContain("without any usable frames");
  });

  test("a stream that reports an error returns that error", async () => {
    const out = await ask(streaming([
      ["RUN_STARTED", { threadId: "t-1" }],
      ["RUN_ERROR", { message: "the model provider refused the request" }],
    ]));

    expect(out.isError).toBe(true);
    expect(textOf(out)).toContain("refused");
  });

  test("a connection that drops mid-answer is reported as a broken stream", async () => {
    const out = await ask(streaming(
      [["RUN_STARTED", { threadId: "t-1" }], ["TEXT_MESSAGE_CONTENT", { delta: "Twenty" }]],
      { cut: true },
    ));

    expect(out.isError).toBe(true);
    expect(textOf(out)).toContain("SSE stream failed");
  });
});

describe("a run that PipesHub marks Failed", () => {
  // This is how a broken agent arrives: the stream ends properly, but the
  // conversation says `Failed` and has no answer. Handed over as an ordinary
  // result, a client model sees `answer: null` and no reason, and retries blind.
  const failed = (extra: Record<string, unknown>) => ({
    _id: "c-9",
    title: "List the sub-tasks of PP-652",
    status: "Failed",
    messages: [{ messageType: "user_query", content: "List the sub-tasks of PP-652" }],
    ...extra,
  });

  test("is a tool error that carries the reason", async () => {
    const out = await ask(streaming([
      ["RUN_STARTED", { threadId: "t-1" }],
      ["RUN_FINISHED", { result: { conversation: failed({ failReason: "Model gpt-x is not configured" }) } }],
    ]), { agentId: "a-1" });

    expect(out.isError).toBe(true);
    expect(jsonOf(out)).toMatchObject({
      conversationId: "c-9",
      status: "Failed",
      failReason: "Model gpt-x is not configured",
    });
    expect(jsonOf(out).error).toContain("Model gpt-x is not configured");
  });

  test("does not ask the client to cite passages it does not have", async () => {
    const out = await ask(streaming([
      ["RUN_FINISHED", { result: { conversation: failed({ failReason: "boom" }) } }],
    ]));

    expect(textOf(out)).not.toContain("pipeshub_show_citations");
  });

  test("falls back to the newest conversation error when there is no failReason", async () => {
    const out = await ask(streaming([
      ["RUN_FINISHED", { result: { conversation: failed({
        conversationErrors: [{ message: "older" }, { message: "Jira toolset has no credentials" }],
      }) } }],
    ]));

    expect(out.isError).toBe(true);
    expect(jsonOf(out).failReason).toBe("Jira toolset has no credentials");
  });

  test("says that no reason came when the server sent none", async () => {
    const out = await ask(streaming([
      ["RUN_FINISHED", { result: { conversation: failed({}) } }],
    ]));

    expect(out.isError).toBe(true);
    expect(jsonOf(out)).toMatchObject({ failReason: null });
    expect(jsonOf(out).error).toContain("gave no reason");
  });

  test("a completed run is not touched", async () => {
    const out = await ask(streaming([
      ["RUN_FINISHED", { result: { conversation: CONVERSATION, recordsUsed: 1 } }],
    ]));

    expect(out.isError).toBeUndefined();
    expect(jsonOf(out).next).toContain("pipeshub_show_citations");
  });
});

describe("a request the server rejects", () => {
  test("is reported with its status, not drained as an empty stream", async () => {
    // The streaming calls are configured to treat any HTTP status as success,
    // so a 401 arrives looking like an ordinary response. Without a status
    // check it reaches the stream reader and surfaces as "no usable frames",
    // which tells the reader nothing about what went wrong.
    const fetcher = async () =>
      Response.json({ message: "token expired" }, { status: 401 });
    const core = new PipeshubCore({
      serverURL: "http://pipeshub.test/api/v1",
      security: { bearerAuth: "t" },
      httpClient: new HTTPClient({ fetcher }),
    });

    const out = await ask(core);

    expect(out.isError).toBe(true);
    expect(textOf(out)).toContain("401");
    expect(textOf(out)).toContain("token expired");
  });
});

/** Records the path and body the tool sent. */
function recording(frames: Array<[string, unknown]>) {
  const sent: { url?: string; body?: unknown } = {};
  const body = frames
    .map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    .join("");
  const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input as Request;
    sent.url = req.url;
    const raw = init?.body ?? (await req.clone().text().catch(() => ""));
    try { sent.body = JSON.parse(String(raw)); } catch { sent.body = raw; }
    return new Response(body, {
      status: 200, headers: { "content-type": "text/event-stream" },
    });
  };
  return {
    sent,
    core: new PipeshubCore({
      serverURL: "http://pipeshub.test/api/v1",
      security: { bearerAuth: "t" },
      httpClient: new HTTPClient({ fetcher }),
    }),
  };
}

const finished: Array<[string, unknown]> = [
  ["RUN_FINISHED", { result: { conversation: CONVERSATION, recordsUsed: 1 } }],
];

describe("talking to an agent", () => {
  test("a follow-up turn continues the same agent conversation", async () => {
    const { core, sent } = recording(finished);

    const out = await ask(core, { agentId: "a-1", conversationId: "c-1" });

    expect(out.isError).toBeUndefined();
    // The conversation id has to reach the server, or every turn starts afresh
    // and the agent has no memory of what was just said.
    expect(sent.url).toContain("c-1");
    expect(sent.url).toContain("a-1");
  });

  test("an agent turn is always sent in the one mode the agent stream accepts", async () => {
    // `quick` is the only mode the agent endpoint takes.
    const { core, sent } = recording(finished);

    await ask(core, { agentId: "a-1", conversationId: "c-1" });

    expect((sent.body as { chatMode?: string })?.chatMode).toBe("quick");
  });
});

describe("plain chat", () => {
  // Plain chat runs in agent mode. With no `agentCapabilities`, the backend
  // turns on both internal search and web search.
  test("a new conversation is sent in agent mode with no capability flags", async () => {
    const { core, sent } = recording(finished);

    await ask(core);

    expect(sent.url).toContain("/conversations/stream");
    expect(sent.body).toMatchObject({ chatMode: "agent" });
    expect(sent.body).not.toHaveProperty("agentCapabilities");
  });

  test("a follow-up turn is sent in agent mode", async () => {
    const { core, sent } = recording(finished);

    await ask(core, { conversationId: "c-1" });

    expect(sent.url).toContain("/conversations/c-1/messages/stream");
    expect(sent.body).toMatchObject({ chatMode: "agent" });
  });
});

describe("keyword search wait", () => {
  // Inside the assistant, each search waited up to 35 s for its keyword
  // (grep) matches after its vector results. A calling agent asks for the
  // short wait on every turn and route; the request models must carry the
  // field, or the SDK's schema strips it before it is sent.
  const routes: Array<[string, Record<string, unknown>]> = [
    ["a new conversation", {}],
    ["a follow-up", { conversationId: "c-1" }],
    ["a new agent conversation", { agentId: "a-1" }],
    ["an agent follow-up", { agentId: "a-1", conversationId: "c-1" }],
  ];
  for (const [name, args] of routes) {
    test(`${name} asks for the short keyword search wait`, async () => {
      const { core, sent } = recording(finished);

      await ask(core, args);

      expect(sent.body).toMatchObject({ keywordSearchBudget: "short" });
    });
  }
});

describe("chat without actions", () => {
  const routes: Array<[string, Record<string, unknown>]> = [
    ["a new conversation", {}],
    ["a follow-up", { conversationId: "c-1" }],
    ["a new agent conversation", { agentId: "a-1" }],
    ["an agent follow-up", { agentId: "a-1", conversationId: "c-1" }],
  ];
  const noActions = createChatTool({ actions: false });
  for (const [name, args] of routes) {
    test(`${name} sends an empty tool list, so no connected action can run`, async () => {
      const { core, sent } = recording(finished);
      await noActions.tool(core, { query: "q", ...args } as never, { mcpReq: { signal: new AbortController().signal } } as never);
      expect((sent.body as { tools?: unknown }).tools).toEqual([]);
    });
    test(`${name} with actions on sends no tool list, as before`, async () => {
      const { core, sent } = recording(finished);
      await ask(core, args);
      expect(sent.body).not.toHaveProperty("tools");
    });
  }

  test("its description says it cannot act, and it is not destructive", () => {
    expect(noActions.description).toContain("It cannot act here");
    expect(noActions.description).not.toContain("It can also act");
    expect(noActions.description).not.toContain("take an action");
    expect(noActions.annotations.destructiveHint).toBe(false);
    expect(createChatTool({ actions: true })).toBe(tool$pipeshubChat);
  });
});
