/**
 * Which draft pull requests are the bot's to mark ready (owner, 11 November
 * 2026, fleet close-out item R6: 30 `worktree-*` drafts opened by builder jobs
 * sat still because their session could not run `gh pr ready` or add a label).
 *
 * A draft is the bot's when its `## Next` section's first unchecked line is a
 * merge instruction and no unchecked line there says to wait. Everything here
 * is pure; the gates and the writes are in bot.mjs. (A docs-only branch was
 * cut on 11 November 2026 after five review rounds of edge cases; it can be
 * its own pull request later.)
 */
// config.mjs imports this file too: use HOLD_LABEL inside functions only, never while the module loads.
import { HOLD_LABEL } from './config.mjs'

/** The line starts with the instruction: "fix the merge conflict" and "owner picks the merge strategy" name merge and are not one. */
const MERGE_INSTRUCTION = /^\W*(merge|open the pr)\b/i
/** "Merge later" or "merge once the owner answers" starts with merge and is not an instruction to. One `once` clause is set aside first: ONCE_OWN_GATES_CLEAN below. */
const NOT_YET = /\b(not|no|don[’']?t|dont|never|wait|until|unless|after|before|hold|once|when|as soon as|if|yet|later)\b/i
/** "Merge main into the branch" merges something into the branch, not the pull request. */
const MERGE_OF_SOMETHING = /\b(main|master|origin|upstream|into|from|branch|rebase|conflicts?)\b/i
/**
 * "Merge once gates are clean" waits on nothing but this pull request's own
 * gates, which the bot reads before it marks a draft ready anyway, so that one
 * clause is no "later" (plan row 1.134: 24 drafts with this wording sat for 90
 * minutes on 28 November 2026). The clause is narrow on purpose. `once` must
 * be followed at once by the gates themselves (gates, checks or CI, with
 * "and review" if wanted), then by clean, green or pass, and the clause must
 * end the line: only a full stop or closing markdown may follow. A comma, a
 * colon or a bracket after it can open a second condition under the same
 * `once` ("once gates are clean, and PR 118 has merged"), so none of them
 * ends the clause. "Once the owner says gates are clean", "once PR 118 gates
 * are clean" and "once checks pass on PR 118" don't match either, so their
 * `once` still means later. Only the clause is set aside; what comes before
 * it is read by NOT_YET and MERGE_OF_SOMETHING as before.
 */
const ONCE_OWN_GATES_CLEAN =
  /\bonce\s+(?:all\s+)?(?:the\s+)?(?:gates|checks|ci)(?:\s+and\s+(?:the\s+)?review)?\s+(?:(?:are|is)\s+(?:all\s+|both\s+)?(?:clean|green)|pass(?:es)?|ha(?:ve|s)\s+passed)(?=[\s.*_`]*$)/i
export const isMergeInstruction = (line) => {
  if (!MERGE_INSTRUCTION.test(line)) return false
  const rest = line.replace(ONCE_OWN_GATES_CLEAN, ' ')
  return !NOT_YET.test(rest) && !MERGE_OF_SOMETHING.test(rest)
}

/**
 * Cheap filters on a draft, mirroring gates.mjs ineligibleReason without the
 * draft and label checks. Dependabot is named on its own, besides the author
 * allowlist: its drafts are never the bot's whatever the config says.
 */
export function draftIneligibleReason(pr, repo, defaultBranch, allowedAuthors) {
  const labels = (pr.labels ?? []).map((l) => l.name)
  const login = pr.user?.login ?? '(unknown)'
  if (pr.state && pr.state !== 'open') return 'not open'
  if (!pr.draft) return 'not a draft'
  if (repo.draftReady === false) return 'draftReady is off for this repo'
  if (labels.includes(HOLD_LABEL)) return `labelled ${HOLD_LABEL}`
  if (/^dependabot(\[bot\])?$/i.test(login)) return 'opened by Dependabot'
  if (!allowedAuthors.includes(login)) return `author ${login} is not allowlisted`
  if (!defaultBranch || pr.base?.ref !== defaultBranch) return `base ${pr.base?.ref} is not the default branch ${defaultBranch}`
  if ((pr.head?.repo?.full_name ?? '').toLowerCase() !== repo.slug.toLowerCase()) return 'head is in another repository (fork)'
  if (!pr.head?.sha) return 'no head sha'
  return null
}

/**
 * Paths whose change alters what merges unattended, or how: CI and the shared
 * actions, the bot, the gate scripts and their libraries, the reviewer's and
 * agents' briefs, the janitor and the capacity starter. A draft touching any
 * of them is never the bot's to mark ready (plan row 1.12, Fable review of 13
 * November 2026, finding 3): a builder's own `## Next` line could otherwise
 * ready, merge and deploy a change to its own gates. A person labels such a
 * pull request after reading it.
 *
 * A prefix ending in `/` names a directory at any depth below it (and the
 * bare name, a symlink or submodule); anything else names one file at the
 * root. BASENAMES match at any depth. Matching ignores case, since a clone on
 * a case-insensitive disk lands `Ship-bot/x` on `ship-bot/x`.
 */
export const CONTROL_PLANE_PATHS = ['.github/', '.claude/', 'ship-bot/', 'scripts/gates/', 'scripts/lib/', 'scripts/review-status.mjs', 'janitor/', 'capacity/', 'verification-kit/']
/** Rules files every reviewer or session reads as house rules, wherever they sit. */
export const CONTROL_PLANE_BASENAMES = ['REVIEW.md', 'CLAUDE.md', 'AGENTS.md', 'SKILL.md', 'canaries.json']
/**
 * In gorfednet/.github every script is fleet control plane: deploy-mode repos
 * check it out at main and run its deploy scripts with their secrets, reading
 * their per-site safety settings from fleet.json. templates/ holds the
 * canonical verification kit every project's refresh-kit pulls from main.
 * The reviewed copy of `~/.claude` (rules, agents, skills, settings) is
 * `control/claude-home/` in gorfednet/ops since plan row 1.30 moved it out of
 * public .github's `docs/claude-home/`: Desk copies merged files listed in the
 * PR's `## Next` into the live `~/.claude`, so a change there changes the rules
 * every session runs on (.github PR 192, weekly lessons). The old .github path
 * stays listed, so a file put back there still needs Desk's label. The hooks
 * stayed in .github under `scripts/claude-hooks/`, which `scripts/` covers.
 */
const REPO_EXTRA = {
  'gorfednet/.github': ['scripts/', 'fleet.json', 'templates/', 'docs/claude-home/'],
  // Ops installs run as root on the house hosts (plan row 3.20f): `update-ops` runs the install steps in hosts/ and infra/, and
  // they copy scripts/, the inventory and the policy files to the hosts' /opt and systemd. A change to any of them changes what
  // root runs on a host once the owner installs it, so it merges only on a clean review of its head. A host README under
  // hosts/ counts too, and so do control/ship-bot-patches/ rows, which reach the live ship-bot config (by hand, or by lib/auto-patch.mjs when a patch only adds): prefixes can't tell it from an install step.
  // control/phases.json sets each repository's review route (the `routes` skill, row 1.471 part 6): a change to it can lower review.
  // control/branch-deletes.json is the authority for the janitor's unattended branch deletes (row 1.476).
  // control/approved-addresses.txt decides which mail addresses every push to a private repository may carry (row 1.754).
  'gorfednet/ops': ['control/claude-home/', 'control/ship-bot-patches/', 'control/phases.json', 'control/branch-deletes.json', 'control/approved-addresses.txt', 'hosts/', 'infra/', 'scripts/', 'inventory-patches/', 'credentials.json', 'rotations.json', 'crawler-policy.json', 'cta-sites.json'],
}

export function touchesControlPlane(path, slug = '') {
  const p = path.replace(/^\.?\//, '').toLowerCase()
  const prefixes = [...CONTROL_PLANE_PATHS, ...(REPO_EXTRA[slug.toLowerCase()] ?? [])].map((x) => x.toLowerCase())
  if (prefixes.some((x) => (x.endsWith('/') ? p.startsWith(x) || p === x.slice(0, -1) : p === x))) return true
  const base = p.split('/').pop()
  return CONTROL_PLANE_BASENAMES.some((b) => b.toLowerCase() === base)
}

/**
 * Which changed files are control-plane paths. Each entry is a pulls/files
 * item; a rename counts by both its old and new name, so moving a gate out of
 * `scripts/gates/` is caught too. An entry without a filename is a shape the
 * bot cannot judge, so it is returned as a hit (fail closed).
 */
export function controlPlaneFiles(files, slug = '') {
  if (!Array.isArray(files)) return ['(file list unreadable)']
  const hits = []
  for (const f of files) {
    const names = [f?.filename, f?.previous_filename].filter((n) => typeof n === 'string' && n)
    if (!names.length) hits.push('(entry with no filename)')
    for (const n of names) if (touchesControlPlane(n, slug)) hits.push(n)
  }
  return [...new Set(hits)]
}

/** Every line under `## Next` up to the next heading, blank lines dropped. */
export function nextSectionLines(body) {
  const lines = String(body ?? '').split(/\r?\n/)
  const start = lines.findIndex((l) => /^##\s+Next\s*$/i.test(l.trim()))
  if (start < 0) return []
  const out = []
  for (const line of lines.slice(start + 1)) {
    if (/^##?\s/.test(line)) break
    if (line.trim()) out.push(line)
  }
  return out
}

/** The `- [ ]` items under `## Next`, in order. */
export const uncheckedNextItems = (body) =>
  nextSectionLines(body)
    .map((l) => /^\s*[-*]\s+\[ \]\s+(.*\S)/.exec(l)?.[1])
    .filter(Boolean)

/** The text of the first `- [ ]` line under `## Next`, or null when there is no such section or line. */
export const firstNextItem = (body) => uncheckedNextItems(body)[0] ?? null

/** Any line under `## Next` that is not a done item and hands the decision to a person: the bot refuses the whole draft. Prose counts, a `- [x]` does not. */
const WAIT_WORDS = /\b(do not|don[’']?t|dont|wait|hold|owner|needs? (a )?decision|decision needed|decide)\b/i

/**
 * Why this draft is the bot's to mark ready, or why it is refused.
 * `{claim}` names the line that took it; `{refused}` names the line that
 * stopped it; `{}` is a draft the rule does not cover.
 */
export function draftClaim(pr) {
  const waiting = nextSectionLines(pr.body)
    .filter((l) => !/^\s*(?:[-*]|\d+[.)])\s+\[[xX]\]/.test(l))
    .find((l) => WAIT_WORDS.test(l))
  if (waiting) return { refused: `## Next says "${waiting.replace(/^\s*(?:[-*+]|\d+[.)])?\s*(?:\[ \])?\s*/, '').slice(0, 80)}"` }
  const first = uncheckedNextItems(pr.body)[0]
  if (first && isMergeInstruction(first)) return { claim: `## Next says "${first.slice(0, 80)}"` }
  return {}
}

/**
 * Dependabot bumps the bot labels itself (plan row 1.492; assess-1112 D3). Dependabot's own pull_request runs read no
 * Actions secrets, so the Claude reviewer never runs on a bump's head by itself, and until this row nothing asked for it
 * or labelled a clean one: green bumps sat 4 to 15 days (triage 3, 18 December 2026). The owner said on 2 December 2026
 * that a Dependabot pull request passing every gate may merge unattended (ops control/ship-bot-patches
 * 2026-12-02-1-195-dependabot-allowlist.json). The bot asks for the review with a `claude review` comment, which runs the
 * shared reviewer on `issue_comment` from the base branch's workflow, with its narrow tool list (the trigger names the bot's
 * App login), and labels the head only on a clean review. Everything here is pure; the gates and the writes are in bot.mjs.
 */
export const DEPENDABOT_LOGIN = 'dependabot[bot]'

/**
 * Manifests and lockfiles Dependabot edits, by exact basename, plus pip's requirements files by pattern (REQUIREMENTS). A bump that changes anything else (a workflow, a Dockerfile,
 * a source file someone pushed onto the branch) is a person's to label. Matching is case-sensitive: fail closed.
 */
export const DEPENDENCY_FILES = new Set([
  'package.json',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'requirements.txt',
  'Pipfile',
  'Pipfile.lock',
  'pyproject.toml',
  'poetry.lock',
  'uv.lock',
  'Gemfile',
  'Gemfile.lock',
  'Cargo.toml',
  'Cargo.lock',
  'go.mod',
  'go.sum',
  'composer.json',
  'composer.lock',
  'bun.lock',
  'Podfile',
  'Podfile.lock',
])
/** Pip's requirements files: requirements.txt and requirements-<name>.txt or .in, which Dependabot also edits. */
const REQUIREMENTS = /^requirements(?:[-_.][\w.-]+)?\.(?:txt|in)$/
export const isDependencyFile = (path) => {
  if (typeof path !== 'string') return false
  const base = path.split('/').pop()
  return DEPENDENCY_FILES.has(base) || REQUIREMENTS.test(base)
}
/** The committer GitHub names on the commits it creates and signs for Dependabot (read from a live bump, 18 December 2026). */
export const GITHUB_COMMITTER = 'web-flow'

/**
 * How many asks for a review of one bump head count before the bot slows to once a day, how long it waits between asks until
 * then, and how many days after the first ask it stops (plan row 1.797).
 */
export const BUMP_REVIEW_ASKS = 3
export const BUMP_REVIEW_RETRY_MINUTES = 60
export const BUMP_REVIEW_DAYS = 7
const DAY_MINUTES = 24 * 60

/**
 * Cheap filters on an open Dependabot pull request without `ready-to-merge`. Returns why it isn't the bot's to label, or null.
 * A bump with the label is on the merge path like any other; one a person labelled stays theirs.
 */
export function bumpIneligibleReason(pr, repo, defaultBranch, readyLabel, allowedAuthors) {
  const labels = (pr.labels ?? []).map((l) => l.name)
  if (pr.state && pr.state !== 'open') return 'not open'
  if (pr.draft) return 'a draft'
  if (pr.user?.login !== DEPENDABOT_LOGIN) return 'not opened by Dependabot'
  if (repo.dependabotReady === false) return 'dependabotReady is off for this repo'
  // The merge path takes only allowlisted authors: a label it would ignore helps nobody (ops patch 1.195 adds the login).
  if (!(allowedAuthors ?? []).includes(DEPENDABOT_LOGIN)) return `${DEPENDABOT_LOGIN} is not in allowedAuthors`
  if (!repo.claudeReview) return 'the repo has no Claude reviewer, and a bump is labelled only on a clean review'
  // A row that tags a release from a merge takes its sentence from the title or a Release: line a person writes (lib/release.mjs).
  if (repo.release) return 'the repo tags a release on merge, whose sentence a person writes'
  if (labels.includes(HOLD_LABEL)) return `labelled ${HOLD_LABEL}`
  if (labels.includes(readyLabel)) return `already labelled ${readyLabel}`
  if (!defaultBranch || pr.base?.ref !== defaultBranch) return `base ${pr.base?.ref} is not the default branch ${defaultBranch}`
  if ((pr.head?.repo?.full_name ?? '').toLowerCase() !== String(repo.slug).toLowerCase()) return 'head is in another repository (fork)'
  if (!pr.head?.sha) return 'no head sha'
  return null
}

/**
 * Is this head still nothing but Dependabot's bump? Every changed file (old and new name) is a dependency manifest or
 * lockfile and no control-plane path, the file list is whole, and every commit is Dependabot's, committed and signed by GitHub,
 * not a merge, with the last one at the head. Returns why not, or null. Anything unreadable is a reason (fail closed).
 */
export function bumpContentProblem({ files, commits, sha, slug, changedFiles }) {
  if (!Array.isArray(files)) return 'the file list could not be read'
  if (files.length === 0) return 'the file list is empty'
  if (!Number.isInteger(changedFiles)) return 'GitHub gave no changed-file count to check the list against'
  if (changedFiles !== files.length) return `GitHub listed ${files.length} of ${changedFiles} changed files`
  for (const f of files) {
    const names = [f?.filename, f?.previous_filename].filter((n) => typeof n === 'string' && n)
    if (names.length === 0) return 'a changed file has no name'
    for (const n of names) {
      if (touchesControlPlane(n, slug)) return `it changes a control-plane path (${n})`
      if (!isDependencyFile(n)) return `it changes ${n}, which is not a dependency manifest or lockfile`
    }
  }
  if (!Array.isArray(commits)) return 'the commit list could not be read'
  if (commits.length === 0) return 'the commit list is empty'
  for (const c of commits) {
    const id = String(c?.sha ?? '?').slice(0, 7)
    if (c?.author?.login !== DEPENDABOT_LOGIN) return `commit ${id} is by ${c?.author?.login ?? 'an unknown author'}, not Dependabot`
    if (c?.commit?.verification?.verified !== true) return `commit ${id} has no verified signature`
    // The signature is the committer's: GitHub signs as web-flow the commits it makes for Dependabot. An amend or rebase by
    // a person keeps Dependabot as author and signs as them.
    if (c?.committer?.login !== GITHUB_COMMITTER) return `commit ${id} was committed by ${c?.committer?.login ?? 'an unknown committer'}, not by GitHub for Dependabot`
    if (!Array.isArray(c?.parents) || c.parents.length !== 1) return `commit ${id} is a merge commit`
  }
  if (commits.at(-1)?.sha !== sha) return 'the commit list does not end at the head'
  return null
}

/**
 * Which review request, if any, the bot posts on this bump head now. `asked` is the head's posted-comment record (key to the
 * ISO time it was posted). The first ask goes at once. A review run can fail before its verdict (a GitHub 503 left five bumps
 * unreviewed on 18 December 2026), so it asks again BUMP_REVIEW_RETRY_MINUTES after the one before, until BUMP_REVIEW_ASKS asks
 * count. An ask whose run ended before the model ran doesn't count (plan row 1.797: the plan's limit was out overnight and used
 * up all three). `ran` says which did, by ask key; `{ judge }` names the asks the caller must read first. After that, or a day
 * after the first ask whatever counted, it asks once a day, and BUMP_REVIEW_DAYS after the first ask it stops and a person
 * looks: `{ exhausted: <asks made> }`. A time it can't read counts as now.
 */
export function nextBumpReviewAsk(asked, nowMs, ran = {}) {
  const keys = []
  while (asked?.[`bump-review-request-${keys.length + 1}`]) keys.push(`bump-review-request-${keys.length + 1}`)
  const key = `bump-review-request-${keys.length + 1}`
  if (keys.length === 0) return { key }
  const minutesSince = (k) => {
    const at = Date.parse(asked[k])
    return Number.isFinite(at) ? (nowMs - at) / 60000 : 0
  }
  const last = minutesSince(keys.at(-1))
  if (last < BUMP_REVIEW_RETRY_MINUTES) return { wait: Math.ceil(BUMP_REVIEW_RETRY_MINUTES - last) }
  // Fewer than three asks made can't be three that count, so nothing is read. A head held back for a week still gets its three.
  if (keys.length < BUMP_REVIEW_ASKS) return { key }
  const first = minutesSince(keys[0])
  const left = BUMP_REVIEW_DAYS * DAY_MINUTES - first
  if (left <= 0) return { exhausted: keys.length }
  if (first < DAY_MINUTES) {
    const judge = keys.filter((k) => typeof ran?.[k] !== 'boolean')
    if (judge.length > 0) return { judge }
    if (keys.filter((k) => ran[k]).length < BUMP_REVIEW_ASKS) return { key }
  }
  return last >= DAY_MINUTES ? { key } : { wait: Math.ceil(Math.min(DAY_MINUTES - last, left)) }
}

/** One `claude-review-usage` line of the shared reviewer's log (claude-review.yml, "Record the review's token counts"), after the runner's timestamp. */
const USAGE_LINE = /^(?:\d{4}-\d\d-\d\dT[\d:.]+Z )?claude-review-usage pr=(\d+) head=([0-9a-f]{40}) model=\S+ input=(\d+) cache_read=(\d+) cache_write=(\d+) output=(\d+) turns=\d+ cost_usd=[\d.]+ ok=([01])\s*$/

/**
 * What a review job's log says of its run: which pull request and head it read, and whether the model ran. `ran` is false only
 * when the run ended in an error (`ok=0`) with no token of any kind, for every model named. Null when the log doesn't say: no
 * usage line, one that doesn't parse, or lines for two heads. A caller counts that as a review that ran (fail closed).
 */
export function reviewRunUsage(log) {
  const lines = String(log ?? '').split('\n').map((l) => USAGE_LINE.exec(l)).filter(Boolean)
  if (lines.length === 0) return null
  const [, pr, head] = lines[0]
  if (lines.some((m) => m[1] !== pr || m[2] !== head)) return null
  return { pr: Number(pr), head, ran: lines.some((m) => m[7] === '1' || m.slice(3, 7).some((n) => Number(n) > 0)) }
}
