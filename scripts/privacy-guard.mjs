#!/usr/bin/env node
/**
 * Privacy guard: fail a change that ADDS private detail to a public repository.
 *
 * This repository is public. Every branch is world-readable, force push and branch
 * delete are denied, and git history counts as disclosed. A value that lands here
 * cannot be taken back. The pull request check stops a value reaching `main`; running
 * this script on the outgoing range before a push stops it reaching the branch.
 * Plan row 1.30 (a).
 *
 * It reads only what the range adds, so a change never goes red on content that is
 * already public (verification-floor rule 5). Twice, for a public target (a private one has no net diff read): the net diff against the merge base
 * (what a merge would land) and each commit's own diff (what a push publishes, so a value
 * one commit adds and the next removes still counts). A merge commit contributes only what
 * it wrote itself: the lines, added paths and new files in its diff against EVERY parent.
 *   - the text of every added line, and the path of every added or renamed file
 *   - the message of every commit in merge-base..head, merge commits the branch wrote included
 * A finding is dropped when the same value is already in that file at the merge base.
 * Moving a line, or rewording a comment around an address that file already held,
 * discloses nothing new.
 *
 * What it fails on, by rule id:
 *   private-ip     RFC1918, the shared tailnet range (CGNAT) and IPv6 unique-local or link-local addresses
 *   session-id     a Claude session id, `local_` followed by a uuid
 *   tailnet-name   a tailnet name (the Tailscale domain suffix)
 *   internal-host  a host name main already names in `.deploy-env.example`, workflows
 *                  and scripts (the list below; those names are already public)
 *   private-repo   `gorfednet/<name>` for a private repository, always. And a bare name:
 *                  one the merge base has never said (as a whole word, in any text file) on
 *                  any line, and one it has said only on a line that also says private or
 *                  visibility. Most private repositories are named for a public site and are
 *                  said everywhere, so watching every mention would be red for good, but the
 *                  base never says which of them are private. A bare name is read as a whole
 *                  word on any added line, as a path part (a directory, or the name with one
 *                  extension) and in a commit message. The list comes from the
 *                  PRIVATE_REPOS Actions secret, one name per line (comma-separated is read
 *                  too): Actions masks each line of a multi-line secret on its own, a
 *                  comma-separated one only whole. Never from a committed file or a plain variable.
 *                  Unset or empty fails closed (verification-floor rule 2).
 *   email          a mail address nobody approved (plan row 1.754), in an added line, a path, a commit message
 *                  or an author or committer line. Approved: a noreply, a reserved example domain, a known bot,
 *                  an `email` line on the allowlist, and in a message or an author line the domain that signs
 *                  the commits (COMMIT_DOMAINS). Read with URL, JSON and HTML escapes decoded. A finding prints
 *                  the line that approves an address with a blank for it, never the address.
 *   owner-quote    an owner marker with a date, a colon or comma, and then an opening quote
 *   new-file       a new file under docs/desk/, docs/handoff/ or briefs/ (not docs/plans/:
 *                  main holds public design notes there)
 *
 * For a public target, files git treats as binary are read as text (`--text`), so a `.gitattributes` line in
 * the change cannot switch the guard off. No file is skipped by name or type: a text file
 * called logo.png is read like any other, and real image bytes hold nothing the rules match.
 * The parsed added-line count is checked against `git diff --numstat`, and a
 * mismatch is an error (rule 1: count what ran). A file git still calls binary (a `-diff`
 * attribute) that gave no lines is read whole, unless it was deleted or only renamed.
 *
 * A finding names the rule and the place, never the value. A file whose own name holds a
 * value is shown as `path hash <8 hex>` (the path's sha1) and gets no annotation.
 * An address is not read in minified SVG path data (a `d` or `points` attribute that is
 * only drawing data). A letter before an address is no excuse, a v included: every private
 * IPv4 address has four parts, and a version of three (v10.1.2) never matches. A domain of
 * numbers (an npm tag) is a version tag, not an email.
 *
 * The allowlist is read from the BASE revision (main's tip for a pull request), never from the
 * change, with one exception: a single new `site` line the range adds counts for that range (the
 * first line of a repository with no allowlist). Every other exemption takes effect once its own pull request has merged, on the next run of a
 * waiting pull request, with no merge of main needed. Format in .github/privacy-guard-allow.txt.
 *
 * A false positive in a commit that is not the tip cannot be fixed forward: the commit stays
 * in the branch, and force push is denied. The way out is a `commit <full sha>` line, merged
 * to main first. It exempts that commit's own diff and its message, never the net diff, so
 * the tree a merge lands is still read whole. The change being judged cannot exempt itself:
 * the line is read from the base revision, and it names one full 40-hex id, so a commit made
 * to share a short prefix with an exempt one is still read.
 *
 * Usage:
 *   PRIVATE_REPOS=name-one,name-two node scripts/privacy-guard.mjs --base <ref> --head <ref>
 *     [--dir <repo>]      the git repository to read (default: current directory)
 *     [--allow <file>]    read the allowlist from this file instead of the base revision
 *     [--target private]  a push to a private repository: only the `email` rule runs, and PRIVATE_REPOS isn't needed.
 *                         Files git calls binary, lockfiles and vendored folders are not read, nor is a login in a
 *                         URL (`scheme://user@host`) or at a local host name. A head that shares no history with the
 *                         base (a first push) is read whole.
 * Both revisions are resolved first (`rev-parse --verify --end-of-options`), so a value that
 * starts with "--" is a name that fails, never an option. The commits read are the head's
 * that the base does not hold (`head --not base`); the net diff is against the merge base.
 *
 * Exit: 0 clean, 1 findings, 2 the guard could not run (nothing was checked), 3 the head
 * holds no commit the base lacks, so there was nothing to read. A caller that has its own
 * proof that nothing is outgoing may treat 3 as a pass; the guard never does.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const RULES = {
  'private-ip': 'private or tailnet IP address',
  'session-id': 'Claude session id (local_ followed by a uuid)',
  'tailnet-name': 'tailnet host name',
  'internal-host': 'internal host name',
  'private-repo': 'private repository name (from PRIVATE_REPOS)',
  email: 'mail address nobody approved',
  'owner-quote': 'owner quote marker (owner, a date, a colon, then a quote)',
  'new-file': 'new file in a directory that belongs in the private ops repository',
}

// Host names main already names, so they are public already. Joined at run time so this
// file holds none of them whole and needs no exemption from its own rule.
export const INTERNAL_HOSTS = ['dapyl' + 'lil', 'gorfedna' + 's', 'gorfpa' + 'el', 'gowyl' + 'lop']

// New files under these are refused: runbooks, plans, handoffs and briefs live in the
// private ops repository (plan row 1.30).
// docs/plans/ is not here: main holds public design notes there for the shared CI and the
// fleet tools, and plan row 1.30 moves the plan of record, not those notes.
export const FORBIDDEN_NEW_DIRS = ['docs/desk/', 'docs/handoff/', 'briefs/']

/** Exit status for "no commits in the range": nothing was read, and that is not a pass. */
export const EXIT_NOTHING_TO_READ = 3

// How a bare name is read in a file's text: as a whole word on any line, in every file.
export const bareScope = () => 'word'

export const ALLOWLIST_PATH = '.github/privacy-guard-allow.txt'
export const FLEET_PATH = 'fleet.json'

const O = '(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)'
// Not after a digit or dot (a longer number). A letter before it is no excuse (a flag, a
// host, an escape, a v): v10 followed by three more parts reads as an address.
const PRIVATE_IP = new RegExp(
  '(?<![\\d.])(?:' +
    `10(?:\\.${O}){3}` +
    `|172\\.(?:1[6-9]|2\\d|3[01])(?:\\.${O}){2}` +
    `|192\\.168(?:\\.${O}){2}` +
    `|100\\.(?:6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])(?:\\.${O}){2}` +
    ')(?!\\d)' +
    // IPv6: unique-local fc00::/7 and link-local fe80::/10, as written in a host or prefix.
    '|(?<![0-9a-f:])(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):[0-9a-f:]*[0-9a-f]',
  'gi',
)
const SESSION_ID = /local_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
// The whole host name when there is one (so a base that names the suffix does not excuse a host), else the suffix.
const TAILNET = /(?<![A-Za-z0-9.-])(?:[A-Za-z0-9-]+\.)+ts\.net(?![A-Za-z0-9-])|\.ts\.net(?![A-Za-z0-9-])/gi
// Not next to a letter or digit; an underscore or hyphen is a boundary (DAPY_HOST, bc-x-host).
const INTERNAL = new RegExp(`(?<![A-Za-z0-9])(?:${INTERNAL_HOSTS.join('|')})(?![A-Za-z0-9])`, 'gi')
const EMAIL = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g
// Two shapes. The word owner, a comma, then at most 30 letters, spaces, dots or commas (a
// weekday, "on", "the"), a digit (a date in any form: 7th November, 11/14, 2026-10-19), then
// within 60 characters a colon or comma and an opening quote. Code punctuation (a colon, an
// equals sign, a bracket) before the digit means it is code: a destructured owner beside
// n: 2 is not a quote. Or the word owner, a colon, and a quote that holds a space. Owner as a
// key is skipped: after a brace or a comma on the same line, or first on its line when the
// quoted value then ends the line with a comma or a closing brace (an object literal).
const OWNER_QUOTE = new RegExp(
  '\\bowner,\\s+[A-Za-z .,]{0,30}?\\d[^"“\\n]{0,60}?[:,]\\s*["“][^"”\\n]{0,200}["”]?' +
    '|(?<!(?:^|[{,\\n])[ \\t]*)\\bowner:\\s*["“][^"”\\s]+\\s[^"”\\n]{0,200}["”]?' +
    '|(?<=(?:^|\\n)[ \\t]*)\\bowner:\\s*["“](?![^"”\\n]*["”][ \\t]*[,}][ \\t]*(?:\\n|$))[^"”\\s]+\\s[^"”\\n]{0,200}["”]?',
  'gi',
)

