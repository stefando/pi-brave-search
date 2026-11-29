# pi-brave-search

A deliberately minimal web search tool for [Pi](https://github.com/earendil-works/pi) coding agent,
backed by the [Brave LLM Context API](https://brave.com/search/api/).

One tool, one key, one file. No API fallback chains, no caching, no curation —
failures surface as plain errors so the wires stay visible.

## The tool

`brave_search` — search the web and get ranked, **pre-extracted content chunks** per URL
(via `POST /res/v1/llm/context`, not plain `/web/search`). Results are ready to
synthesize without further fetching.

Parameters:

| Parameter              | Type                                              | Notes                                                                                    |
| ---------------------- | ------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `query`                | string                                            | required                                                                                 |
| `numResults`           | number                                            | 1–50, default 5                                                                          |
| `includeContent`       | boolean                                           | request more query-relevant extracted chunks per source (16k token budget instead of 4k) |
| `maxTokens`            | number                                            | 1024–32768 total token budget (overrides `includeContent` default)                       |
| `maxTokensPerUrl`      | number                                            | 512–8192 token budget per URL                                                            |
| `maxSnippets`          | number                                            | 1–256 total extracted chunks                                                             |
| `maxSnippetsPerUrl`    | number                                            | 1–100 extracted chunks per URL                                                           |
| `allowedDomains`       | string[]                                          | restrict results to these domains via `site:` operators                                  |
| `blockedDomains`       | string[]                                          | exclude results from these domains via inline Brave Goggles                              |
| `goggles`              | string[]                                          | up to 3 Brave Goggle URLs or inline rule strings                                         |
| `country`              | string                                            | two-letter country code or `ALL` for localized results                                   |
| `searchLang`           | string                                            | language preference, such as `en` or `pt-BR`                                             |
| `safesearch`           | `off` \| `moderate` \| `strict`                   | adult content filtering level                                                            |
| `contextThresholdMode` | `strict` \| `balanced` \| `lenient` \| `disabled` | relevance threshold, from stricter precision to broader recall                           |
| `spellcheck`           | boolean                                           | enable or disable Brave query spellchecking                                              |
| `operators`            | boolean                                           | honor search operators such as `site:` (default `true`)                                  |
| `operatorsFallback`    | boolean                                           | fall back to normal results if operator queries fail (default `true`)                    |
| `enableSourceMetadata` | boolean                                           | include source descriptions, host names, and fetch timestamps                            |
| `recencyFilter`        | `day` \| `week` \| `month` \| `year`              | restrict to a time period                                                                |
| `dateRange`            | string                                            | custom `YYYY-MM-DDtoYYYY-MM-DD` range (overrides `recencyFilter`)                        |

Also: `/brave-status` checks whether a credential is available and reports its source
(environment or macOS Keychain), never key material. It does not validate the key with Brave.

## Setup

Credentials are resolved at each search:

1. If `BRAVE_API_KEY` is set, it overrides platform credentials on every OS.
   A blank value is an error; an invalid key surfaces Brave's error without retrying
   with another credential.
2. Otherwise, macOS uses Keychain.
3. On Linux and other platforms, an unset variable produces setup instructions.
   Linux Secret Service/keyring integration is not currently implemented.

### Linux / cross-platform environment override

Set `BRAVE_API_KEY` before starting Pi. For interactive Bash, this avoids putting
the literal key in shell history or process arguments:

```bash
read -r -s -p 'Brave API key: ' BRAVE_API_KEY
printf '\n'
export BRAVE_API_KEY
pi
unset BRAVE_API_KEY
```

Get a key from https://brave.com/search/api/.
Do not commit the key or put its literal value in shell startup files. Environment
variables are inherited by Pi's child processes (including shell tools) and can
be exposed by environment diagnostics; this is less isolated than Keychain.
Changing the parent shell's environment does not update a running Pi process:
restart Pi to pick up an externally changed environment key.

### macOS Keychain

With `BRAVE_API_KEY` unset, store the key in macOS Keychain (one-time):

```sh
security add-generic-password -s pi-brave-search -a brave-api-key -U -w
```

The flag order matters: `-w` is last on purpose, which makes `security` prompt
for the key at a hidden prompt (never in shell history or process arguments) —
`-wU` would instead store the literal string `U` as the password. `-U` replaces
an existing entry, so the same command also rotates the key. (Get a key from
https://brave.com/search/api/.)

The key is read from Keychain **at call time** — rotate it in Keychain
and it applies on the very next search, no restart. The extension does not write
credentials to files. If the entry is missing or unreadable, the tool fails loudly
with the command to store it and the environment override option.

## Install into Pi

Requires Node.js **22.19 or newer**. Tested against Pi **1.7.0**.
Pi supplies the runtime packages declared as peer dependencies; do not bundle them.

```sh
# from this directory
pi install "$(pwd)"
```

Or from a clone:

```sh
pi install git:github.com/<you>/pi-brave-search
```

## Development

```sh
npm ci --ignore-scripts
npm test                             # mocked fetch/keychain; no API key needed
npm run typecheck
npm run format:check
pi --extension ./extensions/index.ts   # load without installing
```

## Design notes

Inherited from hard-won lessons (see the `pi-web-access` fork this started as):

1. **Credential hygiene** — the key comes from an explicit environment override
   or macOS Keychain, is stripped from API error messages (Brave echoes
   `X-Subscription-Token` in some error bodies), and is never displayed by any
   command or status output.
2. **Timeout + abort** — hard 30s timeout, combined with the caller's abort signal.
3. **Bounded output** — results are capped at 50; inline content is capped at 8k chars
   per source so one long page can't blow the context window.

## Roadmap

- [x] domain allow/block filters
- [ ] store full results out-of-context, retrievable by id (like `pi-web-access`'s `responseId`)
- [ ] upstream the `llm/context` support into `pi-web-access` (this project began as that fork)

## License

MIT
