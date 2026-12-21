/**
 * capacity/install.sh copies a few scripts/lib files beside the capacity job. Every relative import of the drift check
 * (and the git-net it runs, row 1.511) must be among them: a missing one fails only on the installed copy, where the job
 * swallows the error and drops the check (Fable R2 read, .github row 1.511).
 */
import { strict as assert } from 'node:assert'
import { accessSync, constants, cpSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'

const ROOT = resolve(import.meta.dirname, '..')
/** The files the `cp [-p] "${HERE}/../scripts/lib/<f>" "${APP_DIR}/lib/<f>"` lines of install.sh copy (cp keeps the mode bits). */
const copied = () => [...readFileSync(join(ROOT, 'capacity/install.sh'), 'utf8')
  .matchAll(/^cp (-p )?"\$\{HERE\}\/\.\.\/scripts\/lib\/([^"]+)" "\$\{APP_DIR\}\/lib\/\2"$/gm)].map((m) => m[2])

describe('capacity/install.sh lib copies', () => {
  it('copies what the installed drift check imports and runs, git-net with its executable bit', async () => {
    const files = copied()
    assert.ok(files.includes('installedDrift.mjs'), 'the parse found the drift check line, so it read the file it means to')
    const lib = join(realpathSync(mkdtempSync(join(tmpdir(), 'capacity-lib-'))), 'lib')
    try {
      for (const f of files) cpSync(join(ROOT, 'scripts/lib', f), join(lib, f))
      const { GIT_NET } = await import(join(lib, 'gitNet.mjs'))
      await import(join(lib, 'installedDrift.mjs'))
      assert.equal(GIT_NET, join(lib, 'git-net'))
      accessSync(GIT_NET, constants.X_OK)
    } finally {
      rmSync(join(lib, '..'), { recursive: true, force: true })
    }
  })
})
