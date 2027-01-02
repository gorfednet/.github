/**
 * The fleet-status row "Installed tools behind main" (13 November 2026 incidents, ship-bot/INCIDENTS.md).
 *
 * Every tool this Mac runs must come from a detached worktree that ship-bot advances after each merge
 * (`.claude/worktrees/gates-main` in .github, `.claude/worktrees/tools-main` in ops), or be a copy of a
 * committed file. Five kinds are read:
 *
 *   - links: symlinks in ~/.local/bin and ~/.config/herdr-core that point under the clone root;
 *   - LaunchAgents: net.gorfed.*.plist program arguments under the clone root;
 *   - copies: the files `COPIES` names (hooks, the capacity app, ship-bot's install and its gate scripts), matched by
 *     content against every committed version of their source on origin/main;
 *   - mirrors: every file of ops control/claude-home/ that ~/.claude should hold (rules, agents, skills, CLAUDE.md, settings.json),
 *     and the hooks from this repository's scripts/claude-hooks/ (plan row 1.30 moved the rest of the copy to private ops);
 *   - the public-push guard (`GIT_HOOKS`): its copies, its pre-push link and the global core.hooksPath. Missing is drift here.
 *
 * A link or agent is flagged when it resolves into a working checkout instead of a tool worktree, or when
 * its worktree's HEAD is behind origin/main. A copy is flagged when it differs from origin/main: the
 * entry says how many commits to its source it is behind, or that it matches no committed version. That second
 * kind (`ahead: true`) is ahead of main or unmirrored, not behind: shown in the row, never notified.
 *
 * Refs come from the fetch the clones-behind row already ran. `fetched: false` (no fetch, or a failed
 * one in a repository a tool comes from) means the result is not a measurement, and the row is null.
 */
