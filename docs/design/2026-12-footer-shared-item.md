# One shared AI Use footer item (plan row 1.216)

Design note, 2 December 2026. Row 1.215 measures the footer (rule V79, .github PR 356). This row fixes the cause once.

## Cause

Nine sites outside the 4th Culture family each wrote their own AI Use button. They are gorfed.net, MoonMan, ssatcy.com, promptboi.com, denseware.com, blackpixelrecords.com, subrythm.com, gorfmusic.com and anal0g.org. The 1.215 sweep found 3 faults, all in the button rule:

- `inline-flex` with `align-items: center` takes its baseline from the icon. anal0g.org was 3.0 to 3.4px low until its PR 56 moved the button to `inline-block`.
- A button doesn't inherit `line-height`. gorfed.net, blackpixelrecords.com and gorfmusic.com fail on it today.
- A `min-height` touch target changes the line box unless the row aligns on the baseline.

anal0g.org now passes by design. The other 8 use `inline-flex` or `flex` with centred items. Four pass today by luck of their neighbours, so the next edit can break them. The 4th Culture family (4thcltr.com, heuristics, papers) already shares one footer from 4thcltr.com and passes. It stays out of this.

## Decision: one item, shipped in the kit

The kit gets `assets/ai-use-item/` with 3 files, listed in `MANIFEST.json` like every kit file:

- `ai-use-item.css`. The button is `inline-block` on the baseline, with `font`, `line-height`, `letter-spacing` and `text-transform` set to `inherit`, no padding and no border. The mark is an inline SVG placed in `em` (the 4thcltr.com © measure), so it scales with the row. The touch target is a `::before` hit area, 24px, or 44px under `pointer: coarse`. It is positioned absolutely, so it never touches the line box. These 3 lines remove the 3 faults.
- `ai-use-item.html`, the markup contract: `<button type="button" class="ai-use-item" data-ai-use-item popovertarget="ai-use-panel" aria-label="…">`, then the mark `<svg class="ai-use-item__mark">`, then `<span class="ai-use-item__label">AI Use</span>`. A React site writes the same markup in one small component. The kit stays plain node and ships no JSX.
- A README section: the contract, the custom properties and the overlay hook.

The overlay hook is the Popover API: `popovertarget="ai-use-panel"` on the button and `[data-ai-use-item]` for the footer-align config. Every site already opens its panel this way, so no script moves.

### What stays per site

- Colour, hover colour and focus ring, through `--ai-use-color`, `--ai-use-color-hover` and `--ai-use-focus`.
- Font family, size, weight, case and tracking. The button inherits them from the row, so it can't differ from its neighbours.
- The item's place in the footer, and the footer's layout.
- The panel: its statement (the owner's words per site), its layout and its close button. A shared panel shell is a later row if panels start drifting too.
- The level and the mark's art, from each site's AI Use Levels pin.

### How it moves

- Kit release 0.87.0 adds the files. `refresh-kit.mjs` brings them down. `check-kit-drift --offline`, wired in each site's own workflow (the shared gate doesn't run it), fails a hand edit and a missing `kit-copies.json`. So the fix stays in one place.
- A site that uses the item lists a served copy in `kit-copies.json` (a refresh writes an explicit opt-out for the rest) (a Vite site lists the path its bundler imports). A static site can't serve the kit path, so the file beside the kit names a served path. Refresh writes the copy there and the drift check compares it.
- A kit refresh that changes `ai-use-item.css` changes 9 live footers. Each site's refresh PR runs footer-align in enforce mode. A red one waits on that site.

## Migration order and risk

| Order | Site | Today | Risk |
|---|---|---|---|
| 1 | anal0g.org | passes since PR 56, `inline-block` | Low. Pilot: closest to the target |
| 2 | gorfed.net | fails line-height | Medium. Its 2.75rem touch target moves to the hit area |
| 3 | blackpixelrecords.com | fails line-height | Low. Static, one rule |
| 4 | gorfmusic.com | fails line-height | Medium. Tailwind utilities on the button must go |
| 5 | denseware.com | fails size and line-height | Medium. Waits on its 1.215 row choosing one size |
| 6 | subrythm.com, ssatcy.com, promptboi.com | pass | Low. Removes luck |
| 7 | MoonMan | passes | Medium. The splash inlines its CSS, so it uses the declared copy |

BinderCurve has no AI Use item live yet. It takes the shared item when its item ships.

Tailwind sites: the shared file is plain CSS outside any `@layer`, so it beats utilities. The migration removes the button's layout utilities so nobody reads two answers.

## The 1.170 candidate rule

Right edges and one baseline become rule V79 in `docs/verification-rules.md`, with the 1.215 check. It stays out of the content guidelines. Those guidelines govern words, and line 118 already covers the item's label and icon. A layout rule belongs where a check enforces it.

## Proposed rows (Desk files them and assigns ids)

- **1.216a** (.github, Sonnet builder, R2 Fable read): kit `assets/ai-use-item/` with CSS, markup and README. Also `kit-copies.json` in refresh and drift, and kit 0.87.0. Done when a fixture page passes footer-align at all 6 widths. Each of the 3 faults is a near-miss fixture watched failing. Depends on 1.215.
- **1.216b** to **1.216j**: one row per site, in the order above. Each is a Sonnet session in that repository with the R1 reviewer. It refreshes to 0.87.0, wires `check-kit-drift --offline` in its workflow, and uses the shared class and markup. It deletes the site's own button layout rules and sets footer-align to enforce. Done when merged and the live footer passes at 6 widths.
- **1.216k** (bindercurve.com, Sonnet session): take the shared item when the AI Use item first ships. Waits on that work.

## Owner decisions

1. Ship the item through the verification kit. The other homes were 4thcltr.com's footer vendor and the ai-use-levels repository. **Recommended: yes.** The kit already reaches every site and blocks hand edits.
2. Move the 4 sites that pass today by luck as well. **Recommended: yes**, after the failing ones. Passing by luck is the fault that keeps coming back.
3. Keep the 4th Culture family on its own shared footer. **Recommended: yes.** It passes. On 28 November 2026 you asked that only that family share the fat footer.
4. The 1.170 candidate rule becomes V79 and stays out of the content guidelines. **Recommended: yes.**
