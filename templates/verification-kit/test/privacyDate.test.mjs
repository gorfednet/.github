/**
 * check-privacy-date: one failing case per rule, and the near-misses that decide
 * whether a rule is as narrow as it claims. Each case builds a real git history
 * in a temp directory (made-up domains only) so the check reads a genuine diff.
 */
import { strict as assert } from 'node:assert'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, describe, it } from 'node:test'
import { parseDate, visibleText } from '../bin/check-privacy-date.mjs'

const CHECKER = fileURLToPath(new URL('../bin/check-privacy-date.mjs', import.meta.url))
const dirs = []
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

const sentences = Array.from({ length: 12 }, (_, i) => `We keep item number ${i} of your data for thirty days and then delete it.`).join(' ')
const stamp = (iso) => `Last changed <time datetime="${iso}">shown</time>.`

function pageHtml({ body = sentences, date = '2026-11-01', nav = 'Home About', footer = '© 2026 Example' } = {}) {
  return `<!doctype html><html><body><header><nav>${nav}</nav></header><main><h1>Privacy</h1><p>${body}</p><p>${stamp(date)}</p></main><footer>${footer}</footer></body></html>`
}

const CONFIG = {
  pages: [{
    name: 'privacy',
    file: 'privacy.html',
    region: ['<main', '</main>'],
    datePattern: 'Last changed\\s*<time[^>]*datetime="(\\d{4}-\\d\\d-\\d\\d)"[^>]*>[^<]*</time>',
  }],
}

function git(dir, args, env = {}) {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, ...env } })
}

/** main has `base`; a branch commits `change` dated `onDay`. Returns the repo. */
function repo({ base, change, onDay = '2026-11-20T12:00:00-05:00', config = CONFIG, extraFiles = {}, baseDay = '2026-11-01' }) {
  const dir = mkdtempSync(join(tmpdir(), 'privdate-'))
  dirs.push(dir)
  git(dir, ['init', '-q', '-b', 'main'])
  git(dir, ['config', 'user.email', 'a@example.test'])
  git(dir, ['config', 'user.name', 'a'])
  writeFileSync(join(dir, 'privacy.config.json'), JSON.stringify(config))
  writeFileSync(join(dir, 'privacy.html'), base)
  for (const [n, c] of Object.entries(extraFiles)) writeFileSync(join(dir, n), c)
  git(dir, ['add', '-A'])
  const old = { GIT_AUTHOR_DATE: `${baseDay}T12:00:00-05:00`, GIT_COMMITTER_DATE: `${baseDay}T12:00:00-05:00` }
  git(dir, ['commit', '-qm', 'base'], old)
  git(dir, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])
  git(dir, ['checkout', '-qb', 'pr'])
  if (change !== undefined) writeFileSync(join(dir, 'privacy.html'), change)
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-qm', 'pr', '--allow-empty'], { GIT_AUTHOR_DATE: onDay, GIT_COMMITTER_DATE: onDay })
  return dir
}

const run = (dir, extra = []) =>
  spawnSync('node', [CHECKER, '--config', 'privacy.config.json', '--base', 'origin/main', ...extra], { cwd: dir, encoding: 'utf8' })

describe('parseDate', () => {
  it('reads the three forms and refuses the rest', () => {
    assert.equal(parseDate('2026-11-18'), '2026-11-18')
    assert.equal(parseDate('18 November 2026'), '2026-11-18')
    assert.equal(parseDate('November 18, 2026'), '2026-11-18')
    assert.equal(parseDate('2026-02-30'), null)
    assert.equal(parseDate('soon'), null)
  })
})

describe('visibleText', () => {
  it('ignores tags, comments, JSX spacers and wrapping', () => {
    assert.equal(visibleText('<p>a  <b>b</b>{\' \'}c</p><!-- x -->\n{/* y */}'), 'a b c')
  })
})

