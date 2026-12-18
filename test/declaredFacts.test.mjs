/** Backlog assess-1112-c5: a declared fleet fact has one source; the registry checker and the registration tool agree. */
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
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

  it('no fleet script types its own copy of either list', () => {
    for (const file of ['check-fleet.mjs', 'register-repo.mjs']) {
      const src = readFileSync(new URL(`../scripts/${file}`, import.meta.url), 'utf8')
      assert.ok(!src.includes("'react-spa-plus-api'"), `${file} types its own archetype list`)
      assert.ok(!src.includes("'static-marketing'"), `${file} types its own monitor-class list`)
    }
  })
})
