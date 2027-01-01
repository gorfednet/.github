/**
 * One pass of the ship bot over every configured repository.
 *
 * Everything with side effects arrives as a dependency (GitHub client, command
 * runner, clock, state, filesystem), so the tests drive this exact code with
 * fakes. In a dry run both the GitHub client and the runner are wrapped so a
 * write or a non-gate command throws, whatever the logic below decides.
 */
import { createHash } from 'node:crypto'
import * as nodeFs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { runAutoPatch } from './auto-patch.mjs'
import { Board } from './board.mjs'
import { HOLD_LABEL, READY_LABEL } from './config.mjs'
import { claimTurn, endTurn, readTurn, takeTurn } from './gate-turn.mjs'
import { diagnosisJob, jobsDir, stallJob, writeJobOnce } from './herdr-jobs.mjs'
import { DeployLog, deployHostAnswers, deployMerged, envSecrets, pagesSecrets, pauseReason, pausingFiles, preflight, realFs, selectSteps } from './deploy.mjs'
import { BUMP_REVIEW_DAYS, DEPENDABOT_LOGIN, bumpContentProblem, bumpIneligibleReason, controlPlaneFiles, draftClaim, draftIneligibleReason, nextBumpReviewAsk, reviewRunUsage } from './drafts.mjs'
import { CONFLICTED, DOCS_KEY, MAX_RERUNS_PER_HEAD, TIMEOUT_ANNOTATION, evaluatePull, extraBase, ineligibleReason, notDocsReason, sizeBudgetBlock, unmergeableReason } from './gates.mjs'
import { RateLimitError, guardWrites } from './github.mjs'
import { HOTFIX_LABEL, RELEASE_LABEL, planDeploy } from './deploy-plan.mjs'
import { isTagRunOf, planVersionFileTag, readTagDeploy } from './release.mjs'
import { Redactor, publicNames } from './redact.mjs'
import { guardCommands, succeeded } from './runner.mjs'
import { GATES_REPO, advanceGatesWorktree, ownInstallFreshness, toolWorktreeFor } from './gates-worktree.mjs'
import { STATE_VERSION, StateStore } from './state.mjs'
import { BASELINE_SAMPLES, DEFER_NOTIFY_AT, OFF_FILE, acquireInstallLock, backoffPasses, baselineOf, buildVersion, commitVersion, currentVersion, discardVersion, finishRollBack, installLockPath, isOff, pruneVersions, queueNotice, readMarker, refuse, rollBack, swapForProbation, writeMarker } from './install.mjs'

const NEEDS_FIX_LABEL = 'needs-fix'
const short = (sha) => String(sha ?? '').slice(0, 7)
const marker = (key, sha) => `<!-- ship-bot:${key}:${sha} -->`

/** Which configured repos a list of `--repo` names selects. An unmatched name is an error. */
export function selectRepos(repos, names) {
  if (!names || names.length === 0) return repos
  const picked = []
  for (const name of names) {
    const n = name.toLowerCase()
    const match = repos.find((r) => [r.name, r.slug, r.dir].some((v) => v.toLowerCase() === n))
    if (!match) throw new Error(`--repo ${name}: no configured repository by that name`)
    if (!picked.includes(match)) picked.push(match)
  }
  return picked
}

function escapeAppleScript(text) {
  return String(text).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]+/g, ' ')
}

export async function runOnce(deps) {
  const { config, mode, clock, stateStore, token, log = () => {} } = deps
  const dry = mode !== 'live'
  if (!dry && config.live !== true) throw new Error('live mode refused: the config does not say "live": true')

  const gitAuth = Buffer.from(`x-access-token:${token}`).toString('base64')
  // A repo's own name is never a secret, whatever env file repeats it.
  const redactor = new Redactor([token, gitAuth], { publicNames: publicNames(config.repos) })
  // The Pages token site-deploy.sh hands to wrangler: masked everywhere from the first line of the pass.
  redactor.add(pagesSecrets(config.stateDir, deps.fsx ?? realFs, deps.pagesFiles))
  // The board (lib/board.mjs) listens to reads and log lines the pass makes anyway. It decides nothing.
  const board = deps.board ?? new Board()
  const github = board.tap(deps.github)
  const ctx = {
    config,
    board,
    /** The client before any dry-run guard, for a repo context that adds its own. */
    rawGithub: github,
    dry,
    clock,
    token,
    gitAuth,
    redactor,
    github: dry ? guardWrites(github) : github,
    runner: dry ? guardCommands(deps.runner) : deps.runner,
    state: stateStore,
    fsx: deps.fsx ?? realFs,
    nodePath: deps.nodePath ?? process.execPath,
    baseEnv: deps.baseEnv ?? {},
    fetchImpl: deps.fetchImpl ?? globalThis.fetch,
    /** The pause before a mergeability re-read (settleMergeable). Tests pass their own. */
    sleep: deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    /** `slug#n` to `unanswered` or `conflict`, for each pull request whose read right before the merge said so this pass. */
    lateAnswer: new Map(),
    /** This Mac's 1-minute load average and core count, for rows marked needsHeadroom. */
    machineLoad: deps.machineLoad ?? (() => ({ load: os.loadavg()[0], cores: os.availableParallelism?.() ?? os.cpus().length })),
    /** cache.mjs ReadCache: gate script answers reused across passes. Optional. */
    readCache: deps.readCache ?? null,
    /** Who the pass calls GitHub as; a quota pause is that identity's only. */
    authAs: deps.authAs ?? 'default',
    gateStats: { ran: 0, cached: 0 },
    decisions: [],
    /** Shared across repo contexts: merges decided this pass (live: attempted; dry: "would merge"), against maxMergesPerPass. */
    pass: { merges: 0 },
    /** Self-install (lib/install.mjs): the bot home behind the version link, the live config's path, and the effects. Null when run from a checkout. */
    selfInstall: deps.selfInstall?.home ? { fs: nodeFs, lock: acquireInstallLock, ...deps.selfInstall } : null,
    say(level, text) {
      const line = redactor.apply(text)
      this.decisions.push({ level, text: line })
      board.heard(level, line)
      log(level, line)
    },
  }

  /**
   * What the pass came to, for the caller (ship-bot.mjs): the repos that
   * stopped on an unexpected error, whether a quota pause cut it short, how
   * fresh the install read, and whether this pass swapped a new version in.
   */
  const summary = Object.assign(deps.summary ?? {}, { repoErrors: [], quota: false, complete: false, freshness: undefined, swapped: false })
  const repos = selectRepos(config.repos, deps.repoNames)
  recoverInterruptedDeploys(ctx, config.repos)
  await flushSelfInstallNotices(ctx)
  if (quotaPaused(ctx)) {
    summary.quota = true
    stateStore.save()
    return ctx.decisions
  }
  // Run from a checkout (no installed copy) there is nothing to be behind.
  ctx.ownInstall = { state: 'current' }
  try {
    if (deps.installedSha) ctx.ownInstall = await checkOwnInstall(ctx, deps.installedSha)
    summary.freshness = ctx.ownInstall.state
    // What it is stale against: a version on probation is judged on its own commit, not a newer one.
    summary.latest = ctx.ownInstall.latest
    if (deps.installedSha && (await selfInstall(ctx, deps.installedSha))) {
      // The pass ends before any repo: no pass mixes this version's code with the new one's gate scripts.
      summary.swapped = true
      stateStore.save()
      return ctx.decisions
    }
  } catch (cause) {
    if (!(cause instanceof RateLimitError)) throw cause
    summary.quota = true
    await quotaLow(ctx, cause)
    stateStore.save()
    return ctx.decisions
  }
  if (ctx.noticesQueued) await flushSelfInstallNotices(ctx)
  let limited = null
  for (const repo of repos) {
    if (repo.mode === 'off') {
      ctx.say('info', `${repo.slug}: mode off, not looked at`)
      continue
    }
    try {
      await processRepo(repoContext(ctx, repo, deps), repo)
    } catch (cause) {
      if (cause instanceof RateLimitError) {
        limited = cause
        break
      }
      ctx.say('error', `${repo.slug}: stopped on an unexpected error: ${cause.message}`)
      summary.repoErrors.push(repo.slug)
    }
    stateStore.save()
  }
  if (limited) {
    summary.quota = true
    await quotaLow(ctx, limited)
  } else delete stateStore.data.rateLimits?.[ctx.authAs]
  // The baseline a self-install compares a new version against: only a live pass over every repo is one.
  summary.complete = !limited && !(deps.repoNames?.length > 0)
  if (!dry && summary.complete) recordPassErrors(stateStore.data, summary.repoErrors)
  sayUsage(ctx)
  stateStore.save()
  // A pass cut by the quota floor saw only some repositories: it hands back no board, so the last whole one stays.
  // Building it must not fail a pass that has already done its work.
  if (!limited) {
    try {
      summary.board = board.snapshot(repos.map((r) => r.slug), (text) => redactor.apply(text))
    } catch (cause) {
      ctx.say('warn', `could not build the board: ${String(cause.message).split('\n')[0].slice(0, 300)}`)
    }
  }
  if (!dry && summary.complete) await autoPatch(ctx, deps)
  return ctx.decisions
}

/**
 * The last step of a full live pass (plan row 1.624): apply the merged config patches that only add. The config's path
 * comes with the version link, so a copy run from a checkout applies nothing. An error is one warning: the pass has done its work.
 */
async function autoPatch(ctx, deps) {
  if (!ctx.selfInstall?.configPath) return
  try {
    await runAutoPatch({
      config: ctx.config,
      configPath: ctx.selfInstall.configPath,
      state: ctx.state,
      // The untapped client: the board is built, and nothing here writes to GitHub.
      github: guardWrites(deps.github),
      git: (args) => ctx.runner.run({ kind: 'git-read', cmd: 'git', args, env: ctx.baseEnv, timeoutMs: 15_000 }),
      selectRepos,
      installCurrent: ctx.ownInstall.state === 'current',
      say: (level, text) => ctx.say(level, text),
      // The queue flushSelfInstallNotices retries until the phone has it. The caller saves the state.
      queue: (text) => {
        const memo = (ctx.state.data.ownInstall ??= {})
        ;(memo.notify ??= []).push({ text, at: ctx.clock.now().toISOString() })
        ctx.noticesQueued = true
      },
    })
    if (ctx.noticesQueued) await flushSelfInstallNotices(ctx)
  } catch (cause) {
    ctx.say('warn', `config patches: stopped on an unexpected error: ${String(cause.message).split('\n')[0].slice(0, 300)}`)
  }
}

/**
 * Keep the repo errors of the last BASELINE_SAMPLES complete live passes, and
 * the baseline read from them (`lastPassErrors`): the repos that stopped on an
 * error in every one. One transient error in the old version's last pass is
 * then no excuse for the new one. One clean pass among the samples takes a
 * repo out of the baseline, until it has stopped in every sample again. A
 * state file from before the samples seeds them with the baseline it has.
 */
function recordPassErrors(data, repoErrors) {
  const before = Array.isArray(data.passErrorSamples) ? data.passErrorSamples : Array.isArray(data.lastPassErrors) ? [data.lastPassErrors] : []
  data.passErrorSamples = [...before.filter(Array.isArray), [...repoErrors]].slice(-BASELINE_SAMPLES)
  data.lastPassErrors = baselineOf(data.passErrorSamples)
}

/** A time as the owner reads it: Toronto local, labelled ET. */
export function easternTime(iso) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return 'an unknown time'
  return `${new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d)} ET`
}

/**
 * An earlier pass found the quota (nearly) spent and its reset is still
 * ahead: this pass makes no GitHub call at all. Returns true when paused.
 */
function quotaPaused(ctx) {
  // One record per identity: the App's quota and the owner's (after a failed mint) are separate.
  const rl = ctx.state.data.rateLimits?.[ctx.authAs]
  if (!rl?.resetAt || ctx.clock.now().getTime() >= new Date(rl.resetAt).getTime()) return false
  ctx.say('warn', `GitHub quota low (${rl.remaining} left at ${easternTime(rl.at)}): not calling GitHub until it resets at ${easternTime(rl.resetAt)}`)
  return true
}

/**
 * Stop the pass on a low quota: one log line every time, the owner's phone
 * once per episode (an episode ends at the first pass that finishes without
 * reaching the floor). With no reset time from GitHub, wait 15 minutes.
 */
async function quotaLow(ctx, err) {
  const now = ctx.clock.now()
  const resetAt = err.resetAt && new Date(err.resetAt) > now ? err.resetAt : new Date(now.getTime() + 15 * 60 * 1000).toISOString()
  const all = (ctx.state.data.rateLimits ??= {})
  const first = !all[ctx.authAs]
  const rl = (all[ctx.authAs] = { at: now.toISOString(), remaining: err.remaining, resetAt, notified: all[ctx.authAs]?.notified ?? false })
  const text = `GitHub ${err.resource} quota low: ${err.remaining} left. Ship bot stopped this pass and makes no GitHub call until ${easternTime(resetAt)}.`
  ctx.say('warn', text)
  if (!first && rl.notified) return
  if (ctx.dry) {
    ctx.say('info', `would notify: ${text}`)
    return
  }
  rl.notified = true
  ctx.state.save()
  await notify(ctx, text, true)
}

/** What this pass cost in GitHub calls, one line, so a pass's cost is in the log. */
function sayUsage(ctx) {
  const s = ctx.github.stats ?? { requests: '?', notModified: '?' }
  const core = s.rate?.core
  const quota = core ? `; core quota ${core.remaining} of ${core.limit} left, resets ${easternTime(core.resetAt)}` : ''
  ctx.say('info', `GitHub calls this pass: ${s.requests} (${s.notModified} answered 304, which cost nothing); gate scripts run ${ctx.gateStats.ran}, reused ${ctx.gateStats.cached}${quota}`)
}

/**
 * The context one repository is processed with. In a live pass, a repository
 * whose own `live` is false is observed: the same reads and gate scripts, no
 * merge, no comment, no notification, and nothing it decides reaches the
 * state file (a "would comment" mark saved there would stop the real comment
 * once the repository goes live). Its lines are marked OBSERVE, like a pass
 * whose global live is false. The one exception is tellNotLive: a ready
 * pull request there is told to the owner once, and that record is kept.
 */
function repoContext(ctx, repo, deps) {
  if (ctx.dry || repo.live) return ctx
  const shadow = new StateStore(ctx.state.path, { persist: false })
  shadow.data = structuredClone(ctx.state.data)
  const observed = {
    ...ctx,
    dry: true,
    github: guardWrites(ctx.rawGithub),
    runner: guardCommands(deps.runner),
    state: shadow,
    // Its own counter: an observed repository never merges, so its "would
    // merge" must not use up the pass limit. Otherwise two ready pull requests
    // in not-live repositories listed first would reach maxMergesPerPass on
    // every pass and the live repositories after them would never merge
    // (reviewer finding on #92). The pass limit still applies within it.
    pass: { merges: 0 },
    say(level, text) {
      ctx.say(level, `OBSERVE (repo not live) ${text}`)
    },
    /** The live pass this repository is observed in: its state file and its notifications, for the one thing an observed repository tells the owner (tellNotLive). */
    notLive: ctx,
  }
  return observed
}

/**
 * A deploy that was running when the bot last stopped has an unknown outcome.
 * The repo is blocked rather than deployed over.
 */
function recoverInterruptedDeploys(ctx, repos = []) {
  for (const [slug, rs] of Object.entries(ctx.state.data.repos)) {
    if (!rs.deployInProgress) continue
    const d = rs.deployInProgress
    // A tag deploy records its planned tag before the push (`tag`), so a stop after the push still knows which run to read. The tag may or may not have reached GitHub: watchTagDeploy finds a run, or blocks with "no run" after its grace.
    if (d.tag && d.mergeSha && repos.find((r) => r.slug === slug)?.release?.workflow) {
      if (ctx.dry) {
        ctx.say('warn', `${slug}: a previous run stopped around the push of ${d.tag} (#${d.pr}); a live run would watch its workflow run`)
        continue
      }
      rs.tagDeploy = { pr: d.pr, mergeSha: d.mergeSha, tag: d.tag, pushedAt: ctx.clock.now().toISOString() }
      delete rs.deployInProgress
      ctx.state.forgetPr(slug, d.pr)
      ctx.say('warn', `${slug}: a previous run stopped around the push of ${d.tag} (#${d.pr}); watching for its workflow run`)
      continue
    }
    const reason = `a previous run stopped during ${d.stage} of #${d.pr} (${short(d.sha)}) at ${d.startedAt}; the outcome is unknown`
    if (ctx.dry) {
      ctx.say('warn', `${slug}: ${reason} (live run would block this repo)`)
      continue
    }
    rs.blocked = { reason, at: ctx.clock.now().toISOString(), pr: d.pr, ...(d.mergeSha ? { failedSha: d.mergeSha } : {}) }
    delete rs.deployInProgress
    ctx.say('error', `${slug}: blocked: ${reason}`)
  }
}

/**
 * The quota floor, checked where stopping loses nothing: before a repository
 * and before a pull request, never between a merge and what follows it.
 */
function checkQuota(ctx) {
  const low = ctx.github.lowQuota?.()
  if (low) throw new RateLimitError(low)
}

/** Has this pass decided as many merges as the config allows? */
const passLimitReached = (ctx) => ctx.pass.merges >= ctx.config.maxMergesPerPass

async function processRepo(ctx, repo) {
  if (passLimitReached(ctx)) {
    ctx.say('info', `${repo.slug}: SKIP: pass limit of ${ctx.config.maxMergesPerPass} merge(s) reached; looked at again next pass`)
    return
  }
  const rs = ctx.state.repo(repo.slug)
  // A turn on the test lock with no retry left to use it (the bot stopped mid-retry, or a person recorded the deploy): give it back.
  if (rs.turn && (!rs.hostWait?.retry || rs.hostWait.retry.spent) && !ctx.dry) {
    await giveTurnBack(ctx, repo, rs)
    ctx.state.save()
  }
  if (rs.tagDeploy && (await watchTagDeploy(ctx, repo, rs))) return
  if (rs.blocked) {
    queueDiagnosis(ctx, repo, rs.blocked)
    ctx.say('warn', `${repo.slug}: blocked since ${rs.blocked.at}: ${rs.blocked.reason}. Nothing will merge here until someone runs: ship-bot --unblock ${repo.name}`)
    return
  }
  if (repo.todo.length > 0) {
    if (!ctx.dry) {
      ctx.say('warn', `${repo.slug}: refused: the config still has ${repo.todo.length} unconfirmed TODO(s) for this repo`)
      return
    }
    ctx.say('warn', `${repo.slug}: a live run would refuse this repo until its ${repo.todo.length} TODO(s) are confirmed and removed`)
  }

  checkQuota(ctx)
  const info = await ctx.github.getRepo(repo.slug)
  const defaultBranch = info?.default_branch
  if (!defaultBranch) throw new Error('GitHub did not report a default branch')
  // After the read above on purpose: a Mac that cannot reach GitHub stops there and never asks the host (waitedSince).
  if (rs.hostWait) return void (await resumeHostWait(ctx, repo, rs))
  // A release or hotfix goes first (plan row 1.25): its head must contain main, so a plain merge ahead of it would force a new gate and smoke.
  const deploysFirst = (p) => ((p.labels ?? []).some((l) => [RELEASE_LABEL, HOTFIX_LABEL].includes(String(l.name).toLowerCase())) ? 0 : 1)
  const pulls = [...(await ctx.github.listOpenPulls(repo.slug))].sort((a, b) => deploysFirst(a) - deploysFirst(b) || a.number - b.number)
  forgetNotLiveTold(ctx, repo, pulls)

  for (const listed of pulls) {
    // A person who took the bot's label off has taken the pull request back:
    // any label they add later is their own sign-off (round 9 on #119).
    const labels = (listed.labels ?? []).map((l) => l.name)
    if (!labels.includes(READY_LABEL) && ctx.state.data.prs[`${repo.slug}#${listed.number}`]?.botLabelled) {
      const prState = ctx.state.pr(repo.slug, listed.number)
      delete prState.botLabelled
      // Remembered, so the comment marker below does not make it the bot's again.
      prState.takenBack = true
      ctx.state.save()
      ctx.say('debug', `${repo.slug}#${listed.number}: ${READY_LABEL} the bot added is gone; the pull request is a person's again`)
    }
    if (listed.draft) {
      await processDraft(ctx, repo, listed, defaultBranch)
      continue
    }
    // A Dependabot bump with no label yet (plan row 1.492): the bot asks for its review and labels it on a clean one.
    if (listed.user?.login === DEPENDABOT_LOGIN && !labels.includes(READY_LABEL)) {
      await dropStaleNeedsFix(ctx, repo, listed, `no ${READY_LABEL} label`)
      await processBump(ctx, repo, listed, defaultBranch)
      continue
    }
    const skip = ineligibleReason(listed, repo, defaultBranch, ctx.config.allowedAuthors)
    if (skip) {
      // A control-plane pull request the bot took out of draft for its review, still unlabelled: the board row says whose move it is.
      const readied = skip === `no ${READY_LABEL} label` && ctx.state.data.prs[`${repo.slug}#${listed.number}`]?.readiedForReview
      ctx.say('debug', `${repo.slug}#${listed.number}: ${readied ? `ignored (no ${READY_LABEL} label): the bot marked this control-plane pull request ready for its Claude review and adds no label. A person labels it after reading the diff and a clean review` : `ignored (${skip})`}`)
      await dropStaleNeedsFix(ctx, repo, listed, skip)
      continue
    }
    checkQuota(ctx)
    const pr = await settleMergeable(ctx, repo, await ctx.github.getPull(repo.slug, listed.number), defaultBranch)
    const skip2 = ineligibleReason(pr, repo, defaultBranch, ctx.config.allowedAuthors) ?? unmergeableReason(pr, repo.slug)
    // A labelled, eligible pull request: whether GitHub answered on mergeability (trackMergeable). An answer clears the
    // hour; an answer this pass that the re-read before the merge loses again does not (processPull marks it).
    const eligible = !ineligibleReason(pr, repo, defaultBranch, ctx.config.allowedAuthors)
    if (eligible && skip2) trackMergeable(ctx, repo, pr, skip2 === CONFLICTED ? 'conflict' : 'unanswered')
    if (skip2) {
      // Only unmergeableReason answers CONFLICTED, and it is asked only once the full read is eligible: labelled, no hold, not a draft.
      if (skip2 === CONFLICTED) sayConflicted(ctx, repo, pr)
      else if (NOT_COMPUTED.test(skip2)) await sayNotComputed(ctx, repo, pr, skip2)
      else ctx.say('debug', `${repo.slug}#${pr.number}: ignored (${skip2})`)
      // GitHub's "not computed yet" after a push is transient: keep the label rather than flap it.
      if (!/not computed yet/.test(skip2)) await dropStaleNeedsFix(ctx, repo, pr, skip2)
      continue
    }
    // The first read answered that it merges: GitHub's last answer is no longer a conflict, whatever the read before the merge finds.
    forgetConflict(ctx, repo, pr)
    const acted = await processPull(ctx, repo, pr, defaultBranch)
    if (!ctx.lateAnswer.has(`${repo.slug}#${pr.number}`)) trackMergeable(ctx, repo, pr, 'answered')
    // One merge per repo per run: the next run re-reads everything fresh.
    if (acted) return
  }
}

