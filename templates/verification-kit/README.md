# Verification kit

Five plain-node checks that stop a green build from lying to you.

Every one of them exists because the corresponding failure actually happened,
and in each case the symptom was silence rather than an error: a CI job that
ran nine specs and executed none of them, a review bot whose findings printed
in the same bucket as a clean pass, 548 cache blobs committed to `main` under
an ignore rule that did not cover them.

## Constraints this kit is built to

- **Plain node, no dependencies, no `package.json` required.** Several projects
  in the fleet are static sites with no npm at all. A kit that needs a
  toolchain is a kit those projects never get.
- **Every check fails closed.** A missing report, an unreadable manifest, an
  API error, an empty file list — each of these is the condition the check
  exists to catch, so none of them may exit 0.
- **Nothing is trusted until it has been watched failing.** `canaries.json`
  holds the proof, and it runs in CI.

## What is in it

| File | What it refuses to let happen |
|---|---|
| `bin/assert-tests-executed.mjs` | A test job reporting success while executing zero tests. Reads Playwright and Vitest JSON. |
| `bin/run-node-tests.mjs` | A `node:test` suite that is green over a failure. `node --test` exits 0 when an `after` hook in a `describe` fails or a `describe` body throws (Node 22), when a top-level `after` never settles (Node 22 and 24) and when a file holds no test. Runs each file by itself, fails on all of those by name, and holds the floor (`--min`) and the skips (`--max-skipped`, 0 unless given). Plan rows 1.699 and 1.700. |
| `bin/record-test-results.mjs` | A test's history lasting only as long as its CI log. Writes one JSON record per job from Playwright or Vitest reports: every test, its outcome, attempts and duration. Fails, and writes nothing, on a report it cannot read. |
| `bin/report-test-history.mjs` | "This test never fails" said from memory. Reads a month of those records: failures, passes on a retry, the slowest 20 and the tests that never failed. A failed or partial read exits 2. |
| `bin/check-ci-headroom.mjs` | A job quietly growing into its `timeout-minutes`. Green until it is not, and then it lands on an unrelated PR. |
| `bin/assert-checks-started.mjs` | A pull request whose CI failed to *start*. That produces no check runs, so `gh pr checks` shows nothing at all and it reads as a repo with no CI. Also a run whose jobs failed without running a step (GitHub refusing jobs while an account's payment fails), which reads as a broken branch nobody tested. |
| `bin/check-backlog.mjs` | The plan of record decaying into prose nobody validates. |
| `bin/check-rule-citations.mjs` | A code comment citing a rule number that has moved, or no longer exists. |
| `bin/check-tracked-artifacts.mjs` | Generated files reaching `main` under an ignore rule that does not cover them. |
| `bin/check-kit-drift.mjs` | This copy of the kit silently falling behind the canonical one, or being edited in place. |
| `bin/mutation-canary.mjs` | A guard nobody has ever seen fail being counted as coverage. |
| `bin/check-voice.mjs` | Copy drifting back to praise-then-pivot summaries, software metaphors, "delivers value" and "Learn more" links, and warns on runs of "I" openers, commas that join sentences and a lone digit before a counted noun. Enforces the checkable half of [`docs/content-guidelines.md`](../../docs/content-guidelines.md). |
| `bin/check-privacy-date.mjs` | A privacy page's "last changed" date going stale after a policy edit, or moving with no edit behind it. Reads the pull request's own diff and the commit dates, never the network, and fails closed on a missing page, region or date. Rule V78. Fails by default; a config with `"mode": "warn"` and a `planRow` turns findings into warnings, never a page, date or base it could not read. Exit 1 is a finding, 2 is could not tell. |
| `assets/ai-use-item/` | The AI Use footer item written nine times, each with its own baseline fault. One stylesheet (`ai-use-item.css`), the markup contract (`ai-use-item.html`) and a README with the custom properties and the Popover hook. A static site that can't serve the kit path lists a served copy in `kit-copies.json`; `refresh-kit` writes it and `check-kit-drift` holds it, in a site that wires `check-kit-drift --offline` in its own workflow. Plan row 1.216a, design `docs/design/2026-12-footer-shared-item.md`. |
| `bin/check-footer-alignment.mjs` | A footer item (the AI Use button, Terms, the copyright) sitting off its neighbours: another baseline, size or line-height, overlapping, or off the right edge, at 1440, 1024, 768, 414, 375 and 320 px. Measures in Chromium from the site's own `verification-kit/footer-align.json` (starter in `templates/footer-align.json`), fails closed on a selector that matches nothing or a run that measured fewer items than configured. A row with `"sameLine": true` also fails an item dropped clear of its neighbours' text height (check `wrapped`), which the default reads as wrapped and skips. A row can name its `"role": "ai-use"` and `"role": "copyright"` items (row 1.251), one of each: the run then fails unless the two share a line at some width (check `neighbour`) and the copyright's text has the sign, the word or a year (check `copyright-text`), so a button beside only a divider glyph, or alone on its line at every width, no longer passes. A config with half the pair, or with a pair never on screen at the same width, is refused. Limits: one width on a shared line is enough, so add `sameLine` for all of them; the `ai-use` item's own text is not read; two copies of an item for different widths cannot both carry the role; a copyright whose sign and year sit in an element that wraps below its first line reads as `copyright-text`, so point the selector at the part that holds them; a misspelling other than case, a plural, a hyphen or an underscore reads as no role; a row with no roles is not held to any of this. `mode: "warn"` with a `planRow` for a site that does not pass yet. Rule V79, plan row 1.215. |
| `bin/ios-safari-edges.mjs` | A page showing above its header or below its bottom bar on an iPhone, a bar off its edge, or a field covered while someone types. Drives the simulator's own Safari with real touches, by hand on a Mac with Xcode: see [Phones](#phones). Rule V80. |
| `bin/check-playwright-pinned.mjs` | A workflow that installs `playwright-core`, `playwright` or `@playwright/test` with no exact version (`npm install playwright-core`, `@latest`, `@^1`). A floating install takes the newest release that day, so the footer job goes red under a pull request that touched nothing (rule 5). Reads `.github/workflows` and `.github/actions`, fails closed on none. A bare `npx playwright install` runs what is already installed and is not flagged (a known limit: with no lockfile entry it would fetch the newest). A version that is not a literal `x.y.z` (a variable like `$PW_VERSION`, or a prerelease with a hyphen inside, `1.50.0-alpha-1`) reads as floating and fails closed. Nothing enforces it in a site until the site wires the step. Starter job in `templates/footer-job.yml`. Rule V79 item 6, plan row 1.250. |
| `bin/check-actions-pinned.mjs` | A third-party action named by tag or branch, which whoever holds the tag can change under us. Wants a full commit SHA with the version in a comment, in `.github/workflows`, `.github/actions` and a root `action.yml`; gorfednet's own actions follow `@main`. Fails closed on no files. The shared verification gate runs it, failing, once a repository's vendored kit contains it; a repository with its own CI adds `node verification-kit/bin/check-actions-pinned.mjs` at its kit sync. Plan row 1.761. |
| `bin/check-fail-closed.mjs` | A `runs-on` that goes to a billed hosted runner when its variable or input is unset (`vars.HEAVY_RUNS_ON \|\| '"ubuntu-latest"'`). Evaluates each expression with the settings unset and set, so a plain hosted runner, one a condition picks, and a fallback to a name no runner has all pass. Reads `.github/workflows`, fails closed on none or on an expression it cannot read. Enforced in the gate. |
| `bin/check-security-headers.mjs` | A live site that serves none of the security headers, or serves them on a page but not on a static asset (nginx drops inherited `add_header` in a `location` with its own). Fetches each `--page` and needs `X-Content-Type-Options: nosniff`, a `Referrer-Policy` that keeps the full URL from other sites (`unsafe-url` and `no-referrer-when-downgrade` fail), `X-Frame-Options: DENY` or `SAMEORIGIN` or a CSP `frame-ancestors` (which overrides it, so an open one fails beside `DENY`), and on https `Strict-Transport-Security` with `max-age` of at least 15552000. A redirect fails. An HTTP error or unreachable site is reported apart, never as a pass. Limit: an error page's own headers are not judged, so a vhost missing `always` isn't caught; `--min-pages` fails closed. Run by `production-healthcheck.yml` when `expect-security-headers` is true (default false until a site serves them). Backlog `assess-1112-d1-security-headers-dropped-or-missing`. |
| `bin/check-ai-use-version.mjs` | A vendored AI Use Levels spec staying at an old version after a release, or being edited in place. Finds the spec by its content, compares to `lib/ai-use-levels-pin.json` in this kit and never to the network, and reads the same spec re-indented as current. Enforced in the gate: a stale or edited copy fails the job. A repository known to carry a copy sets the gate's `require-ai-use-spec` input, so a copy that is renamed or put under a fixtures directory fails instead of reading as none. Plan rows 2.18 and 2.18a. |
| `bin/check-links.mjs` | A built page linking to a page, asset, font or #fragment the build does not contain. Reads every page and stylesheet under the root, not a sample. Outbound links are not read: someone else's server belongs in a scheduled report. |
| `bin/check-html.mjs` | A page the browser quietly repairs before axe sees it: a duplicate id, a stray end tag, a link inside a link. Runs the W3C's Nu Html Checker offline from the repository's `vnu-jar` and needs Java 11 or later. Errors fail; warnings are listed. |
| `bin/report-outbound-links.mjs` | A link to another site that died, found by a visitor first. Scheduled only, never a pull request check: it files a 404, a 410, a dead name, a refused connection or a bad certificate (once a control host shows the runner is online), and lists a bot wall, a timeout or a 5xx without filing it. |
| `bin/sync-report-issues.mjs` | A scheduled report read by nobody because its run was green. Files each finding as an issue that carries its backlog entry, comments while it is still seen, and closes it on the first run that does not see it. |

The checks that ask GitHub about a repository (`assert-checks-started`,
`check-ci-headroom`, `check-backlog --verify-prs`) take it from `--repo owner/name`, then `GITHUB_REPOSITORY`, then the origin of the
clone they run in, and print which one they used as their first line on stderr.
An argument they do not recognise is an error rather than ignored: a dropped
`--repo=…` used to fall back to the clone's origin and report another
repository's pull request under the number asked about.

## Install

Copy `verification-kit/` into the project, commit it, and wire the checks into
whatever the project already runs. There is no installer, because half the
fleet has nothing to install with.

```sh
cp -R templates/verification-kit ./verification-kit
cp verification-kit/templates/backlog.json docs/backlog.json
cp verification-kit/templates/canaries.json ./canaries.json   # tier 3 only
cp docs/verification-rules.md docs/verification-rules.md      # from gorfednet/.github
cp docs/content-guidelines.md docs/content-guidelines.md      # from gorfednet/.github
```

## Adoption tiers

- **Tier 1**: the vendored kit, `docs/backlog.json`, the drift check, and
  `check-voice` in every repository with user-facing copy (a site, an app, a
  published report). A tool with no visitor-facing text skips `check-voice`.
- **Tier 2**: tier 1 plus `assert-tests-executed` on every test job, or
  `run-node-tests` where the tests are `node:test` files.
- **Tier 3**: tier 2 plus `canaries.json` run by `mutation-canary`.

`scripts/check-fleet.mjs` asks for the files each tier requires; it does not
yet ask whether `check-voice` is wired, because that is a line in a workflow or
a test script rather than a file, and the fleet adopts it repository by
repository first.

The kit directory is **only** canonical files plus `templates/`. Your backlog
and your canaries live outside it, at the paths above. This is not tidiness:
the kit is copied wholesale, so anything you leave inside it travels to the
next project that adopts. It has happened once already, which is why
`check-kit-drift` now reports any unmanifested file in there as drift.

## Rules, and adding your own

[`docs/verification-rules.md`](../../docs/verification-rules.md) holds the
shared rules as `V1`…`Vn`. It is **append-only**: those numbers are cited from
code in other repositories, so renumbering dangles someone else's comment.

A project's own rules go in `docs/verification-rules.local.md` under a prefix
it picks once — `**BC-1. …**`, `**4C-1. …**`. Local numbering can never collide
with the shared sequence, so you never have to negotiate with the fleet to
write down something you learned this morning. When a local rule turns out to
be true of a second project, add a `V` entry that cites it; the local rule
stays where it is so its citations keep resolving.

`check-rule-citations.mjs` holds both sequences gapless and every citation
resolvable. A citation is a number on the same line as the word "rule", so
prose that ends a sentence in "rules" above a line beginning with a digit is not
one.

## Voice

`check-voice.mjs` reads what a visitor reads and fails on the phrase lists in
rules 4, 6, 8, 9 and 10 of [`docs/content-guidelines.md`](../../docs/content-guidelines.md),
on "Learn more", "Click here", "Get started" and "Read more" as link or button
text, on a summary over four sentences, and on the praise-then-pivot summary
(a first sentence of eight words or fewer with no digit, then one beginning
The, Its, Where or What). Rule 10's tics are allowed once per file and never
in a summary or heading.

Since v0.49.0 it also checks the habits a model writes by default. Errors:
antithesis ("X, not Y", "not X but Y"; "not only", "not just", "does not X, but
Y" and quoted labels pass) and a colon-led statement (a noun phrase of one to
four words, a colon and a full sentence; headings, labels, list leads, times,
ratios, step numbers and labels such as "Note:" pass). Warnings, printed as
`path:where: warning rule X "text"` and never failing the run: long rhythm (a
sentence over 22 words, or a paragraph of four or more sentences within 4 words
of a median above 16) and the abstract nouns "judgment", "intent", "posture", "craft",
"clarity", "the space between", "at scale" and "end-to-end". "best-in-class" is
already an error under rule 8. Five register warnings (guideline, 17 November
2026) read body text and summaries: `i-run`, `i-share`, `i-lead` and `i-join`
count sentences and paragraphs that open with "I", and `commas` flags a sentence
with 2 or more commas outside a list. From v0.92.0 `numbers` warns on a lone
digit from 1 to 9 before a counted noun in prose ("2 sentences"); Canadian Press
spells it out. The guideline's Enforcement section gives
the exact conditions. The allowlist covers warnings too: a repository
that keeps a positioning sentence with "judgment" lists it with its reason and
review date, and the list only shrinks.

```sh
npm run build && node verification-kit/bin/check-voice.mjs          # dist/ or build/ HTML
node verification-kit/bin/check-voice.mjs 'src/content/locales/en.ts' 'content/*.json' \
  --allow voice-allow.json --allow-shrinks /tmp/voice-allow.main.json
node verification-kit/bin/check-voice.mjs README.md 'docs/**/*.md' --term Door   # a spec repository
```

Markdown is read as a document: each paragraph, heading, list item, table cell
and blockquote line is one string, located as `L<line>`. Fenced code blocks and
inline code are skipped, link text is read and its URL is not, and front matter
is read as key/value pairs. A paragraph under a heading that says Summary or
Abstract is held to the summary rules.

Scripts are read as code. In TS and JS every string and template literal is
read; a `${}` substitution reads as the digit 0, and the strings inside it are
read too. From v0.50.0 JSX is read as well, in every script but `.ts`, `.mts` and
`.cts`, where `<T>` is a cast: a block's text with its inline elements and `{…}`
children joined in, the way a `<p>` reads in HTML, and string attributes other
than code ones such as `className` and `href`. An `h1` to `h4` is a heading, `a`,
`button` and a component named like `Link` are link text, a class naming
"summary" makes the element one summary, and `code`, `pre`, `kbd`, `samp`, `script`
and `style` are skipped. So a React site lints `'src/**/*.tsx'` and no longer
needs to scan its bundle. Code held in a template, such as a shader, is read like
any other literal, so leave that file out of the globs or allowlist the hit.

`--term <word>` (repeatable) exempts a word a specification uses as a defined
term, such as a field called "Door". It is case-sensitive and word-bounded:
`--term Door` exempts "the Door field" and still fails "every door" and
"Doors". The phrase lists themselves do not change, so a repository that
names its fields after a metaphor says so on its command line.

The phrase lists match a hyphenated "let-down" (the noun) never and an
unhyphenated "a let down" always: the lint cannot tell that noun from the verb,
and the plain rewrite is better either way. "stray" matches the bare word only,
not "astray" or "strayed".

A glob that matches nothing fails (V2). Text inside double quotes, straight or
curly, or curly single quotes is exempt: it is the site's own label being
quoted. Straight single quotes are not, because they are also apostrophes.
The allowlist is a JSON array of `{match, where, reason, reviewBy}`; a lapsed
`reviewBy` warns and never fails (V5), an entry that allowed nothing warns, and
`--allow-shrinks <previous>` (for example `git show origin/main:voice-allow.json`)
fails on any entry the previous list did not have.

## Phones

No browser on a runner has the strips Safari leaves beside a phone's status bar and
address bar, so a fixed bar is checked in the simulator's own Safari (V80). It needs a
Mac with Xcode and nothing else: no packages, and one free simulator.

```sh
xcrun simctl list devices available        # pick an iPhone, and copy its id
npm run build && npx vite preview --host 127.0.0.1 --port 4193 --strictPort &
node verification-kit/bin/ios-safari-edges.mjs --address http://127.0.0.1:4193 \
  --states states.json --udid <id> --out .tmp/edges
```

`states.json` lists the pages and the bars each must have:

```json
[{ "name": "home", "path": "/", "top": true, "bottom": false },
 { "name": "contact", "path": "/contact/", "top": true, "bottom": false, "fields": 3 },
 { "name": "menu", "path": "/", "top": true, "bottom": false, "before": "document.querySelector('#menu').click(); return document.querySelector('#nav').checkVisibility()" }]
```

`top` and `bottom` are `true`, `false`, `"floating"`, for a bar meant to stand off its
edge, or `"scrolled"`, for one that sticks only further down the page. A page that opens under
a dialog or a panel says `"dialog": true`: its fields are touched, and its bars aren't judged. A bar that isn't on the list is a finding too. A site that lays its own colour over
its content to keep the strips clean names that layer in `except`, or it is marked as page. `before` returns `false` when it didn't get there, and the run stops.
A header that hides on the way down can't be listed, and one listed `true` that turns fixed only
after a scroll fails the film. A `"scrolled"` bar is judged in stills and never filmed, and is a
finding if it never sticks. A bar in shadow DOM, or one that takes no touches, isn't seen.

Each page runs on three phones: one out of the box, and two with dark appearance, the
compact tab bar and Adaptive Dark Mode, with Reduce Transparency on and off. A page of the
check's own, with a known fault at the top, goes first on each, so a setting that no longer
takes ends the run. It has no bottom bar, and is meant to be clear on the first phone. Fields are
touched on the first phone only, with the Mac's keyboard not connected to the simulator. The settings go back afterwards. If the header is
pink or violet, give another `--marker`. Allow 12 seconds a page for each phone. The last
line goes in the pull request's body:

```
ios-safari-edges: 27 of 27 screens clear, 3 of 3 fields clear, 3 pages on plain, status-band, status-shade, iPhone 17, iOS 27.3, http://127.0.0.1:4193, 2026-12-27T03:22Z
```

A live address works as well. Its names are asked of public DNS, never of this
machine's, and the run stops before the first page if a filter is in the way. Only
GETs are sent, so no form is ever posted, and what a page asks of other hosts by itself (a
fetch, a beacon, a font named in another host's stylesheet) is refused and its host printed: a
bar such a host draws isn't there to be checked. A page that isn't answered with 200 stops the
run, and so do settings left by a run that was killed. A page whose body has padding at its
sides can't be read, and a gap between two parts of the page just inside a bar can be taken for
the bar's edge: look at the picture behind a finding. Run one simulator at a time: with three
booted, touches time out. A bar that changes
colour without a load isn't covered: Safari can keep the strip of the page before.

It can't stand in for a phone. A fault someone saw on one is closed on one.

## Backlog

`check-backlog.mjs` validates the schema, including that each `reviewBy` is a
`YYYY-MM-DD` date, and fails on any problem with it. A `reviewBy` that has
passed is printed as a warning and never fails the run, because a pull request
cannot change the date; the scheduled fleet audit lists lapsed dates per
repository until someone renews or closes each one. Pass `--verify-prs`
where a token is available and it also asks GitHub whether each entry is true:
an entry saying `in-review` against a merged pull request, `landed` against an
open one, or either against a number that does not exist. It needs `--repo
owner/name`, distinguishes a missing pull request from a repository the token
cannot see, and when GitHub is unreachable it says how many entries it skipped
rather than passing quietly.

Then, in CI, after whatever step produces a test report:

```yaml
- name: Assert this job actually ran its tests
  # Rule 36: without this the assertion is skipped by an unrelated earlier
  # failure, which is precisely when you most need it to speak up.
  if: ${{ !cancelled() }}
  run: node verification-kit/bin/assert-tests-executed.mjs --report results.json --min 12
```

Pick `--min` from what the job runs today, minus nothing. A floor set below the
real count tolerates exactly the silent decay it is meant to catch. A floor of
`1` is not a floor: it is satisfied by the one test that still runs.

If the report is Playwright's, this also names any test that failed and passed
on a retry, which the exit code hides and the summary reduces to a count
(rule 58). Add `--max-flaky <n>` to make that a budget the job enforces rather
than a line somebody has to read.

For `node:test` files, run them through the kit instead of `node --test`. It counts
what ran itself, so there is no report to read and no second step:

```yaml
- name: Unit tests
  run: node verification-kit/bin/run-node-tests.mjs --min 60 'test/*.test.mjs'
```

Quote a glob so that one matching nothing fails by name. Flags for node itself go
before the script. A file that ends its own process (`process.exit` in a test or in
an `after` hook) is red: its report can't be known to be whole. So is a todo that
fails, and a test that fails in a worker or a `fork()`ed child; fork a child that is
meant to fail with `execArgv: []`.

A test or a `before` hook that never settles is cancelled, and red, once nothing is
left to do, on Node 24 as on Node 22. Node 24 by itself holds the process open and
waits for it, so the file would sit until its limit. A test that waits only on an
unref'd timer or handle is therefore cancelled on both. The exception is a test
in a forked child or a worker: Node 24 keeps waiting there, and the file is red at
its limit.

A top-level `after` hook added late (below a late top-level `await`, or from a
timer) is run and waited for, where Node may never run it. A forked child left
running when the file ends is waited for, up to the file's limit, once it has used
`node:test`. A child that does, if only for a hook, and then keeps serving is
therefore red at the limit, and so is one that can't write the report (forked with
`--permission`): end it in the test.

What the runner can't see, and what a suite does instead:

- **Some `detached` children outlive their file:** one started with `spawn()`,
  one forked with other flags or another program, one that renames itself
  (`process.title`), and one whose parent was killed or crashed before it could
  name it, the runner's own stop included. It leaves the file's process group, and the runner signals a pid only when its command line
  still carries that file's own flag. End it in the test that starts it, in a
  `finally`, or don't detach it. One that was `fork()`ed and is being waited for is
  stopped with the file.
- **A child started with `spawn()` or `exec()`, or forked with another program as
  `execPath`**, has none of the runner's flags, or a pid that isn't Node's. Wait for
  it and assert on its exit code.
- **A forked child that doesn't use `node:test` in the 5 seconds after it loads**, or before
  the file's limit, once its file has ended. It is taken for a program with no tests
  and stopped, and the log says so: Node can't say that a program will never make
  a test. Wait for its `exit` in the test.
- **A forked child that ends partway through a test**, killed or by `process.exit`,
  after its file has ended. A parent may have stopped it on purpose. Assert on its
  exit code. The same goes for its own top-level hooks: only its tests are read.
- **A worker the file doesn't wait for** ends with the file, and what it had not yet
  reported is lost. Wait for its `exit`.
- **Hooks and tests made after the file has used `run()` from `node:test`.** Node
  gives them a report of their own. Keep `run()` in a file by itself.
- **An `after` added from a `beforeExit` listener, or to a test that has ended.** Node
  never runs it. Add it at the top of the file.
- **With `--test-force-exit`** Node leaves as soon as the first hooks have ended, so a
  later one is missed. Don't use the flag: the runner stops what a file leaves behind.

## Test history

Two tools keep a per-test record and read a month of it, with the repository's
own `GITHUB_TOKEN`. There is no threshold: a report says what happened.

In each test job, after the tests, record and upload. Give every matrix shard its
own `--label` and artifact name, and keep the run attempt in the name. A rerun is
then counted as the same run. Both steps are `continue-on-error`, so keeping the
record never fails a gate.

```yaml
- name: Record test results
  if: ${{ !cancelled() }}
  continue-on-error: true
  run: node verification-kit/bin/record-test-results.mjs --report report.json --label e2e --out test-record/record.json

- name: Upload the test record
  if: ${{ !cancelled() }}
  continue-on-error: true
  uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7
  with:
    name: test-record-e2e-${{ github.run_attempt }}
    path: test-record/record.json
    retention-days: 35
```

Then a weekly job reports on the workflow that uploads them:

```yaml
on:
  schedule:
    - cron: '17 11 * * 1'
  workflow_dispatch:

permissions:
  contents: read
  actions: read

jobs:
  test-history:
    name: Test history
    runs-on: ${{ fromJSON(vars.HEAVY_RUNS_ON) }} # a public repository: ubuntu-latest
    timeout-minutes: 150
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7
      - name: Report the last 30 days
        run: node verification-kit/bin/report-test-history.mjs --artifact-prefix test-record- --days 30 --workflow ci.yml
        env:
          GH_TOKEN: ${{ github.token }}
```

Keep the artifacts a few days longer than the window, so none expires while the
report is reading. The report splits the default branch (`--main`, default
`main`) from pull requests, and says for each how many runs had a record and how
many did not.

A public repository writes `runs-on: ubuntu-latest` instead: a scheduled event
carries no visibility for an expression to read.

It makes one request per record, one per 100 artifacts in the repository and at
least one per day of the window. Actions gives a repository 1,000 requests an
hour across all its workflows, so the report stops at the last 100 and waits for
the reset. Up to about 1,800 records fit in the job's 150 minutes, and past about
850 the job waits an hour or more. Count a repository's records (jobs per run,
times runs in the window) before wiring it.

