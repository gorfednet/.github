/**
 * Deploying a merge commit from the bot's own workspace.
 *
 * The workspace is never the owner's clone. It is a separate checkout, forced
 * to the exact merge commit and cleaned of everything untracked, so whatever a
 * previous deploy wrote into it (a rewritten deploy-marker.txt, generated route
 * directories, a dist/) cannot leak into the next one.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseEnvValues, tail } from './redact.mjs'
import { besideWhat } from './gate-turn.mjs'
import { succeeded } from './runner.mjs'

/** `server/` matches anything under server; `a/b.txt` matches that file (or a directory of that name). */
export function pathMatches(file, pattern) {
  if (pattern.endsWith('/')) return file.startsWith(pattern)
  return file === pattern || file.startsWith(`${pattern}/`)
}

/** Git's `-z` output: NUL-terminated paths, never C-quoted, so a non-ASCII, quote or backslash path matches as written. */
export const splitNul = (out) => out.split('\0').filter(Boolean)

export const matchingFiles = (changed, patterns) => changed.filter((f) => patterns.some((p) => pathMatches(f, p)))

/**
 * A Dockerfile, Containerfile, compose file or swarm stack file by name (plan row 1.178): `Dockerfile`, `api.Dockerfile`,
 * `Dockerfile.dev`, `Dockerfile-api`, `Dockerfile_prod`, `Dockerfile.txt`, `Containerfile`, `docker-compose.yml`,
 * `docker_compose.yml`, `compose.prod.yaml`, `dev.compose.yml`, `stack.yml`. Narrow on purpose: a doc or source file that
 * only mentions one (`Dockerfile.md`, `docs/compose.md`, `container.ts`, `composer.yml`) is no deploy file.
 */
export const isImageOrComposeFile = (path) => {
  if (path.startsWith('.github/')) return false
  const base = path.split('/').pop()
  // By basename. An image file starts with Dockerfile or Containerfile and then ends or runs on in any `.`, `-` or `_`
  // segments (`Dockerfile.prod.arm64`, `Dockerfile.base-image`), or ends in `.Dockerfile` (`api.Dockerfile`, with an
  // optional suffix). build_dockerfile.py, test_dockerfile.py and dockerfile_test.go never start that way. A doc
  // extension rules a name out (`Dockerfile.md`). A source or script extension does too, unless the name starts with a
  // capital `Dockerfile` or `Containerfile` (plan row 1.182): `Dockerfile.go` and `Dockerfile.sh` are images named by
  // language, `dockerfile.sh` and `lint-dockerfile.py` are scripts. A false pause is cheap (`notDeployFiles` clears it).
  const doc = /\.md$/i.test(base)
  const code = /\.(?:ts|tsx|js|mjs|cjs|json|py|sh|go|rb|rs|java)$/i.test(base)
  const capital = /^(?:Dockerfile|Containerfile)/.test(base)
  const image = /^(?:Dockerfile|Containerfile)(?:[._-][^/]*)?$/i.test(base) || /^[^/]+\.(?:Dockerfile|Containerfile)(?:[._-][^/]*)?$/i.test(base)
  // Compose and stack files may end in a template extension (`compose.yml.j2`, `stack.yml.tmpl`).
  const tmpl = '(?:\\.(?:j2|jinja2?|tmpl|tpl|template))?'
  const compose = new RegExp(`^(?:[^/]*[._-])?compose(?:[._-][^/]*)?\\.ya?ml${tmpl}$`, 'i').test(base)
  const stack = new RegExp(`^(?:docker-stack(?:[._-][^/]*)?|(?:[^/]*[._-])?stack(?:[._-][^/]*)?)\\.ya?ml${tmpl}$`, 'i').test(base)
  // Files that change what an image holds without being one: the build context filter and the bake file.
  const buildInput = /^[^/]*\.dockerignore$/i.test(base) || /^docker-bake(?:[._-][^/]*)?\.(?:hcl|json)$/i.test(base)
  return (image && !doc && (!code || capital)) || compose || stack || buildInput
}

