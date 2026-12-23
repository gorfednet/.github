import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { baseMergesFrom } from '../ship-bot/lib/gates.mjs'
import { onlyCleanMergesOfMain } from '../scripts/lib/mergeOfMain.mjs'
import { REVIEW_BOT_LOGIN, claudeReviewVerdict } from '../scripts/lib/reviewVerdict.mjs'

// git-net's pause between attempts (row 1.511): the retries are tested in gitNet.test.mjs, not the wait.
process.env.GIT_NET_PAUSE ??= '0'

const dir = mkdtempSync(join(tmpdir(), 'mom-'))
after(() => rmSync(dir, { recursive: true, force: true }))
const git = (args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
const commit = (file, text, msg) => { writeFileSync(join(dir, file), text); git(['add', file]); git(['commit', '-q', '-m', msg]); return git(['rev-parse', 'HEAD']).trim() }

// main: m1; the branch forks at m1 and adds b1 (the reviewed head). Main moves on (m2 edits other.txt, m3 edits x.txt).
git(['init', '-q', '-b', 'main'])
commit('x.txt', 'one\ntwo\nthree\n', 'm1')
git(['checkout', '-q', '-b', 'pr'])
const b1 = commit('feature.txt', 'f\n', 'b1')
git(['checkout', '-q', 'main'])
commit('other.txt', 'o\n', 'm2')
commit('x.txt', 'ONE\ntwo\nthree\n', 'm3')
git(['update-ref', 'refs/remotes/origin/main', 'main'])
git(['checkout', '-q', 'pr'])
git(['merge', '-q', '--no-edit', 'origin/main'])
const cleanMerge = git(['rev-parse', 'HEAD']).trim()
const run = (base, head) => onlyCleanMergesOfMain({ git, base, head, main: 'refs/remotes/origin/main' })

describe('onlyCleanMergesOfMain', () => {
  it('accepts a head that only adds a clean merge of main to the reviewed head', () => {
    const r = run(b1, cleanMerge)
    assert.equal(r.ok, true)
    assert.equal(r.merges, 1)
  })
  it('refuses a code commit after the reviewed head, even with a clean merge on top', () => {
    const code = commit('feature.txt', 'f\nmore\n', 'b2')
    assert.equal(run(b1, code).ok, false)
    git(['merge', '-q', '--no-edit', 'origin/main'])
    assert.equal(run(b1, git(['rev-parse', 'HEAD']).trim()).ok, false)
    git(['reset', '-q', '--hard', cleanMerge])
  })
  it('refuses a merge that edits code in the merge commit itself', () => {
    git(['checkout', '-q', '-b', 'pr2', b1])
    git(['merge', '-q', '--no-commit', '--no-ff', 'origin/main'])
    writeFileSync(join(dir, 'feature.txt'), 'f\nsneaked in\n')
    git(['add', 'feature.txt'])
    git(['commit', '-q', '-m', 'merge main (with an edit)'])
    assert.equal(run(b1, git(['rev-parse', 'HEAD']).trim()).ok, false)
    git(['checkout', '-q', 'pr'])
  })
  it('refuses a merge of something that is not main, and an unrelated or missing base', () => {
    git(['checkout', '-q', '-b', 'side', b1])
    const s1 = commit('side.txt', 's\n', 's1')
    git(['checkout', '-q', 'pr'])
    git(['merge', '-q', '--no-edit', s1])
    assert.equal(run(b1, git(['rev-parse', 'HEAD']).trim()).ok, false)
    git(['reset', '-q', '--hard', cleanMerge])
    assert.equal(run('f'.repeat(40), cleanMerge).ok, false)
    assert.equal(run(cleanMerge, cleanMerge).ok, false)
  })
})

describe('merges that hide a resolution or a bad shape', () => {
  it('refuses a conflict resolved by taking one side, and a merge -s ours', () => {
    git(['checkout', '-q', '-b', 'c1', b1])
    commit('x.txt', 'one\nTWO-branch\nthree\n', 'c1 edits x')
    const reviewed = git(['rev-parse', 'HEAD']).trim()
    git(['checkout', '-q', 'main'])
    commit('x.txt', 'one\nTWO-main\nthree\n', 'm4 edits x')
    git(['update-ref', 'refs/remotes/origin/main', 'main'])
    git(['checkout', '-q', 'c1'])
    try { git(['merge', '-q', '--no-edit', 'refs/remotes/origin/main']) } catch { /* conflict */ }
    git(['checkout', '--ours', 'x.txt']); git(['add', 'x.txt']); git(['commit', '-q', '--no-edit'])
    assert.equal(run(reviewed, git(['rev-parse', 'HEAD']).trim()).ok, false, '--ours resolution')
    git(['reset', '-q', '--hard', reviewed])
    git(['merge', '-q', '-s', 'ours', '--no-edit', 'refs/remotes/origin/main'])
    assert.equal(run(reviewed, git(['rev-parse', 'HEAD']).trim()).ok, false, '-s ours')
    git(['checkout', '-q', 'pr'])
  })
  it('refuses -s ours where the redo does not conflict (main touched a file the branch did not)', () => {
    git(['checkout', '-q', '-b', 'ours2', b1])
    git(['merge', '-q', '-s', 'ours', '--no-edit', 'refs/remotes/origin/main'])
    assert.equal(run(b1, git(['rev-parse', 'HEAD']).trim()).ok, false)
    git(['checkout', '-q', 'pr'])
  })
  it('refuses swapped parents (main merged into the branch the wrong way round) and a base that is not an ancestor', () => {
    git(['checkout', '-q', '-b', 'swap', 'refs/remotes/origin/main'])
    git(['merge', '-q', '--no-edit', b1])
    assert.equal(run(b1, git(['rev-parse', 'HEAD']).trim()).ok, false)
    git(['checkout', '-q', 'pr'])
    const other = 'a1' + b1.slice(2)
    assert.equal(run(other, cleanMerge).ok, false)
    git(['checkout', '-q', '-b', 'b2line', b1])
    const b2 = commit('feature.txt', 'f\nb2\n', 'b2 reviewed')
    git(['reset', '-q', '--hard', b1])
    git(['merge', '-q', '--no-edit', 'refs/remotes/origin/main'])
    assert.equal(run(b2, git(['rev-parse', 'HEAD']).trim()).ok, false, 'reviewed head no longer on the line')
    git(['checkout', '-q', 'pr'])
  })
})

describe('the clean heads a verdict reports', () => {
  const bot = (head, findings, at) => ({ body: `<!-- claude-review head=${head} findings=${findings} -->`, user: { login: REVIEW_BOT_LOGIN }, created_at: at })
  it('reports the newest verdict, and a findings verdict wins a same-second tie', () => {
    const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40)
    const v = claudeReviewVerdict([bot(A, 0, '2026-11-13T10:00:00Z'), bot(B, 2, '2026-11-13T11:00:00Z'), bot(C, 0, '2026-11-13T12:00:00Z')], 'd'.repeat(40))
    assert.equal(v.state, 'not-run')
    assert.deepEqual(v.lastReview, { head: C, findings: 0, at: '2026-11-13T12:00:00Z' })
  })
  it('a clean and a findings verdict in the same second: findings is the last review', () => {
    const A = 'a'.repeat(40)
    const v = claudeReviewVerdict([bot(A, 2, '2026-11-13T10:00:00Z'), bot(A, 0, '2026-11-13T10:00:00Z')], 'd'.repeat(40))
    assert.equal(v.lastReview.findings, 2)
  })
  it('a later findings review, even of the same head, is the last review', () => {
    const A = 'a'.repeat(40)
    const v = claudeReviewVerdict([bot(A, 0, '2026-11-13T10:00:00Z'), bot(A, 2, '2026-11-13T11:00:00Z')], 'd'.repeat(40))
    assert.equal(v.lastReview.findings, 2)
  })
})

