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

// Match Pi 1.6's full execute signature, including optional progress/context.
function search(params, signal) {
  return tool.execute("test-call", params, signal, undefined, {});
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
  assert.equal(tool.parameters.properties.numResults.maximum, 20);
  assert.deepEqual(tool.annotations, {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  });
});

test("sends defaults and formats only the leading snippet", async () => {
  fetchMock.mock.mockImplementation(async () =>
    Response.json({
      grounding: {
        generic: [
          { title: "Ignored without URL" },
          {
            url: "https://example.com",
            title: "Example",
            snippets: ["First chunk", "Second chunk"],
          },
        ],
      },
    }),
  );
  const result = await search({ query: "  pi extensions  " });
  const [url, options] = fetchMock.mock.calls[0].arguments;
  assert.equal(url.searchParams.get("q"), "pi extensions");
  assert.equal(url.searchParams.get("count"), "5");
  assert.equal(url.searchParams.get("maximum_number_of_urls"), "5");
  assert.equal(url.searchParams.get("maximum_number_of_tokens"), "4096");
  assert.equal(options.headers["X-Subscription-Token"], API_KEY);
  assert.ok(options.signal instanceof AbortSignal);
  assert.deepEqual(result.details, {
    provider: "brave-llm-context",
    query: "pi extensions",
    resultCount: 1,
  });
  assert.deepEqual(result.structuredContent, {
    query: "pi extensions",
    resultCount: 1,
    sources: [
      {
        url: "https://example.com",
        title: "Example",
        snippets: ["First chunk", "Second chunk"],
      },
    ],
  });
  assert.match(result.content[0].text, /Example\n.*https:\/\/example.com/);
  assert.match(result.content[0].text, /First chunk/);
  assert.doesNotMatch(result.content[0].text, /Second chunk/);
});

test("passes Brave localization and relevance controls", async () => {
  await search({
    query: "pi",
    country: "de",
    searchLang: "de",
    safesearch: "strict",
    contextThresholdMode: "strict",
    spellcheck: false,
    enableSourceMetadata: true,
  });
  const [url] = fetchMock.mock.calls[0].arguments;
  assert.equal(url.searchParams.get("country"), "de");
  assert.equal(url.searchParams.get("search_lang"), "de");
  assert.equal(url.searchParams.get("safesearch"), "strict");
  assert.equal(url.searchParams.get("context_threshold_mode"), "strict");
  assert.equal(url.searchParams.get("spellcheck"), "false");
  assert.equal(url.searchParams.get("enable_source_metadata"), "true");
});

test("includes current source metadata in structured output", async () => {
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
  assert.match(result.content[0].text, /Example description/);
  assert.match(result.content[0].text, /Source age: Monday/);
});

test("clamps the result limit and bounds expanded content", async () => {
  fetchMock.mock.mockImplementation(async () =>
    Response.json({
      grounding: {
        generic: Array.from({ length: 25 }, () => ({
          url: "https://example.com",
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
  const [url] = fetchMock.mock.calls[0].arguments;
  assert.equal(url.searchParams.get("count"), "20");
  assert.equal(url.searchParams.get("maximum_number_of_urls"), "20");
  assert.equal(url.searchParams.get("maximum_number_of_tokens"), "16384");
  assert.equal(url.searchParams.get("freshness"), "pw");
  assert.equal(result.details.resultCount, 20);
  assert.match(result.content[0].text, /First chunk\n\nx+/);
  assert.match(result.content[0].text, /content truncated at 8000 chars/);
  assert.doesNotMatch(result.content[0].text, /x{8001}/);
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
