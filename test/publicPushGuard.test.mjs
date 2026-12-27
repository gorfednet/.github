/**
 * Plan row 1.30g: the public-push guard as a real git pre-push hook. Each world is installed through install-git-hooks.sh (a throwaway HOME and
 * global git config, a stub `gh` that answers the private list), so the hook under test is
 * the one a session gets: git runs it, whatever the shell spelling of the push.
 *
 * "GitHub" is a local bare repository reached through an insteadOf rewrite of a fake
 * github.com URL. Planted values are built at run time, from invented addresses and names,
 * so this public file holds none of them.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nameReadings, slugOf } from '../scripts/claude-hooks/public-push-guard.mjs'
import * as privacyGuard from '../scripts/privacy-guard.mjs'
import '../scripts/lib/quietGit.mjs' // row 1.749

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
// git-net's pause between attempts (row 1.511): the retries are tested in gitNet.test.mjs, not the wait.
process.env.GIT_NET_PAUSE ??= '0'
const INSTALL = join(ROOT, 'scripts', 'claude-hooks', 'install-git-hooks.sh')

const IP = ['10', '20', '30', '40'].join('.') // an invented private-range address
const SECRET = 'gorfednet/' + 'secret-repo' // an invented private repository
const PRIVATE = 'gorfednet/' + 'hidden-app'
const PUBLIC = 'gorfednet/' + 'open-app'

const cleanups = []
let seq = 0
const tmp = (prefix) => {
  const d = mkdtempSync(join(tmpdir(), `pp-${prefix}-`))
  cleanups.push(d)
  return d
}
process.on('exit', () => cleanups.forEach((d) => rmSync(d, { recursive: true, force: true })))

const envOf = (w) => ({ ...process.env, HOME: w.dir, GIT_CONFIG_GLOBAL: w.cfg, GIT_CONFIG_SYSTEM: '/dev/null', GIT_TERMINAL_PROMPT: '0', PATH: `${w.bin}:${process.env.PATH}`, GITHUB_ACTIONS: '', NODE_BIN: process.execPath, AUDIT_ROOT: join(w.dir, 'none'), GIT_AUTHOR_EMAIL: undefined, GIT_COMMITTER_EMAIL: undefined, EMAIL: undefined })

function git(cwd, w, ...args) {
  return spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', env: envOf(w) })
}
function ok(cwd, w, ...args) {
  const r = git(cwd, w, ...args)
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`)
  return r.stdout
}

/** A world: global git config, a stub gh, and the hook installed. `listOut` is what gh prints, or FAIL. */
function world({ install = true, listOut = `gorfednet/ops\n${SECRET}\n${PRIVATE}\n` } = {}) {
  const dir = tmp('world')
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\n${listOut === 'FAIL' ? 'exit 1' : `printf '%s' '${listOut}'`}\n`)
  chmodSync(join(bin, 'gh'), 0o755)
  const w = { dir, bin, cfg: join(dir, 'gitconfig'), hooks: join(dir, 'git-hooks') }
  writeFileSync(w.cfg, '')
  if (install) {
    const r = spawnSync('bash', [INSTALL, ROOT], { encoding: 'utf8', env: { ...envOf(w), INSTALL_REV: 'HEAD', GIT_HOOKS_DIR: w.hooks, AUDIT_ROOT: join(dir, 'none') } })
    assert.equal(r.status, 0, `install: ${r.stderr}`)
    w.install = r
  }
  return w
}

/** Install again with AUDIT_ROOT at the world's directory, after a test has put a hook in a clone: only a hook some clone has is linked. */
function reinstall(w) {
  const r = spawnSync('bash', [INSTALL, ROOT], { encoding: 'utf8', env: { ...envOf(w), INSTALL_REV: 'HEAD', GIT_HOOKS_DIR: w.hooks, AUDIT_ROOT: w.dir } })
  assert.equal(r.status, 0, `reinstall: ${r.stderr}`)
}

/** A clone whose origin is a fake GitHub URL backed by a bare repository holding main; `outgoing` is committed on `feature`. */
function repo(w, { outgoing = { 'a.md': 'clean\n' }, slug = PUBLIC, remoteUrl = `https://github.com/${slug}.git`, baseFiles = {} } = {}) {
  const bare = join(w.dir, `remote-${(seq += 1)}.git`)
  spawnSync('git', ['init', '-q', '--bare', '-b', 'main', bare], { env: envOf(w) })
  if (remoteUrl.startsWith('https://')) writeFileSync(w.cfg, `${readFileSync(w.cfg, 'utf8')}[url "${bare}"]\n\tinsteadOf = ${remoteUrl}\n`)
  const dir = join(w.dir, `work-${seq}`)
  mkdirSync(dir)
  ok(dir, w, 'init', '-q', '-b', 'main')
  writeFileSync(join(dir, 'README.md'), 'hello\n')
  for (const [rel, body] of Object.entries(baseFiles)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true })
    writeFileSync(join(dir, rel), body)
  }
  ok(dir, w, 'add', '-A')
  ok(dir, w, 'commit', '-q', '-m', 'base')
  ok(dir, w, 'remote', 'add', 'origin', remoteUrl.startsWith('https://') ? remoteUrl : bare)
  ok(dir, w, '-c', 'core.hooksPath=/dev/null', 'push', '-q', 'origin', 'main') // setting up the fake remote is not a push under test
  ok(dir, w, 'checkout', '-q', '-b', 'feature')
  commit(dir, w, outgoing)
  return { dir, w, bare }
}

function commit(dir, w, files, message = 'work') {
  for (const [rel, body] of Object.entries(files)) {
    if (body === null) {
      rmSync(join(dir, rel))
      continue
    }
    mkdirSync(dirname(join(dir, rel)), { recursive: true })
    writeFileSync(join(dir, rel), body)
  }
  ok(dir, w, 'add', '-A')
  ok(dir, w, 'commit', '-q', '--allow-empty', '-m', message)
}

const push = (r, ...args) => git(r.dir, r.w, 'push', ...args)
const remoteHas = (r, ref) => git(r.bare, r.w, 'rev-parse', '--verify', '-q', ref).status === 0
const refused = (x) => x.status !== 0 && /public-push-guard refused/.test(x.stderr)

describe('pre-push: a public remote is read, and a private one is read for mail addresses only', () => {
  it('refuses a planted private address, sends nothing, and never prints the value', () => {
    const r = repo(world(), { outgoing: { 'docs/note.md': `see ${IP}\n` } })
    const x = push(r, '-u', 'origin', 'feature')
    assert.ok(refused(x), x.stderr)
    assert.match(x.stderr, /private-ip/)
    assert.ok(!x.stderr.includes(IP), 'the value was repeated')
    assert.ok(!remoteHas(r, 'refs/heads/feature'), 'the branch was sent')
  })

  it('passes the same commit on a private remote', () => {
    const r = repo(world(), { slug: PRIVATE, outgoing: { 'docs/note.md': `see ${IP}\n` } })
    const x = push(r, '-u', 'origin', 'feature')
    assert.equal(x.status, 0, x.stderr)
    assert.ok(remoteHas(r, 'refs/heads/feature'))
  })

  it('passes a clean push to a public remote', () => {
    const r = repo(world())
    const x = push(r, '-u', 'origin', 'feature')
    assert.equal(x.status, 0, x.stderr)
    assert.ok(remoteHas(r, 'refs/heads/feature'))
  })

  it('does not take a private url for a different push URL: a public mirror added to a private clone is read', () => {
    const r = repo(world(), { slug: PRIVATE, outgoing: { 'x.md': `${IP}\n` } })
    const mirror = join(r.w.dir, 'mirror.git')
    spawnSync('git', ['init', '-q', '--bare', '-b', 'main', mirror], { env: envOf(r.w) })
    writeFileSync(r.w.cfg, `${readFileSync(r.w.cfg, 'utf8')}[url "${mirror}"]\n\tinsteadOf = https://github.com/${PUBLIC}-mirror.git\n`)
    ok(r.dir, r.w, 'remote', 'set-url', '--add', '--push', 'origin', `https://github.com/${PRIVATE}.git`)
    ok(r.dir, r.w, 'remote', 'set-url', '--add', '--push', 'origin', `https://github.com/${PUBLIC}-mirror.git`)
    ok(r.dir, r.w, '-c', 'core.hooksPath=/dev/null', 'push', '-q', 'origin', 'main:main') // seed the mirror
    const x = push(r, 'origin', 'feature')
    assert.ok(refused(x), x.stderr)
    assert.ok(!remoteHas({ bare: mirror, w: r.w }, 'refs/heads/feature'))
  })

  it('survives a stale list when gh is down: the list stands, nothing crashes, a private push passes', () => {
    const w = world()
    const r = repo(w, { slug: PRIVATE, outgoing: { 'x.md': `${IP}\n` } })
    writeFileSync(join(w.bin, 'gh'), '#!/bin/sh\nexit 1\n')
    const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000)
    utimesSync(join(w.hooks, 'private-repos.txt'), old, old)
    assert.equal(push(r, 'origin', 'feature').status, 0)
    assert.equal(push(r, 'origin', 'feature').status, 0, 'and again, with the retry pushed an hour out')
  })

  it('counts a remote it has no entry for as public: it is read, not waved through like a local path', () => {
    const r = repo(world(), { outgoing: { 'x.md': `${IP}\n` } })
    const sha = ok(r.dir, r.w, 'rev-parse', 'HEAD').trim()
    const x = spawnSync('node', [join(r.w.hooks, 'public-push-guard.mjs'), 'origin', 'ssh://git@git.example.test/elsewhere.git'], { cwd: r.dir, input: `refs/heads/feature ${sha} refs/heads/feature ${'0'.repeat(40)}\n`, encoding: 'utf8', env: envOf(r.w) })
    assert.equal(x.status, 1, x.stderr)
    assert.match(x.stderr, /public-push-guard refused/)
  })

  it('refuses a private repository name from the list, a session id and a tailnet name', () => {
    for (const [text, rule] of [[`see ${SECRET}\n`, 'private-repo'], [`${'local' + '_'}0123abcd-4567-89ab-cdef-0123456789ab\n`, 'session-id'], [`host.tail1234.${'ts' + '.net'}\n`, 'tailnet-name']]) {
      const r = repo(world(), { outgoing: { 'x.md': text } })
      const x = push(r, 'origin', 'feature')
      assert.ok(refused(x), `${rule}: ${x.stderr}`)
      assert.match(x.stderr, new RegExp(rule))
    }
  })

  it('reads history: a value added in one commit and removed in the next', () => {
    const r = repo(world(), { outgoing: { 'x.md': `${IP}\n` } })
    commit(r.dir, r.w, { 'x.md': null })
    assert.ok(refused(push(r, 'origin', 'feature')))
  })

  it('reads a commit message', () => {
    const r = repo(world())
    commit(r.dir, r.w, {}, `note ${IP}`)
    assert.ok(refused(push(r, 'origin', 'feature')))
  })

  it('reads only what is outgoing: a pushed commit is not read again, and merging main adds nothing', () => {
    const r = repo(world())
    assert.equal(push(r, 'origin', 'feature').status, 0)
    ok(r.dir, r.w, 'checkout', '-q', 'main')
    commit(r.dir, r.w, { 'main.md': 'on main\n' }, 'main moves')
    ok(r.dir, r.w, '-c', 'core.hooksPath=/dev/null', 'push', '-q', 'origin', 'main')
    ok(r.dir, r.w, 'checkout', '-q', 'feature')
    ok(r.dir, r.w, 'merge', '-q', '--no-edit', 'main') // two published bases: feature's last push and main
    assert.equal(push(r, 'origin', 'feature').status, 0)
  })

  it('refuses a branch name that holds a value', () => {
    const r = repo(world())
    ok(r.dir, r.w, 'branch', `fix-${IP}`)
    const x = push(r, 'origin', `fix-${IP}`)
    assert.ok(refused(x), x.stderr)
    assert.ok(!x.stderr.includes(IP))
  })

  it('lets a delete through: it carries no commits', () => {
    const r = repo(world())
    assert.equal(push(r, 'origin', 'feature').status, 0)
    assert.equal(push(r, 'origin', ':feature').status, 0)
    assert.ok(!remoteHas(r, 'refs/heads/feature'))
  })
})