describe('check-privacy-date', () => {
  it('passes a PR that touches neither policy nor date', () => {
    const base = pageHtml()
    const r = run(repo({ base, change: base.replace('Example', 'Example Ltd') }))
    assert.equal(r.status, 0, r.stderr)
  })

  it('fails a policy change with the date left alone', () => {
    const r = run(repo({ base: pageHtml(), change: pageHtml({ body: sentences + ' We now also keep logs.' }) }))
    assert.equal(r.status, 1)
    assert.match(r.stderr, /policy text changed but the shown date is still 2026-11-01/)
  })

  it('passes a policy change with the date moved to the PR day', () => {
    const r = run(repo({ base: pageHtml(), change: pageHtml({ body: sentences + ' We now also keep logs.', date: '2026-11-20' }) }))
    assert.equal(r.status, 0, r.stderr)
  })

  it('reads the PR day in Toronto time, not UTC', () => {
    // 21:30 on 20 Nov in Toronto is 02:30 on 21 Nov in UTC.
    const r = run(repo({ base: pageHtml(), change: pageHtml({ body: sentences + ' More.', date: '2026-11-20' }), onDay: '2026-11-20T21:30:00-05:00' }))
    assert.equal(r.status, 0, r.stderr)
  })

  it('fails a policy change dated to some other day', () => {
    const r = run(repo({ base: pageHtml(), change: pageHtml({ body: sentences + ' More.', date: '2026-11-18' }) }))
    assert.equal(r.status, 1)
    assert.match(r.stderr, /not the day of the latest commit that changed the policy text/)
  })

  it('warns, and does not fail, when the date moves with no visible policy change', () => {
    const r = run(repo({ base: pageHtml(), change: pageHtml({ date: '2026-11-20' }) }))
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stderr, /::warning title=Privacy date::privacy: the date moved from 2026-11-01 to 2026-11-20/)
  })

  it('near miss: a footer-only and nav-only change stays green', () => {
    const r = run(repo({ base: pageHtml(), change: pageHtml({ footer: '© 2026 Example, Privacy, Terms', nav: 'Home About Contact' }) }))
    assert.equal(r.status, 0, r.stderr)
  })

  it('near miss: reflowing the markup is not a policy change', () => {
    const r = run(repo({ base: pageHtml(), change: pageHtml().replace('<p>', '<p>\n   ').replace('</p><p>', '</p>\n\n<p>') }))
    assert.equal(r.status, 0, r.stderr)
  })

  it('fails closed on a page that is not there', () => {
    const r = run(repo({ base: pageHtml(), change: pageHtml(), config: { pages: [{ ...CONFIG.pages[0], file: 'nope.html' }] } }))
    assert.equal(r.status, 2)
    assert.match(r.stderr, /does not exist at HEAD/)
  })

  it('fails closed on a date it cannot parse', () => {
    const bad = pageHtml().replace('2026-11-01', '2026-13-45')
    const r = run(repo({ base: bad, change: bad }))
    assert.equal(r.status, 2)
    assert.match(r.stderr, /not a date I can parse/)
  })

  it('fails closed on a page with no date line', () => {
    const none = pageHtml().replace(/Last changed[^<]*<time[^>]*>[^<]*<\/time>\./, '')
    const r = run(repo({ base: none, change: none }))
    assert.equal(r.status, 2)
    assert.match(r.stderr, /found no date/)
  })

  it('fails closed on a region that matches nothing', () => {
    const r = run(repo({ base: pageHtml(), change: pageHtml(), config: { pages: [{ ...CONFIG.pages[0], region: ['<article', '</article>'] }] } }))
    assert.equal(r.status, 2)
    assert.match(r.stderr, /matches nothing/)
  })

  it('fails closed when the region leaves almost no text', () => {
    const tiny = `<main><p>Hi.</p><p>${stamp('2026-11-01')}</p></main>`
    const r = run(repo({ base: tiny, change: tiny }))
    assert.equal(r.status, 2)
    assert.match(r.stderr, /characters of policy text/)
  })

  it('fails closed on an empty page list and an unresolvable base', () => {
    assert.equal(run(repo({ base: pageHtml(), change: pageHtml(), config: { pages: [] } })).status, 2)
    const dir = repo({ base: pageHtml(), change: pageHtml() })
    const r = spawnSync('node', [CHECKER, '--config', 'privacy.config.json', '--base', 'origin/missing'], { cwd: dir, encoding: 'utf8' })
    assert.equal(r.status, 2)
    assert.match(r.stderr, /failed/)
  })

  it('near miss: a date in another file is read from that file', () => {
    const cfg = { pages: [{ name: 'p', file: 'privacy.html', region: ['<main', '</main>'], dateFile: 'date.ts', datePattern: "REVISED = '(\\d{4}-\\d\\d-\\d\\d)'" }] }
    const html = pageHtml().replace(/<p>Last changed.*?<\/p>/, '')
    const dir = repo({ base: html, change: html, config: cfg, extraFiles: { 'date.ts': "export const REVISED = '2026-11-01'" } })
    assert.equal(run(dir).status, 0)
    writeFileSync(join(dir, 'date.ts'), "export const REVISED = '2026-11-20'")
    git(dir, ['commit', '-qam', 'bump'], { GIT_AUTHOR_DATE: '2026-11-20T10:00:00-05:00' })
    const r = run(dir)
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stderr, /::warning/)
  })

  it('--today overrides the commit dates', () => {
    const r = run(repo({ base: pageHtml(), change: pageHtml({ body: sentences + ' More.', date: '2026-12-25' }) }), ['--today', '2026-12-25'])
    assert.equal(r.status, 0, r.stderr)
  })

  it('--today refuses a non-ISO date, as its message and docs promise', () => {
    const dir = repo({ base: pageHtml(), change: pageHtml({ body: sentences + ' More.', date: '2026-12-25' }) })
    for (const bad of ['25 December 2026', 'December 25, 2026']) {
      const r = run(dir, ['--today', bad])
      assert.notEqual(r.status, 0)
      assert.match(r.stderr, /--today wants YYYY-MM-DD/)
    }
  })

  it('passes a second same-day policy edit when the date already shows that day', () => {
    const base = pageHtml({ date: '2026-11-20' })
    const r = run(repo({ base, change: pageHtml({ date: '2026-11-20', body: sentences + ' A typo fix.' }) }))
    assert.equal(r.status, 0, r.stderr)
  })

  it('fails a date that moves back, even to a day the PR has a commit', () => {
    const r = run(repo({ base: pageHtml({ date: '2026-11-25' }), change: pageHtml({ date: '2026-11-20', body: sentences + ' More.' }), baseDay: '2026-11-25' }))
    assert.equal(r.status, 1)
    assert.match(r.stderr, /moved back, from 2026-11-25 to 2026-11-20\. Set it to 2026-11-25\..*day of the revert/)
  })

  it('fails when the visible date and the attribute disagree', () => {
    const cfgVisible = { pages: [{ ...CONFIG.pages[0] }] }
    const html = (shown) => pageHtml().replace('>shown<', `>${shown}<`)
    const base = html('1 November 2026')
    const change = html('1 November 2026').replace('2026-11-01', '2026-11-20').replace(sentences, sentences + ' More.')
    const r = run(repo({ base, change, config: cfgVisible }))
    assert.equal(r.status, 1)
    assert.equal(run(repo({ base, change, config: { ...cfgVisible, mode: 'warn', planRow: '2.17' } })).status, 0, 'a finding, so warn softens it')
    assert.match(r.stderr, /shown text says 1 November 2026 but the date captured is 2026-11-20/)
  })

  it('counts only commits that change the policy text', () => {
    const dir = repo({ base: pageHtml(), change: pageHtml({ body: sentences + ' More.', date: '2026-11-22' }), onDay: '2026-11-20T12:00:00-05:00', extraFiles: {} })
    writeFileSync(join(dir, 'other.txt'), 'x')
    git(dir, ['add', '-A'])
    git(dir, ['commit', '-qm', 'unrelated'], { GIT_AUTHOR_DATE: '2026-11-22T12:00:00-05:00' })
    writeFileSync(join(dir, 'privacy.html'), pageHtml({ body: sentences + ' More.', date: '2026-11-22', footer: 'other footer' }))
    git(dir, ['commit', '-qam', 'footer only'], { GIT_AUTHOR_DATE: '2026-11-22T13:00:00-05:00' })
    const r = run(dir)
    assert.equal(r.status, 1, r.stderr)
  })

  it('a page moved with its config, text untouched, needs no date change', () => {
    const dir = repo({ base: pageHtml(), change: undefined })
    git(dir, ['mv', 'privacy.html', 'privacy-new.html'])
    writeFileSync(join(dir, 'privacy.config.json'), JSON.stringify({ pages: [{ ...CONFIG.pages[0], file: 'privacy-new.html' }] }))
    git(dir, ['add', '-A'])
    git(dir, ['commit', '-qm', 'move'], { GIT_AUTHOR_DATE: '2026-11-20T12:00:00-05:00' })
    const r = run(dir)
    assert.equal(r.status, 0, r.stderr)
  })

  it('fails when the PR edits the policy and widens exclude to hide the edit', () => {
    const dir = repo({ base: pageHtml(), change: pageHtml({ body: sentences + ' We now also keep logs.' }) })
    writeFileSync(join(dir, 'privacy.config.json'), JSON.stringify({ pages: [{ ...CONFIG.pages[0], exclude: ['We now also keep logs\\.'] }] }))
    git(dir, ['add', '-A'])
    git(dir, ['commit', '-qm', 'hide'], { GIT_AUTHOR_DATE: '2026-11-20T12:00:00-05:00' })
    const r = run(dir)
    assert.equal(r.status, 1)
    assert.match(r.stderr, /changes the config's region, exclude or datePattern/)
  })

  it('fails when the PR drops a guarded page from the config', () => {
    const dir = repo({ base: pageHtml(), change: undefined })
    writeFileSync(join(dir, 'privacy.config.json'), JSON.stringify({ pages: [{ ...CONFIG.pages[0], name: 'other' }] }))
    git(dir, ['add', '-A'])
    git(dir, ['commit', '-qm', 'drop'], { GIT_AUTHOR_DATE: '2026-11-20T12:00:00-05:00' })
    const r = run(dir)
    assert.equal(r.status, 1)
    assert.match(r.stderr, /in the base config but not in this PR's config/)
  })

  it('fails an abbreviated shown date that is another day, reads a matching one, and cannot tell on a made-up month', () => {
    const base = pageHtml().replace('>shown<', '>Nov 1, 2026<')
    const same = base.replace(sentences, sentences + ' More.').replace('2026-11-01', '2026-11-20')
    assert.equal(run(repo({ base, change: same })).status, 1)
    const ok = same.replace('Nov 1, 2026', 'Nov 20, 2026')
    assert.equal(run(repo({ base, change: ok })).status, 0)
    const dotted = same.replace('Nov 1, 2026', 'Nov. 20, 2026')
    assert.equal(run(repo({ base, change: dotted })).status, 0)
    const odd = base.replace('Nov 1, 2026', 'Foo 1, 2026')
    assert.equal(run(repo({ base: odd, change: odd })).status, 2)
  })

  it('passes a config-only PR that widens the scope while the page is untouched', () => {
    const dir = repo({ base: pageHtml(), change: undefined })
    writeFileSync(join(dir, 'privacy.config.json'), JSON.stringify({ pages: [{ ...CONFIG.pages[0], exclude: ['Home About'] }] }))
    git(dir, ['add', '-A'])
    git(dir, ['commit', '-qm', 'scope only'], { GIT_AUTHOR_DATE: '2026-11-20T12:00:00-05:00' })
    const r = run(dir)
    assert.equal(r.status, 0, r.stderr)
  })

  it('fails closed when the base config does not parse', () => {
    const dir = repo({ base: pageHtml(), change: undefined })
    git(dir, ['checkout', '-q', 'main'])
    writeFileSync(join(dir, 'privacy.config.json'), '{ not json')
    git(dir, ['commit', '-qam', 'break'], { GIT_AUTHOR_DATE: '2026-11-02T12:00:00-05:00' })
    git(dir, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])
    git(dir, ['checkout', '-q', 'pr'])
    git(dir, ['rebase', '-q', '--onto', 'main', 'main~1', 'pr'], {})
    writeFileSync(join(dir, 'privacy.config.json'), JSON.stringify(CONFIG))
    git(dir, ['commit', '-qam', 'fix config'], { GIT_AUTHOR_DATE: '2026-11-20T12:00:00-05:00' })
    const r = run(dir)
    assert.equal(r.status, 2)
    assert.match(r.stderr, /does not parse/)
  })

  it('follows a renamed config, so moving it does not switch the locks off', () => {
    const dir = repo({ base: pageHtml(), change: pageHtml({ body: sentences + ' We now also keep logs.' }) })
    git(dir, ['mv', 'privacy.config.json', 'privacy.moved.json'])
    writeFileSync(join(dir, 'privacy.moved.json'), JSON.stringify({ pages: [{ ...CONFIG.pages[0], exclude: ['We now also keep logs\\.'] }] }))
    git(dir, ['add', '-A'])
    git(dir, ['commit', '-qm', 'move config'], { GIT_AUTHOR_DATE: '2026-11-20T12:00:00-05:00' })
    const r = spawnSync('node', [CHECKER, '--config', 'privacy.moved.json', '--base', 'origin/main'], { cwd: dir, encoding: 'utf8' })
    assert.equal(r.status, 1)
    assert.match(r.stderr, /changes the config's region, exclude or datePattern/)
  })

  it('requires the day of the latest commit that changed the policy, not any commit day', () => {
    const dir = repo({ base: pageHtml(), change: pageHtml({ body: sentences + ' One.', date: '2026-11-19' }), onDay: '2026-11-19T12:00:00-05:00' })
    writeFileSync(join(dir, 'privacy.html'), pageHtml({ body: sentences + ' One. Two.', date: '2026-11-19' }))
    git(dir, ['commit', '-qam', 'later edit'], { GIT_AUTHOR_DATE: '2026-11-20T12:00:00-05:00' })
    const r = run(dir)
    assert.equal(r.status, 1)
    assert.match(r.stderr, /latest commit that changed the policy text \(2026-11-20\)/)
  })

  it('refuses an entry re-pointed at a copy while the old page still exists', () => {
    const dir = repo({ base: pageHtml(), change: undefined })
    writeFileSync(join(dir, 'privacy-archive.html'), pageHtml())
    writeFileSync(join(dir, 'privacy.html'), pageHtml({ body: sentences + ' We now also keep logs.' }))
    writeFileSync(join(dir, 'privacy.config.json'), JSON.stringify({ pages: [{ ...CONFIG.pages[0], file: 'privacy-archive.html' }] }))
    git(dir, ['add', '-A'])
    git(dir, ['commit', '-qm', 'repoint'], { GIT_AUTHOR_DATE: '2026-11-20T12:00:00-05:00' })
    const r = run(dir)
    assert.equal(r.status, 1)
    assert.match(r.stderr, /still exists at HEAD/)
  })

  it('catches a policy edit when the config names the page as ./privacy.html', () => {
    const cfg = { pages: [{ ...CONFIG.pages[0], file: './privacy.html' }] }
    const dir = repo({ base: pageHtml(), change: pageHtml({ body: sentences + ' We now also keep logs.' }), config: cfg })
    const r = run(dir)
    assert.equal(r.status, 1, r.stderr)
    assert.match(r.stderr, /shown date is still/)
  })

  it('refuses a copy as file when dateFile names the real page', () => {
    const dir = repo({ base: pageHtml(), change: undefined })
    writeFileSync(join(dir, 'privacy-archive.html'), pageHtml())
    writeFileSync(join(dir, 'privacy.html'), pageHtml({ body: sentences + ' We now also keep logs.' }))
    writeFileSync(join(dir, 'privacy.config.json'), JSON.stringify({ pages: [{ ...CONFIG.pages[0], file: 'privacy-archive.html', dateFile: 'privacy.html' }] }))
    git(dir, ['add', '-A'])
    git(dir, ['commit', '-qm', 'repoint'], { GIT_AUTHOR_DATE: '2026-11-20T12:00:00-05:00' })
    const r = run(dir)
    assert.equal(r.status, 1)
    assert.match(r.stderr, /still exists at HEAD/)
  })

  const dateFileCfg = { pages: [{ name: 'p', file: 'privacy.html', region: ['<main', '</main>'], dateFile: 'a.ts', datePattern: "REVISED = '(\\d{4}-\\d\\d-\\d\\d)'" }] }
  const dateFileRepo = () => {
    const html = pageHtml().replace(/<p>Last changed.*?<\/p>/, '')
    return repo({ base: html, change: undefined, config: dateFileCfg, extraFiles: { 'a.ts': "export const REVISED = '2026-11-01'", 'b.ts': "export const REVISED = '2026-11-01'" } })
  }

  it('lets a config-only PR move dateFile to another file', () => {
    const dir = dateFileRepo()
    writeFileSync(join(dir, 'privacy.config.json'), JSON.stringify({ pages: [{ ...dateFileCfg.pages[0], dateFile: 'b.ts' }] }))
    git(dir, ['add', '-A'])
    git(dir, ['commit', '-qm', 'move date'], { GIT_AUTHOR_DATE: '2026-11-20T12:00:00-05:00' })
    const r = run(dir)
    assert.equal(r.status, 0, r.stderr)
  })

  it('refuses a dateFile change in a PR that also edits the policy', () => {
    const dir = dateFileRepo()
    writeFileSync(join(dir, 'notes.ts'), "export const REVISED = '2026-11-20'")
    writeFileSync(join(dir, 'privacy.html'), pageHtml({ body: sentences + ' We now also keep logs.' }).replace(/<p>Last changed.*?<\/p>/, ''))
    writeFileSync(join(dir, 'privacy.config.json'), JSON.stringify({ pages: [{ ...dateFileCfg.pages[0], dateFile: 'notes.ts' }] }))
    git(dir, ['add', '-A'])
    git(dir, ['commit', '-qm', 'swap date file'], { GIT_AUTHOR_DATE: '2026-11-20T12:00:00-05:00' })
    const r = run(dir)
    assert.equal(r.status, 1)
    assert.match(r.stderr, /changes the entry's dateFile/)
  })

  it('requires the latest author day across policy commits, whatever the log order', () => {
    const dir = repo({ base: pageHtml(), change: pageHtml({ body: sentences + ' One.', date: '2026-11-20' }), onDay: '2026-11-20T12:00:00-05:00' })
    writeFileSync(join(dir, 'privacy.html'), pageHtml({ body: sentences + ' One. Two.', date: '2026-11-18' }))
    git(dir, ['commit', '-qam', 'older author day on top'], { GIT_AUTHOR_DATE: '2026-11-18T12:00:00-05:00' })
    const r = run(dir)
    assert.equal(r.status, 1)
    assert.match(r.stderr, /\(2026-11-20\)/)
    assert.match(r.stderr, /--reset-author/)
  })

  /** Write files (null deletes) and commit them on the current branch, dated `day` (committed on `committed`). */
  const commit = (dir, files, day, committed = day) => {
    for (const [name, body] of Object.entries(files)) {
      if (body === null) rmSync(join(dir, name))
      else writeFileSync(join(dir, name), typeof body === 'string' ? body : JSON.stringify(body))
    }
    git(dir, ['add', '-A'])
    git(dir, ['commit', '-qm', 'change'], { GIT_AUTHOR_DATE: `${day}T12:00:00-05:00`, GIT_COMMITTER_DATE: `${committed}T12:00:00-05:00` })
    return dir
  }
  const edited = pageHtml({ body: sentences + ' We now also keep logs.' })
  const stale = (config, base = config) => commit(repo({ base: pageHtml(), config: base }), { 'privacy.html': edited, 'privacy.config.json': config }, '2026-11-20')
  const warn = { ...CONFIG, mode: 'warn', planRow: '2.17' }

  describe('mode', () => {
    it('enforces by default: a finding is an ::error and exit 1, with nothing in the environment', () => {
      for (const config of [CONFIG, { ...CONFIG, mode: 'enforce' }]) {
        const r = run(stale(config))
        assert.equal(r.status, 1, r.stderr)
        assert.match(r.stderr, /::error title=Privacy date::.*shown date is still/)
        assert.doesNotMatch(r.stderr, /::warning/)
      }
    })

    it('warn with a planRow prints the finding as a ::warning and exits 0', () => {
      const r = run(stale(warn))
      assert.equal(r.status, 0, r.stderr)
      assert.match(r.stderr, /::warning title=Privacy date::.*shown date is still/)
      assert.match(r.stderr, /1 finding\(s\) \(warn mode, plan row 2\.17\)/)
      assert.doesNotMatch(r.stderr, /::error|✓/)
    })

    it('warn without a planRow, and any other mode, is exit 2 even on a clean page', () => {
      for (const extra of [{ mode: 'warn' }, { mode: 'warn', planRow: 'soon' }, { mode: 'warn', planRow: '1' }, { mode: 'off' }, { mode: '' }, { mode: null }]) {
        const r = run(repo({ base: pageHtml(), config: { ...CONFIG, ...extra } }))
        assert.equal(r.status, 2, JSON.stringify(extra) + r.stderr)
        assert.match(r.stderr, /::error title=Privacy date::.*(needs planRow|must be "enforce" or "warn")/)
      }
    })

    it('warn does not soften a page it could not read', () => {
      const r = run(repo({ base: pageHtml(), config: { ...warn, pages: [{ ...CONFIG.pages[0], file: 'nope.html' }] } }))
      assert.equal(r.status, 2, r.stderr)
      assert.match(r.stderr, /::error title=Privacy date::/)
    })

    it('a PR cannot turn warn on for its own edit, but can land the switch alone', () => {
      const r = run(stale(warn, CONFIG))
      assert.equal(r.status, 1, r.stderr)
      assert.match(r.stderr, /Land the mode change on its own first/)
      const alone = run(commit(repo({ base: pageHtml() }), { 'privacy.config.json': warn }, '2026-11-20'))
      assert.equal(alone.status, 0, alone.stderr)
    })
  })

  it('a crash is no verdict, so it is exit 2', () => {
    const r = run(repo({ base: pageHtml() }), ['--tz', 'Nowhere/None'])
    assert.equal(r.status, 2, r.stderr)
    assert.match(r.stderr, /RangeError[\s\S]*could not tell/)
  })

  it('refuses a dateFile that is not a path, in words', () => {
    const r = run(repo({ base: pageHtml(), config: { pages: [{ ...CONFIG.pages[0], dateFile: null }] } }))
    assert.equal(r.status, 2)
    assert.match(r.stderr, /::error title=Privacy date::page "privacy": dateFile must be a path/)
  })

  it('refuses two entries with one name', () => {
    const r = run(repo({ base: pageHtml(), config: { pages: [CONFIG.pages[0], CONFIG.pages[0]] } }))
    assert.equal(r.status, 2)
    assert.match(r.stderr, /two page entries are named "privacy"/)
  })

  describe('entries that share one date', () => {
    const noDate = (extra = '') => pageHtml({ body: sentences + extra }).replace(/<p>Last changed.*?<\/p>/, '')
    const entry = (name, constant = 'REVISED') => ({ name, file: `${name}.html`, region: ['<main', '</main>'], dateFile: 'date.ts', datePattern: `${constant} = '(\\d{4}-\\d\\d-\\d\\d)'` })
    /** privacy edited on the 19th and terms on the 20th; the dates are set with the second edit. */
    const twoDays = (pages, before, after) => {
      const dir = repo({ base: noDate(), config: { pages }, extraFiles: { 'terms.html': noDate(), 'date.ts': before } })
      commit(dir, { 'privacy.html': noDate(' One.') }, '2026-11-19')
      return commit(dir, { 'terms.html': noDate(' Two.'), 'date.ts': after }, '2026-11-20')
    }
    const shared = [entry('privacy'), entry('terms')]

    it('passes two entries sharing one dateFile, edited on two days, on the later day', () => {
      const r = run(twoDays(shared, "REVISED = '2026-11-01'", "REVISED = '2026-11-20'"))
      assert.equal(r.status, 0, r.stderr)
      assert.doesNotMatch(r.stderr, /::warning/)
    })

    it('still fails them on the earlier day, or on no move at all', () => {
      for (const day of ['2026-11-19', '2026-11-01']) {
        const r = run(twoDays(shared, "REVISED = '2026-11-01'", `REVISED = '${day}'`))
        assert.equal(r.status, 1, day + r.stderr)
        assert.match(r.stderr, /\(2026-11-20\)/)
      }
    })

    it('sees one date through two patterns that start in different places', () => {
      const wide = { ...entry('terms'), datePattern: "export const REVISED = '(\\d{4}-\\d\\d-\\d\\d)'" }
      const r = run(twoDays([entry('privacy'), wide], "export const REVISED = '2026-11-01'", "export const REVISED = '2026-11-20'"))
      assert.equal(r.status, 0, r.stderr)
    })

    it('says nothing about the entry whose text did not change', () => {
      const dir = repo({ base: noDate(), config: { pages: shared }, extraFiles: { 'terms.html': noDate(), 'date.ts': "REVISED = '2026-11-01'" } })
      const r = run(commit(dir, { 'privacy.html': noDate(' One.'), 'date.ts': "REVISED = '2026-11-20'" }, '2026-11-20'))
      assert.equal(r.status, 0, r.stderr)
      assert.doesNotMatch(r.stderr, /::warning/)
    })

    it('near miss: two constants in one file are two dates, each on its own day', () => {
      const own = [entry('privacy', 'PRIVACY'), entry('terms', 'TERMS')]
      const base = "PRIVACY = '2026-11-01'; TERMS = '2026-11-01'"
      const good = run(twoDays(own, base, "PRIVACY = '2026-11-19'; TERMS = '2026-11-20'"))
      assert.equal(good.status, 0, good.stderr)
      const bad = run(twoDays(own, base, "PRIVACY = '2026-11-20'; TERMS = '2026-11-20'"))
      assert.equal(bad.status, 1, bad.stderr)
    })
  })

  describe('a config at a new path', () => {
    const loose = { pages: [{ ...CONFIG.pages[0], exclude: ['We now also keep logs\\.'] }] }
    // Rewritten far enough that git does not call it a rename.
    const padded = { $comment: 'x'.repeat(4000), ...loose }
    const at = (dir, name = 'new.json') => spawnSync('node', [CHECKER, '--config', name, '--base', 'origin/main'], { cwd: dir, encoding: 'utf8' })

    it('is held to the config the base had, whether the old one is deleted or left behind', () => {
      for (const old of [null, CONFIG]) {
        const r = at(commit(repo({ base: pageHtml() }), { 'privacy.html': edited, 'new.json': padded, 'privacy.config.json': old }, '2026-11-20'))
        assert.equal(r.status, 1, r.stderr)
        assert.match(r.stderr, /changes the config's region, exclude or datePattern/)
      }
    })

    it('may not drop a guarded page, or turn warn on for its own edit', () => {
      const dropped = at(commit(repo({ base: pageHtml() }), { 'new.json': { ...padded, pages: [{ ...CONFIG.pages[0], name: 'other' }] }, 'privacy.config.json': null }, '2026-11-20'))
      assert.equal(dropped.status, 1, dropped.stderr)
      assert.match(dropped.stderr, /in the base config but not in this PR's config/)
      const softened = at(commit(repo({ base: pageHtml() }), { 'privacy.html': edited, 'new.json': warn, 'privacy.config.json': null }, '2026-11-20'))
      assert.equal(softened.status, 1, softened.stderr)
    })

    it('is exit 2 when the old config does not parse, or when the base has two', () => {
      const broken = repo({ base: pageHtml(), extraFiles: { 'privacy.config.json': '{ "pages": [], "datePattern" not json' } })
      assert.equal(at(commit(broken, { 'new.json': CONFIG }, '2026-11-20')).status, 2)
      const two = repo({ base: pageHtml(), extraFiles: { 'second.json': JSON.stringify(CONFIG) } })
      const r = at(commit(two, { 'new.json': CONFIG }, '2026-11-20'))
      assert.equal(r.status, 2)
      assert.match(r.stderr, /the base has 2 privacy-date configs/)
    })

    it('near miss: prose, code, other JSON and fixtures that quote a config do not block an adoption', () => {
      const dir = repo({
        base: pageHtml(),
        config: { note: 'not a config' },
        extraFiles: {
          'README.md': 'Set "datePattern" in the config.',
          'tool.mjs': '// { "datePattern": 1 }',
          'other.json': '{ "datePattern": "yyyy" }',
          'loose.json': '{ "datePattern": "yyyy" // with a comment\n}',
          'fixture.json': JSON.stringify({ pages: [{ ...CONFIG.pages[0], name: 'made-up', file: 'nowhere.html' }] }),
        },
      })
      const r = at(commit(dir, { 'new.json': CONFIG }, '2026-11-20'))
      assert.equal(r.status, 0, r.stderr)
    })
  })

  describe('wrong reds a PR could not get out of', () => {
    const later = { base: pageHtml({ date: '2026-11-25' }), baseDay: '2026-11-25' }
    const more = (date) => pageHtml({ date, body: sentences + ' More.' })

    it('a later date already on main stands when an older edit merges on top of it', () => {
      const r = run(repo({ ...later, change: more('2026-11-25') }))
      assert.equal(r.status, 0, r.stderr)
      assert.equal(run(repo({ ...later, change: more('2026-11-20') })).status, 1)
      // Near miss: an edit after the shown day still has to move it.
      assert.equal(run(repo({ ...later, change: more('2026-11-25'), onDay: '2026-11-26T12:00:00-05:00' })).status, 1)
    })

    it('near miss: an old commit picked onto the page later takes the day it was picked', () => {
      const pick = (date) => run(commit(repo({ ...later }), { 'privacy.html': more(date) }, '2026-11-10', '2026-11-28'))
      const untouched = pick('2026-11-25')
      assert.equal(untouched.status, 1, untouched.stderr)
      assert.match(untouched.stderr, /\(2026-11-28\)/)
      assert.equal(pick('2026-11-28').status, 0)
    })

    it('near miss: a base date in the future shields nothing, and can be corrected', () => {
      const typo = pageHtml({ date: '2027-11-01' })
      const untouched = run(repo({ base: typo, change: more('2027-11-01') }))
      assert.equal(untouched.status, 1, untouched.stderr)
      assert.equal(run(repo({ base: typo, change: more('2026-11-20') })).status, 0)
    })

    it('an edit at the old path, when main has moved the page, has a day', () => {
      const dir = repo({ base: pageHtml(), change: pageHtml({ body: sentences + ' More.', date: '2026-11-20' }) })
      git(dir, ['checkout', '-q', 'main'])
      git(dir, ['mv', 'privacy.html', 'moved.html'])
      commit(dir, { 'privacy.config.json': { pages: [{ ...CONFIG.pages[0], file: 'moved.html' }] } }, '2026-11-19')
      git(dir, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])
      git(dir, ['merge', '-q', '--no-ff', '-m', 'as CI builds it', 'pr'], { GIT_AUTHOR_DATE: '2026-11-28T12:00:00-05:00' })
      const r = run(dir)
      assert.equal(r.status, 0, r.stderr)
      assert.match(r.stderr, /policy text changed/)
    })

    it('a date file can move unedited, and only unedited', () => {
      const cfg = (dateFile) => ({ pages: [{ ...CONFIG.pages[0], dateFile, datePattern: "REVISED = '(\\d{4}-\\d\\d-\\d\\d)'" }] })
      const html = (extra = '') => pageHtml({ body: sentences + extra }).replace(/<p>Last changed.*?<\/p>/, '')
      const move = (files) => run(commit(repo({ base: html(), config: cfg('a.ts'), extraFiles: { 'a.ts': "REVISED = '2026-11-01'" } }), { 'a.ts': null, 'privacy.config.json': cfg('b.ts'), ...files }, '2026-11-20'))
      const plain = move({ 'b.ts': "REVISED = '2026-11-01'" })
      assert.equal(plain.status, 0, plain.stderr)
      const edited = move({ 'b.ts': "REVISED = '2026-11-20'", 'privacy.html': html(' More.') })
      assert.equal(edited.status, 1)
      assert.match(edited.stderr, /changes the entry's dateFile/)
      assert.equal(move({ 'b.ts': "REVISED = '2026-11-01'", 'privacy.html': html(' More.') }).status, 1)
    })

    it('a path spelled another way in the config is the same file', () => {
      const r = run(commit(repo({ base: pageHtml() }), { 'privacy.config.json': { pages: [{ ...CONFIG.pages[0], file: './privacy.html', dateFile: 'privacy.html' }] }, 'privacy.html': pageHtml({ footer: 'x' }) }, '2026-11-20'))
      assert.equal(r.status, 0, r.stderr)
    })

    it('a character and its entity read the same', () => {
      const r = run(repo({ base: pageHtml({ body: `${sentences} It&rsquo;s &mdash; &#8220;fine&#x201d;` }), change: pageHtml({ body: `${sentences} It’s — “fine”` }) }))
      assert.equal(r.status, 0, r.stderr)
      assert.equal(visibleText('&unknown; &#0; &constructor;'), '&unknown; &#0; &constructor;')
    })

    it('a page that is unreadable on main can be repaired, dated the day of the repair', () => {
      const none = pageHtml().replace(/<p>Last changed.*?<\/p>/, '')
      const good = run(repo({ base: none, change: pageHtml({ date: '2026-11-20' }) }))
      assert.equal(good.status, 0, good.stderr)
      assert.equal(run(repo({ base: none, change: pageHtml({ date: '2026-11-01' }) })).status, 1)
    })

    it('moving the file on a later day than the edit does not count as an edit', () => {
      const dir = repo({ base: pageHtml(), change: pageHtml({ body: sentences + ' More.', date: '2026-11-20' }) })
      git(dir, ['mv', 'privacy.html', 'moved.html'])
      const r = run(commit(dir, { 'privacy.config.json': { pages: [{ ...CONFIG.pages[0], file: 'moved.html' }] } }, '2026-11-22'))
      assert.equal(r.status, 0, r.stderr)
    })

    it('a clean merge that joins two edits is not an edit, as in the merge commit CI checks out', () => {
      const lines = (a, b, date) => `<main>\n<p>${a}</p>\n${'<p>filler line</p>\n'.repeat(12)}<p>${b}</p>\n${'<p>filler line</p>\n'.repeat(12)}<p>${stamp(date)}</p>\n</main>`
      const dir = repo({ base: lines('one', 'two', '2026-11-20'), change: lines('ONE more', 'two', '2026-11-20') })
      git(dir, ['checkout', '-q', 'main'])
      commit(dir, { 'privacy.html': lines('one', 'TWO more', '2026-11-20') }, '2026-11-20')
      git(dir, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])
      git(dir, ['merge', '-q', '--no-ff', '-m', 'as CI builds it', 'pr'], { GIT_AUTHOR_DATE: '2026-11-28T12:00:00-05:00' })
      const r = run(dir)
      assert.equal(r.status, 0, r.stderr)
    })

    it('an arrow function in a JSX attribute is markup, not policy text', () => {
      const jsx = (handler) => pageHtml({ body: `${sentences} <button onClick={() => ${handler}}>Close</button>` })
      const r = run(repo({ base: jsx('close()'), change: jsx('dismiss()') }))
      assert.equal(r.status, 0, r.stderr)
    })
  })
})
