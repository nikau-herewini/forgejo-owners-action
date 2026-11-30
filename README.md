# Forgejo Owners Action

Check which paths in a Forgejo pull request still need an owner's approval, and optionally fail the CI job. The action uses path rules and review metadata only. It does not inspect changed file contents, run PR code, write PR comments, or merge anything.

## Set up a repository

First land `.forgejo/owners.yml` on the target branch. A PR cannot approve itself by proposing a different policy. Then add `.forgejo/workflows/ci_owner.yml`:

~~~yaml
name: Owner coverage

on:
  pull_request_target:
    types: [opened, reopened, synchronize]
    branches: [main]

jobs:
  owners:
    runs-on: docker
    container: node:22-bookworm
    steps:
      - uses: https://github.com/nikau-herewini/forgejo-owners-action@REPLACE_WITH_FULL_COMMIT_SHA
        with:
          token: ${{ secrets.OWNERS_READ_TOKEN }}
          mode: report # Change to enforce to fail the job on uncovered paths.
~~~

Replace the commit placeholder before use. Adjust the runner label if needed. The job needs Bash and Node.js 22 or later. Use a dedicated Forgejo token with read access to the repository and PRs; the action makes only GET requests. Keep PR branch code out of this job. Run normal build and test checks separately.

## Write the policy

~~~yaml
owners: [project-maintainer, 42]
default: owner
rules:
  - path: 'docs/**'
    review: ci-only
  - path: 'docs/recovery.md'
    review: owner
    owners: [ops-maintainer]
~~~

- The top-level `owners` list is required. Use Forgejo usernames (case-insensitive) or positive numeric account IDs. Prefer IDs for identities that must survive account renames.
- Rules are optional. Paths are case-sensitive and relative to the repo root, without a leading slash. Use `*` and `?` within a segment, or a full `**` segment across directories. Dotfiles are matched. The last matching rule wins; order broad rules before exceptions.
- `review: owner` uses the rule's owner list if given, or the top-level list otherwise. Unmatched paths always use the top-level list. `default: owner` may be omitted.
- `review: ci-only` needs no owner under this policy. It does not bypass Forgejo branch protection or other CI checks.
- Changes to `.forgejo/owners.yml` itself always need a top-level owner. Deletions count, and both sides of a rename are checked.
- A path needing review is covered by an eligible PR author or by an eligible reviewer with an active approval on the current head. Different people can cover different paths. Stale, dismissed, and superseded reviews are not counted.

## Choose how the check behaves

The job log lists paths that still need approval and their eligible owners. `mode: report` is the default and does not fail on uncovered paths. `mode: enforce` fails the job if any path is uncovered. Invalid modes, invalid or missing policies, and evaluation errors fail the step in either mode. Do not set `continue-on-error` on a job you want to enforce.

### Troubleshoot a failed check

- `Owner coverage failed` means the check completed in enforce mode. The listed paths still need approval on the current head.
- `Owner coverage could not be evaluated` means the action could not reach a coverage decision. Both modes fail in this case. Fix the first error shown and rerun.
- API errors identify the PR endpoint or policy revision and, for paginated requests, the page. For a policy 404, check that `.forgejo/owners.yml` exists at the logged base commit and the token can read it. For invalid YAML, check the reported line and column when available.
- Error logs omit tokens, raw API and event payloads, and redirect destinations. For transport or server errors, check runner connectivity and Forgejo or reverse proxy logs.

The example runs on PR updates, not on review changes. Rerun the job after an approval or dismissal to refresh the result. If another job in the same workflow must wait for owner coverage, give it `needs: owners`.

Failing the CI job does not configure merge protection. Before requiring the check in Forgejo, verify that the expected status is attached to the PR head and that a missing result blocks merging. A commit status is not proof of current approval for a particular PR; keep native review requirements if Forgejo cannot enforce freshness and PR identity.

## Develop locally

~~~sh
npm ci
npm run check
~~~

Tests cover the policy and run the bundled action against a synthetic Forgejo API. Commit `dist/index.cjs` when the bundle changes; CI verifies that a rebuild matches it.