describe('pre-push: tags and --mirror are read', () => {
  it('refuses an annotated tag whose message holds a value, though its commit is clean', () => {
    const r = repo(world())
    ok(r.dir, r.w, 'tag', '-a', 'v1', '-m', `release on ${IP}`)
    const x = push(r, 'origin', 'v1')
    assert.ok(refused(x) && /tag v1/.test(x.stderr), x.stderr)
    assert.ok(!remoteHas(r, 'refs/tags/v1'))
  })

  it('reads a tag message when the push names the tag object by sha, or the tag points at another tag', () => {
    const r = repo(world())
    ok(r.dir, r.w, 'tag', '-a', 'inner', '-m', `on ${IP}`)
    ok(r.dir, r.w, 'tag', '-a', 'outer', '-m', 'clean', 'inner')
    const sha = ok(r.dir, r.w, 'rev-parse', 'inner').trim()
    assert.ok(refused(push(r, 'origin', `${sha}:refs/tags/v1`)), 'by sha')
    assert.ok(refused(push(r, 'origin', 'outer')), 'a tag of a tag')
  })

  it('reads the names and tag messages of every ref, not only the first', () => {
    const r = repo(world())
    ok(r.dir, r.w, 'tag', 'v0', 'main')
    ok(r.dir, r.w, 'tag', '-a', 'v9', '-m', `on ${IP}`)
    assert.ok(refused(push(r, 'origin', 'v0', 'v9')))
  })

  it('refuses a lightweight tag on an unpushed commit that holds a value', () => {
    const r = repo(world(), { outgoing: { 'x.md': `${IP}\n` } })
    ok(r.dir, r.w, 'tag', 'v2')
    assert.ok(refused(push(r, 'origin', 'v2')))
    assert.ok(refused(push(r, '--tags', 'origin')))
  })

  it('passes a tag on a commit the remote already holds', () => {
    const r = repo(world(), { outgoing: { 'x.md': `${IP}\n` } })
    ok(r.dir, r.w, 'tag', 'v3', 'main')
    assert.equal(push(r, 'origin', 'v3').status, 0)
  })

  it('reads every ref of a --mirror push, not just the current branch', () => {
    const r = repo(world(), { outgoing: { 'x.md': `${IP}\n` } })
    ok(r.dir, r.w, 'checkout', '-q', 'main')
    const x = push(r, '--mirror', 'origin')
    assert.ok(refused(x), x.stderr)
    assert.ok(!remoteHas(r, 'refs/heads/feature'))
  })

  it('reads every ref in one push, whichever order a bad one comes in', () => {
    const r = repo(world(), { outgoing: { 'x.md': `${IP}\n` } }) // feature is bad
    ok(r.dir, r.w, 'checkout', '-q', '-b', 'clean-one', 'main')
    commit(r.dir, r.w, { 'ok.md': 'fine\n' })
    assert.ok(refused(push(r, 'origin', 'clean-one', 'feature')), 'bad ref second')
    assert.ok(refused(push(r, 'origin', 'feature', 'clean-one')), 'bad ref first')
    assert.ok(!remoteHas(r, 'refs/heads/clean-one'), 'nothing of the push was sent')
    assert.ok(refused(push(r, '--all', 'origin')), '--all')
  })

  it('passes a clean --mirror push, and --all', () => {
    const r = repo(world())
    assert.equal(push(r, '--mirror', 'origin').status, 0, 'mirror')
    commit(r.dir, r.w, { 'b.md': 'more\n' })
    assert.equal(push(r, '--all', 'origin').status, 0, 'all')
  })
})

describe('pre-push: everyday commands pass, whatever the shell spelling', () => {
  const sh = (r, script) => spawnSync('/bin/bash', ['-c', script], { cwd: r.dir, encoding: 'utf8', env: envOf(r.w) })
  const cases = {
    'a commit then a push': 'git -c user.name=t -c user.email=t@example.test commit -q --allow-empty -m x && git push -u origin feature',
    'a push piped to tail': 'git push -u origin feature 2>&1 | tail -3',
    'a push with a trailing comment': 'git push -u origin feature # ship it',
    'a push from another directory': 'cd / && git -C "$PWD_R" push -u origin feature',
    'a push with an environment prefix': 'FOO=1 git push -u origin feature',
    'a push in a command substitution': 'echo "$(git push -u origin feature 2>&1)"',
    'a push of HEAD': 'git push -u origin HEAD',
  }
  for (const [name, script] of Object.entries(cases)) {
    it(`passes ${name}`, () => {
      const r = repo(world())
      const x = sh(r, script.replace('$PWD_R', r.dir))
      assert.equal(x.status, 0, `${script}: ${x.stderr}`)
      assert.ok(remoteHas(r, 'refs/heads/feature'))
    })
  }

  it('refuses the same spellings when the push carries a planted value', () => {
    for (const script of ['git push -u origin feature 2>&1 | tail -3; test ${PIPESTATUS[0]} -eq 0', 'git push -u origin HEAD', 'FOO=1 git push origin feature']) {
      const r = repo(world(), { outgoing: { 'x.md': `${IP}\n` } })
      assert.notEqual(sh(r, script).status, 0, script)
      assert.ok(!remoteHas(r, 'refs/heads/feature'), script)
    }
  })

  it('works from a linked worktree', () => {
    const r = repo(world())
    const wt = join(r.w.dir, 'linked')
    ok(r.dir, r.w, 'worktree', 'add', '-q', '-b', 'wt', wt)
    assert.equal(git(wt, r.w, 'push', 'origin', 'wt').status, 0)
    assert.equal(git(r.dir, r.w, 'push', 'origin', 'feature').status, 0)
  })

  it('does not trust a tracking ref: a clone repointed at a public remote still has its commits read', () => {
    const r = repo(world(), { outgoing: { 'x.md': `${IP}\n` } })
    ok(r.dir, r.w, 'update-ref', 'refs/remotes/origin/feature', 'HEAD') // claims the remote holds a commit it does not
    assert.ok(refused(push(r, 'origin', 'feature')))
  })

  it('refuses when it cannot ask the remote what it holds', () => {
    const r = repo(world())
    const sha = ok(r.dir, r.w, 'rev-parse', 'HEAD').trim()
    const x = spawnSync('node', [join(r.w.hooks, 'public-push-guard.mjs'), 'origin', 'ssh://git@git.example.test/gone.git'], {
      cwd: r.dir,
      input: `refs/heads/feature ${sha} refs/heads/feature ${'0'.repeat(40)}\n`,
      encoding: 'utf8',
      env: envOf(r.w),
    })
    assert.equal(x.status, 1)
    assert.match(x.stderr, /ls-remote failed/)
  })
})

