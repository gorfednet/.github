/**
 * What a merge in a deploy row does (plan rows 1.100 and 1.112).
 *
 * Since 21 November 2026 a merge is a deploy: every merge in a deploy row
 * deploys, and the row says so with
 * `deployOn: "merge"` (lib/config.mjs refuses a deploy row without it). What
 * stops a change going live is the `ready-to-merge` label alone.
 *
 * The labelled release path is gone (plan row 1.112): the `release` and
 * `hotfix` labels, the `## Release notes` section and the `Local gate:`,
 * `Smoke:` and `Exemption:` lines. The bot reads none of them, so a pull
 * request that still carries one merges and deploys like any other.
 *
 * What is left to plan is the tag. A tag repo tags every merge: from its
 * `Release:` line, or with no line one patch above the newest tag with the
 * title as the sentence (row 1.101). A version-file row (`release.parts` 4)
 * takes its tag from the version file (row 1.109).
 */
import { parseRelease, planRelease, planVersionFileTag } from './release.mjs'

/**
 * Decide, before the merge, how this pull request deploys. Reads only.
 *
 * @param {object} repo normalized repo row (mode "deploy")
 * @param {object} pr the pull request as re-read right before the merge
 * @param {object} ctx
 * @param {() => Promise<string[]>} ctx.tags every tag in the repository (asked only for a row with `release`)
 * @param {() => Promise<string|null>} ctx.versionFile the version file's text at the merge (asked only for a row with `release.parts` 4)
 * @returns {Promise<{deploy: false, kind: 'none'} | {deploy: false, kind: 'invalid', reason: string, key: string} |
 *   {deploy: true, kind: 'merge', tag: object|null}>}
 *   `tag` is the release-tag plan (lib/release.mjs) for a row with `release`.
 */
export async function planDeploy(repo, pr, { tags, versionFile }) {
  const body = pr.body ?? ''

  // A tag repo's `Release:` line is its version, and a bad one never merges quietly. A description with no
  // line is tagged from the title (plan row 1.101).
  let tag = null
  if (repo.release?.parts === 4) {
    // The tag is the version file's line (plan row 1.109). A `Release:` line would state a second version, so it is refused, never ignored.
    if (parseRelease(body).kind !== 'none') return { deploy: false, kind: 'invalid', reason: `this repo's tag comes from ${repo.release.versionFile}, so take the \`Release:\` line out`, key: 'release-file' }
    tag = planVersionFileTag(repo.release, await versionFile(), await tags(), pr.title)
    if (tag.kind === 'invalid') return { deploy: false, kind: 'invalid', reason: `no tag could be planned: ${tag.reason}`, key: 'release-file' }
  } else if (repo.release) {
    tag = planRelease(repo.release, body, await tags(), { title: pr.title ?? '' })
    if (tag.kind === 'invalid') {
      return tag.auto
        ? { deploy: false, kind: 'invalid', reason: `it has no \`Release:\` line and no automatic tag could be planned: ${tag.reason}`, key: 'release-auto' }
        : { deploy: false, kind: 'invalid', reason: `the \`Release:\` line is wrong: ${tag.reason}`, key: 'release-line' }
    }
  }

  // A tag repo deploys only from a tag, and with the title given planRelease always answers with one or
  // refuses, so this stays closed if that ever changes: no tag, no deploy.
  if (tag && tag.kind !== 'release') return { deploy: false, kind: 'none' }
  return { deploy: true, kind: 'merge', tag }
}