/** How long a merge waits for its deploy host, over the whole wait, before the repository is blocked (plan row 3.32). */
export const HOST_WAIT_MS = 15 * 60_000

/** How many times a waiting deploy starts again. Each can be a full setup, so a host that comes and goes ends in a block. */
export const HOST_WAIT_TRIES = 3

/**
 * What the time since the last look adds to a wait. The 15 minutes measure the host, so they run only while the bot is
 * there to see it: a gap longer than HOST_LOOK_GAP_MS (this Mac asleep, off the network or restarting, or a long pass) adds
 * HOST_AWAY_MS, whatever its length. Not zero, so a wait always ends.
 */
const HOST_LOOK_GAP_MS = 5 * 60_000
const HOST_AWAY_MS = 60_000
const waitedSince = (lookedAt, now) => {
  const gap = now - new Date(lookedAt)
  return gap >= 0 && gap <= HOST_LOOK_GAP_MS ? gap : HOST_AWAY_MS
}

/** Why a row marked needsHeadroom has to wait for a quieter Mac, or null. Unreadable numbers wait too. */
function lacksHeadroom(ctx, repo) {
  if (!repo.needsHeadroom) return null
  const { load, cores } = ctx.machineLoad()
  if (![load, cores].every((n) => Number.isFinite(n) && n > 0)) return `the load (${load}) or core count (${cores}) could not be read`
  return load > cores ? `the 1-minute load ${load.toFixed(2)} is above ${cores} cores` : null
}

/** How long a failed setup waits in line for its second try, counted as `waitedSince` does, before the repository is blocked (plan row 1.738). */
export const SETUP_RETRY_MS = 3 * 60 * 60_000

/** How many places in line one retry may take. A place is lost when hc or gate-run fails, or no pass came in time while the lock was held. */
export const SETUP_RETRY_TURNS = 3

/** `rs.turn` stays on record until hc confirms the turn is over, so the next pass asks again. The caller saves the state. */
async function giveTurnBack(ctx, repo, rs) {
  if (await endTurn(ctx, repo)) {
    delete rs.turn
    return true
  }
  ctx.say('warn', `${repo.slug}: hc did not confirm that the turn on the test lock is over; asked again next pass`)
  return false
}

/**
 * Where a failed setup's second try stands (`rs.hostWait.retry`, plan row 1.738): null once this repository holds the
 * test lock, else what it waits for, or why it gave up. The load isn't asked: right after another suite ends the
 * 1-minute average is still that suite's, and the lock is what keeps the next one out.
 */
async function awaitTurn(ctx, repo, rs, waitedMs) {
  const { retry } = rs.hostWait
  const turn = await readTurn(ctx, repo)
  if (turn === 'held') {
    // On record before the claim, whatever an earlier pass made of hc: only a turn on record is given back.
    rs.turn = true
    ctx.state.save()
    claimTurn(ctx, repo)
    return null
  }
  retry.waitedMs += waitedMs
  if (retry.waitedMs > SETUP_RETRY_MS) return { gaveUp: `no turn on the test lock came in ${SETUP_RETRY_MS / 3_600_000} hours for a second try` }
  if (turn === 'waiting') return { wait: 'its setup failed once and its second try is in line for the test lock' }
  if (turn === 'unknown') return { wait: 'its setup failed once and hc did not say whether its second try has the test lock' }
  if (turn === 'late') await giveTurnBack(ctx, repo, rs)
  if (retry.turns >= SETUP_RETRY_TURNS) return { gaveUp: `its place in line for the test lock was lost ${SETUP_RETRY_TURNS} times, so there was no second try` }
  retry.turns += 1
  // Saved first: a stop between the two leaves a turn on record to give back, never one nobody knows of.
  rs.turn = true
  ctx.state.save()
  const failed = await takeTurn(ctx, repo)
  // Only when hc itself says there is no such terminal. One that could not be asked may still have it.
  if (failed && (await readTurn(ctx, repo)) === 'none') delete rs.turn
  return { wait: failed ? `its setup failed once and its second try could not join the line for the test lock (${failed})` : 'its setup failed once and its second try joined the line for the test lock' }
}

/**
 * A merge whose deploy host did not answer (`rs.hostWait`, plan row 3.32). Nothing live has changed, so the repository is
 * not blocked and nothing else merges in it. Each pass asks the host once and moves on, so no other repository waits.
 * When it answers, and the config's preflight passes as before any merge that deploys, the deploy starts again from the
 * beginning. `downMs` and `tries` are kept when the host goes down again.
 */
async function resumeHostWait(ctx, repo, rs) {
  const w = rs.hostWait
  const retrying = Boolean(w.retry && !w.retry.spent)
  const waiting = (what, level = 'info') => ctx.say(level, `${repo.slug}: #${w.pr} is merged as ${short(w.mergeSha)} and not deployed yet: ${what}. Nothing else merges here until it is deployed`)
  if (ctx.dry) return waiting(retrying ? 'its setup failed once and waits for a second try (a dry run does not start it)' : 'its deploy host did not answer (a dry run does not ask it again)')
  const finish = (outcome, deployLog = openDeployLog(ctx, repo, w.pr, w.mergeSha)) => finishDeploy(ctx, repo, { pr: { number: w.pr }, mergeSha: w.mergeSha, outcome, deployLog, release: w.release, plan: w.plan, waited: w, secondTry: retrying })
  if (repo.mode !== 'deploy') return finish({ status: 'not-started', tagged: w.tagged, error: `it was waiting for ${retrying ? 'a second try of its setup' : 'its deploy host'} when this row stopped being a deploy row` })
  const host = await deployHostAnswers(ctx, repo)
  if (host.ok) {
    const pf = await deployPreflight(ctx)
    if (!pf.ok) Object.assign(host, { ok: false, why: `the deploy preflight failed: ${pf.reason}` })
  }
  const now = ctx.clock.now()
  const sinceLook = waitedSince(w.lookedAt, now)
  if (!host.ok) w.downMs += sinceLook
  w.lookedAt = now.toISOString()
  ctx.state.save()
  if (!host.ok) {
    // No session waits behind a lock this deploy can't use yet. The place isn't counted as lost: the host's 15 minutes bound this.
    if (retrying && rs.turn && ['held', 'late'].includes(await readTurn(ctx, repo))) {
      if (await giveTurnBack(ctx, repo, rs)) w.retry.turns -= 1
      ctx.state.save()
    }
    if (w.downMs > HOST_WAIT_MS) return finish({ status: 'host-down', tagged: w.tagged, why: host.why })
    return waiting(`its deploy host has not answered for ${Math.floor(w.downMs / 60_000)} of ${HOST_WAIT_MS / 60_000} minutes (${host.why})`)
  }
  if (retrying) {
    const turn = await awaitTurn(ctx, repo, rs, sinceLook)
    if (turn?.gaveUp) return finish({ status: 'not-started', tagged: w.tagged, error: `${w.retry.error}, and ${turn.gaveUp}` })
    ctx.state.save()
    if (turn) return waiting(turn.wait)
  }
  const busy = retrying ? null : lacksHeadroom(ctx, repo)
  if (busy) return waiting(`its deploy host answers, but this row needs headroom and ${busy}`, 'warn')
  ctx.pass.merges += 1
  ctx.say('info', `${repo.slug}: ${retrying ? 'its turn on the test lock has come; trying the setup once more for' : 'the deploy host answers again; deploying'} ${short(w.mergeSha)} (#${w.pr})`)
  // One save: a stop from here on is an interrupted deploy (recoverInterruptedDeploys), never a wait that would run it twice.
  if (retrying) w.retry.spent = true
  else w.tries += 1
  delete rs.hostWait
  rs.deployInProgress = { pr: w.pr, sha: w.sha, mergeSha: w.mergeSha, stage: 'deploy', startedAt: now.toISOString() }
  ctx.state.save()
  const deployLog = openDeployLog(ctx, repo, w.pr, w.mergeSha)
  const outcome = await deployMerged(ctx, repo, { mergeSha: w.mergeSha, log: deployLog, release: w.release && { ...w.release, pushed: w.tagged === 'yes' }, since: rs.lastDeployedSha ?? null, expectParent: w.plan.kind === 'hotfix' ? rs.lastDeployedSha : null })
  await finish(outcome, deployLog)
}

/** How long a pushed tag may go with no workflow run before the repository is blocked. */
export const TAG_RUN_GRACE_MS = 15 * 60_000

/**
 * How long a tag deploy's run may be out before the owner is told once. The repository's own workflow finishes well
 * inside this when it is only slow, so past it the run is stuck or queued, and `ship-bot --unblock <repo>` is the exit.
 */
export const TAG_RUN_LONG_MS = 4 * 60 * 60_000

/**
 * Has the tag deploy's run already ended? A Mac asleep or a bot down for hours makes a deploy look long out when its run ended long ago, and
 * the pass that follows settles it, so the long-out notice stays silent (watchTagDeploy sends it after all when that run turns out not settled). A run that cannot be read, has no id yet or has no workflow to read
 * is not known to be finished, so the notice goes out. Returns 'finished', 'none' (no run was ever found: a tag with no run 4 hours on is a stuck deploy, and the notice says so) or 'open'.
 */
async function runFinished(ctx, repo, workflow, d) {
  if (!workflow) return 'open'
  try {
    // The merge pass records no run id, so look the run up like watchTagDeploy does: a pass after a long sleep right after a merge has none yet.
    const id = d.runId ?? (await findTagRun(ctx, repo, workflow, d))?.id
    if (!id) return 'none'
    return (await ctx.github.getWorkflowRun(repo.slug, id))?.status === 'completed' ? 'finished' : 'open'
  } catch {
    return 'open'
  }
}

/** The workflow run the tag's push started: a push event on the tag, from the tagged commit, of the row's workflow. */
async function findTagRun(ctx, repo, workflow, d) {
  return (await ctx.github.listWorkflowRuns(repo.slug, d.mergeSha)).find((r) => isTagRunOf(r, workflow) && r.head_branch === d.tag)
}

/**
 * A tag the bot pushed is deployed by the repository's own workflow (`release.workflow`, plan row 1.109), which can
 * take hours. So the merge only records the tag, and each later pass reads its run here: the run id once it exists,
 * then how the finished run ended (lib/release.mjs `readTagDeploy`). Until it ends nothing else merges in the
 * repository. The bot runs no rollback for this mode: the workflow's rollback job is the only one. `not-settled` waits
 * for the next pass, and any other ending but `deployed` blocks the repository. Returns true while the repository waits.
 */
async function watchTagDeploy(ctx, repo, rs) {
  const d = rs.tagDeploy
  const workflow = repo.release?.workflow
  const waiting = (what) => {
    ctx.say('info', `${repo.slug}: ${what}; nothing else merges here until the deploy of ${d.tag} (#${d.pr}) ends`)
    return true
  }
  if (ctx.dry) return waiting('a tag deploy is on record (a dry run does not read its run)')
  // Before anything that can throw or return: a run that cannot be read (GitHub 404 or 5xx) or a row that lost its workflow is exactly when the owner needs to hear a deploy is out long.
  // The flag is saved before the send, not after it: with ntfy unset or down the send reports false, and saving only on success would repeat the notice every pass.
  const longOut = !d.longNotified && ctx.clock.now() - new Date(d.pushedAt) >= TAG_RUN_LONG_MS
  const ran = longOut ? await runFinished(ctx, repo, workflow, d) : null
  const sayLongOut = async (what) => {
    d.longNotified = true
    ctx.state.save()
    ctx.say('warn', `${repo.slug}#${d.pr}: the deploy of ${d.tag} has been out over 4 hours${what}`)
    await notify(ctx, `${repo.name} #${d.pr}: the deploy of ${d.tag} has been out over 4 hours${what}; if it is stuck, ship-bot --unblock ${repo.name}`, true)
  }
  if (longOut && ran !== 'finished') await sayLongOut(ran === 'none' ? ' with no run started' : d.runId ? ` (run ${d.runId})` : '')
  // The row changed under a running deploy: nothing says which workflow to read, so a person decides.
  if (!workflow) return waiting(`this row no longer names the workflow that deploys ${d.tag}`)
  checkQuota(ctx)
  let status = null
  if (!d.runId) {
    const run = await findTagRun(ctx, repo, workflow, d)
    if (run) {
      d.runId = run.id
      ctx.state.save()
    } else if (ctx.clock.now() - new Date(d.pushedAt) < TAG_RUN_GRACE_MS) return waiting(`no ${workflow} run for the tag yet`)
    else status = 'no-run'
  }
  if (!status) {
    const run = await ctx.github.getWorkflowRun(repo.slug, d.runId)
    if (run?.status !== 'completed') {
      return waiting(`${workflow} run ${d.runId} is ${run?.status ?? 'unreadable'}`)
    }
    // The notice above stayed silent for a run that reads completed. When that run turns out not settled, this is a wait
    // like any other, and one that never ends must still reach the owner (plan row 1.719). A read that fails counts from
    // its second pass in a row: one failed read after a long sleep is no stuck deploy, and a spent quota is no failed read.
    const stillOut = async () => longOut && !d.longNotified && (await sayLongOut(` (run ${d.runId})`))
    try {
      status = await readTagDeploy(ctx.github, repo.slug, run, repo.release)
    } catch (cause) {
      if (cause instanceof RateLimitError) throw cause
      if (d.readFailed) await stillOut()
      d.readFailed = true
      ctx.state.save()
      throw cause
    }
    delete d.readFailed
    if (status === 'not-settled') {
      ctx.state.save()
      await stillOut()
      return waiting(`${workflow} run ${d.runId} has not settled (it read completed, but a job has not ended or it was started again)`)
    }
  }
  delete rs.tagDeploy
  const tag = `${repo.slug}#${d.pr}`
  let body
  if (status === 'deployed') {
    rs.lastDeployedSha = d.mergeSha
    body = `Tagged ${d.tag}, and ${workflow} run ${d.runId} deployed it: its smoke passed.`
    ctx.say('info', `${tag}: ${d.tag} deployed by ${workflow} run ${d.runId}`)
  } else {
    const what = {
      'no-run': `no ${workflow} run started within 15 minutes of pushing ${d.tag}; the bot can't tell whether ${d.tag} reached GitHub or whether anything was deployed, so check the tag and the site`,
      'rolled-back': `the deploy of ${d.tag} failed and the workflow's rollback passed (run ${d.runId}); the previous build is live`,
      'rollback-failed': `THE DEPLOY OF ${d.tag} FAILED AND THE WORKFLOW'S ROLLBACK FAILED TOO (run ${d.runId}); the live site may be broken`,
      'failed-not-rolled-back': `${workflow} run ${d.runId} for ${d.tag} ended with no passing smoke and no rollback; check whether anything was deployed: if its deploy started, the new build may be live, whole or in part`,
    }[status]
    rs.blocked = { reason: what, at: ctx.clock.now().toISOString(), pr: d.pr, failedSha: d.mergeSha }
    body = `Merged as ${short(d.mergeSha)}, but ${what}. The tag stays (the bot never deletes a tag), so the next tag goes one higher. The bot ran no rollback of its own.\n\nThe bot will not merge anything else in this repo until someone checks the site and runs \`ship-bot --unblock ${repo.name}\`.`
    ctx.say('error', `${tag}: blocked: ${what}`)
  }
  ctx.state.save()
  await notify(ctx, `${repo.name} #${d.pr}: ${status === 'deployed' ? `${d.tag} deployed` : `tag deploy ${status}`}`, status !== 'deployed')
  await postOnce(ctx, repo, d.pr, d.mergeSha, `tag-deploy-${status}`, body)
  return false
}

/** The preview reads one pull request; the merge reads more (lib/deploy.mjs `deployMerged`), and the line says so. */
const PREVIEW_LIMIT = "Read from this pull request's own files: the merge also pauses on a paused path merged since the last recorded deploy, and on any tracked paused path while no deploy is on record"

/**
 * What a version-file row (`release.parts` 4) would do with this pull request's merge: "paused", the planned
 * tag, or why no tag can be planned. Reads only; the pass's dry run and `--plan-tag` print it.
 */
export async function plannedTag(github, repo, pr) {
  const paused = pausingFiles(repo, (await github.listPullFiles(repo.slug, pr.number)).map((f) => f.filename))
  if (paused.length > 0) return `paused: would merge and push no tag, because it changes ${paused.join(', ')} (${pauseReason(repo, paused)}; deployed by hand); later merges would wait for --unblock ${repo.name} --deployed <sha>`
  const plan = planVersionFileTag(repo.release, await github.getFileText(repo.slug, repo.release.versionFile, pr.merge_commit_sha ?? pr.head.sha), await github.listTags(repo.slug), pr.title)
  return plan.kind === 'release' ? `planned tag ${plan.tag} ("${plan.message}"); ${repo.release.workflow} would deploy it${(repo.pausedIfChanged ?? []).length > 0 ? `. ${PREVIEW_LIMIT}` : ''}` : `no tag could be planned: ${plan.reason}`
}

/**
 * GitHub computes a pull request's mergeability lazily, in a background job a read of that one pull request starts, and
 * a push to the base throws the answer away. Into ops desk-log, pushed every minute or two, a pass often reads `null`
 * or `unknown` (plan row 1.493).
 */
export const MERGEABILITY_REREADS = 2
export const MERGEABILITY_REREAD_MS = 5_000
/** How long a labelled pull request may go with no mergeability answer before the bot says why it waits. */
export const MERGEABILITY_STUCK_MINUTES = 60
/**
 * A gap longer than this between two unanswered reads of a head (a hold, a quota pause, the bot not running) starts the
 * hour again. Longer than one slow pass (a gate or a deploy runs about 15 minutes, board.mjs BOARD_STALE_MINUTES).
 */
export const MERGEABILITY_GAP_MINUTES = 30
const NOT_COMPUTED = /^mergeability not computed yet/

/**
 * An eligible pull request with no mergeability answer is read again, at most MERGEABILITY_REREADS times,
 * MERGEABILITY_REREAD_MS apart, and the last read is what the pass decides on. The re-reads skip the ETag cache: a 304
 * would hand back the cached unanswered body, and a full read is what starts GitHub's job. It fails closed: a read that
 * still has no answer is a wait, never a merge, and a re-read that fails (other than on the quota) keeps the last read.
 */
