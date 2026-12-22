/**
 * The runner is a check like any other, so it gets the same treatment: prove
 * it reports failure before trusting it to report success.
 *
 * Each case builds a throwaway git repository in a temp directory, because the
 * runner's safety rails are all git operations — refuse to mutate a dirty
 * file, revert with `git checkout` — and stubbing those out would test a
 * different program.
 */
import { strict as assert } from 'node:assert'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, describe, it } from 'node:test'

const RUNNER = fileURLToPath(new URL('../bin/mutation-canary.mjs', import.meta.url))
const workspaces = []

after(() => {
  for (const dir of workspaces) rmSync(dir, { recursive: true, force: true })
})

/** A git repo containing one source file and one canary manifest. */
function scaffold({ source = 'export const LIMIT = 20\n', canaries }) {
  const dir = mkdtempSync(join(tmpdir(), 'canary-test-'))
  workspaces.push(dir)
  const git = (...args) => spawnSync('git', args, { cwd: dir, stdio: 'ignore' })
  git('init', '-q')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'test')
  writeFileSync(join(dir, 'source.mjs'), source, 'utf8')
  writeFileSync(join(dir, 'canaries.json'), JSON.stringify({ canaries }, null, 2), 'utf8')
  git('add', '-A')
  git('commit', '-qm', 'initial')
  return dir
}

function run(dir, extraArgs = []) {
  return spawnSync('node', [RUNNER, ...extraArgs], { cwd: dir, encoding: 'utf8' })
}

const CATCHING = {
  id: 'catching',
  guards: 'a command that notices the edit',
  // Exits non-zero only when the mutation has landed, which is what a working
  // guard does.
  command: 'grep -q "LIMIT = 20" source.mjs',
  file: 'source.mjs',
  find: 'LIMIT = 20',
  replace: 'LIMIT = 0',
}

