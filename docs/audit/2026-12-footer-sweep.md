# Footer alignment sweep, report mode (plan row 1.215)

Run 2 December 2026 20:38 ET with `check-footer-alignment.mjs --report` against each site's live page at 1440, 1024, 768, 414, 375 and 320 px. Nothing here is enforced yet, and this is a layout measure: it is not an assessment finding.

## Root cause

The AI Use item is a button holding an icon and a label. Three faults produced the four reports (rows 2.29, 2.34, 2.35, 2.42):

- A flex button (`display: inline-flex; align-items: center`) takes its baseline from the icon, so the label sits 3px below the text beside it. anal0g.org before its PR 56: 3.0 to 3.4px at every width.
- A button does not inherit `line-height`, so a neighbour at `1.5` and a button at `normal` differ by a pixel or two.
- A `min-height` for the touch target on the button, with the neighbours unsized, shifts the label unless the row aligns on the baseline.

Same fault class on the three sites the brief named, read from `origin/main`:

| Site | File | Footer button rule | Same fault? |
|---|---|---|---|
| gorfed.net | `css/global.css` `.site-footer__ai-button` | `display: inline-flex; align-items: center; min-height: 2rem`, no `line-height` | Yes. Live sweep: line-height `normal` against 16.5px (row 2.34 follow-up) |
| MoonMan | `infra/splash/index.html` `.foot-ai-button` | `display: inline-flex; align-items: center; min-height: var(--size-touch-target)` | Same markup shape. The live sweep passes today, so the row aligns by other means. Nothing but this check keeps it that way |
| 4thcltr.com | `src/footer/site-footer.css` `.site-footer-ai-use-button` | `display: flex; align-items: baseline`, explicit `line-height`, negative margin | No. Fixed by the row 2.29 work: baseline alignment, line-height set on the button |

## Before and after, anal0g.org PR 56

Same config, same checker, anal0g.org's built files at the parent of PR 56 and at its merge commit:

- Before (inline-flex button): 18 findings, 3.0 to 3.4px baseline drift on `/legal.html` and `/?irc=1`. 36 of 36 items measured.
- After (inline-block button): 0 findings. 36 of 36 items measured.

## Sweep

`pass` means every item in the row passed every check at that width. A row's items were found from the AI Use button outward. The row is whatever shares a parent with it.

| site / page | items | 1440 | 1024 | 768 | 414 | 375 | 320 |
|---|---|---|---|---|---|---|---|
| 4thcltr.com | © 4th Culture / Toront; V3.13.12; AI use | pass | pass | pass | pass | pass | pass |
| gorfed.net | © 2002-2026 Michael Du; Privacy and terms · Th; AI use | FAIL (line-height) | FAIL (line-height) | FAIL (line-height) | FAIL (line-height) | FAIL (line-height) | FAIL (line-height) |
| MoonMan (playmoonman.com) | © 2013–2026 Michael Du; AI use; Made by 4th Culture, m | pass | pass | pass | pass | pass | pass |
| heuristics.4thcltr.com | © 4th Culture / Toront; AI use | pass | pass | pass | pass | pass | pass |
| papers.4thcltr.com | © 4th Culture / Toront; AI use | pass | pass | pass | pass | pass | pass |
| ssatcy.com | © 2026 SSATCY. All Rig; AI use | pass | pass | pass | pass | pass | pass |
| promptboi.com | copyright; privacy; terms; AI-USE | pass | pass | pass | pass | pass | pass |
| denseware.com | SYS.INFO; v1.0.0; © 2026 DENSEWARE. ALL ; AI use | FAIL (font-size, line-height) | FAIL (font-size, line-height) | FAIL (font-size, line-height) | FAIL (font-size, line-height) | FAIL (font-size, line-height) | FAIL (font-size, line-height) |
| blackpixelrecords.com | © 2026 Black Pixel Rec; Privacy; Discogs; AI use | FAIL (line-height) | FAIL (line-height) | FAIL (line-height) | FAIL (line-height) | FAIL (line-height) | FAIL (line-height) |
| subrythm.com | Privacy; Discogs; AI use | pass | pass | pass | pass | pass | pass |
| gorfmusic.com | copyright; privacy; AI-USE | FAIL (line-height) | FAIL (line-height) | FAIL (line-height) | FAIL (line-height) | FAIL (line-height) | FAIL (line-height) |
| anal0g.org /legal/ | Return to Anal0g.org; AI use; · © 2005–2026 Anal0g.o | pass | pass | pass | pass | pass | pass |
| anal0g.org /?irc=1 | copyright; terms; AI-USE | pass | pass | pass | pass | pass | pass |

BinderCurve is not in the table: its live footer has no AI Use item yet ("Copyright and policies" only), so there is nothing to measure.

## Failing sites: file and one-line cause

| Site | File | Cause |
|---|---|---|
| gorfed.net | `css/global.css` `.site-footer__ai-button` | The button sets no `line-height`, so it computes `normal` against 16.5px on its neighbours. Add `line-height: inherit` |
| blackpixelrecords.com | `css/site.css` `.footer-ai-button` (line 737) | Same: no `line-height` on a button whose neighbours compute 17px. Add `line-height: inherit` |
| gorfmusic.com | `src/app/components/AiUse.tsx` (the button's class list) | The button computes 16.5px line height, the copyright and links 17.6px (`Footer.tsx`). Give the button the same `leading-*` as its neighbours |
| denseware.com | `src/app/components/SysInfoFooter.tsx` | Four footer items at 8, 9, 10 and 11px (`text-[8px]`, `sm:text-[10px]`, `text-[11px]`) with three line heights. Decide one size for the row |

Desk files a plan row per failing site. Each site's `verification-kit/footer-align.json` then runs in `"warn"` mode with that row's id until the row lands, and in `"enforce"` mode after.

## Method and limits

- The sweep derived each row from the AI Use button's neighbours, then corrected five sites by hand where it picked the wrong row (a nav link named "AI Use Levels", a brand block, a divider slash). A site's real config names its own items.
- Live pages were loaded through this Mac's resolver. That is fine for a layout measure and not for a finding about a site's content (`verification-floor.md`, Pi-hole rule), and nothing here is a finding of that kind.
- A client-rendered footer is waited for (5 seconds per item) before measuring. An item that never appears fails as "matched nothing".
