# The shared AI Use footer item

Plan row 1.216a. Design: `docs/design/2026-12-footer-shared-item.md`. One button, one stylesheet, so
the item can't sit lower, larger or off the row's baseline on any site. The footer-align check
(rule V79) measures it.

## Files

| File | What it is |
|---|---|
| `ai-use-item.css` | The button rule. Plain CSS outside any `@layer`. It wins over utilities in a native cascade layer; against unlayered utilities specificity and order decide. |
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
| `--ai-use-focus` | Focus ring colour. Defaults to the text colour, so set it with the other two: a ring nobody chose may not stand out from the footer behind it. |

Font family, size, weight, case and tracking come from the footer row, so the item can't differ from
its neighbours. The item's place in the footer, the panel and the level shown stay with the site.

## How a site gets it

- A site that uses the item lists the served copy of the CSS in `kit-copies.json`, at the project root beside the
  `verification-kit/` directory. A static site lists the path it serves. A Vite site lists the path its
  bundler imports (for example under `src/`):

  ```json
  { "copies": [
    { "from": "assets/ai-use-item/ai-use-item.css", "to": "public/ai-use-item.css" }
  ] }
  ```

  `refresh-kit` writes each `to` from its `from`. `check-kit-drift` fails when a `to` is missing or
  differs from its `from`, offline included. It also fails when the file is missing or lists no copies.
  A refresh writes `{ "optOut": "…" }` when it is absent, so a site with no AI Use item stays green; a site that
  adopts the item replaces that with its copies, and an opt-out fails while its `footer-align.json` measures
  `[data-ai-use-item]`. The check refuses a `to` that is a symlink, sits under one, or names a
  `.git` path.
- The shared gate doesn't run `check-kit-drift`, so the site wires `node verification-kit/bin/check-kit-drift.mjs --offline`
  in its own workflow. Never the online form per pull request (rule 5: the network is a scheduled
  report). The site rows (plan rows 1.216b onward) wire it.
- Pin the footer job's browser. Install `playwright-core@<x.y.z>` or use the repository's locked
  `@playwright/test` through the shared `setup-playwright` action. A floating `npm install playwright-core`
  takes the newest release that day (rule 5). `check-playwright-pinned.mjs` fails one; the starter
  job is `templates/footer-job.yml`.
- Prove the layout with the footer-align check, not by eye: set the item's selector to `[data-ai-use-item]`.
  The check measures Chromium. Each site row confirms on a real phone.
