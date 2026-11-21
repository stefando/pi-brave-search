/**
 * pi-brave-search — web search via the Brave LLM Context API.
 *
 * Deliberately minimal (v0.2):
 * - ONE tool: brave_search
 * - ONE key: BRAVE_API_KEY override, or macOS Keychain (service
 *   "pi-brave-search", account "brave-api-key") — no plain-file storage
 * - no API fallbacks, no caching, no curation — failures surface as plain errors
 *   so you can see exactly what went wrong
 *
 * Non-negotiables inherited from real-world use:
 * 1. credentials are resolved at call time — Keychain rotation needs no restart
 * 2. the key is redacted from every error message (Brave echoes the
 *    X-Subscription-Token back in some error bodies) and is never shown
 *    by any command or status output
 * 3. hard 30s timeout + caller abort propagation
 * 4. missing or blank credentials → loud, actionable failure
 *
 * Roadmap (see README): domain filters, responseId storage for full content.
 */

import { execFileSync } from "node:child_process";

import { Text } from "@earendil-works/pi-tui";
import type {
  AgentToolResult,
  ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";

// ─── Configuration ──────────────────────────────────────────────────────────

const BRAVE_LLM_CONTEXT_URL = "https://api.search.brave.com/res/v1/llm/context";
const TIMEOUT_MS = 30_000;
const MAX_RESULTS = 20;
const DEFAULT_RESULTS = 5;
/** Cap per-source extracted text so one long page can't blow the context. */
const MAX_CONTENT_CHARS = 8_000;

const API_KEY_ENV = "BRAVE_API_KEY";
const KEYCHAIN_SERVICE = "pi-brave-search";
const KEYCHAIN_ACCOUNT = "brave-api-key";

/** Our recencyFilter values → Brave's `freshness` codes. */
const FRESHNESS: Record<string, string> = {
  day: "pd",
  week: "pw",
  month: "pm",
  year: "py",
};

// ─── Tool parameters ────────────────────────────────────────────────────────

/**
 * The tool's parameters, described with TypeBox (the schema library Pi's
 * registerTool expects). Each `Type.*` call builds a plain JSON Schema object
 * at runtime — Pi sends it to the LLM as the tool definition — and TypeScript
 * derives the matching static type from it (see SearchParams below).
 */
const Params = Type.Object({
  query: Type.String({ description: "Search query" }),
  numResults: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: MAX_RESULTS,
      description: `Number of results, 1-${MAX_RESULTS} (default ${DEFAULT_RESULTS})`,
    }),
  ),
  includeContent: Type.Optional(
    Type.Boolean({
      description:
        "Request more of Brave's query-relevant extracted chunks per source (raises the token budget; more context usage)",
    }),
  ),
  country: Type.Optional(
    Type.String({
      minLength: 2,
      maxLength: 3,
      description:
        "Two-letter country code or ALL used to target search results",
    }),
  ),
  searchLang: Type.Optional(
    Type.String({
      minLength: 2,
      description:
        "Language preference for search results, such as en or pt-BR",
    }),
  ),
  safesearch: Type.Optional(
    Type.Union(
      [Type.Literal("off"), Type.Literal("moderate"), Type.Literal("strict")],
      {
        description: "Adult content filtering level",
      },
    ),
  ),
  contextThresholdMode: Type.Optional(
    Type.Union(
      [
        Type.Literal("strict"),
        Type.Literal("balanced"),
        Type.Literal("lenient"),
        Type.Literal("disabled"),
      ],
      {
        description:
          "Relevance threshold: strict reduces noise, lenient increases recall, disabled returns extracted content without threshold filtering",
      },
    ),
  ),
  spellcheck: Type.Optional(
    Type.Boolean({ description: "Whether Brave should spellcheck the query" }),
  ),
  enableSourceMetadata: Type.Optional(
    Type.Boolean({
      description:
        "Include source descriptions, host names, favicons, thumbnails, and fetch timestamps",
    }),
  ),
  recencyFilter: Type.Optional(
    Type.Union(
      [
        Type.Literal("day"),
        Type.Literal("week"),
        Type.Literal("month"),
        Type.Literal("year"),
      ],
      {
        description: "Only include results from this time period",
      },
    ),
  ),
});