async function settleMergeable(ctx, repo, pr, defaultBranch) {
  let read = pr
  for (let i = 0; i < MERGEABILITY_REREADS; i += 1) {
    if (ineligibleReason(read, repo, defaultBranch, ctx.config.allowedAuthors)) return read
    if (!NOT_COMPUTED.test(unmergeableReason(read, repo.slug) ?? '')) return read
    await ctx.sleep(MERGEABILITY_REREAD_MS)
    checkQuota(ctx)
    try {
      read = await ctx.github.getPull(repo.slug, pr.number, { fresh: true })
    } catch (cause) {
      if (cause instanceof RateLimitError) throw cause
      ctx.say('info', `${repo.slug}#${pr.number}: a mergeability re-read failed, so the pass keeps the last read: ${ctx.redactor.apply(String(cause.message).split('\n')[0])}`)
      return read
    }
  }
  return read
}

/**
 * Per head: since when the bot has had no mergeability answer to act on, and whether GitHub's last answer was a
 * conflict. `unanswered`: the pass's last read had no answer; the hour starts if unset or after a gap longer than
 * MERGEABILITY_GAP_MINUTES. `conflict`: GitHub said it conflicts. `answered`: the pass ended on anything else (a merge,
 * another gate's wait or refusal). An answer clears the hour. A head with no record gets none for an answer, so a merged
 * pull request's forgotten state is not made again.
 */
function trackMergeable(ctx, repo, pr, answer) {
  const sha = pr.head?.sha
  if (!sha) return
  const now = ctx.clock.now()
  const nowIso = now.toISOString()
  if (answer !== 'unanswered') {
    const headState = answer === 'conflict' ? ctx.state.head(repo.slug, pr.number, sha, nowIso) : ctx.state.data.prs[`${repo.slug}#${pr.number}`]?.heads?.[sha]
    if (!headState) return
    delete headState.unknownSince
    delete headState.unknownLastAt
    delete headState.unknownSaidAt
    if (answer === 'conflict') headState.lastAnswerConflict = true
    else delete headState.lastAnswerConflict
    return
  }
  const headState = ctx.state.head(repo.slug, pr.number, sha, nowIso)
  const gap = headState.unknownLastAt ? (now.getTime() - new Date(headState.unknownLastAt).getTime()) / 60000 : 0
  if (!headState.unknownSince || gap > MERGEABILITY_GAP_MINUTES) {
    headState.unknownSince = nowIso
    delete headState.unknownSaidAt
  }
  headState.unknownLastAt = nowIso
}

/**
 * A labelled pull request with no mergeability answer this pass. When GitHub's last answer for the head was a conflict
 * (ops 543), the board row stays conflicted. Otherwise, under MERGEABILITY_STUCK_MINUTES it is a quiet wait (the
 * board's `waiting`, which matches "not computed yet"). Past it the row is a decision row on every pass, the log gets
 * one warning per stuck stretch, and the pull request one comment per head.
 */
function forgetConflict(ctx, repo, pr) {
  const headState = ctx.state.data.prs[`${repo.slug}#${pr.number}`]?.heads?.[pr.head?.sha]
  if (headState) delete headState.lastAnswerConflict
}

async function sayNotComputed(ctx, repo, pr, why) {
  const tag = `${repo.slug}#${pr.number} (${short(pr.head?.sha)})`
  const nowIso = ctx.clock.now().toISOString()
  const headState = ctx.state.head(repo.slug, pr.number, pr.head.sha, nowIso)
  if (headState.lastAnswerConflict) {
    ctx.board.conflicted(repo.slug, pr.number)
    return ctx.say('debug', `${tag}: ignored (${why}); GitHub's last answer for this head was that it conflicts with its base`)
  }
  const since = headState.unknownSince ?? nowIso
  const minutes = Math.floor((ctx.clock.now().getTime() - new Date(since).getTime()) / 60000)
  if (minutes < MERGEABILITY_STUCK_MINUTES) return ctx.say('debug', `${tag}: ignored (${why})`)
  ctx.board.decide(repo.slug, pr.number)
  const base = pr.base?.ref ?? 'its base'
  const text = `not merging: labelled ${READY_LABEL}, but GitHub has given no answer on whether it merges into ${base} for ${minutes} minutes, and the bot does not merge without one. Each push to ${base} restarts GitHub's check, and a conflict can hide behind it: if \`git merge-tree --write-tree origin/${base} ${pr.head.sha}\` reports a conflict, merge ${base} in and push`
  ctx.say(headState.unknownSaidAt || ctx.dry ? 'debug' : 'warn', `${tag}: ${text}`)
  if (!ctx.dry) headState.unknownSaidAt ??= nowIso
  // postOnce keeps to one comment per head itself, so a failed post is tried again next pass.
  await postOnce(ctx, repo, pr.number, pr.head.sha, 'mergeability-unknown', `Ship bot is ${text}.\n\nIt checks again every couple of minutes. Add the \`${HOLD_LABEL}\` label to make it stop looking.`)
}

/**
 * A labelled pull request that conflicts with its base (plan row 1.59): someone decided it merges, and nothing
 * will merge it until a person or a session merges the base in. The board is told on every pass, so the row
 * stays a decision. The log gets one warning per head, then debug lines: a pass every 2 minutes would
 * otherwise write 720 a day. A dry run or a repository that is not live keeps no memory, so it only tells the board.
 */
function sayConflicted(ctx, repo, pr) {
  const text = `${repo.slug}#${pr.number} (${short(pr.head.sha)}): not merging: labelled ${READY_LABEL} but it conflicts with its base. Merge the base in and push; a conflict resolution that changes code needs a new review`
  ctx.board.conflicted(repo.slug, pr.number)
  if (ctx.dry) return ctx.say('debug', text)
  const nowIso = ctx.clock.now().toISOString()
  const headState = ctx.state.head(repo.slug, pr.number, pr.head.sha, nowIso)
  ctx.say(headState.conflictSaidAt ? 'debug' : 'warn', text)
  headState.conflictSaidAt ??= nowIso
}

/**
 * A repo block no longer waits for an owner turn (plan row 1.14): the bot
 * queues one diagnosis job for Herdr's reconciler. The job file is the claim,
 * so every later pass over the same block writes nothing. Dry run only says so.
 */
function queueDiagnosis(ctx, repo, blocked) {
  const dir = jobsDir(ctx.config)
  if (!dir) return ctx.say('debug', `${repo.slug}: no Herdr jobs folder under ${ctx.config.sourceRoot}; block not queued for diagnosis`)
  const job = diagnosisJob(repo, blocked, repo.sourceDir ?? join(ctx.config.sourceRoot, repo.dir))
  if (ctx.dry) return ctx.say('info', `${repo.slug}: would queue diagnosis job ${job.id}`)
  try {
    if (writeJobOnce(dir, job) === 'written') ctx.say('info', `${repo.slug}: queued diagnosis job ${job.id} for Herdr`)
  } catch (cause) {
    ctx.say('warn', `${repo.slug}: could not write the diagnosis job: ${cause.message}`)
  }
}

/**
 * Reviewer threads with no answer get the `needs-fix` label, which Herdr's
 * importer turns into a continue-this-PR job (row 1.14). The label comes off
 * once no thread block remains.
 */
async function syncNeedsFix(ctx, repo, pr, result) {
  const labels = (pr.labels ?? []).map((l) => l.name)
  const wants = result.blocks.some((b) => ['review-threads', 'review-not-clean', 'review-findings-no-threads', DOCS_KEY].includes(b.key))
  const tag = `${repo.slug}#${pr.number}`
  // A PR at the 3-head stop (row 1.373) keeps no needs-fix: a continue-this-PR job is the push loop the stop ends.
  if (result.blocks.some((b) => b.key === 'three-head-stop')) {
    if (!labels.includes(NEEDS_FIX_LABEL)) return
    if (ctx.dry) return ctx.say('info', `${tag}: would remove ${NEEDS_FIX_LABEL} (3-head stop)`)
    return ctx.github.removeLabel(repo.slug, pr.number, NEEDS_FIX_LABEL)
  }
  // Gates stop at the first block, so an earlier block hides the review gate:
  // the label only comes off once every gate has passed.
  if (wants ? labels.includes(NEEDS_FIX_LABEL) : !result.ready || !labels.includes(NEEDS_FIX_LABEL)) return
  if (ctx.dry) return ctx.say('info', `${tag}: would ${wants ? 'add' : 'remove'} ${NEEDS_FIX_LABEL}`)
  if (wants) await ctx.github.addLabels(repo.slug, pr.number, [NEEDS_FIX_LABEL])
  else await ctx.github.removeLabel(repo.slug, pr.number, NEEDS_FIX_LABEL)
}

const STALL_MINUTES = 120
/** Refusals a push cannot fix (a block flagged `noStall`, such as review-required: only a person's label lifts it) never age into a job. */
export const stallable = (blocks) => blocks.filter((b) => !b.noStall)

/**
 * The same refusal for over 2 hours is a finding, not a wait (row 1.14): one continue-this-PR Herdr job per
 * head and reason. The clock restarts when the reason changes.
 */
function trackStall(ctx, repo, pr, headState, blocks) {
  const key = blocks.map((b) => b.key).sort().join('+')
  const now = ctx.clock.now()
  if (headState.stall?.key !== key) headState.stall = { key, since: now.toISOString() }
  const st = headState.stall
  if (st.job || (now - new Date(st.since)) / 60000 < STALL_MINUTES) return
  const dir = jobsDir(ctx.config)
  if (!dir) return
  const job = stallJob(repo, pr, st, repo.sourceDir ?? join(ctx.config.sourceRoot, repo.dir))
  if (ctx.dry) return ctx.say('info', `${repo.slug}#${pr.number}: would queue stall job ${job.id}`)
  try {
    writeJobOnce(dir, job)
    st.job = job.id
    ctx.say('info', `${repo.slug}#${pr.number}: refused for over ${STALL_MINUTES / 60} h (${key}); queued ${job.id} for Herdr`)
    ctx.state.save()
  } catch (cause) {
    ctx.say('warn', `${repo.slug}#${pr.number}: could not write the stall job: ${cause.message}`)
  }
}

/**
 * Is this head docs only for its extra base (EXTRA_BASES `docsTriage`, gates.mjs docsOnlyChange)? The file list is GitHub's
 * compare of the base with this head's sha, so the answer is pinned to the head the gates judge and the merge pins; a push
 * is a new head, read again. Returns `{docs: true}`, `{docs: false, why}` (a list GitHub may have cut short, 300 files or
 * more, keeps the clean rule), or `{wait}` when the compare failed: a refusal under the wrong rule would post the wrong
 * text, add needs-fix and count toward the 3-head stop, so the pass waits instead. A rate limit is the pass's to handle.
 */
async function docsOnlyHead(ctx, repo, pr, sha, target) {
  try {
    const why = notDocsReason(await ctx.github.compareFiles(repo.slug, pr.base.ref, sha), target.docsTriage, repo.slug)
    return why === null ? { docs: true } : { docs: false, why }
  } catch (cause) {
    if (cause instanceof RateLimitError) throw cause
    const reason = `could not list the files this head changes (${ctx.redactor.apply(cause.message)}), so whether it is docs only is unknown; the review gate waits for the next pass`
    ctx.say('info', `${repo.slug}#${pr.number}: ${reason}`)
    return { wait: { key: 'docs-list-unreadable', kind: 'wait', reason } }
  }
}

/**
 * The review rule a labelled pull request merges under (gates.mjs evaluatePull `rule`), or `{block}`. A clean review is
 * required for a bot-readied pull request in a deploying repo, a bump the bot labelled, and an extra base that asks for one;
 * a docs-only head into an extra base with `docsTriage` merges on answered Lows instead (`lowTriage`), unless one of the
 * first two holds. `docs` is called only for an extra base with `docsTriage`, and only once a head reaches the review gate.
 */
export async function reviewRule({ deployByBot, bump, bumpWhy, target, baseRef, docs }) {
  let docsAnswer = { docs: false, why: null }
  if (target?.requireClean && target.docsTriage) {
    docsAnswer = await docs()
    if (docsAnswer.wait) return { block: docsAnswer.wait }
  }
  const baseClean = Boolean(target?.requireClean) && !docsAnswer.docs
  const requireClean = deployByBot || bump || baseClean
  const folders = target?.docsTriage ? ` (a pull request whose every file is Markdown under ${target.docsTriage.map((f) => `\`${f}\``).join(', ')}, and no rules file such as \`CLAUDE.md\` or \`SKILL.md\`, merges on answered Lows instead, but ${docsAnswer.why})` : ''
  // A bump the bot once labelled says so in the refusal, not the readied-draft reason (row 1.492 delta read, finding 8).
  const cleanWhy = bumpWhy ? BUMP_CLEAN_WHY : baseClean && !deployByBot ? `It merges into ${baseRef}, where only a clean review of the head lets the bot merge${folders}` : null
  return { requireClean, cleanWhy, lowTriage: docsAnswer.docs && !requireClean }
}

/** A PR the bot has stopped looking at (hold, no ready label, conflicts) keeps no `needs-fix`: Herdr must not keep fixing a PR the owner paused. */
async function dropStaleNeedsFix(ctx, repo, pr, why) {
  if (!(pr.labels ?? []).some((l) => l.name === NEEDS_FIX_LABEL)) return
  if (ctx.dry) return ctx.say('info', `${repo.slug}#${pr.number}: would remove ${NEEDS_FIX_LABEL} (${why})`)
  await ctx.github.removeLabel(repo.slug, pr.number, NEEDS_FIX_LABEL)
}

async function processPull(ctx, repo, pr, defaultBranch) {
  const sha = pr.head.sha
  const nowIso = ctx.clock.now().toISOString()
  const headState = ctx.state.head(repo.slug, pr.number, sha, nowIso)
  const tag = `${repo.slug}#${pr.number} (${short(sha)})`

  const own = await botLabelStillEarned(ctx, repo, pr, tag)
  if (!own) return false

  // A pull request the bot readied or labelled itself is no person's
  // sign-off (plan row 1.12). Its head must change no control-plane path, and
  // in a repo that deploys its review must be clean: a reply from an
  // allowlisted login (every session posts as the owner) is not a triage.
  const byBot = await botReadiedIt(ctx, repo, pr)
  if (byBot) {
    const touched = controlPlaneFiles(await ctx.github.listPullFiles(repo.slug, pr.number), repo.slug)
    if (touched.length > 0) {
      ctx.say('info', `${tag}: not merging: the bot readied it and this head changes control-plane paths (${listPaths(touched)}); a person labels it`)
      await postOnce(ctx, repo, pr.number, sha, 'control-plane', controlPlaneComment(touched, 'merge this'))
      return false
    }
  }
  // A base other than the default branch (gates.mjs EXTRA_BASES, plan row 1.431): its own expected checks, a clean review
  // of the head (every finding answered is not enough, except on a docs-only head: reviewRule), a size budget, and no deploy.
  const target = pr.base?.ref === defaultBranch ? null : extraBase(repo.slug, pr.base?.ref)
  const gateRepo = target ? { ...repo, expectedChecks: [...target.expectedChecks] } : repo
  // A bump the bot labelled (plan row 1.492) merges only on a clean review in every mode: nobody read its findings.
  const prRecord = ctx.state.pr(repo.slug, pr.number)
  const bump = Boolean(prRecord.botLabelled?.bump)
  // Docs only (EXTRA_BASES `docsTriage`, row 1.471 part 6): the base's clean-review rule gives way to answered Lows. Read lazily,
  // once per pass: only a head that reaches the review gate costs GitHub's compare.
  let docsRead = null
  const docs = () => (docsRead ??= docsOnlyHead(ctx, repo, pr, sha, target))
  const rule = () => reviewRule({ deployByBot: repo.mode === 'deploy' && byBot, bump, bumpWhy: bump || Boolean(byBot && prRecord.botReadied?.bump), target, baseRef: pr.base.ref, docs })
  const controlPlane = async () => controlPlaneFiles(await ctx.github.listPullFiles(repo.slug, pr.number), repo.slug).length > 0
  const waitForRuns = Boolean(target)
  let result = await evaluatePull(ctx, gateRepo, pr, { headState, rule, waitForRuns, controlPlane })
  // A merge never rests on a remembered gate answer: run every script again.
  if (result.ready && result.cached) result = await evaluatePull(ctx, gateRepo, pr, { headState, fresh: true, rule, waitForRuns, controlPlane })
  // Only readyForReview asks for a result without the review gate. One here would be a bug: nothing merges on it.
  if (result.reviewSkipped) throw new Error('a gate result without the review reached the merge path')
  ctx.board.gated(repo.slug, pr, result, headState)
  await syncNeedsFix(ctx, repo, pr, result)
  // A cancelled run that alone blocks this head is rerun once, and the pass says nothing else about it.
  if (!result.ready && result.rerun?.length > 0 && (await rerunCancelled(ctx, repo, headState, tag, result.rerun, result.rerunChecks))) return false
  if (result.ready && headState.readiedAt && (ctx.clock.now() - new Date(headState.readiedAt)) / 60000 < ctx.config.reviewGraceMinutes) {
    ctx.say('debug', `${tag}: not merging: the bot marked this draft ready at ${headState.readiedAt}; giving the ready-for-review review time to start`)
    return false
  }

  if (!result.ready) {
    for (const block of result.blocks) {
      ctx.say(block.kind === 'fail' ? 'info' : 'debug', `${tag}: not merging: ${block.reason}`)
    }
    // Every reason a person must act on goes in one comment, not one each:
    // failed checks and missing required checks often block the same head.
    const fails = result.blocks.filter((b) => b.kind === 'fail')
    if (fails.length > 0) {
      const key = fails.map((b) => b.key).sort().join('+')
      const reasons = fails.length === 1 ? fails[0].reason : fails.map((b) => `- ${b.reason}`).join('\n')
      await postOnce(ctx, repo, pr.number, sha, key, `Ship bot is not merging this yet.\n\n${reasons}\n\nIt checks again every couple of minutes. Add the \`${HOLD_LABEL}\` label to make it stop looking.`)
    }
    for (const block of fails.filter((b) => b.notify)) await notifyOnce(ctx, headState, tag, block)
    // Only refusals a person or a builder can fix: a wait (checks pending, a read that failed) is the bot's or CI's, not the branch's.
    const fixable = stallable(fails)
    if (fixable.length > 0) trackStall(ctx, repo, pr, headState, fixable)
    else delete headState.stall
    return false
  }
  delete headState.stall

  // A stale or unreadable install gates with old rules (ops 94, INCIDENTS.md 14 November 2026), so it
  // merges nothing that changes control-plane paths. Everything else still merges.
  if (ctx.ownInstall.state !== 'current' && (await controlPlane())) {
    await holdForStaleInstall(ctx, repo, pr, tag)
    return false
  }

  // Re-read right before merging: a push or a hold label since the gates ran
  // means start again next run.
  // Fresh: a 304 here would hand back the first read's body, mergeability included.
  const again = await settleMergeable(ctx, repo, await ctx.github.getPull(repo.slug, pr.number, { fresh: true }), defaultBranch)
  // The base counts too: the gates above were the ones for pr.base (an extra base has its own), and the merge pins the head only.
  const changed =
    again.head?.sha !== sha
      ? 'the head moved'
      : again.base?.ref !== pr.base?.ref
        ? `the base changed from ${pr.base?.ref} to ${again.base?.ref}`
        : (ineligibleReason(again, repo, defaultBranch, ctx.config.allowedAuthors) ?? unmergeableReason(again, repo.slug))
  // A bot-labelled pull request re-earns its label here too: a wait written
  // under ## Next while the gates ran (round 8 on #119) must not merge.
  if (!changed && ctx.state.pr(repo.slug, pr.number).botLabelled && !(await botLabelStillEarned(ctx, repo, again, tag))) return false
  if (changed) {
    ctx.say('info', `${tag}: changed while being checked (${changed}); will look again next run`)
    // An unanswered read before the merge counts toward the hour like the first read's, and a conflict found here is
    // GitHub's last answer like one found there (settleMergeable, trackMergeable, sayNotComputed).
    if (NOT_COMPUTED.test(changed) || changed === CONFLICTED) {
      const answer = changed === CONFLICTED ? 'conflict' : 'unanswered'
      ctx.lateAnswer.set(`${repo.slug}#${pr.number}`, answer)
      trackMergeable(ctx, repo, again, answer)
      if (answer === 'conflict') sayConflicted(ctx, repo, again)
      else await sayNotComputed(ctx, repo, again, changed)
    }
    return false
  }

  // The extra base's size budget, on GitHub's test merge of this head into the base as it is now (the re-read above).
  let budgetFile = null
  if (target?.sizeBudget) {
    const files = await ctx.github.listPullFiles(repo.slug, pr.number)
    const unmerged = again.mergeable === true ? again.merge_commit_sha : null
    const block = await sizeBudgetBlock(ctx, repo, target.sizeBudget, files, unmerged, defaultBranch)
    if (block) {
      ctx.say(block.kind === 'fail' ? 'warn' : 'debug', `${tag}: ready, but not merging: ${block.reason}`)
      // Keyed on the reason with its numbers masked: the size at the test merge moves with every brief edit on the base, and
      // the same refusal on the same head is said once.
      if (block.kind === 'fail') await postOnce(ctx, repo, pr.number, sha, `${block.key}-${createHash('sha1').update(block.reason.replace(/\d+/g, '#')).digest('hex').slice(0, 8)}`, `Ship bot is not merging this: ${block.reason}\n\nIt checks again every couple of minutes.`)
      return false
    }
    if (files.some((f) => f?.filename === target.sizeBudget.file || f?.previous_filename === target.sizeBudget.file)) budgetFile = target.sizeBudget
  }

  // Does this merge deploy? (lib/deploy-plan.mjs, plan row 1.25.) Decided
  // before the merge: a release or hotfix that is missing something must not
  // become a quiet merge-only, and a bad tag-repo `Release:` line must not
  // become a quiet non-release.
  let plan = null
  // Nothing deploys from an extra base.
  if (repo.mode === 'deploy' && !target) {
    plan = await planDeploy(repo, again, {
      tags: () => ctx.github.listTags(repo.slug),
      // GitHub's test merge of this head, the closest thing to the merge commit before it exists; liveMerge reads the real one.
      versionFile: () => ctx.github.getFileText(repo.slug, repo.release.versionFile, again.merge_commit_sha ?? sha),
      mainSha: () => ctx.github.getBranchSha(repo.slug, defaultBranch),
      headCovers: () => ctx.github.compareStatus(repo.slug, defaultBranch, sha),
      repoState: ctx.state.repo(repo.slug),
    })
    if (plan.kind === 'invalid') {
      ctx.say('warn', `${tag}: ready, but not merging: ${plan.reason}`)
      const help =
        plan.key === 'release-file'
          ? 'Fix what is named above; it checks again every couple of minutes.'
          : plan.key === 'release-line'
          ? 'The line is `Release: X.Y.Z One sentence.` on its own line. Fix the description; it checks again every couple of minutes.'
          : plan.key === 'release-auto'
            ? 'Add `Release: X.Y.Z One sentence.` on its own line in the description, or fix what is named above; it checks again every couple of minutes.'
            : `Fix the description or the labels; it checks again every couple of minutes. A pull request with neither \`${RELEASE_LABEL}\` nor \`${HOTFIX_LABEL}\` is merged and deployed with the next release.`
      await postOnce(ctx, repo, pr.number, sha, `${plan.key}-${createHash('sha1').update(plan.reason).digest('hex').slice(0, 8)}`, `Ship bot is not merging this: ${plan.reason}.\n\n${help}`)
      return false
    }
  }

  // Only a merge that deploys waits on what a deploy needs (plan row 1.25): a plain merge deploys nothing.
  if (plan?.deploy) {
    const problems = preflight(repo, ctx.fsx)
    if (problems.length > 0) {
      ctx.say('warn', `${tag}: ready, but not merging because the deploy could not run: ${problems.join('; ')}`)
      await postOnce(ctx, repo, pr.number, sha, 'deploy-preflight', `Ship bot is not merging this: every gate passed, but the deploy for this repo could not run:\n\n${problems.map((p) => `- ${p}`).join('\n')}`)
      return false
    }
    // A row whose setup or deploy is timing-sensitive waits for a quiet Mac
    // (papers 35, INCIDENTS.md). Unreadable numbers defer too. Nothing is
    // posted and the repo is not blocked: the next pass looks again.
    const busy = lacksHeadroom(ctx, repo)
    if (busy) {
      ctx.say('info', `${tag}: ready, but not merging yet: this row needs headroom and ${busy}; looked at again next pass`)
      return false
    }
  }

  // A tag's workflow deploys from GitHub, so the hosts this Mac deploys to are not part of it.
  if (plan?.deploy && !repo.release?.workflow) {
    const pf = await deployPreflight(ctx)
    if (!pf.ok) {
      ctx.say('warn', `${tag}: ready, but not merging: the deploy preflight failed this pass (${pf.reason})`)
      return true
    }
  }

  // A merge in this repo may have been decided since processRepo checked.
  if (passLimitReached(ctx)) {
    ctx.say('info', `${tag}: SKIP: ready, but the pass limit of ${ctx.config.maxMergesPerPass} merge(s) is reached; looked at again next pass`)
    return true
  }
  ctx.pass.merges += 1
  if (ctx.dry) {
    // A repository that is not live in a live pass: the owner hears once per head, and the "would merge" lines after that are debug.
    const told = ctx.notLive ? await tellNotLive(ctx, repo, pr, tag) : false
    const dctx = told ? { ...ctx, say: (level, text) => ctx.say(level === 'info' ? 'debug' : level, text) } : ctx
    if (target) dctx.say('info', `${tag}: would merge into ${pr.base.ref} (merge commit, sha pinned to ${short(sha)}); nothing deploys from ${pr.base.ref}`)
    else await dryRunMerge(dctx, repo, pr, tag, plan)
    return true
  }
  return liveMerge(ctx, repo, pr, tag, plan, { target, budgetFile, defaultBranch })
}

