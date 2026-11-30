# Forgejo Owners Action

Report which paths in a Forgejo pull request still need an owner's approval. The action uses path rules and review metadata only. It does not inspect changed file contents, run PR code, write PR comments, or merge anything.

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

## Read the report

Open the job log. It lists paths that still need owner approval and the eligible owners. Uncovered paths do not fail this report-only action. A missing or invalid policy, inconsistent API data, or an evaluation error fails the step rather than reporting coverage.

The example workflow runs on PR updates, not on review changes. Rerun the job after a review to refresh the report. A commit status is not proof of current approval for a particular PR, so do not use this report in place of required merge-time review.

## Develop locally

~~~sh
npm ci
npm run check
~~~

Tests cover the policy and run the bundled action against a synthetic Forgejo API. Commit `dist/index.cjs` when the bundle changes; CI verifies that a rebuild matches it.
