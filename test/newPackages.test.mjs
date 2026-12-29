// Known malware never reaches `npm ci` (plan row 1.790). GitHub is a stand-in here, and answers the way the real
// one was seen to on 29 December 2026: an empty list for a clean version, for a version it can't parse and for a pip
// name in the wrong case alike. No known-bad package is downloaded: they are names in a list.
import '../scripts/lib/tempDir.mjs'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { CONTROLS, checkVersions, planRequests, readResponse } from '../scripts/gates/known-malware-lib.mjs'
import { checkPip, lockedPackages } from '../scripts/gates/check-new-packages.mjs'
import { evaluateAuditFindings, loadAllowlist, parseAuditReport } from '../scripts/npm-audit-gate-lib.mjs'

const CLI = resolve('scripts/gates/check-new-packages.mjs')
const MALWARE = {
  npm: { 'axios@1.14.1': 'GHSA-fw8c-xr5c-95f9', 'axios@0.30.4': 'GHSA-fw8c-xr5c-95f9', 'chalk@5.6.1': 'GHSA-2v46-p5h4-248w', 'debug@4.4.2': 'GHSA-8mgj-vmr8-frr6' },
  pip: { 'litellm@1.82.7': 'GHSA-92x9-889m-jgmw', 'num2words@0.5.15': 'GHSA-jxr6-qrxx-2ph2', 'MRCL2@1.0.5': 'GHSA-f3g9-pmww-pww3' },
}
const answer = (path) => {
  const q = new URL(`https://x/${path}`).searchParams
  const eco = q.get('ecosystem')
  const ids = new Map()
  for (const v of q.get('affects').split(',')) {
    if (MALWARE[eco][v]) ids.set(MALWARE[eco][v], { ghsa_id: MALWARE[eco][v], vulnerabilities: [{ package: { name: v.slice(0, v.lastIndexOf('@')) } }] })
  }
  return [...ids.values()]
}
const ask = async (path) => answer(path)
const quick = { pauses: [0, 0] }
const v = (name, version = '1.0.0') => ({ name, version })

