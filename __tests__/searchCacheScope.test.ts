import { afterEach, describe, expect, test } from "bun:test";
import { searchCacheKey, setSearchCacheScope } from "../src/mcp-server/tools/_searchResults.js";

const creds = { headers: { Authorization: "Bearer x" } };
const args = { query: "q", limit: 10 };

describe("search page cache scope", () => {
  afterEach(() => setSearchCacheScope(undefined));

  test("without a scope the key is the same as before for the same caller and arguments", () => {
    expect(searchCacheKey(creds, args)).toBe(searchCacheKey(creds, { ...args }));
  });

  test("a registered scope separates calls that differ only in it, read at call time", () => {
    let current: unknown = { status: "final" };
    setSearchCacheScope(() => current);
    const final = searchCacheKey(creds, args);
    current = { status: "draft" };
    const draft = searchCacheKey(creds, args);
    current = undefined;
    const none = searchCacheKey(creds, args);
    expect(new Set([final, draft, none]).size).toBe(3);
    current = { status: "final" };
    expect(searchCacheKey(creds, args)).toBe(final);
  });

  test("a scope that returns nothing keys like no scope", () => {
    const before = searchCacheKey(creds, args);
    setSearchCacheScope(() => undefined);
    expect(searchCacheKey(creds, args)).toBe(before);
  });
});
