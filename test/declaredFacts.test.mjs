/** Backlog assess-1112-c5: a declared fleet fact has one source; the registry checker and the registration tool agree. */
import { strict as assert } from 'node:assert'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'

import { ARCHETYPES } from '../scripts/lib/fleetFacts.mjs'
import { MONITOR_CLASSES } from '../scripts/monitor-class.mjs'
import { MONITOR_CLASS_NAMES, ARCHETYPES as REGISTER_ARCHETYPES, resolveOptions } from '../scripts/register-repo.mjs'

describe('declared fleet facts', () => {
  it('register-repo reads the archetypes and monitor classes the checker reads', () => {
    assert.deepEqual([...REGISTER_ARCHETYPES], [...ARCHETYPES])
    assert.deepEqual(MONITOR_CLASS_NAMES, Object.keys(MONITOR_CLASSES))
  })

  it('register-repo refuses an archetype outside the shared list and names the shared list', () => {
    const { problems } = resolveOptions({ slug: 'gorfednet/x', archetype: 'not-one', monitorClass: 'tool' })
    assert.ok(problems.some((p) => p.includes('--archetype') && ARCHETYPES.every((a) => p.includes(a))))
  })

  it('register-repo names the shared monitor classes in its refusal', () => {
    const { problems } = resolveOptions({ slug: 'gorfednet/x', archetype: 'tool', monitorClass: 'nope' })
    assert.ok(problems.some((p) => p.includes('--monitor-class') && Object.keys(MONITOR_CLASSES).every((c) => p.includes(c))))
  })

  it('no script outside the home of a list types a member of it, in any quote style', () => {
    const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith('.mjs') ? [join(dir, e.name)] : []))
    const scripts = fileURLToPath(new URL('../scripts/', import.meta.url))
    const homes = { 'react-spa-plus-api': 'fleetFacts.mjs', 'static-marketing': 'monitor-class.mjs' }
    for (const file of walk(scripts)) {
      const src = readFileSync(file, 'utf8')
      for (const [member, home] of Object.entries(homes)) {
        if (file.endsWith(home)) continue
        assert.ok(!new RegExp(`['"\`]${member}['"\`]`).test(src), `${file} types its own copy of a list that lives in ${home}`)
      }
    }
  })
})
