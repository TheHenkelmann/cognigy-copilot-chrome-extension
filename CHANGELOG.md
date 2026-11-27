# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Diff Viewer: shows the stored commit message under each side’s snapshot select when a release is selected.
- Releases & Snapshots overview: shows the stored commit message for each local release.
- Diff Viewer: per-side „Projekt“ buttons (between snapshot select and settings) to copy/download the full project flows of that side (not only diffs).
- Diff Viewer search: text/regex filter with ghosted non-matching flows and lines, per-side hit bubbles, scrollbar markers, and version-separated totals (deduped when both sides show the same snapshot).

### Changed

- The Cognigy switches "Show last node" and "Follow flow" are turned off automatically after every page load (`inject/core/ui-defaults.js`). For the rest of the session you can turn them back on.
- Diff/project text exports include the flow id in brackets, e.g. `=== Flow: Name [id] (changed) ===`.
- Diff Viewer search: min. 2 characters, count-only scan for the flow list, decorations only for the selected flow, match/decoration caps, and chunked scanning so large projects stay responsive.

### Fixed

- Blue Go To/Execute lines within a flow no longer drift away from their nodes when zooming out:
  - End points are mapped into the overlay through its screen transform (no `viewBox` estimate), so the chart's zoom is taken into account.
  - After a zoom or pan, the lines are redrawn every frame until the nodes stop moving. Cognigy's zoom animation used to be measured mid-animation and left stale lines.
  - Line width stays 2 px at every zoom level.
- Release build: the automatic snapshot download no longer fails with `401 Unauthorized` on environments whose download link points at the Cognigy API (e.g. `.../snapshots/{id}/downloadNFS/{token}`). The file is fetched with the session's bearer token and saved locally; the token is only sent to the API origin. Other links are still opened directly. The file is saved as `<release name>.csnap` (the only type the snapshot upload accepts) unless the server sends a filename. Release data is stored before the download, so a failed download no longer loses it.
- Cognigy UIs that call the API under `/v2.0/...` (without `/new`) no longer bypass the extension; the API prefix (`/v2.0` or `/new/v2.0`) is now detected from UI traffic (`inject/core/api-prefix.js`). Base URL and token are only captured from Cognigy hosts.
- Errors in the fetch/XHR interceptors no longer break the host page's requests.
- Phantom issues after a page reload (e.g. missing node references that disappeared after a manual refresh):
  - The project map no longer caches projects in IndexedDB. Every page load fetches the full project; old cache entries are deleted.
  - Issues are only shown once the first full load has finished.
  - UI flow-list responses no longer drop flows or mark flows as current without their nodes. Changed flows are re-fetched.
  - Flows the UI changes during a load are re-fetched afterwards.
  - Switching projects during a load discards the stale results.
  - Nodes whose details failed to load are no longer reported as empty or misconfigured.
  - Failed loads are listed in the validation panel, and checks that depend on them are skipped.
  - API requests are capped at 8 concurrent requests and time out after 30 s. GETs are retried on 429/5xx/network errors (honouring `Retry-After`).
- Copilot FAB could get stuck in the middle of the screen and jump back after every drag:
  - A position saved before a reload could override every later drag. The FAB now saves only where you drop it; moving aside for Cognigy side panels is recalculated and never saved.
  - The position is now measured from the right edge, so a FAB on the right stays on the right on a wider window or another monitor. The FAB resets to the bottom right once.
  - Side panels only push the FAB aside with the part that is actually visible and when they sit next to it at the right edge. Panels clipped by a collapsed container no longer count.

## [0.2.0] - 2026-07-16

### Added

- Shared snackbar notifications for release tooling and related overlays.
- YAML emit helpers with a vendored `js-yaml` shim for flow-code export paths.
- Snapshot ↔ endpoint mapping chips/tooltips and snapshot list patching in the Cognigy UI.
- Node-create defaults so newly created nodes pick up naming and analytics conventions immediately.
- Playbook run verdict APIs (`getPlaybookRun` / `listPlaybookRuns`) so release checks report assertion pass/fail, not only task completion.

### Changed

- Branch-child naming for `then` / `else` / `onFirstExecution` / `afterwards` / `onQuestion` / `onAnswer` now inherits analytics context from parent `if` / `once` / `optionalQuestion` labels.
- Release UI and API auth resolution improved for iframe/top-window naming state.
- Expanded GoTo / Execute Flow integrity checks and related unit tests.

## [0.1.0] - 2025-06-25

### Added

- Flow chat (Cmd/Ctrl+I) with Gemini streaming responses and bring-your-own API key.
- Naming and validation engine with issue detection and optional auto-fix.
- Release/snapshot tooling embedded in the Cognigy UI.
- Project map with structured execution-order JSON builder.
- ESLint, Prettier, scoped `tsc --checkJs`, Vitest with coverage, and Codecov CI.

[Unreleased]: https://github.com/TheHenkelmann/cognigy-copilot-chrome-extension/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/TheHenkelmann/cognigy-copilot-chrome-extension/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/TheHenkelmann/cognigy-copilot-chrome-extension/releases/tag/v0.1.0
