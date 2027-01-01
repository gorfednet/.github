// The review job's last step records each run's token counts (plan row 1.674). It reads a file that
// holds message content, and public repositories have public logs: only numbers and model names may
// leave it. A counting fault must not turn a review red, and an unread count is never printed as 0.
import '../scripts/lib/tempDir.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { reviewRunUsage } from '../ship-bot/lib/drafts.mjs'

const workflow = readFileSync(new URL('../.github/workflows/claude-review.yml', import.meta.url), 'utf8')
const step = workflow.split("- name: Record the review's token counts\n")[1]?.split('\n      - ')[0] ?? ''
const script = (step.split('run: |\n')[1] ?? '').split('\n').map((line) => line.replace(/^ {10}/, '')).join('\n')

const HEAD = 'a'.repeat(40)
const PLANTED = 'sk-ant-oat01-PLANTED-SECRET'
const init = { type: 'system', subtype: 'init', model: 'claude-opus-5-6' }
const chatter = { type: 'assistant', message: { content: [{ type: 'text', text: PLANTED }] } }
const result = (extra = {}) => ({
  type: 'result',
  subtype: 'success',
  num_turns: 7,
  total_cost_usd: 1.25,
  result: PLANTED,
  usage: { input_tokens: 10, cache_read_input_tokens: 2000, cache_creation_input_tokens: 300, output_tokens: 40 },
  ...extra,
})
const model = (input, read, write, output, usd) =>
  ({ inputTokens: input, cacheReadInputTokens: read, cacheCreationInputTokens: write, outputTokens: output, costUSD: usd })

/** Runs the step's own script. `body` is the file's text; null means no file. */
function run(body, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'usage-'))
  const file = join(dir, 'claude-execution-output.json')
  const summary = join(dir, 'summary')
  if (body !== null) writeFileSync(file, body)
  const child = spawnSync('bash', ['-eo', 'pipefail', '-c', script], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, EXECUTION_FILE: file, PR_NUMBER: '12', HEAD_SHA: HEAD, GITHUB_STEP_SUMMARY: summary, ...env },
  })
  const written = existsSync(summary) ? readFileSync(summary, 'utf8') : ''
  return { status: child.status, out: child.stdout + child.stderr, summary: written, lines: written.split('\n').filter(Boolean) }
}
const json = (...messages) => JSON.stringify(messages, null, 2)
const line = (name, counts) => `claude-review-usage pr=12 head=${HEAD} model=${name} ${counts}`

function assertUnread(got, reason) {
  assert.equal(got.status, 0, got.out)
  assert.deepEqual(got.lines, [`claude-review-usage unread: ${reason}`])
  assert.ok(got.out.includes(`::warning::claude-review-usage unread: ${reason}`), got.out)
  assert.doesNotMatch(got.out + got.summary, /input=|PLANTED/)
}

