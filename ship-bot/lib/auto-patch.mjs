/**
 * Config patches the bot applies itself: the ones that only add (plan row 1.624).
 *
 * `judgePatch` is the whole decision and is pure. `runAutoPatch` is the last step of a full live pass, under its lock:
 * it reads merged patches from the commit in the worktrees ship-bot keeps at main (never a working file), applies one
 * at a time through patch-config.mjs, and compares `--validate` before and after. Everything it does not apply stays
 * a person's to apply by hand.
 *
 * It says labels, slugs, key names and counts. Never a config value: a message from the validator or the JSON parser
 * can quote one, so those are counted, not repeated.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { LABEL, backupPath, preparePatch, writePatched } from '../patch-config.mjs'
import { normalizeConfig } from './config.mjs'
import { toolWorktreeFor } from './gates-worktree.mjs'
import { checkPatchedNames, newestMerged, patchedExpectedChecks, validateExpectedChecks } from './validate.mjs'

const PATCH_KEYS = new Set(['label', 'note', 'repos'])
const LIST_KEYS = new Set(['expectedChecks', 'pausedIfChanged'])
/** Passes a written patch may wait for its check or its put-back before the phone hears of it, once. */
export const STUCK_NOTIFY_AT = 15

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const isText = (v) => typeof v === 'string' && v.trim() !== ''

/** Why `value` is not the live list plus at least one name, or null. A missing live list is an empty one, as normalizeConfig reads it. */
function listProblem(live, value) {
  if (!Array.isArray(value) || !value.every(isText)) return 'is not a list of names'
  if (new Set(value).size !== value.length) return 'lists a name twice'
  if (live !== undefined && !Array.isArray(live)) return 'has no live list to compare with'
  const names = new Set(value)
  const dropped = (live ?? []).filter((name) => !names.has(name)).length
  if (dropped > 0) return `would drop ${dropped} live name(s)`
  if (value.every((name) => (live ?? []).includes(name))) return 'adds nothing'
  return null
}

/**
 * May the bot apply `patch` to the live config `raw` (parsed, not normalized)?
 * @param {(label: string) => boolean} [isDone] applied before, or held after a put-back
 * @returns {{verdict: 'apply', added: Record<string, string[]>} | {verdict: 'refuse', why: string} | {verdict: 'skip'}} `added`: the new expectedChecks names by slug
 */
