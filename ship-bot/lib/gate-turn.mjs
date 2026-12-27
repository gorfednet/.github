/**
 * A turn on this Mac's one test lock (ops `gate-run`), for the second try of a
 * setup that failed beside another suite (plan row 1.738).
 *
 * The line can be an hour long and a pass must not wait in it. So a named hc
 * terminal waits instead: it runs `gate-run`, which queues in arrival order and
 * then holds the lock. Each pass asks hc once whether the terminal still waits or
 * has the lock. The hold lasts 6 minutes, and longer only while the bot's claim
 * file exists, so a bot that never comes doesn't keep every session's gate
 * waiting. Ending the terminal gives the lock back: hc ends the `gate` terminal
 * with its parent (`die_with_parent`).
 */
import { join } from 'node:path'
import { succeeded } from './runner.mjs'

/** How long the lock is held with no claim: a pass comes every 2 minutes. */
export const TURN_HOLD_SECONDS = 6 * 60

/** A second try starts, and claims the lock, only this soon after it was won: before the unclaimed hold can end. */
export const TURN_START_WITHIN_MS = 5 * 60_000

/** hc takes 1 to 32 of a-z 0-9 - _ and refuses a name in use, so one repository has at most one turn. */
export const turnName = (repo) => `turn-${repo.dir.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`.slice(0, 32)

/** While this file exists the hold goes on. It is outside the workspace, which each deploy wipes. */
export const claimPath = (ctx, repo) => join(ctx.config.stateDir, `${turnName(repo)}.claim`)

/** Past every setup and deploy step's own limit the claim is a leftover, and the hold ends whatever the file says. */
const claimSeconds = (ctx, repo) => 60 * [...repo.setup, ...repo.deploy].reduce((sum, s) => sum + (s.timeoutMinutes ?? ctx.config.defaultStepTimeoutMinutes), 0)

export const holdCommand = (ctx, repo) => `sleep ${TURN_HOLD_SECONDS}; n=0; while [ -e '${claimPath(ctx, repo)}' ] && [ $n -lt ${claimSeconds(ctx, repo)} ]; do sleep 5; n=$((n+5)); done`

/** Keep the lock for as long as the deploy takes. endTurn drops the claim. */
export const claimTurn = (ctx, repo) => ctx.fsx.append(claimPath(ctx, repo), 'claimed\n')

const hc = (ctx, args) => ctx.runner.run({ kind: 'turn', cmd: 'hc', args, env: ctx.baseEnv, timeoutMs: 30_000 })

/** Take a place in line. Returns null, or why it could not. */
export async function takeTurn(ctx, repo) {
  // A claim left by a bot that was stopped would keep this turn's lock too.
  ctx.fsx.remove(claimPath(ctx, repo))
  // --no-parent: a pass started by hand in a terminal must not end the turn, or be typed into, when that terminal ends.
  const r = await hc(ctx, [
    'run', '--bg', '--json', '--no-notify', '--no-parent', '--rm', '--name', turnName(repo), '--cwd', repo.workDir, '--',
    '/usr/bin/env', 'GATE_RUN_WAIT=1', 'GATE_RUN_QUIET=1', 'gate-run', repo.workDir, holdCommand(ctx, repo),
  ])
  if (succeeded(r)) return null
  return r.timedOut ? 'hc timed out' : r.error ? `hc could not start (${r.error})` : `hc exited ${r.code}`
}

const NO_HC = Symbol('hc could not start')

/**
 * One terminal as hc describes it, null when hc says there is none, undefined when hc gave no usable answer, and NO_HC
 * when hc could not be started, which says nothing about a terminal that may still be running.
 */
async function terminal(ctx, name) {
  const r = await hc(ctx, ['get', name, '--json'])
  if (r.error) return NO_HC
  try {
    const t = JSON.parse(r.stdout || r.stderr)
    if (t.error) return t.error.kind === 'not_found' ? null : undefined
    return t.state === 'live' ? t : t.state ? null : undefined
  } catch {
    return undefined
  }
}

/**
 * 'none' (no place in line), 'waiting', 'held' (the lock is this repository's, with time left), 'late' (its, but too little
 * of the hold is left to start), 'unknown' (hc did not answer) or 'no-hc' (hc could not be started).
 */
export async function readTurn(ctx, repo) {
  const mine = await terminal(ctx, turnName(repo))
  if (mine === NO_HC) return 'no-hc'
  if (mine === undefined) return 'unknown'
  if (mine === null) return 'none'
  const gate = await terminal(ctx, 'gate')
  if (gate === undefined || gate === NO_HC) return 'unknown'
  // gate-run starts the `gate` terminal from inside ours, so hc records ours as its parent. A name or a folder could match another session's gate.
  if (!gate || !mine.address || gate.parent !== mine.address) return 'waiting'
  // A gate with no start time can't be shown to have time left.
  return ctx.clock.now().getTime() - gate.created_ms <= TURN_START_WITHIN_MS ? 'held' : 'late'
}

/**
 * Leave the line, or give the lock back. Only this repository's terminal is named, so another session's gate is never
 * touched. False when hc did not confirm it, so the caller asks again.
 */
export async function endTurn(ctx, repo) {
  ctx.fsx.remove(claimPath(ctx, repo))
  const r = await hc(ctx, ['kill', turnName(repo), '--json'])
  return succeeded(r) || (!r.error && /"not_found"/.test(`${r.stdout}${r.stderr}`))
}

/**
 * The full suite another session is running, in words, or null. A setup that fails with none is really broken, and blocks
 * at once. The load isn't read: the merge already needed a low one, and after a failure it is mostly the setup's own.
 */
export async function besideWhat(ctx) {
  const gate = await terminal(ctx, 'gate')
  if (gate === undefined) return 'hc did not say whether another suite was running'
  return gate && gate !== NO_HC ? "another session's full suite was running" : null
}
