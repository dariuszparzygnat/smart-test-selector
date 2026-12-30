# Smart Test Selector

Add one GitHub Action before your test step. It reads a local Git change and an inventory of runnable test names, asks a scoring provider for relevance scores, then proposes a set of tests. Your existing runner handles execution, reporting, parallelism, retries and pass/fail decisions.

**Start in `shadow`.** The Action calculates a proposal and your workflow runs every test. Switch to `select` after evaluating missed failures. Only a validated, nonempty proper subset produces `run-all=false`. Treat every other value, including a missing output, as a request for the original unfiltered suite.

**Privacy** · With a key, both modes can send changed repository paths, production patch text and test names to the selected provider (currently Jev at TypeSafe). Check your organization's policy and the [security guide](SECURITY.md) before enabling this. Names alone cannot establish coverage.

## Quick start

Use a trusted `pull_request` workflow with `contents: read`, `actions/checkout` with `fetch-depth: 0` and `persist-credentials: false`. Set a `JEV_API_KEY` Actions secret. Replace `OWNER` and `REVIEWED_COMMIT_SHA` with an accessible repository and a reviewed full commit SHA. These are placeholders for a future release. The bundled Node 24 Action needs no install in a consumer job.

For a Playwright job that already installs its dependencies and browsers, add the following steps. Omit `framework` for automatic detection in a single-framework directory.

```yaml
- name: Select tests
  id: selector
  uses: OWNER/smart-test-selector@REVIEWED_COMMIT_SHA
  with:
    api-key: ${{ secrets.JEV_API_KEY }}
    framework: playwright
    mode: shadow

- name: Run existing tests
  if: ${{ !cancelled() && steps.setup.outcome == 'success' }}
  shell: bash
  env:
    RUN_ALL: ${{ steps.selector.outputs.run-all }}
    SELECTED_FILE: ${{ steps.selector.outputs.selected-tests-file }}
  run: |
    filters=()
    if [[ "$RUN_ALL" == false && -s "$SELECTED_FILE" ]]; then
      filters=(--test-list "$SELECTED_FILE")
    fi
    npx playwright test "${filters[@]}"
```

Here `setup` is the dependency installation step. The [complete Playwright workflow](examples/playwright.yml) includes checkout, installation, inventory export, and a count check. The condition keeps the test step available even if the selector itself fails. Keep the selector failure visible.

| Runner | Copy into the consumer |
| --- | --- |
| [Xcode](examples/xcode.yml) | Replace ExampleApp, workspace, scheme and Regression plan, set `XCODE_DESTINATION` to a specific installed simulator, and adjust both path and smoke rules. |
| [pytest](examples/pytest.yml) | Install pytest and the project dependencies in `.venv`. The Action includes its [collector](examples/list_pytest.py). |
| [Playwright, file only](examples/playwright.yml) | Copy [playwright-inventory.mjs](examples/playwright-inventory.mjs) to `ci/`. Use a locked version with `--test-list` support. |