describe('pre-push: it fails closed once the remote is public, and chains to the repository hook', () => {
  it('refuses when the private list is missing, empty or its guard script is gone', () => {
    for (const [what, wreck] of [['missing list', (w) => rmSync(join(w.hooks, 'private-repos.txt'))], ['empty list', (w) => writeFileSync(join(w.hooks, 'private-repos.txt'), '')], ['no guard', (w) => rmSync(join(w.hooks, 'privacy-guard.mjs'))]]) {
      const w = world()
      const r = repo(w)
      wreck(w)
      const x = push(r, 'origin', 'feature')
      assert.ok(x.status !== 0 && /public-push-guard/.test(x.stderr), `${what}: ${x.stderr}`)
      assert.ok(!remoteHas(r, 'refs/heads/feature'), what)
    }
  })

  it("runs a local repository's receive-side hooks, which a global hooksPath would otherwise hide", () => {
    const r = repo(world())
    const hook = join(r.bare, 'hooks', 'update')
    writeFileSync(hook, '#!/bin/sh\nexit 1\n')
    chmodSync(hook, 0o755)
    const x = push(r, 'origin', 'feature')
    assert.notEqual(x.status, 0, x.stderr)
    assert.ok(!remoteHas(r, 'refs/heads/feature'))
  })

  it('refuses a push that has no published commit to diff against', () => {
    const r = repo(world())
    ok(r.dir, r.w, 'checkout', '-q', '--orphan', 'fresh')
    commit(r.dir, r.w, { 'y.md': 'x\n' })
    const x = push(r, 'origin', 'fresh')
    assert.ok(x.status !== 0 && /no published ancestor/.test(x.stderr), x.stderr)
  })

  it("runs the repository's own pre-push hook after the guard, with the same input, and honours its refusal", () => {
    const r = repo(world())
    const log = join(r.w.dir, 'own.log')
    const hook = join(r.dir, '.git', 'hooks', 'pre-push')
    writeFileSync(hook, `#!/bin/sh\necho "$1" >> "${log}"\ncat >> "${log}"\nexit 0\n`)
    chmodSync(hook, 0o755)
    assert.equal(push(r, 'origin', 'feature').status, 0)
    assert.match(readFileSync(log, 'utf8'), /refs\/heads\/feature [0-9a-f]{40} refs\/heads\/feature /)
    writeFileSync(hook, '#!/bin/sh\nexit 1\n')
    commit(r.dir, r.w, { 'c.md': 'more\n' })
    assert.notEqual(push(r, 'origin', 'feature').status, 0, 'the repository hook refused')
  })

  it("still runs the repository's other hooks, which a global hooksPath would otherwise hide", () => {
    const r = repo(world())
    const hook = join(r.dir, '.git', 'hooks', 'pre-commit')
    writeFileSync(hook, '#!/bin/sh\nexit 1\n')
    chmodSync(hook, 0o755)
    reinstall(r.w)
    assert.notEqual(git(r.dir, r.w, 'commit', '--allow-empty', '-m', 'x').status, 0)
  })
})

// Remote fixtures are built at runtime so the source holds no email-shaped text.
const at = (u) => u.replace(/#/g, '@')

describe('slugOf: only a GitHub host gives a slug', () => {
  it('reads the three real forms, with userinfo, a port, .git or a trailing slash', () => {
    assert.equal(slugOf(at('git#github.com:Owner/Repo.git')), 'owner/repo')
    assert.equal(slugOf('github.com:owner/repo'), 'owner/repo')
    assert.equal(slugOf(at('ssh://git#github.com/owner/repo.git')), 'owner/repo')
    assert.equal(slugOf(at('ssh://git#github.com:22/owner/repo')), 'owner/repo')
    assert.equal(slugOf(at('ssh://git#ssh.github.com:443/owner/repo.git')), 'owner/repo')
    assert.equal(slugOf('https://github.com/owner/repo'), 'owner/repo')
    assert.equal(slugOf('https://GitHub.com/owner/repo.git/'), 'owner/repo')
    assert.equal(slugOf(at('https://user:tok#github.com:443/owner/repo.git')), 'owner/repo')
  })

  it('gives null for another host, whichever way github.com appears in the URL', () => {
    for (const u of [
      'https://evilgithub.com/owner/repo',
      'https://gitlab.com/github.com/owner/repo.git',
      'https://github.com.evil.example/owner/repo',
      at('https://github.com#evil.example/owner/repo.git'),
      at('git#evilgithub.com:owner/repo.git'),
      at('git#gitlab.com:github.com/owner/repo.git'),
      at('ssh://git#gitlab.com/github.com:owner/repo.git'),
      'https://example.test/?u=github.com/owner/repo',
      // Plan row 1.30h: userinfo holds no fragment, query or backslash, so the host is the one before them.
      'https://evil.example#' + '@github.com/o/r',
      'https://evil.example?' + '@github.com/o/r',
      'https://evil.example\\' + '@github.com/o/r',
    ]) assert.equal(slugOf(u), null, u)
  })

  it('reads a push to a private name on another host, so the remote is scanned, not skipped', () => {
    for (const remoteUrl of [`https://evilgithub.com/${PRIVATE}.git`, `https://gitlab.com/github.com/${PRIVATE}.git`]) {
      const r = repo(world(), { remoteUrl, outgoing: { 'docs/note.md': `see ${IP}\n` } })
      // git would hand the hook the rewritten (local) URL here, so run the hook with the URL the push names.
      const sha = ok(r.dir, r.w, 'rev-parse', 'HEAD').trim()
      const x = spawnSync(process.execPath, [join(r.w.hooks, 'public-push-guard.mjs'), 'origin', remoteUrl], { cwd: r.dir, encoding: 'utf8', env: envOf(r.w), input: `refs/heads/feature ${sha} refs/heads/feature ${'0'.repeat(40)}\n` })
      assert.ok(refused(x), `${remoteUrl}: ${x.stderr}`)
      assert.match(x.stderr, /private-ip/, remoteUrl)
    }
  })
})

describe('install-git-hooks.sh', () => {
  it('refuses to replace a global core.hooksPath that points elsewhere, and writes nothing', () => {
    const w = world({ install: false })
    writeFileSync(w.cfg, '[core]\n\thooksPath = /somewhere/else\n')
    const r = spawnSync('bash', [INSTALL, ROOT], { encoding: 'utf8', env: { ...envOf(w), INSTALL_REV: 'HEAD', GIT_HOOKS_DIR: w.hooks } })
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /already/)
    assert.ok(!existsSync(w.hooks))
  })

  it('stops, without setting the path, when gh cannot list the private repositories', () => {
    const w = world({ install: false, listOut: 'FAIL' })
    const r = spawnSync('bash', [INSTALL, ROOT], { encoding: 'utf8', env: { ...envOf(w), INSTALL_REV: 'HEAD', GIT_HOOKS_DIR: w.hooks } })
    assert.notEqual(r.status, 0)
    assert.equal(git(w.dir, w, 'config', '--global', '--get', 'core.hooksPath').status, 1)
  })

  it('reports a clone that sets its own core.hooksPath, since that skips the global hook', () => {
    const w = world({ install: false })
    const root = join(w.dir, 'clones')
    const clone = join(root, 'husky-app')
    mkdirSync(clone, { recursive: true })
    ok(clone, w, 'init', '-q')
    ok(clone, w, 'config', '--local', 'core.hooksPath', '.husky')
    const r = spawnSync('bash', [INSTALL, ROOT], { encoding: 'utf8', env: { ...envOf(w), INSTALL_REV: 'HEAD', GIT_HOOKS_DIR: w.hooks, AUDIT_ROOT: root } })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /husky-app\/\.git \.husky/)
  })
})

const ALLOW = (name) => ({ '.github/privacy-guard-allow.txt': `repo ${name}\n` })
const SECRET_NAME = SECRET.split('/')[1]

describe("pre-push: the target repository's allowlist, as the CI guard reads it", () => {
  it('lets a branch name hold a private name the base allowlist clears, and refuses it without the line', () => {
    const named = (extra) => {
      const r = repo(world(), extra)
      ok(r.dir, r.w, 'branch', `notes/${SECRET}`)
      return push(r, 'origin', `notes/${SECRET}`)
    }
    assert.equal(named({ baseFiles: ALLOW(SECRET_NAME) }).status, 0)
    assert.ok(refused(named({ baseFiles: ALLOW('some-other') })), 'a line for another name clears nothing')
  })

  it('reads the allowlist from the published base, so the pushed change cannot clear itself', () => {
    const r = repo(world(), { outgoing: { '.github/privacy-guard-allow.txt': `repo ${SECRET_NAME}\n` } })
    ok(r.dir, r.w, 'branch', `notes/${SECRET}`)
    assert.ok(refused(push(r, 'origin', `notes/${SECRET}`)))
  })
})

describe("pre-push: the allowlist is the remote default branch's tip, as it is now", () => {
  const ALLOW_FILE = '.github/privacy-guard-allow.txt'
  /** Another clone puts a file on the remote's main, so this clone's tracking refs are behind. */
  const advanceMain = (r, files) => {
    const other = join(r.w.dir, `other-${(seq += 1)}`)
    ok(r.w.dir, r.w, '-c', 'core.hooksPath=/dev/null', 'clone', '-q', r.bare, other)
    commit(other, r.w, files, 'allowlist')
    ok(other, r.w, '-c', 'core.hooksPath=/dev/null', 'push', '-q', 'origin', 'HEAD:main')
  }

  for (const [kind, line, planted] of [
    ['repo', `repo ${SECRET_NAME}`, `see ${SECRET}\n`],
    ['path', 'path docs/** private-ip', `see ${IP}\n`],
  ]) {
    // A `repo` line names a private repository, so the guard refuses the push that adds it: only a path line can ride a first push.
    if (kind === 'path') {
      it(`a ${kind} line pushed to a branch exempts nothing in the next push: only the default branch counts`, () => {
        const r = repo(world(), { outgoing: { [ALLOW_FILE]: `${line}\n` } })
        const first = push(r, '-u', 'origin', 'feature')
        assert.equal(first.status, 0, first.stderr)
        const sent = ok(r.dir, r.w, 'rev-parse', 'feature').trim()
        commit(r.dir, r.w, { 'docs/n.md': planted })
        const x = push(r, 'origin', 'feature')
        assert.ok(refused(x), x.stderr)
        assert.equal(ok(r.bare, r.w, 'rev-parse', 'feature').trim(), sent, 'the second push was not sent')
      })
    }

    it(`a ${kind} line main gained after this branch was cut still applies`, () => {
      const r = repo(world(), { outgoing: { 'docs/n.md': planted } })
      advanceMain(r, { [ALLOW_FILE]: `${line}\n` })
      const x = push(r, '-u', 'origin', 'feature')
      assert.equal(x.status, 0, x.stderr)
      assert.ok(remoteHas(r, 'refs/heads/feature'))
    })
  }
})

