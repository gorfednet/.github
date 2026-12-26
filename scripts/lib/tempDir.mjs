// Import this in a test file: every temporary folder the process then makes through os.tmpdir(), and those of the
// processes it starts with its environment, land in one folder of its own, removed when it ends (plan row 1.668). It is
// for a direct run (`node <file>`, `node --test`), which neither ci-tool-tests.sh nor a check.sh wraps; under one
// (TEST_TMP_OWNED) it does nothing. A bare `mktemp` on macOS ignores TMPDIR, so there a `mktemp` first on PATH gives it
// one, as ci-tool-tests.sh does: it reaches what is started with this process's PATH, and no `/usr/bin/mktemp` by name.
//
// A signal skips 'exit', and a JavaScript signal handler would leave a test stuck in synchronous code deaf to Ctrl-C,
// running on after `node --test` had gone. So there is no handler: a small detached process waits for this one to end,
// however it ends, and removes the folder.
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { removeTree } from './remove-tree.mjs'

// $1 the process to wait for, $2 the folder it made. Folders only for chmod: a file may be a hard link to one outside.
const WATCH = 'while kill -0 "$1" 2>/dev/null; do sleep 1; done; [ -d "$2" ] || exit 0; find "$2" -type d -exec chmod u+rwx {} \\; ; rm -rf "$2"'

const MKTEMP = `#!/bin/sh
case "$*" in '' | -d) [ -z "\${TMPDIR:-}" ] || exec /usr/bin/mktemp "$@" "\${TMPDIR%/}/tmp.XXXXXXXXXX" ;; esac
exec /usr/bin/mktemp "$@"
`

if (!process.env.TEST_TMP_OWNED) {
  // The real path: a test that compares against what a child prints would otherwise meet /var and /private/var.
  // A short name: a Unix socket's path stops at 104 characters on macOS.
  const own = realpathSync(mkdtempSync(join(tmpdir(), 'tt-')))
  process.env.TMPDIR = own
  // detached: a group of its own, so the Ctrl-C that ends this process does not end the watcher.
  spawn('/bin/sh', ['-c', WATCH, 'sh', String(process.pid), own], { detached: true, stdio: 'ignore' }).unref()
  if (process.platform === 'darwin') {
    const bin = join(own, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'mktemp'), MKTEMP, { mode: 0o755 })
    process.env.PATH = `${bin}${delimiter}${process.env.PATH}`
  }
  process.on('exit', () => {
    const wrong = removeTree(own)
    if (wrong) console.error(`could not remove ${own}: ${wrong}`)
  })
}