export function judgePatch(patch, raw, isDone = () => false) {
  const refuse = (why) => ({ verdict: 'refuse', why })
  if (!isObject(patch)) return refuse('it is not an object')
  if (typeof patch.note === 'string' && /^\s*SUPERSEDED/.test(patch.note)) return { verdict: 'skip' }
  if (typeof patch.label !== 'string' || !LABEL.test(patch.label)) return refuse('it has no usable label')
  if (isDone(patch.label)) return { verdict: 'skip' }
  const other = Object.keys(patch).filter((key) => !PATCH_KEYS.has(key))
  if (other.length > 0) return refuse(`it carries ${other.join(', ')}`)
  if (!isObject(patch.repos) || Object.keys(patch.repos).length === 0) return refuse('it changes no row')
  const added = {}
  for (const [slug, fields] of Object.entries(patch.repos)) {
    const row = raw.repos.find((r) => r.slug === slug)
    if (!row) return refuse(`${slug}: no such row`)
    if (!isObject(fields) || Object.keys(fields).length === 0) return refuse(`${slug}: it changes no key`)
    for (const [key, value] of Object.entries(fields)) {
      if (LIST_KEYS.has(key)) {
        const live = Object.hasOwn(row, key) ? row[key] : undefined
        const problem = listProblem(live, value)
        if (problem) return refuse(`${slug}: ${key} ${problem}`)
        if (key === 'expectedChecks') added[slug] = value.filter((name) => !(live ?? []).includes(name))
      } else if (key === 'reason') {
        if (!isText(row.reason)) return refuse(`${slug}: the row has no reason to replace`)
        if (!isText(value)) return refuse(`${slug}: reason is not a non-empty string`)
        if (value === row.reason) return refuse(`${slug}: reason changes nothing`)
      } else return refuse(`${slug}: it sets ${key}`)
    }
  }
  return { verdict: 'apply', added }
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const parse = (bytes) => {
  try {
    return JSON.parse(bytes.toString('utf8'))
  } catch {
    // The parser's own message quotes the text.
    throw new Error('the config file is not valid JSON')
  }
}

/** Each distinct read is made once, so two judgements over it cannot disagree because GitHub moved between them. */
const once = (read) => {
  const answers = new Map()
  return (...args) => {
    const key = JSON.stringify(args)
    if (!answers.has(key)) answers.set(key, read(...args))
    return answers.get(key)
  }
}

/**
 * Which added names does `--validate` list as missing with the config `after`, that it listed in no way with `before`?
 * A check that has only just started running was `unexpected` before and is `missing` after until three merges carried
 * it: the same known gap, so not new. A name the row had quieted (coveredChecks, ignoredChecks) because it runs on some
 * pull requests only is new: required, it would stall every pull request it skips.
 * @returns {Promise<{unread: true} | {fresh: string[], unchecked: string[]}>} `fresh`: one slug per new problem; `unchecked`: rows --validate does not read (mode off)
 */
async function newProblems({ before, after, added, github, selectRepos }) {
  if (github.lowQuota?.()) return { unread: true }
  const reads = {
    getRepo: once((slug) => github.getRepo(slug)),
    listCheckRuns: once((slug, sha) => github.listCheckRuns(slug, sha)),
    listStatuses: once((slug, sha) => github.listStatuses(slug, sha)),
  }
  const sampled = once(async (slug, afterLabel) => {
    const branch = (await reads.getRepo(slug))?.default_branch
    if (!branch) throw new Error('GitHub did not report a default branch')
    return newestMerged({ github, slug, branch, afterLabel })
  })
  const run = (config) => validateExpectedChecks({ config, github: reads, repoNames: Object.keys(added), selectRepos, pullsFor: (repo) => sampled(repo.slug, repo.requireChecksAfterLabel) })
  const [was, is] = [await run(before), await run(after)]
  if ([...was, ...is].some((r) => r.error)) return { unread: true }
  // The whole name: "test" is not the check "test (on linux)".
  const lists = (lines, name) => lines.some((line) => line.replace(/ \(on \d+ of \d+(?:, skipped or neutral on \d+)?\)$/, '') === name)
  const fresh = []
  for (const r of is) {
    const old = was.find((w) => w.slug === r.slug)
    for (const name of added[r.slug]) if (lists(r.missing, name) && !(old && (lists(old.missing, name) || lists(old.unexpected, name)))) fresh.push(r.slug)
  }
  return { fresh, unchecked: Object.keys(added).filter((slug) => !is.some((r) => r.slug === slug)) }
}

/**
 * Finish the patch `pending` records: its check, its put-back, or the clean-up after a kill. `before` and `after` are
 * the hashes of the config on each side of the write, saved before anything was written, so what the file holds now
 * says how far the last pass got. A config that is neither was edited by someone since, and is never overwritten.
 */
async function settle(env, st) {
  const { configPath, state, say } = env
  const p = st.pending
  const backup = backupPath(configPath, p.label)
  const live = () => sha256(readFileSync(configPath))
  const finish = () => {
    delete st.pending
    state.save()
  }
  const applied = (text) => {
    // By label, not by its backup: a person who undoes it by moving the backup back must not see it return.
    st.applied[p.label] = true
    say('info', `config patch ${p.label}: applied${text}`)
    finish()
  }
  const hold = (what, then = 'Apply it by hand, or merge a new patch with a new label') => {
    st.held[p.label] = what
    env.queue(`ship-bot config patch ${p.label}: ${what}. It is held. ${then}.`)
    say('error', `config patch ${p.label}: ${what}; held`)
    finish()
  }
  const byHand = (why) => hold(`${why}, so the config was left as it is`, `Check it with ship-bot --validate. If the patch is not in it, remove config.json.bak-${p.label} before applying it by hand`)

  if (live() === p.before) {
    if (p.putBack) return hold(p.putBack)
    if (p.written) return hold('someone put the old config back before its check finished')
    rmSync(backup, { force: true })
    say('warn', `config patch ${p.label}: stopped before the config changed; judged again`)
    return finish()
  }
  if (live() !== p.after) return byHand('the config was edited before its check finished')
  // A kill between the rename and its save leaves this unset, and it is what makes a later hand restore a hold.
  p.written = true
  if (Object.keys(p.added).length === 0) {
    // --validate reads expectedChecks only, so it has nothing to say about this one.
    return applied('')
  }
  if (!existsSync(backup) || sha256(readFileSync(backup)) !== p.before) return byHand('its backup is missing or is not the config it replaced')
  if (!p.putBack) {
    const [before, after] = [backup, configPath].map((path) => normalizeConfig(parse(readFileSync(path))))
    const { unread, fresh, unchecked } = await newProblems({ ...env, before, after, added: p.added })
    if (unread) throw new Error('GitHub could not be read to check it')
    if (fresh.length === 0) return applied(unchecked.length > 0 ? `; --validate does not read ${unchecked.join(', ')} (mode off)` : ', and --validate shows no new problem')
    p.putBack = `put back, because --validate showed ${fresh.length} problem(s) it did not show before (${[...new Set(fresh)].join(', ')})`
    state.save()
    // The reads took seconds: the config is compared once more before it is replaced.
    if (live() !== p.after) return byHand('--validate showed a new problem, but the config was edited meanwhile')
  }
  // A rename, so the backup is gone and every list of unapplied patches shows this one again.
  renameSync(backup, configPath)
  hold(p.putBack)
}

/** `settle`, where a failure keeps the patch pending for the next pass, and one that lasts reaches the phone once. */
async function settlePending(env, st) {
  try {
    await settle(env, st)
  } catch (cause) {
    const p = st.pending
    if (!p) throw cause
    p.tries = (p.tries ?? 0) + 1
    if (p.tries === STUCK_NOTIFY_AT) env.queue(`ship-bot config patch ${p.label} is written, but its ${p.putBack ? 'put-back' : 'check'} has failed ${p.tries} passes in a row. No other patch is applied until it finishes.`)
    env.say('warn', `config patch ${p.label}: written, but its ${p.putBack ? 'put-back' : 'check'} is not finished (${String(cause.message).split('\n')[0].slice(0, 200)}); tried again next pass`)
    env.state.save()
  }
}

/** The `.json` files directly in `folder` at `sha`, path to blob id, or null when git failed. Symlinks and folders are not patches. */
async function patchFiles(git, path, sha, folder) {
  const r = await git(['-C', path, 'ls-tree', '-z', '--full-tree', sha, '--', `${folder}/`])
  if (r.code !== 0) return null
  const files = new Map()
  for (const line of r.stdout.split('\0')) {
    const m = /^100(?:644|755) blob ([0-9a-f]+)\t(.+\.json)$/s.exec(line)
    if (m) files.set(m[2], m[1])
  }
  return files
}

/**
 * The files in one folder that were merged since its start, oldest path first. The first look only records the start: a
 * path or a blob that was there then never runs, however it is edited later.
 */
async function newFiles(env, st, slug, folder) {
  const { config, git, github, say, state } = env
  const where = `config patches in ${slug} ${folder}`
  const key = `${slug}:${folder}`
  // A reason can stand for hours: it is said when it starts, not every pass.
  const no = (why) => {
    if (st.said[key] !== why) {
      st.said[key] = why
      state.save()
      say('warn', `${where}: nothing applied: ${why}`)
    }
    return { files: [] }
  }
  const readable = () => {
    if (!Object.hasOwn(st.said, key)) return
    delete st.said[key]
    state.save()
  }
  const { path } = toolWorktreeFor(config, config.repos.find((r) => r.slug === slug))
  const read = async (...args) => {
    const r = await git(['-C', path, ...args])
    return r.code === 0 ? r.stdout.trim() : null
  }
  // A folder that lost its .git file resolves to the clone around it.
  if ((await read('rev-parse', '--show-prefix')) !== '') return no('its worktree is not the root of a checkout')
  const head = await read('rev-parse', 'HEAD')
  const main = await github.getBranchSha(slug, 'main')
  if (!head || head !== main) return no("its worktree is not at GitHub's main")
  const now = await patchFiles(git, path, head, folder)
  if (!now) return no('git could not list it')
  const start = st.starts[key]
  if (!start) {
    st.starts[key] = head
    state.save()
    say('info', `${where}: starting at ${head.slice(0, 7)}; the ${now.size} patch(es) already there are left to a person`)
  }
  if (now.size === 0) return no('no patch file there')
  if (!start || start === head) {
    readable()
    return { files: [] }
  }
  if ((await git(['-C', path, 'merge-base', '--is-ancestor', start, head])).code !== 0) return no(`its starting commit ${start.slice(0, 7)} is not behind main`)
  const then = await patchFiles(git, path, start, folder)
  if (!then) return no('its starting commit cannot be read')
  readable()
  const old = new Set(then.values())
  return { path, files: [...now].filter(([file, blob]) => !then.has(file) && !old.has(blob)).sort(([a], [b]) => (a < b ? -1 : 1)) }
}

/** Judge one new file and apply it when it only adds. Returns false when no further file may be looked at in this pass. */
async function tryPatch(env, st, slug, path, file, blob) {
  const { config, configPath, git, github, say, state } = env
  const key = `${slug}:${file}`
  const seen = st.seen[key]?.blob === blob ? st.seen[key] : null
  if (seen?.done) return true
  const refuse = (why) => {
    st.seen[key] = { blob, done: why }
    state.save()
    say('warn', `config patch ${file}: not applied, left to a person: ${why}`)
    return true
  }
  const again = (why) => {
    say('warn', `config patch ${file}: ${why}; nothing written, tried again next pass`)
    return true
  }
  const text = await git(['-C', path, 'cat-file', 'blob', blob])
  if (text.code !== 0) return again('git could not read it')
  let patch
  try {
    patch = JSON.parse(text.stdout)
  } catch {
    return refuse('it is not valid JSON')
  }

  const bytes = readFileSync(configPath)
  const raw = parse(bytes)
  // A pass can deploy for an hour on the config it loaded. Someone who turned the bot or this step off since is obeyed now.
  if (raw.live !== true || JSON.stringify(raw.autoPatch?.folders) !== JSON.stringify(config.autoPatch.folders)) {
    say('info', 'config patches: live or autoPatch changed during this pass; nothing applied')
    return false
  }
  const judged = judgePatch(patch, raw, (label) => {
    // One applied by hand is remembered too, so tidying its backup away later does not bring it back.
    if (existsSync(backupPath(configPath, label))) st.applied[label] = true
    return Object.hasOwn(st.held, label) || Object.hasOwn(st.applied, label)
  })
  if (judged.verdict === 'skip') {
    st.seen[key] = { blob, done: 'skipped' }
    state.save()
    return true
  }
  if (judged.verdict === 'refuse') return refuse(judged.why)
  const { problems, next } = preparePatch(bytes, patch)
  if (problems.length > 0) return refuse(`the config would not be valid (${problems.length} problem(s))`)
  if (patchedExpectedChecks(patch).length > 0) {
    const names = await checkPatchedNames({ patch, config: normalizeConfig(raw), github })
    if (names.some((r) => r.error)) return again('GitHub could not be read for the name check')
    const unseen = names.filter((r) => !r.ok).map((r) => r.slug)
    if (unseen.length > 0) {
      const why = `an expectedChecks name did not run on the newest merged pull request (${unseen.join(', ')})`
      // GitHub can list a merge made in this very pass a moment late, so the first miss is looked at once more.
      if (seen) return refuse(why)
      st.seen[key] = { blob }
      state.save()
      return again(why)
    }
  }
  st.pending = { label: patch.label, before: sha256(bytes), after: sha256(next), added: judged.added }
  state.save()
  const failed = writePatched({ configPath, label: patch.label, bytes, next })
  if (failed) {
    delete st.pending
    state.save()
    return again(failed)
  }
  st.pending.written = true
  state.save()
  say('info', `config patch ${patch.label}: written (${Object.entries(patch.repos).map(([s, fields]) => `${s}: ${Object.keys(fields).join(', ')}`).join('; ')})`)
  await settlePending(env, st)
  return !st.pending
}

/**
 * @param {{config: object, configPath: string, state: import('./state.mjs').StateStore, github: object, git: Function,
 *   selectRepos: Function, installCurrent: boolean, say: Function, queue: (text: string) => void}} env
 */
export async function runAutoPatch(env) {
  const { config, state, say } = env
  if (!config.autoPatch) {
    // Turning it on again starts from then: what merged while it was off was a person's.
    const st = state.data.autoPatch
    if (!st?.pending && !Object.keys(st?.starts ?? {}).length) return
    if (st.pending) say('warn', `config patch ${st.pending.label}: autoPatch was turned off before its check finished; read the config with ship-bot --validate`)
    delete st.pending
    Object.assign(st, { starts: {}, said: {} })
    state.save()
    return
  }
  const st = state.autoPatch()
  // First, and alone: a patch judged against a config that may yet be put back could be refused for good.
  if (st.pending) await settlePending(env, st)
  if (st.pending) return
  const folders = Object.entries(config.autoPatch.folders)
  for (const key of Object.keys(st.starts)) if (!folders.some(([slug, folder]) => key === `${slug}:${folder}`)) delete st.starts[key]
  // An install behind main may be behind on the rules above. checkOwnInstall has said so already.
  if (!env.installCurrent) return
  for (const [slug, folder] of folders) {
    const { path, files } = await newFiles(env, st, slug, folder)
    for (const [file, blob] of files) if (!(await tryPatch(env, st, slug, path, file, blob))) return
  }
}