/**
 * Does the literal `pausedIfChanged` list still match the repository (plan row 1.173)? A version-file row lists its
 * Dockerfiles and compose files by name, never a prefix, because a new one has to be a decision. So every such file
 * in the tree must be matched by an entry, and every entry must name something in the tree (a renamed or mistyped
 * entry would match nothing and never pause).
 * `notDeployFiles` (plan row 1.182) names the files that look like deploy files and are not: they need no entry, and an entry that
 * matches nothing is dead too.
 * @returns {{unlisted: string[], dead: string[], deadNot: string[]}}
 */
export function pausedPathsDrift(paths, pausedIfChanged, notDeployFiles = []) {
  return {
    unlisted: paths.filter((f) => isImageOrComposeFile(f) && !pausedIfChanged.some((p) => pathMatches(f, p)) && !notDeployFiles.includes(f)).sort(),
    dead: pausedIfChanged.filter((p) => !paths.some((f) => pathMatches(f, p))),
    deadNot: notDeployFiles.filter((p) => !paths.includes(p)),
  }
}

/**
 * The files in `changed` that pause a deploy (plan row 1.175): those `pausedIfChanged` lists, plus, on a version-file
 * row (`release.parts` 4, whose list is a literal Dockerfile and compose list), any Dockerfile or compose file the list
 * does not name. A new one added after the flip would otherwise deploy unpaused until someone ran `--check-paused-paths`
 * by hand; here it pauses at merge time and the list gets a decision.
 */
export function pausingFiles(repo, changed) {
  const listed = matchingFiles(changed, repo.pausedIfChanged ?? [])
  if (repo.release?.parts !== 4 || !repo.pausedIfChanged?.length) return listed
  const known = repo.notDeployFiles ?? []
  return [...listed, ...changed.filter((f) => isImageOrComposeFile(f) && !listed.includes(f) && !known.includes(f))]
}

/**
 * Why each of `paused` pauses, for the notice (plan row 1.178): a file the list names is "pausedIfChanged"; an image or
 * compose file it does not name needs an entry, so the text says that instead of pointing at a list that lacks it.
 */
export function pauseReason(repo, paused) {
  const unlisted = paused.filter((f) => matchingFiles([f], repo.pausedIfChanged ?? []).length === 0)
  if (unlisted.length === 0) return 'pausedIfChanged'
  const need = `${unlisted.slice(0, 5).join(', ')}${unlisted.length > 5 ? ` and ${unlisted.length - 5} more` : ''} not in pausedIfChanged: the list needs an entry, or notDeployFiles if it deploys nothing`
  return unlisted.length === paused.length ? need : `pausedIfChanged; ${need}`
}

export function selectSteps(steps, changed) {
  return steps.filter((s) => !s.onlyIfChanged || matchingFiles(changed, s.onlyIfChanged).length > 0)
}

export const realFs = {
  exists: (p) => existsSync(p),
  read: (p) => readFileSync(p, 'utf8'),
  append: (p, text) => {
    mkdirSync(dirname(p), { recursive: true })
    appendFileSync(p, text)
  },
  remove: (p) => rmSync(p, { force: true }),
}

/** A per-deploy log file. Everything written is redacted first. */
export class DeployLog {
  constructor(path, redactor, fsx = realFs) {
    this.path = path
    this.redactor = redactor
    this.fsx = fsx
    this.text = ''
  }

  write(text) {
    const clean = this.redactor.apply(text)
    this.text += clean
    this.fsx.append(this.path, clean)
  }

  tail(opts) {
    return tail(this.text.trimEnd(), opts)
  }
}

class StepFailed extends Error {
  constructor(label, result) {
    const how = result.timedOut ? 'timed out' : result.error ? `could not start (${result.error})` : `exited ${result.code}`
    super(`${label} ${how}`)
    this.label = label
    this.result = result
  }
}