test('the step runs after a failed review, reads the review step’s file and takes values by env', () => {
  assert.ok(script.includes('claude-review-usage'), 'no script')
  assert.match(step, /if: \$\{\{ !cancelled\(\) && steps\.dup\.outputs\.skip != 'true' \}\}/)
  assert.match(step, /EXECUTION_FILE: \$\{\{ steps\.review\.outputs\.execution_file \}\}/)
  assert.match(workflow, /- name: Review\n(?: {8}.*\n)*? {8}id: review\n/)
  assert.doesNotMatch(script, /\$\{\{/)
})

test('a normal file gives one line, in the log and the summary, and no message content', () => {
  const got = run(json(init, chatter, result()))
  const want = line('claude-opus-5-6', 'input=10 cache_read=2000 cache_write=300 output=40 turns=7 cost_usd=1.2500 ok=1')
  assert.equal(got.status, 0, got.out)
  assert.deepEqual(got.lines, [want])
  assert.equal(got.out.trim(), want)
  assert.doesNotMatch(got.out + got.summary, /PLANTED/)
})

test('two models give a line each, from modelUsage', () => {
  const modelUsage = { 'claude-opus-5-6[1m]': model(1, 2, 3, 4, 0.5), 'claude-haiku-5-5': model(5, 6, 7, 8, 0.01) }
  const got = run(json(init, chatter, result({ modelUsage })))
  assert.equal(got.status, 0, got.out)
  assert.deepEqual(got.lines, [
    line('claude-opus-5-6[1m]', 'input=1 cache_read=2 cache_write=3 output=4 turns=7 cost_usd=0.5000 ok=1'),
    line('claude-haiku-5-5', 'input=5 cache_read=6 cache_write=7 output=8 turns=7 cost_usd=0.0100 ok=1'),
  ])
  assert.doesNotMatch(got.out + got.summary, /PLANTED/)
})

test('a count of zero that the file states is printed as zero', () => {
  const got = run(json(init, result({ modelUsage: { 'claude-m': model(0, 0, 0, 0, 0) } })))
  assert.deepEqual(got.lines, [line('claude-m', 'input=0 cache_read=0 cache_write=0 output=0 turns=7 cost_usd=0.0000 ok=1')])
})

test('no result entry is unread', () => assertUnread(run(json(init, chatter)), 'no result entry'))
test('no file is unread', () => assertUnread(run(null), 'the execution file cannot be read'))
test('a review step with no output is unread', () => assertUnread(run(null, { EXECUTION_FILE: '' }), 'the review step gave no execution file'))
// JSON.parse quotes the text it choked on, so its message must never be printed.
test('a file that is not JSON is unread and not echoed', () => assertUnread(run(PLANTED), 'the execution file is not JSON'))
test('a file that is not a list is unread', () => assertUnread(run('{}'), 'the execution file is not a list'))
test('a missing count is unread, never 0', () =>
  assertUnread(run(json(init, result({ usage: { input_tokens: 1 } }))), 'a count is missing or not a number'))
test('a count that is text is unread and not echoed', () =>
  assertUnread(run(json(init, result({ num_turns: PLANTED }))), 'a count is missing or not a number'))
test('a model name that is not one is unread and not echoed, with no half record', () => {
  for (const bad of [PLANTED, 'claude-x\n::error::x']) {
    const modelUsage = { 'claude-good': model(1, 2, 3, 4, 0.5), [bad]: model(1, 2, 3, 4, 0.5) }
    assertUnread(run(json(init, result({ modelUsage }))), 'a model name is missing or not one')
  }
})
test('a failed run is marked, so it is not averaged in as a review', () => {
  for (const extra of [{ is_error: true }, { subtype: 'error_max_turns' }]) {
    const got = run(json(init, result(extra)))
    assert.equal(got.status, 0, got.out)
    assert.ok(got.lines[0].endsWith(' ok=0'), got.out)
  }
})
test('a summary that cannot be written loses no line in the log', () => {
  const modelUsage = { 'claude-a': model(1, 2, 3, 4, 0.5), 'claude-b': model(5, 6, 7, 8, 0.01) }
  const got = run(json(init, result({ modelUsage })), { GITHUB_STEP_SUMMARY: '/nonexistent/summary' })
  assert.equal(got.status, 0, got.out)
  assert.equal(got.out.match(/^claude-review-usage pr=12 /gm)?.length, 2, got.out)
  assert.match(got.out, /::warning::claude-review-usage: the step summary could not be written/)
  assert.doesNotMatch(got.out, /unread/)
})
test('a script that cannot run warns and leaves the step green', () => {
  const got = spawnSync('/bin/bash', ['-eo', 'pipefail', '-c', script], { encoding: 'utf8', env: { PATH: '/nonexistent' } })
  assert.equal(got.status, 0, got.stderr)
  assert.ok(got.stdout.includes('::warning::claude-review-usage unread: the counting script failed'), got.stdout)
})

// The writer and the reader of the line, held together (plan row 1.797): a changed field would make every ask count again.
test('ship-bot reads what the step prints: a run that never reached the model, and one that did', () => {
  const none = { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 }
  // The shape of the three failed runs of 1 January 2027: is_error under subtype success, one turn, no token.
  const never = run(json(init, result({ is_error: true, num_turns: 1, total_cost_usd: 0, usage: none, modelUsage: {} })))
  assert.deepEqual(reviewRunUsage(never.out), { pr: 12, head: HEAD, ran: false }, never.out)
  assert.deepEqual(reviewRunUsage(run(json(init, result({ is_error: true }))).out), { pr: 12, head: HEAD, ran: true })
  assert.equal(reviewRunUsage(run(null).out), null)
})
