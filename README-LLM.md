# Smart Test Selector reference for LLMs

Use this reference to configure, review or troubleshoot a GitHub Actions workflow. For a short setup guide and examples by language, see the [README](README.md).

- **Configure a job** with the [selector inputs](#inputs), [runner prerequisites](#automatic-discovery) and [example workflows](examples/).
- **Connect the test step** using [native filters](#other-runners), the [companion Action](#runners-with-multiple-arguments) or [custom outputs](#outputs).
- **Review data sharing** before adding credentials. Check [request contents](#what-leaves-the-runner), [mixed PR rules](#score-mixed-pull-requests) and [security](SECURITY.md).
- **Verify results** with the [decision rules](#how-a-decision-is-made), [fallback reasons](#limits-and-troubleshooting) and [rollout procedure](#evaluate-before-rollout).

## Overview

Add one GitHub Action before your test step. It reads a local Git change and an inventory of runnable test names, asks a scoring provider for relevance scores, then proposes a set of tests. Your existing runner handles execution, reporting, parallelism, retries and pass/fail decisions.

**Run every test before merging.** Use `shadow` on pull requests to compare proposals with full results. The selector always requests all tests on `merge_group` and `push`, even with an explicit base and `mode: select`. Only a validated proper subset produces `run-all=false`. Treat every other value, including missing output, as a request for the unfiltered suite.

**Code stays local by default.** With a key, both modes can send changed paths and test names to Jev. These can contain sensitive data. Read [what leaves the runner](#what-leaves-the-runner) before adding a key. Paths-only scoring and all [experimental runners](#runner-tiers) default to full execution.

## Quick start

Keep your existing setup and build steps. Use `actions/checkout` with `fetch-depth: 0` and `persist-credentials: false`, give the job `contents: read`, and store your key in the `JEV_API_KEY` secret. Replace `REVIEWED_COMMIT_SHA` with the same reviewed commit from this repository for both Actions. No selector installation is needed. Discovery can execute project code. Only use credentials with trusted changes.

### .NET

Start with the [shadow workflow](examples/dotnet.yml). Add the selector after building a single VSTest project, and set **one environment variable** on the test step. Run all steps in the same project directory.

The following example enables filtering for trusted PR changes under `src`. For an initial preview, use `mode: shadow` and omit `share-code-paths` and `allow-experimental`. Review [what is shared](#what-leaves-the-runner) before granting a directory and [evaluate the proposals](#evaluate-before-rollout) with that grant in shadow mode before enabling filtering.

```yaml
- name: Select tests
  id: selector
  if: github.event_name == 'pull_request'
  uses: dariuszparzygnat/smart-test-selector@REVIEWED_COMMIT_SHA
  with:
    api-key: ${{ secrets.JEV_API_KEY }}
    framework: dotnet
    dotnet-runner: vstest
    mode: select
    max-changed-lines: '500'
    share-code-paths: src
    allow-experimental: 'true'

- name: Run tests
  if: ${{ !cancelled() && steps.build.outcome == 'success' }}
  env:
    RunSettingsFilePath: ${{ steps.selector.outputs.dotnet-settings-file }}
  run: dotnet test --no-build -c Release
```

Here `build` is the ID of the step that runs `dotnet build -c Release`. The condition keeps tests running if selection fails. Keep full-suite checks on the [merge queue](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#merge_group) and protected branch.

The selector writes a [VSTest settings file](https://learn.microsoft.com/en-us/visualstudio/test/configure-unit-tests-by-using-a-dot-runsettings-file#runconfiguration-element) for every subset. MSBuild picks up [RunSettingsFilePath from the environment](https://learn.microsoft.com/en-us/visualstudio/msbuild/how-to-use-environment-variables-in-a-build). An empty value leaves the project unfiltered. Keep the same configuration, target framework and project as discovery. In a monorepo, set `working-directory` on both steps. Avoid applying one project's filter to a solution.

If your test Action has a settings input, pass `steps.selector.outputs.dotnet-settings-file` directly. For a [filter input](https://learn.microsoft.com/en-us/dotnet/core/testing/selective-unit-tests), use `steps.selector.outputs.dotnet-filter` if an empty input runs everything. The expression is omitted above 16 KiB. With an existing settings file, keep it and use the filter input to avoid replacing your settings. An explicit project property or `--settings` can override the environment. Only pass `--filter "$FILTER"` or `--settings "$SETTINGS"` when the corresponding value is present.

### Other runners

Use the same selector step with the matching `framework`. The `filter` output is ready to pass to the runner. For the commands below, set `FILTER: ${{ steps.selector.outputs.filter }}` in the test step's `env` unless the row gives another setting.

| Framework | Change to the existing test step |
| --- | --- |
| [dotnet](examples/dotnet.yml) with VSTest | Set `RunSettingsFilePath: ${{ steps.selector.outputs.filter }}`. This is the same settings file as above. |
| [pytest](examples/pytest.yml) 8.2+ | Set `PYTEST_ADDOPTS: ${{ steps.selector.outputs.filter }}` and keep `python -m pytest`. The [argument file](https://docs.pytest.org/en/stable/how-to/usage.html#read-arguments-from-file) preserves parameter IDs, configuration and order. Use this when the job has no existing `PYTEST_ADDOPTS` or positional test paths. |
| [go](examples/go.yml) | `go test -run "$FILTER" ./...` |
| [playwright](examples/playwright.yml) | `npx playwright test --test-list="$FILTER"` on versions supporting [test lists](https://playwright.dev/docs/test-cli#test-list). |
| [jest](examples/javascript.yml) with unique names | `npx jest --testNamePattern="$FILTER"`. Duplicate names need file arguments. Use the companion below to handle both automatically. |
| [junit](examples/junit.yml) | Replace the scan option with `"$FILTER"` and use the [workflow's fallback](examples/junit.yml) to scan the test directory on full runs. The [Console](https://docs.junit.org/5.13.4/user-guide/#running-tests-console-launcher-argument-files) receives an argument file or your usual scan option. |

### Runners with multiple arguments

If an existing Action accepts **one literal argument per line**, pass `steps.selector.outputs.runner-args` to that input. Use it only when the receiving Action preserves each line and an empty input runs everything. Never interpolate an argument list into `run:`.

For a command that needs separate arguments, use the [companion Action](run/action.yml) as the test step. It supports every built-in runner and calls the installed tool directly. This example follows the selector with `framework: vitest` and a successful install step named `setup`.

```yaml
- name: Run tests
  if: ${{ !cancelled() && steps.setup.outcome == 'success' }}
  uses: dariuszparzygnat/smart-test-selector/run@REVIEWED_COMMIT_SHA
  with:
    framework: vitest
    selection: ${{ steps.selector.outputs.selection }}
```

Keep `framework` explicit in this step so the full command is known even if the selector was skipped. Set `working-directory` to match discovery. Optional `args` takes one trusted argument per line, including paths with spaces. Omit shell quotes and additional test selectors. Only the selector step needs the API key. The companion streams test output and returns the runner's exit code. A missing, stale, unreadable or incompatible selection runs the unfiltered command.

| Companion framework | Native command |
| --- | --- |
| [vitest, jest, e2e, playwright](examples/javascript.yml) | Local `vitest run`, `jest`, `e2e run` or `playwright test` with the job's Node version. |
| [rust](examples/rust.yml) | `cargo test --locked --offline --tests`. Keep doctests separate. |
| [xcode](examples/xcode.yml) | `xcodebuild test-without-building`. Pass the same scheme, build paths and destination in `args`. |
| dotnet | `dotnet test --no-build` with VSTest. Pass the same project and configuration in `args` when needed. |
| mtp | `dotnet DLL`. Use `framework: dotnet` and `dotnet-runner: mtp` for discovery, then `framework: mtp` and the test DLL as the first line of `args` for execution. |
| pytest, go | `python -m pytest` using the discovery interpreter, or `go test ./...`. |
| junit | JUnit Platform Console with the same compiled test root. Repeat `junit-classpath-file` when used for discovery. |

The examples use a PR-only selector and run all tests on `merge_group` and pushes to `main`. Adjust the branch and pin the Actions to reviewed commits. For private repositories see [release and adoption](RELEASING.md).

## What leaves the runner

When scoring proceeds, `shadow` and `select` use the **same data policy**. Each HTTPS POST goes to `https://api.typesafe.ai/v1/systemone`. A request contains the following data.

| Field | Contents |
| --- | --- |
| Authorization | The API key as a bearer token in the header. |
| `model` | The requested model identifier. |
| `state.changed_paths` | Repository-relative paths in scope, including test paths, deleted paths and both sides of renames. Reviewed documentation and excluded projects are omitted. |
| `state.code_withheld` | `true` for paths-only scoring. The provider is told that only paths describe the change. |
| `state.patch` | Omitted by default. With permission, a zero-context Git diff of production files, including added and removed lines, hunk headings and Git diff headers. |
| `questions` | Generated question IDs, the fixed question and type, and the test display name for each candidate. The name defaults to the exact test ID. It can contain paths, parameters, project names or other user data. |

Batches and retries repeat the shared state. The provider can also observe ordinary network metadata such as the runner's public IP. The selector keeps source mappings, grouping, thresholds, scores, reports and revision history local. Recognized test bodies are excluded even when their folders are approved. Discovery runs project code and can have its own network behavior. For sensitive metadata, omit the key or use `force-full`. Use `force-full-paths` to bypass discovery and scoring for specific paths. Review [security and privacy](SECURITY.md).

### Approve production code explicitly

Leave `share-code-paths` empty for paths-only evaluation. To evaluate production diffs, add literal folders to the selector's `with` block after reviewing their contents. Start in shadow.

```yaml
with:
  mode: shadow
  share-code-paths: |
    src/cart/
    packages/pricing
```

Folders are case-sensitive and relative to the repository root, even with `working-directory`. `./src/cart` and `src/cart/` include descendants of `src/cart` only. Brackets are literal. Wildcards, absolute paths and parent traversal are invalid. An explicit `.` grants the entire repository, including root files. Prefer narrow folders.

**One uncovered production path withholds the entire patch.** The folder grant also covers both sides of a rename and, by default, changed tests. The opt-in rules below can exempt reviewed non-production paths. With no production patch, including a test-only edit, the Action also uses paths-only scoring. In either case it can produce an audit proposal but always requests all tests. The local safety checks still run and can prevent scoring altogether.

### Score mixed pull requests

For a backend job, use separate rules for production code, test sources, documentation and unrelated projects. Keep the existing API key and build the test project before selection.

```yaml
with:
  framework: dotnet
  dotnet-runner: vstest
  working-directory: backend/Api.Tests
  mode: select
  allow-experimental: 'true'
  share-code-paths: backend/Api
  mandatory-test-paths: backend/Api.Tests/**/*Tests.cs
  documentation-paths: |
    **/README.md
    docs/**/*.md
    docs/screenshots/**/*.{png,jpg,jpeg,webp}
  exclude-directories: ios
```

With this configuration, changing an API method, two test files and a screenshot sends Jev the approved API diff, in-scope paths and test names. The runner takes the union of the normal selection and **new or modified tests**, even IDs scoring zero. Overlap counts once. The test bodies, screenshot and unrelated project stay local. The summary counts unique VSTest IDs. A single ID can run multiple parameterized cases.

- `mandatory-test-paths` is an explicit assertion that matching files are isolated tests. It requires recognized test sources and a complete inventory with repository-relative `sourcePath` mappings. Keep shared helpers, hooks and fixtures under `force-full-paths`. A deleted file, an unmapped change, or an incomplete mapping requests all tests. A rename must match on both sides.
- Native VSTest discovery reads the matching portable `.pdb` beside the built assembly when these test rules are configured. It maps method sequence points locally, including async methods and partial classes. Use symbols from this checkout. For modified C# files, the SDK's Roslyn parser compares method declarations in the two Git revisions, including attributes, data rows and bodies. Methods that match exactly can drop out of the mandatory set. New files, renames, helper-only edits and inconclusive comparisons keep every mapped test in the file. Other inventories use file-level selection. A names-only `tests-file` cannot supply those mappings. A JSON inventory with complete `sourcePath` values also works.
- `documentation-paths` accepts reviewed Markdown (`.md`) and PNG, JPEG or WebP files. Use narrow globs for screenshots. Keep test snapshots and other runtime inputs outside these rules. Hidden paths are blocked except for `.agents/skills/<name>/SKILL.md`.
- `exclude-directories` is for independent projects tested by a separate job. Supply literal folders disjoint from the working directory and all code grants. Do not exclude a dependency. Neither omission rule can override `force-full-paths`, `score-only-paths` or a known test source.
- Without an approved production diff the selector still requests the full suite. Use workflow path filters to avoid starting jobs for documentation-only changes.

#### Evaluate changes without sharing code

By default, changes to documentation, project configuration or shared test sources can stop scoring. Use `score-only-paths` to let Jev evaluate changes that include reviewed files in these categories. For example, add these inputs to your selector step.

```yaml
with:
  score-only-paths: |
    docs/**/*.md
    docs/screenshots/**/*.png
    ios/project.yml
    ios/Tests/**/*.swift
    backend/Api.Tests/**/*.cs
```

When a rule matches, **the entire change uses paths and test names only, and the runner must execute the full suite**. This applies even with `share-code-paths: .`. The report records `score-only-path` when scoring starts. Review the proposed count and scoring request count in the job summary. The proposal is for evaluation and may omit tests in edited files.

Eligible paths include Markdown and MDX, PNG, JPEG and WebP images, `project.yml` or `project.yaml`, and recognized test source files. Hidden paths are blocked except for `.agents/skills/<name>/SKILL.md`. A match on any other type, a sensitive filename, or a rename with just one end covered stops scoring. Keep the rules narrow. `force-full-paths` always blocks scoring. Other paths retain their usual checks.

## Runner tiers

All runners start **experimental**. The [tier check](src/policy.ts) uses the resolved runner, including automatic detection, `jest-files`, `vstest` and `mtp`. A file or custom command inventory stays experimental even if the corresponding native runner is promoted.

To run a subset on a trusted PR during an approved pilot, set `mode: select`, grant the relevant folders and explicitly set `allow-experimental: 'true'`. A stable native runner will only need the first two settings. Neither permission overrides a full-suite event, paths-only scoring, `force-full` or other safety checks. Retain the full check in your merge queue. See the [promotion criteria](RELEASING.md#runner-promotion).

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
| `dotnet-runner` | `auto` | `auto`, `vstest` or `mtp`. With a .NET file inventory, explicitly choose `vstest` for fully qualified names or `mtp` for UIDs to generate filters. |
| `dotnet-score-conditional` | `false` | With native `framework: dotnet` and `dotnet-runner: vstest`, rank conditional xUnit groups alongside other candidates. Static skips stay excluded. |
| `junit-classpath-file` | Empty | Module-relative file containing the JVM test dependency classpath. |
| `scheme` | Auto | Built Xcode scheme. |
| `destination` | Auto when unambiguous | Exact Xcode destination used at build and execution. Required with explicit `xctestrun`. |
| `workspace` | Auto | Xcode workspace path. Exclusive with `project`. |
| `project` | Auto | Xcode project path. |
| `test-plan` | Scheme default | Matching Xcode test plan. |
| `derived-data-path` | Xcode default | Derived data path used at build time. |
| `xctestrun` | Empty | Prebuilt `.xctestrun` path. Only `destination` may accompany it among Xcode settings. |
| `analysis` | `names` | The sole supported analysis. |
| `mode` | `shadow` | `shadow` previews. `select` can expose a subset when the code and runner checks allow it. |
| `share-code-paths` | Empty | One literal repository folder per line. All production paths and ordinary test paths must be covered. |
| `allow-experimental` | `false` | Set `true` to permit filtering on experimental runners in select mode. |
| `model` | Provider default | Jev pins `jev-1.16.0`. Use an exact compatible ID. An alias resolving to a different ID fails validation. |
| `threshold` | `0.40` | Inclusive cutoff. Use decimal notation from `0` to `1` with a leading digit. |
| `min-tests` | `10` | Positive integer floor. If it covers all ranking candidates, the selector skips scoring and requests all tests. |
| `max-changed-lines` | `500` | Positive integer. Above this many [changed lines](#counting-changed-lines), request all tests before discovery or scoring in either mode. |
| `always-include` | Empty | One exact ID or case-sensitive glob per line. Exact IDs take precedence, including brackets. Swift globs such as `App/Cart/test*()` match literal parentheses. Wildcards can span slashes inside titles and parameters. |
| `test-paths` | Empty | Additional repository-relative globs for [test files](#changed-test-files). `./probes/**` and `probes/` both withhold changes under `probes/` and require test mappings. |
| `mandatory-test-paths` | Empty | Test-only globs. Require changed tests without sharing test bodies. Native VSTest compares C# methods. Other inventories keep every ID mapped to each changed file. |
| `documentation-paths` | Empty | Reviewed Markdown and screenshot globs to omit from the job's diff and changed paths. |
| `exclude-directories` | Empty | Unrelated project directories to omit entirely, one literal folder per line. |
| `score-only-paths` | Empty | Reviewed repository-relative globs, one per line. [Score mixed pull requests](#evaluate-changes-without-sharing-code) using only paths and test names. Always run the full suite on a match. |
| `force-full-paths` | Empty | Additional newline-separated globs against repository-relative paths, including both names on renames. `./infra/**` and `infra/` both cover the `infra` directory. |
| `base` | PR event | Optional exact base commit ID or simple Git ref. Required for manual or scheduled scoring. Push and merge queue events always run all tests. |
| `head` | Tested checkout | Optional exact commit ID or simple ref. Must resolve to checked-out HEAD. |
| `force-full` | `false` | `true` bypasses Git analysis, discovery and scoring. Use on scheduled and release runs. |

Use native discovery settings only with built-in discovery. For exceptions that specify the format of a supplied inventory, see [outputs](#outputs).

### Counting changed lines

The selector uses local `git diff --numstat` between the same revisions used for selection. It adds insertions and deletions. Replacing a line counts as two changes. A pure rename adds zero. With `max-changed-lines: '500'`, +400 and -100 can proceed, while +400 and -101 skip discovery and scoring and request all tests.

The count includes test edits and text files under `score-only-paths`. Files omitted by `documentation-paths` and `exclude-directories` contribute nothing, so a job's count can differ from the PR total. Binary files under a score-only rule add no lines and still require all tests. Other in-scope binary changes or unverifiable counts stop selection. Earlier decisions such as a match on `force-full-paths` can bypass counting.

Raising the line limit does not raise the [byte or scoring limits](#limits-and-troubleshooting). A few very long lines can still exceed the production diff budget. The selector never truncates the diff to fit.

### Path and test matching

Globs use case-sensitive POSIX paths and match leading dots. Use `*` within a component, `**` across directories and forward slashes. Path rules recognize literal brackets in routes such as `app/[[...slug]]/**` and can combine them with extension classes as in `app/[id].[jt]s`. Repository path rules check both interpretations of `app/[slug]/**`, protecting `app/s/` too.

For `always-include`, a matching literal route takes precedence. Playwright rules such as `[web] › **` cover all directory levels in that project. Without a project prefix, `**/cart.spec.ts › *` covers root and nested files across all projects. A rule such as `[web] › app/[slug]/cart.spec.ts › *` keeps every matching title, including `loads /api/items`. Backslashes in test IDs such as `App\Tests\*` are literal namespace separators. For an iOS extension, use `ShareExtension/**` and `**/AppGroup*.swift` as separate full-run rules, and `AppUITests/ShareExtensionTests/**` in `always-include`.

Review the matching IDs in the report. When an `always-include` rule matches nothing, the Action warns and records its one-based position among nonempty rules in `unmatchedAlways` without logging the pattern. For `test-paths`, `mandatory-test-paths`, `documentation-paths`, `score-only-paths` and `force-full-paths`, the Action checks the changed and tracked paths and reports unmatched rule numbers in `unmatchedPaths` when the diff is eligible for discovery. If listing the index fails or exceeds 8 MiB, the Action skips these warnings and still enforces the rules against every changed path.

## Inventory and discovery

### Automatic discovery

Leave `framework` at `auto` to inspect metadata in `working-directory`. A file or command takes precedence. Xcode, .NET or JUnit settings explicitly select that adapter. With no such hint, exactly one framework must match. In a monorepo, select one directory per job or specify the framework. The selector never installs a missing runner. Build or install dependencies in a trusted step first. Discovery can load project code, even when a command only lists tests.

| Framework | Detection and prerequisites | Smallest selectable unit and execution contract |
| --- | --- | --- |
| [Xcode](examples/xcode.yml) | `.xcworkspace`, `.xcodeproj`, `Package.swift` or `.xctestrun`, matching prebuilt products | Enabled XCTest, XCUITest or Swift Testing identifier. Append `-only-testing:` arguments to `test-without-building`. |
| [.NET](examples/dotnet.yml) | One `.csproj` with one prebuilt configuration and target framework, or `dotnet-assembly`. Keep adjacent `.deps.json` and `.runtimeconfig.json`. Install .NET SDK 8 or later and the shared frameworks required by the target. | [VSTest](https://github.com/microsoft/vstest/blob/main/src/vstest.console/Processors/ListFullyQualifiedTestsArgumentProcessor.cs) groups by fully qualified name for `dotnet test` or `dotnet vstest DLL`. [MTP](https://learn.microsoft.com/en-us/dotnet/core/testing/microsoft-testing-platform-cli-options#discover-tests-as-json) 2.x starting at 2.3 uses JSON discovery and UID filters for `dotnet DLL`. |
| pytest | pytest configuration, declared dependency, `conftest.py` or conventional test filenames at root or directly under `tests/`. Uses local `.venv` or Python on PATH. | Each collected node ID including parameter IDs. Collection excludes active `skip`, `skipif`, unittest skips and `xfail(run=False)` unless `--runxfail` enables the latter. Run `python -m pytest` from the same root with the generated filters to preserve collection order and the active configuration. |
| [Vitest](https://vitest.dev/guide/cli) | Local Vitest with `list --json` and source locations | `vitest run` with file and line groups. Parameters at one location run together. Native discovery groups the entire file when a shared suite omits a task location. |
| [Jest](https://jestjs.io/docs/cli#--collecttests) | Local Jest with `--collectTests`. Older versions that only list paths request the full suite. | `jest` with an anchored, escaped name pattern for unique full names. Individual discovery excludes pending and todo cases. Duplicate full names, including case-only differences, use `jest-files` with `--runTestsByPath`. In this mode, `always-include` matches both runnable full names and file paths. Each matching test makes its entire file mandatory. |
| [Playwright](https://playwright.dev/docs/test-cli#test-list) | Local `@playwright/test` with `--test-list` | `playwright test` with a literal project, file and title list. Static skips, fixmes and dependency and teardown projects are excluded from scoring. Playwright runs required projects itself. If a subset would leave a runnable dependency or teardown without a selected consumer, the Action requests all tests with `missing-support-project`. Edits to dependency or teardown files, including helpers that declare those tests, request a full run before scoring. Configured sharding, `test.only`, `test.describe.only` and titles that also select a nested suite trigger a full run. Selecting a member of a serial suite includes the other runnable members, including nested steps. If a helper registers a test outside its spec file, the selector requests all tests. |
| [e2e-inc/e2e](https://github.com/e2e-inc/e2e) | Local `e2e` package with [JSON list output](https://e2e.com/docs/reference/cli#e2e-list) | `e2e run` with file and line groups. All runnable targets at the same line and all steps of a serial group stay together. Native discovery resolves spec and setup paths from the nearest e2e config, even when `working-directory` points to a subdirectory. The runner adds session setup to selected consumers. Setup rows do not count toward `min-tests`. Edits to the spec or the file declaring its session setup request all tests. Avoid additional change filters. |
| [Rust](examples/rust.yml) | `Cargo.toml`, lockfile, fetched dependencies and ordinary [libtest](https://doc.rust-lang.org/rustc/tests/index.html) harnesses | [Cargo](https://doc.rust-lang.org/cargo/commands/cargo-test.html) prepares binaries with `--no-run`. Proc-macro tests are listed through Cargo with the workspace build’s enabled features and shared library paths. The selector subtracts `--list --ignored` from each harness’s listing so `#[ignore]` cases cannot satisfy the selection floor. Append `-- --exact` and names to `cargo test --locked --offline --tests`. Keep doctests separate. Duplicate names across binaries and custom harness declarations request all tests. |
| [Go](examples/go.yml) | `go.mod` and a prepared module cache. [Listing](https://pkg.go.dev/cmd/go) uses `go test -json -list` with downloads disabled. The Action requests a full run if the [Go toolchain directive](https://go.dev/doc/toolchain) in the active `go.work` or `go.mod` could switch execution to a newer version. | `go test` with anchored `-run` before `./...`. Subtests and identical top-level names across packages run together. A second listing with `-list '^$'` checks for startup messages that look like test names. Those messages, partial lines or unexpected execution events invalidate discovery. A successful package listing with no test names can indicate an early exit from `TestMain` and requests all tests. Packages reported as skipped because they have no test files are allowed. |
| [JUnit](examples/junit.yml) | `pom.xml`, `build.gradle` or `build.gradle.kts`. JDK 17+, `JUNIT_CONSOLE_JAR` pointing to the standalone [JUnit Platform Console](https://docs.junit.org/5.13.4/user-guide/) and one compiled test root. | Each top-level class includes nested, parameterized and dynamic tests. Supply the class selectors **in place of** the full classpath scan. |

#### JavaScript and TypeScript

JavaScript detection uses local package declarations or runner config filenames. Discovery uses the first executable Node on the job’s `PATH`, falling back to the Action runtime. Vitest requests `--includeTaskLocation` and passes `--no-static-parse` only when the installed CLI advertises static parsing. This keeps extended tests and imported registrations visible on Vitest 3, 4 and 5. Display titles flatten control characters.

Vitest can match a filename anywhere in another path, even outside `test.dir`. Sharding can also drop files when applied again to a subset. The Action runs `vitest list` again with the proposed file and line filters. Each selected line must exist in every project that collected the file. Whole-file selections also verify every collected task and project, and line rules for located siblings still make that file mandatory. If the filtered locations, projects or test names differ from the proposal, or collection fails, the Action requests a full run with `unsafe-filter`. Supplied inventories never launch this command. Avoid sharding them and use distinct filenames to prevent ambiguous matches. Collection can execute module code.

Use the [JavaScript matrix](examples/javascript.yml) for installed runners only. Avoid additional grep, shard or target filters unless the inventory and execution use the same scope. Native listing uses the bundled helpers in `dist/`. The file-based [Playwright](examples/playwright.yml) example shows how to supply your own inventory.

#### .NET discovery and skipped tests

Automatic runner detection prefers VSTest when the test host is present. For a dual-mode assembly explicitly specify the same runner used by your workflow. For VSTest the selector emits a settings file for `dotnet test` and literal arguments for `dotnet vstest`. Selected IDs containing whitespace or filter operators such as `&`, `|`, `=`, `!` and `~` trigger `unsafe-filter` and a full run. Test variants with the same fully qualified name run together. MTP uses its own unique IDs.

The selector uses .NET SDK 8 or later to compile the [metadata reader](examples/SelectorSkips.cs) in the runner’s temporary directory. It checks every test DLL up to 64 MiB, including static test classes and inherited attributes. It resolves shared frameworks such as ASP.NET Core for the target runtime. Larger assemblies request the full suite. It excludes static xUnit `Skip` and `Explicit`, NUnit `Ignore` and `Explicit` (including fixture options), MSTest `Ignore` and TUnit `Skip` and `Explicit` attributes. Selecting an explicit TUnit test by ID could run a test that the full suite omits. MSTest conditions derived from `ConditionBaseAttribute` trigger a full run. The reader follows inherited TUnit skips, NUnit fixture options and xUnit facts. A derived NUnit fixture or an overriding xUnit fact can replace the inherited settings. An NUnit `Ignore` with `Until` requests a full run because the ignore can expire before execution.

For derived xUnit facts and theories with unknown constructor behavior, the default is to keep every matched method in the filter. With `dotnet-score-conditional: 'true'`, VSTest instead ranks these methods normally and keeps mandatory matches. xUnit evaluates its skip at execution. Under the default, these groups count toward inventory and selection totals, stay out of scoring and never satisfy `min-tests`. The report marks them `conditional`. Statically skipped methods stay excluded. Unmatched attributes, ambiguous overloads, other conditional skips and individually skipped rows can still force a full run. Missing tooling or an ambiguous skip mapping requests all tests. Runtime skips inside test code cannot be predicted during discovery.

#### Changed test files

By default, edits to recognized Swift, Objective-C, C, C++, C#, Java, Kotlin, Scala, Dart, Go, Ruby or PHP tests request the full suite, including for supplied inventories and Microsoft.Testing.Platform source locations. Use [mandatory test rules](#score-mixed-pull-requests) only for isolated files with complete source mappings. Helpers, inherited cases and assembly setup can affect other files. The selector stops before scoring and records `shared-test-source` when this check triggers. A reviewed [score-only rule](#evaluate-changes-without-sharing-code) can permit scoring using just paths and names while preserving the full run. Add custom test locations with `test-paths`. Production-only changes remain eligible for selection.

For pytest, Jest and Playwright, native discovery keeps the source paths of reported skipped tests locally. They do not count toward `min-tests`. Editing one of these files requests all tests, even when runnable tests in the same file have exact mappings. The selector also checks edited Python and JavaScript test files for common skip and conditional registration markers, including Vitest’s `skipIf` and `runIf`. Discovery cannot see arbitrary conditions that omit registration. Keep the environment identical across steps and use `force-full-paths` for custom registration helpers.

#### JUnit discovery

Compile first using your project build. Jupiter 5.13+ class templates, including `@ParameterizedClass`, are selected by their enclosing class. The selector checks `target/test-classes` and every `build/classes/<language>/test` directory, including Groovy and Scala. Multiple test roots request a full run. The adapter adds matching main classes and Gradle resources. Before JUnit discovery the selector verifies compiled classes and member types can load without static initialization. The inventory excludes classes whose tests are all statically disabled by Jupiter `@Disabled` or JUnit 4 `@Ignore`, including nested suites and parameter groups. The default JUnit 3 runner still executes `TestCase` methods annotated with JUnit 4’s `@Ignore`, so they remain eligible. Runtime conditions and dynamic test generation can still affect which tests execute. Missing dependencies and overrides to `junit.jupiter.conditions.deactivate` request the full suite. Export dependency paths as a single OS-delimited classpath line when needed. Use the same classpath for discovery and execution. This targets the Platform Console with its standard class selectors. If your suite relies on Surefire or Gradle-specific filters, multiple test roots or custom engines, provide a verified inventory and matching runner step.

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

The [Mac workflow](examples/xcode.yml) passes the selection to the companion, which appends one literal `-only-testing:` argument per ID. With an existing inventory, replace the native discovery inputs with `tests-file: ci/test-ids.json`. Keep the build, scoring rules and separate execution step unchanged. An exported [flat enumeration](tests/fixtures/flat.json) is also a valid file. It carries no test-source mappings.

Xcode can list disabled Swift Testing cases as enabled. The selector requests a full run when it detects `.disabled` or `.enabled` traits in tracked Swift test sources. A selected Swift identifier containing `/` inside backticks also requests a full run because Xcode can accept the filter and run zero tests.

Validate filters on your toolchain. On the local Xcode 27 macOS fixture, filtered enumeration omitted a Swift Testing group even though actual filtered execution ran both cases. The native verification script checks execution independently. The iPhone simulator fixture separately selects XCUITest and Swift Testing while excluding XCTest. Validate each custom plan and simulator configuration before enabling selection.

### Custom discovery

These examples use a custom inventory. Your runner step must consume `selected-tests-file` and supply its own ordering and configuration. Keep the API key and mode in the same `with` block as the discovery settings. Use the [native pytest workflow](examples/pytest.yml) for automatic filter generation. Commands run in noninteractive `/bin/bash --noprofile --norc -eo pipefail` on Linux or macOS, or `pwsh -NoProfile -NonInteractive` on Windows. Emit only the inventory to stdout. Route diagnostics to stderr and exit nonzero on any incomplete collection.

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

Make the external script executable and give it a shebang. For a nested working directory, return repository-relative source paths and run the test step in the same directory.

For the first two examples, copy the [pytest adapter](examples/list_pytest.py) to `ci/list_pytest.py` and run it from the repository root. It uses the [collection hook](https://docs.pytest.org/en/stable/reference/reference.html#pytest.hookspec.pytest_collection_finish) to export node IDs, including parameter groups, without totals. Native discovery captures the active [pytest configuration](https://docs.pytest.org/en/stable/reference/customize.html#finding-the-rootdir) and passes it via `-c` before the selected node IDs. This preserves parent fixtures when a child directory has its own configuration. Supply pytest file inventories in collection order. A nested configuration or `setup.py` without a verified root configuration file triggers a full run.

For the [Playwright file inventory workflow](examples/playwright.yml), copy the [reporter](examples/playwright-inventory.mjs) to `ci/playwright-inventory.mjs`. The reporter emits project, file, suite and title using the [native test list format](https://playwright.dev/docs/test-cli#test-list). Validate unique names and file paths for your configuration. Line numbers do not distinguish duplicate titles. The file-only example runs discovery before the Action without passing the key. Use the current reporter in the same working directory as the Action. Keep the full `playwright-v1` JSON object when the reporter emits one. It preserves the listing directory for nested projects, protected source paths and the dependency graph. Support files may live outside `working-directory` within the same checkout. The reporter emits a plain array only at a known checkout root without protected paths. For stronger isolation, use separate jobs as described in [SECURITY.md](SECURITY.md).

## How a decision is made

1. Push and merge queue events, explicit full runs, missing credentials and untrusted PRs bypass selection. For a [PR merge checkout](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request), verify the event merge SHA and second parent, then compare the actual first parent to the merge. For a PR-head checkout use the unique merge base of event base and head. A supplied `base` selects the exact comparison start. A supplied `head` explicitly identifies the tested commit. Use simple refs or hashes, no revision expressions.
2. Staged or unstaged edits to tracked files before or during discovery request a full run with `dirty-checkout`. The selector also checks the commit before scoring and before returning a subset. A different `HEAD` triggers `checkout-changed` even when the working tree is clean. Keep generated inventories and build outputs untracked. Git lists statuses and paths before reading any hunks. The selector considers additions, modifications, deletions and both sides of renames across the entire repository. It requests all tests on missing history, uncertain identity, an empty change, path rules, nonregular files or unsupported changes. No branch name or previous-commit assumption is built in.
3. Only recognized source extensions qualify for a zero-context patch. Outside the [reviewed path rules](#score-mixed-pull-requests), unknown files including Markdown, manifests, locks, project files, workflows, test plans, entitlements, shared setup, fixtures, snapshots, generated paths, binaries, suspected secrets and excessive changes trigger full runs. See the [path checks](src/git.ts) and [local secret scanning rules](src/secrets.ts). The selector checks filenames and directory entry points referenced by `setupFiles`, `setupFilesAfterEnv`, `globalSetup`, `globalTeardown`, `testEnvironment`, `environment`, `transform` or `resolver` in standard Jest, Vitest, Vite and Playwright configs and `package.json`. It also checks `pytest_plugins` declarations in `conftest.py` and plugins loaded with `-p` in standard pytest configuration files. It does not evaluate dynamic config, aliases or imported setup lists. Cover those and other repository conventions with `force-full-paths`. Path and content heuristics cannot find every sensitive or mixed-source file.
4. Swift, Objective-C, C, C++, C#, Java, Kotlin, Scala, Dart, Go, Ruby and PHP test changes request the full suite unless explicitly covered by `mandatory-test-paths` with complete source mappings. For other languages, recognized changed tests are mandatory through exact source mappings unless covered by a score-only rule that already requires all tests. A mapped file outside known test paths may contain doctests or in-source tests alongside production code. This requests all tests with `mixed-source`. Use `test-paths` only for additional test-only files. Mapped test hunks are withheld. A reference to a changed Python, JavaScript, TypeScript or Rust test module from another source file can trigger `shared-test-module` and a full run. Use `force-full-paths` for shared code with dynamic imports or custom aliases. Unmapped test changes or deleted test files request all tests. A names-only inventory cannot prove a test is new. No history or test bodies are used for scoring.
5. The Action skips scoring when the floor or mandatory set already covers the suite. It checks every in-scope path requiring a code grant against the approved folders before constructing the provider request. With Jev, every unique ranking candidate gets one independent [Noul question](https://docs.typesafe.ai/primitives/noul) against the same change state. Opaque keys link responses back to runner IDs locally. Any wrong model, missing or extra answer, wrong answer type or invalid score discards the whole result.
6. Rank by descending relevance and break ties by ascending exact UTF-16 code units, independent of locale. Take the union of mandatory IDs, scores at or above the threshold and the top `min-tests`. Add any conditional xUnit groups retained locally. The floor is never a cap. An all-zero signal, invalid subset or full proposal leaves the run unfiltered.

For example, with scores A 0.91, B 0.57, C 0.08 and D 0.02, a 0.60 threshold and floor of two choose A and B. Making C mandatory adds C. If B and D both clear 0.60 the proposal covers the suite and no filter is published. Relevance measures the model's judgment of possible impact. It cannot predict an observed failure rate or guarantee coverage.

## Outputs

Read values via `steps.selector.outputs`. Pass paths through `env` and read them as data. Avoid shell evaluation and direct interpolation of IDs.

| Output | Contract |
| --- | --- |
| `runner` | Resolved adapter or filter type, including `vstest`, `mtp` or `jest-files`. Empty before discovery. |
| `runner-tier` | `experimental` or `stable` for the resolved runner and inventory source. Empty before discovery. |
| `selection` | Reference for the same-job [companion Action](run/action.yml). Empty unless a native subset is effective. |
| `filter` | [Native value](#other-runners) for VSTest, pytest, Go, Playwright, Jest names or JUnit. Empty for other runners and full runs. |
| `dotnet-filter` | VSTest expression for `dotnet test --filter` up to 16,384 UTF-8 bytes. Otherwise empty. |
| `dotnet-settings-file` | Absolute private `.runsettings` path for every VSTest subset, including large ones. Otherwise empty. |
| `runner-args` | Same arguments as the JSON file, one per line for multiline inputs up to 16,384 UTF-8 bytes. Otherwise empty. |
| `runner-args-file` | Private JSON array of literal filter arguments for a native subset. Otherwise empty. |
| `run-all` | String `true` unless `select` produced a validated proper subset. |
| `selected-tests-file` | Absolute path to exact effective IDs, one per line, only for `false`. Otherwise empty. |
| `selected-tests` | Compact JSON array when the effective subset fits 16,384 UTF-8 bytes. Otherwise empty. Never truncated. |
| `total-count` | Unique inventory size, empty when unknown. |
| `selected-count` | Effective count of inventory IDs, including all known IDs on full runs. Empty when unknown. |
| `reduction-percentage` | Percentage of inventory IDs omitted from the effective selection, rounded to two decimals. Zero on full runs. |
| `proposed-count` | Proposal size including in shadow mode. Empty without a reliable proposal. |
| `proposed-reduction-percentage` | Percentage of inventory IDs omitted from the proposal. Empty without a reliable proposal. |
| `reason` | Stable outcome code, including `shadow`, `subset` or a full-run reason. |
| `reason-detail` | Additional decision code such as `changed-lines-exceeded`, `patch-too-large` or `unmapped-test`. Empty when unavailable. |
| `changed-lines` | In-scope additions plus deletions. Empty when counting was skipped or failed. |
| `decision-message` | One line with the effective reduction, decision, explanation and any available line counts. Suitable for an existing reporting step. |
| `report` | Absolute path to private version 1 JSON in the same job. |

For custom integrations, use `runner-args-file` only when `run-all` is exactly `false` and `runner` matches the intended command. Read the JSON as an argument array. It contains no executable. If the file is absent, invalid or incompatible, run the full suite. Custom inventories use `selected-tests-file` for their own runner. With `tests-file`, native filters require an explicit matching framework. For .NET, set both `framework: dotnet` and `dotnet-runner: vstest` or `mtp`. Otherwise the file remains custom. File inventories bypass the metadata reader. Include every eligible test and handle any conditional tests in your own inventory rules.

For `framework: jest` with `tests-file`, declare what each ID means. A full test name can be identical to another test's filename. Omitting `jest-inventory` requests the full suite. Built-in Jest discovery selects the format automatically.

- Use `jest-inventory: names` for unique full names, including names ending in `.js`. The Action emits an anchored, escaped `--testNamePattern`.
- Use `jest-inventory: files` for a verified list of existing JS or TS test files under the working directory. Each file must contain a runnable test. A raw `--listTests` export can include files containing only skipped tests or todos. Use file paths for `always-include` with a supplied file list. The Action emits `--runTestsByPath` with runner `jest-files`.

The ID file is authoritative. Every decision appears in the job summary and as a step notice or warning. The headline reports the reduction in selected inventory IDs, always 0% for full runs. JUnit counts classes, Jest in file mode counts files, and VSTest counts unique IDs. One ID can represent many test cases. The summary table separates proposals from effective counts and includes the scoring request count and elapsed time. The Action needs no write permissions and posts no PR comments.

> **Full suite · 0% reduction in inventory IDs**
>
> unsafe-change (changed-lines-exceeded) — 640 changed lines (+520 / -120) exceed max-changed-lines (500).

The report records `maxChangedLines` and, when available, `additions`, `deletions` and `changedLines`. Unavailable counts are `null`. If the selector skips discovery, the inventory and selected counts remain unknown even though the full suite is requested.

The report adds `provider`, requested `framework`, resolved `runner`, `runnerTier`, `inventorySource`, `allowExperimental`, `dotnetScoreConditional`, `codeContext` (`paths-only` or `production-diff` when scoring begins), fallback `detail`, `runAll`, `proposedIds`, per-ID `reasons` (`mandatory`, `changed-test`, `above-threshold`, `top-k`, `conditional`, `run-together`), `fallback`, optional `scores`, resolved `revisions`, model, thresholds, request counts, timing and available token totals. A fallback without a proposal has `proposedIds: null`.

Use the report for audits only. IDs may be confidential. Files are written atomically with mode 0600 in a new 0700 directory under `RUNNER_TEMP` outside the checkout. Cross-job use requires explicit, access-controlled artifact transfer. The Action uploads nothing automatically.

## Limits and troubleshooting

| Resource | Bound |
| --- | --- |
| Inventory | 8 MiB, 50,000 rows before deduplication, 4,096 UTF-8 bytes per field. |
| Discovery | 60 seconds shared across commands by default. 8 MiB each for stdout and stderr. |
| Filter arguments | 96,000 serialized bytes, 20,000 on Windows. VSTest switches to a settings file before this check. Other oversized argument arrays request all tests. |
| Git | 10 seconds per call, 128 KiB each for status and line statistics, 150 changes, 500 in-scope changed lines by default, 24,000 production patch bytes. When `score-only-paths` matches, the local production scan allows 128 KiB and no patch leaves the runner. |
| Jev | Up to two concurrent requests, 10 seconds per attempt, three attempts per batch, 80 total requests and 45 seconds total scoring. Responses capped at 256 KiB. |
| Context | Estimate one token per serialized byte. Budget 56,000 bytes per request and 28,000 for state plus one question, below the [64k and 32k standard limits](https://docs.typesafe.ai/models#context-length). Split overflowing batches up to four levels. |

Transient errors including interrupted response streams, 429 and 529 use exponential backoff with jitter and honor `Retry-After` within the deadline. Auth errors and redirects stop selection. No candidate or patch is truncated to fit. See the [System One contract](https://docs.typesafe.ai/api/system-one) and [error reference](https://docs.typesafe.ai/api/errors).

| Reason | What to check |
| --- | --- |
| `full-suite-event` | Push and merge queue jobs never produce filters or contact the scorer. |
| `code-withheld` | The proposal used paths only. Check the approved folders, score-only rules and whether a production patch exists. |
| `experimental-runner` | This runner needs explicit experimental consent in addition to approved code sharing. |
| `missing-key`, `untrusted-pr`, `force-full` | Check the secret, repository identities, [supported events](SECURITY.md) and explicit bypass settings. Keep cross-repository PR jobs unprivileged. |
| `git-unavailable`, `empty-diff` | Full checkout, PR payload, matching commits and history. Supply `base` for a replay. |
| `invalid-test-paths`, `invalid-mandatory-test-paths`, `invalid-documentation-paths`, `invalid-score-only-paths`, `invalid-force-full-paths` | Use repository-relative globs with forward slashes. Absolute paths, backslashes and `..` components trigger a warning and a full run. |
| `unsafe-change` | Check `reason-detail`. For `changed-lines-exceeded`, compare the reported total with `max-changed-lines`. For `patch-too-large` or `local-patch-too-large`, the independent byte limit applied. Other details identify issues with paths, test mappings, content or checkout state. |
| `ambiguous-framework`, `unsupported-framework` | Choose a single project, framework and compatible runner version or supply an inventory. |
| `ambiguous-jest-inventory` | Set `jest-inventory` to `names` or `files` to match the supplied Jest inventory. |
| `discovery-environment` | Settings such as `GOFLAGS`, `GOEXPERIMENT`, Go architecture and cgo flags, `RUSTFLAGS`, `CARGO_TARGET_<TRIPLE>_RUSTFLAGS` or `PYTEST_ADDOPTS` can alter discovery. Supply `tests-file` from the same configuration. Nonempty Go settings files from `go env -w` and `CARGO_PROFILE_<NAME>_DEBUG_ASSERTIONS` also request all tests. Even empty `RUSTFLAGS` or `CARGO_ENCODED_RUSTFLAGS` can override Cargo configuration. For a trusted `PYTHONPATH`, you can instead set `discovery-env: PYTHONPATH`. |
| `unsafe-filter` | Check ID syntax, runner compatibility and argument size. |
| `ambiguous-xcode`, `discovery-failed` | Give exact settings, verify matching products, regenerate a clean complete inventory and check command exit status locally. |
| `minimum-covers-all`, `mandatory-all`, `all-selected` | Inspect the floor and rules. A full proposal can be correct. |
| `context-limit`, `api-error`, `no-signal` | Review request budgets, credentials, model ID, quota and service health. Keep the full run. |

If output or summary files cannot be written the step fails visibly. A selector error must never cause a skipped or empty test invocation.

## Evaluate before rollout

The primary measure is **the fraction of failing PRs where the proposal omitted at least one failing test**. A PR still counts as a miss if other selected tests failed. Include unexplained failures until investigated. Track confirmed flakes separately.

1. Begin in shadow. Save each report privately with the tested SHA, PR number and a configuration label covering the build, platform, runner settings, inventory, model and selection policy. Keep paths-only and production-diff evidence separate.
2. Run the entire suite independently at the **same SHA and configuration**. A queue or push run may use a different commit. Never pair it with an earlier proposal based only on PR number. Use a same-job shadow run when the revisions differ.
3. Save full-run failures using the exact inventory IDs, including initial failures before retries. For example, use `{"head":"FULL_TESTED_SHA","configuration":"ios-regression-1","complete":true,"reproducible":["AppTests/Links/testOpen()"],"unexplained":[],"flaky":[]}`. Substitute actual values. Run `node examples/audit.mjs report.json ios-regression-1 failures.json` with the saved configuration label.
4. The [audit helper](examples/audit.mjs) reports counts, runner, inventory source and scoring context. Count distinct PRs with `missedFailingPR` divided by distinct PRs with `failingPR`. Passing and flaky-only PRs add no promotion evidence. Deduplicate reruns, preserve any miss and track fallbacks separately. Investigate incomplete runs and unknown failure IDs before promotion.
5. The [promotion bar](RELEASING.md#runner-promotion) requires zero reproducible or unexplained misses across at least 100 distinct held-out failing PRs from two or more real repositories per evaluation group. Tune on separate data. Keep measuring after rollout and return to shadow on a miss. Track end-to-end time, billed minutes and the rate of full runs alongside misses.

The evaluation approach draws on [Predictive Test Selection](https://arxiv.org/abs/1810.05286), [Data-Driven Test Selection at Scale](https://dl.acm.org/doi/10.1145/3468264.3473916) and [Targeted Test Selection Approach in Continuous Integration](https://arxiv.org/abs/2509.10279). This Action keeps no training history.

## Development and release

With Node 24, run `npm ci --ignore-scripts` and `npm run verify`. Use `npm run demo` for the offline shadow/select demo. See [Contributing](CONTRIBUTING.md) for native verification and fixture details.

Before release, verify a fresh build and committed distribution, review privacy and runner compatibility, confirm Marketplace naming and owner approval, test a private consumer at a pinned SHA and follow the [manual release checklist](RELEASING.md). No Marketplace listing or published tag is assumed.