describe('review-status.mjs --clone', () => {
  // The clone fetches from itself: main's tip comes from the (fake) API, the head from refs/pull/9/head.
  const mainTip = git(['rev-parse', 'refs/remotes/origin/main']).trim()
  git(['remote', 'add', 'origin', dir])
  git(['update-ref', 'refs/pull/9/head', cleanMerge])
  git(['config', 'uploadpack.allowAnySHA1InWant', 'true'])
  const comments = JSON.stringify([[{ body: `<!-- claude-review head=${b1} findings=0 -->`, user: { login: REVIEW_BOT_LOGIN }, created_at: '2026-11-13T10:00:00Z', html_url: 'u' }]])

  const fakeGh = (head, body = JSON.parse(comments)) => {
    const bin = mkdtempSync(join(tmpdir(), 'mom-gh-'))
    after(() => rmSync(bin, { recursive: true, force: true }))
    writeFileSync(join(bin, 'gh'), `#!/bin/sh\ncase "$*" in\n  *base.ref*) echo main ;;\n  *branches/main*) echo ${mainTip} ;;\n  *pulls/*) echo ${head} ;;\n  *comments*) cat <<'EOF'\n${JSON.stringify(body)}\nEOF\n ;;\nesac\n`, { mode: 0o755 })
    return bin
  }
  const status = (head, extra) => {
    const bin = fakeGh(head)
    try {
      return { code: 0, out: execFileSync('node', ['scripts/review-status.mjs', '--pr', '9', '--repo', 'o/r', ...extra], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } }) }
    } catch (e) {
      return { code: e.status, out: String(e.stdout) }
    }
  }
  it('reads not-run for a clone that cannot be used', () => {
    const bad = mkdtempSync(join(tmpdir(), 'mom-bad-'))
    after(() => rmSync(bad, { recursive: true, force: true }))
    execFileSync('git', ['-C', bad, 'init', '-q'])
    const r = status(cleanMerge, ['--clone', bad])
    assert.equal(r.code, 1, 'a clone with no origin never clears: not-run')
    assert.match(r.out, /not-run/)
    const gone = status(cleanMerge, ['--clone', join(bad, 'nowhere')])
    assert.equal(gone.code, 1, 'a missing clone is not-run too')
  })
  it('exits 2 when the clone is usable but the fetch fails', () => {
    const lost = mkdtempSync(join(tmpdir(), 'mom-lost-'))
    after(() => rmSync(lost, { recursive: true, force: true }))
    execFileSync('git', ['-C', lost, 'init', '-q'])
    execFileSync('git', ['-C', lost, 'remote', 'add', 'origin', join(lost, 'nowhere')])
    assert.equal(status(cleanMerge, ['--clone', lost]).code, 2)
  })
  it('stays not-run when a later review of the same head found something', () => {
    const bin = fakeGh(cleanMerge, [[{ body: `<!-- claude-review head=${b1} findings=0 -->`, user: { login: REVIEW_BOT_LOGIN }, created_at: '2026-11-13T10:00:00Z' }, { body: `<!-- claude-review head=${b1} findings=2 -->`, user: { login: REVIEW_BOT_LOGIN }, created_at: '2026-11-13T11:00:00Z' }]])
    let code = 0
    try { execFileSync('node', ['scripts/review-status.mjs', '--pr', '9', '--repo', 'o/r', '--clone', dir], { encoding: 'utf8', stdio: 'pipe', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } }) } catch (e) { code = e.status }
    assert.equal(code, 1)
  })
  it('reads clean for a clean merge of main after the clean head, not-run without --clone or after a code commit', () => {
    const ok = status(cleanMerge, ['--clone', dir])
    assert.equal(ok.code, 0)
    assert.match(ok.out, /clean .*clean merges of main/)
    const without = status(cleanMerge, [])
    assert.equal(without.code, 1)
    assert.match(without.out, /not-run/)
    const code = commit('feature.txt', 'f\nagain\n', 'b3')
    git(['update-ref', 'refs/pull/9/head', code])
    const after3 = status(code, ['--clone', dir])
    assert.equal(after3.code, 1)
    assert.match(after3.out, /not-run/)
  })
})