describe('pre-push: a `site` line makes the name count as said', () => {
  const SITE = 'example-music.com'
  const world2 = () => world({ listOut: `gorfednet/ops\ngorfednet/${SITE}\n` })
  const base = { '.github/privacy-guard-allow.txt': `site ${SITE}\n` }
  it('lets a README link to the site through the installed hook, and refuses it without the line', () => {
    const body = { 'README.md': `Music: https://${SITE}/\n` }
    const r = repo(world2(), { baseFiles: base, outgoing: body })
    const x = push(r, '-u', 'origin', 'feature')
    assert.equal(x.status, 0, x.stderr)
    assert.ok(refused(push(repo(world2(), { outgoing: body }), '-u', 'origin', 'feature')), 'without the site line the name is watched')
  })
  it('lets the first push carry the site line and the README link together, and refuses the link in a push without the line', () => {
    const body = { '.github/privacy-guard-allow.txt': `site ${SITE}\n`, 'README.md': `Music: [listen](https://${SITE}/)\n` }
    const x = push(repo(world2(), { outgoing: body }), '-u', 'origin', 'feature')
    assert.equal(x.status, 0, x.stderr)
    for (const bad of [`see gorfednet/${SITE}\n`, `Private project: https://${SITE}/\n`, `The repo ${SITE} holds it\n`]) {
      const r = repo(world2(), { outgoing: { ...body, 'README.md': bad } })
      assert.ok(refused(push(r, '-u', 'origin', 'feature')), bad)
    }
  })
  it('still refuses the repository form and a line that says private', () => {
    for (const body of [`see gorfednet/${SITE}\n`, `Private project: https://${SITE}/\n`]) {
      const r = repo(world2(), { baseFiles: base, outgoing: { 'docs/n.md': body } })
      assert.ok(refused(push(r, '-u', 'origin', 'feature')), body)
    }
  })

  // The installed hook is a copy of the committed tree, so this reads the working-tree module
  // itself: loadGuard decides what a branch or tag name is read for, and the clause under test is in it.
  it('loadGuard counts a site-listed name as said: a branch named for it is not read', async () => {
    const w = world({ install: false })
    const dir = join(w.dir, 'loadguard')
    mkdirSync(dir)
    ok(dir, w, 'init', '-q', '-b', 'main')
    writeFileSync(join(dir, 'README.md'), 'hello\n') // the base never says the name
    ok(dir, w, 'add', '-A')
    ok(dir, w, 'commit', '-q', '-m', 'base')
    const head = ok(dir, w, 'rev-parse', 'HEAD').trim()
    const was = [process.cwd(), process.env.PUBLIC_PUSH_GUARD_SCRIPT]
    process.env.PUBLIC_PUSH_GUARD_SCRIPT = join(ROOT, 'scripts', 'privacy-guard.mjs')
    try {
      const mod = await import(`../scripts/claude-hooks/public-push-guard.mjs?loadguard=${(seq += 1)}`)
      process.chdir(dir)
      const read = async (allowText) => {
        const { mod: g, ctx } = await mod.loadGuard(new Set([`gorfednet/${SITE}`]), allowText, head)
        return ['path', 'word'].some((m) => g.scanText(`refs/heads/notes/${SITE}`, ctx, ['private-repo'], m).length > 0)
      }
      assert.equal(await read(`site ${SITE}\n`), false, 'listed as a site: said')
      assert.equal(await read(''), true, 'not listed and never said: read')
    } finally {
      process.chdir(was[0])
      if (was[1] === undefined) delete process.env.PUBLIC_PUSH_GUARD_SCRIPT
      else process.env.PUBLIC_PUSH_GUARD_SCRIPT = was[1]
    }
  })
})

describe('pre-push: the public sites in the installed fleet.json count as said in every repository', () => {
  const SITE = 'example-site.org'
  const world3 = (fleet = { projects: [{ slug: `gorfednet/${SITE}` }, { slug: 'gorfednet/plain-tool' }] }) => {
    const w = world({ listOut: `gorfednet/ops\ngorfednet/${SITE}\ngorfednet/plain-tool\n` })
    // null: no installed copy at all (an older install). The installer put the real one there, so take it away.
    if (fleet === null) rmSync(join(w.hooks, 'fleet.json'))
    else writeFileSync(join(w.hooks, 'fleet.json'), typeof fleet === 'string' ? fleet : JSON.stringify(fleet))
    return w
  }
  const body = (text) => ({ 'README.md': text })
  it('installs fleet.json beside the guard', () => {
    assert.ok(existsSync(join(world().hooks, 'fleet.json')))
  })
  it('lets a README link to a fleet site with no site line in the repository, and refuses it once the fleet lacks it', () => {
    const x = push(repo(world3(), { outgoing: body(`Visit https://${SITE}/\n`) }), '-u', 'origin', 'feature')
    assert.equal(x.status, 0, x.stderr)
    // The deliberate break: an installed fleet without the site, or none at all, and the same push is refused.
    assert.ok(refused(push(repo(world3({ projects: [{ slug: 'gorfednet/other-site.org' }] }), { outgoing: body(`Visit https://${SITE}/\n`) }), '-u', 'origin', 'feature')))
    assert.ok(refused(push(repo(world3(null), { outgoing: body(`Visit https://${SITE}/\n`) }), '-u', 'origin', 'feature')))
  })
  it('still refuses the repository form, a line that says private, and a near-miss name', () => {
    for (const text of [`see gorfednet/${SITE}\n`, `Private project: https://${SITE}/\n`]) {
      assert.ok(refused(push(repo(world3(), { outgoing: body(text) }), '-u', 'origin', 'feature')), text)
    }
    // A private repository whose name only resembles a fleet site, and a fleet tool with no domain, stay watched.
    const near = () => {
      const w = world({ listOut: 'gorfednet/ops\ngorfednet/example-sites.org\ngorfednet/plain-tool\n' })
      writeFileSync(join(w.hooks, 'fleet.json'), JSON.stringify({ projects: [{ slug: `gorfednet/${SITE}` }, { slug: 'gorfednet/plain-tool' }] }))
      return w
    }
    for (const text of ['Visit example-sites.org now\n', 'Visit plain-tool now\n']) {
      assert.ok(refused(push(repo(near(), { outgoing: body(text) }), '-u', 'origin', 'feature')), text)
    }
  })
  it('with no installed fleet.json, never reads the pushed repository\'s own fleet.json', () => {
    // An older install. The pushed base holds a fleet.json of another shape: it must not be read (it would stop the push).
    const odd = { 'fleet.json': '{"x":1}\n' }
    const x = push(repo(world3(null), { baseFiles: odd, outgoing: body('clean\n') }), '-u', 'origin', 'feature')
    assert.equal(x.status, 0, x.stderr)
  })
  it('refuses the push when the installed fleet.json is broken', () => {
    assert.ok(refused(push(repo(world3('not json'), { outgoing: body('clean\n') }), '-u', 'origin', 'feature')))
  })
})