/**
 * Rerun the cancelled workflow runs that alone keep a labelled head from green (plan row 1.59; gates.mjs
 * `cancelledRunsToRerun` decides which; a red summary of the cancelled jobs doesn't stop it, row 1.637). Each run is asked for once per head: the ask is written to the state
 * file before anything else, so a crash or a refusal never repeats it. A run the bot already asked for and that is
 * cancelled again is a person's, and so is a head that would pass MAX_RERUNS_PER_HEAD asks in all.
 *
 * A job that ran past its `timeout-minutes` reports `cancelled` on the job and on the run, and a timeout is
 * never rerun (shipping.md: "a failed step, a timeout or a cancel is never a loss"; a timeout wants shards).
 * So before the rerun the bot reads the annotations of each cancelled check run in the run, 1 GET each
 * (`checks[id]`, held to MAX_ANNOTATION_READS by gates.mjs), and refuses the run when any says the job exceeded
 * its maximum execution time, when a read fails, or when a list is too long to have been read whole. Each is
 * the head's one ask for that run: nothing is read or tried again.
 * Returns whether a rerun was asked for (or would be) this pass.
 */
async function rerunCancelled(ctx, repo, headState, tag, ids, checks = {}) {
  const fresh = ids.filter((id) => !headState.reruns?.[id])
  if (fresh.length === 0) return false
  // gates.mjs already holds the offer to the cap; this is the same rule where the write is made. Every ask counts, the refused ones too.
  if (Object.keys(headState.reruns ?? {}).length + fresh.length > MAX_RERUNS_PER_HEAD) return false
  if (ctx.dry) {
    // Nothing is remembered on a dry or observed pass, so this would repeat every pass: debug, and no annotation read.
    ctx.say('debug', `${tag}: would rerun cancelled workflow run(s) ${fresh.join(', ')} unless an annotation says a job timed out: every other check on this head is green or only sums up the cancelled ones`)
    return true
  }
  let asked = 0
  for (const id of fresh) {
    checkQuota(ctx)
    headState.reruns ??= {}
    headState.reruns[id] = { at: ctx.clock.now().toISOString() }
    ctx.state.save()
    try {
      const why = await notACancel(ctx, repo, checks[id])
      if (why) {
        headState.reruns[id].refused = why
        ctx.state.save()
        ctx.say('warn', `${tag}: not rerunning cancelled workflow run ${id}: ${why}. Not tried again on this head`)
        continue
      }
      await ctx.github.rerunFailedJobs(repo.slug, id)
      asked += 1
      ctx.say('info', `${tag}: reran the cancelled jobs of workflow run ${id}: every other check on this head is green or only sums up the cancelled ones. Once per run and head`)
    } catch (cause) {
      if (cause instanceof RateLimitError) {
        // Refused before it was performed: not an ask.
        delete headState.reruns[id]
        ctx.state.save()
        throw cause
      }
      headState.reruns[id].failed = true
      ctx.state.save()
      const hint = cause.status === 403 ? ' (the GitHub App needs the Actions permission set to write)' : ''
      ctx.say('warn', `${tag}: could not rerun cancelled workflow run ${id}${hint}: ${String(cause.message).split('\n')[0].slice(0, 200)}. Not tried again on this head`)
    }
  }
  return asked > 0
}

/**
 * Why a cancelled workflow run is not proven to be a plain cancel, or '' when its annotations were all read and
 * none names a timeout. Fail closed: no check run to read, a failed read and a full page are each a reason.
 * A RateLimitError is thrown on, since that read was never made.
 */
async function notACancel(ctx, repo, checkRunIds) {
  if (!Array.isArray(checkRunIds) || checkRunIds.length === 0) return 'the bot has no cancelled check run of it to read annotations from'
  for (const checkRunId of checkRunIds) {
    checkQuota(ctx)
    let annotations
    try {
      annotations = await ctx.github.listCheckRunAnnotations(repo.slug, checkRunId)
    } catch (cause) {
      if (cause instanceof RateLimitError) throw cause
      return `the annotations of check run ${checkRunId} could not be read (${String(cause.message).split('\n')[0].slice(0, 120)}), so nothing says it was a cancel and not a timeout`
    }
    if (!Array.isArray(annotations)) return `the annotations of check run ${checkRunId} could not be read, so nothing says it was a cancel and not a timeout`
    if (annotations.some((a) => TIMEOUT_ANNOTATION.test(`${a?.title ?? ''} ${a?.message ?? ''}`))) return `check run ${checkRunId} hit its timeout (its annotation says the job exceeded the maximum execution time), and a timeout is not rerun`
    if (annotations.length >= 100) return `check run ${checkRunId} has more annotations than 1 read returns, so nothing says it was a cancel and not a timeout`
  }
  return ''
}

/**
 * A `ready-to-merge` the bot added itself is no person's sign-off. Before the
 * gates run on such a pull request, the `## Next` claim must still hold and
 * the head must be the one the bot labelled; otherwise the label comes off
 * (live) and the pull request is left for a person. Dry run and observation
 * only say so.
 */
async function botLabelStillEarned(ctx, repo, pr, tag) {
  const prState = ctx.state.pr(repo.slug, pr.number)
  const bl = prState.botLabelled ?? (await botLabelFromMarker(ctx, repo, pr, prState))
  if (!bl) return true
  // A bump's label (plan row 1.492) rests on its head and its author, not on ## Next: Dependabot writes none.
  const { claim, refused } = bl.bump ? { claim: 'a Dependabot bump' } : draftClaim(pr)
  const moved = bl.sha !== pr.head.sha ? `the head moved from ${short(bl.sha)} to ${short(pr.head.sha)} after the bot labelled it` : null
  const why = moved ?? (bl.bump && pr.user?.login !== DEPENDABOT_LOGIN ? `the bot labelled it as a Dependabot bump and its author is ${pr.user?.login}` : claim ? null : refused ?? 'the ## Next merge line is gone')
  if (!why) return true
  ctx.say('info', `${tag}: not merging: ${READY_LABEL} was the bot's own and ${why}; removing the label and leaving it for a person`)
  if (ctx.dry) {
    ctx.say('info', `${tag}: would remove ${READY_LABEL}`)
    return false
  }
  await ctx.github.removeLabel(repo.slug, pr.number, READY_LABEL)
  delete prState.botLabelled
  // The comment marker stays on the pull request; without this, a label a
  // person adds later would be taken for the bot's again on every pass.
  // A bump whose head moved (a Dependabot rebase) is the bump path's again: its new head is gated and reviewed afresh, and
  // the bot's own unlabel is no person's take-back (takeBump reads the events).
  if (!(bl.bump && moved)) prState.takenBack = true
  ctx.state.save()
  return false
}

const listPaths = (paths) => `${paths.slice(0, 5).join(', ')}${paths.length > 5 ? ', ...' : ''}`

const controlPlaneComment = (paths, what) =>
  `Ship bot will not ${what}: it changes control-plane paths, which change what merges unattended (plan row 1.12):\n\n${paths.slice(0, 20).map((p) => `- \`${p}\``).join('\n')}${paths.length > 20 ? '\n- ...' : ''}\n\n${
    what === 'merge this'
      ? `The bot readied this pull request, so relabelling it does not lift this on any later commit. A session that has read the diff moves the change to a fresh pull request and labels that one.`
      : `The session that owns this pull request marks it ready and adds \`${READY_LABEL}\` itself, after reading the diff and a clean or triaged review.`
  }`

/**
 * Did the bot ready or label this pull request itself? From the state file,
 * or, when that was lost, from the bot's own draft-ready comment. Once true it
 * stays true: `takenBack` (set when a label comes off, by a person or by the
 * bot itself after a push) decides only who owns a later label, never
 * whether these guards apply, since every session labels as the owner's
 * login (round 2 on #156). A control-plane change that must merge goes in a
 * fresh pull request.
 */
async function botReadiedIt(ctx, repo, pr) {
  const prState = ctx.state.pr(repo.slug, pr.number)
  if (prState.botLabelled || prState.botReadied) return true
  const comments = await ctx.github.listIssueComments(repo.slug, pr.number)
  const own = comments.filter((c) => isBotLogin(ctx, c.user) && isOwnLabelComment(c.body))
  const found = own.length > 0
  if (found) {
    const bump = own.some((c) => String(c.body ?? '').startsWith(BUMP_LABEL_COMMENT))
    prState.botReadied = { sha: null, at: 'rebuilt-from-draft-ready-comment', ...(bump ? { bump: true } : {}) }
    ctx.state.save()
  }
  return found
}

/**
 * The state file can be lost; the bot's own draft-ready comment cannot. With
 * no record, a `ship-bot:labelled:<sha>` marker on the pull request (written
 * with the draft-ready comment only when the bot added the label) means the
 * label was the bot's, and the record is rebuilt from it. It fails
 * closed: a person who took the pull request back after a state loss gets
 * their label removed once and adds it again (the record of the take-back
 * was in the same file).
 */
async function botLabelFromMarker(ctx, repo, pr, prState) {
  if (prState.takenBack) return null
  const comments = await ctx.github.listIssueComments(repo.slug, pr.number)
  const re = /<!-- ship-bot:labelled:([0-9a-f]{40}) -->/
  // Only the bot's own comment counts: posted as the bot's login and starting
  // with its text. Anyone can comment a hidden marker otherwise.
  const found = comments
    .filter((c) => isBotLogin(ctx, c.user) && isOwnLabelComment(c.body))
    .map((c) => ({ sha: re.exec(c.body ?? '')?.[1], bump: String(c.body ?? '').startsWith(BUMP_LABEL_COMMENT) }))
    .filter((m) => m.sha)
    .pop()
  if (!found) return null
  // A bump's label the bot took off when the head moved records no take-back, so a label now on a later head may be a
  // person's: it is, unless the newest `labeled` event is the bot's own App (H1 of the row 1.492 Fable read).
  // With a user token the bot's own label can't be told from a person's: keep the record, so a moved head is stripped once (fail closed).
  if (found.bump && found.sha !== pr.head?.sha && ctx.config.githubApp) {
    const lastLabel = (await ctx.github.listIssueEvents(repo.slug, pr.number)).filter((e) => e?.event === 'labeled' && e.label?.name === READY_LABEL).pop()
    if (!isAppActor(ctx, lastLabel?.actor)) {
      prState.takenBack = true
      ctx.state.save()
      ctx.say('debug', `${repo.slug}#${pr.number}: ${READY_LABEL} on ${short(pr.head?.sha)} is a person's (the bot's bump label was on ${short(found.sha)})`)
      return null
    }
  }
  prState.botLabelled = { sha: found.sha, at: 'rebuilt-from-comment-marker', ...(found.bump ? { bump: true } : {}) }
  ctx.state.save()
  ctx.say('debug', `${repo.slug}#${pr.number}: ${READY_LABEL} is the bot's own (rebuilt from its comment marker on ${short(found.sha)})`)
  return prState.botLabelled
}

/**
 * Is this comment author the bot itself? With a user token the bot posts as
 * an allowlisted login. As a GitHub App it posts as `<slug>[bot]`; when the
 * config has no slug, any `[bot]` login of type Bot is taken as it (only an
 * App installed on the repository can post as one).
 */
function isBotLogin(ctx, user) {
  const login = user?.login ?? ''
  if (ctx.config.allowedAuthors.includes(login)) return true
  const app = ctx.config.githubApp
  if (!app) return false
  if (app.slug) return login === `${app.slug}[bot]`
  return user?.type === 'Bot' && login.endsWith('[bot]')
}

export const DRAFT_READY_COMMENT = 'Ship-bot: gates clean, marking ready and labelling; merges on the next pass'
export const BUMP_LABEL_COMMENT = 'Ship-bot: Dependabot bump with green checks and a clean Claude review; labelling, merges on the next pass'
export const BUMP_GAVE_UP_COMMENT = 'Ship-bot asked for a Claude review of this Dependabot head and none has landed'
const BUMP_CLEAN_WHY = 'The bot labelled this Dependabot bump itself, so nobody read its findings'
/** The bot's own comment that came with a label it added: a readied draft's or a bump's. */
const isOwnLabelComment = (body) => [DRAFT_READY_COMMENT, BUMP_LABEL_COMMENT].some((p) => String(body ?? '').startsWith(p))

/**
 * A green Dependabot bump (plan row 1.492; lib/drafts.mjs). The bot asks for the Claude review of its head with a
 * `claude review` comment (the reviewer runs on `issue_comment` with the base branch's workflow and secrets; Dependabot's own
 * runs get none), again when none lands (nextBumpReviewAsk), and adds `ready-to-merge` once every check is green and the review
 * of that head is clean with no thread on it. The merge path then takes it like any labelled pull request, on a clean review
 * only, and takes the label off if the head moves. A bump that changes anything but manifests and lockfiles, has a commit that
 * isn't Dependabot's, has findings, or had the label taken off by a person is left for a person.
 */
async function processBump(ctx, repo, listed, defaultBranch) {
  const skip = bumpIneligibleReason(listed, repo, defaultBranch, READY_LABEL, ctx.config.allowedAuthors)
  if (skip) {
    ctx.say('debug', `${repo.slug}#${listed.number}: Dependabot bump ignored (${skip})`)
    return
  }
  // A bump that cannot be read or written is logged and left; it must not stop the pull requests after it.
  try {
    await takeBump(ctx, repo, listed, defaultBranch)
  } catch (cause) {
    if (cause instanceof RateLimitError) throw cause
    ctx.say('warn', `${repo.slug}#${listed.number}: Dependabot bump left alone after an error: ${ctx.redactor.apply(cause.message)}`)
  }
}

/**
 * Is this event actor the bot's own App? By its exact `<slug>[bot]` login; with an App and no slug in the config, any actor of
 * type Bot (only an App installed on the repository acts as one). With a user token the bot acts as a person's login, so
 * nothing it does can be told from a person's, and every label change counts as a person's (fail closed).
 */
function isAppActor(ctx, actor) {
  const app = ctx.config.githubApp
  if (!app) return false
  if (app.slug) return actor?.login === `${app.slug}[bot]`
  return actor?.type === 'Bot' && String(actor?.login ?? '').endsWith('[bot]')
}

/**
 * Did a person take `ready-to-merge` off after the bot had put it on? Read from the events, so a lost state file doesn't make
 * the bump the bot's again. A person removing their own label before the bot ever labelled is no take-back, nor is any other label.
 */
function labelTakenOffByPerson(ctx, events) {
  // With a user token the bot's own label changes look like a person's: every take-off counts (fail closed).
  if (!ctx.config.githubApp) return (events ?? []).some((e) => e?.event === 'unlabeled' && e.label?.name === READY_LABEL)
  let botLabelled = false
  for (const e of events ?? []) {
    if (e?.label?.name !== READY_LABEL) continue
    if (e.event === 'labeled' && isAppActor(ctx, e.actor)) botLabelled = true
    if (e.event === 'unlabeled' && botLabelled && !isAppActor(ctx, e.actor)) return true
  }
  return false
}

