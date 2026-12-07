/**
 * A train carries only heads the reviewer has read. Dependabot pull requests get no review job of
 * their own, so a train built over them said "reviewed on their own pull requests" about unread code
 * (2026-11-17, three carried heads). The guard reads the same verdict as the merge gate.
 */
import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { headPushedAt, main, parseArgs, reviewAlreadyRequested, trainHeadsVerdict, withoutTrainModeReviews } from '../scripts/train-heads-clean.mjs'

describe('trainHeadsVerdict', () => {
  it('passes when every carried head is clean', () => {
    assert.equal(trainHeadsVerdict([{ pr: 1, state: 'clean', findings: 0 }, { pr: 2, state: 'clean', findings: 0 }]).ok, true)
  })
  it('blocks a head nobody reviewed, and names it', () => {
    const v = trainHeadsVerdict([{ pr: 1, state: 'clean', findings: 0 }, { pr: 2, state: 'not-run', findings: 0 }])
    assert.equal(v.ok, false)
    assert.deepEqual(v.blocked.map((b) => b.pr), [2])
  })
  it('blocks a head with findings', () => {
    assert.equal(trainHeadsVerdict([{ pr: 3, state: 'findings', findings: 2 }]).ok, false)
  })
  it('blocks an empty list, since nothing was checked', () => {
    assert.equal(trainHeadsVerdict([]).ok, false)
  })
})

describe('reviewAlreadyRequested', () => {
  const pushed = '2026-11-18T10:00:00Z'
  const now = Date.parse('2026-11-18T10:10:00Z')
  const owner = { author_association: 'OWNER', user: { login: 'someone', type: 'User' } }
  const ask = (body, created_at = '2026-11-18T10:05:00Z', who = owner) => [{ body, created_at, ...who }]
  it('sees a trigger comment posted after the push, so no second one is added', () => {
    assert.equal(reviewAlreadyRequested(ask('claude review'), pushed, { now }), true)
    assert.equal(reviewAlreadyRequested(ask('thanks\r\nclaude review\r\n'), pushed, { now }), true)
  })
  it('reads the trigger the way the workflow does: any case', () => {
    assert.equal(reviewAlreadyRequested(ask('Claude Review'), pushed, { now }), true)
    assert.equal(reviewAlreadyRequested(ask('  CLAUDE REVIEW  '), pushed, { now }), true)
  })
  it('ignores a trigger from before the push, a near-miss line and unrelated comments', () => {
    assert.equal(reviewAlreadyRequested(ask('claude review', '2026-11-18T09:00:00Z'), pushed, { now }), false)
    assert.equal(reviewAlreadyRequested(ask('please claude review this'), pushed, { now }), false)
    assert.equal(reviewAlreadyRequested([], pushed, { now }), false)
  })
  it('ignores a comment the workflow would skip: no write access, or a bot', () => {
    const stranger = { author_association: 'NONE', user: { login: 'x', type: 'User' } }
    const bot = { author_association: 'MEMBER', user: { login: 'some-app[bot]', type: 'Bot' } }
    assert.equal(reviewAlreadyRequested(ask('claude review', undefined, stranger), pushed, { now }), false)
    assert.equal(reviewAlreadyRequested(ask('claude review', undefined, bot), pushed, { now }), false)
  })
  it('counts the ship-bot login only when it is named', () => {
    const sb = { author_association: 'NONE', user: { login: 'ship-bot[bot]', type: 'Bot' } }
    assert.equal(reviewAlreadyRequested(ask('claude review', undefined, sb), pushed, { now, shipBotLogin: 'ship-bot[bot]' }), true)
    assert.equal(reviewAlreadyRequested(ask('claude review', undefined, sb), pushed, { now }), false)
  })
  it('lets a request lapse after 45 minutes so a dead run is asked for again', () => {
    const late = Date.parse('2026-11-18T10:51:00Z')
    assert.equal(reviewAlreadyRequested(ask('claude review'), pushed, { now: late }), false)
    assert.equal(reviewAlreadyRequested(ask('claude review'), pushed, { now: Date.parse('2026-11-18T10:49:00Z') }), true)
  })
})