/**
 * The TypeScript type of the parameters, derived from the schema above:
 * { query: string; numResults?: number; includeContent?: boolean;
 *   country?: string; searchLang?: string; safesearch?: ...;
 *   contextThresholdMode?: ...; spellcheck?: boolean;
 *   enableSourceMetadata?: boolean;
 *   recencyFilter?: "day" | "week" | "month" | "year" }
 */
type SearchParams = Static<typeof Params>;

// ─── Brave API response shape ───────────────────────────────────────────────

/** The subset of the Brave LLM Context response that we read. */
interface BraveResponse {
  grounding?: { generic?: BraveGroundingSource[] };
  sources?: Record<string, BraveSourceMetadata>;
}

interface BraveGroundingSource {
  url?: string;
  title?: string;
  snippets?: string[];
}

interface BraveSourceMetadata {
  title?: string;
  hostname?: string;
  age?: string[];
  description?: string;
  site_name?: string;
  favicon?: string;
  thumbnail?: { src?: string; original?: string };
  fetched_content_timestamp?: number;
}

/** Metadata attached to each tool result, for Pi's rendering and state. */
interface BraveDetails {
  provider: "brave-llm-context";
  query: string;
  resultCount: number;
}

// ─── Extension entry point ──────────────────────────────────────────────────

