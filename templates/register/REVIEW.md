# Pull request review ({{name}})

Read by the Claude reviewer (`.github/workflows/claude-review.yml`, which calls the shared workflow in `gorfednet/.github`) on every non-draft pull request and on a `claude review` comment. The shared workflow says what to report in general. This file holds what is particular to this repository.

## What this repository is

{{summary}}

## House rules to hold the change to

- A change that fixes a bug comes with a test that fails without it.
- A check is never made green by weakening it: no lowered floor, widened tolerance or deleted assertion.
- `verification-kit/` is vendored from `gorfednet/.github`. Edits there go upstream, never here.
- Open work lives in `docs/backlog.json` as typed entries, with `created` and `updated` dates.
- A Low finding never causes a push: reply in its thread with defer or decline, except on a Low-strict PR, where every Low on code is fixed with a push and the PR merges only on a clean review (a Low on a Markdown file is answered by a reply in its thread, except on a PR ship-bot readied or labelled itself in a deploying repository, where every Low takes a push). Low-strict means a control-plane PR that ever had a Medium or High, or one ship-bot readied or labelled itself in a deploying repository. A High or Medium forces a fix. A builder hands back at a 4th review; round 3 is its last.
- No secrets in the repository: `.deploy-env`, keys and tokens stay out.

## Where the rules live

- `CLAUDE.md`, `docs/backlog.json`, `docs/verification-rules.md`
