# Contributing

Use Node 24, npm, Git and Bash on Linux or macOS. No key is required. Install with `npm ci --ignore-scripts`. Changes to the production runtime belong in `src/`. Keep selection independent of the test runner.

| Command | Purpose |
| --- | --- |
| `npm run format` | Format TypeScript, JavaScript and project configuration with Biome. |
| `npm run build` | Bundle the Action and its dependency notices into `dist/`. |
| `npm run verify` | Check formatting, lint, strict types, bundle freshness and offline tests. |
| `npm run demo` | Run the isolated bundled Action with fake HTTP and GitHub files. The consumer step uses a separate stub to capture arguments. |
| `python tests/pytest_adapter.py` | Verify actual collection and selection in a temporary project. Install pytest in a disposable Python environment first. |
| `npm run test:native` | On macOS with full Xcode selected, build and exercise the tiny Swift package. |
| `actionlint .github/workflows/*.yml examples/*.yml` | Check GitHub workflow syntax and expressions. |

The default tests use temporary Git repositories, injectable time and HTTP, and Playwright's local list mode. They require no browser downloads. A Node preload replaces fetch in the bundle demo. Production has no endpoint override. The tests exercise an isolated copy of the bundled entry point without local dependencies, including failure and file-only behavior.

The native check uses `tests/fixtures/native`. It builds once for macOS, invokes the production enumeration code with the scheme and separately with its only `.xctestrun`, then runs a filtered pair **only in this repository's fixture**. The expected [flat JSON](tests/fixtures/flat.json) was captured with Xcode 27.0 on macOS and includes a Swift Testing parameter group. Check real results before accepting any fixture change. The synthetic parser tests also cover multiple plans and two-component IDs. An iOS app and XCUITest target are separate adoption checks.

Keep new fixtures synthetic. Include regression tests for unfiltered behavior on failures. When the contract changes, update `action.yml`, examples and the README together. Regenerate and include both distribution files. CI checks the lockfile installation, code, tests, bundle and credential-free local Action, plus a native Mac job.