async function takeBump(ctx, repo, listed, defaultBranch) {
  checkQuota(ctx)
  const pr = await ctx.github.getPull(repo.slug, listed.number)
  const sha = pr.head?.sha
  const tag = `${repo.slug}#${pr.number} (${short(sha)}, Dependabot)`
  const skip2 = bumpIneligibleReason(pr, repo, defaultBranch, READY_LABEL, ctx.config.allowedAuthors) ?? unmergeableReason(pr)
  if (skip2) {
    ctx.say('debug', `${tag}: bump ignored (${skip2})`)
    return
  }
  // A person who took the label off has taken the bump back, the state file lost or not.
  if (ctx.state.data.prs[`${repo.slug}#${pr.number}`]?.takenBack || labelTakenOffByPerson(ctx, await ctx.github.listIssueEvents(repo.slug, pr.number))) {
    ctx.say('debug', `${tag}: bump left alone (a person took ${READY_LABEL} off after the bot added it; it is theirs now)`)
    return
  }
  if (ctx.config.githubApp && !ctx.config.githubApp.slug && !ctx.noSlugSaid) {
    ctx.noSlugSaid = true
    ctx.say('warn', `githubApp.slug is not set, so the bot knows its own label changes only as some App's: set it to the App's slug so a Dependabot rebase is told from a person's take-back`)
  }
  const files = await ctx.github.listPullFiles(repo.slug, pr.number)
  const problem = bumpContentProblem({
    files,
    commits: await ctx.github.listPullCommits(repo.slug, pr.number),
    sha,
    slug: repo.slug,
    changedFiles: pr.changed_files,
  })
  // A paused server path (pausedIfChanged: promptboi, ssatcy) is the owner's to merge (shipping.md "Push, tag and deploy").
  const paused = problem ? [] : pausingFiles(repo, files.flatMap((f) => [f.filename, f.previous_filename].filter(Boolean)))
  const why = problem ?? (paused.length > 0 ? `it changes paused paths (${listPaths(paused)}), whose merge is the owner's` : null)
  if (why) {
    ctx.say('info', `${tag}: not labelling the bump: ${why}; a person labels it`)
    return
  }
  const headState = ctx.state.head(repo.slug, pr.number, sha, ctx.clock.now().toISOString())
  const result = await evaluatePull(ctx, repo, pr, { headState, draft: true, requireClean: true, cleanWhy: BUMP_CLEAN_WHY })
  ctx.board.gated(repo.slug, pr, result, headState)
  if (!result.ready) {
    for (const block of result.blocks) ctx.say(block.kind === 'wait' || block.kind === 'request' ? 'debug' : 'info', `${tag}: not labelling the bump: ${block.reason}`)
    if (result.blocks.some((b) => b.kind === 'request')) await askBumpReview(ctx, repo, pr, headState, tag)
    return
  }
  ctx.say('info', `${tag}: checks green and the Claude review is clean: labelling ${READY_LABEL}`)
  // The marker says the label is the bot's own; it is how the fact survives a lost state file (botLabelFromMarker).
  await postOnce(ctx, repo, pr.number, sha, 'bump-labelled', `${BUMP_LABEL_COMMENT}\n\n${marker('labelled', sha)}`)
  if (ctx.dry) {
    ctx.say('info', `${tag}: would add ${READY_LABEL}`)
    return
  }
  await ctx.github.addLabels(repo.slug, pr.number, [READY_LABEL])
  // Recorded only once the label is really on: a failed addLabels with a record saved would read as a take-back next pass.
  const prState = ctx.state.pr(repo.slug, pr.number)
  prState.botLabelled = { sha, at: ctx.clock.now().toISOString(), bump: true }
  ctx.state.save()
  ctx.say('info', `${tag}: labelled ${READY_LABEL}; the merge path takes it next pass`)
}

/** A review run starts within seconds of its comment. The margins cover this Mac's clock and a slow start at GitHub; asks are an hour apart. */
const ASK_RUN_BEFORE_MS = 10 * 60000
const ASK_RUN_AFTER_MS = 30 * 60000
/** More runs than this for one ask are not read: the ask counts. */
const ASK_RUNS_MAX = 10

/**
 * Did the review this ask started reach the model (plan row 1.797)? False only when a failed run of that time, whose log names
 * this pull request and head, ended in an error with no token used, and no other such run used any. Everything else is true,
 * so the ask counts: no run found, one not finished or cancelled, a log that can't be read. A RateLimitError is thrown on,
 * since that read was never made. Nothing of the log is repeated.
 */
async function askedReviewRan(ctx, repo, pr, askedAt) {
  const at = Date.parse(askedAt)
  if (!Number.isFinite(at)) return true
  let neverRan = false
  try {
    checkQuota(ctx)
    // The run carries the pull request's title; its jobs' log settles which pull request and head it was.
    const runs = (await ctx.github.listCommentRuns(repo.slug, at - ASK_RUN_BEFORE_MS, at + ASK_RUN_AFTER_MS)).filter((r) => r?.display_title === pr.title && !['success', 'skipped'].includes(r.conclusion))
    if (runs.length > ASK_RUNS_MAX) return true
    for (const run of runs) {
      if (run.conclusion !== 'failure') return true
      const job = (await ctx.github.listRunJobs(repo.slug, run.id)).find((j) => j?.conclusion === 'failure' && /(?:^|\/ )review$/.test(j.name ?? ''))
      const usage = job ? reviewRunUsage(await ctx.github.getJobLog(repo.slug, job.id)) : null
      if (!usage) return true
      if (usage.pr !== pr.number || usage.head !== pr.head.sha) continue
      if (usage.ran) return true
      neverRan = true
    }
  } catch (cause) {
    if (cause instanceof RateLimitError) throw cause
    ctx.say('debug', `${repo.slug}#${pr.number}: could not read a review run the bot asked for, so that ask counts: ${ctx.redactor.apply(String(cause.message).split('\n')[0].slice(0, 200))}`)
    return true
  }
  return !neverRan
}

/** Ask for the review of a bump head (nextBumpReviewAsk), or say once that the asks ran out. */
async function askBumpReview(ctx, repo, pr, headState, tag) {
  const sha = pr.head.sha
  const next = () => nextBumpReviewAsk(headState.comments, ctx.clock.now().getTime(), headState.reviewRan)
  let step = next()
  if (step.judge) {
    // Each ask's run is read once, when its hour is up, and the answer kept.
    headState.reviewRan ??= {}
    for (const key of step.judge) {
      headState.reviewRan[key] = await askedReviewRan(ctx, repo, pr, headState.comments[key])
      ctx.state.save()
      if (!headState.reviewRan[key]) ctx.say('info', `${tag}: the review run of ${key} ended before the model ran, so that ask doesn't count`)
    }
    step = next()
  }
  if (step.wait) return ctx.say('debug', `${tag}: review asked for; asking again in ${step.wait} minute(s) if none has landed`)
  if (step.exhausted) {
    ctx.board.decide(repo.slug, pr.number)
    ctx.say('info', `${tag}: no Claude review landed after the bot asked ${step.exhausted} times, the first at least ${BUMP_REVIEW_DAYS} days ago; a person looks`)
    await postOnce(ctx, repo, pr.number, sha, 'bump-review-gave-up', `${BUMP_GAVE_UP_COMMENT} after ${step.exhausted} requests, the first at least ${BUMP_REVIEW_DAYS} days ago. It asks no more. Check the claude-review runs on this repository, then comment \`claude review\` here, or label it yourself after reading the diff.`)
    return
  }
  ctx.say('info', `${tag}: checks green; asking for the Claude review of this head (${step.key})`)
  // A plain `claude review` line (the trigger matches a whole line), followed only by the hidden marker.
  await postOnce(ctx, repo, pr.number, sha, step.key, 'claude review')
}

/**
 * A draft the bot owns (lib/drafts.mjs) is marked ready and labelled once the
 * same gates a labelled pull request must pass are clean on its head; the
 * merge path takes it on the next pass. Marking ready is a write, so an
 * observed repository and a dry run only say what they would do.
 */
async function processDraft(ctx, repo, listed, defaultBranch) {
  const skip = draftIneligibleReason(listed, repo, defaultBranch, ctx.config.allowedAuthors)
  if (skip) {
    ctx.say('debug', `${repo.slug}#${listed.number}: draft ignored (${skip})`)
    return
  }
  // A draft that cannot be read or written is logged and left; it must not
  // stop the labelled pull requests after it in the same repository.
  try {
    await takeDraft(ctx, repo, listed, defaultBranch)
  } catch (cause) {
    ctx.say('warn', `${repo.slug}#${listed.number}: draft left alone after an error: ${ctx.redactor.apply(cause.message)}`)
  }
}

async function takeDraft(ctx, repo, listed, defaultBranch) {
  const pr = await ctx.github.getPull(repo.slug, listed.number)
  const sha = pr.head?.sha
  const tag = `${repo.slug}#${pr.number} (${short(sha)}, draft)`
  const skip2 = draftIneligibleReason(pr, repo, defaultBranch, ctx.config.allowedAuthors) ?? unmergeableReason(pr)
  if (skip2) {
    ctx.say('debug', `${tag}: draft ignored (${skip2})`)
    return
  }
  if (ctx.state.data.prs[`${repo.slug}#${pr.number}`]?.takenBack) {
    ctx.say('debug', `${tag}: draft left alone (a person took ${READY_LABEL} off; it is theirs now)`)
    return
  }
  const { claim, refused } = draftClaim(pr)
  if (!claim) {
    ctx.say('debug', `${tag}: draft left alone (${refused ?? 'no merge line under ## Next'})`)
    return
  }
  // A draft that changes the gates, CI or the bot itself waits for a person
  // (plan row 1.12). The file list is read for this head; a push after it
  // moves the head, and processPull drops a bot label from a moved head.
  const touched = controlPlaneFiles(await ctx.github.listPullFiles(repo.slug, pr.number), repo.slug)
  if (touched.length > 0) {
    await readyForReview(ctx, repo, pr, { tag, claim, touched })
    return
  }
  const headState = ctx.state.head(repo.slug, pr.number, sha, ctx.clock.now().toISOString())
  const result = await evaluatePull(ctx, repo, pr, { headState, draft: true, requireClean: repo.mode === 'deploy' })
  ctx.board.gated(repo.slug, pr, result, headState)
  await syncNeedsFix(ctx, repo, pr, result)
  if (!result.ready) {
    for (const block of result.blocks) {
      ctx.say(block.kind === 'wait' ? 'debug' : 'info', `${tag}: not marking ready (${claim}): ${block.reason}`)
      // Once per head: the review request is a plain `claude review` line (the
      // trigger matches a whole line), followed only by the hidden marker.
      if (block.kind === 'request') await postOnce(ctx, repo, pr.number, sha, block.key, 'claude review')
      // A draft at the 3-head stop (row 1.373) gets the hold reason once per head, as a labelled PR does.
      if (block.key === 'three-head-stop') await postOnce(ctx, repo, pr.number, sha, block.key, block.reason)
    }
    return
  }
  ctx.say('info', `${tag}: gates clean (${claim}): marking ready and labelling ${READY_LABEL}`)
  // The second marker says the label is the bot's own; it is how the fact
  // survives a lost state file (botLabelFromMarker). Absent when a person
  // had already labelled the draft.
  const prState = ctx.state.pr(repo.slug, pr.number)
  const botOwnsLabel = Boolean(prState.botLabelled) || !(pr.labels ?? []).some((l) => l.name === READY_LABEL)
  await postOnce(ctx, repo, pr.number, sha, 'draft-ready', `${DRAFT_READY_COMMENT}${botOwnsLabel ? `\n\n${marker('labelled', sha)}` : ''}`)
  if (ctx.dry) {
    ctx.say('info', `${tag}: would mark ready and add ${READY_LABEL}`)
    return
  }
  // Label first: a labelled draft is retried next pass if marking ready
  // fails, while a ready pull request with no label would never be looked at
  // again (reviewer finding on #119).
  // Remembered on the pull request, not the head: the label is the bot's
  // own, so processPull re-reads ## Next and refuses once the claim is gone
  // or the head has moved (reviewer finding on #119, round 7).
  // A label a person had already put on the draft stays theirs. A label the
  // bot owns is re-recorded with this head: after a failed markReady and a
  // new push, the old sha would strand the pull request (round 11 on #119).
  await ctx.github.addLabels(repo.slug, pr.number, [READY_LABEL])
  // Recorded only once the label is really on: a failed addLabels with a
  // record already saved would read as a person's take-back next pass.
  if (botOwnsLabel) {
    prState.botLabelled = { sha, at: ctx.clock.now().toISOString() }
    ctx.state.save()
  }
  await ctx.github.markReady(pr.node_id)
  // Remembered whoever owns the label: a draft a person had labelled is still
  // one the bot readied, so the merge path keeps its guards (round 1 on #156).
  prState.botReadied = { sha, at: ctx.clock.now().toISOString() }
  // Leaving draft fires ready_for_review. The run appears among the checks but
  // skips when this head already has a verdict from its draft-time review
  // (claude-review.yml, one review per head); processPull holds the head until
  // that run has had time to appear (reviewer finding on #119).
  headState.readiedAt = ctx.clock.now().toISOString()
  ctx.state.save()
  ctx.say('info', `${tag}: marked ready and labelled ${READY_LABEL}; the merge path takes it next pass`)
}

export const CONTROL_PLANE_READY_COMMENT = 'Ship-bot: checks green, marking ready so the Claude review of this commit starts. No label from the bot'

/**
 * A control-plane draft whose `## Next` says merge (plan row 1.59). The order for such a pull request is ready,
 * then the review that leaving draft starts, then a label on a clean read of that review. The bot takes the first
 * step and holds the second; the label stays a person's (plan row 1.12: a change to what merges unattended is
 * read by someone before it merges). So this never adds `ready-to-merge`, never posts DRAFT_READY_COMMENT and
 * never sets `botReadied`: the merge path's guards on a pull request the bot readied are for the other kind.
 *
 * It marks the draft ready once per pull request, when every gate but the review is clean on its head, and only
 * in a repository with the Claude reviewer (without one there is no review to start). A draft that already
 * carries `ready-to-merge` is left alone: that label came before the review, and readying it would let it merge.
 * A draft the bot readied once and someone made a draft again is theirs.
 */
async function readyForReview(ctx, repo, pr, { tag, claim, touched }) {
  const sha = pr.head.sha
  const paths = listPaths(touched)
  const prState = ctx.state.pr(repo.slug, pr.number)
  const leave = (why, level = 'debug') => ctx.say(level, `${tag}: draft left alone (${claim}): it changes control-plane paths (${paths}); ${why}`)
  if (!repo.claudeReview) {
    leave('a person labels it', 'info')
    await postOnce(ctx, repo, pr.number, sha, 'control-plane', controlPlaneComment(touched, 'mark this draft ready'))
    return
  }
  if ((pr.labels ?? []).some((l) => l.name === READY_LABEL)) return leave(`it already carries ${READY_LABEL}, from before its review; a person marks it ready`, 'info')
  if (prState.readiedForReview) return leave(`the bot marked it ready for review once (${prState.readiedForReview.at}) and it is a draft again; it is a person's now`)
  if (!pr.node_id) return leave('GitHub gave no node id to mark it ready with', 'warn')
  const headState = ctx.state.head(repo.slug, pr.number, sha, ctx.clock.now().toISOString())
  const result = await evaluatePull(ctx, repo, pr, { headState, draft: true, skipReview: true })
  ctx.board.gated(repo.slug, pr, { ...result, ready: false }, headState)
  if (!result.ready) {
    for (const block of result.blocks) ctx.say(block.kind === 'wait' ? 'debug' : 'info', `${tag}: not marking ready for review (${claim}): ${block.reason}`)
    return
  }
  // Whatever happens next, this row is a person's decision: the bot adds no label here.
  ctx.board.decide(repo.slug, pr.number)
  if (ctx.dry) return ctx.say('info', `${tag}: would mark ready so its Claude review starts (${claim}); it changes control-plane paths (${paths}), so no label: a person labels it after reading the diff and a clean review`)
  // The comment goes first, as in takeDraft: once the draft is ready this code never runs for it again, so a comment that failed after
  // markReady would never be posted. It is once per head, so a markReady that fails and is retried does not repeat it.
  await postOnce(ctx, repo, pr.number, sha, 'control-plane-ready', `${CONTROL_PLANE_READY_COMMENT}: this changes control-plane paths, which change what merges unattended (plan row 1.12):\n\n${touched.slice(0, 20).map((p) => `- \`${p}\``).join('\n')}${touched.length > 20 ? '\n- ...' : ''}\n\nA person adds \`${READY_LABEL}\` after reading the diff and a clean review of this commit. The bot then merges it like any labelled pull request.`)
  await ctx.github.markReady(pr.node_id)
  const at = ctx.clock.now().toISOString()
  prState.readiedForReview = { sha, at }
  // Should a person label it at once, the merge path still gives the ready-for-review review time to start.
  headState.readiedAt = at
  ctx.state.save()
  ctx.say('info', `${tag}: checks green (${claim}): marked ready so the Claude review of this head starts. It changes control-plane paths (${paths}), so the bot adds no label: a person labels it after reading the diff and a clean review`)
}

/**
 * Can this Mac reach what deploys need (ssh to the NAS and the Docker host)?
 * Run once per pass, before the first merge in a deploy-mode repo. A LaunchAgent
 * may lack the keychain-held ssh key or a fresh Tailscale login that a person's
 * terminal has; finding that out after merging would leave a merged,
 * undeployed commit. On failure no deploy-mode repo merges this pass;
 * merge-only repos carry on.
 */
async function deployPreflight(ctx) {
  if (ctx.preflightResult) return ctx.preflightResult
  const steps = ctx.config.preflight
  if (ctx.dry) {
    if (steps.length > 0) {
      ctx.say('info', `would run the deploy preflight before merging: ${steps.map((s) => s.command.join(' ')).join('; ')}`)
    }
    ctx.preflightResult = { ok: true }
    return ctx.preflightResult
  }
  for (const step of steps) {
    const minutes = step.timeoutMinutes ?? 1
    const result = await ctx.runner.run({
      kind: 'preflight',
      cmd: step.command[0],
      args: step.command.slice(1),
      env: ctx.baseEnv,
      timeoutMs: minutes * 60 * 1000,
    })
    if (!succeeded(result)) {
      // Tailscale SSH stopped the login for a browser check only the owner can
      // approve: the link goes in the log and the notification, and comes back
      // within minutes rather than an hour, since each attempt's link expires.
      const link = tailscaleApprovalLink(`${result.stderr ?? ''}`)
      if (link) {
        ctx.preflightResult = { ok: false, reason: `"${step.name}" is waiting for a Tailscale approval: ${link}` }
        ctx.say('error', `deploy preflight: approve SSH for "${step.name}" at ${link} . No deploy-mode repo merges until it is approved.`)
      } else {
        const how = result.timedOut ? `timed out after ${minutes} min` : result.error ? `could not start (${result.error})` : `exited ${result.code}`
        const detail = ctx.redactor.apply(`${result.stderr ?? ''}`.trim().split('\n').pop() ?? '')
        ctx.preflightResult = { ok: false, reason: `"${step.name}" ${how}${detail ? `: ${detail}` : ''}` }
        ctx.say('error', `deploy preflight failed: ${ctx.preflightResult.reason}. No deploy-mode repo merges this pass.`)
      }
      const last = ctx.state.data.preflightNotifiedAt
      const every = (link ? 10 : 60) * 60 * 1000
      if (!last || ctx.clock.now().getTime() - new Date(last).getTime() >= every) {
        ctx.state.data.preflightNotifiedAt = ctx.clock.now().toISOString()
        ctx.state.save()
        await notify(ctx, link ? `Approve SSH for ${step.name}: ${link}` : `deploy preflight failed (${step.name}); nothing is being deployed`, true)
      }
      return ctx.preflightResult
    }
  }
  ctx.preflightResult = { ok: true }
  return ctx.preflightResult
}

/**
 * After a merge into a repository that installed tools run from (.github's
 * gates-main, ops' tools-main), move that worktree to origin/main. A refusal
 * or failure is logged and sent to the owner's phone: a stale gate reads clean
 * reviews as `not-run`, and a stale Herdr runs without its fixes.
 */
async function advanceTools(ctx, repo) {
  const wt = toolWorktreeFor(ctx.config, repo)
  if (!wt) return
  const git = (args, { timeoutMs = 30_000 } = {}) => ctx.runner.run({ kind: 'workspace', cmd: 'git', args, env: ctx.baseEnv, timeoutMs })
  let result
  try {
    result = await advanceGatesWorktree({ path: wt.path, git })
  } catch (cause) {
    result = { ok: false, reason: `unexpected error: ${cause.message}` }
  }
  if (result.ok) {
    const cleared = result.cleared ? `, after clearing ${result.cleared.length} untracked files identical to the committed ones` : ''
    ctx.say('info', `${wt.tools}: ${wt.path} ${result.changed ? 'advanced to' : 'already at'} origin/main ${short(result.sha)}${cleared}`)
    // The worktree is at origin/main. A row that installs a command from it (a `refresh`) now brings that install up to it. This runs even when the
    // checkout did not move: it is idempotent, and a refresh that failed after an earlier advance would otherwise never be retried.
    if (wt.refresh) result = await refreshTools(ctx, wt)
    if (result.ok) {
      if (ctx.state.data.toolsRefused?.[wt.name]) {
        delete ctx.state.data.toolsRefused[wt.name]
        ctx.state.save()
      }
      return
    }
  }
  ctx.say('error', `${wt.tools} not advanced: ${result.reason}`)
  // One notification per distinct reason: a clash that needs a person would otherwise ring on every merge.
  const memo = (ctx.state.data.toolsRefused ??= {})
  if (memo[wt.name] === result.reason) return
  memo[wt.name] = result.reason
  ctx.state.save()
  await notify(ctx, `${wt.tools} are stale after a ${repo.slug} merge: ${result.reason}`, true)
}

