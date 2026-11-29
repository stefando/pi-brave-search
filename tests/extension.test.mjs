import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { afterEach, beforeEach, mock, test } from "node:test";

import registerExtension from "../extensions/index.ts";

// Fake credential only. These tests never read the real keychain or call Brave.
const API_KEY = "test-brave-key-not-a-real-credential";
let tool;
let statusCommand;
let keychain;
let fetchMock;
let originalApiKey;

beforeEach(() => {
  originalApiKey = process.env.BRAVE_API_KEY;
  process.env.BRAVE_API_KEY = API_KEY;
  keychain = mock.method(childProcess, "execFileSync", () => {
    throw new Error("Test keychain unavailable");
  });
  syncBuiltinESMExports();
  fetchMock = mock.method(globalThis, "fetch", async () =>
    Response.json({ grounding: { generic: [] } }),
  );
  registerExtension({
    registerTool(definition) {
      tool = definition;
    },
    registerCommand(name, definition) {
      assert.equal(name, "brave-status");
      statusCommand = definition;
    },
  });
});

afterEach(() => {
  if (originalApiKey === undefined) {
    delete process.env.BRAVE_API_KEY;
  } else {
    process.env.BRAVE_API_KEY = originalApiKey;
  }
  mock.restoreAll();
  syncBuiltinESMExports();
});

function search(params, signal) {
  return tool.execute("test-call", params, signal, undefined, {});
}

function requestBody(callIndex = 0) {
  const [, options] = fetchMock.mock.calls[callIndex].arguments;
  return JSON.parse(options.body);
}

test("registers a read-only web tool with a parameter schema", () => {
  assert.equal(tool.name, "brave_search");
  assert.equal(tool.parameters.type, "object");
  assert.deepEqual(tool.parameters.required, ["query"]);
  assert.equal(tool.outputSchema.type, "object");
  assert.deepEqual(tool.outputSchema.required, [
    "query",
    "resultCount",
    "sources",
  ]);
  assert.equal(tool.exposure, "direct");
  assert.equal(tool.executionMode, "parallel");
  assert.equal(tool.parameters.properties.numResults.type, "integer");
  assert.equal(tool.parameters.properties.numResults.minimum, 1);
  assert.equal(tool.parameters.properties.numResults.maximum, 50);
  assert.deepEqual(tool.annotations, {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  });
});

test("sends POST JSON defaults and formats only the leading snippet", async () => {
  fetchMock.mock.mockImplementation(async () =>
    Response.json({
      grounding: {
        generic: [
          { title: "Ignored without URL" },
          {
            url: "https://example.com/guide",
            title: "Example",
            snippets: ["First chunk", "Second chunk"],
          },
        ],
      },
    }),
  );
  const result = await search({ query: "  pi extensions  " });
  const [url, options] = fetchMock.mock.calls[0].arguments;
  assert.equal(url, "https://api.search.brave.com/res/v1/llm/context");
  assert.equal(options.method, "POST");
  assert.equal(options.headers["Content-Type"], "application/json");
  assert.equal(options.headers["X-Subscription-Token"], API_KEY);
  assert.ok(options.signal instanceof AbortSignal);
  assert.deepEqual(requestBody(), {
    q: "pi extensions",
    count: 5,
    maximum_number_of_urls: 5,
    maximum_number_of_tokens: 4096,
  });
  assert.deepEqual(result.details, {
    provider: "brave-llm-context",
    query: "pi extensions",
    resultCount: 1,
    sources: [
      {
        url: "https://example.com/guide",
        title: "Example",
        hostname: "example.com",
      },
    ],
  });
  assert.deepEqual(result.structuredContent, {
    query: "pi extensions",
    resultCount: 1,
    sources: [
      {
        url: "https://example.com/guide",
        title: "Example",
        snippets: ["First chunk", "Second chunk"],
      },
    ],
  });
  assert.match(result.content[0].text, /Example\n.*https:\/\/example\.com/);
  assert.match(result.content[0].text, /First chunk/);
  assert.doesNotMatch(result.content[0].text, /Second chunk/);
});

test("passes Brave localization, budget, and relevance controls", async () => {
  await search({
    query: "pi",
    country: "de",
    searchLang: "de",
    safesearch: "strict",
    contextThresholdMode: "strict",
    spellcheck: false,
    operators: true,
    operatorsFallback: false,
    enableSourceMetadata: true,
    maxTokens: 24576,
    maxTokensPerUrl: 2048,
    maxSnippets: 40,
    maxSnippetsPerUrl: 8,
    dateRange: "2026-10-01to2026-11-29",
    recencyFilter: "week",
  });
  assert.deepEqual(requestBody(), {
    q: "pi",
    count: 5,
    maximum_number_of_urls: 5,
    maximum_number_of_tokens: 24576,
    maximum_number_of_tokens_per_url: 2048,
    maximum_number_of_snippets: 40,
    maximum_number_of_snippets_per_url: 8,
    freshness: "2026-10-01to2026-11-29",
    country: "de",
    search_lang: "de",
    safesearch: "strict",
    context_threshold_mode: "strict",
    spellcheck: false,
    operators: true,
    operators_fallback: false,
    enable_source_metadata: true,
  });
});

