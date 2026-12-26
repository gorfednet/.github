// desk-reminders.py (UserPromptSubmit, SessionStart): in the Desk session only, prints the owner's open
// checklist items as additional context. It never blocks and always exits 0.
import '../scripts/lib/tempDir.mjs'
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const HOOK = join(here, '..', 'scripts', 'claude-hooks', 'desk-reminders.py');

// `dir` reuses one folder (and so one printed-items record) across calls; each call without it starts fresh.
function run({ input, sessionId = 'desk-1', checklist, raw, event = 'UserPromptSubmit', dir = mkdtempSync(join(tmpdir(), 'deskreminders-')) }) {
  const sessionFile = join(dir, 'desk-session.json');
  const checklistFile = join(dir, 'checklist.md');
  if (sessionId !== null) writeFileSync(sessionFile, JSON.stringify({ session: sessionId, pid: 1 }));
  if (checklist !== undefined) writeFileSync(checklistFile, checklist);
  const r = spawnSync('python3', ['-I', HOOK], {
    input: raw ?? JSON.stringify(input ?? { hook_event_name: event, session_id: 'desk-1' }),
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      DESK_SESSION_FILE: sessionFile,
      DESK_CHECKLIST_FILE: checklistFile,
      DESK_REMINDERS_STATE_FILE: join(dir, 'desk-reminders-last.json'),
    },
  });
  assert.equal(r.status, 0);
  let ctx = null;
  if (r.stdout) ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  return { r, ctx };
}

const list = (n) => Array.from({ length: n }, (_, i) => `- [ ] item ${i + 1}`).join('\n');
const doc = (you) => `# Fleet checklist\n\nYOU:\n${you}\n\nDONE: - [ ] not mine\n`;

test('matching session prints the open lines only, under the header', () => {
  const { r, ctx } = run({ checklist: doc('- [ ] one\n- [x] two\n- [ ] three') });
  assert.equal(r.status, 0);
  assert.equal(ctx, 'Owner open items (open the reply with these):\n- [ ] one\n- [ ] three');
});

test('SessionStart prints too, and names its event', () => {
  const { r } = run({ input: { hook_event_name: 'SessionStart', session_id: 'desk-1' }, checklist: doc('- [ ] one') });
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.hookEventName, 'SessionStart');
});

test('a non-matching session prints nothing', () => {
  const { r } = run({ input: { hook_event_name: 'UserPromptSubmit', session_id: 'other' }, checklist: doc('- [ ] one') });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});

test('a missing session file or checklist prints nothing', () => {
  assert.equal(run({ sessionId: null, checklist: doc('- [ ] one') }).r.stdout, '');
  const none = run({});
  assert.equal(none.r.status, 0);
  assert.equal(none.r.stdout, '');
});

test('an empty list, only ticked lines, or no YOU section prints nothing', () => {
  for (const checklist of ['', doc('- [x] done'), '# x\n\nIN FLIGHT:\n- [ ] not his\n']) {
    const { r } = run({ checklist });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  }
});

test('items stop at the first blank line', () => {
  const { ctx } = run({ checklist: 'YOU:\n- [ ] a\n\n- [ ] b\n' });
  assert.ok(ctx.endsWith('- [ ] a'));
});

test('12 open items truncate to the first 8, in file order, then a count line', () => {
  const { ctx } = run({ checklist: doc(list(12)) });
  const lines = ctx.split('\n');
  assert.equal(lines.length, 10);
  assert.equal(lines[1], '- [ ] item 1');
  assert.equal(lines[8], '- [ ] item 8');
  assert.equal(lines[9], '+4 more in the checklist');
});

test('exactly 8 items print with no count line', () => {
  const { ctx } = run({ checklist: doc(list(8)) });
  assert.equal(ctx.split('\n').length, 9);
  assert.ok(!ctx.includes('more in the checklist'));
});

