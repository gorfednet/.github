#!/usr/bin/env node
/**
 * Apply a reviewed row patch to the live ~/.ship-bot/config.json.
 *
 *   node ~/.ship-bot/app/patch-config.mjs ~/.ship-bot/app/patches/<file>.json
 *
 * Sessions never read the live config, so row edits are written as a patch in
 * the repository, reviewed on a pull request, and applied by the owner with
 * this. A patch is {"label": "...", "repos": {"owner/name": {"key": value}}}:
 * each key replaces that key in the named row. A null value removes the key.
 * A patch may also carry "add": [row, ...], whole rows for repositories the
 * config does not have yet (scripts/register-repo.mjs writes these). An added
 * row whose slug is already in the config is refused, never merged.
 * A patch may also carry "remove": [slug, ...], rows to drop for repositories
 * that were archived or deleted (21 November 2026). A
 * slug the config does not have is refused.
 * A patch may also carry "set": {"key": value}, top-level keys such as ntfy
 * (16 November 2026: the live config had no ntfy block and the patch format
 * had no way to add one). A null value removes the key. "repos" and "live"
 * are refused there: rows go through "add" and "repos", and the bot's own
 * --set-live turns merging on or off.
 *
 * It backs the file up first (config.json.bak-<label>), validates the result
 * with the installed bot's own validator, and writes only when that passes.
 * A patch that sets expectedChecks is also read against GitHub first (row 1.181): `ship-bot.mjs --check-patch`
 * refuses a name the newest merged pull request into the default branch didn't gate on, since the merge gate matches
 * names exactly and a name nobody posts blocks every pull request there. A patch may carry
 * "allowUnseen": {"owner/name": ["check name"]} for a name that cannot have run yet.
 * It prints the slugs and key names it set, never a value from the file, except that the name check prints the
 * expectedChecks names it read (check names, not secrets).
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { validateConfig } from './lib/config.mjs'
import { isMain } from './lib/isMain.mjs'
import { patchedExpectedChecks } from './lib/validate.mjs'

/** Top-level keys a patch's "set" may not touch: each has its own route. */
const SET_REFUSED = new Map([
  ['repos', 'rows go through "add" and "repos"'],
  ['live', 'use ship-bot.mjs --set-live'],
])

export function applyPatch(raw, patch) {
  const changed = []
  const problems = []
  if (patch.set !== undefined && (typeof patch.set !== 'object' || patch.set === null || Array.isArray(patch.set))) {
    problems.push('set: must be an object of top-level keys')
  }
  const set = problems.length === 0 ? (patch.set ?? {}) : {}
  for (const [key, value] of Object.entries(set)) {
    if (SET_REFUSED.has(key)) {
      problems.push(`set: ${key} is refused here; ${SET_REFUSED.get(key)}`)
      continue
    }
    if (value === null) delete raw[key]
    else raw[key] = structuredClone(value)
    changed.push(`${value === null ? 'removed' : 'set'} ${key}`)
  }
  for (const row of patch.add ?? []) {
    if (typeof row?.slug !== 'string') {
      problems.push('add: every row needs a slug')
      continue
    }
    if (raw.repos.some((r) => r.slug === row.slug)) {
      problems.push(`${row.slug}: already has a row; add only takes new repositories`)
      continue
    }
    raw.repos.push(structuredClone(row))
    changed.push(`${row.slug}: added row`)
  }
  for (const slug of patch.remove ?? []) {
    const at = typeof slug === 'string' ? raw.repos.findIndex((r) => r.slug === slug) : -1
    if (at < 0) {
      problems.push(`${slug}: no such row to remove`)
      continue
    }
    raw.repos.splice(at, 1)
    changed.push(`${slug}: removed row`)
  }
  for (const [slug, fields] of Object.entries(patch.repos ?? {})) {
    const row = raw.repos.find((r) => r.slug === slug)
    if (!row) {
      problems.push(`${slug}: no such row`)
      continue
    }
    for (const [key, value] of Object.entries(fields)) {
      if (value === null) delete row[key]
      else row[key] = value
      changed.push(`${slug}: ${value === null ? 'removed' : 'set'} ${key}`)
    }
  }
  return { changed, problems }
}

/** Runs `ship-bot.mjs --check-patch` beside this file; the child reads GitHub with the bot's own auth. Returns its exit code. */
export function checkNamesAgainstGitHub(patchPath, configPath) {
  const bot = join(dirname(fileURLToPath(import.meta.url)), 'ship-bot.mjs')
  const r = spawnSync(process.execPath, [bot, '--check-patch', patchPath, '--config', configPath], { stdio: 'inherit' })
  return r.status ?? 1
}

export function main(argv, { checkNames = checkNamesAgainstGitHub } = {}) {
  const [patchPath, configPath = join(homedir(), '.ship-bot', 'config.json')] = argv
  if (!patchPath) {
    console.error('usage: patch-config.mjs <patch.json> [config.json]')
    return 64
  }
  const patch = JSON.parse(readFileSync(patchPath, 'utf8'))
  if (!/^[a-z0-9-]+$/.test(patch.label ?? '')) {
    console.error('patch-config: the patch needs a "label" of lower-case letters, digits and "-"')
    return 64
  }
  const raw = JSON.parse(readFileSync(configPath, 'utf8'))
  const { changed, problems } = applyPatch(raw, patch)
  const invalid = validateConfig(raw)
  if (problems.length > 0 || invalid.length > 0) {
    // Problems name slugs and keys only, so printing them leaks no value.
    for (const p of [...problems, ...invalid]) console.error(`patch-config: ${p}`)
    console.error('patch-config: nothing written')
    return 1
  }
  const backup = `${configPath}.bak-${patch.label}`
  if (existsSync(backup)) {
    console.error(`patch-config: ${backup} exists; this patch was applied already, nothing written`)
    return 1
  }
  if (patchedExpectedChecks(patch).length > 0 && checkNames(patchPath, configPath) !== 0) {
    console.error('patch-config: an expectedChecks name was not seen on a recent merged pull request, or could not be checked; nothing written')
    return 1
  }
  copyFileSync(configPath, backup)
  const tmp = `${configPath}.tmp`
  writeFileSync(tmp, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmp, configPath)
  for (const c of changed) console.log(c)
  console.log(`patch-config: written; backup at ${backup}; validateConfig 0 problems`)
  return 0
}

// isMain compares resolved paths: the installed copy runs through the `app` symlink, where a plain string
// comparison is false and the CLI would do nothing and exit 0.
if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2))