describe('the malware lookup', () => {
  it('names a known-bad version and passes a clean one beside it', async () => {
    const r = await checkVersions('npm', [v('debug', '4.4.2'), v('lodash', '4.17.21')], { ask })
    assert.deepEqual(r.malware.map((m) => [m.name, m.id]), [['debug', 'GHSA-8mgj-vmr8-frr6']])
    assert.deepEqual([r.unknown, r.checked], [[], 2])
  })

  it('finds each control when it is itself what was asked about, both at once included', async () => {
    for (const eco of ['npm', 'pip']) {
      const r = await checkVersions(eco, CONTROLS[eco], { ask })
      assert.deepEqual(r.malware.map((m) => m.name).sort(), CONTROLS[eco].map((c) => c.name).sort())
    }
    const r = await checkVersions('npm', [v('axios', '1.7.0'), v('axios', '0.30.4')], { ask })
    assert.deepEqual([r.malware.map((m) => m.version), r.unknown], [['0.30.4'], []], 'two versions of one package are told apart')
  })

  it('says unknown, never clean, when the control does not come back', async () => {
    const r = await checkVersions('npm', [v('lodash')], { ask: async () => [], ...quick })
    assert.equal(r.checked, 0)
    assert.match(r.unknown[0].why, /control axios@1\.14\.1 did not come back/)
  })

  it('says unknown for a failed read, a reply that is no list, a full page and a stray advisory', async () => {
    const control = { ghsa_id: CONTROLS.npm[0].id, vulnerabilities: [{ package: { name: 'axios' } }] }
    const other = { ghsa_id: 'GHSA-x', vulnerabilities: [{ package: { name: 'other' } }] }
    const replies = [
      async () => { throw new Error('HTTP 503') },
      async () => ({ message: 'rate limit' }),
      async () => Array(100).fill(control),
      async () => [control, other],
    ]
    for (const reply of replies) {
      const r = await checkVersions('npm', [v('lodash')], { ask: reply, ...quick })
      assert.deepEqual([r.checked, r.unknown.length, r.malware.length], [0, 1, 0], String(reply))
    }
  })

  it('tries again after a fault, and keeps the answer that worked', async () => {
    let n = 0
    const r = await checkVersions('npm', [v('lodash')], { ask: async (p) => { if (n++ < 2) throw new Error('HTTP 502'); return answer(p) }, ...quick })
    assert.deepEqual([n, r.checked, r.unknown], [3, 1, []])
  })

  it('never sends a name or version it can not read: the real API answers those with an empty list', async () => {
    const bad = [v('lodash', 'latest'), v('lodash', '^4.0.0'), v('a,b'), v('x', '1.0'), v('', '1.0.0')]
    let asked = 0
    const r = await checkVersions('npm', bad, { ask: async (p) => { asked++; return answer(p) } })
    assert.deepEqual([asked, r.unknown.length, r.checked], [0, bad.length, 0])
  })

  it('puts every version in exactly one request, under the limit, with no package twice', () => {
    const items = [...Array.from({ length: 200 }, (_, i) => v(`p${i}`)), v('p1', '2.0.0'), v('axios'), v('chalk')]
    const plan = planRequests('npm', items)
    assert.deepEqual(plan.flatMap((r) => r.items).sort((a, b) => items.indexOf(a) - items.indexOf(b)), items)
    for (const { items: asked, control } of plan) {
      assert.ok(asked.length > 0 && asked.length <= 79)
      assert.equal(new Set([control.name, ...asked.map((i) => i.name)]).size, asked.length + 1)
    }
  })

  it('reads an advisory for one version as being about that version only', () => {
    const [request] = planRequests('npm', [v('debug', '4.4.2'), v('lodash')])
    const r = readResponse('npm', request, answer(`a?ecosystem=npm&affects=axios@1.14.1,debug@4.4.2`))
    assert.deepEqual([r.malware.map((m) => m.name), r.unknown], [['debug'], []])
  })

  it('asks for a pip name as PyPI spells it, and says unknown when PyPI can not confirm it', async () => {
    const spelling = async (i) => ({ name: i.name.toLowerCase() === 'mrcl2' ? 'MRCL2' : i.name, version: i.version })
    const r = await checkPip([v('mrcl2', '1.0.5')], { ask, spelling })
    assert.deepEqual(r.malware.map((m) => m.name), ['MRCL2'])
    const gone = await checkPip([v('mrcl2', '1.0.5')], { ask, spelling: async () => { throw new Error('HTTP 404') } })
    assert.deepEqual([gone.malware, gone.unknown.length], [[], 1])
  })
})

const tarball = (name, version) => `https://registry.npmjs.org/${name}/-/${name.split('/').pop()}-${version}.tgz`
const entry = (name, version, more = {}) => ({ [`node_modules/${name}`]: { version, resolved: tarball(name, version), integrity: `sha512-${name}${version}`, ...more } })
const lock = (...entries) => JSON.stringify({ lockfileVersion: 3, packages: Object.assign({ '': { name: 'site' } }, ...entries) })

describe('what a lockfile would install', () => {
  const read = (...entries) => [...lockedPackages(lock(...entries)).values()]

  it('reads scoped, nested, aliased and bundled packages, and skips the project and its own folders', () => {
    const got = read(entry('@a/b', '1.0.0'), { 'node_modules/x/node_modules/y': { version: '2.0.0', inBundle: true } },
      { 'node_modules/nick': { name: 'real', version: '3.0.0', resolved: tarball('real', '3.0.0') } },
      { 'packages/api': { version: '1.0.0' }, 'node_modules/api': { resolved: 'packages/api', link: true } })
    assert.deepEqual(got, [v('@a/b'), v('y', '2.0.0'), v('real', '3.0.0')])
  })

  it('refuses a package from outside the registry, and one whose address is another package', () => {
    const from = (resolved) => read({ 'node_modules/lodash': { version: '4.17.21', resolved } })[0].why
    assert.match(from('git+ssh://git@github.com/a/b.git#abc'), /not from the npm registry/)
    assert.match(from('https://registry.npmjs.org.evil.test/lodash/-/lodash-4.17.21.tgz'), /not from the npm registry/)
    assert.match(from(tarball('evil', '4.17.21')), /says lodash@4\.17\.21 but downloads/)
    assert.match(from(tarball('lodash', '4.17.20')), /but downloads/)
    assert.equal(from(tarball('lodash', '4.17.21')), undefined)
  })

  it('throws on a lockfile with no package list, never reads it as empty', () => {
    assert.throws(() => lockedPackages('{"lockfileVersion":1,"dependencies":{}}'), /no "packages" list/)
  })
})