describe('pre-push: bare private names in ref names and tag messages', () => {
  const BARE = SECRET.split('/')[1]
  const OPEN = PUBLIC.split('/')[1]

  it('refuses an annotated tag whose message names a private repository bare', () => {
    const r = repo(world())
    ok(r.dir, r.w, 'tag', '-a', 'v1', '-m', `notes on ${BARE} work`)
    const x = push(r, 'origin', 'v1')
    assert.ok(refused(x) && /tag v1/.test(x.stderr), x.stderr)
    assert.ok(!remoteHas(r, 'refs/tags/v1'))
  })

  it('refuses a branch whose name holds a private repository name as a path part', () => {
    const r = repo(world())
    ok(r.dir, r.w, 'checkout', '-q', '-b', `notes/${BARE}`)
    const x = push(r, 'origin', `notes/${BARE}`)
    assert.ok(refused(x) && /branch or tag name/.test(x.stderr), x.stderr)
    assert.ok(!remoteHas(r, `refs/heads/notes/${BARE}`))
  })

  it('passes a public repository name, and a private name the remote default branch already says', () => {
    const r = repo(world(), { baseFiles: { 'docs/a.md': `${BARE} is a site\n` } })
    ok(r.dir, r.w, 'tag', '-a', 'v1', '-m', `${OPEN} and ${BARE} work`)
    ok(r.dir, r.w, 'checkout', '-q', '-b', `notes/${BARE}`)
    ok(r.dir, r.w, 'checkout', '-q', '-b', `notes/${OPEN}`)
    assert.equal(push(r, 'origin', 'v1').status, 0, 'tag')
    assert.equal(push(r, 'origin', `notes/${OPEN}`).status, 0, 'public branch name')
    assert.equal(push(r, 'origin', `notes/${BARE}`).status, 0, 'a said name in a branch name')
  })

  // Plan row 1.30h: the near misses on each side of the line.
  it('refuses a private name joined by an underscore, which path parts alone do not split on, and one with an extension words alone miss', () => {
    const r = repo(world())
    for (const branch of [`notes/${BARE}_v2`, `OLD_${BARE}`, `notes/${BARE}.bak`]) {
      ok(r.dir, r.w, 'branch', branch)
      const x = push(r, 'origin', branch)
      assert.ok(refused(x) && /branch or tag name/.test(x.stderr), `${branch}: ${x.stderr}`)
      assert.ok(!remoteHas(r, `refs/heads/${branch}`), branch)
    }
  })

  it('passes a hyphen-joined private name: a longer name is another name, as in the CI guard', () => {
    const r = repo(world())
    for (const branch of [`notes/${BARE}-v2`, `fix-${BARE}`]) {
      ok(r.dir, r.w, 'branch', branch)
      const x = push(r, 'origin', branch)
      assert.equal(x.status, 0, `${branch}: ${x.stderr}`)
    }
  })

  it('refuses a branch named after a private repository plus a slash, on a remote that has never named it, and passes it once the default branch says it', () => {
    const fresh = repo(world())
    ok(fresh.dir, fresh.w, 'branch', `${BARE}/fix`)
    const x = push(fresh, 'origin', `${BARE}/fix`)
    assert.ok(refused(x) && /branch or tag name/.test(x.stderr), x.stderr)
    const said = repo(world(), { baseFiles: { 'docs/a.md': `${BARE} is a site\n` } })
    ok(said.dir, said.w, 'branch', `${BARE}/fix`)
    assert.equal(push(said, 'origin', `${BARE}/fix`).status, 0)
  })

  it('refuses a said name in a tag message on a line that says private, and passes it on a line that does not', () => {
    const r = repo(world(), { baseFiles: { 'docs/a.md': `${BARE} is a site\n` } })
    ok(r.dir, r.w, 'tag', '-a', 'v1', '-m', `${BARE} work`)
    ok(r.dir, r.w, 'tag', '-a', 'v2', '-m', `${BARE} is private now`)
    assert.equal(push(r, 'origin', 'v1').status, 0, 'said, no private')
    const x = push(r, 'origin', 'v2')
    assert.ok(refused(x) && /message of tag v2/.test(x.stderr), x.stderr)
  })

  it("reads the tag object's own name, which a push under another ref name still publishes", () => {
    const r = repo(world())
    for (const name of [`notes/${BARE}`, `${BARE}_rc`]) {
      ok(r.dir, r.w, 'tag', '-a', name, '-m', 'clean')
      const x = push(r, 'origin', `refs/tags/${name}:refs/tags/v7`)
      assert.ok(refused(x) && /name inside tag v7/.test(x.stderr), `${name}: ${x.stderr}`)
      assert.ok(!remoteHas(r, 'refs/tags/v7'), name)
    }
    ok(r.dir, r.w, 'tag', '-a', `${BARE}_inner`, '-m', 'clean')
    ok(r.dir, r.w, 'tag', '-a', 'outer', '-m', 'clean', `${BARE}_inner`)
    const inner = push(r, 'origin', 'refs/tags/outer:refs/tags/v9')
    assert.ok(refused(inner) && /name inside tag v9/.test(inner.stderr), `a named tag under a clean one: ${inner.stderr}`)
    ok(r.dir, r.w, 'tag', '-a', `${BARE}-rc`, '-m', 'clean')
    assert.equal(push(r, 'origin', `refs/tags/${BARE}-rc:refs/tags/v8`).status, 0, 'a hyphen-joined name in the header passes')
  })
})

describe('pre-push: dot joins, a dotted private name, the tagger line and odd tag objects (plan row 1.30i)', () => {
  const BARE = SECRET.split('/')[1]
  const DOTTED = 'quiet' + '.example' // an invented private repository whose name has a dot, like a site's
  const dottedWorld = () => world({ listOut: `gorfednet/ops\n${SECRET}\ngorfednet/${DOTTED}\n` })
  const TAIL = ['box', 'tail1234', 'ts', 'net'].join('.')

  it('refuses a private name joined by a dot, which word and path parts take for a host, a dotted one too, and a mixed join', () => {
    const r = repo(dottedWorld())
    for (const branch of [`release/v2.${BARE}`, `${BARE}.migration`, `release/v2.${DOTTED}`, `${DOTTED}.migration`, `release/v2.${BARE}_x`, `x_${BARE}.migration`]) {
      ok(r.dir, r.w, 'branch', branch)
      const x = push(r, 'origin', branch)
      assert.ok(refused(x) && /branch or tag name/.test(x.stderr), `${branch}: ${x.stderr}`)
    }
  })

  it('passes version names and hyphen joins with dots in them', () => {
    const r = repo(world())
    for (const name of ['release/1.2', 'kit/v0.27.0', `${BARE}-v1.2.3`]) {
      ok(r.dir, r.w, 'branch', name)
      assert.equal(push(r, 'origin', name).status, 0, name)
    }
  })

  it('reads a dotted private name whole, as a path part with any extension, in a ref name and in a tag header', () => {
    const r = repo(dottedWorld())
    ok(r.dir, r.w, 'branch', `notes/${DOTTED}.bak`)
    const x = push(r, 'origin', `notes/${DOTTED}.bak`)
    assert.ok(refused(x) && /branch or tag name/.test(x.stderr), x.stderr)
    ok(r.dir, r.w, 'tag', '-a', `notes/${DOTTED}.bak`, '-m', 'clean')
    const t = push(r, 'origin', `refs/tags/notes/${DOTTED}.bak:refs/tags/v4`)
    assert.ok(refused(t) && /name inside tag v4/.test(t.stderr), t.stderr)
  })

  it('refuses a said name beside the word private in a ref name, joined by a slash or a dot', () => {
    const r = repo(world(), { baseFiles: { 'docs/a.md': `${BARE} is a site\n` } })
    for (const branch of [`private/${BARE}`, `private.${BARE}`, `private/${BARE}.bak`]) {
      ok(r.dir, r.w, 'branch', branch)
      const x = push(r, 'origin', branch)
      assert.ok(refused(x) && /branch or tag name/.test(x.stderr), `${branch}: ${x.stderr}`)
    }
  })

  // The dots reading finds every case, so each push test above that only it finds goes red without it. The path and word
  // readings find a subset and stay as a second stop: no name reaches them alone, so removing either can't turn a test red.
  it('nameReadings: the dots reading finds every pinned case, and alone finds the dot joins', () => {
    const pg = privacyGuard
    const names = [BARE, DOTTED, 'ops']
    const ctx = (said) => ({
      privateRepo: pg.privateRepoPattern(names),
      bareNames: pg.bareNamePatterns(names.filter((n) => !said.includes(n))),
      saidNames: pg.bareNamePatterns(said).word,
      allow: pg.parseAllowlist(''),
    })
    const read = (text, said = []) => nameReadings(pg, ctx(said), names.join(','), text)
    assert.deepEqual(read(`notes/${DOTTED}.bak`), ['path', 'dots'])
    assert.deepEqual(read(`notes/${DOTTED}`), ['path', 'word', 'dots'])
    assert.deepEqual(read(`notes/${BARE}_v2`), ['word', 'dots'])
    assert.deepEqual(read(`private/${BARE}`, [BARE]), ['word', 'dots'])
    for (const t of [`private/${BARE}.bak`, `release/v2.${BARE}`, `${BARE}.migration`, `release/v2.${DOTTED}`, `${DOTTED}.migration`, `release/v2.${BARE}_x`, `x_${BARE}.migration`, `private.${BARE}`]) {
      assert.deepEqual(read(t, t.startsWith('private') ? [BARE] : []), ['dots'], t)
    }
    for (const t of ['release/1.2', 'kit/v0.27.0', `${BARE}-v1.2.3`, `fix-${BARE}`, `v2.${DOTTED}-x`, `notmy${DOTTED}`]) {
      assert.deepEqual(read(t), [], t)
    }
    assert.deepEqual(read(`notes/${BARE}`, [BARE]), [], 'a said name with no private beside it')
  })

  it('refuses a tagger line that holds a host name, and never reads one for a private repository name', () => {
    const r = repo(world())
    ok(r.dir, r.w, '-c', `user.email=t@${TAIL}`, 'tag', '-a', 'v5', '-m', 'clean')
    const x = push(r, 'origin', 'v5')
    assert.ok(refused(x) && /tagger line of tag v5/.test(x.stderr), x.stderr)
    assert.ok(!x.stderr.includes(TAIL))
    const d = repo(dottedWorld())
    // A word reading would find the dotted name here, so this fails if private names are ever read in the tagger line.
    ok(d.dir, d.w, '-c', `user.email=me@${DOTTED}`, 'tag', '-a', 'v6', '-m', 'clean')
    // The address itself isn't approved there, which is the only reason given (plan row 1.754).
    const y = push(d, 'origin', 'v6')
    assert.ok(refused(y) && /mail address nobody approved/.test(y.stderr) && !/private detail/.test(y.stderr), y.stderr)
  })

  // Git can't peel such a tag to its commit, so the outgoing-commit step refuses it before the name line is read.
  // The guard's own check of that line is a second stop no push reaches.
  it('refuses a tag object with no name line, and sends nothing', () => {
    const r = repo(world())
    const target = ok(r.dir, r.w, 'rev-parse', 'HEAD').trim()
    const body = `object ${target}\ntype commit\ntagger t <t@example.test> 1700000000 +0000\n\nno name\n`
    const sha = spawnSync('git', ['hash-object', '-t', 'tag', '-w', '--literally', '--stdin'], { cwd: r.dir, encoding: 'utf8', env: envOf(r.w), input: body }).stdout.trim()
    assert.match(sha, /^[0-9a-f]{40}$/)
    const x = push(r, 'origin', `${sha}:refs/tags/v3`)
    assert.ok(refused(x), x.stderr)
    assert.ok(!remoteHas(r, 'refs/tags/v3'))
  })
})

describe('pre-push: a tag chain is read to its end', () => {
  it('refuses a chain of more than 20 tags rather than leave the rest unread, and passes one of 20', () => {
    const r = repo(world())
    ok(r.dir, r.w, 'tag', '-a', 't1', '-m', 'clean')
    for (let i = 2; i <= 21; i += 1) ok(r.dir, r.w, 'tag', '-a', `t${i}`, '-m', 'clean', `t${i - 1}`)
    assert.equal(push(r, 'origin', 'refs/tags/t20:refs/tags/t20').status, 0, '20 deep')
    const x = push(r, 'origin', 'refs/tags/t21:refs/tags/t21')
    assert.ok(refused(x) && /more than 20 tags/.test(x.stderr), x.stderr)
  })
})