test('a 500-character line is cut to 300 and ends with an ellipsis', () => {
  const { ctx } = run({ checklist: doc('- [ ] ' + 'x'.repeat(494)) });
  const line = ctx.split('\n')[1];
  assert.equal(line.length, 300);
  assert.ok(line.endsWith('\u2026'));
});

test('a 300-character line is not cut', () => {
  const { ctx } = run({ checklist: doc('- [ ] ' + 'x'.repeat(294)) });
  const line = ctx.split('\n')[1];
  assert.equal(line.length, 300);
  assert.ok(!line.endsWith('\u2026'));
});

test('an indented "- [ ]" line is not printed', () => {
  const { ctx } = run({ checklist: doc('- [ ] one\n  - [ ] nested') });
  assert.ok(!ctx.includes('nested'));
});

test('an event other than UserPromptSubmit or SessionStart prints nothing', () => {
  const { r } = run({ input: { hook_event_name: 'Stop', session_id: 'desk-1' }, checklist: doc('- [ ] one') });
  assert.equal(r.stdout, '');
});

test('malformed input exits 0 silently', () => {
  for (const raw of ['not json', '', '[]', '{"session_id":5}']) {
    const { r } = run({ raw, checklist: doc('- [ ] one') });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  }
});

// Plan row 1.471, cut 7: print only when the open items changed since the last print in this session.
const prompt = (session_id = 'desk-1') => ({ hook_event_name: 'UserPromptSubmit', session_id });

test('unchanged items print once, then nothing on the next prompt', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deskreminders-'));
  const checklist = doc('- [ ] one\n- [ ] two');
  assert.ok(run({ dir, checklist }).ctx);
  const again = run({ dir, checklist });
  assert.equal(again.r.status, 0);
  assert.equal(again.r.stdout, '');
  assert.equal(run({ dir, checklist }).r.stdout, '');
});

test('one changed item prints the whole list again', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deskreminders-'));
  run({ dir, checklist: doc('- [ ] one\n- [ ] two') });
  const { ctx } = run({ dir, checklist: doc('- [ ] one\n- [ ] two, now due today') });
  assert.equal(ctx, 'Owner open items (open the reply with these):\n- [ ] one\n- [ ] two, now due today');
});

test('a new Desk session prints the unchanged list', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deskreminders-'));
  const checklist = doc('- [ ] one');
  run({ dir, checklist });
  assert.equal(run({ dir, checklist }).r.stdout, '');
  const { ctx } = run({ dir, checklist, sessionId: 'desk-2', input: prompt('desk-2') });
  assert.equal(ctx, 'Owner open items (open the reply with these):\n- [ ] one');
});

test('SessionStart prints even when the list is unchanged, and the next prompt stays quiet', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deskreminders-'));
  const checklist = doc('- [ ] one');
  run({ dir, checklist });
  const start = run({ dir, checklist, input: { hook_event_name: 'SessionStart', session_id: 'desk-1' } });
  assert.ok(start.ctx);
  assert.equal(run({ dir, checklist }).r.stdout, '');
});

test('items that close and open again print again', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deskreminders-'));
  run({ dir, checklist: doc('- [ ] one') });
  assert.equal(run({ dir, checklist: doc('- [x] one') }).r.stdout, '');
  assert.ok(run({ dir, checklist: doc('- [ ] one') }).ctx);
});

test('an unreadable record prints, and a non-Desk session never touches it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deskreminders-'));
  writeFileSync(join(dir, 'desk-reminders-last.json'), 'not json');
  const checklist = doc('- [ ] one');
  assert.ok(run({ dir, checklist }).ctx);
  assert.equal(run({ dir, checklist, input: prompt('other') }).r.stdout, '');
  assert.equal(run({ dir, checklist }).r.stdout, '');
});

test('a record that cannot be written leaves no temp file behind, and still prints', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deskreminders-'));
  mkdirSync(join(dir, 'desk-reminders-last.json'));
  const { ctx } = run({ dir, checklist: doc('- [ ] one') });
  assert.ok(ctx);
  assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith('.tmp')), []);
});
