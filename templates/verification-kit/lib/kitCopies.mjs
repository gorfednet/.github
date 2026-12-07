/**
 * Served copies of kit files (plan row 1.216a).
 *
 * A static site can't serve `verification-kit/assets/...`, so a project lists the kit files it
 * needs served in `kit-copies.json`, at the project root beside the kit directory:
 *
 *   { "copies": [ { "from": "assets/ai-use-item/ai-use-item.css", "to": "public/ai-use-item.css" } ] }
 *
 * `refresh-kit` writes each `to` from its `from`. `check-kit-drift` compares them. Both fail closed:
 * a file that doesn't parse, an entry that names nothing, a `from` the kit doesn't ship, a `to` that
 * escapes the project or lands inside the kit, a copy that is missing and a copy that differs are all
 * errors. A list that certifies nothing is an error too.
 */
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'

export const KIT_COPIES_FILE = 'kit-copies.json'

const hash = (path) => createHash('sha256').update(readFileSync(path)).digest('hex')

function cleanRelative(value, what) {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${KIT_COPIES_FILE}: ${what} must be a non-empty string`)
  if (isAbsolute(value) || /^[a-zA-Z]:/.test(value) || value.includes('\\')) throw new Error(`${KIT_COPIES_FILE}: ${what} "${value}" must be a relative path with forward slashes`)
  const clean = normalize(value).split(sep).join('/')
  if (clean.split('/').includes('.git')) throw new Error(`${KIT_COPIES_FILE}: ${what} "${value}" names a .git path`)
  if (clean === '..' || clean.startsWith('../') || clean === '.' || clean.endsWith('/')) throw new Error(`${KIT_COPIES_FILE}: ${what} "${value}" must name a file inside the project`)
  return clean
}

/** A write follows a symlink, so a `to` that is one, or sits under one, could land outside the project. */
function refuseSymlinks(root, to, index) {
  let path = root
  for (const part of to.split('/')) {
    path = join(path, part)
    let stat
    try { stat = lstatSync(path) } catch { return }
    if (stat.isSymbolicLink()) throw new Error(`${KIT_COPIES_FILE}: copies[${index}].to "${to}" goes through a symlink (${part})`)
  }
}

/**
 * Read the list that sits beside the kit. Returns null when the project has none, the validated copies
 * otherwise (an empty array with an `optOut` reason when the site declares it has no AI Use item), and
 * throws on anything it can't trust.
 *
 * An opt-out is `{ "optOut": "why" }` and nothing else. `refresh-kit` writes it the first time a kit that
 * ships the item lands in a project with no list, so a refresh never leaves a consumer red. A site that
 * adopts the item replaces it with its copies in the same pull request.
 */
export function readKitCopies(kit, manifestFiles) {
  const file = join(kit, '..', KIT_COPIES_FILE)
  if (!existsSync(file)) return null
  let spec
  try { spec = JSON.parse(readFileSync(file, 'utf8')) } catch (error) {
    throw new Error(`${KIT_COPIES_FILE} is not valid JSON (${error.message})`)
  }
  if (spec && typeof spec === 'object' && 'optOut' in spec) {
    if (typeof spec.optOut !== 'string' || spec.optOut.trim() === '') throw new Error(`${KIT_COPIES_FILE}: "optOut" must be a non-empty reason`)
    if ('copies' in spec) throw new Error(`${KIT_COPIES_FILE}: lists copies and opts out. Keep one`)
    return Object.assign([], { optOut: spec.optOut })
  }
  if (!spec || typeof spec !== 'object' || !Array.isArray(spec.copies)) throw new Error(`${KIT_COPIES_FILE} needs a "copies" array`)
  if (spec.copies.length === 0) throw new Error(`${KIT_COPIES_FILE} lists no copies, so it certifies nothing. Delete the file or list one`)
  const kitDir = resolve(kit)
  const seen = new Set()
  return spec.copies.map((entry, index) => {
    if (!entry || typeof entry !== 'object') throw new Error(`${KIT_COPIES_FILE}: copies[${index}] must be an object with "from" and "to"`)
    const from = cleanRelative(entry.from, `copies[${index}].from`)
    const to = cleanRelative(entry.to, `copies[${index}].to`)
    if (manifestFiles && !(from in manifestFiles)) throw new Error(`${KIT_COPIES_FILE}: copies[${index}].from "${from}" is not a file the kit ships`)
    const target = resolve(kit, '..', to)
    const rel = relative(kitDir, target)
    if (rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) throw new Error(`${KIT_COPIES_FILE}: copies[${index}].to "${to}" is inside the kit, which a refresh overwrites`)
    if (seen.has(to)) throw new Error(`${KIT_COPIES_FILE}: "${to}" is listed twice`)
    seen.add(to)
    refuseSymlinks(resolve(kit, '..'), to, index)
    return { from, to, source: join(kit, from), target }
  })
}

/** Problems with the copies already on disk: a missing source, a missing copy, a copy that differs. */
export function checkKitCopies(kit, manifestFiles) {
  const copies = readKitCopies(kit, manifestFiles)
  if (copies === null) return { listed: 0, problems: [] }
  const problems = []
  if (copies.optOut !== undefined) {
    // An opt-out is a claim that the site has no AI Use item. A footer-align config that selects the item says otherwise.
    for (const config of [join(kit, '..', 'footer-align.json'), join(kit, 'footer-align.json')]) {
      if (existsSync(config) && readFileSync(config, 'utf8').includes('data-ai-use-item')) {
        problems.push(`  opted out     ${KIT_COPIES_FILE} says no AI Use item, but ${relative(join(kit, '..'), config)} measures [data-ai-use-item]`)
      }
    }
  }
  for (const { from, to, source, target } of copies) {
    if (!existsSync(source)) problems.push(`  missing       ${kit}/${from} (the source of ${to})`)
    else if (!existsSync(target)) problems.push(`  missing       ${to} (copy of ${kit}/${from})`)
    else if (hash(source) !== hash(target)) problems.push(`  differs here  ${to} (copy of ${kit}/${from})`)
  }
  return { listed: copies.length, problems, optOut: copies.optOut }
}

/** The first refresh of a kit that ships the item into a project with no list: write the explicit opt-out. */
export function writeDefaultOptOut(kit) {
  const file = join(kit, '..', KIT_COPIES_FILE)
  if (existsSync(file)) return false
  writeFileSync(file, `${JSON.stringify({ optOut: 'No AI Use item on this site yet. Replace this with the copies list when the site adopts it.' }, null, 2)}\n`)
  return true
}

/** Write each copy from its source. Run after the kit files are written. */
export function writeKitCopies(kit, manifestFiles) {
  const copies = readKitCopies(kit, manifestFiles)
  if (copies === null) return []
  for (const { source, target, from } of copies) {
    if (!existsSync(source)) throw new Error(`${KIT_COPIES_FILE}: ${kit}/${from} was not written, so it can't be copied`)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, readFileSync(source))
  }
  return copies
}
