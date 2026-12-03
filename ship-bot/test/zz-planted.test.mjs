import test from 'node:test'
import assert from 'node:assert/strict'
test('planted failure (row 1.217 watch-it-fail, reverted next commit)', () => assert.fail('planted'))