// A filename that looks like an address (hero@2x.png, getty@tty1.service) is not one.
// Only names that are not real top-level domains: .md is Moldova's, so it is not here.
const FILE_EXTENSIONS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif', 'ico', 'css', 'js', 'mjs', 'cjs',
  'json', 'yml', 'yaml', 'html', 'txt', 'map', 'woff', 'woff2', 'ttf', 'otf', 'service',
  'tmp', 'log', 'lock', 'csv', 'tsv', 'xml', 'pdf', 'toml', 'conf', 'timer', 'socket', 'mp3', 'mp4', 'webm', 'tar', 'gz', 'tgz',
  'slice', 'mount', 'automount', 'swap', 'scope', 'path', 'target', 'plist', 'heic', 'tif', 'tiff',
])

// Bot and tool identities already on main, plus the address every git remote uses. The
// reserved example domains can never be private, so they live here, not in the allowlist.
// The last two sign the commits of Dependabot and of the retired Cursor agent, which old branches still carry.
const BASE_EMAILS = ['git@github.com', 'git@gitlab.com', 'ship-bot@gorfed.net', 'janitor@gorfed.net', 'support' + '@github.com', 'cursoragent' + '@cursor.com']
const RESERVED_DOMAINS = ['example.com', 'example.org', 'example.net', 'example.test', 'example.invalid']
// Every commit here is signed at this domain, so it is public in every history. Approved in a commit message and an
// author, committer or tagger line, never in a file.
const COMMIT_DOMAINS = ['gorfed.net']

const REGEX_META = /[.*+?^${}()|[\]\\]/g
const escapeRegex = (s) => s.replace(REGEX_META, '\\$&')

/** PRIVATE_REPOS to a list of lowercase repository names. Throws on a bad entry. */
export function parsePrivateRepos(raw) {
  const names = []
  for (const part of String(raw ?? '').split(/[\s,]+/)) {
    if (!part) continue
    const name = part.replace(/^gorfednet\//i, '').toLowerCase()
    if (!/^[a-z0-9._-]+$/.test(name) || name === '.' || name === '..') {
      throw new Error('PRIVATE_REPOS has an entry that is not a repository name; use comma-separated names such as ops,other')
    }
    names.push(name)
  }
  return [...new Set(names)]
}

// The org spelled out, or the Actions expression for it, then a slash or %2F, then a name.
export function privateRepoPattern(names) {
  if (names.length === 0) return /(?!)/g // every private name is allowlisted: nothing to match
  const alt = names.map(escapeRegex).join('|')
  return new RegExp(
    `(?:gorfednet|repository_owner\\s*\\}\\})(?:/|%2F)(?:${alt})(?:\\.git)?(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])`,
    'gi',
  )
}

function globToRegex(glob) {
  let out = ''
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i]
    if (c === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') {
        out += '(?:.*/)?'
        i += 2
      } else {
        out += '.*'
        i += 1
      }
    } else if (c === '*') out += '[^/]*'
    else out += escapeRegex(c)
  }
  return new RegExp(`^${out}$`)
}

/**
 * Allowlist lines (blank lines and `#` comments ignored):
 *   email <domain-or-address>       domain also covers its subdomains
 *   path <glob> <rule,rule | *>     the named rules are not applied to matching files
 *   repo <name>                     a private repository whose name public files may use
 *   product <Name>                  a public product name that matches a private repository name.
 *                                   Only the bare word, spelled exactly as written (case counts),
 *                                   with no neighbour that makes it another thing: see `isProductName`.
 *                                   `gorfednet/<name>`, a path, a file, a host, a near-miss spelling
 *                                   and a line that says private are all still read.
 *   site <domain>                   a public site whose domain is also a private repository's name
 *                                   (a web TLD). The name then counts as said, as if the base already
 *                                   named it: read on a line that says private, and as
 *                                   `gorfednet/<name>`. The line itself is not read for that name,
 *                                   so a repository can add its first one: see `isSiteLine`.
 *                                   Every public site `fleet.json` lists counts the same way with no
 *                                   line (`fleetSites`), so only a site outside the fleet needs one.
 *   commit <sha>                    a commit (the full 40 hex) whose own diff and message are
 *                                   exempt: a pushed commit cannot be rewritten, so this is the
 *                                   way out. The net diff is still read.
 * A line that is neither is an error: a typo in an exemption must not read as no exemption.
 */
// A domain: two or more labels, the last one letters. A repository name with no dot is never a site.
// The last label must be a web TLD from a short list, so a repository named like a file or a
// package (`name.js`, `notes.md`, `org.github`) can't be written through the site route.
const SITE_TLDS = new Set(['com', 'net', 'org', 'io', 'ca', 'co', 'app', 'dev', 'fm', 'me', 'info', 'xyz', 'music', 'studio', 'art', 'it', 'ai', 'uk', 'tv', 'band', 'shop'])
const SITE_VALUE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z]{2,}$/
const siteValue = (v) => SITE_VALUE.test(v) && SITE_TLDS.has(v.slice(v.lastIndexOf('.') + 1).toLowerCase())

/**
 * The public sites the fleet lists: the repository name of each `fleet.json` project that is a web
 * domain (`siteValue`), lowercased. Each counts as a `site` allowlist line does (said, not exempt):
 * the fleet's plan of record is where a site is public, so no repository needs its own line. A
 * project can opt out with `"publicSite": false`. The text is trusted only from where the caller
 * got it: the base's copy in CI, the installed copy in the hook, never a pull request's own.
 */