describe('mutation-canary', () => {
  it('passes when the command notices the known-bad edit', () => {
    const result = run(scaffold({ canaries: [CATCHING] }))
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /✓ caught/)
    assert.match(result.stdout, /1\/1 caught/)
  })

  // The case the whole tool exists to report. A guard that cannot fail is
  // decoration, and before this assertion existed nothing proved the runner
  // would say so.
  it('fails, loudly, when the command passes with the edit applied', () => {
    const dir = scaffold({
      canaries: [{ ...CATCHING, id: 'blind', command: 'true' }],
    })
    const result = run(dir)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /NOT CAUGHT/)
    assert.match(result.stderr, /not doing the job it is credited with/)
  })

  it('restores the file whether the canary was caught or not', () => {
    for (const command of ['grep -q "LIMIT = 20" source.mjs', 'true']) {
      const dir = scaffold({ canaries: [{ ...CATCHING, command }] })
      run(dir)
      assert.equal(readFileSync(join(dir, 'source.mjs'), 'utf8'), 'export const LIMIT = 20\n')
      const status = spawnSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' })
      assert.equal(status.stdout.trim(), '', `working tree left dirty after \`${command}\``)
    }
  })

  // An anchor that matches nothing mutates nothing, so the command passes and
  // the canary would report a guard proven when no edit was ever made.
  it('fails when the anchor matches zero times or many', () => {
    for (const [find, source] of [
      ['LIMIT = 999', 'export const LIMIT = 20\n'],
      ['LIMIT', 'export const LIMIT = 20\nexport const LIMIT2 = 30\n'],
    ]) {
      const result = run(scaffold({ source, canaries: [{ ...CATCHING, find }] }))
      assert.equal(result.status, 1, `expected failure for anchor "${find}"`)
      assert.match(result.stderr, /expected exactly 1/)
    }
  })

  it('refuses to mutate a file that already has uncommitted changes', () => {
    const dir = scaffold({ canaries: [CATCHING] })
    writeFileSync(join(dir, 'source.mjs'), 'export const LIMIT = 20\n// local work\n', 'utf8')
    const result = run(dir)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /uncommitted changes/)
    // The local edit survives, because losing someone's work to a check is
    // worse than the check not running.
    assert.match(readFileSync(join(dir, 'source.mjs'), 'utf8'), /local work/)
  })

  it('fails when the target file has been moved out from under the canary', () => {
    const dir = scaffold({ canaries: [{ ...CATCHING, file: 'gone.mjs' }] })
    const result = run(dir)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /drifted from the code/)
  })

  // Fail-closed selection: a typo in --only must not report a clean run.
  it('fails when --only selects nothing', () => {
    const result = run(scaffold({ canaries: [CATCHING] }), ['--only', 'typo'])
    assert.equal(result.status, 1)
    assert.match(result.stderr, /matched no canaries/)
  })

  // Row 1.632: a canary hung for 16 minutes until the job limit ended it, and
  // the log named nothing. `spawnSync` with a plain `timeout` would have been
  // worse: it returns `status: null`, which the old test for "not 0" read as caught.
  describe('a command that does not run to its own exit', () => {
    /** True while the process is there and is not just waiting to be reaped. */
    const alive = (pid) => {
      const { stdout } = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' })
      return stdout.trim() !== '' && !stdout.trim().startsWith('Z')
    }
    const pidsIn = (dir) => readFileSync(join(dir, 'pids'), 'utf8').trim().split('\n').map(Number)
    const assertRestored = (dir) => {
      assert.equal(readFileSync(join(dir, 'source.mjs'), 'utf8'), 'export const LIMIT = 20\n')
      assert.equal(existsSync(join(dir, '.mutation-canary-dirty.json')), false)
    }
    // A shell, a child in its group, a child that ignores SIGTERM and a child that
    // left the group. All write their pid; each ends by itself after a minute.
    const HANGS = [
      'echo LAST WORDS; echo $$ >> pids',
      'sleep 60 & echo $! >> pids',
      `node -e 'process.on("SIGTERM", () => {}); const c = require("child_process").spawn("sleep", ["60"], { detached: true }); require("fs").appendFileSync("pids", process.pid + "\\n" + c.pid + "\\n"); setTimeout(() => {}, 60000)'`,
    ].join('; ')
    /** So a runner that fails to end them doesn't leave them behind the test. */
    const sweep = (dir) => {
      if (!existsSync(join(dir, 'pids'))) return
      for (const pid of pidsIn(dir)) {
        if (alive(pid)) try { process.kill(pid, 'SIGKILL') } catch { /* it ended in between */ }
      }
    }

    it('fails a canary that hangs, by name, leaves no process, restores the file and goes on', () => {
      const dir = scaffold({
        canaries: [
          { ...CATCHING, id: 'hangs-here', command: HANGS, timeoutSeconds: 5 },
          { ...CATCHING, id: 'after-the-hang' },
        ],
      })
      try {
        const result = run(dir)
        assert.equal(result.status, 1, result.stdout + result.stderr)
        assert.match(result.stderr, /TIMED OUT — hangs-here was still running at its limit of 5 s/)
        assert.match(result.stderr, /Last output:\n\s+LAST WORDS/)
        assert.match(result.stderr, /Running at the limit:\n(.*\n)*.*sleep 60/)
        assert.doesNotMatch(result.stderr, /Still there/)
        assert.match(result.stdout, /after-the-hang[\s\S]*✓ caught[\s\S]*1\/2 caught/)
        const pids = pidsIn(dir)
        assert.equal(pids.length, 4, 'the hanging command did not start all it should have')
        assert.deepEqual(pids.filter(alive), [])
        assertRestored(dir)
      } finally {
        sweep(dir)
      }
    })

    it('still counts a slow command inside its limit as caught', () => {
      const result = run(scaffold({
        canaries: [{ ...CATCHING, command: `sleep 1; ${CATCHING.command}`, timeoutSeconds: 20 }],
      }))
      assert.equal(result.status, 0, result.stderr)
      assert.match(result.stdout, /1\/1 caught/)
    })

    it('fails a command that was killed or never started, and says which', () => {
      for (const [command, message] of [
        ['kill -KILL $$', /DID NOT FINISH — the command of catching was killed/],
        ['sh -c "kill -KILL \\$\\$"; exit $?', /DID NOT FINISH .*exit 137, signal 9/],
        ['no-such-command-here', /DID NOT RUN .*exit 127/],
      ]) {
        const dir = scaffold({ canaries: [{ ...CATCHING, command }] })
        const result = run(dir)
        assert.equal(result.status, 1, `\`${command}\` was accepted: ${result.stdout}`)
        assert.match(result.stderr, message)
        assertRestored(dir)
      }
    })

    // Past 1 MB, `spawnSync` ended the command with ENOBUFS and a null status.
    it('reads the exit code of a command that prints more than 1 MB', () => {
      const print = `node -e 'process.stdout.write("x".repeat(3e6))'`
      const quiet = run(scaffold({ canaries: [{ ...CATCHING, command: print }] }))
      assert.equal(quiet.status, 1)
      assert.match(quiet.stderr, /NOT CAUGHT/)
      const caught = run(scaffold({ canaries: [{ ...CATCHING, command: `${print}; ${CATCHING.command}` }] }))
      assert.equal(caught.status, 0, caught.stderr)
    })

    it('takes the verdict from the command when something it left behind holds the output open', () => {
      const dir = scaffold({
        canaries: [{ ...CATCHING, command: `sleep 60 & echo $! >> pids; ${CATCHING.command}`, timeoutSeconds: 20 }],
      })
      const result = run(dir)
      assert.equal(result.status, 0, result.stderr)
      assert.deepEqual(pidsIn(dir).filter(alive), [])
    })

    it('refuses a limit that is not a usable number of seconds', () => {
      for (const timeoutSeconds of [0, -1, '60', null, 1e9]) {
        const result = run(scaffold({ canaries: [{ ...CATCHING, timeoutSeconds }] }))
        assert.equal(result.status, 1, `accepted ${JSON.stringify(timeoutSeconds)}`)
        assert.match(result.stderr, /timeoutSeconds must be a number/)
      }
    })

    it('ends the command and restores the file when the runner itself is told to stop', async () => {
      const dir = scaffold({ canaries: [{ ...CATCHING, command: HANGS }, { ...CATCHING, id: 'never-reached' }] })
      const runner = spawn('node', [RUNNER], { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] })
      let stdout = ''
      runner.stdout.on('data', (chunk) => { stdout += chunk })
      const ended = new Promise((resolve) => runner.once('exit', (code, signal) => resolve(signal ?? code)))
      const started = () => existsSync(join(dir, 'pids')) && pidsIn(dir).length === 4
      try {
        for (let i = 0; i < 200 && !started(); i += 1) await new Promise((r) => setTimeout(r, 50))
        assert.ok(started(), 'the hanging command never started')
        runner.kill('SIGTERM')
        assert.equal(await ended, 'SIGTERM')
        assert.deepEqual(pidsIn(dir).filter(alive), [])
        assert.doesNotMatch(stdout, /never-reached/)
        assertRestored(dir)
      } finally {
        runner.kill('SIGKILL') // does nothing once it has ended
        sweep(dir)
      }
    })
  })

  it('recovers a mutation abandoned by a process that never got to clean up', () => {
    const dir = scaffold({ canaries: [CATCHING] })
    // Exactly the state a SIGKILL mid-run leaves behind: the file broken on
    // disk and a record of the intent to revert it. No in-process handler
    // survives a SIGKILL to do this for us.
    writeFileSync(join(dir, 'source.mjs'), 'export const LIMIT = 0\n', 'utf8')
    writeFileSync(join(dir, '.mutation-canary-dirty.json'), '{"files":["source.mjs"]}', 'utf8')

    const result = run(dir)
    assert.match(result.stderr, /recovering abandoned mutation/)
    assert.equal(readFileSync(join(dir, 'source.mjs'), 'utf8'), 'export const LIMIT = 20\n')
    assert.equal(result.status, 0, result.stderr)
  })
})