/** Pi calls this once when loading the extension. */
export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "brave_search",
    label: "Brave Search",
    exposure: "direct",
    executionMode: "parallel",
    promptSnippet:
      "Search the live web for current, factual, or externally sourced information",
    promptGuidelines: [
      "Use brave_search for questions that need current or independently sourced web information.",
      "Keep includeContent false for quick lookups and true only when the source passages are needed.",
    ],
    description:
      "Search the web via the Brave LLM Context API. Returns ranked, pre-extracted content " +
      "chunks for the top URLs — ready to synthesize without further fetching. " +
      "Use includeContent=true when you need more than the leading snippet per source.",
    parameters: Params,
    outputSchema: Type.Object({
      query: Type.String(),
      resultCount: Type.Integer({ minimum: 0 }),
      sources: Type.Array(
        Type.Object({
          url: Type.String(),
          title: Type.String(),
          snippets: Type.Array(Type.String()),
          hostname: Type.Optional(Type.String()),
          age: Type.Optional(Type.Array(Type.String())),
          description: Type.Optional(Type.String()),
          siteName: Type.Optional(Type.String()),
          favicon: Type.Optional(Type.String()),
          thumbnail: Type.Optional(
            Type.Object({
              src: Type.Optional(Type.String()),
              original: Type.Optional(Type.String()),
            }),
          ),
          fetchedContentTimestamp: Type.Optional(Type.Integer()),
        }),
      ),
    }),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },

    /** Runs each time the LLM calls the tool. */
    async execute(_toolCallId, params: SearchParams, signal?: AbortSignal) {
      const credential = getCredential();
      if (!credential) {
        throw new Error(credentialSetupInstructions());
      }
      const apiKey = credential.key;

      const query = params.query.trim();
      if (query === "") {
        throw new Error("brave_search: query must not be empty");
      }
      // `??` falls back to the default when numResults was not given;
      // then clamp to 1..MAX_RESULTS.
      const numResults = Math.max(
        1,
        Math.min(Math.floor(params.numResults ?? DEFAULT_RESULTS), MAX_RESULTS),
      );

      const url = new URL(BRAVE_LLM_CONTEXT_URL);
      url.searchParams.set("q", query);
      url.searchParams.set("count", String(numResults));
      url.searchParams.set("maximum_number_of_urls", String(numResults));
      // LLM Context API is token-budgeted: small budget for snippets,
      // larger budget when the caller wants the extracted content.
      url.searchParams.set(
        "maximum_number_of_tokens",
        params.includeContent ? "16384" : "4096",
      );
      if (params.recencyFilter) {
        url.searchParams.set("freshness", FRESHNESS[params.recencyFilter]);
      }
      if (params.country) url.searchParams.set("country", params.country);
      if (params.searchLang)
        url.searchParams.set("search_lang", params.searchLang);
      if (params.safesearch)
        url.searchParams.set("safesearch", params.safesearch);
      if (params.contextThresholdMode) {
        url.searchParams.set(
          "context_threshold_mode",
          params.contextThresholdMode,
        );
      }
      if (params.spellcheck !== undefined) {
        url.searchParams.set("spellcheck", String(params.spellcheck));
      }
      if (params.enableSourceMetadata !== undefined) {
        url.searchParams.set(
          "enable_source_metadata",
          String(params.enableSourceMetadata),
        );
      }

      // Abort on whichever comes first: our timeout or the caller cancelling.
      const signals = [AbortSignal.timeout(TIMEOUT_MS)];
      if (signal) {
        signals.push(signal);
      }

      try {
        const response = await fetch(url, {
          headers: {
            "X-Subscription-Token": apiKey,
            Accept: "application/json",
          },
          signal: AbortSignal.any(signals),
        });

        if (!response.ok) {
          const body = await response.text();
          // Redact FIRST, then truncate: truncating first could cut a full
          // echoed key into a fragment that no longer matches for redaction.
          const safe = redact(body, apiKey);
          throw new Error(
            `Brave API error ${response.status}: ${safe.slice(0, 300)}`,
          );
        }

        // json() is untyped; we assert the shape we expect (not checked at runtime,
        // hence the optional fields and the `?.` / `??` guards below).
        const data = (await response.json()) as BraveResponse;
        const sources = (data.grounding?.generic ?? [])
          .filter((s) => s.url)
          .slice(0, numResults);
        return buildResult(
          query,
          sources,
          params.includeContent === true,
          data.sources,
        );
      } catch (err) {
        // Never let the key leak into the error the agent (or a log) sees.
        const message = err instanceof Error ? err.message : String(err);
        const redacted = redact(message, apiKey);
        if (redacted !== message) {
          throw new Error(redacted);
        }
        throw err;
      }
    },

    /** How the call is shown in Pi's terminal UI. */
    renderCall(args: { query?: string }, theme, context) {
      const component =
        (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
      component.setText(
        theme.fg("toolTitle", theme.bold("brave_search ")) +
          theme.fg("muted", `"${args.query ?? ""}"`),
      );
      return component;
    },

    /** How the result is shown in Pi's terminal UI. */
    renderResult(result, _exp, theme, context) {
      const text = result.content[0];
      if (text?.type !== "text") return new Text("", 0, 0);

      let rendered = context.isError
        ? theme.fg("error", text.text)
        : theme.fg("text", text.text);
      if (context.durationMs !== undefined) {
        rendered +=
          "\n" + theme.fg("dim", `Completed in ${context.durationMs} ms`);
      }
      return new Text(rendered, 0, 0);
    },
  });

  pi.registerCommand("brave-status", {
    description: "Show brave_search configuration status",
    handler: async (_args, ctx) => {
      // Report only the source, never key material; this does not validate it.
      try {
        const credential = getCredential();
        ctx.ui.notify(
          credential
            ? `brave_search: configured (${credential.source}; not API-validated)`
            : credentialSetupInstructions(),
          credential ? "info" : "warning",
        );
      } catch (err) {
        ctx.ui.notify((err as Error).message, "warning");
      }
    },
  });
}

// ─── Helpers ────────────────────────────────────────────────────────────────

interface Credential {
  key: string;
  source: "BRAVE_API_KEY environment variable" | "macOS Keychain";
}

/** Resolve at call time. An explicit env override never falls back to Keychain. */
function getCredential(): Credential | null {
  const override = process.env[API_KEY_ENV];
  if (override !== undefined) {
    const key = override.trim();
    if (!key) {
      throw new Error(
        `brave_search: ${API_KEY_ENV} is set but blank. Set a non-empty key or unset it to use platform credentials.`,
      );
    }
    return { key, source: "BRAVE_API_KEY environment variable" };
  }

  if (process.platform !== "darwin") return null;

  try {
    const out = execFileSync(
      "security",
      [
        "find-generic-password",
        "-s",
        KEYCHAIN_SERVICE,
        "-a",
        KEYCHAIN_ACCOUNT,
        "-w",
      ],
      { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] },
    );
    const key = out.trim();
    return key ? { key, source: "macOS Keychain" } : null;
  } catch {
    return null;
  }
}

