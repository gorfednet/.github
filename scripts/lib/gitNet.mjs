/**
 * scripts/lib/git-net from Node (plan row 1.511). A git command that talks to a remote runs through it instead of
 * `git`: each attempt bounded, then retried, failing closed with a non-zero exit whose first stderr line says why.
 * The same file is in gorfednet/.github and gorfednet/ops (scripts/lib/gitNet.mjs): keep them identical.
 */
import { fileURLToPath } from 'node:url'

export const GIT_NET = fileURLToPath(new URL('./git-net', import.meta.url))

/** git subcommands that reach a remote. `remote update` and `submodule` aren't recognised: call GIT_NET for those. */
export const NET_COMMANDS = new Set(['fetch', 'pull', 'push', 'ls-remote', 'clone'])
const TAKES_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env'])

/** The git subcommand in `args` (after -C <dir>, -c <k=v> and other global options), or ''. */
export function subcommand(args) {
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i])
    if (TAKES_VALUE.has(a)) i++
    else if (!a.startsWith('-')) return a
  }
  return ''
}

/**
 * For a push into a fleet repository, whose own pre-push hook may run a test suite for many minutes before anything
 * reaches the network: one attempt of 45 minutes. The public-push guard bounds its own remote calls.
 */
export const PUSH_THROUGH_HOOKS = Object.freeze({ bound: 2700, tries: 1 })

/** Environment for a git-net call: the caller's, plus the bound it wants (seconds per attempt, attempts). */
export const gitNetEnv = ({ bound, tries } = {}, base = process.env) => ({
  ...base,
  ...(bound ? { GIT_NET_BOUND: String(bound) } : {}),
  ...(tries ? { GIT_NET_TRIES: String(tries) } : {}),
})

/**
 * [command, args, options] for execFileSync or spawnSync running `git args`. A local command is left alone. One that
 * reaches a remote runs through git-net, and its `timeout` is raised to cover every attempt, so the caller's own
 * timeout can't cut a retry short. `net` sets the bound: { bound, tries }; without it git-net's defaults apply.
 */
export function gitSpawn(args, opts = {}, net = {}) {
  if (!NET_COMMANDS.has(subcommand(args))) return ['git', args, opts]
  const env = gitNetEnv(net, opts.env ?? process.env)
  const tries = Number(env.GIT_NET_TRIES) || 3
  const bound = Number(env.GIT_NET_BOUND) || 600
  const pause = /^[0-9]+$/.test(env.GIT_NET_PAUSE ?? '') ? Number(env.GIT_NET_PAUSE) : 5
  // Each attempt: the bound, 3 s from TERM to KILL, and at most 1.5 pauses before the next one.
  return [GIT_NET, args, { ...opts, env, timeout: Math.max(opts.timeout ?? 0, (tries * (bound + 4 + 1.5 * pause) + 5) * 1000) }]
}