// Side by side: each case is a repository of its own, and most of the time is git and node starting.
describe('on a pull request', { concurrency: 4 }, () => {
  const run = (cmd, args, options) => new Promise((done) => {
    execFile(cmd, args, { encoding: 'utf8', ...options }, (err, stdout, stderr) => done({ status: err ? err.code : 0, stdout, stderr }))
  })
  const git = async (cwd, ...args) => {
    const r = await run('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd })
    assert.equal(r.status, 0, r.stderr)
    return r.stdout.trim()
  }
  /** A pull request from `head` files over `base` files, checked out as Actions does: the merge commit. */
  async function pullRequest({ base, head, main = {}, network = 'up', event = 'pull_request', args = ['--all-lockfiles'], shallow = false }) {
    const dir = mkdtempSync(join(tmpdir(), 'new-packages-'))
    const put = async (files) => {
      for (const [f, text] of Object.entries(files)) {
        mkdirSync(join(dir, f, '..'), { recursive: true })
        writeFileSync(join(dir, f), text)
      }
      await git(dir, 'add', '-A')
      await git(dir, 'commit', '-q', '--allow-empty', '-m', 'x')
      return await git(dir, 'rev-parse', 'HEAD')
    }
    await git(dir, 'init', '-q', '-b', 'main')
    const baseSha = await put({ 'README.md': 'x', ...base })
    await git(dir, 'checkout', '-q', '-b', 'pr')
    const headSha = await put(head)
    await git(dir, 'checkout', '-q', 'main')
    await put(main)
    await git(dir, 'merge', '-q', '--no-ff', '-m', 'merge', 'pr')
    let cwd = dir
    if (shallow) {
      cwd = mkdtempSync(join(tmpdir(), 'new-packages-shallow-'))
      await git(cwd, 'clone', '-q', '--depth', '1', `file://${dir}`, '.')
    }
    writeFileSync(join(dir, 'event.json'), JSON.stringify({ pull_request: { base: { sha: baseSha }, head: { sha: headSha } } }))
    // The stand-in for api.github.com: the advisory list, and the base's copy of a file for a shallow clone.
    writeFileSync(join(dir, 'net.mjs'), `
      import { appendFileSync } from 'node:fs'
      const answer = ${answer}; const MALWARE = ${JSON.stringify(MALWARE)}; const base = ${JSON.stringify(base)}
      globalThis.fetch = async (url) => {
        appendFileSync(${JSON.stringify(join(dir, 'asked.txt'))}, url + '\\n')
        if (${JSON.stringify(network)} === 'down') throw new Error('getaddrinfo ENOTFOUND')
        const file = /contents\\/(.*)\\?ref=/.exec(url)
        if (file) return base[file[1]] === undefined ? { ok: false, status: 404 } : { ok: true, status: 200, text: async () => base[file[1]] }
        return { ok: true, status: 200, json: async () => answer(url.slice('https://api.github.com/'.length)) }
      }
      const real = setTimeout; globalThis.setTimeout = (f, ms, ...a) => real(f, Math.min(ms, 1), ...a)`)
    const r = await run(process.execPath, ['--import', join(dir, 'net.mjs'), CLI, ...args], {
      cwd,
      env: { PATH: process.env.PATH, HOME: dir, GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: event, GITHUB_EVENT_PATH: join(dir, 'event.json'), GITHUB_REPOSITORY: 'a/b', GITHUB_TOKEN: 'x' },
    })
    const asked = existsSync(join(dir, 'asked.txt')) ? readFileSync(join(dir, 'asked.txt'), 'utf8') : ''
    return { status: r.status, out: r.stdout + r.stderr, asked }
  }
  const L = 'package-lock.json'
  const clean = entry('lodash', '4.17.21')
  const bad = entry('axios', '1.14.1')

  it('fails on known malware, dev and production alike, in any lockfile', async () => {
    for (const [file, more] of [[L, {}], [L, { dev: true }], ['server/package-lock.json', {}]]) {
      const r = await pullRequest({ base: { [file]: lock(clean) }, head: { [file]: lock(clean, entry('axios', '1.14.1', more)) } })
      assert.equal(r.status, 1, r.out)
      assert.match(r.out, /::error title=Known malware::axios@1\.14\.1 .*GHSA-fw8c-xr5c-95f9/)
    }
  })

  it('passes a clean new dependency, and says the control came back', async () => {
    const r = await pullRequest({ base: { [L]: lock(clean) }, head: { [L]: lock(clean, entry('ms', '2.1.3')) } })
    assert.equal(r.status, 0, r.out)
    assert.match(r.out, /1 checked, 0 known malware, 0 not checked\. The control came back/)
  })

  it('fails when the network is down and a version was added, and never prints it as checked', async () => {
    const r = await pullRequest({ base: { [L]: lock(clean) }, head: { [L]: lock(clean, entry('ms', '2.1.3')) }, network: 'down' })
    assert.equal(r.status, 2, r.out)
    assert.match(r.out, /::error title=Package not checked::ms@2\.1\.3/)
    assert.match(r.out, /UNKNOWN: .*0 checked/)
  })

  it('asks the network nothing when no version was added, so an outage can not turn it red', async () => {
    for (const head of [{ 'a.txt': 'x' }, { [L]: lock(clean).replace('"site"', '"renamed"') }, { [L]: lock() }]) {
      const r = await pullRequest({ base: { [L]: lock(clean) }, head, network: 'down' })
      assert.deepEqual([r.status, r.asked], [0, ''], r.out)
      assert.match(r.out, /nothing to check/)
    }
  })

  it('does not blame a pull request for what is already on the base, newer than its branch included', async () => {
    const r = await pullRequest({ base: { [L]: lock(clean, bad) }, head: { 'a.txt': 'x' } })
    assert.equal(r.status, 0, r.out)
    const moved = await pullRequest({ base: { [L]: lock(clean) }, head: { 'a.txt': 'x' }, main: { [L]: lock(clean, bad) } })
    assert.deepEqual([moved.status, moved.asked], [0, ''], moved.out)
  })

  it('reads the same name and version again when what it downloads changed', async () => {
    const swapped = { 'node_modules/lodash': { version: '4.17.21', resolved: tarball('lodash', '4.17.21'), integrity: 'sha512-other' } }
    const r = await pullRequest({ base: { [L]: lock(clean) }, head: { [L]: lock(swapped) } })
    assert.match(r.out, /1 checked/)
  })

  it('checks a whole new lockfile, and the setup action\'s one named file', async () => {
    const r = await pullRequest({ base: {}, head: { [L]: lock(clean, bad) } })
    assert.equal(r.status, 1, r.out)
    const one = await pullRequest({ base: { [L]: lock(clean) }, head: { [L]: lock(bad) }, args: ['--lockfile', `./${L}`] })
    assert.equal(one.status, 1, one.out)
    assert.equal((await pullRequest({ base: {}, head: {}, args: ['--lockfile', `./${L}`] })).status, 2, 'a named lockfile that is missing is an error')
  })

  it('works in the shallow clone Actions makes, reading the base through the API', async () => {
    const base = { [L]: lock(clean) }
    const r = await pullRequest({ base, head: { [L]: lock(clean, bad) }, shallow: true })
    assert.equal(r.status, 1, r.out)
    assert.match(r.asked, /contents\/package-lock\.json\?ref=/)
    assert.equal((await pullRequest({ base, head: { 'a.txt': 'x' }, shallow: true, network: 'down' })).status, 2, 'an unread base is not an empty diff')
    assert.equal((await pullRequest({ base, head: { 'a.txt': 'x' }, shallow: true })).status, 0)
  })

  it('fails on a changed lockfile of a kind it can not read, and leaves an unchanged one alone', async () => {
    assert.equal((await pullRequest({ base: {}, head: { 'yarn.lock': 'a' } })).status, 2)
    assert.equal((await pullRequest({ base: { 'yarn.lock': 'a' }, head: { 'a.txt': 'x' } })).status, 0)
  })

  it('says it checked nothing on a run that is not a pull request, and stops when there is no event name', async () => {
    const r = await pullRequest({ base: { [L]: lock(bad) }, head: {}, event: 'push' })
    assert.equal(r.status, 0)
    assert.match(r.out, /NOT CHECKED: a push run/)
    assert.equal((await pullRequest({ base: {}, head: {}, event: '' })).status, 2)
  })

  it('lets no text from a lockfile start a workflow command', async () => {
    const r = await pullRequest({ base: {}, head: { [L]: lock({ 'node_modules/a\n::add-mask::x': { version: '1.0.0' } }) } })
    assert.equal(r.status, 2)
    assert.doesNotMatch(r.out, /^::add-mask/m)
  })
})

describe('where the check runs', () => {
  const read = (f) => readFileSync(`.github/${f}`, 'utf8')

  it('comes before every npm ci in the shared action and workflows', () => {
    for (const [f, installs] of [['actions/setup-node/action.yml', 1], ['workflows/pr-check-fullstack.yml', 1], ['workflows/pr-check-static-verify.yml', 1]]) {
      const lines = read(f).split('\n')
      const at = lines.flatMap((l, i) => (/^\s*(run: )?npm ci\s*$/.test(l) ? [i] : []))
      assert.equal(at.length, installs, `${f}: count of npm ci`)
      const check = lines.findIndex((l) => /check-new-packages(\.mjs|@main)/.test(l))
      assert.ok(check > 0 && check < at[0], `${f}: the check is not before npm ci`)
    }
  })

  it('runs in the workflow every repository calls, whatever an earlier step did', () => {
    const w = read('workflows/ai-use-trailers.yml')
    const step = w.slice(w.indexOf('- name: No known malware'))
    assert.match(step, /if: \$\{\{ !cancelled\(\) \}\}/)
    assert.match(step, /node "\$gate\/check-new-packages\.mjs" --all-lockfiles\n$/)
  })
})

describe('the npm audit gate', () => {
  const finding = (cwe, scope) => parseAuditReport({ vulnerabilities: { chalk: { name: 'chalk', severity: 'critical', via: [
    { source: 1, title: 'Malware in chalk', url: 'https://github.com/advisories/GHSA-2v46-p5h4-248w', severity: 'critical', cwe }] } } }, { workspace: 'root', scope })
  const allowlist = loadAllowlist({ entries: [{ workspace: 'root', package: 'chalk', advisoryId: 'GHSA-2v46-p5h4-248w' }] })
  const none = loadAllowlist({ entries: [] })

  it('fails once on malware, in a dev package too, whatever the allowlist says', () => {
    const all = finding(['CWE-506'], 'all')
    for (const prodFindings of [[], finding(['CWE-506'], 'production')]) {
      const r = evaluateAuditFindings({ prodFindings, allFindings: all, allowlist })
      assert.deepEqual([r.failures.map((f) => f.kind), r.warnings], [['malware'], []])
    }
  })

  it('still only warns on a dev package with an ordinary critical, and still honours the allowlist', () => {
    const r = evaluateAuditFindings({ prodFindings: [], allFindings: finding(['CWE-79'], 'all'), allowlist: none })
    assert.deepEqual([r.failures, r.warnings.map((w) => w.kind)], [[], ['dev-only']])
    const prod = finding(['CWE-79'], 'production')
    assert.equal(evaluateAuditFindings({ prodFindings: prod, allFindings: prod, allowlist: none }).failures.length, 1)
    assert.equal(evaluateAuditFindings({ prodFindings: prod, allFindings: prod, allowlist }).failures.length, 0)
  })
})
