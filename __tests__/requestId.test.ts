import { describe, expect, test } from "bun:test";
import { bindNewRequestId } from "../src/hooks/request-context.js";
import { RequestIDHook } from "../src/hooks/requestid.js";
import { httpErrorResult } from "../src/mcp-server/tools/_helpers.js";

const hook = new RequestIDHook();
const jwt = (claims: object): string =>
  `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.y`;
const send = (headers: Record<string, string> = {}): Request =>
  hook.beforeRequest({} as never, new Request("http://pipeshub.test/api", { headers }));

describe("request id", () => {
  test("one mcp-<nanoid> per tool call, with no user id in it", () => {
    bindNewRequestId();
    const first = send({ authorization: `Bearer ${jwt({ userId: "u-secret" })}` });
    const id = first.headers.get("x-request-id")!;
    expect(id).toMatch(/^mcp-[A-Za-z0-9_-]{21}$/);
    expect(id).not.toContain("u-secret");
    expect(send().headers.get("x-request-id")).toBe(id);
  });

  test("an id the request already carries is kept", () => {
    bindNewRequestId();
    expect(send({ "x-request-id": "web-outer" }).headers.get("x-request-id")).toBe("web-outer");
  });

  test("an error that names no id quotes the id the failing request went out with", async () => {
    bindNewRequestId();
    send();
    send({ "x-request-id": "web-outer" });
    const text = (await httpErrorResult(new Response("", { status: 500 }), "Search"))!
      .content.map((c) => ("text" in c ? c.text : "")).join("");
    expect(text).toContain("Request id: web-outer.");
  });

  test("a failed call tells the model the id to quote", async () => {
    const answered = new Response("", { status: 500, headers: { "x-request-id": "mcp-abc" } });
    const result = await httpErrorResult(answered, "Search");
    expect(result!.content.map((c) => ("text" in c ? c.text : "")).join("")).toContain("Request id: mcp-abc.");
    const forged = new Response("", { status: 500, headers: { "x-request-id": "a b<script>" } });
    const text = (await httpErrorResult(forged, "Search"))!.content.map((c) => ("text" in c ? c.text : "")).join("");
    expect(text).not.toContain("Request id: a b");
  });
});
