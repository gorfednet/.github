/**
 * Guards on this repository's own workflows.
 *
 * Every project in the fleet inherits its CI from one of the reusable
 * `pr-check-*` workflows here, which makes them the highest-leverage files in
 * the org — and the easiest place for a gap to go unnoticed, because nobody
 * reads a workflow they did not write. A sixth workflow added next month
 * without the verification gate would give whichever project adopts it a green
 * check over nothing checked.
 *
 * Derived from the directory rather than from a list, per rule V23: a
 * hand-maintained list of what to check is the thing that goes stale.
 */
import '../scripts/lib/tempDir.mjs'
import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  GATE_ARGUMENTS,
  VERIFICATION_INPUT_NAMES,
  actionInputNames,
} from '../scripts/lib/verificationInputs.mjs'

const WORKFLOWS = '.github/workflows'
const ACTIONS = '.github/actions'

/**
 * The shell of one named step, so a test can run it instead of describing it.
 *
 * By indentation rather than a YAML parser, because this repository carries no
 * dependencies and adding one to read a file it already reads as text would be
 * a poor trade. Steps sit at four spaces, their keys at six, a block scalar's
 * body at eight — so the body is every following line indented past the keys,
 * and the first line that is not ends it.
 *
 * It throws on a missing step rather than returning empty. A helper that
 * silently yields nothing when a step is renamed would hand every case below it
 * an empty script to run, and an empty script exits 0.
 */
function stepScript(yaml, name) {
  const at = yaml.indexOf(`- name: ${name}`)
  if (at === -1) throw new Error(`no step named "${name}" — renamed, or removed`)
  const lines = yaml.slice(at).split('\n')
  const opens = lines.findIndex((line) => /^\s*run: \|/.test(line))
  if (opens === -1) throw new Error(`step "${name}" has no run: | block`)

  const body = []
  for (const line of lines.slice(opens + 1)) {
    if (line.trim() === '') {
      body.push('')
      continue
    }
    if (line.search(/\S/) < 8) break
    body.push(line.slice(8))
  }
  const script = body.join('\n').trim()
  if (script === '') throw new Error(`step "${name}" parsed to an empty script`)
  return script
}

const reusableChecks = readdirSync(WORKFLOWS).filter(
  (file) => file.startsWith('pr-check-') && file.endsWith('.yml'),
)

