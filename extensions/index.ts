/**
 * pi-brave-search — web search via the Brave LLM Context API.
 *
 * - ONE tool: brave_search (POST /res/v1/llm/context)
 * - ONE key: BRAVE_API_KEY override, or macOS Keychain (service
 *   "pi-brave-search", account "brave-api-key") — no plain-file storage
 * - credentials are resolved at call time — Keychain rotation needs no restart
 * - the key is redacted from every error message (Brave echoes the
 *   X-Subscription-Token back in some error bodies) and is never shown
 *   by any command or status output
 * - hard 30s timeout + caller abort propagation
 */

import { execFileSync } from "node:child_process";

import type {
  AgentToolResult,
  ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { type Static, type TUnsafe, Type } from "typebox";

// ─── Configuration ──────────────────────────────────────────────────────────

const BRAVE_LLM_CONTEXT_URL = "https://api.search.brave.com/res/v1/llm/context";
const TIMEOUT_MS = 30_000;
const MAX_RESULTS = 50;
const DEFAULT_RESULTS = 5;
const MIN_TOKENS = 1024;
const MAX_TOKENS = 32768;
const MIN_TOKENS_PER_URL = 512;
const MAX_TOKENS_PER_URL = 8192;
const MAX_SNIPPETS = 256;
const MAX_SNIPPETS_PER_URL = 100;
const MAX_GOGGLES = 3;
/** Cap per-source extracted text so one long page can't blow the context. */
const MAX_CONTENT_CHARS = 8_000;

const API_KEY_ENV = "BRAVE_API_KEY";
const KEYCHAIN_SERVICE = "pi-brave-search";
const KEYCHAIN_ACCOUNT = "brave-api-key";

const DOMAIN_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;
const DATE_RANGE_PATTERN = /^\d{4}-\d{2}-\d{2}to\d{4}-\d{2}-\d{2}$/;

/** Our recencyFilter values → Brave's `freshness` codes. */
const FRESHNESS: Record<string, string> = {
  day: "pd",
  week: "pw",
  month: "pm",
  year: "py",
};

function StringEnum<T extends readonly string[]>(
  values: T,
  options?: { description?: string },
): TUnsafe<T[number]> {
  return Type.Unsafe<T[number]>({
    type: "string",
    enum: values,
    ...(options?.description ? { description: options.description } : {}),
  });
}

// ─── Tool parameters ────────────────────────────────────────────────────────

const Params = Type.Object({
  query: Type.String({ description: "Search query (max 600 chars)" }),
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
        "Request more of Brave's query-relevant extracted chunks per source (raises default token budget from 4096 to 16384)",
    }),
  ),
  maxTokens: Type.Optional(
    Type.Integer({
      minimum: MIN_TOKENS,
      maximum: MAX_TOKENS,
      description: `Total extracted token budget (${MIN_TOKENS}-${MAX_TOKENS}); overrides includeContent default`,
    }),
  ),
  maxTokensPerUrl: Type.Optional(
    Type.Integer({
      minimum: MIN_TOKENS_PER_URL,
      maximum: MAX_TOKENS_PER_URL,
      description: `Maximum extracted tokens per URL (${MIN_TOKENS_PER_URL}-${MAX_TOKENS_PER_URL})`,
    }),
  ),
  maxSnippets: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: MAX_SNIPPETS,
      description: `Maximum total extracted chunks across all URLs (1-${MAX_SNIPPETS})`,
    }),
  ),
  maxSnippetsPerUrl: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: MAX_SNIPPETS_PER_URL,
      description: `Maximum extracted chunks per individual URL (1-${MAX_SNIPPETS_PER_URL})`,
    }),
  ),
  allowedDomains: Type.Optional(
    Type.Array(Type.String(), {
      description:
        "Restrict results to these domains (e.g. ['github.com', 'docs.rs'])",
    }),
  ),
  blockedDomains: Type.Optional(
    Type.Array(Type.String(), {
      description:
        "Exclude results from these domains via Brave inline Goggles (e.g. ['pinterest.com'])",
    }),
  ),
  goggles: Type.Optional(
    Type.Array(Type.String(), {
      maxItems: MAX_GOGGLES,
      description:
        "Brave Goggle URLs or inline rule strings for custom re-ranking/filtering (max 3 total)",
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
    StringEnum(["off", "moderate", "strict"] as const, {
      description: "Adult content filtering level",
    }),
  ),
  contextThresholdMode: Type.Optional(
    StringEnum(["strict", "balanced", "lenient", "disabled"] as const, {
      description:
        "Relevance threshold: strict reduces noise, lenient increases recall, disabled returns extracted content without threshold filtering",
    }),
  ),
  spellcheck: Type.Optional(
    Type.Boolean({ description: "Whether Brave should spellcheck the query" }),
  ),
  operators: Type.Optional(
    Type.Boolean({
      description:
        "Whether Brave should honor search operators such as site: and filetype: (default true)",
    }),
  ),
  operatorsFallback: Type.Optional(
    Type.Boolean({
      description:
        "Fall back to normal results if operator-restricted queries return nothing (default true)",
    }),
  ),
  enableSourceMetadata: Type.Optional(
    Type.Boolean({
      description:
        "Include source descriptions, host names, favicons, thumbnails, and fetch timestamps",
    }),
  ),
  recencyFilter: Type.Optional(
    StringEnum(["day", "week", "month", "year"] as const, {
      description: "Only include results from this time period",
    }),
  ),
  dateRange: Type.Optional(
    Type.String({
      description:
        "Custom date range YYYY-MM-DDtoYYYY-MM-DD (takes precedence over recencyFilter)",
    }),
  ),
});