import { execFileSync } from 'node:child_process'
import { accessSync, constants, existsSync, lstatSync, readdirSync, readlinkSync, realpathSync, statSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'

/** Worktree names ship-bot advances (ship-bot/lib/gates-worktree.mjs TOOL_WORKTREES), and any `<x>-main`: a row's own `toolWorktree` must be named that way. */
export const TOOL_WORKTREE_NAMES = ['gates-main', 'tools-main']

/** Installed copies of committed files: where the copy lives (under home) and its source (clone dir, path). */
export const COPIES = [
  { tool: 'capacity check', copy: '.desk/capacity-app/capacity.mjs', clone: 'gorfednet.github', source: 'capacity/capacity.mjs' },
  { tool: 'capacity pool check', copy: '.desk/capacity-app/pool.mjs', clone: 'gorfednet.github', source: 'capacity/pool.mjs' },
  { tool: 'capacity heartbeat helper', copy: '.desk/capacity-app/lib/heartbeat.mjs', clone: 'gorfednet.github', source: 'ship-bot/lib/heartbeat.mjs' },
  { tool: 'capacity drift check', copy: '.desk/capacity-app/lib/installedDrift.mjs', clone: 'gorfednet.github', source: 'scripts/lib/installedDrift.mjs' },
  { tool: 'capacity installed-tools helper', copy: '.desk/capacity-app/lib/installed-tools.mjs', clone: 'gorfednet.github', source: 'scripts/lib/installed-tools.mjs' },
  { tool: 'capacity git-net helper', copy: '.desk/capacity-app/lib/gitNet.mjs', clone: 'gorfednet.github', source: 'scripts/lib/gitNet.mjs' },
  { tool: 'capacity git-net', copy: '.desk/capacity-app/lib/git-net', clone: 'gorfednet.github', source: 'scripts/lib/git-net' },
  { tool: 'capacity usage helper', copy: '.desk/capacity-app/lib/usageAlert.mjs', clone: 'gorfednet.github', source: 'scripts/lib/usageAlert.mjs' },
  { tool: 'gh quota sampler', copy: '.desk/gh-quota-app/gh-quota-sample.mjs', clone: 'gorfednet.github', source: 'scripts/gh-quota-sample.mjs' },
  { tool: 'gh quota sampler isMain helper', copy: '.desk/gh-quota-app/lib/isMain.mjs', clone: 'gorfednet.github', source: 'scripts/lib/isMain.mjs' },
  // The spend meter's copy keeps the repository's folders (plan row 1.863). Only its being behind is reported, never what it read.
  { tool: 'spend meter', copy: '.desk/actions-spend-app/scripts/actions-spend-meter.mjs', clone: 'gorfednet.github', source: 'scripts/actions-spend-meter.mjs' },
  { tool: "spend meter's actionsSpend.mjs", copy: '.desk/actions-spend-app/scripts/lib/actionsSpend.mjs', clone: 'gorfednet.github', source: 'scripts/lib/actionsSpend.mjs' },
  { tool: "spend meter's isMain.mjs", copy: '.desk/actions-spend-app/scripts/lib/isMain.mjs', clone: 'gorfednet.github', source: 'scripts/lib/isMain.mjs' },
  { tool: "spend meter's capacity.mjs", copy: '.desk/actions-spend-app/capacity/capacity.mjs', clone: 'gorfednet.github', source: 'capacity/capacity.mjs' },
  { tool: "spend meter's pool.mjs", copy: '.desk/actions-spend-app/capacity/pool.mjs', clone: 'gorfednet.github', source: 'capacity/pool.mjs' },
  { tool: "spend meter's heartbeat.mjs", copy: '.desk/actions-spend-app/ship-bot/lib/heartbeat.mjs', clone: 'gorfednet.github', source: 'ship-bot/lib/heartbeat.mjs' },
  { tool: 'ship-bot', copyDir: '.ship-bot/app', clone: 'gorfednet.github', sourceDir: 'ship-bot', skip: ['gate-scripts', 'node_modules', 'README.md', 'config.example.json'] }, // code only: install.sh copies the README and the example config too, and a doc merge is not a stale bot (OWN_INSTALL_PATHS leaves them out too)
  // install.sh copies review-status, the two gates and scripts/lib into app/gate-scripts, laid out as scripts/ (its SOURCE file names the commit).
  { tool: 'ship-bot gate scripts', copyDir: '.ship-bot/app/gate-scripts', clone: 'gorfednet.github', sourceDir: 'scripts', skip: ['SOURCE'] },
  // ~/.claude is not a repository: its rules, agents, skills, CLAUDE.md and settings.json are mirrored in ops control/claude-home/
  // (moved from public .github docs/claude-home/ by plan row 1.30) and changed only through a pull request (CLAUDE.md,
  // 13 November 2026). The hooks are code with tests, so they stayed here in scripts/claude-hooks/. Every mirrored file is
  // compared; files only in ~/.claude (no mirror yet) are not measured here.
  { tool: '~/.claude mirror', mirrorDir: '.claude', clone: 'ops', sourceDir: 'control/claude-home', include: ['rules', 'agents', 'skills', 'CLAUDE.md', 'settings.json'] },
  // The fleet-janitor scheduled task is a copy of janitor/SKILL.md (plan row 3.20f). A live file that matches no committed version is reported ahead ("matches no committed version"), not behind.
  { tool: 'fleet-janitor task', copy: '.claude/scheduled-tasks/fleet-janitor/SKILL.md', clone: 'gorfednet.github', source: 'janitor/SKILL.md' },
  { tool: '~/.claude hooks', mirrorDir: '.claude/hooks', clone: 'gorfednet.github', sourceDir: 'scripts/claude-hooks', include: ['gh-poll-guard.py', 'always-pr-remind.py', 'argv-guard.py', 'desk-event.py', 'context-cap.py', 'desk-message-guard.py', 'start-session-gate.py', 'install-guard.py'] },
  // install-guard's shell parser and checker, in a folder beside it (plan row 1.790). The parser is its own copy, so a move of argv-guard.py alone can't break it.
  { tool: 'install-guard parser', copy: '.claude/hooks/new-packages/argv-guard.py', clone: 'gorfednet.github', source: 'scripts/claude-hooks/argv-guard.py' },
  { tool: 'install-guard checker', copy: '.claude/hooks/new-packages/check-session-install.mjs', clone: 'gorfednet.github', source: 'scripts/gates/check-session-install.mjs' },
  { tool: 'install-guard lockfile reader', copy: '.claude/hooks/new-packages/check-new-packages.mjs', clone: 'gorfednet.github', source: 'scripts/gates/check-new-packages.mjs' },
  { tool: 'install-guard malware lookup', copy: '.claude/hooks/new-packages/known-malware-lib.mjs', clone: 'gorfednet.github', source: 'scripts/gates/known-malware-lib.mjs' },
  { tool: 'install-guard downloader', copy: '.claude/hooks/new-packages/checked-download.mjs', clone: 'gorfednet.github', source: 'scripts/gates/checked-download.mjs' },
]

/**
 * The public-push guard (plan rows 1.30g and 1.30i). install-git-hooks.sh copies these files into ~/.claude/git-hooks, links
 * every hook name (pre-push among them) to `hook`, and points the global core.hooksPath there. Unlike the other copies, a
 * missing install is drift: once main ships the guard, a Mac without it publishes to public repositories unchecked.
 */
export const GIT_HOOKS = {
  tool: 'public-push guard',
  dir: '.claude/git-hooks',
  clone: 'gorfednet.github',
  link: 'pre-push',
  files: [
    { name: 'public-push-guard.mjs', source: 'scripts/claude-hooks/public-push-guard.mjs' },
    { name: 'privacy-guard.mjs', source: 'scripts/privacy-guard.mjs' },
    { name: 'hook', source: 'scripts/claude-hooks/git-hooks/hook' },
    { name: 'git-net', source: 'scripts/lib/git-net' },
  ],
}

const LINK_DIRS = ['.local/bin', '.config/herdr-core', '.config/herdr-core/templates']

const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const tryGit = (dir, ...args) => {
  try {
    return git(dir, ...args)
  } catch {
    return null
  }
}
// NUL-separated and untrimmed: with -z git prints raw names, so a non-ASCII, quoted or newline-bearing path is not C-quoted or split.
const tryGitZ = (dir, ...args) => {
  try {
    return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch {
    return null
  }
}
const inside = (p, root) => p === root || p.startsWith(root + sep)

/** Program paths a LaunchAgent runs (every argument that is an absolute path to a file). */
function plistPaths(file) {
  try {
    const json = execFileSync('plutil', ['-extract', 'ProgramArguments', 'json', '-o', '-', file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    return JSON.parse(json).filter((a) => typeof a === 'string' && a.startsWith('/'))
  } catch (e) {
    if (e.code !== 'ENOENT') return null
  }
  // No plutil (Linux CI): read the XML plist directly.
  try {
    const arr = readFileSync(file, 'utf8').match(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/)
    if (!arr) return null
    return [...arr[1].matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1]).filter((a) => a.startsWith('/'))
  } catch {
    return null
  }
}

/** Links and agents into the clone root: [{tool, target}], plus anything unreadable. */
export function linkedTools(home, root, { launchAgents = join(home, 'Library', 'LaunchAgents') } = {}) {
  const out = []
  const unread = []
  for (const d of LINK_DIRS) {
    const dir = join(home, d)
    if (!existsSync(dir)) continue
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      try {
        if (!lstatSync(p).isSymbolicLink()) continue
        const target = resolve(dir, readlinkSync(p))
        if (inside(target, root)) out.push({ tool: `~/${d}/${name}`, target })
      } catch {
        unread.push(`~/${d}/${name}`)
      }
    }
  }
  if (existsSync(launchAgents)) {
    for (const name of readdirSync(launchAgents).filter((n) => /^net\.gorfed\..*\.plist$/.test(n))) {
      const paths = plistPaths(join(launchAgents, name))
      if (paths === null) {
        unread.push(`LaunchAgent ${name}`)
        continue
      }
      for (const target of paths.filter((t) => inside(t, root))) out.push({ tool: `LaunchAgent ${name.replace(/\.plist$/, '')}`, target })
    }
  }
  return { out, unread }
}

/**
 * net.gorfed.* LaunchAgents whose program (first argument) resolves under a dot-folder of home, such as
 * ~/.hermes/node/bin/node. Read-only; the app paths (~/.ship-bot/app, ~/.desk/...) are later arguments, never the program.
 */
/** ProgramArguments[0] of a plist: plutil on macOS, else the XML itself (Linux CI has no plutil). Throws when absent. */
export function firstProgramArgument(file) {
  try {
    return execFileSync('plutil', ['-extract', 'ProgramArguments.0', 'raw', '-o', '-', file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
  }
  const m = readFileSync(file, 'utf8').match(/<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]*)<\/string>/)
  if (!m) throw new Error(`no ProgramArguments in ${file}`)
  return m[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
}

export function privateInterpreters(home, launchAgents) {
  const out = []
  if (!existsSync(launchAgents)) return out
  const homeReal = existsSync(home) ? realpathSync(home) : home
  for (const name of readdirSync(launchAgents).filter((n) => /^net\.gorfed\..*\.plist$/.test(n))) {
    const agent = name.replace(/\.plist$/, '')
    let program
    try {
      program = firstProgramArgument(join(launchAgents, name))
    } catch {
      continue // no ProgramArguments (a Program key), or unreadable: nothing to say about an interpreter
    }
    if (!program.startsWith('/')) continue
    let real
    try {
      real = realpathSync(program)
    } catch {
      out.push({ agent, program, real: program, missing: true }) // a dangling program: the agent can't start
      continue
    }
    const rel = relative(homeReal, real).split(sep).join('/')
    // The installs scripts/node-update.sh makes (plan row 3.20k) are ours, but only when the agent names the stable
    // link ~/.local/share/node/<major>/bin/node and it resolves into a v<version> directory there. The shell's
    // ~/.local/bin/node resolves into the same folder and is still another consumer's Node.
    if (isStableNodeLink(home, program) && /^\.local\/share\/node\/v\d+\.\d+\.\d+\/bin\/node$/.test(rel)) continue
    if (!rel.startsWith('..') && !rel.startsWith('/') && /^\.[^/]+\//.test(rel)) out.push({ agent, program, real })
  }
  return out
}

/**
 * The Node each installer recorded after its check.sh passed (16 November 2026, plan row 1.22a): a file beside the
 * installed app, written by install.sh. A Node upgrade changes the merger's runtime without its tests rerunning, so an
 * agent whose Node now reports another version is flagged until the installer is rerun.
 */
export const NODE_RECORDS = [
  { agent: 'net.gorfed.ship-bot', record: '.ship-bot/app.node-version' },
  { agent: 'net.gorfed.capacity', record: '.desk/capacity-app.node-version' },
  { agent: 'net.gorfed.gh-quota', record: '.desk/gh-quota-app.node-version' },
  { agent: 'net.gorfed.actions-spend', record: '.desk/actions-spend-app.node-version' },
]

/** `<program> --version`, trimmed; null when it will not run. */
function nodeVersion(program) {
  try {
    return execFileSync(program, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000 }).trim()
  } catch {
    return null
  }
}

/** `vMAJOR.MINOR.PATCH` as [major, minor, patch], or null when it isn't one. */
const nodeParts = (v) => {
  const m = /^v(\d+)\.(\d+)\.(\d+)$/.exec(v ?? '')
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}
/** The user-owned stable link scripts/node-update.sh moves (plan row 3.20k). Only it may move within a major. */
const isStableNodeLink = (home, program) => {
  const homes = [home]
  try {
    homes.push(realpathSync(home))
  } catch {}
  return homes.some((h) => program.startsWith(`${h}${sep}`) && /^\.local\/share\/node\/\d{2}\/bin\/node$/.test(program.slice(h.length + 1).split(sep).join('/')))
}

/**
 * Installed agents whose Node reports a version other than the recorded one; recorded is null when there is no record.
 * `now` is null when the program exists but its --version fails or times out: that agent is unread, and still gets a row.
 */
export function nodeVersionDrift(home, launchAgents) {
  const out = []
  for (const { agent, record } of NODE_RECORDS) {
    const plist = join(launchAgents, `${agent}.plist`)
    if (!existsSync(plist)) continue
    let program
    try {
      program = firstProgramArgument(plist)
    } catch {
      continue
    }
    if (!program.startsWith('/')) continue
    const file = join(home, record)
    const recorded = existsSync(file) ? readFileSync(file, 'utf8').trim() : null
    const now = nodeVersion(program)
    if (now === null && !existsSync(program)) continue // a missing program is already reported by privateInterpreters
    // A newer patch or minor inside the recorded major is not drift, but only on the stable user-owned link, which
    // scripts/node-update.sh swaps without sudo (plan row 3.20k). Any other program, a different major, a downgrade,
    // an unreadable version or no record still is: exact comparison stays for everything else.
    const a = nodeParts(recorded)
    const b = nodeParts(now)
    const sameLine = isStableNodeLink(home, program) && a !== null && b !== null && a[0] === b[0] && (b[1] > a[1] || (b[1] === a[1] && b[2] >= a[2]))
    if (now === null || (recorded !== now && !sameLine)) out.push({ agent, program, recorded, now })
  }
  return out
}

/** The checkout a path lives in, and whether it is a ship-bot-advanced tool worktree. */
function checkoutOf(target) {
  let dir = target
  try {
    dir = statSync(target).isDirectory() ? target : dirname(target)
  } catch {
    return null
  }
  const top = tryGit(dir, 'rev-parse', '--show-toplevel')
  if (!top) return null
  const real = realpathSync(top)
  const name = real.split(sep).at(-1)
  const detached = tryGit(real, 'symbolic-ref', '-q', 'HEAD') === null // a row's own <x>-main tool worktree is detached; a session's branch checkout is a working checkout
  const tool = (TOOL_WORKTREE_NAMES.includes(name) || (name.endsWith('-main') && detached)) && real.split(sep).at(-2) === 'worktrees' && real.split(sep).at(-3) === '.claude'
  return { top: real, tool }
}

/** How many commits on origin/main touched `path` since the newest committed version whose blob is `blob`; null when none matches. */
function behindForBlob(clone, path, blob) {
  if (!blob) return { unread: true } // hash-object failed: an unreadable file is not measured, never "ahead" (and null must not match a deletion below)
  const log = tryGit(clone, 'log', '--format=%H', 'origin/main', '--', path)
  if (log === null) return { unread: true }
  for (const c of log.split('\n').filter(Boolean)) {
    const at = tryGit(clone, 'rev-parse', '--verify', '--quiet', `${c}:${path}`) // null where the commit deleted the path
    if (at !== null && at === blob) {
      return { behind: Number(git(clone, 'rev-list', '--count', `${c}..origin/main`, '--', path)) }
    }
  }
  return { behind: null }
}

function filesUnder(dir, skip) {
  const out = []
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name)
      const rel = relative(dir, p)
      if (skip.includes(rel.split(sep)[0])) continue
      if (lstatSync(p).isDirectory()) walk(p)
      else out.push(rel)
    }
  }
  walk(dir)
  return out.sort()
}

