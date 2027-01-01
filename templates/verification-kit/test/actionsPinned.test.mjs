import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const CHECKER = fileURLToPath(new URL('../bin/check-actions-pinned.mjs', import.meta.url))
const SHA = '1'.repeat(40) // starts with a digit, which a tag-shaped search would mistake for a version

const run = (tree, args) => {
  const root = mkdtempSync(join(tmpdir(), 'actions-pinned-'))
  try {
    for (const [path, text] of Object.entries(tree)) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), text)
    }
    const r = spawnSync(process.execPath, [CHECKER, ...(args ?? ['--root', root])], { encoding: 'utf8' })
    return { status: r.status, out: r.stdout + r.stderr }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe('check-actions-pinned', () => {
  it('passes a SHA pin that starts with a digit, our own org and a local path', () => {
    const r = run({
      '.github/workflows/ci.yml': `- uses: actions/checkout@${SHA} # v7\n- uses: gorfednet/.github/.github/actions/x@main\n- uses: ./.github/actions/y\n`,
    })
    assert.equal(r.status, 0, r.out)
    assert.match(r.out, /1 third-party use\(s\) in 1 file/)
  })

  it('fails a tag pin in a workflow, naming the file and line', () => {
    const r = run({ '.github/workflows/a.yaml': `steps:\n  - uses: actions/checkout@v7\n` })
    assert.equal(r.status, 1, r.out)
    assert.match(r.out, /file=\.github\/workflows\/a\.yaml,line=2::"actions\/checkout@v7"/)
  })

  it('fails a tag pin in a nested composite action', () => {
    const r = run({
      '.github/workflows/ci.yml': `- uses: actions/checkout@${SHA} # v7\n`,
      '.github/actions/a/b/action.yml': 'steps:\n  - uses: x/y@v1 # v1\n',
    })
    assert.equal(r.status, 1, r.out)
    assert.match(r.out, /actions\/a\/b\/action\.yml,line=2/)
  })

  it('reads an action published from the root', () => {
    const r = run({ 'action.yml': 'runs:\n  steps:\n    - uses: x/y@v1 # v1\n' })
    assert.equal(r.status, 1, r.out)
    assert.match(r.out, /file=action\.yml,line=3/)
  })

  it('fails a ref with anything joined to the SHA, which GitHub reads as part of it', () => {
    for (const tail of [',z', '}', '#x']) {
      const r = run({ '.github/workflows/ci.yml': `- uses: x/y@${SHA}${tail}z # v1\n` })
      assert.equal(r.status, 1, r.out)
    }
    assert.equal(run({ '.github/workflows/ci.yml': `steps: [{uses: x/y@${SHA}}] # v1\n` }).status, 0)
  })

  it('skips a broken symlink under .github/actions', () => {
    const root = mkdtempSync(join(tmpdir(), 'actions-pinned-link-'))
    try {
      mkdirSync(join(root, '.github', 'workflows'), { recursive: true })
      mkdirSync(join(root, '.github', 'actions'))
      writeFileSync(join(root, '.github', 'workflows', 'ci.yml'), `- uses: x/y@${SHA} # v1\n`)
      symlinkSync(join(root, 'gone'), join(root, '.github', 'actions', 'dead'))
      const r = spawnSync(process.execPath, [CHECKER, '--root', root], { encoding: 'utf8' })
      assert.equal(r.status, 0, r.stdout + r.stderr)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('exits 2 when there is nothing to read or the arguments are wrong', () => {
    assert.equal(run({ 'README.md': 'x' }).status, 2)
    assert.equal(run({}, ['--root']).status, 2)
    assert.equal(run({}, ['--rot', '.']).status, 2)
  })
})