type SearchParams = Static<typeof Params>;

// ─── Brave API response shape ───────────────────────────────────────────────

interface BraveResponse {
  grounding?: {
    generic?: BraveGroundingSource[];
    map?: BraveGroundingSource[];
  };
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
  sources: Array<{ title: string; hostname: string; url: string }>;
}

// ─── Extension entry point ──────────────────────────────────────────────────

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
      "Use allowedDomains or blockedDomains instead of guessing URLs when targeting or excluding specific sites.",
    ],
    description:
      "Search the web via the Brave LLM Context API (POST /res/v1/llm/context). Returns ranked, pre-extracted content " +
      "chunks for the top URLs — ready to synthesize without further fetching. Supports domain allow/block filters, " +
      "token/snippet budgets, date ranges, and Brave Goggles.",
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

    async execute(_toolCallId, params: SearchParams, signal?: AbortSignal) {
      const credential = getCredential();
      if (!credential) {
        throw new Error(credentialSetupInstructions());
      }
      const apiKey = credential.key;

      const rawQuery = params.query.trim();
      if (rawQuery === "") {
        throw new Error("brave_search: query must not be empty");
      }

      const allowedDomains = normalizeDomains(
        params.allowedDomains,
        "allowedDomains",
      );
      const blockedDomains = normalizeDomains(
        params.blockedDomains,
        "blockedDomains",
      );
      const query = applyAllowedDomains(rawQuery, allowedDomains);

      const numResults = clampInt(
        params.numResults ?? DEFAULT_RESULTS,
        1,
        MAX_RESULTS,
      );
      const maxTokens =
        params.maxTokens !== undefined
          ? clampInt(params.maxTokens, MIN_TOKENS, MAX_TOKENS)
          : params.includeContent
            ? 16_384
            : 4_096;

      const body: Record<string, unknown> = {
        q: query,
        count: numResults,
        maximum_number_of_urls: numResults,
        maximum_number_of_tokens: maxTokens,
      };

      if (params.maxTokensPerUrl !== undefined) {
        body.maximum_number_of_tokens_per_url = clampInt(
          params.maxTokensPerUrl,
          MIN_TOKENS_PER_URL,
          MAX_TOKENS_PER_URL,
        );
      }
      if (params.maxSnippets !== undefined) {
        body.maximum_number_of_snippets = clampInt(
          params.maxSnippets,
          1,
          MAX_SNIPPETS,
        );
      }
      if (params.maxSnippetsPerUrl !== undefined) {
        body.maximum_number_of_snippets_per_url = clampInt(
          params.maxSnippetsPerUrl,
          1,
          MAX_SNIPPETS_PER_URL,
        );
      }
      if (params.dateRange !== undefined) {
        const range = params.dateRange.trim();
        if (!DATE_RANGE_PATTERN.test(range)) {
          throw new Error(
            "brave_search: dateRange must match YYYY-MM-DDtoYYYY-MM-DD",
          );
        }
        body.freshness = range;
      } else if (params.recencyFilter) {
        body.freshness = FRESHNESS[params.recencyFilter];
      }

      if (params.country) body.country = params.country;
      if (params.searchLang) body.search_lang = params.searchLang;
      if (params.safesearch) body.safesearch = params.safesearch;
      if (params.contextThresholdMode) {
        body.context_threshold_mode = params.contextThresholdMode;
      }
      if (params.spellcheck !== undefined) body.spellcheck = params.spellcheck;
      if (allowedDomains.length > 0) {
        body.operators = params.operators ?? true;
      } else if (params.operators !== undefined) {
        body.operators = params.operators;
      }
      if (params.operatorsFallback !== undefined) {
        body.operators_fallback = params.operatorsFallback;
      }
      if (params.enableSourceMetadata !== undefined) {
        body.enable_source_metadata = params.enableSourceMetadata;
      }

      const goggles = buildGoggles(blockedDomains, params.goggles);
      if (goggles.length === 1) {
        body.goggles = goggles[0];
      } else if (goggles.length > 1) {
        body.goggles = goggles;
      }

      const signals = [AbortSignal.timeout(TIMEOUT_MS)];
      if (signal) signals.push(signal);

      try {
        const response = await fetch(BRAVE_LLM_CONTEXT_URL, {
          method: "POST",
          headers: {
            "X-Subscription-Token": apiKey,
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
          signal: AbortSignal.any(signals),
        });

        if (!response.ok) {
          const errorBody = await response.text();
          // Redact FIRST, then truncate: truncating first could cut a full
          // echoed key into a fragment that no longer matches for redaction.
          const safe = redact(errorBody, apiKey);
          throw new Error(
            `Brave API error ${response.status}: ${safe.slice(0, 300)}`,
          );
        }

        const data = (await response.json()) as BraveResponse;
        const sources = collectSources(data, numResults);
        return buildResult(
          rawQuery,
          sources,
          params.includeContent === true || params.maxTokens !== undefined,
          data.sources,
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const redacted = redact(message, apiKey);
        if (redacted !== message) {
          throw new Error(redacted);
        }
        throw err;
      }
    },

    renderCall(args: Partial<SearchParams>, theme, context) {
      const component =
        (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
      const modifiers: string[] = [];
      if (args.numResults !== undefined) modifiers.push(`n=${args.numResults}`);
      if (args.recencyFilter) modifiers.push(args.recencyFilter);
      if (args.dateRange) modifiers.push(args.dateRange);
      if (args.allowedDomains?.length) {
        modifiers.push(`site:${args.allowedDomains.join(",")}`);
      }
      if (args.blockedDomains?.length) {
        modifiers.push(`-site:${args.blockedDomains.join(",")}`);
      }
      const suffix =
        modifiers.length > 0
          ? " " + theme.fg("dim", `[${modifiers.join(" ")}]`)
          : "";
      component.setText(
        theme.fg("toolTitle", theme.bold("brave_search ")) +
          theme.fg("muted", `"${args.query ?? ""}"`) +
          suffix,
      );
      return component;
    },

    renderResult(result, options, theme, context) {
      const component =
        (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);

      if (options.isPartial) {
        component.setText(theme.fg("muted", "Searching Brave..."));
        return component;
      }

      const text = result.content[0];
      const rawText = text?.type === "text" ? text.text : "";
      const duration =
        context.durationMs !== undefined
          ? theme.fg("dim", ` (${context.durationMs} ms)`)
          : "";

      if (context.isError) {
        component.setText(theme.fg("error", rawText) + duration);
        return component;
      }

      if (!options.expanded) {
        const details = result.details as BraveDetails | undefined;
        const count = details?.resultCount ?? 0;
        const summary =
          theme.fg("success", `${count} source${count === 1 ? "" : "s"}`) +
          duration;
        const preview = (details?.sources ?? [])
          .slice(0, 3)
          .map(
            (s) =>
              `  ${theme.fg("accent", s.hostname || s.url)} ${theme.fg("dim", s.title)}`,
          );
        const lines = [summary, ...preview];
        if (count > 0) {
          lines.push(
            theme.fg("muted", context.keyHint("app.tools.expand", "to expand")),
          );
        }
        component.setText(lines.join("\n"));
        return component;
      }

      component.setText(
        theme.fg("text", rawText) + (duration ? `\n${duration}` : ""),
      );
      return component;
    },
  });

  pi.registerCommand("brave-status", {
    description: "Show brave_search configuration status",
    handler: async (_args, ctx) => {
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

function clampInt(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(Math.floor(value), max));
}

function normalizeDomains(
  domains: readonly string[] | undefined,
  paramName: string,
): string[] {
  if (!domains?.length) return [];
  const normalized: string[] = [];
  for (const raw of domains) {
    const domain = raw
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, "")
      .replace(/\/.*$/, "");
    if (!DOMAIN_PATTERN.test(domain)) {
      throw new Error(`brave_search: invalid domain "${raw}" in ${paramName}`);
    }
    if (!normalized.includes(domain)) normalized.push(domain);
  }
  return normalized;
}

function applyAllowedDomains(
  query: string,
  domains: readonly string[],
): string {
  if (domains.length === 0) return query;
  const siteFilter =
    domains.length === 1
      ? `site:${domains[0]}`
      : `(${domains.map((d) => `site:${d}`).join(" OR ")})`;
  return `${query} ${siteFilter}`;
}

function buildGoggles(
  blockedDomains: readonly string[],
  userGoggles?: readonly string[],
): string[] {
  const result = [...(userGoggles ?? [])];
  if (blockedDomains.length > 0) {
    result.unshift(
      blockedDomains.map((domain) => `$discard,site=${domain}`).join("\n"),
    );
  }
  if (result.length > MAX_GOGGLES) {
    throw new Error(
      `brave_search: at most ${MAX_GOGGLES} goggles are supported (blockedDomains uses 1 slot)`,
    );
  }
  return result;
}

function collectSources(
  data: BraveResponse,
  maxResults: number,
): BraveGroundingSource[] {
  const seen = new Set<string>();
  const collected: BraveGroundingSource[] = [];
  for (const group of [data.grounding?.generic, data.grounding?.map]) {
    for (const source of group ?? []) {
      if (!source.url || seen.has(source.url)) continue;
      seen.add(source.url);
      collected.push(source);
      if (collected.length >= maxResults) return collected;
    }
  }
  return collected;
}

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
    `so it never lands in shell history or process arguments; ` +
    `-U replaces an existing entry, so the same command also rotates it). ` +
    `The first read after storing may prompt for keychain access (choose "Always Allow"). ` +
    `Alternatively, ${environmentInstructions} ${API_KEY_ENV} takes precedence over Keychain.`
  );
}

function redact(text: string, key: string | null): string {
  return key ? text.split(key).join("[REDACTED_API_KEY]") : text;
}

function hostnameFor(url: string, metadata?: BraveSourceMetadata): string {
  if (metadata?.hostname) return metadata.hostname;
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

/** Format the sources as the plain-text result the LLM reads. */
function buildResult(
  query: string,
  sources: BraveGroundingSource[],
  includeContent: boolean,
  sourceMetadata?: Record<string, BraveSourceMetadata>,
): AgentToolResult<BraveDetails> {
  const summarySources = sources.map((source) => {
    const url = source.url!;
    const metadata = sourceMetadata?.[url];
    return {
      url,
      title: source.title || url,
      hostname: hostnameFor(url, metadata),
    };
  });

  const details: BraveDetails = {
    provider: "brave-llm-context",
    query,
    resultCount: sources.length,
    sources: summarySources,
  };

  const structuredSources = sources.map((source) => {
    const url = source.url!;
    const metadata = sourceMetadata?.[url];
    return {
      url,
      title: source.title || url,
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
