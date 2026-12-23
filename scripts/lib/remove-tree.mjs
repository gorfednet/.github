// Removes a folder this process made, by the path it got back (plan row 1.668). Never give it a pattern or a shared folder.
import { chmodSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

/** Opens every folder under `dir` to its owner. A symlink is not a folder here, so nothing outside is touched. */
function unlock(dir) {
  try {
    chmodSync(dir, 0o700)
    for (const entry of readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) unlock(join(dir, entry.name))
  } catch {
    // The second removal says what is still wrong.
  }
}

/** Removes `dir` and all under it, a folder a test left locked included. Never throws: returns what went wrong, or null. */
export function removeTree(dir) {
  const rm = () => rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  try {
    rm()
    return null
  } catch {
    unlock(dir)
  }
  try {
    rm()
    return null
  } catch (cause) {
    return cause.message
  }
}
