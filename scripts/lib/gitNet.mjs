/**
 * The path of scripts/lib/git-net (plan row 1.511): run a git command that talks to a remote through it instead of `git`,
 * and each attempt is bounded and retried. It fails closed with a non-zero exit, and its first stderr line says why.
 * `env` sets the bound for one caller: { GIT_NET_BOUND: '30', GIT_NET_TRIES: '2' }.
 */
import { fileURLToPath } from 'node:url'

export const GIT_NET = fileURLToPath(new URL('./git-net', import.meta.url))

/** Environment for a git-net call: the caller's, plus the bound it wants. */
export const gitNetEnv = ({ bound, tries } = {}, base = process.env) => ({
  ...base,
  ...(bound ? { GIT_NET_BOUND: String(bound) } : {}),
  ...(tries ? { GIT_NET_TRIES: String(tries) } : {}),
})