A step summary holds 1 MiB, so long never-failed lists are cut there and printed
whole in the job log. Vitest reports no retry count: a pass that kept an error is
read as a pass on a retry. Its report also names no project, so one file run in
two Vitest projects is one test, and the worse result stands.

## Staying current

The kit is distributed by copying, because a project with no package manager
has no other mechanism. Copying has exactly one failure mode, and it is this
repository's own thesis turned inward: fifteen copies drift apart one fix at a
time, every one of them still printing ticks.

```sh
node verification-kit/bin/check-kit-drift.mjs   # in CI, on every run
node verification-kit/bin/refresh-kit.mjs       # what a drift failure tells you to run
```

It reports three different situations, because the responses differ
(rule 56). **Edited here** means someone changed a copied file, and **fails**:
upstream it, or move the change into a project-local script outside
`verification-kit/`. **One release behind** **warns and exits 0** — every named
file is a fix or a rule this project is not getting, so read the upstream commit,
but a routine refresh should not stop unrelated work. **More than one minor
release behind** fails again. The tolerance has no expiry date: a date would fail
every one-behind run after it, under pull requests that changed nothing (the
2026-10 right-sizing rule, plan row 1.391). The far-behind failure is what ends it.
Being *ahead* of canonical fails too: it means the kit was edited here and
version-bumped, which the hash comparison alone would read as staleness.