describe('pre-push: a push that publishes nothing, or goes to a repository made since the list was cut', () => {
  it('lets a local path remote through, planted value and all', () => {
    const r = repo(world(), { remoteUrl: 'local', outgoing: { 'x.md': `${IP}\n` } })
    const x = push(r, 'origin', 'feature')
    assert.equal(x.status, 0, x.stderr)
    assert.ok(remoteHas(r, 'refs/heads/feature'))
  })

  it('passes a push to a local path when the private list is missing', () => {
    const w = world()
    const r = repo(w, { remoteUrl: 'local', outgoing: { 'x.md': `${IP}\n` } })
    rmSync(join(w.hooks, 'private-repos.txt'))
    const x = push(r, 'origin', 'feature')
    assert.equal(x.status, 0, x.stderr)
    assert.ok(remoteHas(r, 'refs/heads/feature'))
  })

  it('does not read a slug out of a local path that ends in github.com/<owner>/<name>.git', () => {
    const w = world()
    const r = repo(w, { remoteUrl: 'local', outgoing: { 'x.md': `${IP}\n` } })
    const lookalike = join(w.dir, 'github.com', 'gorfednet', 'lookalike.git')
    mkdirSync(dirname(lookalike), { recursive: true })
    spawnSync('git', ['init', '-q', '--bare', '-b', 'main', lookalike], { env: envOf(w) })
    ok(r.dir, w, 'remote', 'set-url', 'origin', lookalike)
    ok(r.dir, w, '-c', 'core.hooksPath=/dev/null', 'push', '-q', 'origin', 'main')
    const x = push(r, 'origin', 'feature')
    assert.equal(x.status, 0, x.stderr)
  })

  /** A clone whose remote is an empty bare repository behind a fake GitHub URL for `slug`. */
  const firstPush = (w, slug) => {
    const bare = join(w.dir, `empty-${(seq += 1)}.git`)
    spawnSync('git', ['init', '-q', '--bare', '-b', 'main', bare], { env: envOf(w) })
    writeFileSync(w.cfg, `${readFileSync(w.cfg, 'utf8')}[url "${bare}"]\n\tinsteadOf = https://github.com/${slug}.git\n`)
    const dir = join(w.dir, `first-${seq}`)
    mkdirSync(dir)
    ok(dir, w, 'init', '-q', '-b', 'main')
    commit(dir, w, { 'x.md': `${IP}\n` })
    ok(dir, w, 'remote', 'add', 'origin', `https://github.com/${slug}.git`)
    return { dir, w, bare }
  }
  const listing = (w, ...slugs) => writeFileSync(join(w.bin, 'gh'), `#!/bin/sh\nprintf '%s\\n' ${slugs.map((s) => `'${s}'`).join(' ')}\n`, { mode: 0o755 })

  it('asks gh once before calling an unlisted repository public: a repository made after the list was cut passes its first push', () => {
    const w = world()
    const fresh = 'gorfednet/' + 'just-made'
    const r = firstPush(w, fresh)
    listing(w, 'gorfednet/ops', SECRET, PRIVATE, fresh) // the repository exists now; the list on disk predates it
    const x = push(r, 'origin', 'main')
    assert.equal(x.status, 0, x.stderr)
    assert.ok(remoteHas(r, 'refs/heads/main'))
  })

  it('still refuses a first push to a repository gh does not list as private', () => {
    const w = world()
    const r = firstPush(w, 'gorfednet/' + 'not-private')
    const x = push(r, 'origin', 'main')
    assert.ok(refused(x), x.stderr)
    assert.ok(!remoteHas(r, 'refs/heads/main'))
  })
})

describe('install-git-hooks.sh: which checkout it installs from (plan row 1.633)', () => {
  const from = (w, script, cwd, ...args) => spawnSync('bash', [script, ...args], { cwd, encoding: 'utf8', env: { ...envOf(w), INSTALL_REV: 'HEAD', GIT_HOOKS_DIR: w.hooks, AUDIT_ROOT: join(w.dir, 'none') } })

  it('finds its own checkout from a folder outside any repository, and from inside another one', () => {
    for (const inRepo of [false, true]) {
      const w = world({ install: false })
      const cwd = inRepo ? repo(w).dir : w.dir
      const r = from(w, INSTALL, cwd)
      assert.equal(r.status, 0, r.stderr)
      assert.ok(existsSync(join(w.hooks, 'public-push-guard.mjs')))
    }
  })

  it('takes an argument over its own checkout', () => {
    const w = world({ install: false })
    const other = repo(w).dir // a repository with none of the files
    assert.notEqual(from(w, INSTALL, ROOT, other).status, 0)
    assert.ok(!existsSync(join(w.hooks, 'public-push-guard.mjs')))
  })

  it('a copy outside a checkout refuses with the line to run, even inside another repository, and installs with an argument', () => {
    const w = world({ install: false })
    for (const dir of [w.dir, repo(w).dir]) {
      const copy = join(dir, 'install-git-hooks.sh')
      writeFileSync(copy, readFileSync(INSTALL, 'utf8'))
      const r = from(w, copy, dir)
      assert.equal(r.status, 1, r.stderr)
      assert.match(r.stderr, /^ {2}cd ".*\/gorfednet\.github" && bash scripts\/claude-hooks\/install-git-hooks\.sh$/m)
      assert.ok(!existsSync(w.hooks))
    }
    const r = from(w, join(w.dir, 'install-git-hooks.sh'), w.dir, ROOT)
    assert.equal(r.status, 0, r.stderr)
  })
})

describe('install-git-hooks.sh: a failed install leaves the hooks that were there', () => {
  it('keeps the old files when the second install cannot read its revision', () => {
    const w = world()
    const read = () => ['hook', 'public-push-guard.mjs', 'privacy-guard.mjs', 'node-path'].map((f) => readFileSync(join(w.hooks, f), 'utf8'))
    const before = read()
    assert.ok(before.every((t) => t.length > 0))
    const r = spawnSync('bash', [INSTALL, ROOT], { encoding: 'utf8', env: { ...envOf(w), INSTALL_REV: 'no-such-rev', GIT_HOOKS_DIR: w.hooks } })
    assert.notEqual(r.status, 0)
    assert.deepEqual(read(), before)
  })

  it('links every client and receive-side hook name but five, so a repository outside AUDIT_ROOT keeps its own hooks of any name', () => {
    const w = world()
    const linked = () => readdirSync(w.hooks).filter((f) => lstatSync(join(w.hooks, f)).isSymbolicLink())
    for (const h of ['pre-commit', 'commit-msg', 'post-checkout', 'post-merge', 'post-commit', 'pre-rebase', 'prepare-commit-msg', 'pre-push', 'pre-receive', 'update', 'post-receive', 'post-update', 'sendemail-validate', 'p4-pre-submit']) assert.ok(linked().includes(h), `${h} is not linked`)
    for (const h of ['push-to-checkout', 'proc-receive', 'fsmonitor-watchman']) assert.ok(!linked().includes(h), `${h} must not be linked`)
    // The two names that fire on nearly every git command wait for a clone under AUDIT_ROOT that has one.
    for (const h of ['reference-transaction', 'post-index-change']) assert.ok(!linked().includes(h), `${h} is linked with no clone that needs it`)
    // No clone is under AUDIT_ROOT, and its hooks were added after the install: they still run.
    const r = repo(w)
    const hook = join(r.dir, '.git', 'hooks', 'pre-commit')
    writeFileSync(hook, '#!/bin/sh\nexit 1\n')
    chmodSync(hook, 0o755)
    assert.notEqual(git(r.dir, r.w, 'commit', '--allow-empty', '-m', 'x').status, 0)
    const post = join(r.dir, '.git', 'hooks', 'post-commit')
    writeFileSync(hook, '#!/bin/sh\nexit 0\n')
    writeFileSync(post, `#!/bin/sh\n: > "${join(w.dir, 'post-commit-ran')}"\n`)
    chmodSync(post, 0o755)
    ok(r.dir, r.w, 'commit', '--allow-empty', '-m', 'y')
    assert.ok(existsSync(join(w.dir, 'post-commit-ran')))
    // A clone under AUDIT_ROOT with a reference-transaction hook links that one name, and the link goes when nothing needs it.
    const rt = join(r.dir, '.git', 'hooks', 'reference-transaction')
    writeFileSync(rt, '#!/bin/sh\nexit 0\n')
    chmodSync(rt, 0o755)
    reinstall(w)
    assert.ok(linked().includes('reference-transaction') && !linked().includes('post-index-change'))
    rmSync(rt)
    reinstall(w)
    assert.ok(!linked().includes('reference-transaction'), 'a link the last install made and nothing needs is removed')
  })

  it('does not link push-to-checkout, which would override the default working-tree update', () => {
    const w = world()
    assert.ok(!existsSync(join(w.hooks, 'push-to-checkout')))
    assert.ok(existsSync(join(w.hooks, 'pre-push')))
  })

  it('runs the Node the installer resolved, not the first node on PATH', () => {
    const w = world({ install: false })
    const log = join(w.dir, 'node.log')
    const node = join(w.dir, 'picked-node')
    writeFileSync(node, `#!/bin/sh\necho run >> '${log}'\nexec '${process.execPath}' "$@"\n`, { mode: 0o755 })
    const r = spawnSync('bash', [INSTALL, ROOT], { encoding: 'utf8', env: { ...envOf(w), NODE_BIN: node, INSTALL_REV: 'HEAD', GIT_HOOKS_DIR: w.hooks, AUDIT_ROOT: join(w.dir, 'none') } })
    assert.equal(r.status, 0, r.stderr)
    const installed = readFileSync(log, 'utf8').split('\n').length
    const p = repo(w)
    assert.equal(push(p, 'origin', 'feature').status, 0)
    assert.ok(readFileSync(log, 'utf8').split('\n').length > installed, 'the hook did not use the resolved node')
  })
})