/**
 * @returns {{ behind: {tool: string, source: string, behind: number|null, detail: string}[], checked: number, unread: string[], repos: string[] }}
 *   `repos`: the clones the tools come from (the caller checks each was fetched).
 */
export function installedTools({ home = homedir(), root, launchAgents } = {}) {
  const behind = []
  const unread = []
  const repos = new Set()
  let checked = 0
  const rootReal = existsSync(root) ? realpathSync(root) : root

  // Links and agents, grouped by the checkout they resolve into.
  const links = linkedTools(home, root, { launchAgents })
  unread.push(...links.unread)
  const byTop = new Map()
  for (const l of links.out) {
    const co = checkoutOf(l.target)
    checked++
    if (!co) {
      behind.push({ tool: l.tool, source: l.target, behind: null, detail: 'points at a path that is missing or not in a git checkout' })
      continue
    }
    if (!byTop.has(co.top)) byTop.set(co.top, { ...co, tools: [] })
    byTop.get(co.top).tools.push(l.tool)
  }
  for (const co of byTop.values()) {
    const main = tryGit(co.top, 'rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main')
    const common = tryGit(co.top, 'rev-parse', '--path-format=absolute', '--git-common-dir')
    if (common) repos.add(dirname(common))
    const tools = co.tools.join(', ')
    const where = relative(rootReal, co.top) || co.top
    if (!main) {
      unread.push(where)
      continue
    }
    const count = tryGit(co.top, 'rev-list', '--count', 'HEAD..origin/main')
    const n = count === null ? NaN : Number(count)
    if (!Number.isFinite(n)) {
      unread.push(where) // a failed count is not 0
      continue
    }
    if (!co.tool) {
      behind.push({ tool: tools, source: where, behind: n, detail: 'runs from a working checkout, not a ship-bot-advanced tools worktree' })
      continue
    }
    const onBranch = tryGit(co.top, 'symbolic-ref', '-q', 'HEAD')
    const dirty = tryGit(co.top, 'status', '--porcelain', '--untracked-files=no')
    const atMain = tryGit(co.top, 'rev-parse', 'HEAD') === main
    if (dirty === null) unread.push(where)
    else if (onBranch || dirty !== '' || !atMain) {
      const why = [onBranch ? `on branch ${onBranch.replace('refs/heads/', '')}` : '', dirty ? 'tracked files changed' : '', !atMain ? (n > 0 ? 'behind origin/main' : 'not at origin/main') : ''].filter(Boolean).join(', ')
      behind.push({ tool: tools, source: where, behind: n, detail: `tools worktree ${why}` })
    }
  }

  // Interpreters inside another tool's private folder (14 November 2026: ship-bot and capacity ran on
  // Hermes's Node through a symlink; archiving Hermes would have stopped the only merger).
  for (const p of privateInterpreters(home, launchAgents ?? join(home, 'Library', 'LaunchAgents'))) {
    checked++
    if (p.missing) behind.push({ tool: `LaunchAgent ${p.agent}`, source: p.program, behind: null, detail: `runs ${p.program}, which does not exist` })
    else behind.push({ tool: `LaunchAgent ${p.agent}`, source: p.program, behind: null, detail: `runs ${p.real}, inside another tool's private folder` })
  }

  // A Node that is not the one the installer's check.sh passed on.
  for (const d of nodeVersionDrift(home, launchAgents ?? join(home, 'Library', 'LaunchAgents'))) {
    checked++
    if (d.now === null) {
      behind.push({ tool: `Node version ${d.agent}`, source: d.program, behind: null, detail: `unread: ${d.program} --version failed or timed out, so its Node version is unknown` })
      continue
    }
    const why = d.recorded === null ? 'and no check.sh pass is recorded for it' : `but check.sh passed on ${d.recorded}`
    behind.push({ tool: `Node version ${d.agent}`, source: d.program, behind: null, detail: `runs Node ${d.now}, ${why}: rerun the installer from origin/main` })
  }

  // Copies of committed files.
  for (const c of COPIES) {
    const clone = join(root, c.clone)
    if (!existsSync(clone)) {
      unread.push(c.clone)
      continue
    }
    repos.add(clone)
    if (c.copy) {
      const file = join(home, c.copy)
      if (!existsSync(file)) continue // not installed on this Mac
      checked++
      const blob = tryGit(clone, 'hash-object', '--', file)
      const head = tryGit(clone, 'rev-parse', '--verify', '--quiet', `origin/main:${c.source}`)
      if (!blob || !head) {
        unread.push(`~/${c.copy}`)
        continue
      }
      if (blob === head) continue
      const r = behindForBlob(clone, c.source, blob)
      if (r.unread) unread.push(`~/${c.copy}`)
      else if (r.behind === null) behind.push({ tool: c.tool, source: `~/${c.copy}`, behind: null, ahead: true, detail: `matches no committed version of ${c.clone}/${c.source} (ahead of main, hand-edited or unmirrored)` })
      else behind.push({ tool: c.tool, source: `~/${c.copy}`, behind: r.behind, detail: `copy of ${c.clone}/${c.source}` })
      continue
    }
    if (c.mirrorDir) {
      const dir = join(home, c.mirrorDir)
      if (!existsSync(dir)) continue
      checked++
      const listing = tryGitZ(clone, 'ls-tree', '-r', '--name-only', '-z', 'origin/main', '--', c.sourceDir)
      if (listing === null) {
        unread.push(`~/${c.mirrorDir}`)
        continue
      }
      let stale = 0
      let missing = 0
      let worst = 0
      let compared = 0
      const items = [] // which files, so a count that falls is not news to the drift notifier
      const aheadItems = []
      for (const src of listing.split('\0').filter(Boolean)) {
        const rel = src.slice(c.sourceDir.length + 1)
        if (!c.include.includes(rel.split('/')[0]) || (c.exclude ?? []).includes(rel)) continue
        compared++
        const file = join(dir, ...rel.split('/'))
        if (!existsSync(file)) {
          missing++
          items.push(rel)
          continue
        }
        const blob = tryGit(clone, 'hash-object', '--', file)
        const head = tryGit(clone, 'rev-parse', '--verify', '--quiet', `origin/main:${src}`)
        if (blob && head && blob === head) continue
        const r = behindForBlob(clone, src, blob)
        if (r.unread) {
          unread.push(`~/${c.mirrorDir}/${rel}`)
          continue
        }
        if (r.behind === null) aheadItems.push(rel)
        else {
          stale++
          worst = Math.max(worst, r.behind)
          items.push(rel)
        }
      }
      if (compared === 0) {
        unread.push(`~/${c.mirrorDir}`) // an empty listing compares nothing: not a clean Mac
        continue
      }
      if (stale + missing > 0) {
        const parts = [stale ? `${stale} files behind` : '', missing ? `${missing} files not installed` : ''].filter(Boolean)
        behind.push({ tool: c.tool, source: `~/${c.mirrorDir}`, behind: stale ? worst : null, detail: `mirror of ${c.clone}/${c.sourceDir}: ${parts.join(', ')}`, items })
      }
      if (aheadItems.length > 0) behind.push({ tool: c.tool, source: `~/${c.mirrorDir}`, behind: null, ahead: true, detail: `mirror of ${c.clone}/${c.sourceDir}: ${aheadItems.length} files ahead of main or unmirrored (not behind)`, items: aheadItems })
      continue
    }
    const dir = join(home, c.copyDir)
    if (!existsSync(dir)) continue
    checked++
    let stale = 0
    let worst = 0
    const items = []
    const aheadItems = []
    for (const rel of filesUnder(dir, c.skip)) {
      const src = `${c.sourceDir}/${rel.split(sep).join('/')}`
      const blob = tryGit(clone, 'hash-object', '--', join(dir, rel))
      const head = tryGit(clone, 'rev-parse', '--verify', '--quiet', `origin/main:${src}`)
      if (blob && head && blob === head) continue
      if (!head) {
        aheadItems.push(rel) // removed from main, or never committed
        continue
      }
      const r = behindForBlob(clone, src, blob)
      if (r.unread) {
        unread.push(`~/${c.copyDir}/${rel}`)
        continue
      }
      if (r.behind === null) aheadItems.push(rel)
      else {
        stale++
        worst = Math.max(worst, r.behind)
        items.push(rel)
      }
    }
    if (stale > 0) behind.push({ tool: c.tool, source: `~/${c.copyDir}`, behind: worst, detail: `copy of ${c.clone}/${c.sourceDir}: ${stale} files behind`, items })
    if (aheadItems.length > 0) behind.push({ tool: c.tool, source: `~/${c.copyDir}`, behind: null, ahead: true, detail: `copy of ${c.clone}/${c.sourceDir}: ${aheadItems.length} files ahead of main or unmirrored (not behind)`, items: aheadItems })
  }
  const hooksClone = join(root, GIT_HOOKS.clone)
  const hooks = existsSync(hooksClone) ? gitHookDrift(home, hooksClone) : null // a missing clone is already unread above
  if (hooks) {
    checked++
    repos.add(hooksClone)
    behind.push(...hooks.out)
    unread.push(...hooks.unread)
  }
  return { behind, checked, unread, repos: [...repos] }
}

