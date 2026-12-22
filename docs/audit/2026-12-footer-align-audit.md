# Footer alignment audit, 3 December 2026 (plan row 1.251)

**Every row here is unverified.** The live pages were loaded through a resolver that blanks analytics and tag hosts, so a page can lay out in a way no visitor sees. None has been measured again through a proven path. Each is a lead to confirm before anyone fixes it, not a finding.

Read in Chromium at 360, 390, 768, 1024 and 1440 px on each site's home page (anal0g.org on `/legal.html`), from `getBoundingClientRect` and computed styles. The AI Use item is the reference. Its neighbours were the footer elements that shared its line.

## What was read

| Site | Width | Defect | Measured | Status |
|---|---|---|---|---|
| promptboi.com | all | Weight differs from the Terms link | AI Use 400, Terms of Use 500 | unverified, 3 Dec 2026 |
| promptboi.com | 360 | Page scrolls sideways | scrollWidth 371 against viewport 360 | unverified, 3 Dec 2026 |
| gorfmusic.com | all | Slash dividers differ from the button | 16px on 25.6px against 11px on 17.6px, baseline 3px apart | unverified, 3 Dec 2026 |
| denseware.com | 768 and up | AI Use and copyright differ in size | AI Use 10px on 15px, copyright 11px on 13.75px | unverified, 3 Dec 2026 |
| denseware.com | 360, 390 | Line height differs | AI Use 12px, copyright 10px | unverified, 3 Dec 2026 |
| gorfed.net | 360 | AI Use drops to its own line | no neighbour on its line | unverified, 3 Dec 2026 |
| heuristics.4thcltr.com, papers.4thcltr.com | 360, 390 | AI Use drops to its own line | no neighbour on its line | unverified, 3 Dec 2026 |

No defect was read on blackpixelrecords.com, ssatcy.com, subrythm.com, playmoonman.com and 4thcltr.com at any width, on gorfed.net at 390 and up, or on the two 4thcltr.com subdomains at 768 and up: baseline under 2px, same size and line height as the copyright, no overflow. That is unverified too.

anal0g.org: `/` has no AI Use item. On `/legal.html` this read found the AI Use item and no copyright beside it, so its alignment there was not measured. It is not in the list above.

The neighbours were picked by position, so a divider glyph counted as one. The check uses named items.

## What rule V79 catches of these

V79 measures at 1440, 1024, 768, 414, 375 and 320 px, so 360 and 390 themselves are never read. It compares only the items a site's own config names.

| Defect class | Caught by V79 | Why |
|---|---|---|
| Font weight (promptboi.com) | no | it compares font size and line height, not weight |
| Sideways scroll (promptboi.com) | no | it fails a named item outside the viewport or its footer, not a page wider than the viewport |
| Dividers (gorfmusic.com) | only if the config names one | a divider that is an item in the row is held to the size, line-height and baseline rules at every width |
| Wrap onto its own line (gorfed.net, heuristics, papers) | at 320, and at 375 where it still wraps, if the row sets `sameLine: true` | by default a wrapped item is not compared. With the roles (row 1.251) it fails only when the button shares no line with the copyright at any width |

The denseware.com size and line-height differences are a fifth class. The size and line-height rules catch it at every V79 width where the config names both items in one row.

No rule was added for the classes V79 misses.