describe('reusable pr-check workflows', () => {
  it('there are some, so nothing below passes over an empty list', () => {
    assert.ok(
      reusableChecks.length >= 5,
      `found ${reusableChecks.length} pr-check workflows, expected at least 5`,
    )
  })

  for (const file of reusableChecks) {
    describe(file, () => {
      const text = readFileSync(join(WORKFLOWS, file), 'utf8')

      // The whole point of the org layer: a project upgrades its `uses:` line
      // and inherits the gate. A workflow that skipped this hands the project
      // a green check over nothing checked.
      it('runs the verification gate', () => {
        assert.match(
          text,
          /uses: gorfednet\/\.github\/\.github\/actions\/verification-gate@/,
          'Add the gate, or run scripts/add-verification-inputs.mjs',
        )
      })

      /**
       * All fourteen projects already inherit one of these workflows, so a
       * non-empty default would have turned the whole fleet red on the day
       * the gate landed — and a fleet-wide red is indistinguishable from a
       * fleet-wide outage, which is how a gate gets switched off rather than
       * adopted. Adoption is opt-in and per project.
       *
       * The opposite failure — "not yet" becoming permanent — is FLEET.md's
       * job, not this default's.
       */
      it('defaults the gate to off, so adoption is a decision', () => {
        const block = text.slice(text.indexOf('      verification-kit:'))
        const lines = block.split('\n').slice(0, 14)
        assert.ok(
          lines.some((l) => l.trim() === 'default: ""'),
          'verification-kit must default to empty; see FLEET.md for who has adopted',
        )
      })

      // Read from the same module the generator writes from. When these were
      // two lists, `source-dirs` was added here and not there, so the script
      // this test tells authors to run produced a workflow that failed this
      // test. V24: put the derivation where the second instance can reach it.
      it('exposes the inputs a project needs to configure it', () => {
        assert.ok(VERIFICATION_INPUT_NAMES.length >= 5, 'the input list is suspiciously short')
        for (const input of VERIFICATION_INPUT_NAMES) {
          assert.ok(text.includes(`      ${input}:`), `missing workflow input ${input}`)
        }
      })

      it('forwards every input to the gate, not just the ones it started with', () => {
        // An input a project can set and the gate never receives is worse
        // than no input: the configuration reads as applied.
        const step = text.slice(text.indexOf('- name: Verification gate'))
        for (const [input, key] of Object.entries(GATE_ARGUMENTS)) {
          assert.ok(
            step.includes(`${key}: \${{ inputs.${input} }}`),
            `the gate step drops ${input}; a project setting it would see no effect`,
          )
        }
      })

      // Rule V18. GitHub defaults a step to success(), so an unrelated earlier
      // failure — an artifact upload 403, say — silently switches the gate off
      // at exactly the moment it matters.
      it('does not let an earlier failure switch the gate off', () => {
        const step = text.slice(text.indexOf('- name: Verification gate'))
        assert.match(step.split('\n').slice(0, 3).join('\n'), /if: \$\{\{ !cancelled\(\)/)
      })
    })
  }
})

describe('verification-gate composite action', () => {
  const text = readFileSync(join(ACTIONS, 'verification-gate/action.yml'), 'utf8')

  it('is a composite action, so it can be dropped into any job', () => {
    assert.match(text, /using: composite/)
  })

  /**
   * The failure this catches is quiet in the worst way: the action grows an
   * input with a sensible default, no reusable workflow passes it through, and
   * because the default is sensible nothing ever goes red. The option reads as
   * configurable in the action's own documentation while no project can set
   * it. `rule-sources` sat like that across twelve adopting projects.
   */
  it('every input it declares can be set by a caller', () => {
    const declared = actionInputNames(text)
    const reachable = new Set(Object.values(GATE_ARGUMENTS))
    const unreachable = declared.filter((name) => !reachable.has(name))
    assert.deepEqual(
      unreachable,
      [],
      `the action declares ${unreachable.join(', ')}, which no reusable workflow ` +
        'passes through, so no project can set it. Add it to VERIFICATION_INPUTS ' +
        'and GATE_ARGUMENTS in scripts/lib/verificationInputs.mjs.',
    )
  })

  /**
   * Every step, not most of them. The failure this prevents is subtle: the
   * steps that most need `if:` are the assertions, and the assertions are the
   * ones placed last, which is precisely where an earlier failure reaches
   * them. Counting rather than sampling is the difference between a guard and
   * a spot check.
   */
  /**
   * These run the step's own shell rather than matching its text, which is a
   * departure from the rest of this file and worth the extra machinery here.
   * The step exists to turn one confusing failure into one clear one, and
   * whether it does that is a question about what the script decides — a
   * pattern match over the YAML would pass just as happily over a script that
   * decided the opposite.
   *
   * What it is for: `!cancelled()` (V18) means an early failure cannot switch
   * the gate off, so when the early failure is early enough to skip Build the
   * gate reads a publish set that was never produced. ssatcy.com's run turned
   * one false positive in the share-mount guard into eighteen ENOENTs from
   * three checkers, every one of them true and none of them the cause.
   */
  /**
   * Every check that was softened reports with a `::warning` and exits 0. The
   * property worth testing is the one that could regress silently: a refactor
   * that drops the `if !` wrapper turns a warning back into a failure that a
   * pull request cannot always fix, and nothing else would notice. These run
   * each step's own shell against a stub checker that fails, and against one
   * that passes, so both halves are watched.
   */
  describe('the softened steps warn and never fail the job', () => {
    const SOFTENED = [
      ['No generated files tracked in git', 'check-tracked-artifacts.mjs'],
      ['Page metadata is per-page and correct', 'check-page-metadata.mjs'],
      ['The social card is the image it says it is', 'check-og-image.mjs'],
      ['Error pages ship with the site', 'check-error-pages.mjs'],
      ['Paths are derived, not named', 'check-machine-paths.mjs'],
      ['Backlog describes reality', 'check-backlog.mjs'],
    ]

    const runWith = (name, checkerBody, extra = {}, env = {}) => {
      const kit = mkdtempSync(join(tmpdir(), 'gate-kit-'))
      try {
        mkdirSync(join(kit, 'bin'), { recursive: true })
        for (const [, file] of [...SOFTENED, ['', 'check-sitemap-pages.mjs'], ['', 'check-ai-use-version.mjs'], ['', 'check-footer-alignment.mjs'], ['', 'check-fail-closed.mjs'], ['', 'check-privacy-date.mjs'], ['', 'check-phone-bars.mjs']]) {
          writeFileSync(join(kit, 'bin', file), checkerBody, 'utf8')
        }
        let filled = stepScript(text, name)
        for (const [key, value] of Object.entries({
          'inputs.site-url': 'https://example.test',
          'inputs.require-jsonld': 'false',
          'inputs.metadata-pages': 'index.html',
          'inputs.publish-root': 'dist',
          'inputs.og-max-bytes': '300000',
          'inputs.error-page-root': 'dist',
          'inputs.error-page-markers': '',
          'inputs.sitemap-origin': 'https://example.test',
          'inputs.sitemap-files': '',
          'inputs.sitemap-allow-thin': '',
          'inputs.sitemap-min-words': '',
          'inputs.sitemap-slashless-dirs': '',
          'inputs.source-dirs': '',
          'inputs.allow-machine-paths': '',
          'inputs.backlog': 'docs/backlog.json',
          'inputs.require-ai-use-spec': 'false',
          ...extra,
        })) {
          filled = filled.replaceAll(`\${{ ${key} }}`, value)
        }
        // The one expression the loop above does not cover.
        filled = filled.replaceAll(
          "${{ inputs.require-jsonld == 'true' && '--require-jsonld' || '' }}",
          '',
        )
        filled = filled.replaceAll(
          "${{ inputs.og-content-addressed == 'true' && '--content-addressed' || '' }}",
          '',
        )
        filled = filled.replaceAll(
          "${{ inputs.require-ai-use-spec == 'true' && '--require' || '' }}",
          extra['inputs.require-ai-use-spec'] === 'true' ? '--require' : '',
        )
        // The flags GitHub gives `shell: bash`.
        const run = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', filled], {
          encoding: 'utf8',
          env: { ...process.env, VERIFICATION_GATE_KIT: kit, ...env },
        })
        return { code: run.status, output: `${run.stdout}${run.stderr}` }
      } finally {
        rmSync(kit, { recursive: true, force: true })
      }
    }

    for (const [name] of SOFTENED) {
      it(`${name}: a finding is a warning with the checker's output left visible, and exit 0`, () => {
        const { code, output } = runWith(name, 'console.log("CHECKER SAID THIS"); process.exit(1)\n')
        assert.equal(code, 0, output)
        assert.match(output, /CHECKER SAID THIS/)
        assert.equal(output.match(/::warning title=/g)?.length, 1, output)
        assert.doesNotMatch(output, /::error::/)
      })

      it(`${name}: a clean run prints no warning`, () => {
        const { code, output } = runWith(name, 'console.log("fine")\n')
        assert.equal(code, 0, output)
        assert.doesNotMatch(output, /::warning/)
      })
    }

    // The AI Use Levels version step is enforced (plan row 2.18a), so it is not in
    // SOFTENED. Its guards: the step sets its own ENFORCE env, the env makes a
    // failing checker fail the job, and --require reaches the checker only when
    // the caller asked.
    describe('AI Use Levels copy is the published version (enforced)', () => {
      const STEP = 'AI Use Levels copy is the published version'
      const failing = 'console.log("CHECKER SAID THIS"); process.exit(1)\n'

      it('sets AI_USE_VERSION_ENFORCE=1 in the step itself, so no caller has to', () => {
        const block = text.slice(text.indexOf(`- name: ${STEP}`))
        const step = block.slice(0, block.indexOf('\n    - name:', 10))
        assert.match(step, /\n      env:\n        AI_USE_VERSION_ENFORCE: "1"\n/)
      })

      it('with ENFORCE=1 a failing checker is an ::error and exit 1, output left visible', () => {
        const { code, output } = runWith(STEP, failing, {}, { AI_USE_VERSION_ENFORCE: '1' })
        assert.equal(code, 1, output)
        assert.match(output, /CHECKER SAID THIS/)
        assert.match(output, /::error title=AI Use Levels copy is the published version::/)
        assert.doesNotMatch(output, /::warning/)
      })

      it('with ENFORCE unset the same failure stays a warning and exit 0 (the branch is the switch)', () => {
        const { code, output } = runWith(STEP, failing, {}, { AI_USE_VERSION_ENFORCE: '' })
        assert.equal(code, 0, output)
        assert.match(output, /::warning title=AI Use Levels copy is the published version::/)
      })

      it('a clean run prints no warning and exits 0 under ENFORCE=1', () => {
        const { code, output } = runWith(STEP, 'console.log("fine")\n', {}, { AI_USE_VERSION_ENFORCE: '1' })
        assert.equal(code, 0, output)
        assert.doesNotMatch(output, /::warning|::error/)
      })

      it('passes --require only when require-ai-use-spec is "true"', () => {
        const argv = 'console.log("ARGS:" + process.argv.slice(2).join("|"))\n'
        const off = runWith(STEP, argv)
        assert.match(off.output, /ARGS:\n|ARGS:$/m, off.output)
        const on = runWith(STEP, argv, { 'inputs.require-ai-use-spec': 'true' })
        assert.match(on.output, /ARGS:--require/, on.output)
      })
    })

    // Plan row 1.488. Enforced: the workflow file is what the pull request changes.
    describe('No runner falls back to a hosted one (enforced)', () => {
      const STEP = 'No runner falls back to a hosted one'

      it('a finding, or a run that could not read, is an ::error and exit 1', () => {
        for (const status of [1, 2]) {
          const { code, output } = runWith(STEP, `console.log("CHECKER SAID THIS"); process.exit(${status})\n`)
          assert.equal(code, 1, output)
          assert.match(output, /CHECKER SAID THIS[\s\S]*::error title=No runner falls back to a hosted one::/)
        }
      })

      it('a clean run exits 0, and every caller gets the step with no input to set', () => {
        const { code, output } = runWith(STEP, 'console.log("fine")\n')
        assert.equal(code, 0, output)
        assert.match(text, /- name: No runner falls back to a hosted one\n      if: \$\{\{ !cancelled\(\) \}\}\n/)
      })
    })

    // Plan row 1.215. The footer alignment step carries no softening of its own: the config's
    // mode decides, so the step has to exit with the checker's code. A deleted step, an `|| true`
    // or a continue-on-error turns every enforcing site's check into decoration.
    describe('Footer items align', () => {
      const STEP = 'Footer items align'
      const block = text.slice(text.indexOf(`- name: ${STEP}`))
      const step = block.slice(0, block.indexOf('\n    - name:', 10))

      it('is gated on the config input and keeps !cancelled()', () => {
        assert.match(step, /if: \$\{\{ !cancelled\(\) && inputs\.footer-align-config != '' \}\}/)
      })

      it('runs the checker with --config and cannot swallow its exit code', () => {
        assert.match(step, /check-footer-alignment\.mjs" --config "\$\{\{ inputs\.footer-align-config \}\}"/)
        assert.doesNotMatch(step, /\|\|\s*(true|:|exit 0)|continue-on-error|set \+e/)
      })

      it('fails the step when the checker exits 2 (could not run) or 1 (findings)', () => {
        for (const code of [1, 2]) {
          const { code: got, output } = runWith(STEP, `console.log("CHECKER SAID THIS"); process.exit(${code})\n`, { 'inputs.footer-align-config': 'verification-kit/footer-align.json' })
          assert.equal(got, code, output)
          assert.match(output, /CHECKER SAID THIS/)
        }
      })

      it('passes the config path as --config', () => {
        const { code, output } = runWith(STEP, 'console.log("ARGS:" + process.argv.slice(2).join("|"))\n', { 'inputs.footer-align-config': 'verification-kit/footer-align.json' })
        assert.equal(code, 0, output)
        assert.match(output, /ARGS:--config\|verification-kit\/footer-align\.json/)
      })
    })

    // Plan row 2.17. Like the footer step it has no softening of its own: the config's mode
    // decides. It fetches first, and a fetch that never lands is a failure, not a pass.
    describe('Privacy date moves with the policy text', () => {
      const STEP = 'Privacy date moves with the policy text'
      const block = text.slice(text.indexOf(`- name: ${STEP}`))
      const step = block.slice(0, block.indexOf('\n    #', 10))
      const CONFIG_INPUT = { 'inputs.privacy-date-config': 'docs/privacy-date.config.json' }

      /** Run the step with a stub `git` whose first `failures` fetches fail, and no real sleep. */
      const runStep = (checkerBody, { failures = 0, shallow = false } = {}) => {
        const bin = mkdtempSync(join(tmpdir(), 'gate-git-'))
        try {
          const count = join(bin, 'fetches')
          writeFileSync(join(bin, 'git'), `#!/bin/bash
if [ "$1" = rev-parse ]; then echo ${shallow}; exit 0; fi
echo "$*" >> "${count}"
[ "$(wc -l < "${count}")" -gt ${failures} ]
`, { mode: 0o755 })
          writeFileSync(join(bin, 'sleep'), '#!/bin/bash\n', { mode: 0o755 })
          const result = runWith(STEP, checkerBody, CONFIG_INPUT, { PATH: `${bin}:${process.env.PATH}`, PRIVACY_BASE_REF: 'main' })
          return { ...result, fetches: readFileSync(count, 'utf8').trim().split('\n') }
        } finally {
          rmSync(bin, { recursive: true, force: true })
        }
      }

      it('is gated on the config input, keeps !cancelled() and reads no switch from the environment', () => {
        assert.match(step, /if: \$\{\{ !cancelled\(\) && inputs\.privacy-date-config != '' \}\}/)
        assert.doesNotMatch(text, /PRIVACY_DATE_ENFORCE/)
        assert.doesNotMatch(step, /\|\|\s*(true|:|exit 0)|continue-on-error|set \+e|::warning/)
      })

      it("exits with the checker's own code, output left visible", () => {
        for (const code of [0, 1, 2]) {
          const { code: got, output, fetches } = runStep(`console.log("ARGS:" + process.argv.slice(2).join("|")); process.exit(${code})\n`)
          assert.equal(got, code, output)
          assert.match(output, /ARGS:--config\|docs\/privacy-date\.config\.json\|--base\|origin\/main/)
          assert.equal(fetches.length, 1)
        }
      })

      it('tries a failed fetch again, and goes on when it lands', () => {
        const { code, output, fetches } = runStep('console.log("CHECKER RAN")\n', { failures: 2 })
        assert.equal(code, 0, output)
        assert.match(output, /CHECKER RAN/)
        assert.equal(fetches.length, 3)
      })

      it('deepens a shallow clone, then fetches the base', () => {
        const { code, output, fetches } = runStep('console.log("CHECKER RAN")\n', { shallow: true })
        assert.equal(code, 0, output)
        assert.match(output, /CHECKER RAN/)
        assert.deepEqual(fetches, ['fetch --no-tags --unshallow origin', 'fetch --no-tags origin +refs/heads/main:refs/remotes/origin/main'])
      })

      it('fails, without running the checker, when the fetch never lands', () => {
        for (const shallow of [false, true]) {
          const { code, output, fetches } = runStep('console.log("CHECKER RAN")\n', { failures: 99, shallow })
          assert.equal(code, 2, output)
          assert.match(output, /::error title=Privacy date::the (base branch main|clone) could not be .* after three tries/)
          assert.doesNotMatch(output, /CHECKER RAN/)
          assert.equal(fetches.length, 3)
          assert.equal(fetches[0].includes('--unshallow'), shallow)
        }
      })
    })

    describe("A change to a phone's bars was run in real Safari", () => {
      const STEP = "A change to a phone's bars was run in real Safari"
      const block = text.slice(text.indexOf(`- name: ${STEP}`))
      const step = block.slice(0, block.indexOf('\n    - name:', 10))

      /** Run the step with a stub `git`, whose HEAD is `head` and whose first `failures` fetches fail. */
      const runStep = (code, { head = 'merge', shallow = true, failures = 0 } = {}) => {
        const bin = mkdtempSync(join(tmpdir(), 'gate-git-'))
        try {
          const count = join(bin, 'fetches')
          writeFileSync(count, '')
          writeFileSync(join(bin, 'git'), `#!/bin/bash
if [ "$2" = HEAD ]; then echo ${head}; exit 0; fi
if [ "$1" = rev-parse ]; then echo ${shallow}; exit 0; fi
echo "$*" >> "${count}"
[ "$(wc -l < "${count}")" -gt ${failures} ]
`, { mode: 0o755 })
          writeFileSync(join(bin, 'sleep'), '#!/bin/bash\n', { mode: 0o755 })
          const result = runWith(STEP, `console.log("ARGS:" + process.argv.slice(2).join("|")); process.exit(${code})\n`, {}, { PATH: `${bin}:${process.env.PATH}`, GITHUB_SHA: 'merge', BARS_BASE_REF: 'main' })
          return { ...result, fetches: readFileSync(count, 'utf8').split('\n').filter(Boolean) }
        } finally {
          rmSync(bin, { recursive: true, force: true })
        }
      }

      it('runs on every pull request, for every caller, with the body passed as data', () => {
        assert.match(step, /if: \$\{\{ !cancelled\(\) && github\.event_name == 'pull_request' \}\}/)
        assert.match(step, /PR_BODY: \$\{\{ github\.event\.pull_request\.body \}\}/)
        assert.doesNotMatch(step.slice(step.indexOf('run: |')), /\$\{\{/)
        assert.doesNotMatch(step, /\|\|\s*(true|:|exit 0)|continue-on-error|set \+e/)
      })

      it("exits with the checker's own code, output left visible", () => {
        for (const code of [0, 1, 2]) {
          const { code: got, output, fetches } = runStep(code)
          assert.equal(got, code, output)
          assert.match(output, /ARGS:--base\|HEAD\^1/)
          assert.equal(/::error title=Phone bars::/.test(output), code !== 0)
          assert.deepEqual(fetches, ['fetch --no-tags --depth=2 origin merge'])
        }
      })

      it('never cuts a full clone short, and reads the base branch when HEAD is not the merge commit', () => {
        assert.deepEqual(runStep(0, { shallow: false }).fetches, [])
        const other = runStep(0, { head: 'branch-tip' })
        assert.match(other.output, /ARGS:--base\|origin\/main/)
        assert.deepEqual(other.fetches, ['fetch --no-tags --unshallow origin', 'fetch --no-tags origin +refs/heads/main:refs/remotes/origin/main'])
      })

      it('fails, without running the checker, when the fetch never lands', () => {
        const { code, output, fetches } = runStep(0, { failures: 99 })
        assert.equal(code, 2, output)
        assert.doesNotMatch(output, /ARGS:/)
        assert.equal(fetches.length, 3)
      })
    })

    it('passes each waiver through as a separate --allow argument', () => {
      const { code, output } = runWith(
        'Paths are derived, not named',
        'console.log(process.argv.slice(2).join("|"))\n',
        { 'inputs.allow-machine-paths': 'one two' },
      )
      assert.equal(code, 0, output)
      assert.match(output, /--allow\|one\|--allow\|two/)
    })

    it('passes the origin and the publish root to the sitemap checker', () => {
      const { code, output } = runWith(
        'Sitemap lists only pages worth indexing',
        'console.log(process.argv.slice(2).join("|"))\n',
      )
      assert.equal(code, 0, output)
      assert.match(output, /--root\|dist\|--origin\|https:\/\/example\.test/)
    })

    it('fails, not warns, when sitemap-origin is set and publish-root is not (V77)', () => {
      const { code, output } = runWith(
        'Sitemap lists only pages worth indexing',
        'console.log("CHECKER RAN"); process.exit(1)\n',
        { 'inputs.publish-root': '' },
      )
      assert.equal(code, 1, output)
      assert.match(output, /::error title=Sitemap check inputs agree::sitemap-origin is set but publish-root is empty/)
      assert.doesNotMatch(output, /CHECKER RAN/)
    })

    it('the sitemap step fails the job on a finding, keeping the checker output (V77, proposed level)', () => {
      const { code, output } = runWith(
        'Sitemap lists only pages worth indexing',
        'console.log("CHECKER SAID THIS"); process.exit(1)\n',
      )
      assert.equal(code, 1, output)
      assert.match(output, /CHECKER SAID THIS/)
      assert.match(output, /::error title=Sitemap lists only pages worth indexing/)
      assert.doesNotMatch(output, /::warning/)
    })

    it('the sitemap step is quiet and exits 0 when the checker passes', () => {
      const { code, output } = runWith('Sitemap lists only pages worth indexing', 'console.log("fine")\n')
      assert.equal(code, 0, output)
      assert.doesNotMatch(output, /::warning|::error/)
    })

    it('passes each sitemap file, thin-page waiver and the word floor as separate arguments', () => {
      const { code, output } = runWith(
        'Sitemap lists only pages worth indexing',
        'console.log(process.argv.slice(2).join("|"))\n',
        {
          'inputs.sitemap-files': 'sitemap.xml en/sitemap.xml',
          'inputs.sitemap-allow-thin': '/legal /contact',
          'inputs.sitemap-min-words': '80',
          'inputs.sitemap-slashless-dirs': 'true',
        },
      )
      assert.equal(code, 0, output)
      assert.match(
        output,
        /--sitemap\|sitemap\.xml\|--sitemap\|en\/sitemap\.xml\|--allow-thin\|\/legal\|--allow-thin\|\/contact\|--min-words\|80/,
      )
    })

    it('passes no optional flag when the optional inputs are empty', () => {
      const { code, output } = runWith(
        'Sitemap lists only pages worth indexing',
        'console.log("CHECKER RAN " + process.argv.slice(2).join("|"))\n',
      )
      assert.equal(code, 0, output)
      assert.match(output, /CHECKER RAN --root\|dist\|--origin\|https:\/\/example\.test/)
      assert.doesNotMatch(output, /--sitemap|--allow-thin|--min-words|--slashless-dirs/)
      assert.match(
        runWith('Sitemap lists only pages worth indexing', 'console.log(process.argv.slice(2).join("|"))\n', {
          'inputs.sitemap-slashless-dirs': 'true',
        }).output,
        /^--slashless-dirs\|--root/m,
      )
      const bad = runWith('Sitemap lists only pages worth indexing', 'console.log("CHECKER RAN")\n', {
        'inputs.sitemap-slashless-dirs': 'yes',
      })
      assert.equal(bad.code, 1, bad.output)
      assert.doesNotMatch(bad.output, /CHECKER RAN/)
    })

    it('fails when a sitemap input is set but sitemap-origin is empty, and does not run the checker', () => {
      for (const input of ['sitemap-files', 'sitemap-allow-thin', 'sitemap-min-words', 'sitemap-slashless-dirs']) {
        const { code, output } = runWith(
          'Sitemap lists only pages worth indexing',
          'console.log("CHECKER RAN")\n',
          { 'inputs.sitemap-origin': '', [`inputs.${input}`]: '1' },
        )
        assert.equal(code, 1, `${input}: ${output}`)
        assert.match(output, /sitemap-origin is empty/)
        assert.doesNotMatch(output, /CHECKER RAN/)
      }
    })

    it('runs the sitemap step when any sitemap input is set, and for no caller that sets none', () => {
      const guard = text.match(/- name: Sitemap lists only pages worth indexing\n\s+if: (.*)\n/)
      assert.ok(guard, 'sitemap step has no if:')
      for (const input of ['sitemap-origin', 'sitemap-files', 'sitemap-allow-thin', 'sitemap-min-words', 'sitemap-slashless-dirs']) {
        assert.ok(guard[1].includes(`inputs.${input} != ''`), `${input} does not opt the step in`)
      }
      assert.ok(!guard[1].includes('inputs.publish-root'), 'publish-root alone must not opt a caller in')
    })

    it('names a could-not-run failure as well as a bad page', () => {
      assert.match(text, /::error title=Sitemap lists only pages worth indexing::The sitemap check failed or could not run/)
    })

    it('carries no grace-date logic: a dated tripwire is not something a pull request can change', () => {
      assert.doesNotMatch(text, /GRACE_UNTIL|MACHINE_PATHS_TODAY/)
    })
  })

  describe('the metadata inputs step', () => {
    const script = stepScript(text, 'Metadata and social-card inputs agree')
    const runWith = ({ url = '', pages = '', root = '' }) => {
      const filled = script
        .replaceAll('${{ inputs.site-url }}', url)
        .replaceAll('${{ inputs.metadata-pages }}', pages)
        .replaceAll('${{ inputs.publish-root }}', root)
      const run = spawnSync('bash', ['-c', filled], { encoding: 'utf8' })
      return { code: run.status, output: `${run.stdout}${run.stderr}` }
    }

    it('warns, exit 0, for pages without a site-url', () => {
      const { code, output } = runWith({ pages: 'index.html', root: 'dist' })
      assert.equal(code, 0, output)
      assert.equal(output.match(/::warning title=/g)?.length, 1, output)
      assert.match(output, /Set site-url/)
    })

    it('warns for a site-url with no pages, and for pages with no publish-root', () => {
      assert.match(runWith({ url: 'https://x.test' }).output, /::warning/)
      assert.match(runWith({ url: 'https://x.test', pages: 'index.html' }).output, /Set publish-root/)
    })

    it('is silent when the three agree, or none is set', () => {
      assert.doesNotMatch(runWith({ url: 'https://x.test', pages: 'a.html', root: 'dist' }).output, /::warning/)
      assert.doesNotMatch(runWith({}).output, /::warning/)
    })
  })

  describe('the gate locates the kit in its own checkout', () => {
    const script = stepScript(text, 'Locate the kit this gate runs')
    const actionDir = join(process.cwd(), ACTIONS, 'verification-gate')

    // This is the verification of the relative path: the real action directory
    // of this repository, run through the step's own shell, must land on the
    // real kit. If the action moves or the kit is renamed, this fails.
    it('resolves github.action_path/../../../templates/verification-kit to the real kit', () => {
      const envFile = join(mkdtempSync(join(tmpdir(), 'gate-env-')), 'env')
      writeFileSync(envFile, '', 'utf8')
      const filled = script.replaceAll('${{ github.action_path }}', actionDir)
      const run = spawnSync('bash', ['-c', filled], {
        encoding: 'utf8',
        env: { ...process.env, GITHUB_ENV: envFile },
      })
      assert.equal(run.status, 0, `${run.stdout}${run.stderr}`)
      const written = readFileSync(envFile, 'utf8').trim()
      assert.equal(
        written,
        `VERIFICATION_GATE_KIT=${realpathSync(join(process.cwd(), 'templates/verification-kit'))}`,
      )
    })

    it('fails loudly, blaming the action ref, when the kit is not there', () => {
      const envFile = join(mkdtempSync(join(tmpdir(), 'gate-env-')), 'env')
      writeFileSync(envFile, '', 'utf8')
      const fake = mkdtempSync(join(tmpdir(), 'gate-fake-'))
      try {
        mkdirSync(join(fake, 'a/b/c'), { recursive: true })
        mkdirSync(join(fake, 'templates/verification-kit'), { recursive: true })
        const filled = script.replaceAll('${{ github.action_path }}', join(fake, 'a/b/c'))
        const run = spawnSync('bash', ['-c', filled], {
          encoding: 'utf8',
          env: { ...process.env, GITHUB_ENV: envFile },
        })
        assert.equal(run.status, 1)
        assert.match(`${run.stdout}${run.stderr}`, /broken at the ref/)
      } finally {
        rmSync(fake, { recursive: true, force: true })
      }
    })

    // Bugbot on #44: with no kit folder at all, `cd` failed under `set -e`
    // and ended the step before the message that says whose fault it is.
    it('says the same when the kit folder is missing altogether', () => {
      const envFile = join(mkdtempSync(join(tmpdir(), 'gate-env-')), 'env')
      writeFileSync(envFile, '', 'utf8')
      const fake = mkdtempSync(join(tmpdir(), 'gate-fake-'))
      try {
        mkdirSync(join(fake, 'a/b/c'), { recursive: true })
        const filled = script.replaceAll('${{ github.action_path }}', join(fake, 'a/b/c'))
        const run = spawnSync('bash', ['-c', filled], {
          encoding: 'utf8',
          env: { ...process.env, GITHUB_ENV: envFile },
        })
        assert.equal(run.status, 1)
        assert.match(`${run.stdout}${run.stderr}`, /::error::The verification kit was not found .*broken at the ref/)
        assert.equal(readFileSync(envFile, 'utf8'), '')
      } finally {
        rmSync(fake, { recursive: true, force: true })
      }
    })
  })

  describe('the publish-set precondition', () => {
    const script = stepScript(text, 'The publish set the gate was asked to read exists')

    const runWith = ({ publishRoot = '', errorPageRoot = '' }) => {
      const filled = script
        .replaceAll('${{ inputs.publish-root }}', publishRoot)
        .replaceAll('${{ inputs.error-page-root }}', errorPageRoot)
      const run = spawnSync('bash', ['-c', filled], { encoding: 'utf8' })
      return { code: run.status, output: `${run.stdout}${run.stderr}` }
    }

    it('warns once, naming the skipped build, when the directory is absent, and does not fail', () => {
      const { code, output } = runWith({ publishRoot: join(tmpdir(), 'gate-absent-dir') })
      assert.equal(code, 0, output)
      assert.match(output, /there is no such directory/)
      assert.match(output, /if Build did not run, that is why/)
      assert.equal(output.match(/::warning/g).length, 1, `expected one warning, got: ${output}`)
      assert.doesNotMatch(output, /::error::/)
    })

    it('warns when the directory exists but the build produced nothing', () => {
      const empty = mkdtempSync(join(tmpdir(), 'gate-empty-'))
      try {
        const { code, output } = runWith({ publishRoot: empty })
        assert.equal(code, 0, output)
        assert.match(output, /::warning/)
        assert.match(output, /contains no files/)
      } finally {
        rmSync(empty, { recursive: true, force: true })
      }
    })

    it('passes over a real publish set, so it cannot block a healthy run', () => {
      const built = mkdtempSync(join(tmpdir(), 'gate-built-'))
      try {
        writeFileSync(join(built, 'index.html'), '<!doctype html>', 'utf8')
        const { code, output } = runWith({ publishRoot: built })
        assert.equal(code, 0, output)
        assert.doesNotMatch(output, /::warning/)
      } finally {
        rmSync(built, { recursive: true, force: true })
      }
    })

    /**
     * Both roots, because a caller can set either. Checking only the first
     * would leave error-page-root reporting its absence one file at a time,
     * which is the behaviour being replaced.
     */
    it('checks error-page-root too, not only publish-root', () => {
      const built = mkdtempSync(join(tmpdir(), 'gate-built-'))
      try {
        writeFileSync(join(built, 'index.html'), '<!doctype html>', 'utf8')
        const { code, output } = runWith({
          publishRoot: built,
          errorPageRoot: join(tmpdir(), 'gate-absent-errors'),
        })
        assert.equal(code, 0, output)
        assert.match(output, /::warning/)
        assert.match(output, /gate-absent-errors/)
      } finally {
        rmSync(built, { recursive: true, force: true })
      }
    })

    it('does nothing when neither root was asked for', () => {
      const { code, output } = runWith({})
      assert.equal(code, 0, output)
      assert.doesNotMatch(output, /::(error|warning)/)
    })

    /**
     * The step must not be reachable only on the happy path, for the same
     * reason every other step in this action carries `!cancelled()`: the run
     * that most needs this message is the one where an earlier step already
     * failed.
     */
    it('runs even after an earlier step failed', () => {
      const step = text.slice(text.indexOf('- name: The publish set the gate was asked to read exists'))
      const condition = /if: \$\{\{ ([^\n]+) \}\}/.exec(step)
      assert.ok(condition, 'the step has no if:')
      assert.match(condition[1], /!cancelled\(\)/)
    })
  })

  it('gives every step an if: that survives an earlier failure', () => {
    const steps = text.split('\n').filter((line) => /^    - name: /.test(line))
    assert.ok(steps.length >= 5, `parsed ${steps.length} steps, expected at least 5`)

    // Only real `if:` keys. The prose above the steps names the same
    // expression, and counting it would let one unguarded step hide behind a
    // comment that says they are all guarded — a claim about verification
    // read as verification, which is rule V20.
    const guarded = text
      .split('\n')
      .filter((line) => /^\s*if: \$\{\{ !cancelled\(\)/.test(line))
    assert.equal(
      guarded.length,
      steps.length,
      `${steps.length} steps but ${guarded.length} carry "if: \${{ !cancelled()". ` +
        'A verification step ordered behind something that can fail for an unrelated ' +
        'reason is not a gate.',
    )
  })

  /**
   * The gate runs the kit from its own checkout, so the consumer's vendored
   * copy is neither required, drift-checked nor self-tested on every pull
   * request. This pins the removals: a step that came back would put a check on
   * every consumer's PR that the PR cannot change.
   */
  it('does not check, drift-test or self-test the consumer copy of the kit', () => {
    for (const removed of [
      'Verification kit is present',
      'Kit is current and unmodified',
      'The kit works in this repository',
      'Rule citations resolve',
    ]) {
      assert.ok(!text.includes(`- name: ${removed}`), `"${removed}" is back in the gate`)
    }
    assert.doesNotMatch(text, /check-kit-drift|check-rule-citations/)
  })

  it('never reads the kit input: the kit comes from the action checkout', () => {
    assert.doesNotMatch(text, /\$\{\{ inputs\.kit \}\}/)
    assert.doesNotMatch(text, /\$\{\{ inputs\.rule-sources \}\}/)
    assert.ok(actionInputNames(text).includes('kit'), 'the kit input must stay declared')
  })

  it('keeps the executed-count assertion enforced, not softened', () => {
    const step = text.slice(text.indexOf('- name: Assert the tests actually ran'))
    assert.match(step, /assert-tests-executed\.mjs/)
    assert.doesNotMatch(step, /::warning|if ! node/)
  })

  // V5: an unanchored contains on an identifier, converted to a behaviour
  // assertion. `text.includes(script)` was satisfied by any mention anywhere —
  // a comment, or an `::error::` message quoting the filename it had just
  // failed to run. It passed only because the comments above name these
  // scripts without the `.mjs` suffix, which is luck, not a guard. Replacing
  // the check-og-image invocation with `echo "::error::check-og-image.mjs ..."`
  // kept the old assertion green. A line that starts with `node` is the
  // narrowest subject that can actually run one.
  it('runs each kit check by name, so a renamed script fails loudly', () => {
    const invokes = (script) =>
      text
        .split('\n')
        .some(
          (line) =>
            /^\s*(run:\s*)?(if ! )?node\s/.test(line) &&
            line.includes(`$VERIFICATION_GATE_KIT/bin/${script}"`),
        )

    for (const script of [
      'check-tracked-artifacts.mjs',
      'check-page-metadata.mjs',
      'check-og-image.mjs',
      'check-error-pages.mjs',
      'check-machine-paths.mjs',
      'check-ai-use-version.mjs',
      'check-backlog.mjs',
      'assert-tests-executed.mjs',
    ]) {
      assert.ok(invokes(script), `the gate never runs ${script}`)
    }
  })
})

/**
 * Nine sites are watched by this one file, and a monitor is the last thing
 * that should be taken on trust: when it fails silently nobody finds out until
 * a person happens to load the site. Three of its shapes were exactly that.
 */
describe('production-healthcheck workflow', () => {
  const text = readFileSync(join(WORKFLOWS, 'production-healthcheck.yml'), 'utf8')

  /**
   * The worst of the three. The step read `if [[ ! -f e2e/smoke.spec.ts ]];
   * then echo "skipping"; exit 0; fi`, so renaming or moving a spec ended live
   * monitoring for that project and printed a tick while doing it. Five
   * projects had run-playwright at its default of true.
   */
  it('fails when asked for a live smoke it cannot find', () => {
    const step = text.slice(text.indexOf('- name: Playwright live smoke'))
    assert.match(step, /does not exist/)
    assert.match(step, /exit 1/)
    assert.doesNotMatch(
      step.slice(0, step.indexOf('npx playwright')),
      /exit 0/,
      'a missing spec must fail; opting out is run-playwright: false',
    )
  })

  it('counts what the live smoke executed, since a filtered suite exits 0', () => {
    assert.match(text, /Assert the live smoke actually ran/)
    assert.match(text, /executed no specs|assert-tests-executed\.mjs/)
  })

  // Row 1.632. A Node that refuses the flag exits before any test runs, and a
  // canary reads that exit as "caught".
  it('runs on a Node that takes the flag the whole-file canaries of this suite use', () => {
    const flag = '--experimental-test-isolation=none'
    const { canaries } = JSON.parse(readFileSync('canaries.json', 'utf8'))
    const whole = canaries.filter((c) => /^node --test .*test\/orgWorkflows\.test\.mjs/.test(c.command) && !c.command.includes('--test-name-pattern'))
    assert.ok(whole.length > 0, 'no whole-file canary found; this assertion has stopped reading what it names')
    for (const c of whole) assert.ok(c.command.includes(flag), `${c.id} sends this suite's report through a pipe Node 22 can hang on`)
    const run = spawnSync(process.execPath, [flag, '-e', '0'], { encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr)
  })

  /**
   * The floor on this repository's own suite was unguarded, which is why it
   * stayed at 50 while the suite grew to 292 — nothing compared the two, so the
   * number kept reading as a gate long after it had stopped being one. It would
   * have passed with five of sixteen test files deleted.
   *
   * Guarded here the same way the consumer gate's floor is guarded, and stated as
   * a lower bound on the floor rather than an exact value so raising it stays
   * easy and lowering it has to come past this assertion.
   */
  it('holds its own suites to a floor near the real count (plan row 1.219)', () => {
    const kit = readFileSync(join(WORKFLOWS, 'verification-kit.yml'), 'utf8')
    // Counts come from node:test's TAP summary inside ci-tool-tests.sh, not a grep of `ok` lines.
    const floorOf = (dir) => {
      // A real step line only: `run:` at the start of the line, so a commented-out invocation never satisfies this.
      const m = new RegExp(`^\\s+run: bash scripts/ci-tool-tests\\.sh ${dir.replace('.', '\\.')} (\\d+) \\d+$`, 'm').exec(kit)
      assert.ok(m, `no floor found on the ${dir} suite run`)
      return Number(m[1])
    }
    // Runner counts: 841 kit tests, 2,445 org guards. A floor below 90% of either passes with a tenth deleted.
    assert.ok(floorOf('templates/verification-kit') >= 757, 'the kit suite floor is too far under its count')
    assert.ok(floorOf('.') >= 2200, 'the org guards floor is too far under its count')
    assert.ok(!/^\s+run: node --test[^\n]*'test\/\*\.test\.mjs'/m.test(kit), 'the org guards run bare, with no executed count')
  })

  /**
   * The live card check, guarded the same way the pr-check gate's checks are and
   * for the reason recorded there: a workflow can name a script in a comment or
   * quote it in an error message while never running it, and the assertion that
   * only searched for the filename stayed green when the invocation was replaced
   * with an echo. A line beginning with `node` is the narrowest subject that can
   * actually run one.
   */
  describe('live og:image check', () => {
    // This step only: the headers step after it carries the same lines, which would keep these cases green.
    const from = text.indexOf('- name: The card a scraper receives')
    const step = text.slice(from, text.indexOf('- name: ', from + 1))

    it('is wired into this workflow at all', () => {
      assert.notEqual(
        text.indexOf('- name: The card a scraper receives'),
        -1,
        'the step is gone, so nothing fetches the live card',
      )
    })

    /**
     * Two halves, because this step reaches the script through a variable and
     * neither half is sufficient. Searching for the filename passes over a
     * comment or an `::error::` message that quotes it — the mutation that kept
     * the pr-check version of this assertion green. Searching for a bare `node`
     * line passes over one running something else entirely. So: the variable is
     * bound to this script, and a line beginning with `node` runs that variable.
     */
    it('invokes the checker rather than mentioning it', () => {
      assert.match(
        step,
        /^\s*checker=verification-kit\/bin\/check-live-og-image\.mjs\s*$/m,
        'nothing binds the checker path to check-live-og-image.mjs',
      )
      const invoked = step
        .split('\n')
        .some((line) => /^\s*node\s/.test(line) && line.includes('"$checker"'))
      assert.ok(invoked, 'no line starting with node runs "$checker"')
    })

    /**
     * Same rule as the Playwright smoke: asking for a check and not having its
     * script is a failure, never a skip. Opting out is `expect-og-image: false`,
     * which is a decision readable off the caller's workflow rather than a tick
     * printed over a file that was not there.
     */
    it('fails when the kit it needs is absent rather than skipping', () => {
      const beforeInvocation = step.slice(0, step.indexOf('node "$checker"'))
      assert.match(beforeInvocation, /is not vendored/)
      assert.match(beforeInvocation, /exit 1/)
      assert.doesNotMatch(
        beforeInvocation,
        /exit 0/,
        'a missing checker must fail; opting out is expect-og-image: false',
      )
    })

    /**
     * The floor is what stops the run shrinking in silence. A comma list that
     * parsed to one path, or a checker invoked with no --page at all, would
     * otherwise print a tick over less than was asked for — the shape every
     * anti-vacuous floor in this kit exists for.
     */
    it('gives the checker a floor equal to the paths it was asked for', () => {
      assert.match(step, /--min-pages "\$count"/)
      assert.match(step, /parsed to nothing/)
    })
  })

  describe('live security headers check', () => {
    const NAME = 'Live pages serve the security headers'

    it('runs after an earlier failure, and only for a caller that asks', () => {
      const step = text.slice(text.indexOf(`- name: ${NAME}`))
      assert.match(step, /^.*\n\s+if: \$\{\{ !cancelled\(\) && inputs\.expect-security-headers \}\}\n/)
      assert.match(step, /\n\s+SECURITY_HEADER_PAGES: \$\{\{ inputs\.security-header-pages \}\}\n\s+SITE_URL: \$\{\{ inputs\.site-url \}\}\n/)
      assert.match(text, /\n      expect-security-headers:\n(?: {8}.*\n)*? {8}default: false\n/)
    })

    /** The step's own script, over a stand-in checker that prints the arguments it was given. */
    const runWith = (pages, { vendored = true, code = 0 } = {}) => {
      const dir = mkdtempSync(join(tmpdir(), 'sec-headers-'))
      try {
        if (vendored) {
          mkdirSync(join(dir, 'verification-kit/bin'), { recursive: true })
          writeFileSync(
            join(dir, 'verification-kit/bin/check-security-headers.mjs'),
            `console.log(JSON.stringify(process.argv.slice(2))); process.exit(${code})`,
          )
        }
        const script = stepScript(text, NAME)
        assert.doesNotMatch(script, /\$\{\{/, 'inputs reach the script through env, never spliced into the shell')
        const env = { ...process.env, SECURITY_HEADER_PAGES: pages, SITE_URL: 'https://example.test' }
        return spawnSync('bash', ['--noprofile', '--norc', '-c', script], { cwd: dir, encoding: 'utf8', env })
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
    const asked = ['--site-url', 'https://example.test', '--page', '/', '--page', '/a.css', '--min-pages', '2']

    it('passes every listed path to the checker, on one line or several', () => {
      for (const pages of ['/,/a.css', ' / , /a.css ,', '/,\n/a.css\n', '/\n/a.css', '\t/\n\n  /a.css\n']) {
        const run = runWith(pages)
        assert.equal(run.status, 0, run.stderr)
        assert.deepEqual(JSON.parse(run.stdout), asked, JSON.stringify(pages))
      }
    })

    it('hands an odd path over as written, never dropping it', () => {
      const run = runWith(`-n,/a b,/it's`)
      assert.equal(run.status, 0, run.stderr)
      const want = ['--page', '-n', '--page', '/a b', '--page', `/it's`, '--min-pages', '3']
      assert.deepEqual(JSON.parse(run.stdout).slice(2), want)
    })

    it('is red when the checker is, when the kit is absent, and when the list is empty', () => {
      assert.equal(runWith('/', { code: 1 }).status, 1)
      const absent = runWith('/', { vendored: false })
      assert.equal(absent.status, 1)
      assert.match(absent.stdout, /is not vendored/)
      for (const pages of ['', ' , ']) {
        const empty = runWith(pages)
        assert.equal(empty.status, 1)
        assert.match(empty.stdout, /parsed to nothing/)
      }
    })
  })

  /**
   * A step that runs after a failure needs its setup to run too. The install
   * steps were plain `if: inputs.run-playwright`, so a failed HTTP check
   * skipped them while the smoke — which carries `!cancelled()` — went ahead
   * and died on "Cannot find package '@playwright/test'". That error describes
   * nothing wrong with the repository and buries the failure that happened.
   */
  it('installs Playwright under the same condition as the step that uses it', () => {
    const smoke = /- name: Playwright live smoke\n\s*if: ([^\n]+)/.exec(text)
    assert.ok(smoke, 'expected a Playwright live smoke step with a condition')
    const setupConditions = [
      /- name: Setup Node for Playwright\n\s*if: ([^\n]+)/.exec(text),
      /actions\/setup-playwright@main\n\s*if: ([^\n]+)/.exec(text),
    ]
    for (const setup of setupConditions) {
      assert.ok(setup, 'expected a condition on each Playwright setup step')
      assert.equal(
        setup[1].trim(),
        smoke[1].trim(),
        'setup must survive an earlier failure exactly as far as the smoke does,' +
          ' or the run reports a missing package instead of the real fault',
      )
    }
  })

  /**
   * `read` returns non-zero when it reaches EOF without a newline, even though
   * it has already assigned every variable. Under `set -euo pipefail` that ends
   * the step — before the loop prints the URL it was checking, so the log shows
   * the echoed script and then "exit code 1" with no output of its own.
   *
   * curl's `-w` format emits exactly what it is given and nothing more. This
   * one was written without a trailing newline, and it took live monitoring for
   * all nine sites down from the day it landed: green on 2026-09-07, failing on
   * every one on 2026-09-11, with the next scheduled run four days away. The
   * monitor that would have caught that evening's 500 could not run.
   *
   * Asserted for every `read`-fed curl in the file rather than the one known
   * line, because the next one will be written the same way.
   */
  it('every curl whose output feeds read ends its format with a newline', () => {
    const reads = [...text.matchAll(/read -r [^\n]*<\s*<\(\s*curl\b([\s\S]*?)\)\s*$/gm)]
    assert.ok(
      reads.length >= 1,
      'no read-from-curl found; this assertion has stopped reading what it names',
    )
    for (const [, invocation] of reads) {
      const format = /-w\s+'([^']*)'/.exec(invocation)
      assert.ok(format, `no -w format in: ${invocation.trim()}`)
      assert.ok(
        format[1].endsWith('\\n'),
        `curl -w '${format[1]}' feeds a read but emits no trailing newline, so read` +
          ' reports failure at EOF and set -e ends the step before it prints anything',
      )
    }
  })

  /**
   * The publish-set checks assert what a deploy *sends*. Nothing asserted what
   * the server already holds, and rsync will not clear it: `--delete` protects
   * excluded files on the receiver, so adding a path to .deployignore stops the
   * re-upload and guarantees the copy already there stays forever. Measured on
   * a local pair of directories — `--delete` left the excluded file, only
   * `--delete-excluded` removed it. anal0g.org has been serving
   * nginx-routes.conf and LICENSE on exactly that mechanism.
   */
  describe('the forbidden-path probe', () => {
    const step = text.slice(text.indexOf('- name: Paths that must not be public'))

    it('treats anything under 400 as a leak', () => {
      assert.match(step, /-lt 400/)
      assert.match(step, /is public \(HTTP/)
    })

    it('does not follow redirects, so it reports on the path asked about', () => {
      const curl = /curl [^\n]*forbidden|curl -sS -o \/dev\/null -w '%\{http_code\}'[^\n]*/.exec(step)
      assert.ok(curl, 'expected a curl in the forbidden-path step')
      assert.doesNotMatch(curl[0], / -L\b/)
    })

    it('refuses to read an unreachable host as a withheld file', () => {
      assert.match(step, /000/)
      assert.match(step, /not the\n?\s*#?\s*same as being withheld|same as being withheld/)
    })

    /**
     * The first version wrote `curl ... -w '%{http_code}' || echo 000`. But
     * `-w` already prints 000 on failure, so the fallback appended a second
     * one, `$code` became "000\n000", the numeric comparison errored on a
     * non-number, the elif fell through, and an unreachable host was reported
     * as *withheld*. A false pass in the one branch written to prevent it.
     */
    it('never lets a non-numeric status reach the numeric comparison', () => {
      // Comments stripped first. The comment above the fix quotes the broken
      // expression in order to explain it, and matching that is how this
      // assertion failed against the corrected file — the same trap the
      // citation checker documents about its own prose.
      const code = step
        .split('\n')
        .filter((line) => !/^\s*#/.test(line))
        .join('\n')

      assert.doesNotMatch(
        code,
        /\|\|\s*echo\s*000/,
        'curl -w already prints 000 on failure; appending another makes $code a non-number',
      )
      assert.match(
        step,
        /\[0-9\]\[0-9\]\[0-9\]\)/,
        'expected a three-digit case guard normalising anything else to 000',
      )
    })

    it('fails rather than ticks when the list parses to nothing', () => {
      assert.match(step, /probed" -eq 0/)
      assert.match(step, /parsed to nothing/)
    })

    it('is skippable only by leaving the input empty, never by an earlier failure', () => {
      assert.match(step, /if: \$\{\{ !cancelled\(\) && inputs\.forbid-paths != '' \}\}/)
    })
  })

  /**
   * A status code says a server answered. A parking page, a CDN error page and
   * a blank 200 all answer.
   */
  it('looks at the body, not only the status code', () => {
    const step = text.slice(text.indexOf('- name: HTTP health checks'))
    // The comparison itself, not the error message next to it: a message can
    // sit under a condition that no longer runs, and read as a check.
    assert.match(
      step,
      /if \[ "\$bytes" -lt "\$min_bytes" \]/,
      'the size floor must be an executed comparison',
    )
    assert.match(step, /grep -qF/, 'expect-text must actually be matched against the body')
    assert.match(step, /An empty 200 is the shape of a broken deploy/)
    // The floor sits inside the HTML arm. A sitemap is not a page; applying
    // the HTML budget to gorfed.net/sitemap.xml (512 bytes vs 2048) and
    // denseware.com/robots.txt (67 vs 2500) is how those Monday runs went red.
    const floorAt = step.indexOf('if [ "$bytes" -lt "$min_bytes" ]')
    const htmlArmAt = step.indexOf('text/html*)')
    assert.ok(htmlArmAt !== -1 && floorAt > htmlArmAt, 'min-bytes must run only on HTML')
  })

  it('rejects a redirect that leaves the origin', () => {
    assert.match(text, /off \$host/)
    assert.match(text, /final_host/)
  })

  // curl -L plus a for-loop over an empty string is a job that passes having
  // fetched nothing at all.
  it('fails rather than passing when it checked zero paths', () => {
    assert.match(text, /Zero paths checked. This job proved nothing/)
  })

  it('says out loud when it never inspected any content', () => {
    assert.match(text, /::warning::No expect-text given/)
  })
})

/**
 * A job with no `timeout-minutes` runs until GitHub kills it at six hours.
 *
 * Nobody notices, because the failure mode is a bill and a queue rather than a
 * red check — and in this repository a missing timeout is inherited by every
 * project that calls the workflow. `compat-success` was unbounded and six
 * repos were calling it.
 *
 * Found by the headroom check (V48) reporting "no timeout-minutes found",
 * which was meant as a diagnostic and turned out to be a finding.
 */
describe('every job is bounded', () => {
  for (const file of readdirSync(WORKFLOWS).filter((f) => f.endsWith('.yml'))) {
    const text = readFileSync(join(WORKFLOWS, file), 'utf8')

    it(`${file} declares a timeout on every job it runs itself`, () => {
      const unbounded = []

      // Only inside `jobs:`. Two-space keys also appear under `on:` and
      // `permissions:`, and counting `pull_request:` as an unbounded job
      // reports every workflow in the repository as broken — which is how
      // this assertion first behaved, and a check that fails on everything
      // gets deleted rather than read.
      let inJobs = false
      let job = null
      let body = []

      const check = () => {
        if (!job) return
        const joined = body.join('\n')
        // A job that delegates with `uses:` inherits the callee's timeout, and
        // GitHub rejects `timeout-minutes` alongside it.
        if (/^ {4}uses:/m.test(joined)) return
        if (!/^ {4}timeout-minutes:/m.test(joined)) unbounded.push(job)
      }

      for (const line of text.split('\n')) {
        if (/^[A-Za-z0-9_-]+:/.test(line)) {
          check()
          job = null
          inJobs = line.startsWith('jobs:')
          continue
        }
        if (!inJobs) continue

        const header = line.match(/^ {2}([A-Za-z0-9_-]+):\s*$/)
        if (header) {
          check()
          job = header[1]
          body = []
        } else if (job) {
          body.push(line)
        }
      }
      check()

      assert.deepEqual(unbounded, [], `unbounded job(s) in ${file}: ${unbounded.join(', ')}`)
    })
  }
})

/**
 * Every CI job runs on the dapyllil pool (owner, 2026-10-19). Hosted is allowed
 * only where the pool cannot do the job, and the reason belongs on the job, where
 * the next person to read it will look. fleet-audit and production-healthcheck
 * reached main hard-coded to ubuntu-latest with no reason given, and the second
 * is reusable, so it decided the runner for ten repositories that could not
 * override it.
 *
 * So a `runs-on:` that names a fixed runner (not the caller's `inputs.runs-on`,
 * not a `vars.` lookup, not a self-hosted label) must sit directly under a
 * comment that opens with "# Hosted". Directly: a reason one job up, or across a
 * blank line, belongs to something else.
 */
function hostedWithoutReason(text) {
  const lines = text.split('\n')
  const bare = []
  lines.forEach((line, i) => {
    const m = line.match(/^(\s*)runs-on:\s*(.+)$/)
    if (!m) return
    const value = m[2]
    if (/inputs\.runs-on|vars\.|self-hosted/.test(value)) return
    let j = i - 1
    let reasoned = false
    while (j >= 0 && /^\s*#/.test(lines[j])) {
      if (/^\s*# Hosted\b/.test(lines[j])) reasoned = true
      j--
    }
    if (!reasoned) bare.push(`line ${i + 1}: runs-on: ${value}`)
  })
  return bare
}

const EXPR = "fromJSON(github.event.repository.visibility == 'public' && '\"ubuntu-latest\"' || inputs.runs-on == '' && vars.HEAVY_RUNS_ON == '' && 'no pool for this repository - set HEAVY_RUNS_ON' || github.event.repository.visibility != '' && (contains(inputs.runs-on != '' && inputs.runs-on || vars.HEAVY_RUNS_ON, 'ubuntu-') || contains(inputs.runs-on != '' && inputs.runs-on || vars.HEAVY_RUNS_ON, 'macos-') || contains(inputs.runs-on != '' && inputs.runs-on || vars.HEAVY_RUNS_ON, 'windows-')) && 'hosted runner refused for a private repository - use the pool label' || inputs.runs-on != '' && inputs.runs-on || vars.HEAVY_RUNS_ON)"
// The light jobs (claude-review, ai-use-trailers; row 1.276f) read LIGHT_RUNS_ON first. Every other shared workflow stays on EXPR.
const LIGHT_EXPR = "fromJSON(github.event.repository.visibility == 'public' && '\"ubuntu-latest\"' || inputs.runs-on == '' && vars.LIGHT_RUNS_ON == '' && vars.HEAVY_RUNS_ON == '' && 'no pool for this repository - set HEAVY_RUNS_ON' || github.event.repository.visibility != '' && (contains(inputs.runs-on != '' && inputs.runs-on || vars.LIGHT_RUNS_ON != '' && vars.LIGHT_RUNS_ON || vars.HEAVY_RUNS_ON, 'ubuntu-') || contains(inputs.runs-on != '' && inputs.runs-on || vars.LIGHT_RUNS_ON != '' && vars.LIGHT_RUNS_ON || vars.HEAVY_RUNS_ON, 'macos-') || contains(inputs.runs-on != '' && inputs.runs-on || vars.LIGHT_RUNS_ON != '' && vars.LIGHT_RUNS_ON || vars.HEAVY_RUNS_ON, 'windows-')) && 'hosted runner refused for a private repository - use the pool label' || inputs.runs-on != '' && inputs.runs-on || vars.LIGHT_RUNS_ON != '' && vars.LIGHT_RUNS_ON || vars.HEAVY_RUNS_ON)"
const RUNS_ON_EXPRESSION = '${{ ' + EXPR + ' }}'

/**
 * The one roll-up a private caller runs hosted (plan row 1.389): browser-compat's compat-success
 * waited 12 and 33 minutes for a pool slot after every browser had passed. Roll-ups may run
 * hosted (docs/how-the-fleet-runs.md). The exception is one job by name, and only while that job
 * stays a roll-up: no checkout, no caller command, no secret, a token with no permissions and a
 * short timeout. Anything else in it, or any other hosted job, falls to the pool checks below.
 */
const HOSTED_ROLLUPS = { 'browser-compat.yml': 'compat-success' }

// From the job key to the next two-space job key or the end of the file, as browserCompatShards' block() reads it:
// a comment at any indent inside the job can't end the block early and leave later steps unchecked.
function jobSection(text, job) {
  const m = text.match(new RegExp(`^  ${job}:\\n[\\s\\S]*?(?=^  [A-Za-z0-9_-]+:\\s*$|(?![\\s\\S]))`, 'm'))
  return m ? m[0] : null
}

function assertHostedRollup(file, block) {
  assert.ok(block, `${file}: the hosted roll-up job ${HOSTED_ROLLUPS[file]} is missing`)
  const runsOn = [...block.matchAll(/^\s+runs-on: (.+)$/gm)].map((m) => m[1])
  assert.deepEqual(runsOn, ['ubuntu-latest'], `${file}: the roll-up runs on ubuntu-latest, once`)
  assert.match(block, /^ {4}permissions: \{\}$/m, `${file}: the roll-up's token has no permissions`)
  assert.match(block, /^ {4}needs: \[.+\]$/m, `${file}: a roll-up needs the jobs it rolls up`)
  // Without always() a failed browser skips the roll-up, and a required check reads skipped as passing.
  assert.match(block, /^ {4}if: always\(\)$/m, `${file}: the roll-up runs whatever the jobs it needs did`)
  assert.doesNotMatch(block, /continue-on-error/, `${file}: the roll-up can't be made always green`)
  // A name or a matrix renames the check that branch protection and ship-bot expect.
  assert.doesNotMatch(block, /^ {4}(name|strategy):/m, `${file}: the roll-up keeps its check name`)
  const timeout = block.match(/^ {4}timeout-minutes: (\d+)$/m)
  assert.ok(timeout && Number(timeout[1]) <= 5, `${file}: the roll-up times out in 5 minutes or less`)
  // Any form: secrets.X, secrets['X'], toJSON(secrets). A caller may pass `secrets: inherit`.
  assert.doesNotMatch(block, /\bsecrets\b/, `${file}: the roll-up reads no secret`)
  assert.doesNotMatch(block, /actions\/checkout/, `${file}: the roll-up checks nothing out`)
  assert.doesNotMatch(block, /\b(npm|npx|make|yarn|pnpm)\b|inputs\.(build|preview|playwright-test)-command/, `${file}: the roll-up runs no caller code`)
}

// Every job of a reusable workflow, the one exempt roll-up taken out first, carries the pool expression.
function assertPoolOnly(file, text) {
  if (HOSTED_ROLLUPS[file]) {
    const block = jobSection(text, HOSTED_ROLLUPS[file])
    assertHostedRollup(file, block)
    text = text.replace(block, '')
  }
  assert.doesNotMatch(text, /runs-on:\s+(ubuntu|macos|windows)/, 'no other job names a hosted runner')
  // Free hosted runners only (owner, 2026-11-20: free runners only): ubuntu-latest appears only behind the public-repository gate.
  assert.doesNotMatch(text.replaceAll("github.event.repository.visibility == 'public' && '\"ubuntu-latest\"'", ''), /ubuntu-latest/, 'a hosted value only for a public caller')
  // Every `runs-on:` line, not only those with an expression: a literal label would otherwise be skipped.
  const runsOn = [...text.matchAll(/^\s+runs-on: (.+)$/gm)].map((m) => m[1])
  assert.ok(runsOn.length >= 1, 'found a job runs-on line')
  for (const value of runsOn) assert.equal(value, RUNS_ON_EXPRESSION)
}

describe('the hosted roll-up exception is one job, and stays a roll-up (row 1.389)', () => {
  const real = readFileSync(join(WORKFLOWS, 'browser-compat.yml'), 'utf8')
  it('browser-compat compat-success is hosted, with no permissions, no secret and no caller code', () => {
    assertHostedRollup('browser-compat.yml', jobSection(real, 'compat-success'))
  })
  it('refuses the near misses: a secret, a checkout, a build, a write token, a long timeout, a pool job gone hosted', () => {
    const block = jobSection(real, 'compat-success')
    const breaks = [
      block.replace('    steps:\n', '    steps:\n      - run: echo ${{ secrets.ANY }}\n'),
      block.replace('    steps:\n', '    steps:\n      - uses: actions/checkout@v7\n'),
      block.replace('    steps:\n', '    steps:\n      - run: npm ci\n'),
      block.replace('    permissions: {}\n', '    permissions:\n      contents: write\n'),
      block.replace('    permissions: {}\n', ''),
      block.replace(/timeout-minutes: \d+/, 'timeout-minutes: 30'),
      block.replace('runs-on: ubuntu-latest', 'runs-on: macos-latest'),
      block.replace('    steps:\n', "    steps:\n      - run: echo ${{ secrets['ANY'] }}\n"),
      block.replace('    steps:\n', '    steps:\n      - run: echo ${{ toJSON(secrets) }}\n'),
      block.replace('    if: always()\n', '    if: always()\n    continue-on-error: true\n'),
      block.replace('    if: always()\n', ''),
      block.replace('    if: always()\n', '    if: always()\n    name: roll-up\n'),
      block.replace('    if: always()\n', '    if: always()\n    strategy:\n      matrix:\n        x: [1]\n'),
    ]
    for (const broken of breaks) {
      assert.notEqual(broken, block, 'the break changed the job')
      assert.throws(() => assertHostedRollup('browser-compat.yml', broken))
    }
    assert.throws(() => assertHostedRollup('browser-compat.yml', null), /missing/)
    // A second hosted job in the same file is not covered by the exception.
    const planHosted = real.replace(/^( {2}plan:\n(?: {4}#.*\n)*) {4}runs-on: .+$/m, '$1    runs-on: ubuntu-latest')
    assert.notEqual(planHosted, real)
    assertPoolOnly('browser-compat.yml', real)
    assert.throws(() => assertPoolOnly('browser-compat.yml', planHosted), /hosted runner/)
  })
  it('reads the roll-up to the end of the job, past a comment at any indent', () => {
    const block = jobSection(real, 'compat-success')
    assert.match(block, /Sum sharded executed tests against the floor/)
    const commented = real.replace('      - name: Download shard reports\n', '# a column-0 comment\n  # a two-space comment\n      - run: echo ${{ secrets.ANY }}\n      - name: Download shard reports\n')
    assert.notEqual(commented, real)
    assert.match(jobSection(commented, 'compat-success'), /Sum sharded executed tests against the floor/)
    assert.throws(() => assertHostedRollup('browser-compat.yml', jobSection(commented, 'compat-success')), /secret/)
  })
})

describe('reusable workflows have no hosted fallback (owner, 2026-11-20)', () => {
  const reusable = readdirSync(WORKFLOWS).filter((f) => /^(pr-check-.*|browser-compat|production-healthcheck)\.yml$/.test(f)) // claude-review.yml has its own test
  it('finds the reusable workflows', () => {
    assert.ok(reusable.length >= 6, `found ${reusable.length}`)
  })
  for (const file of reusable) {
    it(`${file} takes an optional runs-on that defaults to the caller's pool, never ubuntu-latest outside the one roll-up`, () => {
      const text = readFileSync(join(WORKFLOWS, file), 'utf8')
      const input = text.slice(text.indexOf('      runs-on:\n'), text.indexOf('\n      ', text.indexOf('required:')) + 40)
      // Optional (Desk, 2026-11-20): a required input would fail every caller that passes none at startup.
      assert.match(input, /required: false/, 'the runs-on input is optional')
      // The one hosted roll-up (row 1.389) is checked on its own; every other job stays on the pool.
      assertPoolOnly(file, text)
    })
  }
})

describe('the reusable runs-on expression, evaluated', () => {
  it('has no ": " in the plain YAML scalar, which would make the workflow file invalid', () => {
    assert.doesNotMatch(RUNS_ON_EXPRESSION, /: /)
    assert.doesNotMatch(LIGHT_EXPR, /: /)
  })
  // GitHub's && and || return their operands, as JavaScript's do, and a missing context is ''.
  const evaluate = (expression, ctx) => {
    const code = expression.replace(/^fromJSON\((.*)\)$/, '$1').replaceAll('inputs.runs-on', "inputs['runs-on']")
    const run = new Function('github', 'inputs', 'vars', 'contains', `return ${code}`)
    // Actions' contains() on strings ignores case.
    const contains = (haystack, needle) => String(haystack).toLowerCase().includes(String(needle).toLowerCase())
    return run({ event: { repository: { visibility: ctx.visibility ?? '' } } }, { 'runs-on': ctx.input ?? '' }, { HEAVY_RUNS_ON: ctx.variable ?? '', LIGHT_RUNS_ON: ctx.light ?? '' }, contains)
  }
  // The expression as the shared claude-review workflow carries it (the pr-check-* files carry EXPR, asserted above).
  const raw = (ctx) => evaluate(LIGHT_EXPR, ctx)
  const where = (ctx) => JSON.parse(raw(ctx))
  // A string that is not JSON makes fromJSON fail the job at once, with the text in the error, so
  // the job never queues for a runner that doesn't exist.
  const fails = (ctx, message) => {
    const value = raw(ctx)
    assert.throws(() => JSON.parse(value), 'the runs-on value must not parse, so the job fails at startup')
    assert.match(value, message)
  }
  it('sends a public caller hosted whatever the variable or the input say', () => {
    assert.equal(where({ visibility: 'public' }), 'ubuntu-latest')
    assert.equal(where({ visibility: 'public', variable: '["self-hosted","linux","x-heavy"]' }), 'ubuntu-latest')
    assert.equal(where({ visibility: 'public', input: '["self-hosted","linux","x-heavy"]' }), 'ubuntu-latest')
    assert.equal(where({ visibility: 'public', light: '["self-hosted","linux","x","light"]' }), 'ubuntu-latest')
  })
  it('sends a private caller to the input, else the variable, else a label nothing carries', () => {
    assert.deepEqual(where({ visibility: 'private', variable: '["self-hosted","linux","x-heavy"]' }), ['self-hosted', 'linux', 'x-heavy'])
    assert.deepEqual(where({ visibility: 'private', input: '["self-hosted","linux","y-heavy"]', variable: '["self-hosted","linux","x-heavy"]' }), ['self-hosted', 'linux', 'y-heavy'])
  })
  it('fails a private caller with no pool label at once, naming the fix', () => {
    fails({ visibility: 'private' }, /no pool for this repository.*HEAVY_RUNS_ON/)
    fails({ visibility: 'internal' }, /no pool for this repository/)
  })
  it('refuses a hosted runner name for a private caller, from the variable or the input', () => {
    for (const name of ['"ubuntu-latest"', '["ubuntu-24.04"]', '"macos-14"', '["windows-latest"]', '"Ubuntu-Latest"']) {
      fails({ visibility: 'private', variable: name }, /hosted runner refused/)
      fails({ visibility: 'private', input: name }, /hosted runner refused/)
    }
    assert.deepEqual(where({ visibility: 'private', input: '["self-hosted","linux","x-heavy"]', variable: '"ubuntu-latest"' }), ['self-hosted', 'linux', 'x-heavy'], 'only the value that is used counts')
  })
  it('lets a scheduled run, which has no repository, use the input or the variable', () => {
    assert.equal(where({ input: '"ubuntu-latest"' }), 'ubuntu-latest')
    fails({}, /no pool for this repository/)
    assert.deepEqual(where({ variable: '["self-hosted","linux","x-heavy"]' }), ['self-hosted', 'linux', 'x-heavy'])
  })
})

describe('the light runs-on expression (row 1.276f): LIGHT_RUNS_ON when set, else exactly the heavy one', () => {
  const LIGHT_LABELS = '["self-hosted","linux","x","light"]'
  const HEAVY_LABELS = '["self-hosted","linux","x-heavy"]'
  const OTHER_LABELS = '["self-hosted","linux","y-heavy"]'
  const run = (expression, ctx) => {
    const code = expression.replace(/^fromJSON\((.*)\)$/, '$1').replaceAll('inputs.runs-on', "inputs['runs-on']")
    const contains = (haystack, needle) => String(haystack).toLowerCase().includes(String(needle).toLowerCase())
    return new Function('github', 'inputs', 'vars', 'contains', `return ${code}`)(
      { event: { repository: { visibility: ctx.visibility ?? '' } } },
      { 'runs-on': ctx.input ?? '' },
      { HEAVY_RUNS_ON: ctx.variable ?? '', LIGHT_RUNS_ON: ctx.light ?? '' },
      contains,
    )
  }
  const light = (ctx) => run(LIGHT_EXPR, ctx)

  it('with LIGHT_RUNS_ON empty, gives exactly the heavy expression result for every combination', () => {
    const visibilities = ['', 'public', 'private', 'internal']
    const values = ['', HEAVY_LABELS, '"ubuntu-latest"', '["ubuntu-24.04"]', '"macos-14"', '["windows-latest"]', '"Ubuntu-Latest"']
    let combinations = 0
    for (const visibility of visibilities) {
      for (const input of values) {
        for (const variable of values) {
          assert.equal(light({ visibility, input, variable }), run(EXPR, { visibility, input, variable }), JSON.stringify({ visibility, input, variable }))
          combinations++
        }
      }
    }
    assert.equal(combinations, 4 * 7 * 7, 'every combination ran')
  })

  it('keeps the same no-pool and hosted-refusal messages as the heavy expression', () => {
    assert.match(light({ visibility: 'private' }), /^no pool for this repository - set HEAVY_RUNS_ON$/)
    assert.match(light({ visibility: 'private', variable: '"ubuntu-latest"' }), /^hosted runner refused for a private repository - use the pool label$/)
    assert.equal(light({ visibility: 'public' }), '"ubuntu-latest"')
  })

  it('runs a private caller on LIGHT_RUNS_ON when set, over HEAVY_RUNS_ON', () => {
    assert.equal(light({ visibility: 'private', light: LIGHT_LABELS, variable: HEAVY_LABELS }), LIGHT_LABELS)
    assert.equal(light({ visibility: 'private', light: LIGHT_LABELS }), LIGHT_LABELS, 'a caller with only the light variable has a pool')
    assert.equal(light({ visibility: 'internal', light: LIGHT_LABELS, variable: HEAVY_LABELS }), LIGHT_LABELS)
  })

  it('lets an explicit runs-on input win over both variables', () => {
    assert.equal(light({ visibility: 'private', input: OTHER_LABELS, light: LIGHT_LABELS, variable: HEAVY_LABELS }), OTHER_LABELS)
  })

  it('refuses a hosted runner name in LIGHT_RUNS_ON for a private caller, as it does for HEAVY_RUNS_ON', () => {
    for (const name of ['"ubuntu-latest"', '["ubuntu-24.04"]', '"macos-14"', '["windows-latest"]', '"Ubuntu-Latest"']) {
      assert.match(light({ visibility: 'private', light: name, variable: HEAVY_LABELS }), /^hosted runner refused for a private repository/, name)
      assert.match(light({ visibility: 'private', light: name }), /^hosted runner refused for a private repository/, name)
    }
    // Only the value used counts: an explicit input beats a hosted light variable.
    assert.equal(light({ visibility: 'private', input: OTHER_LABELS, light: '"ubuntu-latest"' }), OTHER_LABELS)
  })

  it('still sends a public caller hosted, whatever LIGHT_RUNS_ON says', () => {
    assert.equal(light({ visibility: 'public', light: LIGHT_LABELS, variable: HEAVY_LABELS }), '"ubuntu-latest"')
  })

  it('is the expression on every job of claude-review.yml and ai-use-trailers.yml, and nowhere else', () => {
    for (const file of ['claude-review.yml', 'ai-use-trailers.yml']) {
      const text = readFileSync(join(WORKFLOWS, file), 'utf8')
      const lines = [...text.matchAll(/^\s+runs-on: (.+)$/gm)].map((m) => m[1])
      assert.equal(lines.length, file === 'claude-review.yml' ? 2 : 1, `${file} runs-on lines`)
      for (const value of lines) assert.equal(value, '${{ ' + LIGHT_EXPR + ' }}', file)
    }
    for (const file of readdirSync(WORKFLOWS).filter((f) => /^(pr-check-.*|browser-compat)\.yml$/.test(f))) {
      assert.doesNotMatch(readFileSync(join(WORKFLOWS, file), 'utf8'), /LIGHT_RUNS_ON/, `${file} stays on heavy`)
    }
  })
})

describe('a hosted job says why it is not on the pool', () => {
  it('flags a bare hosted runner, a reason across a blank line, and a reason one job up', () => {
    assert.deepEqual(hostedWithoutReason('jobs:\n  a:\n    runs-on: ubuntu-latest\n'), [
      'line 3: runs-on: ubuntu-latest',
    ])
    assert.equal(
      hostedWithoutReason('jobs:\n  a:\n    # Hosted: why\n\n    runs-on: ubuntu-latest\n').length,
      1,
    )
    assert.equal(
      hostedWithoutReason(
        'jobs:\n  a:\n    # Hosted: why\n    runs-on: ubuntu-latest\n  b:\n    runs-on: macos-latest\n',
      ).length,
      1,
    )
  })

  it("accepts a reason directly above, and a runner the caller or the pool decides", () => {
    assert.deepEqual(
      hostedWithoutReason(
        'jobs:\n  a:\n    # Hosted: why\n    # more of why\n    runs-on: ubuntu-latest\n' +
          "  b:\n    runs-on: ${{ fromJSON(inputs.runs-on != '' && inputs.runs-on || '\"ubuntu-latest\"') }}\n" +
          '  c:\n    runs-on: ${{ fromJSON(vars.HEAVY_RUNS_ON) }}\n' +
          '  d:\n    runs-on: [self-hosted, linux, bc-heavy]\n',
      ),
      [],
    )
  })

  for (const file of readdirSync(WORKFLOWS).filter((f) => f.endsWith('.yml'))) {
    it(`${file} gives a reason for every hosted job`, () => {
      const bare = hostedWithoutReason(readFileSync(join(WORKFLOWS, file), 'utf8'))
      assert.deepEqual(bare, [], `hosted with no "# Hosted" reason in ${file}:\n${bare.join('\n')}`)
    })
  }
})

/**
 * A sitemap answering 200 is an envelope, not a payload. This step used to check
 * only that robots.txt named a sitemap which resolved, and promptboi.com passed
 * it for months while advertising two URLs that returned 404 to a direct request
 * — so crawlers were handed dead pages by a file the monitor called healthy.
 *
 * These cases run the step's own extracted shell against a stubbed origin, rather
 * than asserting that the YAML contains some string. A test that greps the
 * workflow for "loc" would pass against a step that parsed the sitemap and threw
 * the result away.
 */
describe("the sitemap step's verdict on what a sitemap lists", () => {
  const SCRIPT = stepScript(
    readFileSync(join(WORKFLOWS, 'production-healthcheck.yml'), 'utf8'),
    'robots.txt advertises a sitemap that resolves',
  )

  /**
   * A curl that answers from a table, so a case can describe a real origin.
   *
   * It has to honour -L rather than accept and ignore it. The first version did
   * ignore it, and the mutation that made the step follow redirects — which would
   * make a 301 in a sitemap read as a 200 — passed against it. A stub blind to the
   * flag cannot test a rule about the flag; that is the same blindness as the code.
   */
  function runStep({ robots, sitemap, codes, redirects = {}, pages = {}, headers = {}, script = SCRIPT }) {
    const dir = mkdtempSync(join(tmpdir(), 'sitemap-step-'))
    const bin = join(dir, 'bin')
    mkdirSync(bin)

    const table = Object.entries(codes)
      .map(([url, code]) => `${url}\t${code}`)
      .join('\n')
    writeFileSync(join(dir, 'codes.tsv'), `${table}\n`, 'utf8')
    writeFileSync(
      join(dir, 'redirects.tsv'),
      `${Object.entries(redirects)
        .map(([from, to]) => `${from}\t${to}`)
        .join('\n')}\n`,
      'utf8',
    )
    writeFileSync(join(dir, 'robots.txt'), robots, 'utf8')
    writeFileSync(join(dir, 'sitemap.xml'), sitemap ?? '', 'utf8')
    // Per-URL bodies and extra response headers, keyed the way the stub keys them.
    const key = (url) => url.replace(/[^a-zA-Z0-9]/g, '_')
    mkdirSync(join(dir, 'page'))
    mkdirSync(join(dir, 'hdr'))
    for (const [url, html] of Object.entries(pages)) writeFileSync(join(dir, 'page', key(url)), html, 'utf8')
    for (const [url, text] of Object.entries(headers)) writeFileSync(join(dir, 'hdr', key(url)), `${text}\n`, 'utf8')

    writeFileSync(
      join(bin, 'curl'),
      [
        '#!/usr/bin/env bash',
        'out=/dev/null; url=""; follow=0; hdr=""',
        'while [ $# -gt 0 ]; do',
        '  case "$1" in',
        '    -o) out="$2"; shift 2 ;;',
        '    -w|--max-time) shift 2 ;;',
        '    -D) hdr="$2"; shift 2 ;;',
        '    -L) follow=1; shift ;;',
        '    -sS|-s|-S) shift ;;',
        '    *) url="$1"; shift ;;',
        '  esac',
        'done',
        'lookup() { awk -F"\\t" -v u="$1" \'$1==u{print $2}\' "$2"; }',
        'code="$(lookup "$url" "$DIR/codes.tsv")"',
        'orig="$url"',
        '[ -z "$code" ] && code=404',
        '# Follow only when asked, so the -L flag is a behaviour the test can see.',
        'hops=0',
        'while [ "$follow" -eq 1 ] && [ "$hops" -lt 5 ]; do',
        '  case "$code" in 30[1278]) ;; *) break ;; esac',
        '  target="$(lookup "$url" "$DIR/redirects.tsv")"',
        '  [ -z "$target" ] && break',
        '  url="$target"',
        '  code="$(lookup "$url" "$DIR/codes.tsv")"',
        '  [ -z "$code" ] && code=404',
        '  hops=$((hops + 1))',
        'done',
        'k="$(printf "%s" "$url" | tr -c "a-zA-Z0-9" "_")"',
        'ok="$(printf "%s" "$orig" | tr -c "a-zA-Z0-9" "_")"',
        'if [ "$out" != "/dev/null" ]; then',
        '  case "$url" in',
        '    */robots.txt) cp "$DIR/robots.txt" "$out" ;;',
        '    *sitemap.xml) cp "$DIR/sitemap.xml" "$out" ;;',
        '    *) if [ -f "$DIR/page/$k" ]; then cp "$DIR/page/$k" "$out"; else',
        '         # A clean page by default, so the cases about status codes stay about codes.',
        '         printf "<html><head><link rel=\\"canonical\\" href=\\"%s\\"></head><body>ok</body></html>" "$url" > "$out"; fi ;;',
        '  esac',
        'fi',
        'if [ -n "$hdr" ]; then',
        '  { printf "HTTP/1.1 %s\\r\\n" "$code"',
        '    target="$(lookup "$orig" "$DIR/redirects.tsv")"',
        '    case "$code" in 30[1278]) [ -n "$target" ] && printf "Location: %s\\r\\n" "$target" ;; esac',
        '    [ -f "$DIR/hdr/$ok" ] && cat "$DIR/hdr/$ok"',
        '    :; } > "$hdr"',
        'fi',
        'printf "%s" "$code"',
      ].join('\n'),
      { encoding: 'utf8', mode: 0o755 },
    )

    const filled = script.replaceAll('${{ inputs.site-url }}', 'https://example.test')
    try {
      return spawnSync('bash', ['-c', filled], {
        encoding: 'utf8',
        env: { ...process.env, DIR: dir, PATH: `${bin}:${process.env.PATH}` },
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  const ROBOTS = 'User-agent: *\nSitemap: https://example.test/sitemap.xml\n'
  const loc = (...urls) =>
    `<urlset>${urls.map((u) => `<url><loc>${u}</loc></url>`).join('')}</urlset>`

  it('passes when every URL the sitemap lists answers 200 directly', () => {
    const result = runStep({
      robots: ROBOTS,
      sitemap: loc('https://example.test/', 'https://example.test/about/'),
      codes: {
        'https://example.test/robots.txt': 200,
        'https://example.test/sitemap.xml': 200,
        'https://example.test/': 200,
        'https://example.test/about/': 200,
      },
    })
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /2 URL\(s\) listed, all answering 200/)
  })

  it("fails on promptboi's real defect: the sitemap lists a URL that 404s", () => {
    const result = runStep({
      robots: ROBOTS,
      sitemap: loc('https://example.test/', 'https://example.test/explorations'),
      codes: {
        'https://example.test/robots.txt': 200,
        'https://example.test/sitemap.xml': 200,
        'https://example.test/': 200,
        'https://example.test/explorations': 404,
      },
    })
    assert.equal(result.status, 1)
    assert.match(result.stdout, /lists https:\/\/example\.test\/explorations, which answered HTTP 404/)
  })

  /**
   * The redirect target is deliberately reachable. That is the whole point: if
   * this step followed redirects, the 301 would resolve to a 200 and the case
   * would pass, which is exactly the mutation being ruled out. A fixture whose
   * target 404s would go red either way and prove nothing.
   */
  it("fails on 4thcltr's real defect: the sitemap lists a URL that 301s", () => {
    const result = runStep({
      robots: ROBOTS,
      sitemap: loc('https://example.test/manifesto'),
      codes: {
        'https://example.test/robots.txt': 200,
        'https://example.test/sitemap.xml': 200,
        'https://example.test/manifesto': 301,
        'https://example.test/manifesto/': 200,
      },
      redirects: { 'https://example.test/manifesto': 'https://example.test/manifesto/' },
    })
    assert.equal(result.status, 1)
    assert.match(result.stdout, /answered HTTP 301/)
  })

  /**
   * Reaches the final tally, which the per-sitemap emptiness check would
   * otherwise make unreachable. "Sitemap:" with nothing after it satisfies the
   * grep for a directive, so the count of directives is 1 and that assertion
   * passes; the entry is then skipped as empty and no URL is ever checked.
   */
  it('fails when a Sitemap: directive has no value, so nothing is checked', () => {
    const result = runStep({
      robots: 'User-agent: *\nSitemap:\n',
      codes: { 'https://example.test/robots.txt': 200 },
    })
    assert.equal(result.status, 1)
    assert.match(result.stdout, /verified zero sitemap URLs/)
  })

  it('fails when the sitemap resolves but lists nothing at all', () => {
    const result = runStep({
      robots: ROBOTS,
      sitemap: '<urlset></urlset>',
      codes: {
        'https://example.test/robots.txt': 200,
        'https://example.test/sitemap.xml': 200,
      },
    })
    assert.equal(result.status, 1)
    assert.match(result.stdout, /contains no <loc> entries/)
  })

  it('still fails when robots.txt only comments a sitemap out', () => {
    const result = runStep({
      robots: '# Sitemap: https://example.test/sitemap.xml\n',
      codes: { 'https://example.test/robots.txt': 200 },
    })
    assert.equal(result.status, 1)
    assert.match(result.stdout, /names no Sitemap: directive/)
  })

  it('still fails when the sitemap itself does not resolve', () => {
    const result = runStep({
      robots: ROBOTS,
      sitemap: loc('https://example.test/'),
      codes: {
        'https://example.test/robots.txt': 200,
        'https://example.test/sitemap.xml': 404,
      },
    })
    assert.equal(result.status, 1)
    assert.match(result.stdout, /which answered HTTP 404/)
  })

  /**
   * 200 is the envelope (V76); these are the payload (V77). Each case serves a
   * page the old step passed, because it only read the status code.
   */
  const page = (head) => `<html><head>${head}</head><body>text</body></html>`
  const canon = (u) => `<link rel="canonical" href="${u}">`
  const PAGE = 'https://example.test/about/'
  const withPage = (html, headers = {}) =>
    runStep({
      robots: ROBOTS,
      sitemap: loc(PAGE),
      codes: {
        'https://example.test/robots.txt': 200,
        'https://example.test/sitemap.xml': 200,
        [PAGE]: 200,
      },
      pages: html === null ? {} : { [PAGE]: html },
      headers,
    })

  it('passes a listed page that is indexable and its own canonical', () => {
    const result = withPage(page(canon(PAGE)))
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /indexable and self-canonical/)
  })

  it('passes single quotes and the href before the rel', () => {
    const url = 'https://example.test/about/'
    const result = withPage(page(`<link href='${url}' rel='canonical'>`))
    assert.equal(result.status, 0, result.stdout + result.stderr)
  })

  it('fails a listed page whose canonical is another URL', () => {
    const result = withPage(page(canon('https://example.test/')))
    assert.equal(result.status, 1)
    assert.match(result.stdout, /names https:\/\/example\.test\/ as its canonical/)
  })

  it('fails a canonical that differs only by the trailing slash', () => {
    const result = withPage(page(canon('https://example.test/about')))
    assert.equal(result.status, 1)
    assert.match(result.stdout, /its own canonical, to the character/)
  })

  it('fails a listed page with no canonical', () => {
    const result = withPage(page(''))
    assert.equal(result.status, 1)
    assert.match(result.stdout, /0 canonical links/)
  })

  it('fails a listed page with a meta robots noindex', () => {
    const result = withPage(page(`${canon(PAGE)}<meta name="robots" content="noindex, follow">`))
    assert.equal(result.status, 1)
    assert.match(result.stdout, /meta robots noindex/)
  })

  it('fails a listed page served with an X-Robots-Tag noindex', () => {
    const result = withPage(page(canon(PAGE)), { [PAGE]: 'X-Robots-Tag: noindex' })
    assert.equal(result.status, 1)
    assert.match(result.stdout, /X-Robots-Tag of noindex/)
  })

  it('passes a robots meta that does not say noindex', () => {
    const result = withPage(page(`${canon(PAGE)}<meta name="robots" content="index, follow">`), {
      [PAGE]: 'X-Robots-Tag: all',
    })
    assert.equal(result.status, 0, result.stdout + result.stderr)
  })

  it('fails a listed page that is a meta-refresh stub', () => {
    const result = withPage(page(`${canon(PAGE)}<meta http-equiv="refresh" content="0; url=/new/">`))
    assert.equal(result.status, 1)
    assert.match(result.stdout, /meta-refresh redirect/)
  })

  describe('www and error pages, opt-in', () => {
    const WWW = stepScript(
      readFileSync(join(WORKFLOWS, 'production-healthcheck.yml'), 'utf8'),
      'www redirects to the apex',
    )
    const HIDDEN = stepScript(
      readFileSync(join(WORKFLOWS, 'production-healthcheck.yml'), 'utf8'),
      'Error pages requested by name answer 404',
    )
    const www = (code, redirects = {}) =>
      runStep({
        robots: ROBOTS,
        codes: { 'https://www.example.test/': code },
        redirects,
        script: WWW,
      })

    it('passes when www answers 301 with a Location on the apex', () => {
      const result = www(301, { 'https://www.example.test/': 'https://example.test/' })
      assert.equal(result.status, 0, result.stdout + result.stderr)
    })

    it('passes a 308 too', () => {
      const result = www(308, { 'https://www.example.test/': 'https://example.test/' })
      assert.equal(result.status, 0, result.stdout + result.stderr)
    })

    it('fails when www serves the site itself', () => {
      const result = www(200)
      assert.equal(result.status, 1)
      assert.match(result.stdout, /answered HTTP 200, not 301 or 308/)
    })

    it('fails a 302 and a 301 that leads somewhere other than the apex', () => {
      assert.equal(www(302, { 'https://www.example.test/': 'https://example.test/' }).status, 1)
      const result = www(301, { 'https://www.example.test/': 'https://example.test.evil.test/' })
      assert.equal(result.status, 1)
      assert.match(result.stdout, /not the apex/)
    })

    it('fails a 301 with no Location at all', () => {
      assert.equal(www(301).status, 1)
    })

    const hidden = (codes) => runStep({ robots: ROBOTS, codes, script: HIDDEN })

    it('passes when both error pages answer 404 by name', () => {
      const result = hidden({ 'https://example.test/404.html': 404, 'https://example.test/500.html': 404 })
      assert.equal(result.status, 0, result.stdout + result.stderr)
    })

    it('fails when 404.html answers 200 by name', () => {
      const result = hidden({ 'https://example.test/404.html': 200, 'https://example.test/500.html': 404 })
      assert.equal(result.status, 1)
      assert.match(result.stdout, /404\.html answered HTTP 200, not 404/)
    })

    it('fails when only 500.html is exposed', () => {
      const result = hidden({ 'https://example.test/404.html': 404, 'https://example.test/500.html': 200 })
      assert.equal(result.status, 1)
      assert.match(result.stdout, /500\.html answered HTTP 200/)
    })

    it('the live sitemap step queues a sitemap index\'s children instead of probing them as pages', () => {
      const yaml = readFileSync(join(WORKFLOWS, 'production-healthcheck.yml'), 'utf8')
      assert.match(yaml, /grep -qi '<sitemapindex'[\s\S]*?sitemaps\+=\("\$child"\)/)
      assert.match(yaml, /already queued[\s\S]*?\*" \$child "\*\) continue/)
    })

    it('the live sitemap step reads pages the way the offline checker does', () => {
      const yaml = readFileSync(join(WORKFLOWS, 'production-healthcheck.yml'), 'utf8')
      assert.match(yaml, /sed -E 's\/<!--[\s\S]*?<\/\[Hh\]\[Ee\]\[Aa\]\[Dd\]>/)
    })

    describe('sitemap indexes and page markup, run through the step', () => {
      const idx = (...children) =>
        `<sitemapindex>${children.map((c) => `<sitemap><loc>${c}</loc></sitemap>`).join('')}</sitemapindex>`
      const urlset = (...locs) => `<urlset>${locs.map((l) => `<url><loc>${l}</loc></url>`).join('')}</urlset>`
      const CHILD = 'https://example.test/pages.xml'
      const run = (sitemap, pages = {}, extra = {}) =>
        runStep({
          robots: ROBOTS,
          sitemap,
          codes: {
            'https://example.test/robots.txt': 200,
            'https://example.test/sitemap.xml': 200,
            [CHILD]: 200,
            [PAGE]: 200,
            ...extra,
          },
          pages,
        })

      it('follows an index to its child sitemap and checks the pages there', () => {
        const result = run(idx(CHILD), { [CHILD]: urlset(PAGE) })
        assert.equal(result.status, 0, result.stdout + result.stderr)
        assert.match(result.stdout, /1 URL\(s\) listed/)
      })

      it('does not probe the child sitemap as a page', () => {
        const result = run(idx(CHILD), { [CHILD]: urlset(PAGE) })
        assert.doesNotMatch(result.stdout + result.stderr, /0 canonical links/)
      })

      it('fails a page listed by a child sitemap that is noindex', () => {
        const result = run(idx(CHILD), {
          [CHILD]: urlset(PAGE),
          [PAGE]: page(`${canon(PAGE)}<meta name="robots" content="noindex">`),
        })
        assert.equal(result.status, 1)
        assert.match(result.stdout, /meta robots noindex/)
      })

      it('ends on an index that lists itself', () => {
        const result = run(idx('https://example.test/sitemap.xml', CHILD), { [CHILD]: urlset(PAGE) })
        assert.equal(result.status, 0, result.stdout + result.stderr)
      })

      it('fails an empty index', () => {
        const result = run('<sitemapindex></sitemapindex>')
        assert.equal(result.status, 1)
        assert.match(result.stdout, /contains no <loc> entries/)
      })

      it('ignores a commented-out noindex and canonical', () => {
        const html = page(
          `<!-- <meta name="robots" content="noindex"> ${canon('https://example.test/old/')} -->${canon(PAGE)}`,
        )
        const result = run(urlset(PAGE), { [PAGE]: html })
        assert.equal(result.status, 0, result.stdout + result.stderr)
      })

      it('ignores a canonical that appears only after </head>', () => {
        const html = `<html><head>${canon(PAGE)}</head><body>${canon('https://example.test/x/')}</body></html>`
        const result = run(urlset(PAGE), { [PAGE]: html })
        assert.equal(result.status, 0, result.stdout + result.stderr)
      })
    })

    it('both steps are off unless their input is true', () => {
      const yaml = readFileSync(join(WORKFLOWS, 'production-healthcheck.yml'), 'utf8')
      assert.match(yaml, /if: \$\{\{ !cancelled\(\) && inputs\.expect-www-redirect \}\}/)
      assert.match(yaml, /if: \$\{\{ !cancelled\(\) && inputs\.expect-error-pages-hidden \}\}/)
      assert.match(yaml, /expect-www-redirect:\n(?:(?!\n      \S)[\s\S])*?default: false/)
      assert.match(yaml, /expect-error-pages-hidden:\n(?:(?!\n      \S)[\s\S])*?default: false/)
    })
  })
})

/**
 * The anti-vacuous guard on the main health step had no test, which came to
 * light when a mutation to it changed nothing anywhere. It is the guard standing
 * between "this monitor checked the site" and "this monitor checked nothing and
 * said so in green", so it is the last one that should have been taken on trust.
 *
 * It also does not work the way it reads. `IFS=',' read -ra paths <<< ""` yields
 * a one-element array holding the empty string, so `${#paths[@]} -eq 0` never
 * fires for an empty input; the guard that actually catches it is the `checked`
 * tally after the loop has skipped every blank entry. This pins the one that
 * bites rather than the one that looks like it does.
 */
describe("the health step's refusal to pass over nothing", () => {
  const RAW = stepScript(
    readFileSync(join(WORKFLOWS, 'production-healthcheck.yml'), 'utf8'),
    'HTTP health checks',
  )

  const withPaths = (paths) =>
    RAW.replaceAll('${{ inputs.site-url }}', 'https://example.test')
      .replaceAll('${{ inputs.health-paths }}', paths)
      .replaceAll('${{ inputs.min-bytes }}', '512')
      .replaceAll('${{ inputs.expect-text }}', '')
      .replaceAll('${{ inputs.forbid-paths }}', '')

  it('fails rather than passing when health-paths is empty', () => {
    const result = spawnSync('bash', ['-c', withPaths('')], { encoding: 'utf8' })
    assert.equal(result.status, 1, `expected failure, got ${result.status}: ${result.stdout}`)
    assert.match(result.stdout + result.stderr, /proved nothing|No health paths/)
  })

  it('fails when health-paths is only separators and whitespace', () => {
    const result = spawnSync('bash', ['-c', withPaths(' , ,  ')], { encoding: 'utf8' })
    assert.equal(result.status, 1, `expected failure, got ${result.status}: ${result.stdout}`)
    assert.match(result.stdout + result.stderr, /proved nothing|No health paths/)
  })

  /**
   * A small sitemap is a healthy sitemap. The mutation this pins is moving the
   * min-bytes comparison back above the Content-Type switch: that fails this
   * case, which is exactly what failed gorfed.net on 2026-09-21.
   */
  function runSitemapFloor(script) {
    const dir = mkdtempSync(join(tmpdir(), 'health-minbytes-'))
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    writeFileSync(join(dir, 'sitemap.xml'), '<urlset><url><loc>https://example.test/</loc></url></urlset>\n')
    writeFileSync(
      join(bin, 'curl'),
      [
        '#!/usr/bin/env bash',
        'out=/dev/null; url=""',
        'while [ $# -gt 0 ]; do',
        '  case "$1" in',
        '    -o) out="$2"; shift 2 ;;',
        '    -w|--max-time) shift 2 ;;',
        '    -L|-sS|-s|-S) shift ;;',
        '    *) url="$1"; shift ;;',
        '  esac',
        'done',
        'cp "$DIR/sitemap.xml" "$out"',
        'printf "200 %s application/xml\\n" "$url"',
      ].join('\n'),
      { encoding: 'utf8', mode: 0o755 },
    )
    try {
      return spawnSync('bash', ['-c', script], {
        encoding: 'utf8',
        env: {
          ...process.env,
          DIR: dir,
          PATH: `${bin}:${process.env.PATH}`,
          EXPECT_TEXT: '',
        },
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  const sitemapScript = RAW.replaceAll('${{ inputs.site-url }}', 'https://example.test')
    .replaceAll('${{ inputs.health-paths }}', '/sitemap.xml')
    .replaceAll('${{ inputs.min-bytes }}', '2048')
    .replaceAll('${{ inputs.expect-text }}', '')
    .replaceAll('${{ inputs.forbid-paths }}', '')

  it('does not apply the HTML byte floor to a small sitemap', () => {
    const result = runSitemapFloor(sitemapScript)
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /size floor skipped/)
  })

  it('fails the gorfed.net 2026-09-21 shape when XML is treated as HTML-sized', () => {
    const mutated = sitemapScript.replace(
      'text/html*)',
      'text/html*|application/xml*|text/xml*)',
    )
    const result = runSitemapFloor(mutated)
    assert.equal(result.status, 1, `mutation should fail, got ${result.status}: ${result.stdout}`)
    assert.match(result.stdout + result.stderr, /under the 2048 floor/)
  })

  it('still rejects an empty non-HTML body', () => {
    const dir = mkdtempSync(join(tmpdir(), 'health-empty-xml-'))
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    writeFileSync(join(dir, 'empty.xml'), '')
    writeFileSync(
      join(bin, 'curl'),
      [
        '#!/usr/bin/env bash',
        'out=/dev/null',
        'while [ $# -gt 0 ]; do',
        '  case "$1" in',
        '    -o) out="$2"; shift 2 ;;',
        '    -w|--max-time) shift 2 ;;',
        '    -L|-sS|-s|-S) shift ;;',
        '    *) shift ;;',
        '  esac',
        'done',
        'cp "$DIR/empty.xml" "$out"',
        'printf "200 https://example.test/sitemap.xml application/xml\\n"',
      ].join('\n'),
      { encoding: 'utf8', mode: 0o755 },
    )
    try {
      const result = spawnSync('bash', ['-c', sitemapScript], {
        encoding: 'utf8',
        env: {
          ...process.env,
          DIR: dir,
          PATH: `${bin}:${process.env.PATH}`,
          EXPECT_TEXT: '',
        },
      })
      assert.equal(result.status, 1, result.stdout + result.stderr)
      assert.match(result.stdout + result.stderr, /empty body/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

/**
 * A checker that exists and runs nowhere is the defect this repository already
 * fixed one level down: scripts/lib/selfAppliedCheckers.mjs exists because a kit
 * checker was added and never wired into the org's own CI. The same hole was open
 * for the org's own scripts/check-*.mjs, which had no registry and no gate — it
 * simply happened that the one that existed was invoked.
 *
 * Asserting invocation by reading the YAML is the honest form here, because
 * "wired" is a claim about the workflow. But it is not enough on its own: a
 * workflow can name a script that fails the moment it runs. So each is also
 * executed against this repository.
 */
describe("the org's own checkers are wired and pass", () => {
  const checkers = readdirSync('scripts')
    .filter((f) => f.startsWith('check-') && f.endsWith('.mjs'))
    .sort()

  const workflowText = readdirSync(WORKFLOWS)
    .filter((f) => f.endsWith('.yml'))
    .map((f) => readFileSync(join(WORKFLOWS, f), 'utf8'))
    .join('\n')

  it('finds checkers to check, rather than passing over an empty set', () => {
    // At least one, which is what an empty set needs. Was two until 2026-10-20, when
    // check-vhost-capture.mjs was retired with the vhost record (docs/retired-checks.md)
    // and check-fleet.mjs was left as the one org checker.
    assert.ok(checkers.length >= 1, `expected a checker, found none: ${checkers.join(', ')}`)
  })

  for (const checker of checkers) {
    it(`${checker} is invoked by a workflow`, () => {
      assert.ok(
        workflowText.includes(`scripts/${checker}`),
        `scripts/${checker} exists but no workflow runs it, so it asserts nothing`,
      )
    })

    it(`${checker} passes against this repository`, () => {
      // check-fleet's online half needs an organisation token; --offline is the
      // half a pull request can run, and is what the workflow itself invokes.
      const args = checker === 'check-fleet.mjs' ? ['--offline'] : []
      const result = spawnSync('node', [join('scripts', checker), ...args], {
        encoding: 'utf8',
      })
      assert.equal(result.status, 0, `${checker} failed here:\n${result.stdout}${result.stderr}`)
    })
  }
})
