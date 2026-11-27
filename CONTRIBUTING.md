# Contributing

Thanks for your interest in improving Cognigy Copilot.

## Development setup

```bash
npm install
npm run build   # copies Monaco assets into inject/vendor/monaco/
```

Load the unpacked extension from this directory in `chrome://extensions` (Developer mode).

## Quality checks

```bash
npm run check   # lint + format:check + typecheck + test:coverage, same as CI
```

CI fails on unformatted files. Run `npm run format` (or `npx prettier --write <files>`) before committing.

### Coverage policy

- **`lib/**`is the quality gate** — target 90 %+ line coverage (enforced locally via Vitest and on Codecov as the`lib` component).
- **`inject/naming/naming-engine.js`** and **`inject/project-map/structured-json.js`** are included for transparency with partial unit tests; they are informational on Codecov (`inject-core` component), not blocking.
- UI-heavy inject modules (Monaco, release UI, state management) are excluded from coverage — they require browser/integration testing, not shallow unit tests.

## Pull requests

- Keep changes focused and include tests for logic changes in `lib/` or pure inject modules.
- Changes to project loading (`inject/project-map/project-map.js`, `api-client.js`) need regression tests in `tests/project-map-loading.test.js` or `tests/project-map-api-client.test.js`. These use a mocked API client with gated (deferred) responses to reproduce race conditions.
- Do not commit `node_modules/` or generated Monaco vendor files.
- Avoid mentioning employers or customer names in code comments or documentation.
