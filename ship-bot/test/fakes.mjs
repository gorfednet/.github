/**
 * Fakes for the ship bot's tests: a GitHub client, a command runner and a
 * scenario builder. Nothing here talks to a network or starts a process.
 */
import '../../scripts/lib/tempDir.mjs'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { runOnce } from '../lib/bot.mjs'
import { normalizeConfig } from '../lib/config.mjs'
import { StateStore } from '../lib/state.mjs'

// Belt and braces: any accidental real API call fails the test loudly.
globalThis.fetch = async () => {
  throw new Error('network access is forbidden in ship-bot tests')
}

export const SLUG = 'gorfednet/site'
export const HEAD = 'a'.repeat(40)
export const MERGE = 'b'.repeat(40)
export const PARENT = 'c'.repeat(40)
/** A fake OAuth-shaped token, assembled so the repository holds no token-shaped literal. */
export const TOKEN = ['gh', 'o_', 'FAKEtoken1234567890abcdefghijkl'].join('')
export const ENV_SECRET = 'nas-password-that-must-not-leak'

export function makePr(overrides = {}) {
  const number = overrides.number ?? 7
  return {
    number,
    title: 'Fix the thing',
    state: 'open',
    draft: false,
    labels: [{ name: 'ready-to-merge' }],
    user: { login: 'gorfednet' },
    base: { ref: 'main' },
    head: { sha: HEAD, repo: { full_name: SLUG } },
    mergeable: true,
    mergeable_state: 'clean',
    ...overrides,
  }
}

/** Green check runs that started at the scenario's default "now". */
export const greenRuns = (names = ['check / check'], startedAt = '2026-10-09T12:00:00Z') =>
  names.map((name) => ({ name, status: 'completed', conclusion: 'success', started_at: startedAt }))

export class FakeGitHub {
  constructor({ pulls = [makePr()], pullsBySlug = undefined, runs = greenRuns(), runsBySha = undefined, statuses = [], reviews = [], comments = [], events = [], threads = [], files = [], commits = undefined, mergedPulls = [], mergedPullsBySlug = undefined, workflowRuns = [] } = {}) {
    this.pulls = pulls
    /** Optional: a separate list of pull requests per repository. */
    this.pullsBySlug = pullsBySlug
    this.runs = runs
    /** Workflow runs on the head (id, workflow_id, event, head_sha, status, conclusion), for superseded cancels. */
    this.workflowRuns = workflowRuns
    /** Optional: check runs per head sha (falls back to `runs`). --validate reads several heads. */
    this.runsBySha = runsBySha
    /** Merged pull requests, newest first, for --validate. */
    this.mergedPulls = mergedPulls
    this.mergedPullsBySlug = mergedPullsBySlug
    this.statuses = statuses
    this.reviews = reviews
    this.comments = comments
    this.events = events
    this.threads = threads
    this.files = files
    /** A pull request's commits (listPullCommits); unset, one verified Dependabot commit at the pull request's head. */
    this.commits = commits
    this.calls = []
    this.writes = []
    /** Tag names the repository already has, for a release repo's version check. */
    this.tags = []
    this.mergeResult = () => ({ merged: true, sha: MERGE })
    /** Each repository's default-branch head, for a hotfix's check; PARENT unless a test sets it. */
    this.branchSha = PARENT
    /** GitHub's compare status of main...head for a release; 'ahead' unless a test sets it. */
    this.compare = 'ahead'
    /** Compare statuses by `base...head`, for --record-deployed; a pair not listed falls back to `compare` against main. */
    this.compares = {}
    /** Changed paths by `base...head`, for compareFiles (--record-deployed on a pausedIfChanged row); null means GitHub's list is partial, an Error is thrown. */
    this.compareFileLists = {}
    /** When set, addLabels and removeLabel also record a labeled or unlabeled issue event by this actor (row 1.492). */
    this.labelActor = null
    /** Called on each getPull; lets a test move the head between reads. */
    this.onGetPull = null
  }

  pullsFor(slug) {
    return this.pullsBySlug?.[slug] ?? this.pulls
  }

  log(name, ...args) {
    this.calls.push({ name, args })
  }

  async getRepo(slug) {
    this.log('getRepo', slug)
    return { default_branch: 'main' }
  }

  async listOpenPulls(slug) {
    this.log('listOpenPulls', slug)
    return this.pullsFor(slug).filter((p) => p.state === 'open').map((p) => structuredClone(p))
  }

  async getPull(slug, n) {
    this.log('getPull', slug, n)
    const pr = this.pullsFor(slug).find((p) => p.number === n)
    this.onGetPull?.(pr, this.calls.filter((c) => c.name === 'getPull').length)
    return structuredClone(pr)
  }