A project that serves a kit file from another path (a static site and the AI Use
stylesheet) lists it in `kit-copies.json` at the project root, beside the kit:
`{ "copies": [ { "from": "assets/ai-use-item/ai-use-item.css", "to": "public/ai-use-item.css" } ] }`.
`refresh-kit` writes each `to` from its `from`. The shared gate doesn't run the drift
check, so a site wires `check-kit-drift.mjs --offline` in its own workflow, never the
online form per pull request. Run that way it fails a copy that is missing or differs,
an unreadable or empty list, a `from` the kit doesn't ship, a `to` that leaves the
project, lands inside the kit, names a `.git` path or goes through a symlink, and a
kit that ships `assets/ai-use-item` with no `kit-copies.json`. A refresh writes
`{ "optOut": "…" }` when the file is absent, so no consumer goes red without a fix
`refresh-kit` can make. A site that adopts the item replaces it with its copies, and
an opt-out fails while the site's `footer-align.json` measures `[data-ai-use-item]`.

Local integrity is checked without a network. Staleness needs one, and **fails
closed** when it cannot reach the canonical manifest: a check that reports
"current" when it could not look is the failure this kit exists to find. If a
run genuinely has no network, pass `--offline`, which says so in its output
rather than printing the same tick.

`canaries.json` and `templates/` are deliberately outside the manifest. A
project's canaries are its own — holding them to a canonical hash would put
every project in permanent drift.