function credentialSetupInstructions(): string {
  const environmentInstructions =
    `Set ${API_KEY_ENV} in the environment before starting Pi. ` +
    `Get a key at https://brave.com/search/api/.`;
  if (process.platform !== "darwin") {
    return `brave_search is not configured. ${environmentInstructions}`;
  }

  return (
    `brave_search is not configured: no keychain entry (service "${KEYCHAIN_SERVICE}", ` +
    `account "${KEYCHAIN_ACCOUNT}"). Store a key with:
` +
    `  security add-generic-password -s ${KEYCHAIN_SERVICE} -a ${KEYCHAIN_ACCOUNT} -U -w
` +
    `(-w is last on purpose: it makes security prompt for the key at a hidden prompt, ` +
    `so it never lands in shell history or process args; ` +
    `-U replaces an existing entry, so the same command also rotates it). ` +
    `The first read after storing may prompt for keychain access (choose "Always Allow"). ` +
    `Alternatively, ${environmentInstructions} ${API_KEY_ENV} takes precedence over Keychain.`
  );
}

function redact(text: string, key: string | null): string {
  return key ? text.split(key).join("[REDACTED_API_KEY]") : text;
}

/** Format the sources as the plain-text result the LLM reads. */
function buildResult(
  query: string,
  sources: BraveGroundingSource[],
  includeContent: boolean,
  sourceMetadata?: Record<string, BraveSourceMetadata>,
): AgentToolResult<BraveDetails> {
  const details: BraveDetails = {
    provider: "brave-llm-context",
    query,
    resultCount: sources.length,
  };

  const structuredSources = sources
    .filter((source) => source.url)
    .map((source) => {
      const metadata = sourceMetadata?.[source.url!];
      return {
        url: source.url!,
        title: source.title || source.url!,
        snippets: source.snippets ?? [],
        ...(metadata?.hostname ? { hostname: metadata.hostname } : {}),
        ...(metadata?.age ? { age: metadata.age } : {}),
        ...(metadata?.description ? { description: metadata.description } : {}),
        ...(metadata?.site_name ? { siteName: metadata.site_name } : {}),
        ...(metadata?.favicon ? { favicon: metadata.favicon } : {}),
        ...(metadata?.thumbnail ? { thumbnail: metadata.thumbnail } : {}),
        ...(metadata?.fetched_content_timestamp !== undefined
          ? {
              fetchedContentTimestamp: metadata.fetched_content_timestamp,
            }
          : {}),
      };
    });

  if (sources.length === 0) {
    return {
      content: [{ type: "text", text: `No results for "${query}"` }],
      details,
      structuredContent: {
        query,
        resultCount: 0,
        sources: [],
      },
    };
  }

  const lines: string[] = [`${sources.length} source(s) for "${query}":`, ""];
  let index = 0;
  for (const source of sources) {
    index += 1;
    const title = source.title || source.url || "";
    lines.push(`${index}. ${title}`);
    lines.push(`   ${source.url}`);
    const metadata = source.url ? sourceMetadata?.[source.url] : undefined;
    if (metadata?.description) lines.push(`   ${metadata.description}`);
    if (metadata?.age?.[0]) {
      lines.push(`   Source age: ${metadata.age.join(" | ")}`);
    }
    const snippets = source.snippets ?? [];
    // Each snippet exactly once: the leading chunk alone (default) or all
    // chunks combined (includeContent) — capped to MAX_CONTENT_CHARS.
    const combined = includeContent
      ? snippets.join("\n\n")
      : (snippets[0] ?? "");
    if (combined) {
      const bounded =
        combined.length > MAX_CONTENT_CHARS
          ? `${combined.slice(0, MAX_CONTENT_CHARS)}\n   [content truncated at ${MAX_CONTENT_CHARS} chars]`
          : combined;
      lines.push(`   ${bounded}`);
    }
    lines.push("");
  }

  return {
    content: [{ type: "text", text: lines.join("\n") }],
    details,
    structuredContent: {
      query,
      resultCount: sources.length,
      sources: structuredSources,
    },
  };
}