/** Runs a row's `refresh` command in its tool worktree. A timeout, a spawn error or a non-zero exit is a failure that names the first line of what it said. */
async function refreshTools(ctx, wt) {
  const [cmd, ...args] = wt.refresh
  const r = await ctx.runner.run({ kind: 'workspace', cmd, args, cwd: wt.path, env: ctx.baseEnv, timeoutMs: (wt.refreshTimeoutMinutes ?? 15) * 60_000 })
  if (r.code === 0 && !r.timedOut && !r.error) {
    const last = String(r.stdout ?? '').trim().split('\n').filter(Boolean).at(-1)
    ctx.say('info', `${wt.tools}: refreshed${last ? `: ${last}` : ''}`)
    return { ok: true }
  }
  const said = String(r.stderr || r.stdout || r.error || '').trim().split('\n').filter(Boolean).at(-1) ?? 'no output'
  const why = r.timedOut ? `the refresh command timed out after ${wt.refreshTimeoutMinutes ?? 15} minutes` : `the refresh command failed (${r.code === null || r.code === undefined ? (r.signal ? `killed by ${r.signal}` : `error: ${r.error ?? "no exit code"}`) : `exit ${r.code}`}): ${ctx.redactor.apply(said)}`
  return { ok: false, reason: `${wt.path} is at origin/main but ${why}` }
}

/**
 * Says, every pass, when the installed bot is behind the last origin/main
 * commit touching ship-bot/ or scripts/, and sends one notification per such
 * commit (state `ownInstall.notifiedFor`). It never stops the pass, and it
 * returns what it found: while that is not `current`, processPull merges no
 * pull request that changes control-plane paths. No .github row or a failed
 * read is `unknown`, which holds them the same way.
 *
 * The clone's origin/main is only as new as its last fetch, so it is checked
 * against GitHub's main (one API read a pass). When it lags, or gates-main was
 * refused after an earlier merge (`toolsRefused`), a live pass tries the
 * advance again, which fetches. Still lagging or refused is `unknown`. A
 * RateLimitError is thrown on, and the caller stops the pass.
 *
 * @returns {Promise<{state: 'current'} | {state: 'stale', latest: string} | {state: 'unknown', reason: string}>}
 */
async function checkOwnInstall(ctx, installedSha) {
  const row = ctx.config.repos.find((r) => r.slug === GATES_REPO)
  const wt = row && toolWorktreeFor(ctx.config, row)
  if (!wt) {
    const r = { state: 'unknown', reason: `no ${GATES_REPO} row with a tools worktree in the config` }
    ctx.say('warn', `installed ship-bot freshness not known: ${r.reason}`)
    return r
  }
  const git = (args) => ctx.runner.run({ kind: 'git-read', cmd: 'git', args, env: ctx.baseEnv, timeoutMs: 15_000 })
  let r
  try {
    const mainSha = await ctx.github.getBranchSha(GATES_REPO, 'main')
    const refused = () => ctx.state.data.toolsRefused?.[wt.name]
    const read = async () => (refused() ? { state: 'unknown', lagging: true, reason: `${wt.name} was not advanced (${refused()})` } : ownInstallFreshness({ path: wt.path, installedSha, git, mainSha }))
    r = await read()
    if (r.lagging && !ctx.dry) {
      await advanceTools(ctx, row)
      r = await read()
    }
  } catch (cause) {
    if (cause instanceof RateLimitError) throw cause
    r = { state: 'unknown', reason: `unexpected error: ${cause.message}` }
  }
  if (r.state === 'unknown') {
    ctx.say('warn', `installed ship-bot freshness not known: ${r.reason}`)
    return r
  }
  if (r.state === 'current') {
    delete ctx.state.data.ownInstall?.held
    delete ctx.state.data.ownInstall?.stuck
    return r
  }
  const text = `installed ship-bot (${short(installedSha)}) is behind origin/main: ${short(r.latest)} changed what install.sh copies, so the bot runs old code until it is reinstalled`
  ctx.say('warn', text)
  const memo = (ctx.state.data.ownInstall ??= {})
  if (memo.notifiedFor === r.latest || ctx.dry) return r
  // While the bot can still install that commit itself, this is not news: the owner hears only when
  // self-install is off, has refused it (a refusal sends its own message as well), or is stuck on
  // something that no later pass clears by itself.
  const block = selfInstallBlock(ctx, r.latest, installedSha)
  if (block?.kind !== 'stuck') delete memo.stuck
  if (!block || block.kind === 'wait' || block.kind === 'finish') return r
  if (block.kind === 'stuck') {
    // One stuck pass can be a hand install that moved the link just after this pass started: the alert waits for a second in a row.
    const count = (memo.stuck?.latest === r.latest ? memo.stuck.count : 0) + 1
    memo.stuck = { latest: r.latest, count }
    if (count < 2) return r
  }
  memo.notifiedFor = r.latest
  ctx.state.save()
  await notify(ctx, text, true)
  return r
}

/**
 * The paths whose change means the LaunchAgent or the install itself changes: a hand install, never a
 * self-install. resolve-node.sh picks the Node the plist names, and only install.sh writes the plist.
 */
export const HAND_INSTALL_PATHS = ['ship-bot/install.sh', 'ship-bot/launchd-load.sh', 'scripts/lib/resolve-node.sh']

/** Loads the live config with a version's own loadConfig. The paths are arguments, never spliced into the script. */
const CONFIG_CHECK = "const [lib, config] = process.argv.slice(1); const { pathToFileURL } = await import('node:url'); try { (await import(pathToFileURL(lib).href)).loadConfig(config) } catch (e) { console.error(e.message); process.exit(1) }"

/** The last line of `text` that is a JSON object holding `key`, or null. */
function jsonLine(text, key) {
  for (const line of String(text ?? '').trim().split('\n').reverse()) {
    try {
      const v = JSON.parse(line)
      if (v !== null && typeof v === 'object' && key in v) return v
    } catch {
      // Not this line.
    }
  }
  return null
}

/**
 * What stops this pass from installing commit `latest`, or null when nothing does.
 *   never   it will not happen without a person: dry, no version link, the off switch, an unreadable marker, a refusal
 *   wait    a normal wait that the next passes end: a swap or a probation that is this version's own
 *   finish  a rollback moved the link back to `from` and was killed before its record: selfInstall finishes it
 *   stuck   nothing in the bot clears it: a probation whose version the link no longer names, or a link
 *           that names another version than the one running
 * `never` lets the behind-main alert through at once, `stuck` from its second pass in a row; `stuck` also counts toward the long-deferral message.
 * @returns {null | {kind: 'never' | 'wait' | 'finish' | 'stuck', why: string}}
 */
function selfInstallBlock(ctx, latest, installedSha) {
  const si = ctx.selfInstall
  const never = (why) => ({ kind: 'never', why })
  if (ctx.dry) return never('a dry run installs nothing')
  if (!si) return never('this bot does not run through a version link (a hand install sets one up)')
  if (isOff(si.home, si.fs)) return never(`${OFF_FILE} is present`)
  let marker
  let linked
  try {
    marker = readMarker(si.home, si.fs)
    linked = currentVersion(si.home, si.fs)
  } catch (cause) {
    return never(cause.message)
  }
  const refused = marker.refused?.[latest]
  if (refused) return never(`it was refused at ${refused.step} (${refused.reason}) and needs a hand install`)
  const app = join(si.home, 'app')
  if (marker.phase === 'swapping') return { kind: 'wait', why: `${short(marker.sha)} is in swapping` }
  if (marker.phase === 'probation' && linked !== marker.sha) {
    if (linked === marker.from && linked === installedSha) return { kind: 'finish', why: `${short(marker.sha)} is in probation, but ${app} is back at ${short(marker.from)}: a rollback was interrupted` }
    return { kind: 'stuck', why: `${short(marker.sha)} is in probation, but ${app} names ${linked ? short(linked) : 'no version'}, neither it nor the version before it (${short(marker.from)}); a hand install (ship-bot/install.sh) clears it` }
  }
  if (linked !== installedSha) return { kind: 'stuck', why: `${app} does not name this version (${short(installedSha)})` }
  if (marker.phase === 'probation') return { kind: 'wait', why: `${short(marker.sha)} is in probation` }
  return null
}

/**
 * Count one more pass that commit `latest` waited, in the marker's `deferred`.
 * At DEFER_NOTIFY_AT the owner hears, once per commit: a deferral, a backoff
 * pass and a stuck skip all count, so none of them waits in silence for ever.
 * @returns {object} the `deferred` record
 */
function countDeferral(ctx, marker, latest, { what, last, installedSha }) {
  const d = marker.deferred?.latest === latest ? marker.deferred : { latest, count: 0 }
  d.count += 1
  marker.deferred = d
  if (d.count >= DEFER_NOTIFY_AT && !d.notified) {
    d.notified = true
    queueNotice(marker, `ship-bot self-install of ${what} has been deferred ${d.count} passes in a row (last ${last}). The installed ${short(installedSha)} keeps running.`, ctx.clock.now())
    ctx.noticesQueued = true
  }
  return d
}

/**
 * Send the messages the marker holds (a refusal, a rollback, a long deferral).
 * Each is shown on the Mac once and dropped only when ntfy accepts it, so a
 * phone that was unreachable still hears. With ntfy not configured it stays
 * queued, and every pass says so. The lock-held message is queued the same
 * way in the state file (`ownInstall.notify`), since the marker is then not
 * this bot's to write.
 *
 * Sending takes up to 30 seconds a message, with no lock held. The marker is
 * another process's to write in that time (a hand install sets it to `hand`),
 * so the copy read before the sends is never written back: the marker is read
 * again under install.lock, and only what was sent is taken out of the queue
 * it holds then. With the lock held by someone else nothing is written, and
 * the next pass sends again.
 */
async function flushSelfInstallNotices(ctx) {
  ctx.noticesQueued = false
  const si = ctx.selfInstall
  if (ctx.dry || !si) return
  /** Send each item: `delivered` are the ones ntfy accepted, `shown` the others the Mac has now shown. */
  const send = async (queue) => {
    const delivered = []
    const shown = []
    for (const item of queue) {
      const accepted = await notify(ctx, item.text, true, { mac: !item.mac })
      if (accepted) delivered.push(item)
      else if (ctx.config.notify) shown.push(item)
    }
    return { delivered, shown }
  }
  /** `queue` without one item per `delivered` one, and with `mac` set on one per `shown` one. Items are matched on `text` and `at`. */
  const settle = (queue, { delivered, shown }) => {
    const take = (list, item) => {
      const i = list.findIndex((other) => other.text === item.text && other.at === item.at)
      if (i === -1) return false
      list.splice(i, 1)
      return true
    }
    const gone = [...delivered]
    const seen = [...shown]
    const kept = []
    for (const item of queue) {
      if (take(gone, item)) continue
      kept.push(take(seen, item) && !item.mac ? { ...item, mac: true } : item)
    }
    return kept
  }
  const still = (n, where) => ctx.say('warn', `self-install: ${n} message(s) for the owner still queued in ${where}: ${ctx.config.notify && ctx.config.ntfy ? 'ntfy did not accept them' : 'ntfy is not configured'}`)
  const memo = ctx.state.data.ownInstall
  if (memo?.notify?.length > 0) {
    // The state file is this pass's alone (the pass lock), and `memo` is the live object, not a copy: settled against what it holds now.
    const sent = await send([...memo.notify])
    const kept = settle(memo.notify ?? [], sent)
    if (kept.length > 0) memo.notify = kept
    else delete memo.notify
    ctx.state.save()
    if (kept.length > 0) still(kept.length, 'the state file')
  }
  let queue
  try {
    queue = readMarker(si.home, si.fs).notify ?? []
  } catch (cause) {
    ctx.say('warn', `self-install: ${cause.message}`)
    return
  }
  if (queue.length === 0) return
  const sent = await send(queue)
  let kept
  try {
    const lock = si.lock(installLockPath(si.home))
    if (!lock.ok) {
      ctx.say('warn', `self-install: ${queue.length} message(s) for the owner stay queued in the marker as they were: install.lock is held (${lock.holder}), so the marker is not written; ${sent.delivered.length} sent in this pass may be sent again`)
      return
    }
    try {
      if (lock.tookOver) ctx.say('warn', `self-install: took over a stale install.lock (${lock.tookOver})`)
      const marker = readMarker(si.home, si.fs)
      const held = marker.notify ?? []
      kept = settle(held, sent)
      if (kept.length !== held.length || kept.some((item, i) => item !== held[i])) {
        if (kept.length > 0) marker.notify = kept
        else delete marker.notify
        writeMarker(si.home, marker, si.fs)
      }
    } finally {
      lock.release()
    }
  } catch (cause) {
    ctx.say('warn', `self-install: the marker's queue was not updated (${String(cause.message).split('\n')[0]}); ${sent.delivered.length} sent in this pass may be sent again`)
    return
  }
  if (kept.length > 0) still(kept.length, 'the marker')
}

/**
 * Install merged main over a stale install (replan row N2). The installed,
 * reviewed code does all of it: it stages origin/main, builds the version,
 * runs the new version's own tests, self-test and one full dry pass, judges
 * them, and only then moves the link. The new version gets no live authority
 * before that. It never writes the plist and never calls launchctl.
 *
 * An error from the lock, the marker or the version directory (a filesystem
 * that fails) is a deferral, not a failed pass: one warn line, counted toward
 * the long-deferral message, and the pass carries on to the repos as the stale
 * bot it still is (the stale hold applies). Thrown on, it would fail every
 * live pass before any repo for as long as the error lasts. A RateLimitError
 * still propagates: the pass ends on it as on any quota pause.
 *
 * @returns {Promise<boolean>} true when the link now names a new version, so the pass must end
 */
async function selfInstall(ctx, installedSha) {
  const own = ctx.ownInstall
  if (own.state !== 'stale') return false
  const latest = own.latest
  try {
    const swapped = await selfInstallStep(ctx, installedSha)
    if (ctx.state.data.ownInstall?.stepFailed) delete ctx.state.data.ownInstall.stepFailed
    return swapped
  } catch (cause) {
    if (cause instanceof RateLimitError) throw cause
    const why = ctx.redactor.apply(String(cause.message).split('\n')[0].slice(0, 300))
    const what = `origin/main (${short(latest)})`
    const last = `on an unexpected error: ${why}`
    ctx.say('warn', `self-install of ${short(latest)} deferred ${last}; the installed ${short(installedSha)} keeps running`)
    const memo = (ctx.state.data.ownInstall ??= {})
    try {
      // The step's own lock is released by now, and a hand install may have run: read and written under install.lock, or not at all.
      const { home, fs } = ctx.selfInstall
      const lock = ctx.selfInstall.lock(installLockPath(home))
      if (!lock.ok) throw new Error(`install.lock is held (${lock.holder})`)
      try {
        const marker = readMarker(home, fs)
        countDeferral(ctx, marker, latest, { what, last, installedSha })
        writeMarker(home, marker, fs)
      } finally {
        lock.release()
      }
      delete memo.stepFailed
    } catch {
      // The lock cannot be taken, or the marker cannot be read or written either: counted and queued in the state file, like a held lock.
      const failed = memo.stepFailed?.latest === latest ? memo.stepFailed : { latest, count: 0 }
      failed.count += 1
      memo.stepFailed = failed
      if (failed.count >= DEFER_NOTIFY_AT && !failed.notified) {
        failed.notified = true
        ;(memo.notify ??= []).push({ text: `ship-bot self-install of ${what} has been deferred ${failed.count} passes in a row (last ${last}). The installed ${short(installedSha)} keeps running.`, at: ctx.clock.now().toISOString() })
        ctx.noticesQueued = true
      }
      ctx.state.save()
    }
    return false
  }
}

/** selfInstall's work. It may throw: selfInstall turns that into a deferral. */
async function selfInstallStep(ctx, installedSha) {
  const own = ctx.ownInstall
  const latest = own.latest
  const skip = (why, level = 'info') => {
    ctx.say(level, `self-install of ${short(latest)} skipped: ${why}`)
    return false
  }
  const block = selfInstallBlock(ctx, latest, installedSha)
  if (block?.kind === 'never' || block?.kind === 'wait') return skip(block.why)
  const { home, fs } = ctx.selfInstall
  const origin = `origin/main (${short(latest)})`
  const memo = (ctx.state.data.ownInstall ??= {})
  const lock = ctx.selfInstall.lock(installLockPath(home))
  if (!lock.ok) {
    // Counted and queued in the state file, not the marker: the marker belongs to whoever holds the lock.
    const held = memo.lockHeld?.latest === latest ? memo.lockHeld : { latest, count: 0 }
    held.count += 1
    memo.lockHeld = held
    if (held.count >= DEFER_NOTIFY_AT && !held.notified) {
      held.notified = true
      ;(memo.notify ??= []).push({ text: `ship-bot self-install of ${origin} has found install.lock held ${held.count} passes in a row (${lock.holder}). The installed ${short(installedSha)} keeps running.`, at: ctx.clock.now().toISOString() })
      ctx.noticesQueued = true
      ctx.state.save()
    }
    return skip(`install.lock is held (${lock.holder})`)
  }
  delete memo.lockHeld
  if (lock.tookOver) ctx.say('warn', `self-install: took over a stale install.lock (${lock.tookOver})`)
  const stage = join(home, 'stage')
  const attempt = { sha: null }
  try {
    if (block?.kind === 'finish') {
      // Read again under the lock: a hand install that ran since owns the link and the marker now.
      if (selfInstallBlock(ctx, latest, installedSha)?.kind !== 'finish') return skip('the marker changed before install.lock was taken; nothing finished')
      const done = finishRollBack({ home, now: ctx.clock.now(), fs })
      ctx.noticesQueued = true
      ctx.say('warn', `self-install: ${block.why}; its record is finished${done.refused?.[done.latest] ? `, and ${short(done.latest)} is refused` : ''}`)
      return false
    }
    const marker = readMarker(home, fs)
    if (block?.kind === 'stuck') {
      countDeferral(ctx, marker, latest, { what: origin, last: `skipped: ${block.why}`, installedSha })
      writeMarker(home, marker, fs)
      return skip(block.why, 'warn')
    }
    // Back off: the cheap checks above ran, the heavy validation (check.sh, the dry pass) waits.
    if (marker.deferred?.latest === latest && marker.deferred.skip > 0) {
      const left = (marker.deferred.skip -= 1)
      countDeferral(ctx, marker, latest, { what: origin, last: 'backing off after a deferral', installedSha })
      writeMarker(home, marker, fs)
      return skip(`backing off after ${marker.deferred.tries} deferred validation(s); ${left === 0 ? 'validated again next pass' : `${left} more pass(es)`}`)
    }
    const outcome = await stageValidateSwap(ctx, { installedSha, latest, stage, attempt })
    if (outcome.result === 'swapped') return true
    if (attempt.sha) discardVersion({ home, sha: attempt.sha, fs })
    if (outcome.result === 'rolled-back') return false
    const m = readMarker(home, fs)
    const what = attempt.sha ? short(attempt.sha) : origin
    if (outcome.result === 'refused') {
      refuse(m, latest, { step: outcome.step, reason: outcome.reason, sha: attempt.sha }, ctx.clock.now())
      // `retry` is one step's one second chance: any other outcome ends it.
      delete m.retry
      queueNotice(m, `ship-bot self-install of ${what} refused at ${outcome.step}: ${outcome.reason}. The installed ${short(installedSha)} keeps running. It needs a hand install (ship-bot/install.sh).`, ctx.clock.now())
      ctx.noticesQueued = true
      ctx.say('error', `self-install ${what}: refused at ${outcome.step}: ${outcome.reason}; ${short(latest)} is not tried again until a hand install`)
    } else {
      const d = countDeferral(ctx, m, latest, { what, last: `at ${outcome.step}: ${outcome.reason}`, installedSha })
      if (outcome.retry) m.retry = { latest, step: outcome.step }
      else delete m.retry
      let next = 'tried again next pass'
      if (outcome.heavy) {
        d.tries = (d.tries ?? 0) + 1
        d.skip = backoffPasses(d.tries)
        next = `validated again after ${d.skip} pass(es)`
      }
      ctx.say('info', `self-install ${what}: deferred at ${outcome.step} (${d.count}): ${outcome.reason}; ${next}`)
    }
    writeMarker(home, m, fs)
    return false
  } finally {
    try {
      // Best effort: the next validation clears the stage before it fills it, and a swap that is done stays done.
      fs.rmSync(stage, { recursive: true, force: true })
    } catch (cause) {
      ctx.say('warn', `self-install: could not remove ${stage}: ${cause.message}`)
    } finally {
      lock.release()
    }
  }
}

