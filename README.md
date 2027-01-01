# Smart Test Selector

Smart Test Selector is a GitHub Action that ranks tests by their relevance to a pull request. Your existing test runner handles execution and reporting.

Start in **shadow mode** to see how many tests the selector would choose while your workflow runs the full suite.

## Workflow examples

Each example previews the selection on pull requests and runs the full suite on merge queue checks and pushes to `main`.

| Language | Workflow | `framework` |
| --- | --- | --- |
| C# / .NET | [VSTest](examples/dotnet.yml) | `dotnet` |
| Python | [pytest](examples/pytest.yml) | `pytest` |
| JavaScript / TypeScript | [Test runner matrix](examples/javascript.yml) | `vitest`, `jest`, `e2e`, `playwright` |
| JavaScript / TypeScript | [Playwright with a separate inventory](examples/playwright.yml) · Copy the [reporter](examples/playwright-inventory.mjs) to `ci/` | `playwright` |
| Swift / Objective-C | [Xcode](examples/xcode.yml) | `xcode` |
| Java | [JUnit Platform](examples/junit.yml) | `junit` |
| Go | [Go test](examples/go.yml) | `go` |
| Rust | [Cargo](examples/rust.yml) | `rust` |

For a custom runner, supply a [test inventory](README-LLM.md#file-inventory) or a [discovery command](README-LLM.md#custom-discovery).

## Quick start

With an API key, the selector can send changed paths and test names to Jev even in shadow mode. Source diffs stay local by default. Discovery can execute project code, so use credentials only with trusted changes.

1. Review [what leaves the runner](README-LLM.md#what-leaves-the-runner), then save your Jev API key as the GitHub Actions secret `JEV_API_KEY`.
2. Give the job `contents: read`. Use `actions/checkout` with `fetch-depth: 0` and `persist-credentials: false`.
3. Replace `REVIEWED_COMMIT_SHA` with a reviewed commit from this repository.

For one .NET VSTest project with no existing settings file, add these steps after checkout and SDK setup. The test step runs even if the selector fails or is skipped.

```yaml
- id: build
  run: dotnet build -c Release

- id: selector
  if: github.event_name == 'pull_request'
  uses: dariuszparzygnat/smart-test-selector@REVIEWED_COMMIT_SHA
  with:
    api-key: ${{ secrets.JEV_API_KEY }}
    framework: dotnet
    dotnet-runner: vstest
    mode: shadow
    max-changed-lines: '500'

- name: Run tests
  if: ${{ !cancelled() && steps.build.outcome == 'success' }}
  env:
    RunSettingsFilePath: ${{ steps.selector.outputs.dotnet-settings-file }}
  run: dotnet test --no-build -c Release
```

Compare **Proposed** and **Effective** in the job summary. In shadow mode the settings file output is empty, so VSTest runs every test. The summary and step annotation explain each decision, including [full-suite fallbacks](README-LLM.md#limits-and-troubleshooting).

> **Full suite · 0% reduction in inventory IDs**
>
> unsafe-change (changed-lines-exceeded) — 640 changed lines (+520 / -120) exceed max-changed-lines (500).

Percentages count selectable IDs. For example, selecting one of two JUnit classes means 50% fewer classes, even if they contain different numbers of test cases.

## Configuration

Set these inputs under `with` on the selector step.

| Input | Default | When to change it |
| --- | --- | --- |
| `framework` | `auto` | Pick a runner from the table above if several match. |
| `working-directory` | `.` | Point discovery at one project. Run tests in the same directory. |
| `threshold` | `'0.40'` | Include tests scoring at least this value. Lower it to include more. |
| `min-tests` | `'10'` | Keep at least this many top-ranked tests. With 10 or fewer candidates, the default skips scoring. |
| `max-changed-lines` | `'500'` | Run all tests above this many additions plus deletions. Count in-scope source and test files. |
| `always-include` | Empty | Keep critical tests by exact ID or glob, one per line. |
| `force-full-paths` | Empty | Skip scoring and run everything for matching repository paths, one glob per line. |

At exactly the line limit, selection can proceed. Above it, the Action skips discovery and scoring. Files omitted by `documentation-paths` or `exclude-directories` do not count. The [production diff and provider limits](README-LLM.md#limits-and-troubleshooting) still apply to long lines.

### Run a subset

All runners are **experimental**. To try filtering on trusted pull requests, update the selector's `with` block in stages.

1. Keep `mode: shadow`. Set `share-code-paths: src` only if you approve sending production diffs under `src` to Jev. Use your own repository folders, one per line. An uncovered production path withholds the entire diff. See [mixed PR rules](README-LLM.md#score-mixed-pull-requests).
2. [Compare proposals with full runs](README-LLM.md#evaluate-before-rollout) on the same commits. Check whether any failing tests were left out.
3. To enable filtering, set `mode: select` and `allow-experimental: 'true'`. Use your runner's [native filter](README-LLM.md#other-runners) or the [companion Action](README-LLM.md#runners-with-multiple-arguments) as shown in the examples.

**Run the full suite before merging.** Paths-only scoring, missing credentials, pushes and merge queue checks always request all tests. If you wire up your own test step, only filter when `run-all` is exactly `'false'`. Missing output means run everything.

[Full reference for LLMs](README-LLM.md) · [All inputs](README-LLM.md#inputs) · [Outputs](README-LLM.md#outputs) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)
