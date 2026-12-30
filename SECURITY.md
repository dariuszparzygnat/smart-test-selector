# Security and privacy

## Choose a trust boundary

Use `pull_request` with `contents: read` and `persist-credentials: false`. Pin dependencies and Actions to reviewed revisions. Review changes to workflow files, local scripts, build configuration and test discovery before running them with credentials. Same-repository changes can still be hostile. Fork detection is defense in depth. The selector declines PRs with a fork source, missing repository identity, mismatched repositories or a privileged `pull_request_target` context. Missing credentials also bypass discovery. Never use a privileged event to check out and run fork code.

**A discovery command can run arbitrary code.** Treat it like any other trusted workflow step. Xcode project loading and enumeration can also load code. The built-in Git and Xcode paths use argument arrays. The custom Bash path executes only the literal caller-provided command. Keep dynamic PR text, names and untrusted values out of the command input. Never interpolate an output into a shell script. Pass it through `env` and use quoted arrays or a runner's literal list format.

Child processes receive only available `PATH`, `HOME`, `TMPDIR`, `DEVELOPER_DIR` and `SDKROOT` plus fixed locale and Git controls. The Action omits input variables, GitHub tokens, command-file variables, inherited Git credentials and other environment secrets. It closes stdin, limits time and output, and discards diagnostics. **This provides no sandbox.** A process running as the same user may read files, contact the network, change the checkout or inspect other processes. Never give discovery a privileged runner or persistent credentials.

For stronger isolation, collect the inventory in a disposable, unprivileged job with no secrets. Transfer only the inventory and trusted revision/configuration metadata. Verify provenance and completeness, reject unexpected files or links, then run a pinned selector in an isolated trusted job with `tests-file` and a read-only checkout of the exact revision. Never source the artifact or execute its contents. Treat even a syntactically valid inventory as untrusted until vetted. A malicious list can omit tests, embed secrets or misdirect a runner. Retain the full suite for untrusted PRs.

## Data flow

When scoring is allowed, `shadow` and `select` both send the requested model ID, changed repository paths, a bounded production diff and each qualified test name to [TypeSafe System One](https://docs.typesafe.ai/api/system-one). The bearer key is masked on entry and used only in the authorization header. The HTTPS endpoint is fixed and redirects are never followed. An optional descriptive name replaces an opaque runner ID in a question. Source mapping fields are used locally. A test path can appear among changed paths. The selector sends no test file hunks intentionally, no full checkout, no dependency graph and no history. It stores no model or telemetry.

Review [the path and content rules](src/git.ts) before deployment. Detection is heuristic. Unusual test locations, inline tests, generated code, embedded credentials and sensitive identifiers may defeat filename and hunk checks. Add explicit `force-full-paths` rules for such files, or omit the key where disclosure is unacceptable. Check the provider's data terms for your organization. Never use a real key for repository tests, demos or fixture generation.

The model supplies numbers only. Patch content and names can still bias relevance. Keep mandatory globs and full-run rules local and audited. Review filters against actual runner results, monitor misses and maintain independent scheduled and release suites.

Both the report and selected IDs are confidential job data. The report can contain every ID and score. Avoid printing outputs or uploading files to public artifacts. Restrict any transfers and retention. A step using `selected-tests` must handle disclosure and output size. Prefer the file. The Action never publishes artifacts or posts PR comments.

## Report a problem

Use GitHub's private vulnerability reporting channel if enabled, otherwise contact the repository owner privately. Include the affected commit, runtime versions and a synthetic reproduction. Redact keys, private source, test names and command files. Rotate exposed credentials immediately and disable selection until the issue is understood.