// A commit made earlier and pushed later keeps its old committer date. The request made on the
// previous head (10:05) must not count for the new head, which GitHub saw at 10:10.
describe('headPushedAt', () => {
  const committed = '2026-11-18T10:00:00Z'
  const now = Date.parse('2026-11-18T10:12:00Z')
  const owner = { author_association: 'OWNER', user: { login: 'someone', type: 'User' } }
  const old = [{ body: 'claude review', created_at: '2026-11-18T10:05:00Z', ...owner }]
  it('uses the earliest check suite GitHub created for the head, when it is later than the commit', () => {
    assert.equal(headPushedAt(committed, ['2026-11-18T10:10:30Z', '2026-11-18T10:10:10Z']), '2026-11-18T10:10:10Z')
  })
  it('falls back to the committer date when GitHub has no suite for the head', () => {
    assert.equal(headPushedAt(committed, []), committed)
    assert.equal(headPushedAt(committed, undefined), committed)
  })
  it('never goes earlier than the commit', () => {
    assert.equal(headPushedAt(committed, ['2026-11-18T09:00:00Z']), committed)
  })
  it('a head committed earlier but pushed after the old request still gets asked for', () => {
    assert.equal(reviewAlreadyRequested(old, committed, { now }), true)
    assert.equal(reviewAlreadyRequested(old, headPushedAt(committed, ['2026-11-18T10:10:10Z']), { now }), false)
  })
})

// The CLI must run however node was pointed at it. A skipped CLI block exits 0, which this
// script documents as "every carried head is clean". With no arguments a running CLI exits 2
// (arguments missing), so exit 0 here means the guard silently did nothing.
describe('CLI entry point', () => {
  const scripts = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts')
  const run = (script) => spawnSync(process.execPath, [script], { encoding: 'utf8' })
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'heads gate ')))
  const copy = join(scratch, 'my scripts é')
  cpSync(scripts, copy, { recursive: true, dereference: true, filter: (src) => !src.includes('node_modules') })
  const linked = join(scratch, 'linked')
  symlinkSync(copy, linked)
  const fileLink = join(scratch, 'heads-link.mjs')
  symlinkSync(join(copy, 'train-heads-clean.mjs'), fileLink)

  it('runs when started by its real path', () => {
    assert.equal(run(join(scripts, 'train-heads-clean.mjs')).status, 2)
  })
  it('runs through a symlinked directory', () => {
    assert.equal(run(join(linked, 'train-heads-clean.mjs')).status, 2)
  })
  it('runs through a symlink to the file', () => {
    assert.equal(run(fileLink).status, 2)
  })
  it('runs from a directory with a space and a non-ASCII character in its name', () => {
    assert.equal(run(join(copy, 'train-heads-clean.mjs')).status, 2)
  })
  it('does not run its CLI when imported', () => {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `import(${JSON.stringify(join(linked, 'train-heads-clean.mjs'))})`], { encoding: 'utf8' })
    assert.equal(r.status, 0)
  })
  process.on('exit', () => rmSync(scratch, { recursive: true, force: true }))
})

describe('parseArgs', () => {
  const base = ['--repo', 'gorfednet/x']
  it('reads one comma-separated list, with an optional head per entry', () => {
    const p = parseArgs([...base, '--prs', '11,12:ABCDEF1'])
    assert.equal(p.ok, true)
    assert.deepEqual(p.prs, [{ pr: 11, sha: null }, { pr: 12, sha: 'abcdef1' }])
  })
  it('refuses stray tokens: --prs 11 12 must not check #11 alone', () => {
    assert.equal(parseArgs([...base, '--prs', '11', '12']).ok, false)
  })
  it('refuses a repeated flag, an unknown flag, a missing value and a bad entry', () => {
    assert.equal(parseArgs([...base, '--prs', '11', '--prs', '12']).ok, false)
    assert.equal(parseArgs([...base, '--prs', '11', '--frobnicate']).ok, false)
    assert.equal(parseArgs([...base, '--prs']).ok, false)
    assert.equal(parseArgs([...base, '--prs', '11,x']).ok, false)
    assert.equal(parseArgs(['--prs', '11']).ok, false)
    assert.equal(parseArgs([...base, '--request', '--request', '--prs', '11']).ok, false)
  })
  it('collapses a repeated number, and refuses one named with two heads', () => {
    assert.deepEqual(parseArgs([...base, '--prs', '11,11']).prs, [{ pr: 11, sha: null }])
    assert.equal(parseArgs([...base, '--prs', '11:abcdef1,11:1234567']).ok, false)
  })
})

describe('withoutTrainModeReviews', () => {
  it('drops a release-train review comment', () => {
    const c = [{ body: 'Reviewed this release train: merges only\n<!-- claude-review head=x findings=0 -->' }, { body: 'hello' }]
    assert.equal(withoutTrainModeReviews(c).length, 1)
  })
})