describe('pre-push: only an approved mail address goes out, to any repository (plan row 1.754)', () => {
  const ADDR = 'quiet.person' + '@' + 'unlisted-mail.com' // invented
  const REFUSE = [
    'private refuse',
    'email gorfed.net',
    '',
  ].join('\n')
  const zero = '0'.repeat(40)

  /** An ops clone whose origin/main holds this approved list, and the hook installed from it. */
  const listed = (text) => {
    const w = world({ install: false })
    const ops = join(w.dir, 'ops')
    mkdirSync(join(ops, 'control'), { recursive: true })
    ok(ops, w, 'init', '-q', '-b', 'main')
    w.setList = (body) => {
      if (body === null) rmSync(join(ops, 'control', 'approved-addresses.txt'), { force: true })
      else writeFileSync(join(ops, 'control', 'approved-addresses.txt'), body)
      ok(ops, w, 'add', '-A')
      ok(ops, w, 'commit', '-q', '--allow-empty', '-m', 'list')
      ok(ops, w, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
      return spawnSync('bash', [INSTALL, ROOT], { encoding: 'utf8', env: { ...envOf(w), INSTALL_REV: 'HEAD', GIT_HOOKS_DIR: w.hooks, OPS_CLONE: ops } })
    }
    w.install = w.setList(text)
    w.list = join(w.hooks, 'approved-addresses.txt')
    return w
  }
  const inForce = () => {
    const w = listed(REFUSE)
    assert.equal(w.install.status, 0, w.install.stderr)
    return w
  }
  const more = (w, slug, name) => {
    if (slug === PRIVATE) writeFileSync(join(w.hooks, 'private-repos.txt'), `${readFileSync(join(w.hooks, 'private-repos.txt'), 'utf8').trim()}\n${slug}-${name}\n`)
    return `${slug}-${name}`
  }

  for (const [kind, slug] of [['public', PUBLIC], ['private', PRIVATE]]) {
    const cases = {
      'a file': (r) => commit(r.dir, r.w, { 'a.md': `mailto:${ADDR}\n` }),
      'a message': (r) => commit(r.dir, r.w, { 'b.md': 'b\n' }, `work\n\n- ${ADDR}`),
      'an author line': (r) => ok(r.dir, r.w, 'commit', '-q', '--allow-empty', '-m', 'x', `--author=Q <${ADDR}>`),
      'a path': (r) => commit(r.dir, r.w, { [`mail/${ADDR}.json`]: '' }),
      'an undone commit': (r) => { commit(r.dir, r.w, { 'c.md': ADDR }); commit(r.dir, r.w, { 'c.md': null }) },
      'a tag message': (r) => ok(r.dir, r.w, 'tag', '-a', 'v1', '-m', `by ${ADDR}`),
      'a tagger line': (r) => ok(r.dir, r.w, '-c', `user.email=${ADDR}`, 'tag', '-a', 'v1', '-m', 'one'),
      'a ref name': (r) => ok(r.dir, r.w, 'branch', `for/${ADDR}`),
    }
    let shared
    for (const [name, plant] of Object.entries(cases)) {
      it(`refuses an unapproved address in ${name} on a ${kind} remote, and never prints it`, () => {
        const w = (shared ??= inForce())
        const r = repo(w, { slug: more(w, slug, name.replaceAll(' ', '-')) })
        plant(r)
        const ref = /tag/.test(name) ? 'v1' : /ref/.test(name) ? `for/${ADDR}` : 'feature'
        const x = push(r, 'origin', ref)
        assert.ok(refused(x), `it was sent: ${x.stderr}`)
        assert.ok(!remoteHas(r, `refs/heads/${ref}`) && !remoteHas(r, `refs/tags/${ref}`), 'it was sent')
        assert.match(x.stderr, /^ {4}email <the address>$/m)
        const said = x.stderr.split('\n').filter((l) => !l.startsWith('error: ')).join('\n') // git's own last line names the ref
        assert.ok(!said.includes(ADDR.split('@')[0]), 'the address was printed')
      })
    }

    it(`passes the near misses on a ${kind} remote`, () => {
      const w = inForce()
      const r = repo(w, { slug, outgoing: { 'a.md': `name@2x.png react@18.3.1 ${'t' + '@'}example.com\n` } })
      ok(r.dir, w, 'commit', '-q', '--allow-empty', '-m', `x\n\nCo-Authored-By: C <${'noreply' + '@'}anthropic.com>`, `--author=M <${'m' + '@'}gorfed.net>`)
      ok(r.dir, w, '-c', `user.email=${'m' + '@'}gorfed.net`, 'tag', '-a', 'v1', '-m', 'one')
      const x = push(r, 'origin', 'feature', 'v1')
      assert.equal(x.status, 0, x.stderr)
    })
  }

  it('the list approves for private repositories only, and a path line for its own repository only', () => {
    const w = listed(`private refuse\nemail ${ADDR}\npath hidden-app-a/jobs/** email\n`)
    assert.equal(w.install.status, 0, w.install.stderr)
    const other = ADDR.replace('quiet', 'loud')
    const at = (slug, files) => push(repo(w, { slug, outgoing: files }), 'origin', 'feature')
    assert.equal(at(more(w, PRIVATE, 'z'), { 'a.md': ADDR }).status, 0)
    assert.ok(refused(at(PUBLIC, { 'a.md': ADDR })))
    assert.equal(at(more(w, PRIVATE, 'a'), { 'jobs/1.txt': other }).status, 0)
    assert.ok(refused(at(more(w, PRIVATE, 'b'), { 'jobs/1.txt': other })))
  })

  for (const [kind, slug] of [['public', PUBLIC], ['private', PRIVATE]]) {
    it(`merging main into a pushed branch passes on a ${kind} remote, whichever side already holds an address, and an edit to that line too`, () => {
      const w = inForce()
      const dated = (when, fn) => { const keys = ['GIT_AUTHOR_DATE', 'GIT_COMMITTER_DATE']; keys.forEach((k) => { process.env[k] = when }); try { return fn() } finally { keys.forEach((k) => delete process.env[k]) } }
      const bare = (r, ref) => ok(r.dir, w, '-c', 'core.hooksPath=/dev/null', 'push', '-q', 'origin', ref) // published before the hook
      // Git names one of the 2 published bases by commit date, so both orders are tried.
      for (const [i, [branchDate, mainDate]] of [['2026-01-02T00:00:00Z', '2026-01-03T00:00:00Z'], ['2026-01-03T00:00:00Z', '2026-01-02T00:00:00Z']].entries()) {
        const r = repo(w, { slug: more(w, slug, `m${i}`) })
        dated(branchDate, () => commit(r.dir, w, { 'branch.md': `${ADDR}\n` }))
        bare(r, 'feature')
        ok(r.dir, w, 'checkout', '-q', 'main')
        dated(mainDate, () => commit(r.dir, w, { 'main.md': `${ADDR} a\n` }))
        bare(r, 'main')
        ok(r.dir, w, 'checkout', '-q', 'feature')
        ok(r.dir, w, 'merge', '-q', '--no-edit', 'main')
        const x = push(r, 'origin', 'feature')
        assert.equal(x.status, 0, x.stderr)
        commit(r.dir, w, { 'main.md': `${ADDR} b\n`, 'branch.md': `${ADDR} b\n` })
        const y = push(r, 'origin', 'feature')
        assert.equal(y.status, 0, y.stderr)
        commit(r.dir, w, { 'new.md': `${ADDR}\n` })
        assert.ok(refused(push(r, 'origin', 'feature')))
      }
    })
  }

  it('the push that approves an address passes, in the list and nowhere else', () => {
    const w = inForce()
    const r = repo(w, { slug: 'gorfednet/ops', outgoing: { 'control/approved-addresses.txt': `${REFUSE}email ${ADDR}\n` } })
    const x = push(r, 'origin', 'feature')
    assert.equal(x.status, 0, x.stderr)
    commit(r.dir, w, { 'notes.md': ADDR })
    assert.ok(refused(push(r, 'origin', 'feature')))
  })

  it('a tag named for an address is never printed, whatever else is wrong with it', () => {
    const r = repo(inForce())
    ok(r.dir, r.w, 'tag', '-a', `rel-${ADDR}`, '-m', `at ${IP}`)
    const x = push(r, 'origin', `rel-${ADDR}`)
    assert.ok(refused(x), x.stderr)
    assert.ok(!x.stderr.split('\n').filter((l) => !l.startsWith('error: ')).join('\n').includes(ADDR), 'the address was printed')
  })

  it('before the list is in force it says what would be refused, and sends it', () => {
    for (const text of [REFUSE.replace('refuse', 'report'), null]) {
      const w = listed(text)
      assert.equal(w.install.status, 0, w.install.stderr)
      const r = repo(w, { slug: PRIVATE, outgoing: { 'a.md': `${ADDR}\n` } })
      const x = push(r, 'origin', 'feature')
      assert.equal(x.status, 0, x.stderr)
      assert.match(x.stderr, /note: this push goes out, but it will be refused once .*in force/)
      assert.match(x.stderr, /a\.md:1: .*\[email\]/)
      assert.doesNotMatch(x.stderr, /Nothing was sent/)
      assert.ok(!x.stderr.includes(ADDR))
      assert.ok(refused(push(repo(w, { outgoing: { 'a.md': `${ADDR}\n` } }), 'origin', 'feature')), 'a public push is refused either way')
    }
  })

  it('report mode sends and refuse mode refuses, read from the working tree', () => {
    // The other tests install from a commit. This one runs the files as they stand, so a canary's change to them shows.
    const w = world({ install: false })
    const at = join(w.dir, 'copy')
    mkdirSync(at)
    for (const f of ['scripts/claude-hooks/public-push-guard.mjs', 'scripts/privacy-guard.mjs']) copyFileSync(join(ROOT, f), join(at, basename(f)))
    writeFileSync(join(at, 'private-repos.txt'), `${PRIVATE}\n`)
    const r = repo(w, { slug: PRIVATE, outgoing: { 'a.md': `${ADDR}\n` } })
    const input = `refs/heads/feature ${ok(r.dir, w, 'rev-parse', 'HEAD').trim()} refs/heads/feature ${zero}\n`
    for (const [mode, status] of [['report', 0], ['refuse', 1]]) {
      writeFileSync(join(at, 'approved-addresses.txt'), `private ${mode}\n`)
      const x = spawnSync(process.execPath, [join(at, 'public-push-guard.mjs'), 'origin', `https://github.com/${PRIVATE}.git`], { cwd: r.dir, input, encoding: 'utf8', env: envOf(w) })
      assert.equal(x.status, status, `${mode}: ${x.stderr}`)
      assert.match(x.stderr, /a\.md:1: .*\[email\]/)
      // A temp folder that can't be made is a fault like any other: only the refuse mode stops for it.
      const y = spawnSync(process.execPath, [join(at, 'public-push-guard.mjs'), 'origin', `https://github.com/${PRIVATE}.git`], { cwd: r.dir, input, encoding: 'utf8', env: { ...envOf(w), TMPDIR: join(w.dir, 'no-such-folder') } })
      assert.equal(y.status, status, `${mode}, no temp folder: ${y.stderr}`)
    }
  })

  it('a first push of several branches reads their shared history once, and still reads each branch', () => {
    const w = inForce()
    const r = repo(w, { slug: PRIVATE })
    ok(r.bare, w, 'update-ref', '-d', 'refs/heads/main')
    for (const b of ['b1', 'b2']) {
      ok(r.dir, w, 'checkout', '-q', '-b', b, 'feature')
      commit(r.dir, w, { [`${b}.md`]: 'x\n' })
    }
    // Stands in for the installed guard: the same guard, with a line in a log for each run of it.
    const log = join(w.dir, 'reads.log')
    const real = join(w.hooks, 'privacy-guard.mjs')
    const spy = join(w.dir, 'spy.mjs')
    writeFileSync(spy, `import { appendFileSync } from 'node:fs'
import { run } from ${JSON.stringify(real)}
export * from ${JSON.stringify(real)}
if (process.argv[2] === '--base') process.exit(run(process.argv.slice(2), process.env, { error: console.error, log: (t) => { appendFileSync(${JSON.stringify(log)}, t + '\\n'); console.log(t) } }))
`)
    process.env.PUBLIC_PUSH_GUARD_SCRIPT = spy
    try {
      const x = push(r, 'origin', 'main', 'feature', 'b1', 'b2')
      assert.equal(x.status, 0, x.stderr)
      const reads = [...readFileSync(log, 'utf8').matchAll(/each of (\d+) commit diff/g)].map((m) => Number(m[1]))
      assert.equal(reads.reduce((a, b) => a + b, 0), Number(ok(r.dir, w, 'rev-list', '--count', '--all').trim()), `commits read per branch: ${reads}`)
      ok(r.dir, w, 'checkout', '-q', '-b', 'b3', 'b1')
      commit(r.dir, w, { 'b3.md': ADDR })
      ok(r.dir, w, 'branch', 'a0', 'b2')
      const y = push(r, 'origin', 'a0', 'b3')
      assert.ok(refused(y) && !remoteHas(r, 'refs/heads/b3'), y.stderr)
    } finally {
      delete process.env.PUBLIC_PUSH_GUARD_SCRIPT
    }
  })

  it('the installer says which list went in, and a stale copy of it hands over to the one at the revision', () => {
    const w = listed('private report\nemail b.example\n# email c.example\npath x/y.md email\n')
    assert.match(w.install.stdout, /^Approved address list: private report, 2 approval line\(s\)\.$/m)
    assert.match(world().install.stdout, /^Approved address list: none, so a push to a private repository is never refused/m)
    const stale = join(w.dir, 'install-git-hooks.sh')
    writeFileSync(stale, '#!/usr/bin/env bash\n' + readFileSync(INSTALL, 'utf8').replace(/^list=.*$/m, 'list=no-such-file'))
    rmSync(w.list)
    const x = spawnSync('bash', [stale, ROOT], { encoding: 'utf8', env: { ...envOf(w), INSTALL_REV: 'HEAD', GIT_HOOKS_DIR: w.hooks, OPS_CLONE: join(w.dir, 'ops') } })
    assert.equal(x.status, 0, x.stderr)
    assert.match(x.stdout, /this copy is not the one at HEAD, so that one runs/)
    assert.match(x.stdout, /^Approved address list: private report, 2/m)
    assert.ok(existsSync(w.list))
  })

  it('once installed, a missing or broken list refuses a private push, and a push to a path on this machine still passes', () => {
    for (const wreck of [(w) => rmSync(w.list), (w) => writeFileSync(w.list, `private refuse\n${ADDR}\n`), (w) => writeFileSync(w.list, '# no mode line\n'), (w) => chmodSync(w.list, 0)]) {
      const w = inForce()
      const r = repo(w, { slug: PRIVATE })
      wreck(w)
      const x = push(r, 'origin', 'feature')
      assert.ok(refused(x) && /approved address list/.test(x.stderr), x.stderr)
      assert.ok(!x.stderr.includes(ADDR))
      assert.equal(push(r, r.bare, 'feature').status, 0)
    }
  })

  it('the installer refuses a list it cannot read and keeps the old one, and keeps it when ops has none', () => {
    const w = inForce()
    const before = readFileSync(w.list, 'utf8')
    for (const bad of [`private refuse\n${ADDR}\n`, 'private refuse\nprivate report\n', 'private refuse\npath **/x email\n', 'private refuse\nemail com\n']) {
      const x = w.setList(bad)
      assert.equal(x.status, 1, bad)
      assert.match(x.stderr, /approved address list: .*Nothing was installed/)
      assert.ok(!x.stderr.includes(ADDR))
      assert.equal(readFileSync(w.list, 'utf8'), before)
    }
    const none = w.setList(null)
    assert.equal(none.status, 0, none.stderr)
    assert.match(none.stderr, /the one installed before stays/)
    assert.equal(readFileSync(w.list, 'utf8'), before)
    assert.equal(lstatSync(w.list).mode & 0o777, 0o600)
    rmSync(w.list)
    const lost = w.setList(null)
    assert.equal(lost.status, 1, 'a lost list was called one never installed')
    assert.match(lost.stderr, /is gone.*every push to a private repository is refused/)
  })

  it('the installer takes the old refused list away, unless it holds an entry', () => {
    const w = inForce()
    const old = join(w.hooks, 'private-addresses.txt')
    writeFileSync(old, '# only a comment\n')
    writeFileSync(join(w.hooks, 'audit-root'), '/x\n')
    assert.equal(w.setList(REFUSE).status, 0)
    assert.ok(!existsSync(old) && !existsSync(join(w.hooks, 'audit-root')))
    writeFileSync(old, 'an entry\n')
    assert.match(w.setList(REFUSE).stderr, /it holds entries, so it was left there/)
    assert.ok(existsSync(old))
  })

  it('passes a first push to an empty private repository, and refuses one whose history holds it', () => {
    const w = inForce()
    const r = repo(w, { slug: PRIVATE })
    ok(r.bare, w, 'update-ref', '-d', 'refs/heads/main')
    const x = push(r, 'origin', 'feature')
    assert.equal(x.status, 0, x.stderr)
    ok(r.bare, w, 'update-ref', '-d', 'refs/heads/feature')
    commit(r.dir, w, { 'a.md': ADDR })
    commit(r.dir, w, { 'a.md': null })
    assert.ok(refused(push(r, 'origin', 'feature')))
  })

  it('on a private remote it checks nothing else, and passes a line taken out or edited where it stands', () => {
    const w = inForce()
    const r = repo(w, { slug: PRIVATE, baseFiles: { 'old.md': `${ADDR}\nkeep\n`, 'policy.txt': `login ${ADDR} a\n` }, outgoing: { 'a.md': `${IP}\n`, 'old.md': 'keep\n', 'policy.txt': `login ${ADDR} b\n` } })
    const x = push(r, 'origin', 'feature')
    assert.equal(x.status, 0, x.stderr)
    commit(r.dir, w, { 'copy.txt': `login ${ADDR} b\n` })
    const y = push(r, 'origin', 'feature')
    assert.ok(refused(y) && /In a line that held it before/.test(y.stderr), y.stderr)
  })

  it('a remote named like a command is a push, and the retired commands are gone', () => {
    const w = inForce()
    const script = join(w.hooks, 'public-push-guard.mjs')
    const r = repo(w, { slug: PRIVATE, outgoing: { 'a.md': `${ADDR}\n` } })
    const x = spawnSync(process.execPath, [script, '--refresh', `https://github.com/${PRIVATE}.git`], { cwd: r.dir, input: `refs/heads/feature ${ok(r.dir, w, 'rev-parse', 'HEAD').trim()} refs/heads/feature ${zero}\n`, encoding: 'utf8', env: envOf(w) })
    assert.ok(refused(x), x.stderr)
    for (const flag of ['--add-address', '--none-listed', '--reset']) assert.match(spawnSync(process.execPath, [script, flag], { input: '', encoding: 'utf8', env: envOf(w) }).stderr, /no such command/)
  })
})