## Adding a canary

Describe the edit that should break a guard, and what the guard is credited
with:

```json
{
  "id": "auth-check-can-fail",
  "guards": "The session test notices when the expiry check is removed.",
  "command": "npm run test:auth",
  "file": "src/auth.ts",
  "find": "if (session.expiresAt < now)",
  "replace": "if (false)"
}
```

The anchor must appear exactly once. Zero matches mutates nothing and the
canary passes for the wrong reason; the runner treats both as a failure.

Each command has 120 seconds. Give a slower one its own limit with
`"timeoutSeconds": 300` in its entry. At the limit the runner ends the command,
its process group and its other descendants, prints the canary's id, the processes that were
running and the last output, restores the file, counts a failure and goes on to
the next canary. Only a command that ran to its own non-zero exit counts as
caught: one that timed out, was killed by a signal (a shell's exit 129 to 159
included) or could not be started (126, 127) is a failure.

The runner writes `.mutation-canary-dirty.json` before mutating and reverts
from it on the next start. An interrupted run restores the file itself, but a
SIGKILL lands with a deliberately broken file on disk and no handler able to
run — the record on disk is the only thing that can undo it. Add that filename
to `.gitignore`.

## Running the kit's own tests

```sh
node --test 'verification-kit/test/*.test.mjs'
node verification-kit/bin/mutation-canary.mjs --file canaries.json
```

A defect in a template replicates into every project that copied it, so this
repository runs both on every pull request.