The [automatic discovery table](#automatic-discovery) covers every built-in adapter. All examples keep tests in their own step. Change only `mode: shadow` to `mode: select` to enable filtering. Pin the other Actions in production too. For a private Action, grant the consumer repository access as described in [release and adoption](RELEASING.md).

## Inputs

Inputs are strings. Quote numbers and booleans. Empty optional values use the defaults below. Invalid static settings fail the Action with an input error.

| Input | Default | Meaning |
| --- | --- | --- |
| `api-key` | Empty | Provider credential from a secret. Missing key requests all tests without discovery. |
| `provider` | `jev` | Registered scoring provider. Jev is the only backend in v1. |
| `framework` | `auto` | `auto`, `xcode`, `dotnet`, `pytest`, `vitest`, `jest`, `playwright`, `e2e`, `rust`, `go`, `junit` or `custom`. Custom requires a file or command. |
| `working-directory` | `.` | Directory within `GITHUB_WORKSPACE` for discovery. The Git diff remains repository-wide. |
| `tests-file` | Empty | UTF-8 inventory relative to the working directory within the checkout, or absolute under `RUNNER_TEMP`. No discovery command runs. |
| `jest-inventory` | Empty | With `framework: jest` and `tests-file`, specify `names` for full test names or `files` for test paths. If omitted, run all tests. |
| `list-command` | Empty | Trusted Bash or Windows PowerShell Core script. Exclusive with `tests-file`. |
| `discovery-timeout` | `60` | Shared command budget in whole seconds from 1 to 600. |
| `discovery-env` | Empty | One additional approved environment variable name per line. Discovery inherits `CI`, `TZ`, `NODE_ENV`, `DOTNET_ENVIRONMENT`, `ASPNETCORE_ENVIRONMENT`, the GitHub Actions marker and the validated event name automatically. See [security](SECURITY.md). |
| `dotnet-assembly` | Auto | Single prebuilt test DLL relative to the working directory. |
| `dotnet-runner` | `auto` | `auto`, `vstest` or `mtp`. |
| `junit-classpath-file` | Empty | Module-relative file containing the JVM test dependency classpath. |
| `scheme` | Auto | Built Xcode scheme. |
| `destination` | Auto when unambiguous | Exact Xcode destination used at build and execution. Required with explicit `xctestrun`. |
| `workspace` | Auto | Xcode workspace path. Exclusive with `project`. |
| `project` | Auto | Xcode project path. |
| `test-plan` | Scheme default | Matching Xcode test plan. |
| `derived-data-path` | Xcode default | Derived data path used at build time. |
| `xctestrun` | Empty | Prebuilt `.xctestrun` path. Only `destination` may accompany it among Xcode settings. |
| `analysis` | `names` | The sole supported analysis. |
| `mode` | `shadow` | `shadow` previews. `select` exposes a validated subset when available. |
| `model` | Provider default | Jev pins `jev-1.16.0`. Use an exact compatible ID. An alias resolving to a different ID fails validation. |
| `threshold` | `0.40` | Inclusive cutoff. Use decimal notation from `0` to `1` with a leading digit. |
| `min-tests` | `10` | Positive integer floor, capped at the inventory size. |
| `always-include` | Empty | One exact ID or case-sensitive glob per line. Exact IDs take precedence, including brackets. Swift globs such as `App/Cart/test*()` match literal parentheses. Wildcards can span slashes inside titles and parameters. |
| `test-paths` | Empty | Additional repository-relative test globs. `./probes/**` and `probes/` both withhold changes under `probes/` and require test mappings. |
| `force-full-paths` | Empty | Additional newline-separated globs against repository-relative paths, including both names on renames. `./infra/**` and `infra/` both cover the `infra` directory. |
| `base` | PR event | Optional exact base commit ID or simple Git ref. Required outside PRs for scoring. |
| `head` | Tested checkout | Optional exact commit ID or simple ref. Must resolve to checked-out HEAD. |
| `force-full` | `false` | `true` bypasses Git analysis, discovery and scoring. Use on scheduled and release runs. |

Use native settings with built-in discovery only. Globs use case-sensitive POSIX paths and match leading dots. Use `*` within a component, `**` across directories and forward slashes. Path rules recognize literal brackets in routes such as `app/[[...slug]]/**` and can combine them with extension classes as in `app/[id].[jt]s`. Repository path rules check both interpretations of `app/[slug]/**`, protecting `app/s/` too. For `always-include`, a matching literal route takes precedence. Backslashes in test IDs such as `App\Tests\*` are literal namespace separators. Review the matching IDs in the report. When an `always-include` rule matches nothing, the Action warns and records its one-based position among nonempty rules in `unmatchedAlways` without logging the pattern. For `test-paths` and `force-full-paths`, the Action checks the changed and tracked paths and reports unmatched rule numbers in `unmatchedPaths` when the diff is eligible for discovery. For an iOS extension, use `ShareExtension/**` and `**/AppGroup*.swift` as separate full-run rules, and `AppUITests/ShareExtensionTests/**` in `always-include`.

## Inventory and discovery

### Automatic discovery

Leave `framework` at `auto` to inspect metadata in `working-directory`. A file or command takes precedence. Xcode, .NET or JUnit settings explicitly select that adapter. With no such hint, exactly one framework must match. In a monorepo, select one directory per job or specify the framework. The selector never installs a missing runner. Build or install dependencies in a trusted step first. Discovery can load project code, even when a command only lists tests.

| Framework | Detection and prerequisites | Smallest selectable unit and execution contract |
| --- | --- | --- |
| [Xcode](examples/xcode.yml) | `.xcworkspace`, `.xcodeproj`, `Package.swift` or `.xctestrun`, matching prebuilt products | Enabled XCTest, XCUITest or Swift Testing identifier. Append `-only-testing:` arguments to `test-without-building`. |
| [.NET](examples/dotnet.yml) | One `.csproj` with one prebuilt configuration and target framework, or `dotnet-assembly`. Keep adjacent `.deps.json` and `.runtimeconfig.json`. Install .NET SDK 8 or later and the shared frameworks required by the target. | [VSTest](https://github.com/microsoft/vstest/blob/main/src/vstest.console/Processors/ListFullyQualifiedTestsArgumentProcessor.cs) groups by fully qualified name for `dotnet vstest DLL`. [MTP](https://learn.microsoft.com/en-us/dotnet/core/testing/microsoft-testing-platform-cli-options#discover-tests-as-json) 2.3+ uses JSON discovery and UID filters for `dotnet DLL`. |
| pytest | pytest configuration, declared dependency, `conftest.py` or conventional test filenames at root or directly under `tests/`. Uses local `.venv` or Python on PATH. | Each collected node ID including parameter IDs. Collection excludes active `skip`, `skipif`, unittest skips and `xfail(run=False)` unless `--runxfail` enables the latter. Run `python -m pytest` from the same root with `runner-args-file` to preserve collection order and the active configuration. |
| [Vitest](https://vitest.dev/guide/cli) | Local Vitest with `list --json` and source locations | `vitest run` with file and line groups. Parameters at one location run together. Native discovery groups the entire file when a shared suite omits a task location. |
| [Jest](https://jestjs.io/docs/cli#--collecttests) | Local Jest with `--collectTests`. Older versions that only list paths request the full suite. | `jest` with an anchored, escaped name pattern for unique full names. Individual discovery excludes pending and todo cases. Duplicate full names, including case-only differences, use `jest-files` with `--runTestsByPath`. In this mode, `always-include` matches both runnable full names and file paths. Each matching test makes its entire file mandatory. |
| [Playwright](https://playwright.dev/docs/test-cli#test-list) | Local `@playwright/test` with `--test-list` | `playwright test` with a literal project, file and title list. Static skips, fixmes and dependency and teardown projects are excluded from scoring. Playwright runs required projects itself. If a subset would leave a runnable dependency or teardown without a selected consumer, the Action requests all tests with `missing-support-project`. Edits to dependency or teardown files, including helpers that declare those tests, request a full run before scoring. Configured sharding, `test.only`, `test.describe.only` and titles that also select a nested suite trigger a full run. Selecting a member of a serial suite includes the other runnable members, including nested steps. If a helper registers a test outside its spec file, the selector requests all tests. |
| [e2e-inc/e2e](https://github.com/e2e-inc/e2e) | Local `e2e` package with [JSON list output](https://e2e.com/docs/reference/cli#e2e-list) | `e2e run` with file and line groups. All runnable targets at the same line and all steps of a serial group stay together. Native discovery resolves spec and setup paths from the nearest e2e config, even when `working-directory` points to a subdirectory. The runner adds session setup to selected consumers. Setup rows do not count toward `min-tests`. Edits to the spec or the file declaring its session setup request all tests. Avoid additional change filters. |
| [Rust](examples/rust.yml) | `Cargo.toml`, lockfile, fetched dependencies and ordinary [libtest](https://doc.rust-lang.org/rustc/tests/index.html) harnesses | [Cargo](https://doc.rust-lang.org/cargo/commands/cargo-test.html) prepares binaries with `--no-run`. Proc-macro tests are listed through Cargo with the workspace build’s enabled features and shared library paths. The selector subtracts `--list --ignored` from each harness’s listing so `#[ignore]` cases cannot satisfy the selection floor. Append `-- --exact` and names to `cargo test --locked --offline --tests`. Keep doctests separate. Duplicate names across binaries and custom harness declarations request all tests. |
| [Go](examples/go.yml) | `go.mod` and a prepared module cache. [Listing](https://pkg.go.dev/cmd/go) uses `go test -json -list` with downloads disabled. | `go test` with anchored `-run` before `./...`. Subtests and identical top-level names across packages run together. A second listing with `-list '^$'` checks for startup messages that look like test names. Those messages, partial lines or unexpected execution events invalidate discovery. A successful package listing with no test names can indicate an early exit from `TestMain` and requests all tests. Packages reported as skipped because they have no test files are allowed. |
| [JUnit](examples/junit.yml) | `pom.xml`, `build.gradle` or `build.gradle.kts`. JDK 17+, `JUNIT_CONSOLE_JAR` pointing to the standalone [JUnit Platform Console](https://docs.junit.org/5.13.4/user-guide/) and one compiled test root. | Each top-level class includes nested, parameterized and dynamic tests. Supply the class selectors **in place of** the full classpath scan. |

JavaScript detection uses local package declarations or runner config filenames. Discovery uses the first executable Node on the job’s `PATH`, falling back to the Action runtime. Vitest requests `--includeTaskLocation` and passes `--no-static-parse` only when the installed CLI advertises static parsing. This keeps extended tests and imported registrations visible on Vitest 3, 4 and 5. Display titles flatten control characters. Vitest can match a filename anywhere in another path, even outside `test.dir`. Sharding can also drop files when applied again to a subset. The Action runs `vitest list` again with the proposed file and line filters. Each selected line must exist in every project that collected the file. Whole-file selections also verify every collected task and project, and line rules for located siblings still make that file mandatory. If the filtered locations, projects or test names differ from the proposal, or collection fails, the Action requests a full run with `unsafe-filter`. Supplied inventories never launch this command. Avoid sharding them and use distinct filenames to prevent ambiguous matches. Collection can execute module code. Use the [JavaScript matrix](examples/javascript.yml) for installed runners only. Avoid additional grep, shard or target filters unless the inventory and execution use the same scope. Native listing uses the bundled helpers in `dist/`. The file-based [Playwright](examples/playwright.yml) and custom [pytest](examples/pytest.yml) examples show how to supply your own inventory.

For .NET, automatic runner detection prefers VSTest when the test host is present. For a dual-mode assembly explicitly specify the same runner used by your workflow. The VSTest filter syntax here targets `dotnet vstest`. Selected IDs containing whitespace or filter operators such as `&`, `|`, `=`, `!` and `~` trigger `unsafe-filter` and a full run. Test variants with the same fully qualified name run together. MTP uses its own unique IDs. The selector uses .NET SDK 8 or later to compile the [metadata reader](examples/SelectorSkips.cs) in the runner’s temporary directory. It checks every test DLL up to 64 MiB, including static test classes and inherited attributes. It resolves shared frameworks such as ASP.NET Core for the target runtime. Larger assemblies request the full suite. It excludes static xUnit `Skip` and `Explicit`, NUnit `Ignore` and `Explicit` (including fixture options), MSTest `Ignore` and TUnit `Skip` attributes. The reader follows inherited TUnit skips, NUnit fixture options and xUnit facts. A derived NUnit fixture or an overriding xUnit fact can replace the inherited settings. Conditional skips, custom attributes whose constructors may set a skip, and individually skipped data rows can force a full run. Missing tooling or an ambiguous skip mapping requests all tests. Runtime skips inside test code cannot be predicted during discovery.

A change to a recognized Swift, Objective-C, C, C++, C#, Java, Kotlin, Scala, Dart, Go, Ruby or PHP test file requests the full suite, including for supplied inventories and Microsoft.Testing.Platform source locations. Helpers, inherited cases and assembly setup can affect other files. The selector withholds those changes from scoring and records `shared-test-source` when this check triggers. Add custom test locations with `test-paths`. Production-only changes remain eligible for selection.

For pytest, Jest and Playwright, native discovery keeps the source paths of reported skipped tests locally. They do not count toward `min-tests`. Editing one of these files requests all tests, even when runnable tests in the same file have exact mappings. The selector also checks edited Python and JavaScript test files for common skip and conditional registration markers, including Vitest’s `skipIf` and `runIf`. Discovery cannot see arbitrary conditions that omit registration. Keep the environment identical across steps and use `force-full-paths` for custom registration helpers.

For JUnit, compile first using your project build. Jupiter 5.13+ class templates, including `@ParameterizedClass`, are selected by their enclosing class. Supported output roots are `target/test-classes`, `build/classes/java/test` and `build/classes/kotlin/test`. The adapter adds matching main classes and Gradle resources. Before JUnit discovery the selector verifies compiled classes and member types can load without static initialization. The inventory excludes classes whose tests are all statically disabled by Jupiter `@Disabled` or JUnit 4 `@Ignore`, including nested suites and parameter groups. The default JUnit 3 runner still executes `TestCase` methods annotated with JUnit 4’s `@Ignore`, so they remain eligible. Runtime conditions and dynamic test generation can still affect which tests execute. Missing dependencies and overrides to `junit.jupiter.conditions.deactivate` request the full suite. Export dependency paths as a single OS-delimited classpath line when needed. Use the same classpath for discovery and execution. This targets the Platform Console with its standard class selectors. If your suite relies on Surefire or Gradle-specific filters, multiple test roots or custom engines, provide a verified inventory and matching runner step.

### File inventory

Supply the complete set of independently runnable IDs for **this exact revision, build and test configuration**. A stale or silently incomplete inventory can omit relevant tests. The Action cannot infer missing IDs. Rebuild the inventory when anything affecting discovery changes.

Use UTF-8 JSON strings or records. A record's `id` is the exact selector accepted by your runner. Optional `name` replaces it in the scoring question for opaque IDs. Optional `sourcePath` is a case-sensitive path from the Git root used only for local mapping. Supply all IDs in each mapped file. Members sharing an optional `group` string are selected together. Playwright and e2e use this field for serial suites and preserve individual IDs for `always-include`. Additional members have the report reason `run-together`. A path can independently appear in the Git change list.

```json
[
  "AppTests/Links/testOpen()",
  { "id": "AppTests/Session/testExpiry()", "sourcePath": "Tests/Session.swift" },
  { "id": "case-42", "name": "AppTests/Cart/testAddItem", "sourcePath": "Tests/Cart.swift" }
]
```

Alternatively use one exact qualified ID per line, LF or CRLF, with an optional final newline. The line format requires a `/`, `::` or `#` between non-space characters, or a dotted ID without whitespace. Use JSON for opaque IDs, IDs starting with `[` or `{` and unusual names that resemble logs. No banners, summaries, blank lines, embedded controls or newlines. Keep spaces, parentheses, Unicode, punctuation and parameter syntax intact. Identical records collapse. Conflicting metadata for one ID, invalid UTF-8, reported errors, empty results and over-limit data invalidate discovery. Distinct IDs may have the same display name. If the runner only addresses a group, list its real group ID once.

### Xcode

Build once with `xcodebuild build-for-testing` before native selection. Reuse its exact product, destination, plan and build paths. The selector calls `xcodebuild test-without-building -enumerate-tests` with flat JSON output to a temporary file. It reads enabled identifiers across plans, including two-part IDs, and rejects enumeration errors even with exit code zero. It never builds, runs the suite or retries with an ordinary test invocation.

With no explicit container, discovery looks in the working directory for one workspace, project, Swift package or eligible prebuilt run file. It can use `-list -json` for a single scheme and `-showdestinations` for a single concrete Mac or simulator. Multiple plausible choices request all tests. Prefer explicit settings in CI. Xcode itself resolves an explicitly supplied destination, so use a device ID or precise simulator and OS combination.

The [Mac workflow](examples/xcode.yml) passes one `-only-testing:` argument per line using a Bash array. It discards the entire filter if the count differs or estimated argument bytes exceed 96,000. With an existing inventory, replace the native discovery inputs with `tests-file: ci/test-ids.json`. Keep the build, scoring rules and separate execution step unchanged. An exported [flat enumeration](tests/fixtures/flat.json) is also a valid file. It carries no test-source mappings.

Validate filters on your toolchain. On the local Xcode 27 macOS fixture, filtered enumeration omitted a Swift Testing group even though actual filtered execution ran both cases. The native verification script checks execution independently. The iPhone simulator fixture separately selects XCUITest and Swift Testing while excluding XCTest. Validate each custom plan and simulator configuration before enabling selection.

### Custom discovery

These examples use a custom inventory. Your runner step must consume `selected-tests-file` and supply its own ordering and configuration. Use the [native pytest workflow](examples/pytest.yml) for automatic filter generation. Keep the key and mode alongside them. Commands run in noninteractive `/bin/bash --noprofile --norc -eo pipefail` on Linux or macOS, or `pwsh -NoProfile -NonInteractive` on Windows. Emit only the inventory to stdout. Route diagnostics to stderr and exit nonzero on any incomplete collection.

```yaml
with:
  framework: custom
  list-command: .venv/bin/python ci/list_pytest.py
```

```yaml
with:
  framework: custom
  list-command: |
    source .venv/bin/activate
    python ci/list_pytest.py
```

```yaml
with:
  framework: custom
  working-directory: ./backend
  list-command: ./ci/list-tests.sh
```

Make the external script executable and give it a shebang. For a nested working directory, return repository-relative source paths and run the test step in the same directory. The supplied pytest adapter is for the repository root. It uses the [collection hook](https://docs.pytest.org/en/stable/reference/reference.html#pytest.hookspec.pytest_collection_finish) to export node IDs, including parameter groups, without totals. Native discovery captures the active [pytest configuration](https://docs.pytest.org/en/stable/reference/customize.html#finding-the-rootdir) and passes it via `-c` before the selected node IDs. This preserves parent fixtures when a child directory has its own configuration. Supply pytest file inventories in collection order. A nested configuration or `setup.py` without a verified root configuration file triggers a full run.

The Playwright reporter emits project, file, suite and title using the [native test list format](https://playwright.dev/docs/test-cli#test-list). Validate unique names and file paths for your configuration. Line numbers do not distinguish duplicate titles. The file-only example runs discovery before the Action without passing the key. Use the current reporter in the same working directory as the Action. Keep the full `playwright-v1` JSON object when the reporter emits one. It preserves the listing directory for nested projects, protected source paths and the dependency graph. Support files may live outside `working-directory` within the same checkout. The reporter emits a plain array only at a known checkout root without protected paths. For stronger isolation, use separate jobs as described in [SECURITY.md](SECURITY.md).

## How a decision is made

1. Explicit full runs, missing credentials and untrusted PRs bypass selection. For a [PR merge checkout](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request), verify the event merge SHA and second parent, then compare the actual first parent to the merge. For a PR-head checkout use the unique merge base of event base and head. A supplied `base` selects the exact comparison start. A supplied `head` explicitly identifies the tested commit. Use simple refs or hashes, no revision expressions.
2. Staged or unstaged edits to tracked files before or during discovery request a full run with `dirty-checkout`. The selector also checks the commit before scoring and before returning a subset. A different `HEAD` triggers `checkout-changed` even when the working tree is clean. Keep generated inventories and build outputs untracked. Git lists statuses and paths before reading any hunks. The selector considers additions, modifications, deletions and both sides of renames across the entire repository. It requests all tests on missing history, uncertain identity, an empty change, path rules, nonregular files or unsupported changes. No branch name or previous-commit assumption is built in.
3. Only recognized source extensions qualify for a zero-context patch. Unknown files including Markdown, manifests, locks, project files, workflows, test plans, entitlements, shared setup, fixtures, snapshots, generated paths, binaries, suspected secrets and excessive changes trigger full runs. See the [path checks](src/git.ts) and [local secret scanning rules](src/secrets.ts). The selector checks filenames and directory entry points referenced by `setupFiles`, `setupFilesAfterEnv`, `globalSetup` or `globalTeardown` in standard Jest, Vitest, Vite and Playwright configs and `package.json`. It also checks `pytest_plugins` declarations in `conftest.py`. It does not evaluate dynamic config, aliases or imported setup lists. Cover those and other repository conventions with `force-full-paths`. Path and content heuristics cannot find every sensitive or mixed-source file.
4. Swift, Objective-C, C, C++, C#, Java, Kotlin, Scala, Dart, Go, Ruby and PHP test changes request the full suite. For other languages, recognized changed tests are mandatory through exact source mappings. A mapped file outside known test paths may contain doctests or in-source tests alongside production code. This requests all tests with `mixed-source`. Use `test-paths` only for additional test-only files. Mapped test hunks are withheld. A reference to a changed Python, JavaScript, TypeScript or Rust test module from another source file can trigger `shared-test-module` and a full run. Use `force-full-paths` for shared code with dynamic imports or custom aliases. Unmapped test changes or deleted test files request all tests. A names-only inventory cannot prove a test is new. No history or test bodies are used for scoring.
5. The Action skips scoring when the floor or mandatory set already covers the suite. With Jev, every unique test gets one independent [Noul question](https://docs.typesafe.ai/primitives/noul) against the same change state. Opaque keys link responses back to runner IDs locally. Any wrong model, missing or extra answer, wrong answer type or invalid score discards the whole result.
6. Rank by descending relevance and break ties by ascending exact UTF-16 code units, independent of locale. Take the union of mandatory IDs, scores at or above the threshold and the top `min-tests`. The floor is never a cap. An all-zero signal, invalid subset or full proposal leaves the run unfiltered.

For example, with scores A 0.91, B 0.57, C 0.08 and D 0.02, a 0.60 threshold and floor of two choose A and B. Making C mandatory adds C. If B and D both clear 0.60 the proposal covers the suite and no filter is published. Relevance measures the model's judgment of possible impact. It cannot predict an observed failure rate or guarantee coverage.

## Outputs

Read values via `steps.selector.outputs`. Pass paths through `env` and read them as data. Avoid shell evaluation and direct interpolation of IDs.

| Output | Contract |
| --- | --- |
| `runner` | Resolved adapter or filter type, including `vstest`, `mtp` or `jest-files`. Empty before discovery. |
| `runner-args-file` | Private JSON array of literal filter arguments for a native subset. Otherwise empty. |
| `run-all` | String `true` unless `select` produced a validated proper subset. |
| `selected-tests-file` | Absolute path to exact effective IDs, one per line, only for `false`. Otherwise empty. |
| `selected-tests` | Compact JSON array when the effective subset fits 16,384 UTF-8 bytes. Otherwise empty. Never truncated. |
| `total-count` | Unique inventory size, empty when unknown. |
| `selected-count` | Effective count, including all known tests on full runs. Empty when unknown. |
| `reduction-percentage` | Effective test-count reduction rounded to two decimals. Zero on full runs. |
| `proposed-count` | Proposal size including in shadow mode. Empty without a reliable proposal. |
| `proposed-reduction-percentage` | Proposed test-count reduction. Empty without a reliable proposal. |
| `reason` | Stable outcome code, including `shadow`, `subset` or a full-run reason. |
| `report` | Absolute path to private version 1 JSON in the same job. |

Use the filter file only when `run-all` is exactly `false` and `runner` matches the intended command. Read the JSON as an argument array. It contains no executable. If the file is absent, invalid or incompatible, run the full suite. Custom inventories use `selected-tests-file` for their own runner. With `tests-file`, native filters require an explicit matching framework. File-based .NET IDs remain custom because their filter format is ambiguous.

For `framework: jest` with `tests-file`, declare what each ID means. A full test name can be identical to another test's filename. Omitting `jest-inventory` requests the full suite. Built-in Jest discovery selects the format automatically.

- Use `jest-inventory: names` for unique full names, including names ending in `.js`. The Action emits an anchored, escaped `--testNamePattern`.
- Use `jest-inventory: files` for a verified list of existing JS or TS test files under the working directory. Each file must contain a runnable test. A raw `--listTests` export can include files containing only skipped tests or todos. Use file paths for `always-include` with a supplied file list. The Action emits `--runTestsByPath` with runner `jest-files`.

The ID file is authoritative. The summary shows proposed and effective counts and reduction, status and elapsed time. The report adds `provider`, requested `framework`, resolved `runner`, fallback `detail`, `runAll`, `proposedIds`, per-ID `reasons` (`mandatory`, `changed-test`, `above-threshold`, `top-k`), `fallback`, optional `scores`, resolved `revisions`, model, thresholds, request counts, timing and available token totals. A fallback without a proposal has `proposedIds: null`. Use the report for audits only. IDs may be confidential. Files are written atomically with mode 0600 in a new 0700 directory under `RUNNER_TEMP` outside the checkout. Cross-job use requires explicit, access-controlled artifact transfer. The Action uploads nothing automatically.

## Limits and troubleshooting

| Resource | Bound |
| --- | --- |
| Inventory | 8 MiB, 50,000 rows before deduplication, 4,096 UTF-8 bytes per field. |
| Discovery | 60 seconds shared across commands by default. 8 MiB each for stdout and stderr. |
| Filter arguments | 96,000 serialized bytes, 20,000 on Windows. Oversized selections request all tests. |
| Git | 10 seconds per call, 128 KiB status data, 150 changes, 24,000 patch bytes. |
| Jev | Up to two concurrent requests, 10 seconds per attempt, three attempts per batch, 80 total requests and 45 seconds total scoring. Responses capped at 256 KiB. |
| Context | Estimate one token per serialized byte. Budget 56,000 bytes per request and 28,000 for state plus one question, below the [64k and 32k standard limits](https://docs.typesafe.ai/models#context-length). Split overflowing batches up to four levels. |

Transient errors including interrupted response streams, 429 and 529 use exponential backoff with jitter and honor `Retry-After` within the deadline. Auth errors and redirects stop selection. No candidate or patch is truncated to fit. See the [System One contract](https://docs.typesafe.ai/api/system-one) and [error reference](https://docs.typesafe.ai/api/errors).

| Reason | What to check |
| --- | --- |
| `missing-key`, `untrusted-pr`, `force-full` | Check the secret, repository identities, [supported events](SECURITY.md) and explicit bypass settings. Keep cross-repository PR jobs unprivileged. |
| `git-unavailable`, `empty-diff` | Full checkout, PR payload, matching commits and history. Supply `base` for a replay. |
| `invalid-test-paths`, `invalid-force-full-paths` | Use repository-relative globs with forward slashes. Absolute paths, backslashes and `..` components trigger a warning and a full run. |
| `unsafe-change` | Check changed paths, file types, size and test mappings locally. |
| `ambiguous-framework`, `unsupported-framework` | Choose a single project, framework and compatible runner version or supply an inventory. |
| `ambiguous-jest-inventory` | Set `jest-inventory` to `names` or `files` to match the supplied Jest inventory. |
| `discovery-environment` | Settings such as `GOFLAGS`, `GOEXPERIMENT`, Go architecture and cgo flags, `RUSTFLAGS`, `CARGO_TARGET_<TRIPLE>_RUSTFLAGS` or `PYTEST_ADDOPTS` can alter discovery. Supply `tests-file` from the same configuration. Nonempty Go settings files from `go env -w` and `CARGO_PROFILE_<NAME>_DEBUG_ASSERTIONS` also request all tests. Even empty `RUSTFLAGS` or `CARGO_ENCODED_RUSTFLAGS` can override Cargo configuration. For a trusted `PYTHONPATH`, you can instead set `discovery-env: PYTHONPATH`. |
| `unsafe-filter` | Check ID syntax, runner compatibility and argument size. |
| `ambiguous-xcode`, `discovery-failed` | Give exact settings, verify matching products, regenerate a clean complete inventory and check command exit status locally. |
| `minimum-covers-all`, `mandatory-all`, `all-selected` | Inspect the floor and rules. A full proposal can be correct. |
| `context-limit`, `api-error`, `no-signal` | Review request budgets, credentials, model ID, quota and service health. Keep the full run. |

If output or summary files cannot be written the step fails visibly. A selector error must never cause a skipped or empty test invocation.

## Evaluate before rollout

1. Begin in shadow with `0.40` and `10` as hypotheses. Retain the report privately alongside a configuration label identifying the same scheme, plan, OS, runner settings and inventory. Record full-suite results for the tested SHA, including failures from the initial run. Classify reproducible failures separately from flakes.
2. Export full-run outcomes using the exact same IDs. For example, save `{"head":"FULL_TESTED_SHA","configuration":"ios-regression-1","complete":true,"reproducible":["AppTests/Links/testOpen()"],"flaky":[]}`. Substitute actual values. Run `node examples/audit.mjs report.json ios-regression-1 failures.json` with the configuration label saved at selection time. The [audit helper](examples/audit.mjs) checks the revision, label, completion and known IDs. It prints counts only. Treat incomplete runs and unavailable proposals separately.
3. Count a missed failing PR if no reproducible failing ID was proposed on a PR with reproducible failures. Also count individual missed failures even when another failure was caught. Track flake counts, fallback rates and full-suite audit coverage. Measure feedback latency and billed runner minutes separately, including builds, discovery, scoring, retries and audits. Test-count reduction alone says nothing about minutes saved.
4. Tune the threshold, floor and mandatory rules on earlier PRs. Lowering the threshold or increasing the floor includes more tests. Validate on later, unseen PRs. Recheck after changing the suite or model. Keep shadow mode until the measured risk is acceptable.
5. After enabling selection, independently sample PRs for full-suite audits at the **same SHA and configuration**. Keep the saved proposal and a separate unfiltered run. Run all tests on schedules and before releases. Revert to shadow or use `force-full: 'true'` if misses increase.

The evaluation approach draws on [Predictive Test Selection](https://arxiv.org/abs/1810.05286), [Data-Driven Test Selection at Scale](https://dl.acm.org/doi/10.1145/3468264.3473916) and [Targeted Test Selection Approach in Continuous Integration](https://arxiv.org/abs/2509.10279). This Action keeps no training history.

## Development and release

With Node 24, run `npm ci --ignore-scripts` and `npm run verify`. Use `npm run demo` for the offline shadow/select demo. See [Contributing](CONTRIBUTING.md) for native verification and fixture details.

Before release, verify a fresh build and committed distribution, review privacy and runner compatibility, confirm Marketplace naming and owner approval, test a private consumer at a pinned SHA and follow the [manual release checklist](RELEASING.md). No Marketplace listing or published tag is assumed.
