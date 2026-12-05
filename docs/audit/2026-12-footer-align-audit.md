# Footer alignment audit, 3 December 2026 (plan rows 1.251, 2.36, 1.215)

Measured in Chromium at 360, 390, 768, 1024 and 1440 px on each live site's home page (anal0g.org on `/legal.html`). Every number is a `getBoundingClientRect` or computed-style read, not an eye call. The AI Use item is the reference. Its neighbours are the footer elements that share its line.

## Result

| Site | Width | Defect | Measured |
|---|---|---|---|
| promptboi.com | all | Weight differs from the Terms link | AI Use 400, Terms of Use 500 |
| promptboi.com | 360 | Page scrolls sideways | scrollWidth 371 against viewport 360 |
| gorfmusic.com | all | Slash dividers differ from the button | 16px / 25.6px line against 11px / 17.6px, baseline 3px apart |
| denseware.com | 768 and up | AI Use and copyright differ in size | AI Use 10px on 15px, copyright 11px on 13.75px |
| denseware.com | 360, 390 | Line height differs | AI Use 12px, copyright 10px |
| gorfed.net | 360 | AI Use drops to its own line | no neighbour shares the line, so no baseline to compare |
| heuristics.4thcltr.com, papers.4thcltr.com | 360, 390 | Same wrap | same |

No defect found: baseline difference under 2px, same size and line height against the copyright, tap target 24px or more, no overflow. That covers anal0g.org `/legal.html`, blackpixelrecords.com, ssatcy.com, subrythm.com, playmoonman.com and 4thcltr.com at every width, gorfed.net at 390 and up, and the two 4thcltr subdomains at 768 and up.

Tap target: every site measured 24px or more high (the shared item's `::before` hit area, or the element's own box). heuristics measures 44px.

Since the 2 December sweep, gorfed.net, blackpixelrecords.com and gorfmusic.com now pass the line-height check against their copyright. The gorfmusic dividers are the remaining mismatch there.

## Limits

- The measure picks neighbours by position, so a divider glyph counts as one. The check itself uses named items.
- anal0g.org `/` has no AI Use item (it is on `/legal.html` and `/?irc=1`). My pick-up found no copyright item there, so its copyright neighbour is unmeasured here. Its own config checks it.
- Live pages were loaded through this Mac's resolver. That is fine for layout and not for a content finding.

## What the check now proves (row 1.251)

`check-footer-alignment` gains an item `role`:

- A row with an `ai-use` item must hold a `copyright` item, or the config is refused. Before, a row of the button and a divider passed with nothing to compare.
- Those two items must share a line at some width, or the run finds `neighbour`. At 360 px a wrapped row may put them on separate lines, so one shared width is enough.
- The `ai-use` item's tap target must be 24 by 24px or more, its own box or its `::before` hit area. It finds `tap-target`.

A config with no roles behaves as before.