  async listPullFiles(slug, n) {
    this.log('listPullFiles', slug, n)
    return this.files.map((f) => (typeof f === 'string' ? { filename: f } : f))
  }

  async listPullCommits(slug, n) {
    this.log('listPullCommits', slug, n)
    if (this.commits) return structuredClone(this.commits)
    const pr = this.pullsFor(slug).find((p) => p.number === n)
    return [{ sha: pr.head.sha, author: { login: 'dependabot[bot]' }, committer: { login: 'web-flow' }, parents: [{ sha: PARENT }], commit: { verification: { verified: true } } }]
  }

  async listCheckRuns(slug, sha) {
    this.log('listCheckRuns', slug, sha)
    return structuredClone(this.runsBySha?.[sha] ?? this.runs)
  }

  async listWorkflowRuns(slug, sha) {
    this.log('listWorkflowRuns', slug, sha)
    return structuredClone(this.workflowRunsBySha?.[sha] ?? this.workflowRuns ?? [])
  }

  async getBranchSha(slug, branch) {
    this.log('getBranchSha', slug, branch)
    if (branch !== 'main') throw new Error(`the fake has only main, not ${branch}`)
    if (this.branchSha instanceof Error) throw this.branchSha
    return this.branchSha
  }

  async compareStatus(slug, base, head) {
    this.log('compareStatus', slug, base, head)
    const pair = this.compares[`${base}...${head}`]
    if (pair instanceof Error) throw pair
    if (pair !== undefined) return pair
    if (base !== 'main') throw new Error(`the fake compares only against main, not ${base}`)
    return this.compare
  }

  async listRulesets(slug) {
    this.log('listRulesets', slug)
    if (this.rulesets instanceof Error) throw this.rulesets
    return structuredClone(this.rulesets ?? [])
  }

  /** Every file path at a ref (the check of a literal pausedIfChanged list, plan row 1.173); null is a list GitHub cut short. */
  async listTreePaths(slug, ref) {
    this.log('listTreePaths', slug, ref)
    if (this.treePaths instanceof Error) throw this.treePaths
    return this.treePaths ?? null
  }

  async compareFiles(slug, base, head) {
    this.log('compareFiles', slug, base, head)
    const list = this.compareFileLists[`${base}...${head}`]
    if (list instanceof Error) throw list
    if (list === undefined) throw new Error(`the fake has no file list for ${base}...${head}`)
    return list
  }

  async getMergedPullAtHead(slug, branch) {
    this.log('getMergedPullAtHead', slug, branch)
    return this.headPull ? structuredClone(this.headPull) : null
  }

  async listMergedPulls(slug, limit, label, base) {
    this.log('listMergedPulls', slug, ...(label ? [limit, label] : [limit]))
    const all = this.mergedPullsBySlug?.[slug] ?? this.mergedPulls
    const kept = all.filter((p) => (!label || p.labels?.some((l) => l.name === label)) && (!base || !p.base || p.base.ref === base))
    return structuredClone(kept.slice(0, limit))
  }

  async listStatuses(slug, sha) {
    this.log('listStatuses', slug, sha)
    return structuredClone(this.statuses)
  }

  async listReviews(slug, n) {
    this.log('listReviews', slug, n)
    return structuredClone(this.reviews)
  }

  /** `versionFile` is the text at every ref, or a function of the ref; null is a missing file, an Error is thrown. */
  async getFileText(slug, path, ref) {
    this.log('getFileText', slug, path, ref)
    const text = typeof this.versionFile === 'function' ? this.versionFile(ref) : (this.versionFile ?? null)
    if (text instanceof Error) throw text
    return text
  }

  async getWorkflowRun(slug, runId) {
    this.log('getWorkflowRun', slug, runId)
    return structuredClone(this.workflowRun ?? Object.values(this.workflowRunsBySha ?? {}).flat().find((r) => r.id === runId) ?? null)
  }

  async listRunJobs(slug, runId) {
    this.log('listRunJobs', slug, runId)
    return structuredClone(this.runJobsById?.[runId] ?? this.runJobs ?? [])
  }

  /** Comment-started runs created in the window (`this.commentRuns`; an Error is thrown), as GitHub's `created=` filter reads it. */
  async listCommentRuns(slug, fromMs, toMs) {
    this.log('listCommentRuns', slug, fromMs, toMs)
    if (this.commentRuns instanceof Error) throw this.commentRuns
    return structuredClone((this.commentRuns ?? []).filter((r) => Date.parse(r.created_at) >= fromMs && Date.parse(r.created_at) <= toMs))
  }

  /** A job's log text by job id (`this.jobLogs`); an Error, or a job with none, throws. */
  async getJobLog(slug, jobId) {
    this.log('getJobLog', slug, jobId)
    const log = this.jobLogs?.[jobId] ?? new Error(`no log for job ${jobId}`)
    if (log instanceof Error) throw log
    return log
  }

