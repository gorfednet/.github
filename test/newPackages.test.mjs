// Known malware never reaches `npm ci` (plan row 1.790). GitHub is a stand-in here, and answers the way the real
// one was seen to on 29 December 2026: an empty list for a clean version, for a version it can't parse and for a pip
// name in the wrong case alike. No known-bad package is downloaded: they are names in a list.
import '../scripts/lib/tempDir.mjs'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { QUESTIONS, checkVersions, planRequests, readResponse } from '../scripts/gates/known-malware-lib.mjs'
import { checkPip, lockedPackages } from '../scripts/gates/check-new-packages.mjs'
import { evaluateAuditFindings, loadAllowlist, parseAuditReport } from '../scripts/npm-audit-gate-lib.mjs'

const CLI = resolve('scripts/gates/check-new-packages.mjs')
const MALWARE = {
  npm: { 'axios@1.14.1': 'GHSA-fw8c-xr5c-95f9', 'axios@0.30.4': 'GHSA-fw8c-xr5c-95f9', 'chalk@5.6.1': 'GHSA-2v46-p5h4-248w', 'debug@4.4.2': 'GHSA-8mgj-vmr8-frr6' },
  pip: { 'litellm@1.82.7': 'GHSA-92x9-889m-jgmw', 'num2words@0.5.15': 'GHSA-jxr6-qrxx-2ph2', 'MRCL2@1.0.5': 'GHSA-f3g9-pmww-pww3' },
}
// Hijacked releases GitHub files as ordinary reviewed advisories with CWE-506: the malware question never finds them.
const HIJACKED = {
  npm: { 'coa@2.0.3': 'GHSA-73qr-pfmq-6rp8', 'ua-parser-js@0.7.29': 'GHSA-pjwm-rvh2-c87w', 'event-stream@3.3.6': 'GHSA-mh6f-8j2x-4483' },
  pip: { 'mistralai@2.4.6': 'GHSA-wx9m-wx4f-4cmg', 'guardrails-ai@0.10.1': 'GHSA-xmpw-2vmm-p4p6' },
}
const answer = (path) => {
  const q = new URL(`https://x/${path}`).searchParams
  const eco = q.get('ecosystem')
  const known = (q.get('type') === 'malware' ? MALWARE : q.get('cwes') === '506' ? HIJACKED : {})[eco]
  const ids = new Map()
  for (const v of q.get('affects').split(',')) {
    if (known?.[v]) ids.set(known[v], { ghsa_id: known[v], vulnerabilities: [{ package: { ecosystem: eco, name: v.slice(0, v.lastIndexOf('@')) } }] })
  }
  return [...ids.values()]
}
const ask = async (path) => answer(path)
const quick = { pauses: [0, 0] }
const v = (name, version = '1.0.0') => ({ name, version })
const controlsOf = (eco) => QUESTIONS[eco].flatMap((q) => q.controls)

