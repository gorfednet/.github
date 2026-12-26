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
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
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

describe('pre-push: a public remote is read, and a private one is never refused', () => {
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

  it('refuses a tagger line that holds a host name, and passes one at a domain that shares a private name', () => {
    const r = repo(world())
    ok(r.dir, r.w, '-c', `user.email=t@${TAIL}`, 'tag', '-a', 'v5', '-m', 'clean')
    const x = push(r, 'origin', 'v5')
    assert.ok(refused(x) && /tagger line of tag v5/.test(x.stderr), x.stderr)
    assert.ok(!x.stderr.includes(TAIL))
    const d = repo(dottedWorld())
    // A word reading would find the dotted name here, so this fails if private names are ever read in the tagger line.
    ok(d.dir, d.w, '-c', `user.email=me@${DOTTED}`, 'tag', '-a', 'v6', '-m', 'clean')
    assert.equal(push(d, 'origin', 'v6').status, 0, 'a domain that is a private name')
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


describe('pre-push: an address on the private list, in no repository at all (plan row 1.502)', () => {
  const HIDDEN = 'quiet.person' + '@' + 'example.com' // invented
  const listFile = (w) => join(w.hooks, 'private-addresses.txt')
  const add = (w, input) => spawnSync(process.execPath, [join(w.hooks, 'public-push-guard.mjs'), '--add-address'], { input, encoding: 'utf8', env: envOf(w) })
  const listed = () => {
    const w = world()
    const r = add(w, `${HIDDEN}\n`)
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /^Added\. The list holds 1\.\n/)
    return w
  }
  const quiet = (w, text) => {
    const secrets = [HIDDEN, ...readFileSync(listFile(w), 'utf8').split(/[\s:]+/).filter((t) => /^[0-9a-f]{32,}$/.test(t))]
    for (const s of secrets) assert.ok(!text.includes(s), 'the address or its hash was printed')
  }

  it('the list holds no address, only its owner reads it, and a reinstall keeps it', () => {
    const w = listed()
    const text = readFileSync(listFile(w), 'utf8')
    assert.ok(!text.includes(HIDDEN))
    assert.equal(lstatSync(listFile(w)).mode & 0o777, 0o600)
    reinstall(w)
    assert.equal(readFileSync(listFile(w), 'utf8'), text)
    assert.match(add(w, HIDDEN.toUpperCase()).stdout, /^Already listed\. The list holds 1\.\n/)
    for (const bad of ['', 'nobody', `${HIDDEN} ${HIDDEN}`]) assert.equal(add(w, bad).status, 1, bad)
    assert.equal(readFileSync(listFile(w), 'utf8'), text)
  })

  for (const [kind, slug] of [['public', PUBLIC], ['private', PRIVATE]]) {
    const more = (w, name) => {
      if (kind === 'private') writeFileSync(join(w.hooks, 'private-repos.txt'), `${readFileSync(join(w.hooks, 'private-repos.txt'), 'utf8').trim()}\n${slug}-${name}\n`)
      return `${slug}-${name}`
    }

    it(`refuses it on a ${kind} remote, passes a near miss, and passes the same push once the entry is gone`, () => {
      const w = listed()
      const r = repo(w, { slug, outgoing: { 'a.md': `mailto:${HIDDEN}\n` } })
      const x = push(r, 'origin', 'feature')
      assert.ok(refused(x), x.stderr)
      assert.ok(!remoteHas(r, 'refs/heads/feature'))
      quiet(w, x.stderr)
      const near = repo(w, { slug: more(w, 'near'), outgoing: { 'a.md': `mailto:x${HIDDEN} ${HIDDEN.replace('.com', '.org')}\n` } })
      const n = push(near, 'origin', 'feature')
      assert.equal(n.status, 0, n.stderr)
      writeFileSync(listFile(w), '')
      const lost = push(r, 'origin', 'feature')
      assert.ok(refused(lost) && /has lost its addresses/.test(lost.stderr), lost.stderr)
      rmSync(join(w.hooks, 'private-addresses.filled'))
      const y = push(r, 'origin', 'feature')
      assert.equal(y.status, 0, y.stderr)
      assert.match(y.stderr, /note: the private address list .* holds no address/)
    })

    it(`reads messages, authors, refs, tags, paths and undone commits on a ${kind} remote`, () => {
      const cases = {
        message: (r) => commit(r.dir, r.w, { 'b.md': 'b\n' }, `work\n\n- ${HIDDEN}`),
        author: (r) => ok(r.dir, r.w, 'commit', '-q', '--allow-empty', '-m', 'x', `--author=Q <${HIDDEN}>`),
        path: (r) => commit(r.dir, r.w, { [`mail/${HIDDEN}.json`]: '' }),
        undone: (r) => { commit(r.dir, r.w, { 'c.md': HIDDEN }); commit(r.dir, r.w, { 'c.md': null }) },
        'utf-16': (r) => commit(r.dir, r.w, { '.gitattributes': '*.json -diff\n', 'm.json': Buffer.from(`\n${HIDDEN}\n`, 'utf16le') }),
        'other-remote': (r) => { commit(r.dir, r.w, { 'd.md': HIDDEN }); ok(r.dir, r.w, 'update-ref', 'refs/remotes/old/main', 'HEAD'); ok(r.dir, r.w, 'update-ref', 'refs/remotes/origin/x', 'HEAD') },
        tag: (r) => ok(r.dir, r.w, 'tag', '-a', 'v1', '-m', `by ${HIDDEN}`),
        ref: (r) => ok(r.dir, r.w, 'branch', `for/${HIDDEN}`),
      }
      const w = listed()
      for (const [name, plant] of Object.entries(cases)) {
        const r = repo(w, { slug: more(w, name) })
        plant(r)
        const x = push(r, 'origin', name === 'tag' ? 'v1' : name === 'ref' ? `for/${HIDDEN}` : 'feature')
        assert.ok(refused(x), `${name}: ${x.stderr}`)
        quiet(w, x.stderr)
      }
    })
  }

  it('passes a first push to an empty private repository, and refuses one whose history holds it', () => {
    const w = listed()
    const r = repo(w, { slug: PRIVATE })
    ok(r.bare, w, 'update-ref', '-d', 'refs/heads/main')
    assert.equal(push(r, 'origin', 'feature').status, 0)
    ok(r.bare, w, 'update-ref', '-d', 'refs/heads/feature')
    commit(r.dir, w, { 'a.md': HIDDEN })
    commit(r.dir, w, { 'a.md': null })
    assert.ok(refused(push(r, 'origin', 'feature')))
  })

  it('on a private remote it checks nothing else, lets a line be taken out, and reads what a merge wrote', () => {
    const w = listed()
    const r = repo(w, { slug: PRIVATE, baseFiles: { 'old.md': `${HIDDEN}\nkeep\n` }, outgoing: { 'a.md': `${IP}\n`, 'old.md': 'keep\n' } })
    const x = push(r, 'origin', 'feature')
    assert.equal(x.status, 0, x.stderr)
    ok(r.dir, w, 'checkout', '-q', '-b', 'side', 'main')
    commit(r.dir, w, { 'side.md': 's\n' })
    ok(r.dir, w, 'merge', '-q', '--no-commit', 'feature')
    writeFileSync(join(r.dir, 'side.md'), `${HIDDEN}\n`)
    ok(r.dir, w, 'commit', '-q', '-a', '-m', 'merge')
    assert.ok(refused(push(r, 'origin', 'side')))
  })

  it('installed, a missing or broken list refuses every push; run from a checkout, a missing one is a notice', () => {
    for (const slug of [PUBLIC, PRIVATE]) {
      for (const wreck of [(w) => rmSync(listFile(w)), (w) => writeFileSync(listFile(w), `${HIDDEN}\n`), (w) => chmodSync(listFile(w), 0)]) {
        const w = listed()
        const r = repo(w, { slug })
        wreck(w)
        const x = push(r, 'origin', 'feature')
        assert.ok(refused(x) && /private address list/.test(x.stderr), x.stderr)
        assert.ok(!x.stderr.includes(HIDDEN))
      }
    }
    const w = world()
    const r = repo(w)
    rmSync(join(w.hooks, 'node-path'))
    rmSync(listFile(w))
    assert.equal(add(w, HIDDEN).status, 1)
    assert.ok(!existsSync(listFile(w)), 'a checkout copy wrote a list into its own tree')
    const x = spawnSync(process.execPath, [join(w.hooks, 'public-push-guard.mjs'), 'origin', `https://github.com/${PUBLIC}.git`], { cwd: r.dir, input: `refs/heads/feature ${ok(r.dir, w, 'rev-parse', 'HEAD').trim()} refs/heads/feature ${'0'.repeat(40)}\n`, encoding: 'utf8', env: envOf(w) })
    assert.equal(x.status, 0, x.stderr)
    assert.match(x.stderr, /^public-push-guard: note: no private address list/m)
  })
})

describe('the private address list: what may go on it, and how it is emptied (plan row 1.633)', () => {
  const HIDDEN = 'quiet.person' + '@' + 'example.com' // invented, as are the rest
  const SIGNER = 'some.dev' + '@' + 'example.com'
  const listFile = (w) => join(w.hooks, 'private-addresses.txt')
  const filled = (w) => join(w.hooks, 'private-addresses.filled')
  const MARKER = /^# none-listed/m
  const tool = (w, args, input = '', env = {}) => spawnSync(process.execPath, [join(w.hooks, 'public-push-guard.mjs'), ...args], { input, cwd: w.dir, encoding: 'utf8', env: { ...envOf(w), AUDIT_ROOT: w.dir, ...env } })
  const add = (w, address, env) => tool(w, ['--add-address'], address, env)
  const state = (w) => [listFile(w), filled(w)].map((f) => (existsSync(f) ? readFileSync(f, 'utf8') : null))
  const setGlobal = (w, key, value) => ok(w.dir, w, 'config', '--global', key, value)
  const entries = (w) => readFileSync(listFile(w), 'utf8').split('\n').filter((l) => l && !l.startsWith('#')).length
  /** A push of one new clean commit, from one clone per repository name (a second would share the fake URL). */
  const pushes = (w, slug = PUBLIC) => {
    w.clones ??= {}
    const r = (w.clones[slug] ??= repo(w, { slug }))
    commit(r.dir, w, { 'a.md': `${(seq += 1)}\n` })
    return push(r, 'origin', 'feature')
  }

  /** One commit whose committer alone is the signer. */
  const commitOnly = (r) => {
    const x = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-q', '--allow-empty', '-m', 'x'], { cwd: r.dir, encoding: 'utf8', env: { ...envOf(r.w), GIT_COMMITTER_EMAIL: SIGNER } })
    assert.equal(x.status, 0, x.stderr)
    assert.equal(ok(r.dir, r.w, 'log', '-1', '--format=%ae %ce').trim(), `t@example.test ${SIGNER}`)
  }

  const signedBy = {
    'the global git config': (w) => setGlobal(w, 'user.email', SIGNER),
    'the global git config, in another case': (w) => setGlobal(w, 'user.email', SIGNER.toUpperCase()),
    'the global git config, with a +tag the list would match': (w) => setGlobal(w, 'user.email', SIGNER.replace('@', '+git@')),
    'a global author.email': (w) => setGlobal(w, 'author.email', SIGNER),
    "a clone's own config": (w) => ok(repo(w).dir, w, 'config', 'user.email', SIGNER),
    'a global committer.email': (w) => setGlobal(w, 'committer.email', SIGNER),
    'a file the global git config includes': (w) => {
      writeFileSync(join(w.dir, 'more'), `[user]\n\temail = ${SIGNER}\n`)
      setGlobal(w, 'include.path', join(w.dir, 'more'))
    },
    'an author on the default branch': (w) => {
      const r = repo(w)
      ok(r.dir, w, 'checkout', '-q', 'main')
      ok(r.dir, w, 'commit', '-q', '--allow-empty', '-m', 'x', `--author=Q <${SIGNER}>`)
      ok(r.dir, w, '-c', 'core.hooksPath=/dev/null', 'push', '-q', 'origin', 'main')
    },
    'a committer on a default branch that is not main': (w) => {
      const r = repo(w)
      commitOnly(r)
      ok(r.dir, w, 'update-ref', 'refs/remotes/origin/trunk', 'HEAD')
      ok(r.dir, w, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk')
    },
    'a committer on master, while origin/HEAD still names an older branch': (w) => {
      const r = repo(w)
      ok(r.dir, w, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
      commitOnly(r)
      ok(r.dir, w, 'update-ref', 'refs/remotes/origin/master', 'HEAD')
    },
  }
  for (const [where, sign] of Object.entries(signedBy)) {
    it(`--add-address refuses the address that signs commits, from ${where}, and saves nothing`, () => {
      const w = world()
      sign(w)
      const before = state(w)
      const r = add(w, SIGNER)
      assert.equal(r.status, 1, r.stdout)
      assert.match(r.stderr, /that address signs commits here, or has on a default branch, .* Nothing was added/)
      assert.match(r.stderr, /The list is for an address that may appear in no repository, never the one that signs commits/)
      assert.ok(!`${r.stdout}${r.stderr}`.toLowerCase().includes(SIGNER.split('@')[0]), 'the address was printed')
      assert.deepEqual(state(w), before)
      // The near miss: another address at the same domain.
      const near = add(w, HIDDEN)
      assert.equal(near.status, 0, near.stderr)
      assert.match(near.stdout, /^Added\. The list holds 1\.\nThe list is for an address that may appear in no repository/)
      assert.ok(!near.stdout.includes(HIDDEN))
    })
  }

  it('an address on a side branch only is not one that signs commits, and one listed before is named with the way out', () => {
    const w = world()
    ok(repo(w).dir, w, 'commit', '-q', '--allow-empty', '-m', 'x', `--author=Q <${SIGNER}>`)
    assert.equal(add(w, SIGNER).status, 0)
    setGlobal(w, 'user.email', SIGNER)
    const before = state(w)
    const r = add(w, SIGNER)
    assert.equal(r.status, 1)
    assert.match(r.stderr, /It is on the list already: node .*public-push-guard\.mjs --reset/)
    assert.deepEqual(state(w), before)
  })

  it('reads a clone and its worktrees once, and counts the clones it could not read', () => {
    const w = world()
    const r = repo(w)
    ok(r.dir, w, 'worktree', 'add', '-q', join(w.dir, 'tree'), 'main')
    const root = join(w.dir, 'clones')
    mkdirSync(root)
    ok(r.dir, w, 'worktree', 'add', '-q', join(root, 'one'), '-b', 'one')
    ok(r.dir, w, 'worktree', 'add', '-q', join(root, 'two'), '-b', 'two')
    mkdirSync(join(root, 'plain-folder'))
    const all = add(w, HIDDEN, { AUDIT_ROOT: root })
    assert.equal(all.status, 0, all.stderr)
    assert.match(all.stdout, /and 1 clone under .*clones\.$/m)
    assert.doesNotMatch(all.stdout, /could not be read/)
    mkdirSync(join(root, 'no-origin'))
    ok(join(root, 'no-origin'), w, 'init', '-q')
    mkdirSync(join(root, 'broken'))
    writeFileSync(join(root, 'broken', '.git'), 'gitdir: /nowhere\n')
    const some = add(w, `other.${HIDDEN}`, { AUDIT_ROOT: root })
    assert.equal(some.status, 0, some.stderr)
    assert.match(some.stdout, /and 3 clones under .*clones\. 2 of them could not be read in full/)
    writeFileSync(w.cfg, '[broken\n')
    const cannot = add(w, `third.${HIDDEN}`, { AUDIT_ROOT: root })
    assert.equal(cannot.status, 1)
    assert.match(cannot.stderr, /could not read the global git config/)
  })

  it('two worktrees of one clone with no origin are one clone it could not read, and a missing folder is said', () => {
    const w = world()
    const r = repo(w)
    const root = join(w.dir, 'clones')
    mkdirSync(root)
    for (const name of ['one', 'two']) ok(r.dir, w, 'worktree', 'add', '-q', join(root, name), '-b', name)
    ok(r.dir, w, 'remote', 'remove', 'origin')
    assert.match(add(w, HIDDEN, { AUDIT_ROOT: root }).stdout, /and 1 clone under .*clones\. 1 of them could not be read in full/)
    const none = add(w, HIDDEN, { AUDIT_ROOT: join(w.dir, 'nowhere') })
    assert.equal(none.status, 0, none.stderr)
    assert.match(none.stdout, /the global git config only: .*nowhere can't be read \(ENOENT\)/)
  })

  it('reads the environment, not the repository GIT_DIR names, and the folder the installer ran with', () => {
    const w = world()
    for (const k of ['GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_EMAIL']) assert.equal(add(w, SIGNER, { [k]: SIGNER }).status, 1, k)
    const r = repo(w)
    const other = repo(w, { slug: PRIVATE })
    ok(r.dir, w, 'config', 'user.email', SIGNER)
    assert.equal(add(w, SIGNER, { GIT_DIR: join(other.dir, '.git') }).status, 1)
    // The root on record is an empty folder, then the world's own.
    assert.equal(add(w, SIGNER, { AUDIT_ROOT: undefined }).status, 0)
    assert.equal(tool(w, ['--reset']).status, 0)
    reinstall(w)
    const x = add(w, SIGNER, { AUDIT_ROOT: undefined })
    assert.equal(x.status, 1, x.stdout)
  })

  it('a command mistyped or given an argument fails and changes nothing', () => {
    const w = world()
    assert.equal(add(w, HIDDEN).status, 0)
    const before = state(w)
    for (const [args, says] of [[['--none-listd'], /no such command/], [['--reset', 'now'], /--reset takes no argument/], [['--add-address', SIGNER], /--add-address takes no argument/]]) {
      const r = tool(w, args)
      assert.equal(r.status, 1, args[0])
      assert.match(r.stderr, says)
      assert.ok(!r.stderr.includes(SIGNER))
      assert.deepEqual(state(w), before)
    }
  })

  it('a refusal on a public remote says what the list is for', () => {
    const w = world()
    assert.equal(add(w, HIDDEN).status, 0)
    const x = push(repo(w, { outgoing: { 'a.md': `${HIDDEN}\n` } }), 'origin', 'feature')
    assert.ok(refused(x) && /never the one that signs commits/.test(x.stderr), x.stderr)
  })

  it('a remote named like a command is a push, not a command', () => {
    const w = world()
    assert.equal(add(w, HIDDEN).status, 0)
    const r = repo(w, { slug: PRIVATE, outgoing: { 'a.md': `${HIDDEN}\n` } })
    const before = state(w)
    for (const flag of ['--reset', '--none-listed', '--add-address', '--refresh']) {
      const x = spawnSync(process.execPath, [join(w.hooks, 'public-push-guard.mjs'), flag, `https://github.com/${PRIVATE}.git`], { cwd: r.dir, input: `refs/heads/feature ${ok(r.dir, w, 'rev-parse', 'HEAD').trim()} refs/heads/feature ${'0'.repeat(40)}\n`, encoding: 'utf8', env: envOf(w) })
      assert.ok(refused(x) && /holds a mail address on the private list/.test(x.stderr), `${flag}: ${x.stdout}${x.stderr}`)
      assert.match(x.stderr, /never the one that signs commits/)
      assert.deepEqual(state(w), before)
    }
  })

  it('--none-listed: a push then prints nothing, and adding an address takes the marker away', () => {
    const w = world()
    for (const slug of [PUBLIC, PRIVATE]) assert.match(pushes(w, slug).stderr, /note: the private address list .* --none-listed/)
    const r = tool(w, ['--none-listed'])
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /0 dropped/)
    assert.doesNotMatch(r.stdout, /It held addresses before/)
    assert.match(readFileSync(listFile(w), 'utf8'), MARKER)
    assert.equal(lstatSync(listFile(w)).mode & 0o777, 0o600)
    for (const slug of [PUBLIC, PRIVATE]) {
      const x = pushes(w, slug)
      assert.equal(x.status, 0, x.stderr)
      assert.doesNotMatch(x.stderr, /public-push-guard/)
    }
    reinstall(w)
    assert.match(readFileSync(listFile(w), 'utf8'), MARKER, 'a reinstall took the marker')
    assert.equal(add(w, HIDDEN).status, 0)
    assert.doesNotMatch(readFileSync(listFile(w), 'utf8'), MARKER)
    assert.equal(entries(w), 1)
    assert.equal(lstatSync(filled(w)).mode & 0o777, 0o600)
    // The same list emptied by hand has lost its entries, and the marker can't excuse that.
    for (const text of ['', '# none-listed: no address belongs on this list\n']) {
      writeFileSync(listFile(w), text)
      const lost = pushes(w)
      assert.ok(refused(lost) && /has lost its addresses/.test(lost.stderr), lost.stderr)
    }
  })

  for (const [flag, marked] of [['--none-listed', true], ['--reset', false]]) {
    it(`${flag} empties a full, broken, unreadable or missing list, says how many went, and pushes pass again`, () => {
      const was = {
        full: [() => {}, /2 dropped/],
        broken: [(w) => writeFileSync(listFile(w), 'not an entry\n'), /1 dropped/],
        unreadable: [(w) => chmodSync(listFile(w), 0), /could not be read \(EACCES\), so what it held is not counted/],
        missing: [(w) => rmSync(listFile(w)), /0 dropped, there was no list/],
      }
      for (const [name, [wreck, says]] of Object.entries(was)) {
        const w = world()
        assert.equal(add(w, HIDDEN).status, 0)
        assert.equal(add(w, `other.${HIDDEN}`).status, 0)
        wreck(w)
        if (name !== 'full') assert.ok(refused(pushes(w)), name)
        const r = tool(w, [flag])
        assert.equal(r.status, 0, `${name}: ${r.stderr}`)
        assert.match(r.stdout, says)
        assert.match(r.stdout, /It held addresses before\. No push is checked for them now/)
        assert.equal(entries(w), 0)
        assert.equal(MARKER.test(readFileSync(listFile(w), 'utf8')), marked)
        assert.equal(lstatSync(listFile(w)).mode & 0o777, 0o600)
        assert.ok(!existsSync(filled(w)))
        const x = pushes(w)
        assert.equal(x.status, 0, `${name}: ${x.stderr}`)
        assert.equal((x.stderr.match(/public-push-guard: note:/g) ?? []).length, marked ? 0 : 1, x.stderr)
        assert.deepEqual(readdirSync(w.hooks).filter((f) => f.endsWith('.tmp')), [])
      }
    })
  }

  it('from a checkout neither command writes a list into its tree', () => {
    const w = world()
    rmSync(join(w.hooks, 'node-path'))
    rmSync(listFile(w))
    for (const flag of ['--none-listed', '--reset']) assert.equal(tool(w, [flag]).status, 1)
    assert.ok(!existsSync(listFile(w)))
  })
})