/**
 * `retry`: the step failed in a way that can be a flake, and gets one more go on a later pass.
 * `heavy`: the deferral came after check.sh started, so the next validation backs off.
 * @returns {Promise<{result: 'swapped' | 'rolled-back'} | {result: 'refused' | 'deferred', step: string, reason: string, retry?: true, heavy?: true}>}
 */
async function stageValidateSwap(ctx, { installedSha, latest, stage, attempt }) {
  const { home, fs, configPath } = ctx.selfInstall
  const refused = (step, reason) => ({ result: 'refused', step, reason: ctx.redactor.apply(reason) })
  let heavy = false
  const deferred = (step, reason, extra = {}) => ({ result: 'deferred', step, reason: ctx.redactor.apply(reason), ...(heavy ? { heavy: true } : {}), ...extra })
  // A failure that load or one bad GitHub answer can cause: deferred once with a `retry` record that
  // names the step, and refused only when that same step fails again on the next validation.
  const flaky = (step, once, twice) => {
    const before = readMarker(home, fs).retry
    if (before?.latest === latest && before.step === step) return refused(step, twice)
    return deferred(step, `${once}; one retry`, { retry: true })
  }
  // Kind `install` is not read-only: guardCommands refuses it in a dry or observe run, whatever the code above decided.
  const run = (cmd, args, { timeoutMs = 60_000, env = {} } = {}) => ctx.runner.run({ kind: 'install', cmd, args, env: { ...ctx.baseEnv, ...env }, timeoutMs })
  const how = (r) => {
    const base = r.timedOut ? 'timed out' : r.error ? `could not start (${r.error})` : `exit ${r.code}`
    const detail = String(r.stderr || r.stdout || '').trim().split('\n').pop().slice(0, 300)
    return detail ? `${base}: ${detail}` : base
  }
  try {
    // Stage: M is origin/main after a fresh fetch, and must be GitHub's main as read again now.
    const row = ctx.config.repos.find((r) => r.slug === GATES_REPO)
    const clone = row.sourceDir ?? join(ctx.config.sourceRoot, row.dir)
    const git = (args, timeoutMs) => run('git', ['-C', clone, ...args], { timeoutMs })
    const fetched = await git(['fetch', 'origin', 'main'], 120_000)
    if (!succeeded(fetched)) return deferred('fetch', `git fetch origin main failed in ${clone} (${how(fetched)})`)
    const tip = await git(['rev-parse', '--verify', 'refs/remotes/origin/main'])
    const sha = String(tip.stdout ?? '').trim()
    if (!succeeded(tip) || !/^[0-9a-f]{40}$/.test(sha)) return deferred('fetch', `cannot read origin/main in ${clone} (${how(tip)})`)
    const mainSha = await ctx.github.getBranchSha(GATES_REPO, 'main')
    if (mainSha !== sha) return deferred('fetch', `origin/main (${short(sha)}) is not GitHub's main (${short(mainSha)})`)
    if (sha === installedSha) return deferred('fetch', `origin/main is the installed ${short(sha)}`)
    const hand = await git(['diff', '--quiet', installedSha, sha, '--', ...HAND_INSTALL_PATHS])
    if (hand.code === 1 && !hand.timedOut && !hand.error) return refused('hand-install check', `${HAND_INSTALL_PATHS.join(' or ')} changed since ${short(installedSha)}: the LaunchAgent or the install itself changes, so this one needs a hand install`)
    if (!succeeded(hand)) return deferred('hand-install check', `cannot compare ${short(installedSha)} with ${short(sha)} (${how(hand)})`)
    // The baseline for the dry pass: the repos the installed version stopped on in each of its last complete live passes.
    const baseline = ctx.state.data.lastPassErrors
    if (!Array.isArray(baseline)) return deferred('baseline', 'no complete live pass has recorded its repo errors yet')

    fs.rmSync(stage, { recursive: true, force: true })
    const src = join(stage, 'src')
    fs.mkdirSync(src, { recursive: true })
    const tar = join(stage, 'src.tar')
    const archived = await git(['archive', '--format=tar', '-o', tar, sha, 'ship-bot', 'scripts'], 120_000)
    if (!succeeded(archived)) return deferred('stage', `git archive ${short(sha)} failed (${how(archived)})`)
    const unpacked = await run('tar', ['-xf', tar, '-C', src], { timeoutMs: 120_000 })
    if (!succeeded(unpacked)) return deferred('stage', `could not unpack the archive (${how(unpacked)})`)
    attempt.sha = sha
    buildVersion({ home, stage: src, sha, fs })
    const version = commitVersion({ home, sha, fs })

    // Validate: the new version's pieces run as subprocesses of the Node this bot runs on, judged by exit code and one JSON line.
    const node = (args, opts) => run(ctx.nodePath, args, opts)
    heavy = true
    const suite = await run('/bin/bash', [join(src, 'ship-bot', 'check.sh')], { timeoutMs: 20 * 60_000, env: { NODE_BIN: ctx.nodePath } })
    // A suite can flake under load: one retry, then it is a refusal.
    if (!succeeded(suite)) return flaky('check.sh', `its test suite failed (${how(suite)})`, `its test suite failed twice (${how(suite)})`)
    const imports = await node([join(version, 'lib', 'gate-imports.mjs'), join(version, 'gate-scripts')])
    if (!succeeded(imports)) return refused('gate-imports', `its gate scripts import something the copy does not hold (${how(imports)})`)
    const parsed = await node(['--input-type=module', '-e', CONFIG_CHECK, join(version, 'lib', 'config.mjs'), configPath])
    if (!succeeded(parsed)) return refused('config', `it does not accept the live config (${how(parsed)})`)
    const selfTest = await node([join(version, 'ship-bot.mjs'), '--self-test', '--config', configPath], { timeoutMs: 120_000 })
    const st = jsonLine(selfTest.stdout, 'ok')
    if (!succeeded(selfTest) || st?.ok !== true) return refused('self-test', `its self-test failed (${st?.problem ?? how(selfTest)})`)
    if (st.source !== sha) return refused('self-test', `its gate scripts say ${short(st.source)}, not ${short(sha)}`)
    if (st.stateVersion !== STATE_VERSION) return refused('self-test', `it writes state version ${st.stateVersion} and this one reads ${STATE_VERSION}: after a rollback every pass would refuse the state file`)
    const dryPass = await node([join(version, 'ship-bot.mjs'), '--dry-run', '--once', '--summary-json', '--config', configPath], { timeoutMs: 30 * 60_000 })
    const sum = jsonLine(dryPass.stdout, 'passOk')
    // A dry pass reads GitHub for every repo: one bad answer fails it or stops one repo. So each of
    // these gets one retry, like check.sh, before the commit is refused for good.
    const twice = (text) => `on two validations running, ${text}`
    if (!sum) return flaky('dry pass', `its dry pass printed no summary (${how(dryPass)})`, twice(`its dry pass printed no summary (${how(dryPass)})`))
    if (sum.authOk === false) return deferred('dry pass', 'its dry pass had no GitHub token')
    if (sum.undecided) return deferred('dry pass', `its dry pass could not finish: ${sum.undecided}`)
    if (!succeeded(dryPass) || sum.passOk !== true || sum.authOk !== true) return flaky('dry pass', `its dry pass failed (${how(dryPass)})`, twice(`its dry pass failed (${how(dryPass)})`))
    const fresh = (Array.isArray(sum.repoErrors) ? sum.repoErrors : ['(unreadable repoErrors)']).filter((slug) => !baseline.includes(slug))
    if (fresh.length > 0) {
      const text = `repos stopped on an error in its dry pass that the installed version does not stop on: ${fresh.join(', ')}`
      return flaky('dry pass', text, twice(text))
    }

    // Swap: marker `swapping`, the link rename, marker `probation`; then the new version must start through the link.
    swapForProbation({ home, sha, from: installedSha, latest, baselineErrors: baseline, now: ctx.clock.now(), fs })
    const linked = await node([join(home, 'app', 'ship-bot.mjs'), '--self-test', '--config', configPath], { timeoutMs: 120_000 })
    const lt = jsonLine(linked.stdout, 'ok')
    if (!succeeded(linked) || lt?.ok !== true || lt.source !== sha) {
      const reason = ctx.redactor.apply(`its self-test through the app link failed (${lt?.problem ?? how(linked)})`)
      const back = rollBack({ home, reason, step: 'post-swap self-test', now: ctx.clock.now(), fs, configPath })
      // A rollback that worked queued its message; one that failed queued one only if it could.
      if (back.ok || back.queued) ctx.noticesQueued = true
      ctx.say('error', `self-install ${short(sha)}: ${reason}; ${back.ok ? `the link is back at ${short(installedSha)}` : `AND THE ROLLBACK FAILED (${back.reason})`}`)
      // The marker already holds the refusal and its message (or, for a failed rollback, the message alone).
      return { result: 'rolled-back' }
    }
    try {
      pruneVersions({ home, keep: [installedSha], fs })
    } catch (cause) {
      // The swap is done: an old version that could not be removed must not read as a failed install.
      ctx.say('warn', `self-install ${short(sha)}: could not prune old versions: ${cause.message}`)
    }
    ctx.say('info', `self-install ${short(sha)}: validate OK, swap OK; the next pass runs it`)
    return { result: 'swapped' }
  } catch (cause) {
    if (cause instanceof RateLimitError) throw cause
    return deferred('unexpected error', cause.message)
  }
}

/** Says why a ready control-plane pull request is not merged by a stale install: one warning and one notification per pull request per stale commit (state `ownInstall.held`), a debug line after that, and one comment per head. */
async function holdForStaleInstall(ctx, repo, pr, tag) {
  const own = ctx.ownInstall
  const key = `${repo.slug}#${pr.number}`
  const why = own.state === 'stale' ? `the installed ship-bot is behind origin/main (${short(own.latest)})` : `the installed ship-bot's freshness could not be read (${own.reason})`
  const text = `${tag}: every gate passed, but not merging: it changes control-plane paths and ${why}. It merges after ship-bot is reinstalled from origin/main`
  const held = ((ctx.state.data.ownInstall ??= {}).held ??= {})
  const mark = own.latest ?? 'unknown'
  const seen = held[key] === mark
  ctx.say(seen ? 'debug' : 'warn', text)
  // Said as a warning once only, so the board is told outright: this row waits on a reinstall every pass.
  ctx.board.decide(repo.slug, pr.number)
  await postOnce(ctx, repo, pr.number, pr.head.sha, 'stale-install', `Ship bot is not merging this yet. Every gate passed, but this pull request changes control-plane paths and ${why}. An out-of-date bot gates with out-of-date rules.\n\nIt merges on the first pass after ship-bot is reinstalled from origin/main. Nothing on this pull request needs to change.`)
  if (seen || ctx.dry) return
  held[key] = mark
  ctx.state.save()
  await notify(ctx, text, true)
}

/** Why a merge in a deploy-mode row was not deployed, for its comment and the log. */
function notDeployedWhy(repo) {
  if (repo.deployOn === 'merge') return 'no release tag could be planned for it, so it was not tagged and not deployed. Add `Release: X.Y.Z One sentence.` on its own line to the next pull request'
  return `not deployed: this repo deploys only from a release. It goes live with the next pull request labelled \`${RELEASE_LABEL}\` (or \`${HOTFIX_LABEL}\` for a security or outage fix)`
}

/** How many passes a not-live notice ntfy did not accept is sent again, without the Mac notification. */
export const NOT_LIVE_NOTICE_TRIES = 5

/**
 * A labelled pull request passed every gate in a repository whose own `live` is false, in a live pass (plan row
 * 1.59): nothing will merge it, and before this the only sign was "OBSERVE ... would merge" in the log on every
 * pass. The owner is told once per pull request and head, on the Mac and through ntfy.
 *
 * `ctx` is the observed context, which keeps no memory, so the record goes in the live pass's own state file
 * (`ctx.notLive`), under the repository: `notLiveTold[<number>] = {sha, at, delivered, tries}`. It is written
 * before the notification, so a crash never repeats one. A notice ntfy did not accept is sent to ntfy again on
 * later passes, NOT_LIVE_NOTICE_TRIES times in all. A dry run and a pass whose global `live` is false have no
 * `notLive` and tell nobody.
 *
 * @returns {Promise<boolean>} whether this head was already told on an earlier pass
 */
async function tellNotLive(ctx, repo, pr, tag) {
  const real = ctx.notLive
  const told = (real.state.repo(repo.slug).notLiveTold ??= {})
  const before = told[pr.number]?.sha === pr.head.sha ? told[pr.number] : null
  if (before && (before.delivered || !real.config.ntfy || !(before.tries < NOT_LIVE_NOTICE_TRIES))) return true
  const entry = (told[pr.number] = { sha: pr.head.sha, at: before?.at ?? real.clock.now().toISOString(), delivered: false, tries: (before?.tries ?? 0) + 1 })
  real.state.save()
  if (!before) ctx.say('info', `${tag}: every gate passed, and this repository is not live: telling the owner once for this head`)
  const text = `${repo.name} #${pr.number} is labelled ${READY_LABEL} and passed every gate, but ${repo.slug} is not live in ship-bot's config, so nothing merges it. ${notLiveNext(repo)}`
  entry.delivered = await notify(real, text, true, { mac: !before })
  real.state.save()
  return Boolean(before)
}

/**
 * What stands between a ready pull request in a not-live repository and its merge. A row with unconfirmed TODOs is
 * refused by a live run (processRepo), so "set it live" alone would be a promise the bot does not keep.
 */
function notLiveNext(repo) {
  const todos = repo.todo?.length ?? 0
  if (todos > 0) return `Setting the repository live is not enough yet: its config row still has ${todos} unconfirmed TODO${todos === 1 ? '' : 's'}, and a live run refuses the repository until each is confirmed and removed.`
  return 'It can merge once the repository is set live, if every gate still passes on that pass.'
}

/** Keep `notLiveTold` to the pull requests still open, and drop it once the repository is live. Observed and live passes only: a dry run saves nothing. */
function forgetNotLiveTold(ctx, repo, pulls) {
  const rs = (ctx.notLive ?? ctx).state.data.repos[repo.slug]
  if (!rs?.notLiveTold || (ctx.dry && !ctx.notLive)) return
  if (!ctx.notLive) delete rs.notLiveTold
  else for (const n of Object.keys(rs.notLiveTold)) if (!pulls.some((p) => String(p.number) === n)) delete rs.notLiveTold[n]
}

async function dryRunMerge(ctx, repo, pr, tag, plan) {
  ctx.say('info', `${tag}: would merge (merge commit, sha pinned to ${short(pr.head.sha)}) because every gate passed`)
  if (repo.release?.parts === 4) {
    ctx.say('info', `${tag}: ${await plannedTag(ctx.github, repo, pr)}`)
    if (repo.mode !== 'merge-only') return
  }
  if (repo.mode === 'merge-only') {
    ctx.say('info', `${tag}: would comment "Merged; deploying is a session's job for this repo (${repo.reason})"`)
    return
  }
  if (!plan?.deploy) {
    ctx.say('info', `${tag}: would merge only: ${notDeployedWhy(repo)}`)
    return
  }
  if (plan.kind !== 'merge') ctx.say('info', `${tag}: would deploy it as a ${plan.kind}${plan.exemption ? ` (exemption: ${plan.exemption})` : ''}, with everything merged since the last deploy`)
  if (plan.tag) {
    ctx.say('info', `${tag}: would tag the merge commit ${plan.tag.tag} ("${plan.tag.message}"), push the tag, then deploy it; on success would create the GitHub release ${plan.tag.tag}`)
  }
  // The real deploy diffs the merge commit against the last deployed commit;
  // before merging, the PR's own file list is the closest read-only answer.
  const files = (await ctx.github.listPullFiles(repo.slug, pr.number)).map((f) => f.filename)
  const paused = pausingFiles(repo, files)
  if (paused.length > 0) {
    ctx.say('info', `${tag}: would NOT deploy: changes ${paused.join(', ')} (${pauseReason(repo, paused)}), and would block the repo for deploys`)
    return
  }
  const steps = selectSteps(repo.deploy, files)
  ctx.say(
    'info',
    `${tag}: would deploy from ${repo.workDir}: setup [${repo.setup.map((s) => s.command.join(' ')).join('; ')}] then [${steps.map((s) => s.command.join(' ')).join('; ')}]`,
  )
}

async function liveMerge(ctx, repo, pr, tag, plan, { target = null, budgetFile = null, defaultBranch = null } = {}) {
  const sha = pr.head.sha
  const rs = ctx.state.repo(repo.slug)
  // Written before the merge: a crash from here on blocks the repo next run
  // instead of leaving a merged, undeployed commit nobody knows about.
  const deploys = repo.mode === 'deploy' && plan?.deploy === true
  if (deploys) {
    rs.deployInProgress = { pr: pr.number, sha, stage: 'merge', startedAt: ctx.clock.now().toISOString() }
    ctx.state.save()
  }

  // A merge into .github can change what install.sh copies, and the freshness read at the top of the
  // pass predates it. The rest of this pass (maxMergesPerPass can be over 1) treats the install as unread.
  if (repo.slug === GATES_REPO) ctx.ownInstall = { state: 'unknown', reason: `#${pr.number} was merged into ${GATES_REPO} in this pass, after the freshness read` }

  let mergeSha
  try {
    const res = await ctx.github.mergePull(repo.slug, pr.number, { sha })
    if (!res?.merged || !res?.sha) throw new Error(res?.message ?? 'GitHub did not confirm the merge')
    mergeSha = res.sha
  } catch (cause) {
    // GitHub refused the merge for its rate limit: definitely not merged.
    // Nothing to block or comment (that would spend more); the pass stops.
    if (cause instanceof RateLimitError) {
      delete rs.deployInProgress
      ctx.state.save()
      ctx.say('warn', `${tag}: not merged: GitHub refused for its rate limit`)
      throw cause
    }
    // Only a definite answer from GitHub means "not merged". A timeout or a
    // 5xx may have merged anyway, and a merged commit nobody deploys is worse
    // than a stopped repo, so that case blocks the repo for a person.
    const definite = [403, 404, 405, 409, 422].includes(cause.status)
    if (!definite) {
      if (repo.mode === 'deploy') {
        delete rs.deployInProgress
        rs.blocked = { reason: `merging #${pr.number} (${short(sha)}) ended without a clear answer (${cause.message}); it may or may not be merged`, at: ctx.clock.now().toISOString(), pr: pr.number }
      }
      ctx.state.save()
      ctx.say('error', `${tag}: merge outcome unknown: ${cause.message}`)
      await notify(ctx, `${repo.name} #${pr.number}: merge outcome unknown`, true)
      return true
    }
    delete rs.deployInProgress
    ctx.state.save()
    ctx.say('warn', `${tag}: merge refused: ${cause.message}`)
    await postOnce(ctx, repo, pr.number, sha, 'merge-refused', `Ship bot tried to merge ${short(sha)} and GitHub refused: ${cause.message}\n\nIf the branch moved, the new head is checked from scratch.`)
    return true
  }
  ctx.say('info', `${tag}: merged as ${short(mergeSha)}`)
  if (target) {
    // The default branch did not move, so no tool worktree advances. The base may have moved between the test merge and
    // this merge (Desk pushes to it), so the size budget is read again on the merge commit itself. Over it, the owner hears.
    const over = await sizeBudgetBlock(ctx, repo, budgetFile, [{ filename: budgetFile?.file }], mergeSha, defaultBranch).catch((cause) => {
      if (cause instanceof RateLimitError) return { kind: 'wait', reason: 'GitHub refused the read for its rate limit' }
      throw cause
    })
    // Only `over` is known to be over the budget. Anything else (a file or budget it can't read, a failed read) leaves it unknown.
    const said = over ? (over.over ? `the size budget check did not pass on the merge commit: ${over.reason}` : `the size budget could not be checked on the merge commit, so check it by hand: ${over.reason}`) : null
    if (said) {
      ctx.say('error', `${tag}: merged into ${pr.base.ref} as ${short(mergeSha)}, but ${said}`)
      await notify(ctx, `${repo.name} #${pr.number}: merged into ${pr.base.ref}, but ${over.over ? 'its size budget check did not pass' : 'its size budget could not be checked'} on the merge commit`, true)
    }
    await postOnce(ctx, repo, pr.number, mergeSha, 'merged', `Merged into \`${pr.base.ref}\` as ${short(mergeSha)}; nothing deploys from \`${pr.base.ref}\`.${said ? ` But ${said}` : ''}`)
    ctx.state.forgetPr(repo.slug, pr.number)
    return true
  }
  await advanceTools(ctx, repo)

  if (!deploys) {
    const why = repo.mode === 'merge-only' ? `deploying is a session's job for this repo (${repo.reason})` : notDeployedWhy(repo)
    await postOnce(ctx, repo, pr.number, mergeSha, 'merged', `Merged as ${short(mergeSha)}; ${why}.`)
    ctx.state.forgetPr(repo.slug, pr.number)
    return true
  }

  rs.deployInProgress.stage = 'deploy'
  rs.deployInProgress.mergeSha = mergeSha
  ctx.state.save()
  const deployLog = openDeployLog(ctx, repo, pr.number, mergeSha)

  let release = plan.tag ?? null
  let unplanned = null
  if (repo.release?.parts === 4) {
    // The tag is the merge commit's version file, read now that the commit exists. Whatever stops that read, the merge has no tag and the repository blocks.
    try {
      release = planVersionFileTag(repo.release, await ctx.github.getFileText(repo.slug, repo.release.versionFile, mergeSha), await ctx.github.listTags(repo.slug), pr.title)
      if (release.kind !== 'release') unplanned = release.reason
    } catch (cause) {
      unplanned = cause.message
    }
  }
  // The planned tag goes on record before the push, so a stop after the push (state save, crash, power loss) still knows which tag to watch (recoverInterruptedDeploys).
  if (!unplanned && repo.release?.workflow && release?.kind === 'release') {
    rs.deployInProgress.tag = release.tag
    ctx.state.save()
  }
  const outcome = unplanned
    ? { status: 'not-started', error: `no tag could be planned for the merge commit: ${unplanned}` }
    : await deployMerged(ctx, repo, { mergeSha, log: deployLog, release, since: rs.lastDeployedSha ?? null, expectParent: plan.kind === 'hotfix' ? rs.lastDeployedSha : null })
  delete rs.deployInProgress
  // `tagged` is on an outcome that stopped after the push began: the tag may be on GitHub with its workflow running, so that is watched too.
  if (repo.release?.workflow && (outcome.status === 'deployed' || (outcome.tagged ?? 'no') !== 'no')) {
    // The tag is pushed and its workflow deploys. watchTagDeploy reads the run on later passes and holds the repository until it ends.
    if (outcome.status !== 'deployed') ctx.say('warn', `${tag}: ${outcome.error}; the push of ${release.tag} had begun, so its workflow run is watched`)
    rs.tagDeploy = { pr: pr.number, mergeSha, tag: release.tag, pushedAt: ctx.clock.now().toISOString() }
    ctx.state.forgetPr(repo.slug, pr.number)
    ctx.state.save()
    ctx.say('info', `${tag}: tagged ${release.tag}; ${repo.release.workflow} deploys it, and nothing else merges here until it ends`)
    await postOnce(ctx, repo, pr.number, mergeSha, 'tag-pushed', `Merged as ${short(mergeSha)} and ${outcome.status === 'deployed' ? 'tagged' : `began pushing the tag`} ${release.tag}${outcome.status === 'deployed' ? '' : ` (${outcome.error})`}. \`${repo.release.workflow}\` deploys the tag; the bot reports how it ends and merges nothing else in this repo until then.`)
    return true
  }
  await finishDeploy(ctx, repo, { pr, mergeSha, outcome, deployLog, release: release?.kind === 'release' ? release : null, plan })
  return true
}