  async listTags(slug) {
    this.log('listTags', slug)
    return [...this.tags]
  }

  async createRelease(slug, rel) {
    this.log('createRelease', slug, rel)
    this.writes.push({ name: 'createRelease', slug, release: rel })
    return { id: 1 }
  }

  async listIssueComments(slug, n) {
    this.log('listIssueComments', slug, n)
    return structuredClone(this.comments.filter((c) => c.pr === n))
  }

  async listIssueEvents(slug, n) {
    this.log('listIssueEvents', slug, n)
    return structuredClone(this.events)
  }

  async listReviewThreads(slug, n) {
    this.log('listReviewThreads', slug, n)
    return structuredClone(this.threads)
  }

  async createComment(slug, n, body) {
    this.log('createComment', slug, n, body)
    this.writes.push({ name: 'createComment', slug, n, body })
    this.comments.push({ pr: n, body, created_at: '2026-10-09T12:00:00Z', user: { login: 'gorfednet' } })
    return { id: this.comments.length }
  }

  async addLabels(slug, n, labels) {
    this.log('addLabels', slug, n, labels)
    this.writes.push({ name: 'addLabels', slug, n, labels })
    const pr = this.pullsFor(slug).find((p) => p.number === n)
    for (const name of labels) if (!pr.labels.some((l) => l.name === name)) pr.labels.push({ name })
    if (this.labelActor) for (const name of labels) this.events.push({ event: 'labeled', label: { name }, actor: this.labelActor })
    return pr.labels
  }

  async removeLabel(slug, n, label) {
    this.log('removeLabel', slug, n, label)
    this.writes.push({ name: 'removeLabel', slug, n, label })
    const pr = this.pullsFor(slug).find((p) => p.number === n)
    pr.labels = pr.labels.filter((l) => l.name !== label)
    if (this.labelActor) this.events.push({ event: 'unlabeled', label: { name: label }, actor: this.labelActor })
    return pr.labels
  }

  /** Annotations per check run id (`this.annotations`); none by default, as on a plain cancel. */
  async listCheckRunAnnotations(slug, checkRunId) {
    this.log('listCheckRunAnnotations', slug, checkRunId)
    return structuredClone(this.annotations?.[checkRunId] ?? [])
  }

  async rerunFailedJobs(slug, runId) {
    this.log('rerunFailedJobs', slug, runId)
    this.writes.push({ name: 'rerunFailedJobs', slug, runId })
    return null
  }

  async markReady(nodeId) {
    this.log('markReady', nodeId)
    this.writes.push({ name: 'markReady', nodeId })
    const pr = Object.values(this.pullsBySlug ?? { x: this.pulls }).flat().find((p) => p.node_id === nodeId)
    if (pr) pr.draft = false
    return true
  }

  async mergePull(slug, n, opts) {
    this.log('mergePull', slug, n, opts)
    this.writes.push({ name: 'mergePull', slug, n, ...opts })
    const result = this.mergeResult(slug, n, opts)
    if (result instanceof Error) throw result
    const pr = this.pullsFor(slug).find((p) => p.number === n)
    if (pr && result.merged) pr.state = 'closed'
    return result
  }

  commentsPosted() {
    return this.writes.filter((w) => w.name === 'createComment')
  }
}

const ok = (stdout = '') => ({ code: 0, stdout, stderr: '', timedOut: false })

/**
 * @param {{handle?: (cmd, runner) => object|undefined, changed?: string[]}} opts
 *   `handle` may return a partial result to override the default for a command.
 */
export function makeRunner({ handle, changed = ['index.html'] } = {}) {
  const runner = {
    calls: [],
    head: null,
    async run(cmd) {
      runner.calls.push(structuredClone(cmd))
      const custom = handle?.(cmd, runner)
      if (custom) return { ...ok(), ...custom }
      if (cmd.kind === 'gate') {
        const script = basename(cmd.args[0])
        if (script.startsWith('assert-checks-started')) return ok('✓ all started')
        if (script.startsWith('check-closing-keywords')) return ok('no closing phrases')
        if (script.startsWith('review-status')) return ok(`#${cmd.args[2]}  clean  Claude reviewed aaaaaaaaa: no findings\n`)
      }
      if (cmd.cmd === 'git' && cmd.args[0] === '-C') {
        const sub = cmd.args[2]
        if (sub === 'checkout') runner.head = cmd.args.at(-1)
        if (sub === 'rev-parse' && cmd.args[3] === 'HEAD') return ok(`${runner.head}\n`)
        if (sub === 'rev-parse' && cmd.args[3].endsWith('^1')) return ok(`${PARENT}\n`)
        if (sub === 'diff' || sub === 'ls-tree') return ok(changed.map((f) => `${f}\0`).join(''))
      }
      return ok()
    },
    ofKind(kind) {
      return runner.calls.filter((c) => c.kind === kind)
    },
    commandLines(kind) {
      return runner.ofKind(kind).map((c) => [c.cmd, ...(c.args ?? [])].join(' '))
    },
  }
  return runner
}

