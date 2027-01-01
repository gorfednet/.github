/**
 * Reading `uses:` lines out of YAML text, for check-actions-pinned and gorfednet/.github's own guard
 * (plan rows assess-1112-d2 and 1.761). A third-party action (anything outside the gorfednet org and
 * not a local path) is pinned when it names a full commit SHA, or a docker image digest, with the
 * version in a comment. Our own org's actions follow @main by design. Whether the comment names the
 * right version needs the network, so it isn't read.
 */

/** The whole value, as YAML reads it: a `,` or `#` straight after a SHA stays in it. Flow closers come off the end. */
const refOf = (m) => m[2] ?? m[3] ?? m[4].replace(/[,}\]]+$/, '')

/**
 * Every `uses:`, block or flow style, quoted or anchored. A value left for the next line reads as
 * empty, so unpinned.
 */
const KEY = /(?:^\s*(?:-\s+)*(?:&\S+\s+)?|[{,[]\s*)(?:uses\s*:(?=\s|$)|(["'])uses\1\s*:)\s*(?:"([^"]*)"|'([^']*)'|([^\s"']*))/g

export const uses = (text) =>
  text.split(/\r?\n/).flatMap((line, i) =>
    /^\s*#/.test(line) ? [] : [...line.matchAll(KEY)].map((m) => ({ ref: refOf(m), versioned: /#\s*(?:\S*\/)?v?\d/.test(line), line: i + 1 })),
  )

export const thirdParty = (text) => uses(text).filter(({ ref }) => !ref.startsWith('./') && !ref.startsWith('gorfednet/'))

export const unpinned = (text) =>
  thirdParty(text).filter(({ ref, versioned }) => !versioned || !/(@[0-9a-f]{40}|^docker:.*@sha256:[0-9a-f]{64})$/.test(ref))