function gitEnv(ctx) {
  // The token reaches git through the environment, never argv (visible in ps)
  // and never .git/config (kept on disk).
  return {
    ...ctx.baseEnv,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${ctx.gitAuth}`,
  }
}

async function exec(ctx, log, { label, kind, cmd, args = [], cwd, env, timeoutMs }) {
  log.write(`\n$ ${[cmd, ...args].join(' ')}${cwd ? `   (in ${cwd})` : ''}\n`)
  const result = await ctx.runner.run({ kind, cmd, args, cwd, env: env ?? ctx.baseEnv, timeoutMs: timeoutMs ?? 10 * 60 * 1000 })
  // `-z` git output is NUL-separated: a NUL in the log would reach comment bodies. The returned stdout stays raw.
  const out = result.stdout?.replaceAll('\0', '\n')
  if (out) log.write(out.endsWith('\n') ? out : `${out}\n`)
  if (result.stderr) log.write(result.stderr.endsWith('\n') ? result.stderr : `${result.stderr}\n`)
  if (result.timedOut) log.write(`[ship-bot] ${label}: timed out after ${Math.round((timeoutMs ?? 0) / 60000)} min\n`)
  else if (!succeeded(result)) log.write(`[ship-bot] ${label}: exit ${result.code}${result.error ? ` (${result.error})` : ''}\n`)
  return result
}

async function mustExec(ctx, log, command) {
  const result = await exec(ctx, log, command)
  if (!succeeded(result)) throw new StepFailed(command.label, result)
  return result
}

const git = (ctx, log, path, label, args, timeoutMs = 5 * 60 * 1000) =>
  mustExec(ctx, log, { label, kind: 'workspace', cmd: 'git', args: ['-C', path, ...args], env: gitEnv(ctx), timeoutMs })

/** Clone if needed, then force the checkout to `ref` and remove everything untracked. */
async function syncCheckout(ctx, log, { path, cloneUrl, ref, preserve = [], expectSha }) {
  if (!ctx.fsx.exists(join(path, '.git'))) {
    await mustExec(ctx, log, { label: `create ${dirname(path)}`, kind: 'workspace', cmd: 'mkdir', args: ['-p', dirname(path)] })
    await mustExec(ctx, log, {
      label: `clone into ${path}`,
      kind: 'workspace',
      cmd: 'git',
      args: ['clone', '--no-checkout', cloneUrl, path],
      env: gitEnv(ctx),
      timeoutMs: 15 * 60 * 1000,
    })
  }
  await git(ctx, log, path, `fetch in ${path}`, ['fetch', '--prune', '--no-tags', 'origin'], 15 * 60 * 1000)
  await git(ctx, log, path, `check out ${ref}`, ['checkout', '--force', '--detach', ref])
  await git(ctx, log, path, `clean ${path}`, ['clean', '-ffdx', ...preserve.flatMap((p) => ['-e', p])])
  if (expectSha) {
    const head = await git(ctx, log, path, 'read HEAD', ['rev-parse', 'HEAD'])
    if (head.stdout.trim() !== expectSha) {
      throw new StepFailed(`workspace is at ${head.stdout.trim() || '(nothing)'}, not ${expectSha}`, { code: 1 })
    }
  }
}

// Programs that cannot run without the repository's node_modules.
const NODE_TOOLS = new Set(['npm', 'npx', 'pnpm', 'yarn', 'vite'])
const NODE_TOOL_IN_SHELL = /(^|[\s;&|(])(npm|npx|pnpm|yarn|vite)\s/

/** The source clone's package.json declares packages, so a `make` target there is assumed to need them. */
function declaresPackages(dir, fsx) {
  const p = join(dir, 'package.json')
  if (!fsx.exists(p)) return false
  try {
    const pkg = JSON.parse(fsx.read(p))
    return ['dependencies', 'devDependencies', 'optionalDependencies'].some((k) => Object.keys(pkg[k] ?? {}).length > 0)
  } catch {
    return true // an unreadable package.json is not evidence that nothing is needed
  }
}

function needsNodeModules(step, packages) {
  const [program, ...args] = step.command
  const name = program.split('/').at(-1)
  if (NODE_TOOLS.has(name)) return true
  if ((name === 'sh' || name === 'bash') && args[0] === '-c') return NODE_TOOL_IN_SHELL.test(` ${args[1] ?? ''} `)
  return name === 'make' && packages
}

// A setup step that installs: npm ci and its kin, or a make target (papers' and
// heuristics' `make verify` start with npm ci; the Makefile owns the install).
const program = (step) => step.command[0].split('/').at(-1)
const VALUE_FLAGS = new Set(['--prefix', '-C', '--dir', '--cwd'])
// The subcommand after any flags (`npm --prefix app ci` is `ci`).
function subcommand(args) {
  for (let i = 0; i < args.length; i++) {
    if (VALUE_FLAGS.has(args[i])) i++
    else if (!args[i].startsWith('-')) return args[i]
  }
  return undefined
}
function installsCommand(name, args) {
  if (name === 'make') return true
  const sub = subcommand(args)
  if (name === 'npm') return ['ci', 'clean-install', 'install', 'i'].includes(sub)
  if (name === 'pnpm') return ['install', 'i'].includes(sub)
  // A bare `yarn` installs; `yarn build` does not.
  if (name === 'yarn') return sub === undefined || sub === 'install'
  return false
}
const installs = (step) => {
  const name = program(step)
  const args = step.command.slice(1)
  // `sh -c "npm ci && npm run build"`: any command in the string that installs.
  if ((name === 'sh' || name === 'bash') && args[0] === '-c') {
    return (args[1] ?? '').split(/&&|\|\||;|\n/).some((part) => {
      const [p, ...a] = part.trim().split(/\s+/)
      return p !== undefined && installsCommand(p.split('/').at(-1), a)
    })
  }
  return installsCommand(name, args)
}
const preserves = (repo) => repo.preserve.some((p) => p.replace(/\/+$/, '') === 'node_modules')

/** What must exist before merging, so a deploy cannot fail for a reason known in advance. */
export function preflight(repo, fsx = realFs) {
  const problems = []
  for (const f of [...repo.envFiles, ...repo.copyFromSource]) {
    if (!fsx.exists(join(repo.sourceDir, f))) problems.push(`${join(repo.sourceDir, f)} does not exist`)
  }
  // The workspace is cleaned of everything untracked before every deploy and
  // every rollback, node_modules included, unless `preserve` keeps it. A row
  // whose steps need packages and whose setup installs none fails after the
  // merge, and its rollback fails the same way (gorfmusic.com 49, 12 November 2026).
  // package.json is read from the owner's clone, which is usually but not
  // always main: deployMerged checks the merge commit itself after setup.
  const packages = declaresPackages(repo.sourceDir, fsx)
  const steps = [...repo.setup, ...repo.deploy, ...(repo.rollback ?? [])]
  const needing = steps.filter((s) => needsNodeModules(s, packages)).map((s) => s.name)
  if (needing.length > 0 && !repo.setup.some(installs) && !preserves(repo)) {
    problems.push(
      `step${needing.length > 1 ? 's' : ''} ${needing.map((n) => `"${n}"`).join(', ')} need node_modules, which the workspace clean removes, and no setup step installs it: add a setup step running npm ci`,
    )
  }
  return problems
}

/** After setup, in the workspace at the merge commit: packages declared, steps that need them, and no node_modules. */
function missingNodeModules(repo, steps, fsx) {
  if (!declaresPackages(repo.workDir, fsx)) return null
  const needing = steps.filter((s) => needsNodeModules(s, true)).map((s) => s.name)
  if (needing.length === 0 || fsx.exists(join(repo.workDir, 'node_modules'))) return null
  return `the merge commit's package.json declares packages, setup left no node_modules, and step${needing.length > 1 ? 's' : ''} ${needing.map((n) => `"${n}"`).join(', ')} need them: add a setup step running npm ci`
}

/** Values from the repo's env files, for the redactor. */
export function envSecrets(repo, fsx = realFs) {
  const values = []
  for (const f of repo.envFiles) {
    const p = join(repo.sourceDir, f)
    if (fsx.exists(p)) values.push(...parseEnvValues(fsx.read(p)))
  }
  return values
}

/**
 * The Cloudflare Pages token and config that scripts/site-deploy.sh reads, for the
 * redactor: `cloudflare-pages.token` and the values of `cloudflare-pages.env` in the
 * state directory (~/.ship-bot unless the config moves it; the engine always reads
 * ~/.ship-bot). The bot never uses the token. It reads it only so that no log line,
 * comment or notification can carry it. The analytics host is masked with and
 * without its scheme. A file that cannot be read adds nothing: the engine refuses
 * such a file before it ever starts wrangler, so its content cannot reach any output.
 */
export function pagesSecrets(stateDir, fsx = realFs, files = {}) {
  const values = []
  const attempt = (path, collect) => {
    try {
      if (fsx.exists(path)) collect(fsx.read(path))
    } catch {
      // unreadable: see above
    }
  }
  attempt(files.token ?? join(stateDir, 'cloudflare-pages.token'), (text) => values.push(text.replace(/\s+/g, '')))
  attempt(files.env ?? join(stateDir, 'cloudflare-pages.env'), (text) => {
    for (const value of parseEnvValues(text)) values.push(...new Set([value, value.replace(/^https:\/\//, '')]))
  })
  return values
}

async function prepareWorkspace(ctx, log, repo, sha) {
  for (const sib of repo.siblings) {
    await syncCheckout(ctx, log, { path: sib.path, cloneUrl: sib.cloneUrl, ref: `origin/${sib.branch}` })
  }
  await syncCheckout(ctx, log, { path: repo.workDir, cloneUrl: repo.cloneUrl, ref: sha, preserve: repo.preserve, expectSha: sha })
  for (const f of [...repo.envFiles, ...repo.copyFromSource]) {
    if (f.includes('/')) {
      await mustExec(ctx, log, { label: `create ${dirname(f)}`, kind: 'workspace', cmd: 'mkdir', args: ['-p', join(repo.workDir, dirname(f))] })
    }
    await mustExec(ctx, log, { label: `copy ${f}`, kind: 'workspace', cmd: 'cp', args: ['-p', join(repo.sourceDir, f), join(repo.workDir, f)] })
  }
}

async function runSteps(ctx, log, repo, steps, kind) {
  const ran = []
  for (const step of steps) {
    const minutes = step.timeoutMinutes ?? ctx.config.defaultStepTimeoutMinutes
    log.write(`\n[ship-bot] ${kind} step "${step.name}"\n`)
    await mustExec(ctx, log, {
      label: `step "${step.name}"`,
      kind,
      cmd: step.command[0],
      args: step.command.slice(1),
      cwd: repo.workDir,
      env: { ...ctx.baseEnv, ...repo.env },
      timeoutMs: minutes * 60 * 1000,
    })
    ran.push(step.name)
  }
  return ran
}

async function rollBack(ctx, log, repo, { parent, selected, failedStep }) {
  if (repo.rollback !== null) {
    // An explicit list is the whole answer, even an empty one: the default
    // (redeploy the previous commit) is only for a row that names no list.
    // A rollback step marked onlyAfterFailureOf runs only for a failure in one of
    // those deploy steps. This is how a step that undoes a publish (switching the
    // site back a release) stays out of a failure that published nothing.
    const steps = repo.rollback.filter((s) => !s.onlyAfterFailureOf || s.onlyAfterFailureOf.includes(failedStep))
    if (steps.length === 0) {
      log.write(`\n[ship-bot] no rollback step applies to a failure in "${failedStep}"; nothing was rolled back\n`)
      return { applied: false, method: 'no rollback', ok: false, error: `no rollback step applies to a failure in "${failedStep}"` }
    }
    log.write('\n[ship-bot] rolling back with the configured rollback steps\n')
    try {
      await runSteps(ctx, log, repo, steps, 'rollback')
      return { applied: true, method: 'rollback steps', ok: true }
    } catch (cause) {
      return { applied: true, method: 'rollback steps', ok: false, error: cause.message }
    }
  }
  if (!parent) {
    log.write('\n[ship-bot] no rollback steps configured and no deploy on record to redeploy; nothing was rolled back\n')
    return { applied: false, method: 'no rollback', ok: false, error: 'no rollback steps are configured and the bot has no record of the commit that was live' }
  }
  log.write(`\n[ship-bot] no rollback steps configured; redeploying the previous commit ${parent}\n`)
  try {
    await prepareWorkspace(ctx, log, repo, parent)
    await runSteps(ctx, log, repo, repo.setup, 'rollback')
    await runSteps(ctx, log, repo, selected, 'rollback')
    return { applied: true, method: `redeploying the previous commit ${parent.slice(0, 7)}`, ok: true }
  } catch (cause) {
    return { applied: true, method: `redeploying the previous commit ${parent.slice(0, 7)}`, ok: false, error: cause.message }
  }
}

/** `git merge-base --is-ancestor`: exit 0 yes, 1 no; anything else (an unknown commit) is no. */
async function isAncestor(ctx, log, path, a, b) {
  const r = await exec(ctx, log, { label: `is ${a.slice(0, 7)} an ancestor of ${b.slice(0, 7)}`, kind: 'workspace', cmd: 'git', args: ['-C', path, 'merge-base', '--is-ancestor', a, b], env: gitEnv(ctx), timeoutMs: 60_000 })
  return succeeded(r)
}

/**
 * Tag the merge commit and push the tag, so the repository's own release gate
 * (require-release-tag.sh) sees HEAD on an exact tag. `tag -f` replaces only a
 * leftover local tag of the same name (a push that failed last time): the
 * caller has checked, against GitHub, that the tag does not exist there. The
 * push names the one tag and never forces. A tag the bot has pushed is never
 * deleted, even when the deploy that follows fails and rolls back.
 */
async function tagRelease(ctx, log, repo, mergeSha, release, onPushing = () => {}) {
  const path = repo.workDir
  if (release.pushed) {
    // A deploy that waited for its host pushed this tag before the wait. A second push would be a new tag object, which GitHub refuses.
    log.write(`\n[ship-bot] ${release.tag} was pushed before the wait; reading it back\n`)
    await git(ctx, log, path, `fetch ${release.tag}`, ['fetch', '--no-tags', 'origin', `+refs/tags/${release.tag}:refs/tags/${release.tag}`])
    await git(ctx, log, path, `${release.tag} is on HEAD`, ['describe', '--tags', '--exact-match', 'HEAD'])
    return
  }
  log.write(`\n[ship-bot] tagging ${mergeSha.slice(0, 7)} as ${release.tag}\n`)
  // --cleanup=whitespace: git's default strips a message line that starts with "#", even with -m, so a sentence or a
  // pull request title such as "#412 follow-up" would make a tag with an empty message.
  await git(ctx, log, path, `tag ${release.tag}`, ['-c', 'user.name=ship-bot', '-c', 'user.email=ship-bot@gorfed.net', 'tag', '--cleanup=whitespace', '-f', '-a', release.tag, '-m', release.message, mergeSha])
  onPushing()
  await git(ctx, log, path, `push ${release.tag}`, ['push', 'origin', `refs/tags/${release.tag}`])
  await git(ctx, log, path, `${release.tag} is on HEAD`, ['describe', '--tags', '--exact-match', 'HEAD'])
}

/**
 * Paths changed between two commits. `--no-renames` lists a rename as a delete of the old path and an add of the
 * new one: by default only the new name shows, so a file moved out of a pausedIfChanged or onlyIfChanged path
 * would look unchanged.
 */
export async function changedSince(ctx, log, workDir, base, head) {
  const diff = await git(ctx, log, workDir, 'list changed paths', ['diff', '--name-only', '-z', '--no-renames', base, head])
  return splitNul(diff.stdout)
}

/** Every tracked path at `sha`, NUL-split so a non-ASCII, quoted or newline-bearing name stays whole. */
export async function trackedPaths(ctx, log, workDir, sha) {
  const all = await git(ctx, log, workDir, 'list every tracked path', ['ls-tree', '-r', '--name-only', '-z', sha])
  return splitNul(all.stdout)
}

/**
 * Does the row's deploy host answer (plan row 3.32)? One ssh that runs `true`, with the options the config's preflight
 * steps use, so it is bounded and changes nothing. A row with no `deployHost` always answers: it behaves as it did before.
 * `why` is for the bot's own log only. ssh names the host and sometimes its address, and a log tail reaches comments.
 * @returns {Promise<{ok: boolean, why?: string}>}
 */
export async function deployHostAnswers(ctx, repo) {
  if (!repo.deployHost) return { ok: true }
  const r = await ctx.runner.run({ kind: 'preflight', cmd: 'ssh', args: ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', repo.deployHost, 'true'], env: ctx.baseEnv, timeoutMs: 60_000 })
  if (succeeded(r)) return { ok: true }
  const how = r.timedOut ? 'timed out' : r.error ? `could not start (${r.error})` : `exited ${r.code}`
  const last = `${r.stderr ?? ''}`.trim().split('\n').pop()
  return { ok: false, why: `ssh ${how}${last ? `: ${last}` : ''}` }
}

/** Can this Mac read the repository on GitHub? Tells a lost internet link from a setup that is really broken. */
const githubAnswers = async (ctx, repo) => succeeded(await ctx.runner.run({ kind: 'workspace', cmd: 'git', args: ['ls-remote', repo.cloneUrl, 'HEAD'], env: gitEnv(ctx), timeoutMs: 30_000 }))

/**
 * Deploy one merge commit. Never retries a deploy step.
 * With `release` ({tag, message}) the merge commit is tagged and the tag pushed
 * first, after the pause check and before setup (the build stamps the version
 * from the tag). A tagging failure deploys nothing. `release.pushed` says an earlier attempt at this merge pushed it.
 *
 * `host-down` (plan row 3.32) comes only from before the first deploy step, so nothing live has changed and the caller
 * may run the whole thing again: the deploy host did not answer before the tag and setup, or before the first deploy
 * step, or something before that step failed (`error`) while the host or GitHub did not answer.
 *
 * @returns {Promise<{status: 'deployed'|'paused'|'host-down'|'not-started'|'rolled-back'|'rollback-failed'|'failed-not-rolled-back',
 *   steps?: string[], paused?: string[], setupFailed?: boolean, beside?: string|null, error?: string, why?: string, rollback?: object}>}
 */
export async function deployMerged(ctx, repo, { mergeSha, log, release = null, since = null, expectParent = null }) {
  let parent
  let changed
  let base
  let tagged = release?.pushed ? 'yes' : 'no'
  const hostDown = async (error) => {
    // Asked twice: setup can take most of an hour, and one lost packet should not throw it away.
    if ((await deployHostAnswers(ctx, repo)).ok) return null
    const host = await deployHostAnswers(ctx, repo)
    if (host.ok) return null
    log.write('\n[ship-bot] the deploy host does not answer; no deploy step has run\n')
    return { status: 'host-down', tagged, why: host.why, error }
  }
  // A failure while the host, or GitHub, does not answer is an outage, not a bad merge, so it waits.
  const notStarted = async (error) => {
    const down = await hostDown(error)
    if (down) return down
    if (repo.deployHost && !(await githubAnswers(ctx, repo))) return { status: 'host-down', tagged, why: 'the host answers, GitHub does not', error }
    return { status: 'not-started', tagged, error }
  }
  try {
    await prepareWorkspace(ctx, log, repo, mergeSha)
    parent = (await git(ctx, log, repo.workDir, 'read the previous default-branch commit', ['rev-parse', `${mergeSha}^1`])).stdout.trim()
    if (!/^[0-9a-f]{40}$/.test(parent)) throw new StepFailed(`no first parent for ${mergeSha}`, { code: 1 })
    // A hotfix was allowed because main was the last deploy when it was checked; a push since then would ride along.
    if (expectParent && parent !== expectParent) throw new StepFailed(`main moved to ${parent.slice(0, 7)} between the hotfix check and the merge (expected the last deploy ${expectParent.slice(0, 7)}), so a deploy would ship merges no release covered`, { code: 1 })
    // What is live is the commit last deployed, not the merge's first parent:
    // merges between the two were never deployed (plan row 1.25), so the
    // changed paths, pausedIfChanged and onlyIfChanged count from there.
    base = since && /^[0-9a-f]{40}$/.test(since) && (await isAncestor(ctx, log, repo.workDir, since, mergeSha)) ? since : null
    if (base) {
      changed = await changedSince(ctx, log, repo.workDir, base, mergeSha)
    } else {
      // No known deployed commit: every tracked path counts as changed, so no pause and no conditional step is skipped by not knowing.
      changed = await trackedPaths(ctx, log, repo.workDir, mergeSha)
    }
  } catch (cause) {
    return notStarted(`preparing the workspace failed: ${cause.message}`)
  }
  log.write(base ? `\n[ship-bot] ${changed.length} path(s) changed since the last deploy ${base.slice(0, 7)}\n` : `\n[ship-bot] no known last deploy${since ? ` (${since.slice(0, 7)} is not an ancestor of ${mergeSha.slice(0, 7)})` : ''}: treating all ${changed.length} tracked path(s) as changed\n`)

  const paused = pausingFiles(repo, changed)
  if (paused.length > 0) return { status: 'paused', paused }

  const downBeforeSetup = await hostDown()
  if (downBeforeSetup) return downBeforeSetup

  if (release) {
    try {
      // 'maybe' only once the push has started: a failure of the local tag step reached nothing on GitHub.
      await tagRelease(ctx, log, repo, mergeSha, release, () => {
        tagged = 'maybe'
      })
      tagged = 'yes'
    } catch (cause) {
      // Nothing live changed. The tag may exist on GitHub if only the check after the push failed; the report says to look.
      const error = `tagging ${release.tag} failed: ${cause.message}`
      // A push of unknown outcome is a person's to read, host or no host: a retry could not tell whether to push again.
      return tagged === 'maybe' ? { status: 'not-started', tagged, error } : notStarted(error)
    }
  }

  // Asked before and after: a gate may end while the setup runs, or start during it.
  const besideBefore = repo.needsHeadroom ? await besideWhat(ctx) : null
  try {
    await runSteps(ctx, log, repo, repo.setup, 'setup')
  } catch (cause) {
    // Nothing has been deployed yet, so there is nothing to roll back. With `beside`, a needsHeadroom row tries once more.
    const outcome = await notStarted(`setup failed: ${cause.message}`)
    return outcome.status === 'not-started' ? { ...outcome, setupFailed: true, beside: besideBefore ?? (repo.needsHeadroom ? await besideWhat(ctx) : null) } : outcome
  }

  const selected = selectSteps(repo.deploy, changed)
  // Nothing has been deployed yet: refuse here rather than fail the first step and roll back.
  const missing = missingNodeModules(repo, selected, ctx.fsx)
  if (missing) {
    log.write(`\n[ship-bot] not deploying: ${missing}\n`)
    return { status: 'not-started', tagged, error: missing }
  }
  // Setup can run for most of an hour, so the host is asked again. Past here a failure is never retried.
  const downBeforeDeploy = await hostDown()
  if (downBeforeDeploy) return downBeforeDeploy
  const steps = []
  for (const step of selected) {
    try {
      steps.push(...(await runSteps(ctx, log, repo, [step], 'deploy')))
    } catch (cause) {
      // The default rollback redeploys what was live: the last deployed commit. With none known, the first parent
      // may hold merges that were never live, so in release mode there is nothing safe to redeploy.
      const previous = base ?? (repo.deployOn === 'merge' ? parent : null)
      const rollback = await rollBack(ctx, log, repo, { parent: previous, selected, failedStep: step.name })
      const status = !rollback.applied ? 'failed-not-rolled-back' : rollback.ok ? 'rolled-back' : 'rollback-failed'
      return { status, tagged, steps, error: cause.message, failedStep: step.name, rollback }
    }
  }
  return { status: 'deployed', steps, skipped: repo.deploy.filter((s) => !selected.includes(s)).map((s) => s.name) }
}