function openDeployLog(ctx, repo, number, mergeSha) {
  const stamp = ctx.clock.now().toISOString().replace(/[:.]/g, '-')
  const deployLog = new DeployLog(join(ctx.config.stateDir, 'logs', 'deploys', `${stamp}-${repo.dir}-pr${number}.log`), ctx.redactor, ctx.fsx)
  // A row that stopped being a deploy row has no env files to mask.
  if (repo.envFiles) ctx.redactor.add(envSecrets(repo, ctx.fsx))
  deployLog.write(`[ship-bot] ${repo.slug} #${number}: deploying merge ${mergeSha}\n`)
  return deployLog
}

/** What a deploy attempt leaves on record: a wait for the host (`waited` is the wait it came from, if any), or the reported outcome. */
async function finishDeploy(ctx, repo, { pr, mergeSha, outcome, deployLog, release, plan, waited = null, secondTry = false }) {
  const rs = ctx.state.repo(repo.slug)
  delete rs.deployInProgress
  delete rs.hostWait
  // A row whose setup is timing-sensitive, and failed beside another full suite, gets one second try (plan row 1.738). A tag push of unknown outcome never gets here: it fails before setup.
  if (outcome.setupFailed && outcome.beside && !waited?.retry) {
    const now = ctx.clock.now().toISOString()
    rs.hostWait = { pr: pr.number, sha: pr.head?.sha ?? waited?.sha ?? null, mergeSha, plan: { kind: plan.kind, exemption: plan.exemption }, release, tagged: outcome.tagged, error: outcome.error, since: waited?.since ?? now, lookedAt: now, downMs: waited?.downMs ?? 0, tries: waited?.tries ?? 0, retry: { error: outcome.error, waitedMs: 0, turns: 0 } }
    ctx.say('warn', `${repo.slug}#${pr.number}: merged as ${short(mergeSha)}, but ${outcome.error} while ${outcome.beside}. Nothing live changed; it is tried once more when this repository's turn on the test lock comes, and nothing else merges here until then`)
    ctx.state.save()
    await postOnce(ctx, repo, pr.number, mergeSha, 'setup-retry', `Merged as ${short(mergeSha)}, not deployed yet: ${outcome.error} while ${outcome.beside}. Nothing live was changed. The bot tries it once more when no other full suite can run beside it. If that fails too, it says so here and stops.\n\n${logTailOf(deployLog)}`)
    ctx.state.forgetPr(repo.slug, pr.number)
    ctx.state.save()
    return
  }
  const firstFailure = waited?.retry?.error
  if (outcome.setupFailed && firstFailure) outcome = { ...outcome, error: `${outcome.error}${secondTry ? ' on the second try, with the test lock held' : ' again, after a second try that the deploy host cut short'} (the first: ${firstFailure})` }
  if (outcome.status === 'deployed' && firstFailure) outcome = { ...outcome, note: ` The first try stopped before anything was uploaded (${firstFailure}).` }
  const spent = waited && (waited.downMs > HOST_WAIT_MS || waited.tries >= HOST_WAIT_TRIES)
  if (outcome.status === 'host-down' && !spent) {
    const now = ctx.clock.now().toISOString()
    rs.hostWait = { pr: pr.number, sha: pr.head?.sha ?? waited?.sha ?? null, mergeSha, plan: { kind: plan.kind, exemption: plan.exemption }, release, tagged: outcome.tagged, error: outcome.error ?? waited?.error ?? null, since: waited?.since ?? now, lookedAt: now, downMs: waited?.downMs ?? 0, tries: waited?.tries ?? 0, ...(waited?.retry ? { retry: waited.retry } : {}) }
    ctx.say('warn', `${repo.slug}#${pr.number}: merged as ${short(mergeSha)}, but the deploy host does not answer (${outcome.why}). Nothing live changed; the bot asks again each pass, for up to ${HOST_WAIT_MS / 60_000} minutes, and merges nothing else here`)
  } else {
    if (outcome.status === 'host-down') {
      ctx.say('warn', `${repo.slug}#${pr.number}: gave up on the deploy host (${outcome.why})`)
      const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto' }).format(new Date(waited.since))
      const due = secondTry && !waited.retry.spent
      const first = due ? null : (outcome.error ?? waited.error)
      outcome = { status: 'not-started', tagged: outcome.tagged, error: `the bot waited ${Math.floor(waited.downMs / 60_000)} minutes for the deploy host since ${day} ${easternTime(waited.since)}, started again ${waited.tries} of ${HOST_WAIT_TRIES} times, and it does not answer${first ? ` (what failed while it was down: ${first})` : ''}${due ? ` (a second try was due: ${firstFailure})` : ''}` }
    }
    if (outcome.status === 'deployed' && plan.kind === 'release') rs.lastReleasedAt = ctx.clock.now().toISOString()
    await report(ctx, repo, pr, mergeSha, outcome, deployLog, release, plan)
  }
  ctx.state.forgetPr(repo.slug, pr.number)
  ctx.state.save()
  // Last, and after the save: until then the disk still says a deploy is in progress, so a stop here is a block, never a merge nobody hears of.
  if (rs.turn) {
    await giveTurnBack(ctx, repo, rs)
    ctx.state.save()
  }
}

const logTailOf = (deployLog) => `<details><summary>Log tail (full log on the owner's Mac: ${deployLog.path})</summary>\n\n\`\`\`\n${deployLog.tail()}\n\`\`\`\n</details>`

async function report(ctx, repo, pr, mergeSha, outcome, deployLog, release = null, plan = null) {
  const rs = ctx.state.repo(repo.slug)
  const tag = `${repo.slug}#${pr.number}`
  const logTail = logTailOf(deployLog)
  const block = (reason, extra = {}) => {
    // failedSha lets `--unblock --deployed <sha>` check the commit a person says they deployed by hand.
    rs.blocked = { reason, at: ctx.clock.now().toISOString(), pr: pr.number, failedSha: mergeSha, ...extra }
  }
  // A hotfix says so wherever a release would, so a run of them is visible (plan row 1.25).
  const as = plan?.kind === 'hotfix' ? ` as a hotfix (exemption: ${plan.exemption})` : plan?.kind === 'release' ? ' as a release' : ''
  const tagNote = release && outcome.tagged && outcome.tagged !== 'no' ? ` The tag ${release.tag} was ${outcome.tagged === 'maybe' ? 'possibly ' : ''}pushed to the merge commit and stays there (the bot never deletes a tag); the next release needs a higher version.` : ''
  const unblock = `${tagNote.trim()}${tagNote ? '\n\n' : ''}The bot will not merge or deploy anything else in this repo until someone checks the site and runs \`ship-bot --unblock ${repo.name}\`.`
  let body
  if (outcome.status === 'deployed') {
    rs.lastDeployedSha = mergeSha
    const skipped = outcome.skipped?.length ? ` Skipped (nothing they cover changed): ${outcome.skipped.join(', ')}.` : ''
    const tagged = release ? ` Tagged ${release.tag}.` : ''
    body = `Merged as ${short(mergeSha)} and deployed${as}: ${outcome.steps.join(', ')}.${tagged}${skipped}${outcome.note ?? ''}\n\n${logTail}`
    ctx.say('info', `${tag}: deployed ${short(mergeSha)}${as}`)
    if (release) await createGitHubRelease(ctx, repo, release)
    await notify(ctx, `${repo.name} #${pr.number} merged and deployed${as}`)
  } else if (outcome.status === 'paused') {
    // The block remembers the commit: unblocking it says a person deployed that commit by hand, so the next diff starts there.
    block(`the changes up to #${pr.number} include ${outcome.paused.join(', ')} (${pauseReason(repo, outcome.paused)}), which this repo deploys by hand: deploy ${short(mergeSha)} by hand, then --unblock ${repo.name} --deployed ${short(mergeSha)}`, { pausedSha: mergeSha, pausedKind: plan?.kind ?? null })
    body = `Merged as ${short(mergeSha)} but **not deployed**: the changes since the last deploy include ${outcome.paused.map((p) => `\`${p}\``).join(', ')} (${pauseReason(repo, outcome.paused)}), which this repo never deploys unattended. Deploy ${short(mergeSha)} from a session.\n\nOnce ${short(mergeSha)} is live, run \`ship-bot --unblock ${repo.name} --deployed ${short(mergeSha)}\`: that records it as deployed, so the next release diffs from there. A plain \`--unblock\` is refused for this block.`
    ctx.say('warn', `${tag}: merged, deploy paused (${outcome.paused.join(', ')})`)
    await notify(ctx, `${repo.name} #${pr.number} merged; deploy paused for a person`)
  } else if (outcome.status === 'not-started') {
    block(`deploy of #${pr.number} did not start: ${outcome.error}`)
    body = `Merged as ${short(mergeSha)}, but the deploy **did not start**: ${outcome.error}. Nothing live was changed by the bot.\n\n${unblock}\n\n${logTail}`
    ctx.say('error', `${tag}: deploy did not start: ${outcome.error}`)
    await notify(ctx, `${repo.name} #${pr.number}: deploy did not start`, true)
  } else if (outcome.status === 'rolled-back') {
    block(`deploy of #${pr.number} failed (${outcome.error}); rolled back`)
    body = `Merged as ${short(mergeSha)}, but the deploy **failed**: ${outcome.error}.\n\nRolled back by ${outcome.rollback.method}: that succeeded. The merge is still on the default branch; the live site is back on the previous release.\n\n${unblock}\n\n${logTail}`
    ctx.say('error', `${tag}: deploy failed, rolled back by ${outcome.rollback.method}`)
    await notify(ctx, `${repo.name} #${pr.number}: deploy FAILED, rolled back`, true)
  } else if (outcome.status === 'failed-not-rolled-back') {
    block(`deploy of #${pr.number} failed and nothing was rolled back: ${outcome.error}`)
    body = `**DEPLOY FAILED AND NOTHING WAS ROLLED BACK.** Merged as ${short(mergeSha)}; step "${outcome.failedStep}" failed (${outcome.error}). ${outcome.rollback?.error?.includes('no record of the commit that was live') ? 'There is no rollback list and no record of the commit that was live, so there was nothing safe to redeploy: the live site may be on the new release, or on a half-switched one.' : 'The rollback is configured to undo only a failure after the release went live, so the live site may be on the new release, or on a half-switched one.'} A person needs to check it now.\n\n${unblock}\n\n${logTail}`
    ctx.say('error', `${tag}: DEPLOY FAILED, NOTHING ROLLED BACK (step "${outcome.failedStep}"): ${outcome.error}`)
    await notify(ctx, `${repo.name} #${pr.number}: DEPLOY FAILED, nothing rolled back; check the site`, true)
  } else {
    block(`deploy of #${pr.number} failed and the rollback failed too`)
    body = `**DEPLOY FAILED AND THE ROLLBACK FAILED TOO.** Merged as ${short(mergeSha)}; the deploy failed (${outcome.error}), then ${outcome.rollback.method} failed (${outcome.rollback.error}). The live site may be broken or half-updated. A person needs to look now.\n\n${unblock}\n\n${logTail}`
    ctx.say('error', `${tag}: DEPLOY FAILED AND ROLLBACK FAILED: ${outcome.rollback.error}`)
    await notify(ctx, `${repo.name} #${pr.number}: DEPLOY AND ROLLBACK FAILED`, true)
  }
  await postOnce(ctx, repo, pr.number, mergeSha, `deploy-${outcome.status}`, body)
}

/** The GitHub release for a tag the deploy has put live, as `npm run release` does. A failure is one warning: the deploy has already happened. */
async function createGitHubRelease(ctx, repo, release) {
  try {
    await ctx.github.createRelease(repo.slug, { tag: release.tag, name: release.tag, body: release.message })
  } catch (cause) {
    ctx.say('warn', `${repo.slug}: deployed ${release.tag}, but creating its GitHub release failed: ${cause.message}`)
  }
}

/** The approval link in Tailscale SSH's "requires an additional check" prompt, or null. */
export function tailscaleApprovalLink(text) {
  if (!/Tailscale SSH requires an additional check/i.test(text)) return null
  return /https:\/\/login\.tailscale\.com\/\S+/.exec(text)?.[0] ?? null
}

const BANNER_TIMEOUT_MS = 15_000

/** Why the Mac banner failed: stderr and the spawn error when they have text, always the exit code, signal and timeout. */
export function bannerFailure(result, timeoutMs) {
  const parts = [`exit ${result.code ?? 'none'}`]
  if (result.signal) parts.push(`signal ${result.signal}`)
  if (result.timedOut) parts.push(timeoutMs ? `timed out after ${timeoutMs / 1000}s` : 'timed out')
  const text = [result.stderr, result.error].map((t) => (t ?? '').trim()).filter(Boolean).join(' / ')
  if (text) parts.push(text)
  return parts.join(', ')
}

/**
 * @param {{mac?: boolean}} [opts] mac=false skips the Mac notification (a queued message already shown there)
 * @returns {Promise<boolean>} whether ntfy accepted the message; false when ntfy is not configured or notify is off
 */
async function notify(ctx, message, loud = false, { mac = true } = {}) {
  if (!ctx.config.notify) return false
  const text = ctx.redactor.apply(message)
  if (mac) {
    const script = `display notification "${escapeAppleScript(text)}" with title "ship bot"${loud ? ' sound name "Basso"' : ''}`
    const result = await ctx.runner.run({ kind: 'notify', cmd: 'osascript', args: ['-e', script], env: ctx.baseEnv, timeoutMs: BANNER_TIMEOUT_MS })
    if (result.code !== 0) ctx.say('warn', `notification failed: ${bannerFailure(result, BANNER_TIMEOUT_MS)}`)
  }
  return notifyNtfy(ctx, text, loud)
}

/** ntfy turns a longer body into an attachment the phone shows without the text (ops' cta-watch). */
const NTFY_MAX_BYTES = 4000

/**
 * The same message to the owner's phone through ntfy, when `ntfy` is
 * configured. Same shape as ops' scripts/cta-watch.mjs: POST to
 * <url>/<topic>, Title, Priority and Tags headers, a bearer token when
 * there is one (the server is deny-all, so without a token it answers 403).
 * A failed POST is one warning line, never a thrown error: the merge or
 * deploy it reports has already happened.
 * @returns {Promise<boolean>} whether ntfy accepted it
 */
async function notifyNtfy(ctx, text, loud) {
  const ntfy = ctx.config.ntfy
  if (!ntfy) return false
  const headers = {
    'User-Agent': 'gorfednet-ship-bot',
    Title: 'ship bot',
    Priority: loud ? 'high' : 'default',
    Tags: loud ? 'rotating_light' : 'package',
  }
  try {
    if (ntfy.tokenFile) {
      const token = ctx.fsx.read(ntfy.tokenFile).trim()
      if (token) {
        ctx.redactor.add([token])
        headers.Authorization = `Bearer ${token}`
      }
    }
    const res = await ctx.fetchImpl(`${ntfy.url}/${ntfy.topic}`, {
      method: 'POST',
      headers,
      body: Buffer.from(text, 'utf8').subarray(0, NTFY_MAX_BYTES).toString('utf8'),
      signal: AbortSignal.timeout(15_000),
    })
    if (res.status === 401 || res.status === 403) throw new Error(`ntfy answered HTTP ${res.status}: ntfy.tokenFile must hold a token the topic accepts`)
    if (!res.ok) throw new Error(`ntfy answered HTTP ${res.status}`)
    return true
  } catch (cause) {
    ctx.say('warn', `ntfy notification failed: ${cause.message}${cause.cause?.code ? ` (cause ${cause.cause.code})` : ''}`)
    return false
  }
}

/**
 * Show the owner a block's notification once per head (state-backed: a lost
 * state file costs at most one repeat). Dry run: say it would.
 */
async function notifyOnce(ctx, headState, tag, block) {
  headState.notified ??= {}
  if (headState.notified[block.key]) return
  if (ctx.dry) {
    ctx.say('info', `${tag}: would notify: ${block.notify}`)
    headState.notified[block.key] = 'dry-run'
    return
  }
  headState.notified[block.key] = ctx.clock.now().toISOString()
  ctx.state.save()
  await notify(ctx, block.notify, true)
}

/** Comment on a PR once per head per reason. Dry run: say what would be posted. */
async function postOnce(ctx, repo, number, sha, key, text) {
  const headState = ctx.state.head(repo.slug, number, sha, ctx.clock.now().toISOString())
  if (headState.comments[key]) return
  const body = `${ctx.redactor.apply(text)}\n\n${marker(key, sha)}`
  if (ctx.dry) {
    ctx.say('info', `${repo.slug}#${number}: would comment: ${ctx.redactor.apply(text).split('\n')[0]}`)
    headState.comments[key] = 'dry-run'
    return
  }
  // The state file can be lost; the marker in the PR's own comments cannot.
  const existing = await ctx.github.listIssueComments(repo.slug, number)
  // Only the bot's own comment counts: anyone can paste a hidden marker (row 1.492 Fable read, L5).
  const own = existing.find((c) => isBotLogin(ctx, c.user) && (c.body ?? '').includes(marker(key, sha)))
  if (!own) await ctx.github.createComment(repo.slug, number, body)
  // A comment found rather than posted keeps its own time, so a lost state file doesn't restart a bump's seven days (row 1.797).
  headState.comments[key] = own && Number.isFinite(Date.parse(own.created_at)) ? own.created_at : ctx.clock.now().toISOString()
  ctx.state.save()
}

