// Plan row 1.322: scripts/claude-hooks/start-session-gate.py, the PreToolUse hook that runs the row gate on a
// start_session prompt. The real gate reads private plan rows, so these cases use a stand-in gate that follows the
// real one's contract: exit 0 to start, exit 65 with one `row-gate: ...` line on stderr to refuse.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, realpathSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const HOOK = join(here, '..', 'scripts', 'claude-hooks', 'start-session-gate.py');
const top = realpathSync(mkdtempSync(join(tmpdir(), 'startgate-')));
const START = 'mcp__ccd_session_mgmt__start_session';
const LANDED_LINE = 'plan row 1.9 has landed: not starting a session on finished or held work. Pass --allow-done if this start is meant.';

// The stand-in gate: the brief's text picks the outcome. It also records the brief's file name and text.
const FAKE = `
import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
const t = readFileSync(process.argv[2], 'utf8');
if (process.env.FAKE_GATE_LOG) writeFileSync(process.env.FAKE_GATE_LOG, basename(process.argv[2]) + '\\n' + t);
if (t.includes('plan row 1.9')) { console.error('row-gate: warning: row 1.2 is parked'); console.error('row-gate: ${LANDED_LINE}'); process.exit(65); }
if (t.includes('plan row 1.7')) { console.error('row-gate: plan rows unreadable (x). Pass --allow-done to start anyway.'); process.exit(65); }
if (t.includes('plan row 1.6')) process.exit(65);
if (t.includes('plan row 1.5')) { console.error('boom'); process.exit(1); }
process.exit(0);
`;
const realDir = join(top, 'real');
mkdirSync(realDir);
writeFileSync(join(realDir, 'row-gate'), FAKE);
writeFileSync(join(realDir, 'desk-start'), '#!/bin/sh\n');
const binDir = join(top, 'bin');
mkdirSync(binDir);
const LINK = join(binDir, 'desk-start');
symlinkSync(join(realDir, 'desk-start'), LINK);

const PY = spawnSync('sh', ['-c', 'command -v python3'], { encoding: 'utf8' }).stdout.trim(); // absolute: a test empties PATH
const BASE_ENV = { PATH: process.env.PATH, HOME: join(top, 'home') };
function spawnHook(input, env = {}) {
  const r = spawnSync(PY, ['-I', HOOK], { input, encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL', env: Object.fromEntries(Object.entries({ ...BASE_ENV, ...env }).filter(([, v]) => v !== undefined)) });
  assert.ok(!r.error, `the hook did not finish: ${r.error?.message}`);
  return r;
}
const call = (tool_name, tool_input, env = { START_SESSION_GATE_LINK: LINK }) => spawnHook(JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's', tool_name, tool_input }), env);
const brief = (row, extra = '') => `# Brief: plan row ${row}: do the thing\n\nWhy: x\n${extra}`;
const passes = (r, label = '') => assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', ''], `expected to pass in silence ${label}`);

test("a start for a landed row is refused with the gate's own line", () => {
  const r = call(START, { prompt: brief('1.9'), cwd: '/x' });
  assert.equal(r.status, 2, r.stderr);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /^start-session-gate \(plan row 1\.322\) refused this start: /);
  assert.ok(r.stderr.includes(LANDED_LINE), "the gate's line is in the refusal");
  assert.ok(!r.stderr.includes('warning'), 'the refusal is the last line, not the warning before it');
  assert.match(r.stderr, /--allow-done/);
});

test('a bare start_session tool name is read, and a Row: line or marker names the row', () => {
  assert.equal(call('start_session', { prompt: 'Row: plan row 1.9\nwork' }).status, 0, 'a Row: line must carry an id first');
  assert.equal(call('start_session', { prompt: 'Row: 1.9\nplan row 1.9' }).status, 2);
  assert.equal(call('start_session', { prompt: '<!-- queue-refresh-row: 1.9 -->\nplan row 1.9' }).status, 2);
});

test('a brief with CRLF or Unicode line ends is still gated', () => {
  assert.equal(call(START, { prompt: '<!-- queue-refresh-row: 1.9 -->\r\nplan row 1.9\r\n' }).status, 2, 'crlf marker');
  assert.equal(call(START, { prompt: 'intro\r# Brief: plan row 1.9' }).status, 2, 'bare cr before the title');
  assert.equal(call(START, { prompt: 'intro\u2028# Brief: plan row 1.9' }).status, 2, 'line separator');
});

test('an open row starts', () => passes(call(START, { prompt: brief('1.8') })));

test('everyday starts with no brief pass, and the gate is not run', () => {
  const log = join(top, 'ran.txt');
  for (const prompt of ['fix the typo in README', 'Look at plan row 1.9 and tell me what it says', '', 'see 1.9']) {
    passes(call(START, { prompt }, { START_SESSION_GATE_LINK: LINK, FAKE_GATE_LOG: log }), prompt);
  }
  passes(call(START, { cwd: '/x' }), 'no prompt field');
  passes(call(START, { prompt: 42 }), 'a prompt that is not a string');
  assert.ok(!existsSync(log), 'the gate never ran');
});

test('other tools and other events pass', () => {
  passes(call('Bash', { prompt: brief('1.9') }));
  passes(call('send_message', { prompt: brief('1.9') }));
  passes(spawnHook(JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: START, tool_input: { prompt: brief('1.9') } }), { START_SESSION_GATE_LINK: LINK }));
});

test('the gate runs on a file with a neutral name, holding the whole prompt', () => {
  const log = join(top, 'name.txt');
  const text = brief('1.8', 'second line\n');
  passes(call(START, { prompt: text }, { START_SESSION_GATE_LINK: LINK, FAKE_GATE_LOG: log }));
  const [name, ...rest] = readFileSync(log, 'utf8').split('\n');
  assert.match(name, /^prompt-[\w-]+\.md$/, 'a name no plan row carries');
  assert.equal(rest.join('\n'), text);
});

test('the gate is the sibling of the real script behind the desk-start link', () => {
  const lone = join(top, 'lone');
  mkdirSync(lone);
  writeFileSync(join(lone, 'desk-start'), '');
  const link2 = join(binDir, 'desk-start-lone');
  symlinkSync(join(lone, 'desk-start'), link2);
  passes(call(START, { prompt: brief('1.9') }, { START_SESSION_GATE_LINK: link2 }), 'no row-gate beside the script');
  assert.equal(call(START, { prompt: brief('1.9') }, { START_SESSION_GATE_LINK: LINK }).status, 2);
});

test('a missing gate or link fails open', () => {
  passes(call(START, { prompt: brief('1.9') }, { START_SESSION_GATE_LINK: join(top, 'nowhere', 'desk-start') }), 'no link');
  passes(call(START, { prompt: brief('1.9') }, { START_SESSION_GATE_BIN: join(top, 'nope') }), 'bad override');
});

test('a gate that fails some other way fails open, and so does a refusal with no line', () => {
  passes(call(START, { prompt: brief('1.5') }), 'exit 1');
  passes(call(START, { prompt: brief('1.6') }), 'exit 65 with no line');
});

test("the gate's own fail-closed line (plan rows unreadable) is relayed, not hidden", () => {
  const r = call(START, { prompt: brief('1.7') });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /plan rows unreadable/);
});

test('a missing node fails open', () => {
  passes(call(START, { prompt: brief('1.9') }, { START_SESSION_GATE_LINK: LINK, PATH: '/nonexistent' }));
});

test('bad input passes', () => {
  passes(spawnHook('', {}));
  passes(spawnHook('not json', {}));
  passes(spawnHook('[]', {}));
});
