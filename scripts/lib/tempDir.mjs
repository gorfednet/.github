// Import this in a test file: every temporary folder the process then makes through os.tmpdir(), and those of the
// processes it starts with its environment, land in one folder of its own, removed when it ends (plan row 1.668). It is
// for a direct run (`node <file>`, `node --test`), which neither ci-tool-tests.sh nor a check.sh wraps. A bare `mktemp`
// on macOS ignores TMPDIR, so a script that uses one removes it itself. A process ended by SIGKILL removes nothing.
//
// Under a wrapper (TEST_TMP_OWNED) it does nothing. A signal handler runs only when the event loop turns, so with one a
// test stuck in synchronous code ignores Ctrl-C and SIGTERM: a direct run pays that, the wrapped runs don't.
import { mkdtempSync, realpathSync } from 'node:fs'
import { constants, tmpdir } from 'node:os'
import { join } from 'node:path'
import { removeTree } from './remove-tree.mjs'

if (!process.env.TEST_TMP_OWNED) {
  // The real path: a test that compares against what a child prints would otherwise meet /var and /private/var.
  // A short name: a Unix socket's path stops at 104 characters on macOS.
  const own = realpathSync(mkdtempSync(join(tmpdir(), 'tt-')))
  process.env.TMPDIR = own

  process.on('exit', () => {
    const wrong = removeTree(own)
    if (wrong) console.error(`could not remove ${own}: ${wrong}`)
  })
  // A signal skips 'exit' unless something handles it.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit(128 + constants.signals[signal]))
}
