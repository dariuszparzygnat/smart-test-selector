# Manual release and private adoption

Only the repository owner decides whether to distribute privately, tag or publish. The existing license is unchanged. No workflow here pushes, tags or publishes.

## Required for v1

Hold the release if any of these checks fail. No runner needs to be stable to release the guarded Action.

- [ ] Verify that push and merge queue events bypass scoring and selection with an explicit base, a key and both opt-ins. Require the complete suite in the merge queue when available. Run it on pushes to the protected branch as well.
- [ ] Inspect offline request traces for both modes. Confirm that only explicit folder grants can enable a production diff, every path must qualify, test bodies stay excluded and paths-only proposals never emit filters. Check the [data disclosure](README-LLM.md#what-leaves-the-runner) against the actual requests.
- [ ] Verify the [tier check](src/policy.ts) for auto detection, explicit runners, supplied files and custom commands. Experimental selection requires a separate explicit opt-in. Confirm that shadow and every fallback publish no executable selection.

## Runner promotion

All runners begin experimental. Choose the first two or three pilots by access to real repositories with reliable full-suite failure results and exact ID mapping. Synthetic fixtures verify execution mechanics and do not count as promotion evidence.

Before collecting evidence, record the runner and filter type, inventory source, runner versions, scoring context, model, selection policy, repository cohort and failure classification process. For each group, require **zero missed reproducible or unexplained failures across at least 100 distinct held-out failing PRs from at least two real repositories**. A single missed failing ID counts even if other selected tests failed. Compare a validated proper subset to a complete run on the same revision and configuration. Exclude tuning runs, passing PRs, confirmed flaky-only PRs, duplicates and fallbacks from the denominator. Preserve any miss across reruns and report all exclusions. Unresolved inventory gaps and incomplete evidence block promotion.

Keep paths-only results separate. Runner promotion alone never authorizes paths-only selection. Use the [audit procedure](README-LLM.md#evaluate-before-rollout) and publish only approved aggregate evidence in a reviewed change to the stable native runner list. Repeat validation after material changes. A new missed failure calls for a return to shadow and investigation.

## Verify the candidate

- [ ] Review the license, third-party notices, dependency changes and package version. Confirm no secrets, real inventories or consumer files are tracked.
- [ ] On Node 24, run `npm ci --ignore-scripts`, `npm run build`, `npm run verify`, the pytest adapter test, actionlint and the [runner, native Mac and iOS checks](CONTRIBUTING.md). Include `action.yml`, `package-lock.json` and the regenerated `dist/` in the reviewed commit.
- [ ] Confirm hosted CI including `uses: ./` without credentials, inspect a full fallback and exercise an approved synthetic Jev request in a private pilot. Verify model ID, request limits, billing visibility, data handling and retry behavior before real workloads.
- [ ] With the target Xcode version and simulator, validate enumeration and actual runner results for all test technologies in use. Check ID grouping, mandatory cases and a full fallback. Audit shadow proposals before enabling selection.

## Adopt privately

- [ ] Review [GitHub's private sharing guidance](https://docs.github.com/en/actions/how-tos/reuse-automations/share-across-private-repositories). In the Action repository's Settings → Actions → General → Access, grant the intended scope. Confirm organization and consumer Actions policies allow that owner and repository. Review indirect log access for outside collaborators.
- [ ] Use `OWNER/smart-test-selector@FULL_COMMIT_SHA` from an approved commit. Pin dependencies using the same [full-SHA practice](https://docs.github.com/en/actions/reference/security/secure-use). Configure the key as an Actions secret only in approved repositories. Keep forks unprivileged.
- [ ] Exercise the complete consumer workflow in shadow. Verify same-revision proposals and full runs. Revert to the previously reviewed SHA or force all tests on unexpected behavior. Private sharing requires no Marketplace listing.

## Publish only with owner approval

- [ ] Check the [Marketplace requirements](https://docs.github.com/en/actions/how-tos/create-and-publish-actions/publish-in-github-marketplace), including repository eligibility and the unique display name `Smart Test Selector`. Check existing actions, accounts and organizations, categories and reserved GitHub feature names. Verify branding, description and root metadata in the release UI. Resolve any name conflict before announcing the Action.
- [ ] Review the visibility decision separately. A public release exposes the repository and its history. Do not change visibility as part of routine CI.
- [ ] Create an annotated, preferably signed, immutable semantic version tag such as `v1.0.0` at the approved SHA. Prepare release notes including compatibility, data flow, fallback semantics, example migrations and the full SHA. Publish a GitHub Release from that tag. Select Marketplace publication only if explicitly authorized and eligible.
- [ ] Verify a clean consumer pinned to the released SHA. If offering a moving `v1` tag, document its update policy, advance it only after verification and never rewrite the immutable version tag. Recommend reviewed full SHAs for consumers. Keep release and rollback records.
