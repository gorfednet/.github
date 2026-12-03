# The shared AI Use footer item

Plan row 1.216a. Design: `docs/design/2026-12-footer-shared-item.md`. One button, one stylesheet, so
the item can't sit lower, larger or off the row's baseline on any site. The footer-align check
(rule V79) measures it.

## Files

| File | What it is |
|---|---|
| `ai-use-item.css` | The button rule. Plain CSS outside any `@layer`, so it beats utility classes. |
| `ai-use-item.html` | The markup contract. Copy the block into the footer. |
| `README.md` | This file. |

## The contract

- A `<button type="button" class="ai-use-item" data-ai-use-item popovertarget="ai-use-panel" aria-label="AI Use: …">`. The label starts with the visible text (WCAG 2.5.3).
- Inside it, in this order: the mark `<svg class="ai-use-item__mark" aria-hidden="true">`, then
  `<span class="ai-use-item__label">AI Use</span>`.
- `[data-ai-use-item]` is the footer-align selector. `popovertarget="ai-use-panel"` opens the site's
  panel through the Popover API, so no script moves.
- Don't set `display`, `line-height`, `min-height`, `padding`, `border` or `vertical-align` on the item
  or its parts. Those are the three faults the item removes: a flex button takes its baseline from its
  icon, a button doesn't inherit `line-height`, and a `min-height` target changes the line box.
- The touch target is a `::before` hit area, 24px, or 44px under `pointer: coarse`. It is absolutely
  positioned, so it never touches the line box.

## What stays per site

| Hook | Use |
|---|---|
| `--ai-use-color` | Text and mark colour. Defaults to the row's colour. |
| `--ai-use-color-hover` | Hover colour. Defaults to `--ai-use-color`. |
| `--ai-use-focus` | Focus ring colour. Defaults to the text colour. |

Font family, size, weight, case and tracking come from the footer row, so the item can't differ from
its neighbours. The item's place in the footer, the panel and the level shown stay with the site.

## How a site gets it

- A Vite site imports the CSS from `verification-kit/assets/ai-use-item/ai-use-item.css`.
- A static site can't serve that path. It lists a served copy in `kit-copies.json`, at the project
  root beside the `verification-kit/` directory:

  ```json
  { "copies": [
    { "from": "assets/ai-use-item/ai-use-item.css", "to": "public/ai-use-item.css" }
  ] }
  ```

  `refresh-kit` writes each `to` from its `from`. `check-kit-drift` fails when a `to` is missing or
  differs from its `from`, offline included.
- Prove it with the footer-align check, not by eye: set the item's selector to `[data-ai-use-item]`.