// The CLI body, with gh and the clone's version control replaced. A fake gh answers by URL and records what it posted.
describe('main', () => {
  const H = 'a'.repeat(40)
  const marker = (head, n = 0, at = '2026-11-18T10:00:00Z', body = '') => ({ body: `${body}<!-- claude-review head=${head} findings=${n} -->`, user: { login: 'github-actions[bot]' }, created_at: at, html_url: 'u' })
  const fake = ({ prs, comments = {}, vcs }) => {
    const posted = []
    const gh = (args) => {
      const url = args.find((a) => a.startsWith('repos/')) ?? ''
      if (args[0] === 'pr' && args[1] === 'comment') { posted.push(args[2]); return '' }
      if (args[1] === 'user') return 'me\n'
      let m
      if ((m = /pulls\/(\d+)$/.exec(url))) return JSON.stringify(prs[m[1]])
      if ((m = /issues\/(\d+)\/comments/.exec(url))) return JSON.stringify([comments[m[1]] ?? []])
      if (/check-suites/.test(url)) return '[]'
      if (/commits\//.test(url)) return '2026-11-18T09:00:00Z\n'
      if (/branches\//.test(url)) return 'f'.repeat(40) + '\n'
      throw new Error(`unexpected gh ${args.join(' ')}`)
    }
    const out = []
    const code = (argv, env = {}) => main(argv, { gh, git: vcs ?? (() => { throw new Error('no clone') }), env, now: Date.parse('2026-11-18T10:10:00Z'), log: (l) => out.push(l), err: (l) => out.push(l) })
    return { code, posted, out }
  }
  const open = (sha = H) => ({ sha, state: 'open', base: 'main' })
  const closed = { sha: H, state: 'closed', base: 'main' }

  it('exits 0 for clean heads, 1 for one with no review', () => {
    const t = fake({ prs: { 1: open(), 2: open() }, comments: { 1: [marker(H)], 2: [marker(H)] } })
    assert.equal(t.code(['--repo', 'o/r', '--prs', '1,2']), 0)
    assert.equal(fake({ prs: { 1: open() } }).code(['--repo', 'o/r', '--prs', '1']), 1)
  })
  it('exits 2 on stray arguments', () => {
    const t = fake({ prs: { 1: open(), 2: open() }, comments: { 1: [marker(H)], 2: [marker(H)] } })
    assert.equal(t.code(['--repo', 'o/r', '--prs', '1', '2']), 2)
  })
  it('blocks a head that is not the one the train carries', () => {
    const t = fake({ prs: { 1: open() }, comments: { 1: [marker(H)] } })
    assert.equal(t.code(['--repo', 'o/r', '--prs', '1:bbbbbbb']), 1)
    assert.equal(t.code(['--repo', 'o/r', '--prs', `1:${H.slice(0, 9)}`]), 0)
  })
  it('does not count a train-mode review as a read of the code', () => {
    const t = fake({ prs: { 1: open() }, comments: { 1: [marker(H, 0, '2026-11-18T10:00:00Z', 'Reviewed this release train\n')] } })
    assert.equal(t.code(['--repo', 'o/r', '--prs', '1']), 1)
  })
  it('blocks a closed pull request and does not comment on it', () => {
    const t = fake({ prs: { 1: closed } })
    assert.equal(t.code(['--repo', 'o/r', '--prs', '1', '--request']), 1)
    assert.deepEqual(t.posted, [])
  })
  it('--request posts once per head, even for a repeated number', () => {
    const t = fake({ prs: { 1: open(), 2: closed } })
    assert.equal(t.code(['--repo', 'o/r', '--prs', '1,1,2', '--request']), 1)
    assert.deepEqual(t.posted, ['1'])
  })
  it('--request recognises its own earlier comment without SHIP_BOT_LOGIN', () => {
    const mine = { body: 'claude review', created_at: '2026-11-18T10:05:00Z', author_association: 'NONE', user: { login: 'me', type: 'Bot' } }
    const t = fake({ prs: { 1: open() }, comments: { 1: [mine] } })
    assert.equal(t.code(['--repo', 'o/r', '--prs', '1', '--request']), 1)
    assert.deepEqual(t.posted, [])
  })
  it('with --clone, a clean review of an older head is only trusted when the clone can confirm it', () => {
    const OLD = 'c'.repeat(40)
    const refuse = () => { throw new Error('cannot confirm') }
    assert.equal(fake({ prs: { 1: open() }, comments: { 1: [marker(OLD)] }, vcs: refuse }).code(['--repo', 'o/r', '--prs', '1', '--clone', '/x']), 2)
    assert.equal(fake({ prs: { 1: open() }, comments: { 1: [marker(OLD, 3)] }, vcs: () => '' }).code(['--repo', 'o/r', '--prs', '1', '--clone', '/x']), 1)
  })
  it('exits 2 when GitHub cannot be read', () => {
    assert.equal(fake({ prs: {} }).code(['--repo', 'o/r', '--prs', '9']), 2)
  })
})