/** The global core.hooksPath as git reads it for `home`: '' when unset, null when git can't say. */
function globalHooksPath(home) {
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config') }
  if (home !== homedir()) delete env.GIT_CONFIG_GLOBAL // another home (a test's) reads that home's config, not this user's
  try {
    return execFileSync('git', ['config', '--global', '--get', 'core.hooksPath'], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  } catch (e) {
    return e.status === 1 ? '' : null // exit 1 is "not set"
  }
}

/**
 * The public-push guard's install: what is missing (core.hooksPath, the pre-push link, a file), then each installed file against
 * main like any copy. Nothing is expected before main ships the guard.
 */
export function gitHookDrift(home, clone) {
  const g = GIT_HOOKS
  if (tryGit(clone, 'rev-parse', '--verify', '--quiet', `origin/main:${g.files[0].source}`) === null) return null
  const dir = join(home, g.dir)
  const out = []
  const unread = []
  const missing = []
  const hooksPath = globalHooksPath(home)
  if (hooksPath === null) unread.push('git config --global core.hooksPath')
  else if (resolve(hooksPath.replace(/^~(?=\/|$)/, home)) !== dir) missing.push('core.hooksPath')
  let linked = false
  try {
    linked = lstatSync(join(dir, g.link)).isSymbolicLink() && readlinkSync(join(dir, g.link)) === 'hook'
  } catch {
    // no link
  }
  if (!linked) missing.push(g.link)
  try {
    accessSync(join(dir, 'hook'), constants.X_OK)
  } catch {
    if (existsSync(join(dir, 'hook'))) missing.push('hook (not executable)') // git skips a hook it can't run, so it guards nothing
  }
  try {
    accessSync(join(dir, 'git-net'), constants.X_OK)
  } catch {
    if (existsSync(join(dir, 'git-net'))) missing.push('git-net (not executable)') // the guard then reaches the remote with one plain attempt
  }
  let worst = 0
  const items = []
  const aheadItems = []
  for (const f of g.files) {
    const file = join(dir, f.name)
    if (!existsSync(file)) {
      missing.push(f.name)
      continue
    }
    const blob = tryGit(clone, 'hash-object', '--', file)
    const head = tryGit(clone, 'rev-parse', '--verify', '--quiet', `origin/main:${f.source}`)
    if (blob && head && blob === head) continue
    const r = head ? behindForBlob(clone, f.source, blob) : { unread: true }
    if (r.unread) unread.push(`~/${g.dir}/${f.name}`)
    else if (r.behind === null) aheadItems.push(f.name)
    else {
      worst = Math.max(worst, r.behind)
      items.push(f.name)
    }
  }
  if (missing.length > 0) out.push({ tool: g.tool, source: `~/${g.dir}`, behind: null, detail: `not installed: ${missing.join(', ')} missing (scripts/claude-hooks/install-git-hooks.sh from origin/main)`, items: missing })
  if (items.length > 0) out.push({ tool: g.tool, source: `~/${g.dir}`, behind: worst, detail: `copy of ${g.clone}: ${items.length} files behind`, items })
  if (aheadItems.length > 0) out.push({ tool: g.tool, source: `~/${g.dir}`, behind: null, ahead: true, detail: `copy of ${g.clone}: ${aheadItems.length} files ahead of main or unmirrored (not behind)`, items: aheadItems })
  return { out, unread }
}

/** The renderer's text for one entry. */
export const showInstalled = (t) => `${t.tool} (${t.source}: ${t.behind === null ? '' : `${t.behind} behind, `}${t.detail})`
