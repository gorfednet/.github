# Branch protection for gorfednet repositories

GitHub's own rule on `main` is what still stands between a red change and a merge when ship-bot is wrong. One script
writes it: [`ship-bot/protect-branches.sh`](../ship-bot/protect-branches.sh). The required checks are the `expectedChecks`
in ship-bot's config, so the list GitHub enforces and the list ship-bot waits for are the same one.

Where a rule doesn't hold admins, a merge made with an admin's own token gets past it. Ship-bot merges as its GitHub App,
but falls back to the owner's token, so on those repositories the rule holds ship-bot only while the App is in use.

```bash
ship-bot/protect-branches.sh --repo MoonMan            # dry run: the rule before and after
ship-bot/protect-branches.sh --repo MoonMan --write    # write it, then read it back
```

Needs the [GitHub CLI](https://cli.github.com/), signed in as an **admin** of the repository.

## What it does

GitHub replaces the whole rule on every write, so the script reads the rule in force first.

| On GitHub | What is sent | Exit |
|---|---|---|
| No rule | A new rule: the config's checks, if it has any, no force push, no deletion | 0 |
| A rule with a check missing, or one that allows a force push or deletion | The same rule with the checks added and both refused | 0 |
| A rule that needs neither | Nothing. A check in it that didn't report is a warning | 0 |
| A rule that requires signed commits and would be written | Nothing. GitHub doesn't say whether a write keeps that | 1 |
| A rule that would end up looser | Nothing | 1 |
| A rule that can't be read, or only in part, or with a setting the script doesn't know | Nothing | 1 |
| Any other, where a check in the result didn't report on the newest merged pull request | Nothing. GitHub would wait for that check on every pull request. If the check is new, merge one that runs it first | 1 |
| GitHub refuses the write | The write. The rule is unchanged | 1 |
| GitHub doesn't confirm the write, or the rule reads back different | The write. The output holds the way back | 1 |
| The rule is settled, but GitHub refuses `delete_branch_on_merge` | Both. The rule is as printed | 1 |
| Bad arguments, or a config ship-bot would refuse | Nothing | 2 |

A dry run sends nothing and exits with the same code. `--write` also turns on `delete_branch_on_merge` where it is off,
unless the rule was refused. Rulesets are neither read nor written: a repository can have one and still show no branch rule.

It never loosens a rule. To take a check off, name it: `--repo <name> --drop-check "<check>"`. The dry run prints it as
`LOOSER`. Anything else looser is a change for a person to make in **Settings**, **Branches**.

## When a required check can't run

Where admins are held, nobody can merge until every required check reports, so a broken runner also blocks its own fix.
Every write prints the way back: the body that restores the rule as it was, for
`gh api --method PUT repos/<owner>/<name>/branches/main/protection --input -`. Use it, merge the fix, then run the script
again.

## A new repository

Merge one pull request first, so the checks have reported once, and give the repository its row in ship-bot's config.
Require an aggregate job such as `browser-compat / compat-success`, never its matrix cells.

Private repositories need a paid GitHub plan for branch protection.

## Retired on 1 January 2027

`scripts/setup-branch-protection.sh` and `scripts/apply-all-branch-protection.sh`. The first sent a whole rule from a list
typed by hand, admins not held, so running it on a stricter repository loosened it. The second only called
`protect-branches.sh`, and applied by default.