test("applies allowedDomains via site operators and blockedDomains via inline Goggles", async () => {
  await search({
    query: "quickjs wasi",
    allowedDomains: ["https://github.com/foo", "docs.rs"],
    blockedDomains: ["pinterest.com", "Spam.Example"],
  });
  const body = requestBody();
  assert.equal(body.q, "quickjs wasi (site:github.com OR site:docs.rs)");
  assert.equal(body.operators, true);
  assert.equal(
    body.goggles,
    "$discard,site=pinterest.com\n$discard,site=spam.example",
  );
});

test("rejects invalid domain filters, bad dateRange, and >3 goggles before fetching", async () => {
  await assert.rejects(
    search({ query: "pi", allowedDomains: ["bad domain"] }),
    /invalid domain/,
  );
  await assert.rejects(
    search({ query: "pi", dateRange: "2026-11-01" }),
    /YYYY-MM-DDtoYYYY-MM-DD/,
  );
  await assert.rejects(
    search({
      query: "pi",
      blockedDomains: ["spam.com"],
      goggles: ["g1", "g2", "g3"],
    }),
    /at most 3 goggles/,
  );
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("includes current source metadata and grounding.map deduplication", async () => {
  fetchMock.mock.mockImplementation(async () =>
    Response.json({
      grounding: {
        generic: [
          {
            url: "https://example.com",
            title: "Example",
            snippets: ["A fact"],
          },
        ],
        map: [
          {
            url: "https://example.com",
            title: "Duplicate",
            snippets: ["Ignored"],
          },
          {
            url: "https://maps.example.com/place",
            title: "Local Place",
            snippets: ["Open 9-5"],
          },
        ],
      },
      sources: {
        "https://example.com": {
          hostname: "example.com",
          age: ["Monday", "2026-11-21", "Today", "2026-11-21T12:00:00Z"],
          description: "Example description",
          site_name: "Example Site",
          favicon: "https://example.com/favicon.ico",
          thumbnail: {
            src: "https://example.com/thumb.jpg",
            original: "https://example.com/image.jpg",
          },
          fetched_content_timestamp: 1763733600,
        },
      },
    }),
  );
  const result = await search({
    query: "pi",
    enableSourceMetadata: true,
  });
  assert.equal(result.details.resultCount, 2);
  assert.deepEqual(result.structuredContent.sources[0], {
    url: "https://example.com",
    title: "Example",
    snippets: ["A fact"],
    hostname: "example.com",
    age: ["Monday", "2026-11-21", "Today", "2026-11-21T12:00:00Z"],
    description: "Example description",
    siteName: "Example Site",
    favicon: "https://example.com/favicon.ico",
    thumbnail: {
      src: "https://example.com/thumb.jpg",
      original: "https://example.com/image.jpg",
    },
    fetchedContentTimestamp: 1763733600,
  });
  assert.equal(
    result.structuredContent.sources[1].url,
    "https://maps.example.com/place",
  );
  assert.match(result.content[0].text, /Example description/);
  assert.match(result.content[0].text, /Source age: Monday/);
});

test("clamps the result limit and bounds expanded content", async () => {
  fetchMock.mock.mockImplementation(async () =>
    Response.json({
      grounding: {
        generic: Array.from({ length: 60 }, (_, i) => ({
          url: `https://example.com/${i}`,
          snippets: ["First chunk", "x".repeat(9_000)],
        })),
      },
    }),
  );
  const result = await search({
    query: "pi",
    numResults: 100,
    includeContent: true,
    recencyFilter: "week",
  });
  const body = requestBody();
  assert.equal(body.count, 50);
  assert.equal(body.maximum_number_of_urls, 50);
  assert.equal(body.maximum_number_of_tokens, 16384);
  assert.equal(body.freshness, "pw");
  assert.equal(result.details.resultCount, 50);
  assert.match(result.content[0].text, /First chunk\n\nx+/);
  assert.match(result.content[0].text, /content truncated at 8000 chars/);
  assert.doesNotMatch(result.content[0].text, /x{8001}/);
});

test("renderCall and renderResult reuse lastComponent and format collapsed/expanded/error states", () => {
  const theme = {
    fg: (_role, text) => text,
    bold: (text) => text,
  };
  const call1 = tool.renderCall(
    { query: "pi", allowedDomains: ["github.com"], recencyFilter: "day" },
    theme,
    { lastComponent: undefined },
  );
  const call2 = tool.renderCall({ query: "next" }, theme, {
    lastComponent: call1,
  });
  assert.equal(call1, call2);
  assert.match(call2.render(80).join("\n"), /brave_search "next"/);

  const partial = tool.renderResult(
    { content: [], details: undefined },
    { expanded: false, isPartial: true },
    theme,
    {
      lastComponent: undefined,
      isError: false,
      keyHint: (k, d) => `${k}:${d}`,
    },
  );
  assert.match(partial.render(80).join("\n"), /Searching Brave/);

  const collapsed = tool.renderResult(
    {
      content: [{ type: "text", text: "full output body" }],
      details: {
        provider: "brave-llm-context",
        query: "pi",
        resultCount: 1,
        sources: [
          {
            title: "Example",
            hostname: "example.com",
            url: "https://example.com",
          },
        ],
      },
    },
    { expanded: false, isPartial: false },
    theme,
    {
      lastComponent: partial,
      isError: false,
      durationMs: 42,
      keyHint: (_k, d) => `ctrl+o ${d}`,
    },
  );
  assert.equal(collapsed, partial);
  const collapsedText = collapsed.render(120).join("\n");
  assert.match(collapsedText, /1 source \(42 ms\)/);
  assert.match(collapsedText, /example\.com Example/);
  assert.match(collapsedText, /ctrl\+o to expand/);
  assert.doesNotMatch(collapsedText, /full output body/);

  const expanded = tool.renderResult(
    {
      content: [{ type: "text", text: "full output body" }],
      details: {
        provider: "brave-llm-context",
        query: "pi",
        resultCount: 1,
        sources: [],
      },
    },
    { expanded: true, isPartial: false },
    theme,
    { lastComponent: collapsed, isError: false, durationMs: 42 },
  );
  assert.match(expanded.render(120).join("\n"), /full output body/);
});

test("reports no results for an empty response", async () => {
  fetchMock.mock.mockImplementation(async () => Response.json({}));
  const result = await search({ query: "pi" });
  assert.equal(result.content[0].text, 'No results for "pi"');
  assert.equal(result.details.resultCount, 0);
  assert.deepEqual(result.structuredContent, {
    query: "pi",
    resultCount: 0,
    sources: [],
  });
});

test("rejects blank queries without making a network request", async () => {
  await assert.rejects(search({ query: " \n " }), /query must not be empty/);
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("reads credentials for every search so rotation needs no restart", async () => {
  await search({ query: "first" });
  process.env.BRAVE_API_KEY = "rotated-test-key";
  await search({ query: "second" });
  assert.equal(keychain.mock.callCount(), 0);
  assert.equal(
    fetchMock.mock.calls[1].arguments[1].headers["X-Subscription-Token"],
    "rotated-test-key",
  );
});

test("missing credentials fail with setup instructions before fetching", async () => {
  delete process.env.BRAVE_API_KEY;
  await assert.rejects(search({ query: "pi" }), /Set BRAVE_API_KEY/);
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("redacts echoed credentials before truncating HTTP errors", async () => {
  fetchMock.mock.mockImplementation(
    async () => new Response(`${"x".repeat(290)}${API_KEY}`, { status: 401 }),
  );
  await assert.rejects(search({ query: "pi" }), (error) => {
    assert.match(error.message, /Brave API error 401/);
    assert.doesNotMatch(error.message, /test-brave-key/);
    return true;
  });
});

test("redacts credentials from network failures", async () => {
  fetchMock.mock.mockImplementation(async () => {
    throw new Error(`Request failed with ${API_KEY}`);
  });
  await assert.rejects(search({ query: "pi" }), {
    message: "Request failed with [REDACTED_API_KEY]",
  });
});

test("propagates the caller's abort signal through Pi's execute signature", async () => {
  const controller = new AbortController();
  fetchMock.mock.mockImplementation(async (_url, { signal }) => {
    controller.abort();
    signal.throwIfAborted();
  });
  await assert.rejects(search({ query: "pi" }, controller.signal), {
    name: "AbortError",
  });
});

test("status reports only credential availability", async () => {
  const notifications = [];
  const ctx = { ui: { notify: (...args) => notifications.push(args) } };
  await statusCommand.handler("", ctx);
  delete process.env.BRAVE_API_KEY;
  await statusCommand.handler("", ctx);
  assert.equal(notifications[0][1], "info");
  assert.equal(notifications[1][1], "warning");
  assert.doesNotMatch(JSON.stringify(notifications), new RegExp(API_KEY));
});
