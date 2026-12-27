/**
 * Which of the kit's checkers this repository runs against itself, and why the
 * rest do not apply.
 *
 * The org repository is a consumer of its own kit. Three checkers were wired to
 * run here — the backlog, tracked artefacts, rule citations — and the list was
 * kept by hand, so `check-machine-paths` shipped without being added. It read the
 * git index, and it was validated across the fleet while its own file was still
 * untracked, which is precisely why nothing noticed: `git ls-files` cannot see
 * what is not staged, so the check never saw itself. The commit that landed it
 * made this repository fail its own check on its own pattern definitions.
 *
 * Two adopting repositories then answered the same failure by waiving `/Users/gorf/`
 * outright — the check switched off and still reporting green. That is what an
 * unsatisfiable check produces, and it is worse than no check.
 *
 * So the list gets a gate. Every file in `templates/verification-kit/bin/` must
 * appear in exactly one of the two sets below, and adding a checker without
 * classifying it fails the build. An exclusion carries the reason it cannot run
 * here, in a sentence, because "not applicable" is the claim that needs evidence.
 */

/**
 * Invoked against this repository by `.github/workflows/verification-kit.yml`.
 * The test asserts each name actually appears in that workflow, so moving a step
 * out without moving it out of here fails.
 */
export const SELF_APPLIED = [
  'check-ai-use-version.mjs',
  'check-backlog.mjs',
  'check-fail-closed.mjs',
  'check-machine-paths.mjs',
  'check-playwright-pinned.mjs',
  'check-rule-citations.mjs',
  'check-tracked-artifacts.mjs',
]

/** Name → why running it against this repository would prove nothing. */
export const NOT_APPLICABLE = {
  'assert-checks-started.mjs':
    'Reads a pull request\u2019s check runs from the API. It guards a caller\u2019s CI, not a checkout.',
  'assert-tests-executed.mjs':
    'Takes a test report a runner produces. This repository asserts its own floor directly in the workflow, against a count it computes there.',
  'run-node-tests.mjs':
    'Runs a project\u2019s node:test files. This repository runs its own through scripts/ci-tool-tests.sh, which fails on the same things and holds an exact skip count.',
  'check-voice.mjs':
    'Reads built pages and locale or content files a visitor sees. This repository ships neither; its one piece of public prose, docs/content-guidelines.md, quotes the banned phrases on purpose.',
  'check-ci-headroom.mjs':
    'Reads workflow run durations from the API for a repository under load. Nothing in a checkout answers it.',
  'check-html.mjs':
    'Validates a publish root of HTML pages. This repository publishes no site.',
  'check-links.mjs':
    'Follows links between the pages of a publish root. This repository publishes no site.',
  'record-test-results.mjs':
    'Writes a record from a test report a runner produces. This repository has no Playwright or Vitest report to record.',
  'report-test-history.mjs':
    'A scheduled report over records a repository uploads. This repository uploads none, and the report is never a check.',
  'report-outbound-links.mjs':
    'A scheduled report over a site\u2019s built pages. This repository publishes no site, and the report is never a check.',
  'sync-report-issues.mjs':
    'Files a scheduled report\u2019s findings as issues. This repository runs no such report, and filing issues is not a check.',
  'check-error-pages.mjs':
    'Wants a publish root containing 404.html and 500.html. This repository publishes no site.',
  'check-footer-alignment.mjs':
    'Measures a site\u2019s footer in a browser at six widths. This repository publishes no site and has no footer.',
  'check-kit-drift.mjs':
    'Compares a vendored copy against upstream. Here the kit IS upstream, so it would compare the canonical copy with itself.',
  'check-live-og-image.mjs':
    'Fetches a card from a running origin. There is no origin for an org repository.',
  'check-security-headers.mjs':
    'Fetches headers from a running origin. There is no origin for an org repository.',
  'check-sitemap-pages.mjs':
    'Reads the pages a sitemap lists in a publish root. This repository publishes no site and no sitemap.',
  'check-phone-bars.mjs':
    'Reads a site\'s pull request for a change to its fixed bars. This repository serves no page to a phone.',
  'ios-safari-edges.mjs':
    'Opens a site in the iPhone simulator, by hand on a Mac. This repository publishes no site, and no runner has iOS.',
  'check-privacy-date.mjs':
    'Reads a site\'s privacy page and its shown date across a pull request. This repository publishes no privacy page.',
  'check-og-image.mjs':
    'Wants a social card in a publish root. This repository publishes no site.',
  'check-page-metadata.mjs':
    'Parses shipped HTML pages. There are none.',
  'mutation-canary.mjs':
    'Runs here, but from its own dedicated workflow step over canaries.json rather than as a repository scan \u2014 and it needs a clean tree, so it cannot sit alongside the others.',
  'refresh-kit.mjs':
    'Writes a vendored copy from upstream. It lives in bin/ because consumers run it, but it asserts nothing and here it would overwrite the canonical kit with itself.',
  'write-manifest.mjs':
    'Regenerates MANIFEST.json rather than checking it. The workflow already asserts the committed manifest matches the kit, which is the checking half of this.',
}
