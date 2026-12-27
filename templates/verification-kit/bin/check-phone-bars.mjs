#!/usr/bin/env node
/**
 * A change to a phone's bars carries a run in the simulator's real Safari.
 *
 * On 26 December 2026 a page showed above its header on the owner's iPhone for the fourth time. The
 * test for it imitated an iPhone in Chromium, which has no such strip, and it had stayed green through
 * three fixes. The pool has no iOS, so this reads the proof instead: when a pull request's own diff
 * touches a fixed or sticky box, a safe-area rule or the viewport tag, its body has to carry the last
 * line `ios-safari-edges.mjs` printed, all clear, for these very lines.
 *
 *   node verification-kit/bin/check-phone-bars.mjs --base origin/main [--head HEAD] [--body-file <file>]
 *
 * The body comes from --body-file, or live from GitHub (GITHUB_REPOSITORY, PR_NUMBER and GH_TOKEN), or
 * from PR_BODY when GitHub won't show it: a rerun is handed the body the pull request had at first.
 * Exit 0: no bar touched, or the run is there. 1: it is missing, failed or older than the change. 2: could not tell.
 */
import { readFileSync } from 'node:fs'
import { rejectUnknownArgument } from '../lib/cliArgs.mjs'
import { isMain } from '../lib/isMain.mjs'
import { barChanges, mark } from '../lib/phoneBarDiff.mjs'
import { readStamps } from '../lib/phoneEdges.mjs'

/** null when the change is covered, or what is wrong. */
export function verdict(changes, body) {
  const wanted = mark(changes)
  if (wanted === 'none') return null
  const stamps = readStamps(body)
  if (!stamps.length) return `the body has no run in it. The mark of this change is ${wanted}`
  const mine = stamps.filter(({ bars }) => bars === wanted)
  if (!mine.length) return `the body has a run on other code (bars ${stamps.map(({ bars }) => bars).join(', ')}), and this change is ${wanted}`
  // The newest line for this code decides, and a failed run beside a clear one is still a finding.
  return mine.every(({ passed }) => passed) ? null : 'the run in the body is not all clear'
}

async function liveBody(env) {
  if (!env.GITHUB_REPOSITORY || !env.PR_NUMBER || !env.GH_TOKEN) return null
  try {
    const answer = await fetch(`${env.GITHUB_API_URL ?? 'https://api.github.com'}/repos/${env.GITHUB_REPOSITORY}/pulls/${env.PR_NUMBER}`, {
      headers: { authorization: `Bearer ${env.GH_TOKEN}`, accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(15000),
    })
    return answer.ok ? (await answer.json()).body ?? '' : null
  } catch { return null }
}

async function main(args) {
  const o = { base: 'origin/main', head: 'HEAD' }
  for (let i = 0; i < args.length; i += 2) {
    const name = { '--base': 'base', '--head': 'head', '--body-file': 'file' }[args[i]]
    if (!name || args[i + 1] === undefined) rejectUnknownArgument('check-phone-bars', args[i])
    o[name] = args[i + 1]
  }
  let changes
  try { changes = barChanges(o) } catch (error) {
    console.error(`check-phone-bars: the change could not be read: ${error.stderr || error.message}`)
    return 2
  }
  if (!changes.length) { console.log('check-phone-bars: this change touches no fixed or sticky bar, safe-area rule or viewport tag'); return 0 }
  console.log(`check-phone-bars: ${changes.length} changed line(s) about a phone's bars, for example:`)
  for (const { file, sign, line, text } of changes.slice(0, 8)) console.log(`  ${file}:${line} ${sign} ${text.slice(0, 120)}`)
  const body = o.file ? readFileSync(o.file, 'utf8') : await liveBody(process.env) ?? process.env.PR_BODY
  if (body === undefined) { console.error('check-phone-bars: no pull request body to read'); return 2 }
  const problem = verdict(changes, body)
  if (!problem) { console.log(`check-phone-bars: the body carries a clear run in the simulator for bars ${mark(changes)}`); return 0 }
  console.error(`check-phone-bars: ${problem}.
Commit, serve the build on a Mac with Xcode, and run
  node verification-kit/bin/ios-safari-edges.mjs --address <address> --states <list> --udid <simulator> --out <dir>
from this clone. Put its last line in the pull request's body, then run this job again.`)
  return 1
}

if (isMain(import.meta.url)) process.exitCode = await main(process.argv.slice(2))
