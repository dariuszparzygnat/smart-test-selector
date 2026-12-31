# Contributing

Use Node 24, npm, Git and Bash on Linux or macOS. No key is required. Install with `npm ci --ignore-scripts`. Changes to the production runtime belong in `src/`. Keep selection independent of the test runner.

| Command | Purpose |
| --- | --- |
| `npm run format` | Format TypeScript, JavaScript and project configuration with Biome. |
| `npm run build` | Bundle the selector and notices in `dist/` and the companion in `run/index.js`. |
| `npm run verify` | Check formatting, lint, strict types, bundle freshness and offline tests. |
| `npm run demo` | Run the isolated bundled Action with fake HTTP and GitHub files. The companion calls a separate stub to capture arguments and verify exit codes. |
| `python tests/pytest_adapter.py` | Verify actual collection and selection in a temporary project. Install pytest in a disposable Python environment first. |
| `npm run test:native` | On macOS with full Xcode selected, build and exercise the tiny Swift package. |
| `npm run test:ios` | Generate a synthetic project with XcodeGen, build and run selected tests on a disposable iPhone simulator. |
| `npm run test:runners` | Verify built-in adapters with the bundled Action, synthetic Git changes, offline provider responses and real filtered executions. |
| `actionlint .github/workflows/*.yml examples/*.yml` | Check GitHub workflow syntax and expressions. |

The default tests use temporary Git repositories, injectable time and HTTP, and Playwright's local list mode. They require no browser downloads. A Node preload replaces fetch in the bundle demo. Production has no endpoint override. The tests exercise an isolated copy of the bundled entry point without local dependencies, including failure and file-only behavior.

The native check uses `tests/fixtures/native`. It builds once for macOS, invokes the production enumeration code with the scheme and separately with its only `.xctestrun`, then runs a filtered pair **only in this repository's fixture**. The expected [flat JSON](tests/fixtures/flat.json) was captured with Xcode 27.0 on macOS and includes a Swift Testing parameter group. Check real results before accepting any fixture change. The synthetic parser tests also cover multiple plans and two-component IDs. The iOS check needs XcodeGen and a simulator runtime. Defaults are iPhone 17 Pro and iOS 27.0. Override `PROBE_DEVICE` and `PROBE_RUNTIME` with installed CoreSimulator identifiers. The script creates and deletes only its own simulator.

## Runner integration checks

Run `npm ci --ignore-scripts --prefix tests/runners` to install isolated JS fixtures. Install pytest 8.2+, stable Cargo, Go 1.22+, .NET SDK 8 and JDK 21. Point `JUNIT_CONSOLE_JAR` to the JUnit Platform Console Standalone 1.13.4 jar verified as in [CI](.github/workflows/ci.yml). Invoke `npm run test:runners`, or choose groups with `npm run test:runners -- js python rust go junit dotnet`. The .NET fixtures restore NuGet packages on first use. Tests create disposable repositories and never contact Jev. Each fixture simulates a trusted PR with explicit code sharing for the synthetic checkout. It checks the default experimental fallback and then executes the opted-in subset. For promotion use the [real-PR requirements](RELEASING.md#runner-promotion). The fixtures exercise both direct filter outputs and the bundled companion. Only the separate test step launches a test run.

The JS fixtures lock e2e, Jest and Vitest versions independently of the Action. Playwright comes from the root lockfile. The .NET fixtures cover xUnit, NUnit, MSTest, TUnit and Microsoft.Testing.Platform, including skipped cases and inherited overrides. The Rust workspace includes a proc-macro crate. The Playwright fixture exercises a nested serial step that depends on its predecessor. The JUnit check compiles Java directly into Maven and Gradle output layouts. Validate any build-specific discovery settings separately.

To add a provider, implement `ScoringProvider` and register it in `src/providers/index.ts`. Keep request fields, model validation, payload budgets, retries and response parsing inside the provider. The policy requires a complete finite score map. To add a runner, implement `Adapter`, register its detector and native inventory, add a literal argument encoder, wire the native command into `src/run.ts` and test both discovery and actual filtered execution.

Keep new fixtures synthetic. Include regression tests for unfiltered behavior on failures. When the contract changes, update the Action metadata, [examples](examples/), [quick start](README.md) and [full reference](README-LLM.md) together. Keep the complete input and output tables in the reference. Regenerate and include the bundle, notices and all runtime helpers. CI checks the lockfile installation, code, tests, bundle and credential-free local Action, plus Ubuntu and Windows runner integrations and a native Mac job.