/** A repo entry for tests; override anything. */
export function repoEntry(overrides = {}) {
  // The deploy-mechanics tests deploy on every merge; the release gate (plan row 1.25) has its own tests with deployOn "release".
  const onMerge = (overrides.mode ?? 'deploy') === 'deploy' && overrides.deployOn === undefined ? { deployOn: 'merge', deployOnMergeReason: 'test fixture: deploy mechanics' } : {}
  return {
    slug: SLUG,
    dir: 'site',
    mode: 'deploy',
    // Live by default: a scenario is a live pass unless a test says otherwise.
    live: true,
    claudeReview: false,
    expectedChecks: ['check / check'],
    envFiles: ['.deploy-env'],
    setup: [{ name: 'install', command: ['npm', 'ci'] }],
    deploy: [{ name: 'site', command: ['make', 'deploy'] }],
    ...onMerge,
    ...overrides,
  }
}

/**
 * A temporary home with a source clone holding a .deploy-env, a config, and a
 * `run()` that performs one bot pass with a fresh StateStore read from disk,
 * the way consecutive launchd runs would.
 */
export function scenario({ repos = [repoEntry()], configOverrides = {}, github = new FakeGitHub(), runner = makeRunner(), now = '2026-10-09T12:00:00Z', machine = { load: 1, cores: 10 } } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ship-bot-test-'))
  for (const r of repos) {
    const src = join(home, 'src', r.dir)
    mkdirSync(src, { recursive: true })
    writeFileSync(join(src, '.deploy-env'), `NAS_SSH_USER=dev\nNAS_PASSWORD=${ENV_SECRET}\n`)
    writeFileSync(join(src, '.env'), 'VITE_KEY=another-env-secret-value\n')
    writeFileSync(join(src, 'art-library.js'), '// generated\n')
  }
  const raw = {
    live: true,
    // High enough that the limit never trips unless a test sets its own.
    maxMergesPerPass: 100,
    stateDir: join(home, 'state'),
    workRoot: join(home, 'work'),
    sourceRoot: join(home, 'src'),
    scripts: {
      assertChecksStarted: join(home, 'kit/bin/assert-checks-started.mjs'),
      reviewStatus: join(home, 'bindercurve/scripts/review-status.mjs'),
      checkClosingKeywords: join(home, 'kit/bin/check-closing-keywords.mjs'),
    },
    repos,
    ...configOverrides,
  }
  const config = normalizeConfig(raw, { home })
  const clock = { t: new Date(now), now() { return new Date(this.t) }, advance(minutes) { this.t = new Date(this.t.getTime() + minutes * 60000) } }
  const logs = []
  const s = {
    home,
    config,
    github,
    runner,
    clock,
    logs,
    /** The pauses the bot asked for (lib/bot.mjs settleMergeable), in ms. */
    slept: [],
    /** What the bot reads as this Mac's load; a test may reassign the fields between passes. */
    machine,
    statePath: join(config.stateDir, 'state.json'),
    state() {
      return new StateStore(join(config.stateDir, 'state.json')).load()
    },
    async run(mode = 'live', extra = {}) {
      const stateStore = new StateStore(join(config.stateDir, 'state.json'), { persist: mode === 'live' }).load()
      return runOnce({
        config,
        mode,
        github,
        runner,
        clock,
        stateStore,
        token: TOKEN,
        baseEnv: { PATH: '/usr/bin:/bin', HOME: home },
        nodePath: '/fake/node',
        machineLoad: () => ({ ...s.machine }),
        log: (level, text) => logs.push(`${level} ${text}`),
        // No real pause in tests: each mergeability re-read's pause is recorded instead.
        sleep: async (ms) => {
          s.slept.push(ms)
        },
        ...extra,
      })
    },
  }
  return s
}

/**
 * Verdict comments for a PR reviewed past the round cap whose third head was clean, so rule 1.350's 3-head stop (row 1.373)
 * doesn't apply: tests of the relief round read the review gate alone. The last head is HEAD.
 */
export function pastCapVerdicts(pr = 7) {
  const v = (head, findings, blocking, i) => ({ pr, user: { login: 'github-actions[bot]' }, created_at: `2026-12-06T0${i}:00:00Z`, body: `<!-- claude-review head=${head} findings=${findings} blocking=${blocking} -->` })
  return [v('1'.repeat(40), 1, 1, 1), v('2'.repeat(40), 1, 1, 2), v('3'.repeat(40), 0, 0, 3), v('4'.repeat(40), 1, 0, 4), v(HEAD, 1, 0, 5)]
}