describe('the malware lookup', () => {
  it('names a known-bad version and passes a clean one beside it', async () => {
    const r = await checkVersions('npm', [v('debug', '4.4.2'), v('lodash', '4.17.21')], { ask })
    assert.deepEqual(r.malware.map((m) => [m.name, m.id]), [['debug', 'GHSA-8mgj-vmr8-frr6']])
    assert.deepEqual([r.unknown, r.checked], [[], 2])
  })

  it('finds each control when it is itself what was asked about, both at once included', async () => {
    for (const eco of ['npm', 'pip']) {
      const r = await checkVersions(eco, controlsOf(eco), { ask })
      assert.deepEqual(r.malware.map((m) => m.name).sort(), controlsOf(eco).map((c) => c.name).sort())
      assert.deepEqual([r.unknown, r.checked], [[], 4])
    }
    const r = await checkVersions('npm', [v('axios', '1.7.0'), v('axios', '0.30.4')], { ask })
    assert.deepEqual([r.malware.map((m) => m.version), r.unknown], [['0.30.4'], []], 'two versions of one package are told apart')
  })

  it('finds a hijacked release that GitHub does not file as malware, and passes the release after it', async () => {
    const r = await checkVersions('npm', [v('event-stream', '3.3.6'), v('ua-parser-js', '1.0.37')], { ask })
    assert.deepEqual([r.malware.map((m) => m.id), r.unknown], [['GHSA-mh6f-8j2x-4483'], []])
  })

  it('needs both questions answered: either one failing leaves the version unknown', async () => {
    for (const failing of ['type=malware', 'cwes=506']) {
      const r = await checkVersions('npm', [v('lodash')], { ask: async (p) => (p.includes(failing) ? [] : answer(p)), ...quick })
      assert.deepEqual([r.checked, r.unknown.length], [0, 1], failing)
    }
    const hitOnly = async (p) => answer(p).filter((a) => !controlsOf('npm').some((c) => c.id === a.ghsa_id))
    const r = await checkVersions('npm', [v('debug', '4.4.2'), v('lodash')], { ask: hitOnly, ...quick })
    assert.deepEqual([r.malware, r.checked, r.unknown.length], [[], 0, 2], 'a reply without its control is not read at all')
  })

  it('still names malware that one question found while the other failed', async () => {
    const r = await checkVersions('npm', [v('debug', '4.4.2')], { ask: async (p) => (p.includes('cwes=506') ? [] : answer(p)), ...quick })
    assert.deepEqual([r.malware.length, r.unknown], [1, []])
  })

  it('tries the other control when GitHub has withdrawn the first', async () => {
    const gone = [QUESTIONS.npm[0].controls[0].id, QUESTIONS.npm[1].controls[0].id]
    const r = await checkVersions('npm', [v('lodash')], { ask: async (p) => answer(p).filter((a) => !gone.includes(a.ghsa_id)), ...quick })
    assert.deepEqual([r.checked, r.unknown], [1, []])
  })

  const withdraw = (ids) => async (p) => answer(p).map((a) => (ids.includes(a.ghsa_id) ? { ...a, withdrawn_at: '2026-12-18T00:00:00Z' } : a))

  it('passes a version whose advisory was withdrawn, which GitHub still lists', async () => {
    const r = await checkVersions('npm', [v('debug', '4.4.2')], { ask: withdraw(['GHSA-8mgj-vmr8-frr6']) })
    assert.deepEqual([r.malware, r.unknown, r.checked], [[], [], 1])
  })

  it('takes a withdrawn control as proof of nothing, and moves to the other', async () => {
    const first = QUESTIONS.npm.map((q) => q.controls[0].id)
    assert.equal((await checkVersions('npm', [v('lodash')], { ask: withdraw(first), ...quick })).checked, 1)
    assert.equal((await checkVersions('npm', [v('lodash')], { ask: withdraw(controlsOf('npm').map((c) => c.id)), ...quick })).checked, 0)
  })

  it('keeps malware one try found when a later try fails', async () => {
    let n = 0
    const r = await checkVersions('npm', [v('debug', '4.4.2'), v('lodash')], { ask: async (p) => {
      if (p.includes('cwes=506')) return answer(p)
      if (n++ > 0) throw new Error('HTTP 503')
      return [...answer(p), { ghsa_id: 'GHSA-x', vulnerabilities: [] }] // a stray, so lodash is unknown and it tries again
    }, ...quick })
    assert.deepEqual([n, r.malware.map((m) => m.name), r.unknown.map((u) => u.name)], [3, ['debug'], ['lodash']])
  })

  it('halves a request GitHub calls too long, and loses nobody', async () => {
    const items = Array.from({ length: 9 }, (_, i) => v(`p${i}`)).concat(v('debug', '4.4.2'))
    const r = await checkVersions('npm', items, { ask: async (p) => { if (p.split('%2C').length > 4) throw new Error('HTTP 414'); return answer(p) }, ...quick })
    assert.deepEqual([r.checked, r.unknown, r.malware.map((m) => m.name)], [10, [], ['debug']])
  })

  it('does not blame a package for one of the same name in another ecosystem, and reads all a control names', () => {
    const [control] = QUESTIONS.npm[0].controls
    const reply = (ecosystem) => [{ ghsa_id: control.id, vulnerabilities: ['axios', 'debug'].map((name) => ({ package: { ecosystem, name } })) }]
    assert.equal(readResponse('npm', [v('debug')], control, reply('pip')).malware.length, 0)
    assert.equal(readResponse('npm', [v('debug')], control, reply('npm')).malware.length, 1)
  })

  it('asks about 0.0.0 too for a 0.0.0-x version, which `>= 0` leaves out', async () => {
    const paths = []
    await checkVersions('npm', [v('x', '0.0.0-a'), v('y')], { ask: async (p) => { paths.push(decodeURIComponent(p)); return answer(p) } })
    assert.match(paths[0], /x@0\.0\.0-a,x@0\.0\.0,y@1\.0\.0$/)
  })

  it('says unknown, never clean, when the control does not come back', async () => {
    const r = await checkVersions('npm', [v('lodash')], { ask: async () => [], ...quick })
    assert.equal(r.checked, 0)
    assert.match(r.unknown[0].why, /control \S+@\S+ did not come back/)
  })

  it('says unknown for a failed read, a reply that is no list, a full page and a stray advisory', async () => {
    const other = { ghsa_id: 'GHSA-x', vulnerabilities: [{ package: { ecosystem: 'npm', name: 'other' } }] }
    const replies = [
      async () => { throw new Error('HTTP 503') },
      async () => ({ message: 'rate limit' }),
      async (p) => Array(100).fill(answer(p)[0]),
      async (p) => [...answer(p), other],
    ]
    for (const reply of replies) {
      const r = await checkVersions('npm', [v('lodash')], { ask: reply, ...quick })
      assert.deepEqual([r.checked, r.unknown.length, r.malware.length], [0, 1, 0], String(reply))
    }
  })

  it('tries again after a fault, and keeps the answer that worked', async () => {
    let n = 0
    const r = await checkVersions('npm', [v('lodash')], { ask: async (p) => { if (p.includes('type=malware') && n++ < 2) throw new Error('HTTP 502'); return answer(p) }, ...quick })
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
    const plan = planRequests('npm', items, QUESTIONS.npm[0].controls)
    assert.deepEqual(plan.flatMap((r) => r.items).sort((a, b) => items.indexOf(a) - items.indexOf(b)), items)
    for (const { items: asked, controls: [control] } of plan) {
      assert.ok(asked.length > 0 && asked.length <= 79)
      assert.equal(new Set([control.name, ...asked.map((i) => i.name)]).size, asked.length + 1)
    }
  })

  it('reads an advisory for one version as being about that version only', () => {
    const r = readResponse('npm', [v('debug', '4.4.2'), v('lodash')], QUESTIONS.npm[0].controls[0], answer('a?type=malware&ecosystem=npm&affects=axios@1.14.1,debug@4.4.2'))
    assert.deepEqual([r.malware.map((m) => m.item.name), r.unknown], [['debug'], []])
  })

  it('asks for a pip name as PyPI spells it, and says unknown when PyPI can not confirm it', async () => {
    const spelling = async (i) => ({ name: i.name.toLowerCase() === 'mrcl2' ? 'MRCL2' : i.name, version: i.version })
    const r = await checkPip([v('mrcl2', '1.0.5')], { ask, spelling })
    assert.deepEqual(r.malware.map((m) => m.name), ['MRCL2'])
    const gone = await checkPip([v('mrcl2', '1.0.5')], { ask, spelling: async () => { throw new Error('HTTP 404') } })
    assert.deepEqual([gone.malware, gone.unknown.length, gone.checked], [[], 1, 0])
    assert.equal((await checkPip([v('mrcl2', '9.0')], { ask, spelling })).checked, 1, 'one package under two spellings is one')
    assert.equal((await checkPip([v('a_b')], { ask: async (p) => (p.includes('a-b') ? [] : answer(p)), spelling: async () => v('a-b'), ...quick })).checked, 0, 'PEP 503: a_b is a-b')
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
    assert.deepEqual(got, [{ ...v('@a/b'), hash: 'sha512-@a/b1.0.0' }, { ...v('y', '2.0.0'), hash: undefined }, { ...v('real', '3.0.0'), hash: undefined }])
  })

  it('refuses a package from outside the registry, and one whose address is another package', () => {
    const from = (resolved) => read({ 'node_modules/lodash': { version: '4.17.21', resolved } })[0].why
    assert.match(from('git+ssh://git@github.com/a/b.git#abc'), /not from the npm registry/)
    assert.match(from('https://registry.npmjs.org.evil.test/lodash/-/lodash-4.17.21.tgz'), /not from the npm registry/)
    assert.match(from(tarball('evil', '4.17.21')), /says lodash@4\.17\.21 but downloads/)
    assert.match(from(tarball('lodash', '4.17.20')), /but downloads/)
    assert.equal(from(tarball('lodash', '4.17.21')), undefined)
    assert.equal(read({ 'node_modules/x': { version: '1.0.0+b1', resolved: tarball('x', '1.0.0') } })[0].why, undefined, 'npm leaves build metadata out of the file name')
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
  async function pullRequest({ base, head, main = {}, checkout = null, network = 'up', event = 'pull_request', args = ['--all-lockfiles'], shallow = false, origin = true }) {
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
    // The tip of main when the run began, not where the branch left it.
    const baseTip = await git(dir, 'rev-parse', 'HEAD^1')
    if (checkout) await git(dir, 'checkout', '-q', checkout)
    let cwd = dir
    if (shallow) {
      cwd = mkdtempSync(join(tmpdir(), 'new-packages-shallow-'))
      await git(cwd, 'clone', '-q', '--depth', String(shallow), `file://${dir}`, '.')
      if (!origin) await git(cwd, 'remote', 'set-url', 'origin', `file://${dir}-gone`)
    }
    writeFileSync(join(dir, 'event.json'), JSON.stringify({ pull_request: { base: { sha: checkout ? baseTip : baseSha }, head: { sha: headSha } } }))
    // The stand-in for api.github.com: the advisory list, and the base's copy of a file for a shallow clone.
    writeFileSync(join(dir, 'net.mjs'), `
      import { appendFileSync } from 'node:fs'
      const answer = ${answer}; const MALWARE = ${JSON.stringify(MALWARE)}; const HIJACKED = ${JSON.stringify(HIJACKED)}; const base = ${JSON.stringify(base)}
      globalThis.fetch = async (url) => {
        appendFileSync(${JSON.stringify(join(dir, 'asked.txt'))}, url + '\\n')
        if (${JSON.stringify(network)} === 'down') throw new Error('getaddrinfo ENOTFOUND')
        const file = /contents\\/(.*)\\?ref=/.exec(url)
        if (file && !url.endsWith('?ref=' + ${JSON.stringify(baseTip)})) throw new Error('asked for the wrong base')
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
      assert.match(r.out, /::error title=Known malware::axios@1\.14\.1 has a malicious-code advisory: .*GHSA-fw8c-xr5c-95f9/)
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

  it('measures a job that checked out the head itself from where the branch left main', async () => {
    const r = await pullRequest({ base: { [L]: lock(bad) }, head: { 'a.txt': 'x' }, main: { [L]: lock(clean) }, checkout: 'pr' })
    assert.deepEqual([r.status, r.asked], [0, ''], r.out)
  })

  it('counts everything as added when the base\'s lockfile is broken, so a pull request can repair it', async () => {
    const r = await pullRequest({ base: { [L]: '{"lockfileVersion":1}' }, head: { [L]: lock(clean) } })
    assert.equal(r.status, 0, r.out)
    assert.match(r.out, /can't be read, so every version counts as added[\s\S]*1 checked/)
  })

  it('says so when there is no lockfile to read', async () => {
    assert.match((await pullRequest({ base: {}, head: { 'requirements.txt': 'x==1' } })).out, /NOT CHECKED: git tracks no lockfile/)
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

  it('reads the base from git in the 2-deep checkout the shared workflows make, so an outage can not touch it', async () => {
    const base = { [L]: lock(clean) }
    const same = await pullRequest({ base, head: { 'a.txt': 'x' }, shallow: 2, origin: false, network: 'down' })
    assert.deepEqual([same.status, same.asked], [0, ''], same.out)
    assert.equal((await pullRequest({ base, head: { [L]: lock(clean, bad) }, shallow: 2, origin: false })).status, 1)
  })

  it('fetches the base in a 1-deep checkout, and asks the API when it can not', async () => {
    const base = { [L]: lock(clean) }
    const fetched = await pullRequest({ base, head: { 'a.txt': 'x' }, shallow: 1, network: 'down' })
    assert.deepEqual([fetched.status, fetched.asked], [0, ''], fetched.out)
    const asked = await pullRequest({ base, head: { [L]: lock(clean, bad) }, shallow: 1, origin: false })
    assert.equal(asked.status, 1, asked.out)
    assert.match(asked.asked, /contents\/package-lock\.json\?ref=/)
    assert.equal((await pullRequest({ base, head: { 'a.txt': 'x' }, shallow: 1, origin: false })).status, 0)
    assert.equal((await pullRequest({ base, head: { 'a.txt': 'x' }, shallow: 1, origin: false, network: 'down' })).status, 2, 'an unread base is not an empty diff')
  })

  it('leaves a git dependency already on the base alone when the lockfile changes elsewhere', async () => {
    const fromGit = { 'node_modules/g': { version: '1.0.0', resolved: 'git+ssh://git@github.com/a/g.git#abc' } }
    const r = await pullRequest({ base: { [L]: lock(fromGit) }, head: { [L]: lock(fromGit, clean) } })
    assert.equal(r.status, 0, r.out)
    assert.equal((await pullRequest({ base: { [L]: lock(clean) }, head: { [L]: lock(fromGit, clean) } })).status, 2)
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

  /** Every step of a file: its text without comments, and its `if:`. */
  const steps = (f) => read(f).split(/\n(?= +- (?:name|uses|run|if|id):)/).map((text) => {
    const code = text.split('\n').filter((l) => !/^\s*(#|echo |description:)/.test(l)).join('\n')
    return { code, when: /^\s+(?:- )?if: (.*)$/m.exec(code)?.[1] ?? '' }
  })
  const files = ['workflows', 'actions'].flatMap((d) => readdirSync(`.github/${d}`, { recursive: true }).filter((f) => /\.ya?ml$/.test(f)).map((f) => `${d}/${f}`))
  const INSTALL = /\bnpm(?:\s+--?\S+(?:\s+[\w./$"{}-]+)?)*\s+(?:ci|i|install)\b/
  // Installs a lockfile doesn't cover: one package by name at an exact version, for this repository's own tests.
  const NAMED = /npm install --no-audit --no-fund playwright-core@\d+\.\d+\.\d+$/m
  // The two whole lines a check can be. `|| true` after either is another line.
  const CHECK = /^ +(?:- )?(?:uses: gorfednet\/\.github\/\.github\/actions\/check-new-packages@main|node "\$GITHUB_ACTION_PATH\/\.\.\/\.\.\/\.\.\/scripts\/gates\/check-new-packages\.mjs" "\$\{files\[@\]\}")$/m

  it('reads an install in the spellings a workflow uses', () => {
    for (const yes of ['npm ci', 'npm --prefix server ci', 'npm ci && echo ok', 'npm install --no-save x', 'npm --silent i']) assert.match(yes, INSTALL)
    for (const no of ['npm test', 'npm run ci-report', 'npm audit --json', 'pnpm-ci']) assert.doesNotMatch(no, INSTALL)
  })

  it('comes before every npm install in every workflow and action here, on the same condition', () => {
    const guarded = []
    for (const f of files) {
      const all = steps(f)
      all.forEach((step, i) => {
        if (!INSTALL.test(step.code) || NAMED.test(step.code)) return
        const check = all[i - 1]
        assert.match(check?.code ?? '', CHECK, `${f}: an install with no check in the step before it`)
        assert.doesNotMatch(check.code, /continue-on-error/, f)
        assert.equal(check.when, step.when, `${f}: the check and the install run on different conditions`)
        assert.doesNotMatch(step.when, /always\(|cancelled\(|failure\(/, `${f}: the install would run after a failed check`)
        guarded.push(f)
      })
    }
    assert.deepEqual(guarded.sort(), ['actions/setup-node/action.yml', 'workflows/pr-check-fullstack.yml', 'workflows/pr-check-static-verify.yml'])
  })

  it('has the base in the checkout of every shared workflow that installs', () => {
    const using = files.filter((f) => /actions\/(?:setup-node|check-new-packages)@main/.test(read(f)))
    assert.equal(using.length, 5)
    for (const f of using) {
      const checkouts = steps(f).filter((s) => s.code.includes('uses: actions/checkout@'))
      assert.ok(checkouts.length > 0 && checkouts.every((s) => /^ +fetch-depth: 2\b/m.test(s.code)), f)
    }
  })

  it('reads every lockfile in the action other repositories add, and a shrinkwrap in setup-node', () => {
    assert.match(read('actions/check-new-packages/action.yml'), /^ +run: node "\$GITHUB_ACTION_PATH\/\.\.\/\.\.\/\.\.\/scripts\/gates\/check-new-packages\.mjs" --all-lockfiles$/m)
    assert.match(read('actions/setup-node/action.yml'), /if \[\[ -f "\$WORKING_DIRECTORY\/npm-shrinkwrap\.json" \]\]; then files\+=\(--lockfile/)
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

  /** The gate over a folder of lockfiles, with an npm that prints what is given. */
  const gate = (reply, args = []) => new Promise((done) => {
    const dir = mkdtempSync(join(tmpdir(), 'audit-gate-'))
    mkdirSync(join(dir, 'server'))
    for (const f of ['package-lock.json', 'server/package-lock.json', 'npm']) writeFileSync(join(dir, f), f === 'npm' ? `#!/bin/sh\ncat <<'E'\n${JSON.stringify(reply)}\nE\n` : '{}')
    chmodSync(join(dir, 'npm'), 0o755)
    execFile(process.execPath, [resolve('scripts/npm-audit-gate.mjs'), ...args], { env: { PATH: `${dir}:${process.env.PATH}`, NPM_AUDIT_GATE_ROOT: dir }, encoding: 'utf8' },
      (err, stdout, stderr) => done({ status: err ? err.code : 0, out: stdout + stderr }))
  })

  it('reads the root lockfile when a server folder is named too', async () => {
    const r = await gate({ vulnerabilities: {} }, ['--workspace=server:server'])
    assert.equal(r.status, 0, r.out)
    assert.match(r.out, /root \(\.\)[\s\S]*server \(server\)/)
  })

  it('fails when npm audit has no result, which used to read as no findings', async () => {
    const r = await gate({ message: 'request failed', error: { summary: '' } })
    assert.notEqual(r.status, 0)
    assert.match(r.out, /gave no result/)
  })
})
