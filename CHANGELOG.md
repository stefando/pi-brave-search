# Changelog

## [Unreleased]

### Changed

- Updated Pi dependencies (`@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`) to 1.8.0 and Prettier to 3.10.2. No code changes were needed for Pi 1.8.0.

## [0.5.0] - 2026-11-29

### Changed

- Updated Pi dependencies (`@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`) to 1.7.0.
- Switched Brave LLM Context requests from GET query strings to POST JSON bodies.
- Improved TUI rendering to reuse `lastComponent`, collapse results with `keyHint` expansion, and show partial/error/duration states.

### Added

- Added domain allow/block filtering (`allowedDomains` via `site:` operators and `blockedDomains` via inline Brave Goggles) plus `goggles`, `operators`, and `operatorsFallback`.
- Added granular token/snippet budget controls (`maxTokens`, `maxTokensPerUrl`, `maxSnippets`, `maxSnippetsPerUrl`), custom `dateRange` (`YYYY-MM-DDtoYYYY-MM-DD`), raised max results to 50, and included `grounding.map` results when returned.

## [0.4.0] - 2026-11-21

### Added

- Added Pi 1.6 structured tool output for codemode consumers, parallel execution, and richer tool rendering with duration and error state.
- Added Brave localization, safe-search, relevance-threshold, spellcheck, and source-metadata controls.
- Updated Prettier to 3.10.1 and TypeBox to 1.4.7.

## [0.3.0] - 2026-11-21

### Added

- Updated the development and test references to Pi 1.6.
- Added package changelog metadata for Pi's Extension Updates notice.

## [0.2.0] - 2026-11-21

### Added

- Added Brave LLM Context web search with result limits and recency filtering.
- Added optional expanded extracted content and macOS Keychain credential support.
- Added the `/brave-status` configuration command.

### Fixed

- Added strict credential redaction and call-time credential rotation.