export function fleetSites(text) {
  let data
  try {
    data = JSON.parse(text)
  } catch (error) {
    throw new Error(`fleet.json is not valid JSON (${String(error.message).split('\n')[0]})`)
  }
  if (!Array.isArray(data?.projects)) throw new Error('fleet.json has no "projects" list')
  const sites = []
  for (const project of data.projects) {
    if (typeof project?.slug !== 'string' || project.publicSite === false) continue
    const name = project.slug.split('/').pop()
    if (siteValue(name)) sites.push(name.toLowerCase())
  }
  return sites
}
export function parseAllowlist(text) {
  const emails = []
  const paths = []
  const repos = []
  const products = []
  const sites = []
  const commits = []
  text.split('\n').forEach((raw, i) => {
    const line = raw.replace(/#.*$/, '').trim()
    if (!line) return
    const [kind, value, rules] = line.split(/\s+/)
    if (kind === 'email' && value && !rules) {
      emails.push(value.toLowerCase())
    } else if (kind === 'repo' && value && !rules && /^[A-Za-z0-9._-]+$/.test(value)) {
      repos.push(value.toLowerCase())
    } else if (kind === 'product' && value && !rules && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) {
      // The match is by exact spelling, so the spelling must differ from the lowercase slug a repository carries.
      if (value === value.toLowerCase()) throw new Error(`allowlist line ${i + 1}: a product name needs a capital letter, or its case check would match nothing`)
      products.push(value)
    } else if (kind === 'site' && value && !rules && siteValue(value)) {
      sites.push(value.toLowerCase())
    } else if (kind === 'commit' && value && !rules && /^[0-9a-f]{40}$/i.test(value)) {
      commits.push(value.toLowerCase())
    } else if (kind === 'path' && value && rules) {
      const set = rules === '*' ? '*' : new Set(rules.split(','))
      if (set !== '*') {
        for (const r of set) {
          if (!(r in RULES)) throw new Error(`allowlist line ${i + 1}: unknown rule "${r}"`)
        }
      }
      paths.push({ re: globToRegex(value), rules: set })
    } else {
      throw new Error(`allowlist line ${i + 1}: expected "email <domain-or-address>", "repo <name>", "product <Name>", "site <domain>", "commit <40-hex sha>" or "path <glob> <rules|*>"`)
    }
  })
  return { emails, paths, repos, products, sites, commits }
}

function emailAllowed(address, allow, commitText) {
  const addr = address.toLowerCase()
  const at = addr.lastIndexOf('@')
  const local = addr.slice(0, at)
  const domain = addr.slice(at + 1)
  if (local === 'noreply' || local === 'no-reply') return true
  if (domain === 'noreply.github.com' || domain.endsWith('.noreply.github.com')) return true
  if (BASE_EMAILS.includes(addr)) return true
  // An approved address is still itself in Markdown emphasis (`_a@b.c_`) and with a `+tag`.
  const bare = `${local.replace(/^[._%+-]+/, '').replace(/\+.*$/, '')}@${domain}`
  const covers = (e) => (e.includes('@') ? e === addr || e === bare : domain === e || domain.endsWith(`.${e}`))
  return RESERVED_DOMAINS.some(covers) || (commitText && COMMIT_DOMAINS.some(covers)) || allow.emails.some(covers)
}

/**
 * A bare private repository name, in two shapes (case-insensitive, `.wiki` and `.git` allowed):
 *   word  a whole word anywhere on the line: not part of a longer name, host or path. An
 *         underscore is a boundary (`name_notes`, `OLD_name`), and so is one file extension
 *         (`name.md`, `name.tsv`): a host (`name.example.com`) is not the name.
 *   path  a whole path part, or a part that is the name plus one extension (`name/`, `name.md`)
 * Unsaid names are read in every line; said names only on a line that says private.
 */
const NAME_EXT = '(?:\\.(?:md|markdown|txt|json|jsonl|ya?ml|toml|tsv|csv|tab|html?|mjs|cjs|js|ts|sh|py|log|list))'
export function bareNamePatterns(names) {
  if (names.length === 0) return { word: /(?!)/g, path: /(?!)/g }
  const alt = names.map(escapeRegex).join('|')
  return {
    word: new RegExp(
      `(?<![A-Za-z0-9.-])(?:${alt})(?:\\.wiki)?(?:\\.git)?${NAME_EXT}?(?![A-Za-z0-9-]|\\.[A-Za-z0-9])`,
      'gi',
    ),
    path: new RegExp(`(?<=^|/)(?:${alt})(?:\\.wiki)?(?:\\.git|\\.[A-Za-z0-9]{1,8})?(?=/|$)`, 'gi'),
  }
}

// A line that says a repository is private. A name the base already says is public as a
// name, but a line that pairs it with private discloses what the base never did: which of
// those names are private repositories (the 14 November inventory listed name, date, private).
const SAYS_PRIVATE = /\b(?:private|visibility)\b/i
export const bareNamePattern = (names) => bareNamePatterns(names).word

/**
 * A bare match that is exactly an allowlisted product name: same spelling and case, and not
 * joined to anything that makes it another thing (a path part, an underscore name, a handle,
 * a dotted or dashed longer name). Prose punctuation around it is fine.
 *
 * A line that says private (SAYS_PRIVATE) is where a name is read even when the repository
 * has said it: that pairing discloses a private repository. A product name passes there only
 * when the line is prose about the product:
 *   - no `visibility` word, tab or table pipe anywhere on the line, and no repository word
 *     (repo, repository, GitHub, internal, monorepo, codebase, source, org, remote) within 3
 *     words of the name;
 *   - no brace, bracket, quote mark or equals sign, once a checklist box, a Markdown link and
 *     an apostrophe in a contraction or possessive are set aside;
 *   - every `private`, before or after the name and in any case, leads straight into a listed
 *     noun (beta, mode and the like, plural or not, spaced or hyphenated);
 *   - no copula (is, are, stays, went) between the name and a `private` in the same sentence.
 * "the private beta of Example-Game" passes; "Example-Game is private", "Example-Game is
 * still private" and "private Example-Game" refuse.
 */
const PRIVATE_NOUNS = new Set(['beta', 'betas', 'alpha', 'alphas', 'preview', 'previews', 'mode', 'modes', 'lobby', 'lobbies', 'match', 'matches', 'playtest', 'playtests'])
const COPULA = /\b(?:is|are|was|were|be|been|being|am|stays?|remains?|becomes?|became|went|goes|kept|keeps?)\b/i
const REPO_WORDS = /\b(?:repos?|monorepos?|repositor(?:y|ies)|github|internal|codebases?|sources?|orgs?|remotes?)\b/i
const WINDOW_WORDS = 3
const SENTENCE_END = /[.!?;](?:\s|$)/
// Prose shapes that carry brackets and quote marks without being data.
const CHECKLIST = /^\s*(?:[-*+]|\d+[.)])\s+\[[ xX]\]\s+/
const MD_LINK = /\[([^\][]*)\]\([^)\s]*\)/g
export function isProductName(text, index, value, allow) {
  if (!allow?.products?.includes(value)) return false
  const before = text[index - 1] ?? ''
  const after = text[index + value.length] ?? ''
  if (/[\\/_@~]/.test(before) || /[\\/_]/.test(after)) return false
  const from = text.lastIndexOf('\n', index - 1) + 1
  const to = text.indexOf('\n', index)
  const line = text.slice(from, to === -1 ? text.length : to)
  if (!SAYS_PRIVATE.test(line)) return true
  const at = index - from
  // The name itself may hold a repository word (a product called Foo-Repo): read the line without it.
  const pre = line.slice(0, at)
  const post = line.slice(at + value.length)
  if (/\bvisibility\b|[\t|]/i.test(pre + ' ' + post)) return false
  const noUrl = (t) => t.replace(/\]\([^)\s]*\)/g, ']')
  const words = (t) => t.split(/\s+/).filter(Boolean)
  const near = [...words(noUrl(pre)).slice(-WINDOW_WORDS), ...words(noUrl(post)).slice(0, WINDOW_WORDS)].join(' ')
  if (REPO_WORDS.test(near)) return false
  const prose = line.replace(CHECKLIST, ' ').replace(MD_LINK, ' $1 ').replace(/(?<=\w)'(?=\w)/g, '')
  if (/["'{}\[\]=]/.test(prose)) return false
  for (const m of line.matchAll(/\bprivate\b/gi)) {
    const next = /^[\s-]+([a-z]+)\b/i.exec(line.slice(m.index + m[0].length))
    if (!next || !PRIVATE_NOUNS.has(next[1].toLowerCase())) return false
    const end = at + value.length
    const gap = line.slice(end, m.index)
    if (m.index >= end && !SENTENCE_END.test(gap) && COPULA.test(gap)) return false
  }
  return true
}

/**
 * An allowlist line that adds a site, as the diff shows it: `site <domain>` and nothing else on
 * the line, no comment. Returns the domain, lowercase, or null. Only a domain (a name with a
 * dot) can take this route, so a private repository named like a word, with no dot, can't be
 * published through it. A line that is not this shape is read like any other.
 */
export const isSiteLine = (text) => {
  const m = /^site[ \t]+(\S+)[ \t]*$/.exec(text.replace(/\r$/, ''))
  return m && siteValue(m[1]) ? m[1].toLowerCase() : null
}

/** An allowlist line that approves one address, whole: it publishes that address on purpose, and clears it nowhere else. */
export const isEmailLine = (text) => /^email[ \t]+[^\s@]+@[^\s@]+[ \t]*$/.test(text.replace(/\r$/, ''))

const all = (re, text) => [...text.matchAll(re)].map((m) => m[0])

// Minified SVG: the numbers in path data and point lists are not addresses. Dropped only in
// an .svg file or on a line with a path or polygon tag, and only a value that reads as
// drawing data: a path starts with a move command, a point list is many numbers. An address
// in another attribute, in another kind of file, or alone in a value, still counts.
const SVG_DATA =
  /(?<![\w-])(?:d\s*=\s*(["'])[Mm][MmLlHhVvCcSsQqTtAaZz0-9\s,.eE+-]*\1|points\s*=\s*(["'])(?:-?[\d.]+[\s,]+){5,}-?[\d.]+\2)/g
const stripSvgData = (text) => text.replace(SVG_DATA, ' ')
export const svgContext = (path, text) => /\.svg$/i.test(path) || /<(?:path|polygon|polyline)\b/i.test(text)

// A domain whose first two labels are numbers is a version tag (a package name, an at sign,
// then a dotted version). A real domain with a numeric first label (163.com) is still an address.
const versionLikeDomain = (address) => /^\d+\.\d/.test(address.slice(address.lastIndexOf('@') + 1))

// An at sign written as an escape, and the escapes read as what they stand for (URL, JSON and JavaScript, HTML).
const AT_SIGN = /@|%(?:25)*40|\\u0040|\\u\{0*40\}|\\x40|&#0*64;|&#x0*40;|&commat;/i
const char = (code) => (code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ' ')
const decodeEscapes = (text) =>
  text
    .replace(/%(0[9ad]|[2-7][0-9a-f])/gi, (_, h) => char(parseInt(h, 16)))
    .replace(/\\(?:u\{?([0-9a-f]{4}|[0-9a-f]+(?=\}))\}?|x([0-9a-f]{2}))/gi, (_, u, x) => char(parseInt(u ?? x, 16)))
    .replace(/\\@/g, '@')
    .replace(/\\[nrtbfv0]/g, ' ')
    .replace(/&#(?:x([0-9a-f]{1,6})|(\d{1,7}));/gi, (_, h, d) => char(h ? parseInt(h, 16) : Number(d)))
    .replace(/&commat;/gi, '@')

// A domain that takes a file extension after it (`t@example.com.json`) is an address again once the extension is off.
const MAIL_TLDS = new Set(['com', 'net', 'org', 'ca', 'edu', 'gov', 'uk', 'me', 'io', 'fm', 'co', 'de', 'au', 'fr', 'eu', 'us', 'nz', 'jp', 'nl', 'ch', 'se', 'info', 'biz'])
// Names no public mail server has: a login at one is a machine on a local network, or the name of this one.
const LOCAL_TLDS = new Set(['lan', 'local', 'internal', 'home', 'arpa', 'localdomain', 'localhost', 'test', 'example', 'invalid'])
const URL_LOGIN = /[a-z][a-z0-9+.-]*:\/\/[^\s/?#@"'<>]*$/i
// What follows a copy target (`user@example.com:/path`), a git remote (`git@example.com:owner/name`) or a matrix product in Python.
const NOT_MAIL_AFTER = /^(?::[/~]|\()/

/** Could this path show an address? Wider than the rule, which passes some endings: a doubtful path is masked, never printed. `icon@2x.min.js` is not one. */
const showsAddress = (path) =>
  [...(/[%\\&]/.test(path) ? decodeEscapes(decodeEscapes(path)) : path).matchAll(EMAIL)].some(([v]) => {
    let domain = v.slice(v.lastIndexOf('@') + 1)
    while (FILE_EXTENSIONS.has(domain.slice(domain.lastIndexOf('.') + 1).toLowerCase()) && domain.includes('.')) domain = domain.slice(0, domain.lastIndexOf('.'))
    return domain.includes('.') && !/^v?\d/.test(domain)
  })

/** The addresses in a text that nobody approved. A private target also passes what can't be a mailbox (LOCAL_TLDS, URL_LOGIN, `v1.2`, a fediverse handle `@user@host`). */
export function unapprovedEmails(raw, { allow, commitText = false, privateTarget = false }) {
  if (!AT_SIGN.test(raw)) return []
  const text = /[%\\&]/.test(raw) ? decodeEscapes(decodeEscapes(raw)) : raw
  const out = []
  for (const m of text.matchAll(EMAIL)) {
    let value = m[0]
    const tldOf = () => value.slice(value.lastIndexOf('.') + 1).toLowerCase()
    if (FILE_EXTENSIONS.has(tldOf())) {
      while (FILE_EXTENSIONS.has(tldOf()) && value.lastIndexOf('.') > value.lastIndexOf('@')) value = value.slice(0, value.lastIndexOf('.'))
      if (value.lastIndexOf('.') < value.lastIndexOf('@') || !MAIL_TLDS.has(tldOf())) continue
    }
    if (versionLikeDomain(value) || emailAllowed(value, allow, commitText)) continue
    if (privateTarget) {
      if (text[m.index - 1] === '@' || LOCAL_TLDS.has(tldOf()) || /@v\d+\.\d/i.test(value)) continue
      const after = text.slice(m.index + m[0].length, m.index + m[0].length + 2)
      if (NOT_MAIL_AFTER.test(after) || (/^git@/i.test(value) && after.startsWith(':'))) continue
      if (URL_LOGIN.test(text.slice(Math.max(0, m.index - 256), m.index + m[0].indexOf('@')))) continue
    }
    out.push(value)
  }
  return out
}

/**
 * What a piece of text breaks: [{ rule, value }]. `rules` limits which rules run (a private
 * target is read for addresses only). `bare` is how a bare private repository
 * name is read in this text: 'word', 'path', or null for not at all. `svg` drops drawing data.
 */
export function scanText(raw, { privateRepo, bareNames, saidNames, allow, commitText, privateTarget }, rules = Object.keys(RULES), bare = null, svg = false, fileText = false) {
  const text = raw.replace(/\0/g, '') // a UTF-16 file read as bytes has a NUL between letters
  const on = (r) => rules.includes(r)
  const hits = []
  const add = (rule, values) => values.forEach((value) => hits.push({ rule, value }))
  if (on('private-ip')) add('private-ip', all(PRIVATE_IP, svg ? stripSvgData(text) : text))
  if (on('session-id')) add('session-id', all(SESSION_ID, text))
  if (on('tailnet-name')) add('tailnet-name', all(TAILNET, text))
  if (on('internal-host')) add('internal-host', all(INTERNAL, text))
  if (on('private-repo')) add('private-repo', all(privateRepo, text))
  if (on('private-repo') && bare && bareNames) {
    // A bare match inside an org-prefixed one is the same mention, not a second finding.
    const spans = [...text.matchAll(privateRepo)].map((m) => [m.index, m.index + m[0].length])
    const inPrefixed = (i) => spans.some(([from, to]) => i >= from && i < to)
    for (const m of text.matchAll(bareNames[bare])) {
      if (inPrefixed(m.index)) continue
      if (bare === 'word' && (isProductName(text, m.index, m[0], allow))) continue
      add('private-repo', [m[0]])
    }
    if (bare === 'word' && saidNames) {
      let at = 0
      for (const line of text.split('\n')) {
        if (SAYS_PRIVATE.test(line)) {
          for (const m of line.matchAll(saidNames)) {
            if (inPrefixed(at + m.index) || isProductName(text, at + m.index, m[0], allow)) continue
            add('private-repo', [m[0]])
          }
        }
        at += line.length + 1
      }
    }
  }
  // A site this range itself lists (the bootstrap case) has had no review on main yet, so its
  // domain near the word repo or repository, or with a .git or .wiki ending, is read as the repository.
  // A site already on main keeps main's reading. The hit carries its own value, so a file at the
  // merge base can't hold it.
  if (on('private-repo') && bare === 'word' && fileText && allow.bootSites?.length > 0) {
    const REPO = '\\b(?:repos?|repositor(?:y|ies))\\b'
    for (const site of allow.bootSites) {
      const name = site.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const near = new RegExp(`${REPO}[^\\n]{0,24}?(?<![\\w-])${name}(?![\\w-])|(?<![\\w-])${name}(?:\\.(?:git|wiki)\\b|(?![\\w-])[^\\n]{0,24}?${REPO})`, 'gi')
      for (const _ of text.matchAll(near)) add('private-repo', [`${site} (as a repository)`])
    }
  }
  // The same site, as a path part (`repos/<site>/`, `<site>.git/`, `<site>.md`), is the repository too.
  if (on('private-repo') && bare === 'path' && allow.bootSites?.length > 0) {
    for (const site of allow.bootSites) {
      const name = site.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      for (const _ of text.matchAll(new RegExp(`(?:^|/)${name}(?:\\.[A-Za-z0-9]+)?(?=/|$)`, 'gi'))) add('private-repo', [`${site} (as a repository)`])
    }
  }
  if (on('owner-quote')) add('owner-quote', all(OWNER_QUOTE, text))
  if (on('email')) add('email', unapprovedEmails(text, { allow, commitText, privateTarget }))
  return hits
}

/** The rule ids a single added line breaks (kept for callers that only count). */
export const scanLine = (line, ctx) => [...new Set(scanText(line, ctx).map((h) => h.rule))]

export const pathExempt = (path, rule, allow) =>
  allow.paths.some((p) => p.re.test(path) && (p.rules === '*' || p.rules.has(rule)))

const inForbiddenDir = (path) => {
  const lower = path.toLowerCase()
  return FORBIDDEN_NEW_DIRS.some((d) => lower.startsWith(d))
}

const C_ESCAPES = { n: 10, t: 9, r: 13, '"': 34, '\\': 92, a: 7, b: 8, f: 12, v: 11 }

// A path git quotes (a quote, backslash, tab or control character in it) is C-style: decode it,
// or the path in a diff header never matches the path in name-status and the count check fails.
function unquote(raw) {
  const t = raw.replace(/\t.*$/, '')
  if (t.length < 2 || !t.startsWith('"') || !t.endsWith('"')) return t
  const inner = [...t.slice(1, -1)] // by code point: a character outside the BMP is one unit, not two halves
  const bytes = []
  for (let i = 0; i < inner.length; i += 1) {
    if (inner[i] !== '\\') {
      bytes.push(...Buffer.from(inner[i]))
      continue
    }
    i += 1
    if (/[0-7]/.test(inner[i])) {
      let octal = inner[i]
      while (octal.length < 3 && /[0-7]/.test(inner[i + 1] ?? '')) octal += inner[(i += 1)]
      bytes.push(parseInt(octal, 8))
    } else bytes.push(C_ESCAPES[inner[i]] ?? inner[i].codePointAt(0))
  }
  return Buffer.from(bytes).toString('utf8')
}

/**
 * Added lines from `git diff --unified=0`: [{ path, line, text }].
 * A state machine, not a prefix test: an added line that begins with "++" shows up as
 * "+++..." and must not be taken for a file header.
 */
export function parseAddedLines(diff) {
  const added = []
  let path = null
  let inHunk = false
  let next = 0
  for (const row of diff.split('\n')) {
    if (row.startsWith('diff --git ')) {
      path = null
      inHunk = false
    } else if (!inHunk && row.startsWith('+++ ')) {
      const target = unquote(row.slice(4))
      path = target === '/dev/null' ? null : target.replace(/^b\//, '')
    } else if (row.startsWith('@@ ')) {
      const m = row.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/)
      if (!m) throw new Error(`cannot read hunk header: ${row.slice(0, 60)}`)
      inHunk = true
      next = Number(m[1])
    } else if (inHunk && path !== null && row.startsWith('+')) {
      added.push({ path, line: next, text: row.replace(/\r$/, '').slice(1) })
      next += 1
    }
  }
  return added
}

/**
 * Name-status output (-z) as [{ status, path, from?, similarity? }]; status is the first
 * letter, from is set for a rename or copy, similarity is git's percentage for those (R100
 * is a pure rename).
 */
export function parseNameStatus(nameStatusZ) {
  const parts = nameStatusZ.split('\0')
  if (parts.at(-1) === '') parts.pop()
  const files = []
  for (let i = 0; i < parts.length; ) {
    const status = parts[i]
    if (!status) throw new Error('cannot read the name-status output')
    if (status.startsWith('R') || status.startsWith('C')) {
      files.push({ status: status[0], from: parts[i + 1], path: parts[i + 2], similarity: Number(status.slice(1)) })
      i += 3
    } else {
      files.push({ status: status[0], path: parts[i + 1] })
      i += 2
    }
  }
  return files
}

/** New files: status A or C, or R from outside a forbidden directory. */
export function parseNewFiles(nameStatusZ) {
  return parseNameStatus(nameStatusZ).filter((f) => {
    if (f.status === 'A' || f.status === 'C') return true
    // A rename inside a forbidden directory moves old content; one into it is new there.
    return f.status === 'R' && !inForbiddenDir(f.from)
  })
}

/**
 * `git diff --numstat -z` as [{ path, added }]; added is null where git calls the file
 * binary, which it still does for a `-diff` attribute even with --text.
 */
export function parseNumstat(numstatZ) {
  const parts = numstatZ.split('\0')
  if (parts.at(-1) === '') parts.pop()
  const rows = []
  for (let i = 0; i < parts.length; ) {
    const m = parts[i].match(/^(-|\d+)\t(-|\d+)\t(.*)$/s)
    if (!m) throw new Error('cannot read the numstat output')
    const added = m[1] === '-' ? null : Number(m[1])
    if (m[3] === '') {
      rows.push({ path: parts[i + 2], added }) // a rename: old and new path follow
      i += 3
    } else {
      rows.push({ path: m[3], added })
      i += 1
    }
  }
  return rows
}

/**
 * `git diff --numstat -z --unified=0` prints the numstat records, an empty record, then the
 * patch. Split it there: a record holds no empty field, so the first double NUL ends the numstat.
 * An empty output is an empty diff; any other output with no separator is an error (rule 2).
 */
export function splitNumstatPatch(out) {
  const i = out.indexOf('\0\0')
  if (i === -1) {
    if (out !== '') throw new Error('cannot split the numstat output from the patch')
    return { numstat: '', diff: '' }
  }
  return { numstat: out.slice(0, i + 1), diff: out.slice(i + 2) }
}

/**
 * Check the parsed added lines against git's own count, file by file (rule 1: count what
 * ran). Returns the paths git calls binary that gave no readable lines (it does so for a
 * `-diff` attribute even with --text, for a file that only loses lines or is only
 * renamed): the caller reads those whole. A deleted file and a pure rename (R100) have
 * nothing to read and are not returned.
 */
export function checkCounts(numstat, added, files = []) {
  const parsed = new Map()
  for (const { path } of added) parsed.set(path, (parsed.get(path) ?? 0) + 1)
  const status = new Map(files.map((f) => [f.path, f]))
  const unread = []
  for (const { path, added: n } of numstat) {
    const got = parsed.get(path) ?? 0
    if (n === null) {
      const f = status.get(path)
      const nothingToRead = f && (f.status === 'D' || (f.status === 'R' && f.similarity === 100))
      if (got === 0 && !nothingToRead) unread.push(path)
    } else if (got !== n) {
      throw new Error(`read ${got} added line(s) of ${/@|%40/.test(path) ? 'a path with an at sign' : `path hash ${shortHash(path)}`} but git counts ${n}`)
    }
  }
  return unread
}

function git(dir, args) {
  try {
    return execFileSync('git', ['-C', dir, '-c', 'core.quotepath=false', '-c', 'log.showSignature=false', '-c', 'log.showRoot=true', ...args], {
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    // The command line and git's message name the paths and revisions it was given, and a path
    // can hold a value: say which subcommand failed and nothing else.
    const e = new Error(`git ${args[0]} failed${error.status ? ` (exit ${error.status})` : ''}`)
    e.status = error.status
    e.code = error.code
    throw e
  }
}

function parseArgs(argv) {
  const out = { dir: '.', base: null, head: null, allow: null, fleet: null, target: 'public' }
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]
    const value = argv[i + 1]
    if (!['--base', '--head', '--dir', '--allow', '--fleet', '--target'].includes(key) || value === undefined) {
      throw new Error(`unknown or incomplete argument: ${key}`)
    }
    out[key.slice(2)] = value
  }
  if (!out.base || !out.head) throw new Error('--base and --head are required')
  if (!['public', 'private'].includes(out.target)) throw new Error('--target is public or private')
  return out
}

const escapeProperty = (s) =>
  String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A').replace(/:/g, '%3A').replace(/,/g, '%2C')

const PATH_RULES = ['private-ip', 'session-id', 'tailnet-name', 'internal-host', 'private-repo', 'email']
const COMMIT_RULES = [...PATH_RULES, 'owner-quote']
const ADDED = ['A', 'R', 'C']
// Which rules read a path, a commit message and an added line, per target.
const SCOPE = {
  public: { path: PATH_RULES, commit: COMMIT_RULES, line: Object.keys(RULES) },
  private: { path: ['email'], commit: ['email'], line: ['email'] },
}
// Other people's text, written by a tool: package authors, not addresses anyone here chose to add.
const TOOL_WRITTEN = /(?:^|\/)(?:node_modules|vendor|vendored|third_party)\/|(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lock|composer\.lock|Cargo\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|Gemfile\.lock|Podfile\.lock|Package\.resolved|go\.sum)$/

// The well-known empty tree: a root commit that a merge brings in diffs against it.
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
const DIFF_FLAGS = ['--no-color', '--no-ext-diff', '--no-textconv', '-M']

/** One diff between two revisions, read in two git runs and checked against git's own count. */
function readDiff(dir, from, to, privateTarget) {
  // A public repository's files are read as text whatever git calls them; a private one's binary files (audio, images) are not read.
  const flags = privateTarget ? DIFF_FLAGS : [...DIFF_FLAGS, '--text']
  const pair = [from, to, '--']
  // One git run gives both the count and the lines, so they are aligned the same way
  // (row 1.438: a separate default-context numstat read 65 where --unified=0 read 64).
  const { numstat, diff } = splitNumstatPatch(git(dir, ['diff', ...flags, '--unified=0', '--numstat', '-z', ...pair]))
  const nameStatus = git(dir, ['diff', ...flags, '--name-status', '-z', ...pair])
  const added = parseAddedLines(diff)
  const files = parseNameStatus(nameStatus)
  // A file git will not diff line by line is read whole: every line counts as added, and
  // a value the file already held at the merge base is excused later like any other.
  for (const path of checkCounts(parseNumstat(numstat), added, files)) {
    if (privateTarget) continue
    git(dir, ['show', `${to}:${path}`]).split('\n').forEach((text, i, all) => {
      if (i < all.length - 1 || text !== '') added.push({ path, line: i + 1, text: text.replace(/\r$/, '') })
    })
  }
  return { files, newFiles: parseNewFiles(nameStatus), added }
}

/**
 * What a merge commit wrote itself: what its diff against EVERY parent holds. Lines, added
 * or renamed paths and new files that came in from the other side are public already, so
 * they are in the diff against one parent and not the other. Each parent diff is counted.
 */
function readMerge(dir, parents, sha, privateTarget) {
  const diffs = parents.map((p) => readDiff(dir, p, sha, privateTarget))
  const inEvery = (pick, key) => {
    let keep = null
    for (const d of diffs) {
      const m = new Map(pick(d).map((x) => [key(x), x]))
      keep = keep === null ? m : new Map([...keep].filter(([k]) => m.has(k)))
    }
    return [...(keep ?? new Map()).values()]
  }
  const noFrom = ({ from, similarity, ...rest }) => rest // renames differ per parent: no chain through a merge
  return {
    files: inEvery((d) => d.files.filter((f) => ADDED.includes(f.status)), (f) => f.path).map(noFrom),
    newFiles: inEvery((d) => d.newFiles, (f) => f.path).map(noFrom),
    added: inEvery((d) => d.added, (r) => `${r.path}\0${r.text}`),
  }
}

/** What to do about an address, without the address: shown under every `email` finding. */
export const EMAIL_HELP = (privateTarget) =>
  'privacy-guard: a mail address goes out only when it is approved. The address is not repeated here: look at the place named above.\n' +
  '  Not meant to be there: take it out of the commit that adds it (a later commit that removes it isn\'t enough), then push again. Test data and samples use an address at example.com. For an author or committer line, set user.email to the address that signs the other commits and make the commit again.\n' +
  '  In a line that held it before: edit the line where it is, which passes. It is refused once it lands in another file, so leave it in its old file, or write the new line without it.\n' +
  (privateTarget
    ? '  Meant to be there: add this line to control/approved-addresses.txt in gorfednet/ops by a pull request, then run install-git-hooks.sh again:\n'
    : `  Meant to be there, and public already: add this line to ${ALLOWLIST_PATH} by a pull request that merges first. That file is public for good, so never a private person's address, and none you aren't sure of:\n`) +
  '    email <the address>'

/**
 * Every commit's own diff in two git runs, for a private target: [sha, { files, newFiles, added }]. A git run per
 * commit took 48 s on a push of 107 commits, one run 0.1 s. A merge is read with --remerge-diff: what it holds beyond
 * git's own merge of its parents. The lines read are checked against git's count, commit by commit.
 */
export function readCommits(dir, headSha, baseSha) {
  const MARK = 'privacy-guard-commit ' // no diff line starts with it: content lines start with +, - or a space
  const read = (...what) =>
    git(dir, ['log', ...DIFF_FLAGS, '--remerge-diff', ...what, `--format=${MARK}%H`, headSha, '--not', baseSha, '--'])
      .split(new RegExp(`(?:^|\\n)${MARK}`)).filter(Boolean) // no `m` flag: `^` would match after a bare carriage return too
      .map((entry) => [entry.split('\n', 1)[0], entry.slice(entry.split('\n', 1)[0].length + 1)]) // an empty commit's entry is its id alone
  const out = new Map(read('--name-status').map(([sha, body]) => {
    const files = body.split('\n').filter(Boolean).map((row) => {
      const [status, a, b] = row.split('\t')
      if (/^diff: warning: Skipping remerge-diff for octopus merges/.test(row)) return null
      if (!/^[A-Z]\d*$/.test(status) || a === undefined) throw new Error('cannot read the name-status output')
      return b === undefined ? { status: status[0], path: unquote(a) } : { status: status[0], from: unquote(a), path: unquote(b) }
    })
    // A merge of 3 or more parents has no remerge diff: null, and the caller reads it against each parent.
    return [sha, files.includes(null) ? null : { files, newFiles: [], added: [] }]
  }))
  const unseen = new Set([...out].filter(([, diff]) => diff !== null).map(([sha]) => sha))
  for (const [sha, body] of read('--numstat', '-p', '--unified=0')) {
    if (out.get(sha) === null) continue
    unseen.delete(sha)
    const at = body.search(/^diff --git /m)
    const counts = (at === -1 ? body : body.slice(0, at)).split('\n').map((l) => /^(\d+)\t/.exec(l)).filter(Boolean)
    const added = at === -1 ? [] : parseAddedLines(body.slice(at))
    const want = counts.reduce((n, m) => n + Number(m[1]), 0)
    if (added.length !== want) throw new Error(`read ${added.length} added line(s) of commit ${sha.slice(0, 7)} but git counts ${want}`)
    out.get(sha).added = added
  }
  if (unseen.size > 0) throw new Error(`the patch log is missing ${unseen.size} commit(s) the file list has`)
  return out
}

function shortHash(text) {
  return createHash('sha1').update(text).digest('hex').slice(0, 8)
}

/**
 * Findings for one diff: new files in forbidden directories, added and renamed paths, and
 * added lines minus any value the same file already held at the merge base. `sha` is
 * null for the net diff and the commit's short id for a single commit's own diff.
 */
function scanDiff({ files, newFiles, added }, sha, ctx, base, origin) {
  const { allow, scope, privateTarget } = ctx
  const findings = []
  const flag = (path, line, rule, value) => findings.push({ path, line, rule, value, sha })
  // A rename in this very diff is known before its lines are read: a value the file held
  // under its old name is not new.
  for (const f of files) if (f.from) origin.set(f.path, origin.get(f.from) ?? f.from)
  for (const f of newFiles) {
    // A file the merge base already holds is restored, not new (delete, then put back).
    if (!privateTarget && inForbiddenDir(f.path) && !pathExempt(f.path, 'new-file', allow) && !base.exists(f.path)) flag(f.path, 1, 'new-file', '')
  }
  for (const f of files) {
    if (!ADDED.includes(f.status) || (privateTarget && TOOL_WRITTEN.test(f.path))) continue
    const held = base.pathValues(origin.get(f.path) ?? f.path)
    for (const hit of scanText(f.path, ctx, scope.path, 'path')) {
      if (pathExempt(f.path, hit.rule, allow)) continue
      if (held.has(`${hit.rule}\0${hit.value.toLowerCase()}`)) continue
      flag(f.path, 1, hit.rule, hit.value)
    }
  }
  let linesRead = 0
  const filesRead = new Set()
  for (const { path, line, text } of added) {
    linesRead += 1
    filesRead.add(path)
    if (privateTarget && TOOL_WRITTEN.test(path)) continue
    for (const hit of scanText(text, ctx, scope.line, bareScope(path), svgContext(path, text), true)) {
      if (pathExempt(path, hit.rule, allow)) continue
      // The line that adds a site to the allowlist names it: it can't clear itself on main otherwise.
      if (path === ALLOWLIST_PATH && hit.rule === 'private-repo' && hit.value.toLowerCase() === isSiteLine(text)) continue
      if (!privateTarget && path === ALLOWLIST_PATH && hit.rule === 'email' && isEmailLine(text)) continue
      if (base.heldValue(origin.get(path) ?? path, path, hit.rule, hit.value)) continue
      flag(path, line, hit.rule, hit.value)
    }
  }
  return { findings, linesRead, filesRead }
}

/**
 * Does any text file in the merge base's tree already say this name the way the guard reads
 * it: as a whole word? git grep -w also stops at "-", "." and "/", so it only finds candidates.
 */
export function namedAtBase(dir, rev, name) {
  let lines
  try {
    // Not the allowlist: a `product` line there holds the name, and would make it count as said.
    lines = git(dir, ['grep', '-I', '-h', '-i', '-F', '-e', name, rev, '--', '.', `:(exclude)${ALLOWLIST_PATH}`]).split('\n')
  } catch {
    return false // no match, or git could not look: keep watching the name
  }
  const word = bareNamePatterns([name]).word
  return lines.some((line) => line.match(word))
}

const revisions = (dir, args) => git(dir, ['rev-list', ...args, '--']).split('\n').filter(Boolean)

/** A revision as a full commit id. A name that starts with "--" is a name, never an option. */
const resolveRev = (dir, rev) => git(dir, ['rev-parse', '--verify', '--end-of-options', `${rev}^{commit}`]).trim()

export function run(argv, env = process.env, out = console) {
  let args
  try {
    args = parseArgs(argv)
  } catch (error) {
    out.error(`privacy-guard: ${error.message}`)
    return 2
  }

  const privateTarget = args.target === 'private'
  const scope = SCOPE[args.target]

  // Fail closed first: without the list the private-repo rule cannot run, and a guard
  // that quietly skips a rule reads as a pass.
  let names
  try {
    names = privateTarget ? [] : parsePrivateRepos(env.PRIVATE_REPOS)
  } catch (error) {
    out.error(`privacy-guard: ${error.message}`)
    return 2
  }
  if (names.length === 0 && !privateTarget) {
    // The store this run reads leads. A Dependabot run reads Dependabot secrets and never
    // Actions secrets; an ordinary run reads Actions secrets. Both messages name both stores,
    // because a Dependabot pull request on this repository reads the Dependabot one.
    // GITHUB_ACTOR is the runner's own value.
    const dependabotRun = env.GITHUB_ACTOR === 'dependabot[bot]'
    const store = dependabotRun
      ? 'This run is a Dependabot pull request, which reads Dependabot secrets and never Actions secrets, so a repository admin sets the Dependabot secret PRIVATE_REPOS (Settings, Secrets and variables, Dependabot)'
      : 'A repository admin sets PRIVATE_REPOS as an Actions secret (Settings, Secrets and variables, Actions, Secrets), and the same names must also be set as the Dependabot secret PRIVATE_REPOS (Settings, Secrets and variables, Dependabot), because a Dependabot pull request reads only that one'
    out.error(
      'privacy-guard: PRIVATE_REPOS is unset or empty, so the private-repo rule cannot run and nothing was checked. ' +
        `${store}. The value is the private repository names, ONE PER LINE, ` +
        'so the log masks each name on its own (a comma-separated value is read too, but the log masks only the whole string). ' +
        'A pull request from a fork gets no secrets, so it fails here too.',
    )
    return 2
  }

  const dir = resolve(args.dir)
  const range = `${args.base}...${args.head}`
  let baseSha
  let headSha
  let mergeBase
  let bases // every published base: 2 of them after a merge of main into a pushed branch
  let net
  let commits
  let messages
  let identities
  let allowText
  let fleetText = ''
  try {
    baseSha = resolveRev(dir, args.base)
    headSha = resolveRev(dir, args.head)
    try {
      mergeBase = git(dir, ['merge-base', baseSha, headSha]).trim()
      bases = git(dir, ['merge-base', '--all', baseSha, headSha]).split('\n').filter(Boolean)
    } catch (error) {
      // Exit 1 is "no shared history": a first push to a private repository, read whole against the empty base it is given.
      if (!privateTarget || error.status !== 1) throw error
      mergeBase = baseSha
      bases = [baseSha]
    }
    // Every commit the head publishes that the base does not hold, oldest first, with its
    // parents. History is disclosed whole, so a value one commit adds and a later one
    // removes counts. "Not in the base" rather than "after the merge base": with two
    // merge bases (a criss-cross merge) the second one's commits are public already.
    commits = revisions(dir, ['--reverse', '--parents', headSha, '--not', baseSha]).map((row) => {
      const [sha, ...parents] = row.split(' ')
      return { sha, short: sha.slice(0, 7), parents }
    })
    messages = git(dir, ['log', '-z', '--format=%H%n%B', headSha, '--not', baseSha, '--'])
    // Who wrote and committed each one, published with it. Read for addresses only.
    identities = git(dir, ['log', '-z', '--format=%H%n%an <%ae>%n%cn <%ce>', headSha, '--not', baseSha, '--'])
    // Not for a private target: with 2 published bases the net diff against one holds what the other already published.
    // Each commit's own diff, a merge's included, is all a push adds.
    if (privateTarget) net = { files: [], newFiles: [], added: [] }
    else if (commits.length > 0) net = readDiff(dir, mergeBase, headSha)
    // The allowlist comes from the base revision, not the merge base: an exemption merged to
    // main after this branch forked counts on the next run, and the branch never supplies it.
    if (args.allow) allowText = readFileSync(resolve(args.allow), 'utf8')
    else {
      try {
        allowText = git(dir, ['show', `${baseSha}:${ALLOWLIST_PATH}`])
      } catch {
        allowText = '' // no allowlist at the base: no exemptions
      }
    }
    // The fleet's plan of record names the public sites. From the base like the allowlist (a branch
    // never supplies it), or the file the caller names (the hook's installed copy). No fleet.json
    // at the base (any repository but this one in CI) is no fleet sites; an unreadable --fleet file stops the run.
    if (privateTarget) fleetText = '' // no name is read, so no site needs clearing
    else if (args.fleet) fleetText = readFileSync(resolve(args.fleet), 'utf8')
    else {
      try {
        fleetText = git(dir, ['show', `${baseSha}:${FLEET_PATH}`])
      } catch {
        fleetText = ''
      }
    }
  } catch (error) {
    out.error(`privacy-guard: could not read ${range}, so nothing was checked: ${String(error.message).split('\n')[0]}`)
    return 2
  }

  // Nothing to read is its own answer, not a pass and not a crash: a wrong base or head,
  // or a push with nothing outgoing. A caller that wants to treat it as a pass says so.
  if (commits.length === 0) {
    out.error(`privacy-guard: ${range} holds no commits, so there was nothing to read. Check the base and head.`)
    return EXIT_NOTHING_TO_READ
  }

  let allow
  try {
    allow = parseAllowlist(allowText)
    // Before the new-site count below: a fleet site is already listed, so it is never "a new site line".
    if (fleetText) allow.sites.push(...fleetSites(fleetText).filter((x) => !allow.sites.includes(x)))
  } catch (error) {
    out.error(`privacy-guard: ${error.message}`)
    return 2
  }

  // A repository's first allowlist line can't be on the base yet. A `site` line this range adds to
  // the allowlist (the whole line, nothing else on it, a domain with a web TLD) counts for the range
  // too, so the same push can name the site. Net diff only, so a line added and then removed counts
  // for nothing, and only one new site per range: more than one clears nothing. The name is then
  // read for the repository forms too (`bootSites`, see scanText). Bare names in paths, the org
  // path and a line that says private stay read.
  // Counted against the allowlist the guard was given (main's, or the remote's default branch for
  // the hook), not the range, so a second push to a branch that already carries a site line from
  // the first push counts both and clears neither. Only a line this range itself adds can clear
  // (`written`, from the net diff against the merge base): a line a branch inherited, which main has
  // since dropped, counts toward the cap and clears nothing.
  const written = new Set((net?.added ?? []).filter((a) => a.path === ALLOWLIST_PATH).map((a) => isSiteLine(a.text)).filter(Boolean))
  const added = new Set()
  if (!privateTarget) {
    let headList = ''
    try {
      headList = git(dir, ['show', `${headSha}:${ALLOWLIST_PATH}`])
    } catch {
      // no allowlist at the head
    }
    for (const line of headList.split('\n')) {
      const site = isSiteLine(line)
      if (site && !allow.sites.includes(site)) added.add(site)
    }
  }
  // The one new site is read as a repository in file text and paths whether or not this range wrote
  // it (a later push on the same branch still carries it). Only a line the range wrote clears.
  allow.bootSites = added.size === 1 ? [...added] : []
  allow.sites.push(...allow.bootSites.filter((x) => written.has(x)))
  if (added.size > 1) out.error(`privacy-guard: note: ${added.size} new site lines in the allowlist, so none of them is cleared (one new site at a time). The names they list are read as before.`)

  const open = names.filter((n) => !allow.repos.includes(n))
  // A bare name is watched only while the repository has never said it. Most private
  // repositories are named for a site that is public, and the merge base already says
  // their names in dozens of files: flagging them again discloses nothing new, and the
  // only way out of a false red would be a rewrite. The org-prefixed form is always read.
  // A said name is still read on a line that says private: that pairing is new.
  // A name the allowlist lists as a site counts as said, as if the base already named it: it is
  // read on a line that says private, and as `gorfednet/<name>`, like any other said name.
  const unsaid = open.filter((n) => !allow.sites.includes(n.toLowerCase()) && !namedAtBase(dir, mergeBase, n))
  const said = open.filter((n) => !unsaid.includes(n))
  const ctx = {
    privateRepo: privateRepoPattern(open),
    bareNames: bareNamePatterns(unsaid),
    saidNames: bareNamePatterns(said).word,
    allow,
    privateTarget,
    scope,
  }

  // What the merge base holds: whether a path exists there, the values the same rule finds
  // in a path, and in a file's text, compared whole. A file that holds one value does not
  // excuse a longer or shorter one that contains it.
  const existsCache = new Map()
  const pathCache = new Map()
  const textCache = new Map()
  const blobAt = (rev, path) => {
    try {
      return git(dir, ['cat-file', '-t', `${rev}:${path}`]).trim() === 'blob'
    } catch {
      return false
    }
  }
  const base = {
    exists(path) {
      if (!existsCache.has(path)) {
        existsCache.set(path, bases.some((rev) => blobAt(rev, path)))
      }
      return existsCache.get(path)
    },
    pathValues(path) {
      if (!pathCache.has(path)) {
        const held = this.exists(path) ? scanText(path, ctx, scope.path, 'path') : []
        pathCache.set(path, new Set(held.map((h) => `${h.rule}\0${h.value.toLowerCase()}`)))
      }
      return pathCache.get(path)
    },
    heldValue(key, path, rule, value) {
      const mode = bareScope(path)
      const cacheKey = `${key}\0${mode}`
      if (!textCache.has(cacheKey)) {
        const held = new Set()
        for (const rev of bases) {
          let text
          try {
            text = git(dir, ['show', `${rev}:${key}`])
          } catch {
            continue // a file this base doesn't have held nothing there
          }
          // A `site` line the allowlist's own diff cleared holds nothing: it may not excuse a later line. Nor does an approved address.
          if (key === ALLOWLIST_PATH) text = text.split('\n').filter((l) => !isSiteLine(l) && !isEmailLine(l)).join('\n')
          for (const h of scanText(text, ctx, scope.line, mode)) held.add(`${h.rule}\0${h.value.toLowerCase()}`)
        }
        textCache.set(cacheKey, held)
      }
      return textCache.get(cacheKey).has(`${rule}\0${value.toLowerCase()}`)
    },
  }

  const findings = []
  const seen = new Set()
  const take = (list) => {
    for (const f of list) {
      const key = `${f.path}\0${f.rule}\0${f.value.toLowerCase()}`
      if (f.rule !== 'new-file' && seen.has(key)) continue // one value in one file, once
      seen.add(key)
      findings.push(f)
    }
  }

  let linesRead = 0
  let filesRead = new Set()
  let pathsRead = net.files.length
  const exempted = new Set() // allowlisted commits whose own diff or message had a finding
  const stuck = new Set() // commits with a finding in their own diff or message, which the tip cannot clear
  try {
    const first = scanDiff(net, null, ctx, base, new Map())
    take(first.findings)
    linesRead = first.linesRead
    filesRead = first.filesRead

    // Then each commit's own diff. The net diff above is what a merge would land; this is
    // what the push publishes. A value added in one commit and removed in the next is in
    // the second and not the first. A merge commit contributes what it wrote itself.
    // An allowlisted commit is still read (its renames carry to later commits), and what
    // its own diff finds is dropped. The net diff above is never exempt.
    const origin = new Map()
    let bulk = null
    try {
      if (privateTarget) bulk = readCommits(dir, headSha, baseSha)
    } catch (error) {
      if (error.code !== 'ENOBUFS') throw error // more than one string holds (a first push of a long history): one commit at a time
    }
    for (const c of commits) {
      let diff
      if (bulk && !bulk.has(c.sha)) throw new Error(`commit ${c.short} is missing from the log`)
      if (bulk?.get(c.sha)) diff = bulk.get(c.sha)
      else if (c.parents.length > 1) diff = readMerge(dir, c.parents, c.sha, privateTarget)
      else diff = readDiff(dir, c.parents[0] ?? EMPTY_TREE, c.sha, privateTarget)
      const { findings: own, linesRead: lines, filesRead: paths } = scanDiff(diff, c.short, ctx, base, origin)
      if (privateTarget) {
        linesRead += lines
        pathsRead += diff.files.length
        paths.forEach((p) => filesRead.add(p))
      }
      if (allow.commits.includes(c.sha)) {
        if (own.length > 0) exempted.add(c.sha)
      } else {
        if (own.length > 0) stuck.add(c.sha) // counted before the dedup: the net diff may hold the same value
        take(own)
      }
    }
  } catch (error) {
    out.error(`privacy-guard: cannot trust the diff, so nothing was checked: ${error.message}`)
    return 2
  }

  // Commit messages are public too. The finding is "commit <sha>", never the text. An
  // allowlisted `commit <sha>` exempts that commit's message and its own diff.
  // -z separates commits with NUL, which a commit message cannot hold; a control character
  // a message can hold (\x01, \x02) would otherwise split an entry and hide text.
  const commitCtx = { ...ctx, commitText: true }
  let messageCount = 0
  for (const entry of messages.split('\0').filter((e) => e.trim() !== '')) {
    const nl = entry.indexOf('\n')
    const full = entry.slice(0, nl).trim()
    const sha = full.slice(0, 7)
    const body = entry.slice(nl + 1)
    messageCount += 1
    const exempt = allow.commits.includes(full.toLowerCase())
    body.split('\n').forEach((text, i) => {
      for (const hit of scanText(text, commitCtx, scope.commit, 'word')) {
        if (exempt) exempted.add(full.toLowerCase())
        else {
          stuck.add(full.toLowerCase())
          findings.push({ path: `commit ${sha}`, line: i + 1, rule: hit.rule, value: hit.value, sha, message: true })
        }
      }
    })
  }

  for (const entry of identities.split('\0').filter(Boolean)) {
    const [full, ...lines] = entry.split('\n')
    // A machine's own name (`user@<host>.local`, git's default identity) is no address to commit under, on a private target too.
    if (scanText(lines.join('\n'), { ...commitCtx, privateTarget: false }, ['email']).length === 0) continue
    if (allow.commits.includes(full.toLowerCase())) {
      exempted.add(full.toLowerCase())
      continue
    }
    stuck.add(full)
    findings.push({ path: `commit ${full.slice(0, 7)}`, rule: 'email', value: '', message: true, identity: true })
  }

  // A file whose own path holds a value is shown by a short hash of the path, never the
  // path: the path is the value. No file annotation for it either.
  const masked = new Map()
  const hidden = (path) => {
    if (!masked.has(path)) masked.set(path, showsAddress(path) || scanText(path, ctx, scope.path, 'path').length > 0)
    return masked.get(path)
  }
  const actions = env.GITHUB_ACTIONS === 'true'
  const shown = findings.slice(0, 200)
  for (const f of shown) {
    const what = `${RULES[f.rule]} [${f.rule}]`
    if (f.message) {
      out.log(`${f.path}: ${f.identity ? 'author or committer line' : `message line ${f.line}`}: ${what}`)
      continue
    }
    const secret = hidden(f.path)
    // The hash of a path that is little more than an address confirms a guess at it, so that path gets none.
    const mail = secret && showsAddress(f.path)
    const place = mail ? 'a path that holds a mail address' : secret ? `path hash ${shortHash(f.path)}` : f.path
    if (f.sha) {
      // Found in one commit's own diff: the line may be gone from the final tree, so no file annotation.
      if (actions) out.log(`::error title=privacy-guard::commit ${f.sha}: ${escapeProperty(place)}:${f.line}: ${what}`)
      else out.log(`commit ${f.sha}: ${place}:${f.line}: ${what}`)
    } else if (secret) {
      if (actions) out.log(`::error title=privacy-guard::${escapeProperty(place)}:${f.line}: ${what}`)
      else out.log(`${place}:${f.line}: ${what}`)
    } else if (actions) out.log(`::error file=${escapeProperty(f.path)},line=${f.line},title=privacy-guard::${what}`)
    else out.log(`${f.path}:${f.line}: ${what}`)
  }
  if (findings.length > shown.length) out.log(`... and ${findings.length - shown.length} more`)

  // The allowlist, this script and the workflow decide what the guard lets through, so
  // say when a change touches them. They are control-plane files and need a human read.
  const touched = net.files.filter((f) =>
    [ALLOWLIST_PATH, FLEET_PATH, 'scripts/privacy-guard.mjs', '.github/workflows/privacy-guard.yml'].includes(f.path),
  )
  if (actions && touched.length > 0) {
    out.log('::warning title=privacy-guard::This change edits the guard, its workflow, its allowlist or fleet.json (its public sites count as said). Read every line it adds.')
  }

  if (exempted.size > 0) {
    out.log(`privacy-guard: ${exempted.size} commit(s) had findings in their own diff or message that a \`commit <sha>\` allowlist line exempts`)
  }

  if (findings.length > 0) {
    if (findings.some((f) => f.rule === 'email')) out.log(EMAIL_HELP(privateTarget))
    if (privateTarget) return 1
    out.log(
      `privacy-guard: ${findings.length} finding(s) on what ${range} adds. This repository is public; ` +
        'remove the value, or describe it without naming it. Runbooks, handoffs and briefs belong in the private ops repository. ' +
        'The finding names the rule and the place, never the value, so the log does not repeat it; a file whose own name holds the value is shown by a hash of its path (the first 8 hex of the path\'s sha1).',
    )
    // A finding in a commit's own diff or message stays after a fix on the tip: history is
    // public too. Say the way out that needs no rewrite, with the full id it needs.
    if (stuck.size > 0) {
      out.log(
        `privacy-guard: ${stuck.size} commit(s) have a finding in their own diff or message, which a fix on the tip does not clear: ${[...stuck].join(' ')}. ` +
          'Before a push, rewrite the branch. Once pushed, force push is denied, so: for a real value, start a new branch from main with the final change and close this one, so the value stays off main. ' +
          'For a false positive, merge a pull request to main that adds `commit <full sha>` to the allowlist, then edit this pull request\'s title or body (or push) so the check runs against main\'s new tip; a rerun of the old job keeps its old base. The allowlist is read from the base, so no merge of main is needed. It exempts that commit\'s own diff and message only; the final tree is still read.',
      )
    }
    return 1
  }
  out.log(
    `privacy-guard: OK, read ${linesRead} added line(s) in ${filesRead.size} file(s), ${pathsRead} path(s) and ${messageCount} commit message(s) in ${range}, and each of ${commits.length} commit diff(s) on its own`,
  )
  return 0
}

// Is this file the one node was started on? Compare real paths of both sides: a symlinked
// path (the macOS temp dir is one) differs from the module's real URL, and under
// --preserve-symlinks-main the module URL is the link while argv[1] is not. Taking the
// script for an import would exit 0 having read nothing. When a path cannot be resolved,
// fall back to the file name: running when unsure is safe, silence is not.
const isMain = (() => {
  const started = process.argv[1]
  if (!started) return false
  const here = fileURLToPath(import.meta.url)
  try {
    return realpathSync(started) === realpathSync(here)
  } catch {
    return basename(started) === basename(here)
  }
})()
if (isMain) {
  let status
  try {
    status = run(process.argv.slice(2))
  } catch (error) {
    // Any throw is a tool problem, not a finding, and must not read as a pass.
    console.error(`privacy-guard: crashed, so nothing was checked: ${error.message}`)
    status = 2
  }
  process.exit(status)
}