describe('review-status.mjs names the reviewed heads that only merge the base (plan row 1.662)', () => {
  /** Runs the real script on a pull request whose reviewed heads are `heads`, in order; ship-bot's reader reads its output. */
  const named = (heads, { head = heads.at(-1), clone = dir, base = 'main', findings = 1, path = '' } = {}) => {
    const bin = mkdtempSync(join(tmpdir(), 'mom-gh-'))
    after(() => rmSync(bin, { recursive: true, force: true }))
    git(['update-ref', 'refs/pull/9/head', head])
    const body = [heads.map((h, i) => ({ body: `<!-- claude-review head=${h} findings=${findings} -->`, user: { login: REVIEW_BOT_LOGIN }, created_at: `2026-12-23T10:0${i}:00Z` }))]
    writeFileSync(join(bin, 'gh'), `#!/bin/sh\necho "$*" >> "${bin}/calls"\ncase "$*" in\n  *base.ref*) echo ${base} ;;\n  *branches/*) echo ${git(['rev-parse', base === 'main' ? 'refs/remotes/origin/main' : base]).trim()} ;;\n  *pulls/*) echo ${head} ;;\n  *comments*) cat <<'EOF'\n${JSON.stringify(body)}\nEOF\n ;;\nesac\n`, { mode: 0o755 })
    let code = 0
    let out
    try {
      out = execFileSync('node', ['scripts/review-status.mjs', '--pr', '9', '--repo', 'o/r', ...(clone ? ['--clone', clone] : [])], { encoding: 'utf8', stdio: 'pipe', env: { ...process.env, PATH: `${bin}:${path}${process.env.PATH}` } })
    } catch (e) {
      code = e.status
      out = String(e.stdout)
    }
    return { code, out, merges: [...(baseMergesFrom(out) ?? [])], judged: baseMergesFrom(out) !== null, calls: readFileSync(join(bin, 'calls'), 'utf8').trim().split('\n').length }
  }
  const at = (rev = 'HEAD') => git(['rev-parse', rev]).trim()
  const moveMain = (file) => {
    git(['checkout', '-q', 'main'])
    commit(file, `${file}\n`, `main adds ${file}`)
    git(['update-ref', 'refs/remotes/origin/main', 'main'])
    git(['checkout', '-q', 'heads'])
  }
  const mergeMain = () => { git(['merge', '-q', '--no-edit', 'refs/remotes/origin/main']); return at() }
  let n1, m1, m2, n2
  before(() => {
    git(['checkout', '-q', '-b', 'heads', 'refs/remotes/origin/main'])
    n1 = commit('new.txt', 'n1\n', 'n1')
    moveMain('later1.txt')
    m1 = mergeMain()
    moveMain('later2.txt')
    m2 = mergeMain()
    n2 = commit('new.txt', 'n2\n', 'n2')
  })
  it('new work, merge, merge, new work: names both merges and neither head of new work', () => {
    const r = named([n1, m1, m2, n2])
    assert.equal(r.code, 1)
    assert.deepEqual(r.merges, [m1, m2])
    assert.match(r.out, /^#9 {2}findings {2}Claude reviewed .*\(round 4 of 4\)/)
  })
  it('names them on a clean and on an unreviewed head too', () => {
    assert.deepEqual(named([n1, m1, m2, n2], { findings: 0 }).merges, [m1, m2])
    const next = commit('new.txt', 'n3\n', 'n3')
    const r = named([n1, m1, m2], { head: next })
    assert.match(r.out, /not-run/)
    assert.deepEqual(r.merges, [m1, m2])
    // Clean heads under an unreviewed one: the merge check and this one share a single read of the base.
    assert.equal(named([n1, m1, m2], { head: next, findings: 0 }).calls, 4)
    git(['reset', '-q', '--hard', n2])
  })
  it('a merge with one extra edited line is not named', () => {
    moveMain('later3.txt')
    git(['merge', '-q', '--no-commit', '--no-ff', 'refs/remotes/origin/main'])
    writeFileSync(join(dir, 'later3.txt'), 'later3.txt\nextra\n')
    git(['add', 'later3.txt'])
    git(['commit', '-q', '-m', 'merge main (with an edit)'])
    assert.deepEqual(named([n1, m1, n2, at()]).merges, [m1])
    git(['reset', '-q', '--hard', n2])
  })
  it("a merge of a branch that isn't the base is not named, and is once that branch is the base", () => {
    git(['checkout', '-q', '-b', 'other-base', n2])
    commit('side2.txt', 's\n', 'side work')
    git(['checkout', '-q', 'heads'])
    git(['merge', '-q', '--no-ff', '--no-edit', 'other-base'])
    const side = at()
    assert.deepEqual(named([n1, m1, n2, side]).merges, [m1])
    assert.deepEqual(named([n1, m1, n2, side], { base: 'other-base' }).merges.includes(side), true)
    git(['reset', '-q', '--hard', n2])
  })
  it('new work under a merge is not named: the merge is judged from the head reviewed before it', () => {
    commit('new.txt', 'unreviewed\n', 'unreviewed work')
    moveMain('later4.txt')
    assert.deepEqual(named([n1, m1, n2, mergeMain()]).merges, [m1])
    git(['reset', '-q', '--hard', n2])
  })
  it('a base merge with a hand-resolved conflict is judged and not named', () => {
    git(['checkout', '-q', 'main'])
    commit('new.txt', 'from main\n', 'main adds new.txt too')
    git(['update-ref', 'refs/remotes/origin/main', 'main'])
    git(['checkout', '-q', 'heads'])
    try { mergeMain() } catch { /* conflict */ }
    git(['checkout', '--ours', 'new.txt'])
    git(['add', 'new.txt'])
    git(['commit', '-q', '--no-edit'])
    const r = named([n1, m1, n2, at()])
    assert.deepEqual([r.code, r.judged, r.merges], [1, true, [m1]])
    git(['reset', '-q', '--hard', n2])
  })
  it('no clone, or one that cannot be used, names none', () => {
    assert.equal(named([n1, m1, m2, n2], { clone: null }).judged, false)
    const r = named([n1, m1, m2, n2], { clone: join(dir, 'nowhere') })
    assert.deepEqual([r.code, r.judged], [1, false])
    const none = named([b1, n1, n2])
    assert.deepEqual([none.judged, none.merges], [true, []], 'judged, and none found')
  })
  it('a clone whose fetch fails, or a git that dies while judging, is exit 2 even when the head has a clean verdict', () => {
    const lost = mkdtempSync(join(tmpdir(), 'mom-lost-'))
    after(() => rmSync(lost, { recursive: true, force: true }))
    execFileSync('git', ['-C', lost, 'init', '-q'])
    execFileSync('git', ['-C', lost, 'remote', 'add', 'origin', join(lost, 'nowhere')])
    assert.equal(named([n1, m1, m2], { clone: lost, findings: 0 }).code, 2)
    const bin = mkdtempSync(join(tmpdir(), 'mom-git-'))
    after(() => rmSync(bin, { recursive: true, force: true }))
    const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
    for (const fault of ['kill -9 $$', 'exit 128']) {
      writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase "$*" in *merge-tree*) ${fault} ;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 })
      assert.equal(named([n1, m1, m2], { findings: 0, path: `${bin}:` }).code, 2, fault)
    }
  })
  it('a reviewed head the clone lacks is not named, nor is the merge after it', () => {
    assert.deepEqual(named([n1, 'f'.repeat(40), m2, n2]).merges, [])
  })
  it('under 3 reviewed heads it reads nothing more from GitHub, clone or not', () => {
    const two = named([n1, m1])
    assert.deepEqual([two.merges.length, two.calls], [0, 2])
    assert.equal(named([n1, m1], { clone: null }).calls, 2)
    assert.equal(named([n1, m1, m2]).calls, 4, 'the base ref and its tip, once')
  })
})
