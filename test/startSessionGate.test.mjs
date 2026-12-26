// Plan rows 1.322 and 1.424: scripts/claude-hooks/start-session-gate.py, the PreToolUse hook that checks a start_session
// brief's tier with brief-tier (fail closed), then runs the row gate on it (fail open). Both helpers are private, so these
// cases use stand-ins that follow the real contracts: exit 0 to start, exit 65 with a `row-gate: ...` or
// `brief-tier: <file>: ...` line on stderr to refuse. The stand-in tier keeps brief-tier's three refusals by marker.
import '../scripts/lib/tempDir.mjs'
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, realpathSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const HOOK = process.env.START_SESSION_GATE_HOOK_UNDER_TEST || join(here, '..', 'scripts', 'claude-hooks', 'start-session-gate.py'); // the override runs the suite on an old copy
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
// The stand-in brief-tier: argv is <file> --model <m>. It records argv and the brief, then applies brief-tier's rules
// on plain markers: a `Work:` value off the list refuses; sweep (a `Work: sweep` line, or a `# Resume ... PRs` title with no
// Work: line) refuses above Sonnet; a start above Sonnet with no Work: line refuses. TIER-BOOM exits 1, TIER-MUTE 65 alone.
const FAKE_TIER = `
import { readFileSync, writeFileSync } from 'node:fs';
const [file, flag, model] = process.argv.slice(2);
const t = readFileSync(file, 'utf8');
if (process.env.FAKE_TIER_LOG) writeFileSync(process.env.FAKE_TIER_LOG, JSON.stringify({ flag, model, text: t }));
if (t.includes('TIER-BOOM')) process.exit(1);
if (t.includes('TIER-MUTE')) process.exit(65);
if (t.includes('TIER-HANG')) setTimeout(() => {}, 60_000);
else {
  const cheap = /sonnet|haiku/i.test(model ?? '');
  const work = /^Work[ \\t]*:[ \\t]*(.*)$/im.exec(t)?.[1]?.trim().toLowerCase().split(/\\s/)[0];
  const sweep = work === 'sweep' || (work === undefined && /^#\\s*(?:Brief:\\s*)?resume\\b.*\\bPRs\\b/im.test(t));
  const no = (why) => { console.error('brief-tier: ' + file + ': ' + why); process.exit(65); };
  if (work !== undefined && !['sweep', 'build', 'control-plane'].includes(work)) no('the Work: line names no known kind.');
  if (sweep && !cheap) no('sweep work starts on Sonnet or Haiku, never ' + (model || 'an unnamed model') + '.');
  if (work === undefined && !cheap) no('a brief that starts on ' + model + ' needs a Work: line.');
  process.exit(0);
}
`;
const realDir = join(top, 'real');
mkdirSync(realDir);
writeFileSync(join(realDir, 'row-gate'), FAKE);
writeFileSync(join(realDir, 'brief-tier'), FAKE_TIER);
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
// A row brief that passes the tier: Model and Work lines on a cheap model. The row tests below exercise the row gate.
const brief = (row, extra = '') => `# Brief: plan row ${row}: do the thing\n\nModel: sonnet\nWork: build\nWhy: x\n${extra}`;
const SWEEP = '# Brief: resume the paused PRs\n\nModel: opus\nSteps: rerun the checks and label.\n';
const refusedBy = (r, row, re) => {
  assert.equal(r.status, 2, `expected a refusal: ${r.stderr}`);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, new RegExp(`^start-session-gate \\(plan row ${row.replace('.', '\\.')}\\) refused this start: `));
  if (re) assert.match(r.stderr, re);
};
// A transcript whose newest assistant entry ran on `model`.
const transcript = (model) => {
  const p = join(top, `t-${model.replace(/\W/g, '')}.jsonl`);
  writeFileSync(p, [
    { type: 'user', message: { role: 'user', content: 'go' } },
    { type: 'assistant', message: { model: 'claude-haiku-5-5', content: [] } },
    { type: 'assistant', message: { model, content: [] } },
    { type: 'assistant', message: { model: '<synthetic>', content: [] } },
    { type: 'user', message: { role: 'user', content: 'assistant' } },
  ].map((e) => JSON.stringify(e)).join('\n') + '\n');
  return p;
};
const callT = (tool_input, transcript_path, env = { START_SESSION_GATE_LINK: LINK }) =>
  spawnHook(JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's', transcript_path, tool_name: START, tool_input }), env);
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
  refusedBy(call('start_session', { prompt: 'Row: 1.9\nWork: build\nplan row 1.9' }), '1.322');
  refusedBy(call('start_session', { prompt: '<!-- queue-refresh-row: 1.9 -->\nWork: build\nplan row 1.9' }), '1.322');
});

test('a brief with CRLF or Unicode line ends is still gated', () => {
  refusedBy(call(START, { prompt: '<!-- queue-refresh-row: 1.9 -->\r\nWork: build\r\nplan row 1.9\r\n' }), '1.322', /landed/);
  refusedBy(call(START, { prompt: 'Work: build\rintro\r# Brief: plan row 1.9' }), '1.322', /landed/);
  refusedBy(call(START, { prompt: 'Work: build\u2028intro\u2028# Brief: plan row 1.9' }), '1.322', /landed/);
});

test('an open row starts', () => passes(call(START, { prompt: brief('1.8') })));

test('everyday starts with no brief pass on Opus, and neither check runs', () => {
  const log = join(top, 'ran.txt');
  const tlog = join(top, 'tier-ran.txt');
  const everyday = [
    'fix the typo in README', 'Look at plan row 1.9 and tell me what it says', '', 'see 1.9',
    'resume the paused PRs in the docs repo', // a sweep in prose with no brief shape: not covered, listed in the README
    'run this:\n```sh\n# install\nnpm ci\n```\nthen report', '## Next\n- [ ] merge', ' # indented', '#hashtag',
    'The model: line is wrong', 'Homework: none',
  ];
  for (const prompt of everyday) {
    passes(callT({ prompt, model: 'opus' }, transcript('claude-opus-5-5'), { START_SESSION_GATE_LINK: LINK, FAKE_GATE_LOG: log, FAKE_TIER_LOG: tlog }), JSON.stringify(prompt));
  }
  passes(call(START, { cwd: '/x' }), 'no prompt field');
  passes(call(START, { prompt: 42 }), 'a prompt that is not a string');
  passes(call(START, 'a string input'), 'a tool_input that is not an object');
  assert.ok(!existsSync(log), 'the gate never ran');
  assert.ok(!existsSync(tlog), 'the tier check never ran');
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
  writeFileSync(join(lone, 'brief-tier'), FAKE_TIER);
  const link2 = join(binDir, 'desk-start-lone');
  symlinkSync(join(lone, 'desk-start'), link2);
  passes(call(START, { prompt: brief('1.9') }, { START_SESSION_GATE_LINK: link2 }), 'no row-gate beside the script');
  refusedBy(call(START, { prompt: brief('1.9') }, { START_SESSION_GATE_LINK: LINK }), '1.322');
});

test('a missing row gate fails open', () => {
  passes(call(START, { prompt: brief('1.9') }, { START_SESSION_GATE_LINK: LINK, START_SESSION_GATE_BIN: join(top, 'nope') }), 'bad override');
});

test('a missing brief-tier or link fails closed for a brief, and everyday prompts still pass', () => {
  const bare = join(top, 'bare');
  mkdirSync(bare);
  writeFileSync(join(bare, 'desk-start'), '');
  writeFileSync(join(bare, 'row-gate'), FAKE);
  const link3 = join(binDir, 'desk-start-bare');
  symlinkSync(join(bare, 'desk-start'), link3);
  refusedBy(call(START, { prompt: brief('1.8') }, { START_SESSION_GATE_LINK: link3 }), '1.424', /brief-tier is missing.*fails closed/);
  refusedBy(call(START, { prompt: brief('1.8') }, { START_SESSION_GATE_LINK: join(top, 'nowhere', 'desk-start') }), '1.424', /brief-tier is missing/);
  refusedBy(call(START, { prompt: brief('1.8') }, { START_SESSION_GATE_LINK: LINK, START_SESSION_TIER_BIN: join(top, 'nope') }), '1.424', /brief-tier is missing/);
  passes(call(START, { prompt: 'fix the typo' }, { START_SESSION_GATE_LINK: link3 }), 'everyday, no brief-tier');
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

test('a missing node fails closed for a brief, and everyday prompts still pass', () => {
  refusedBy(call(START, { prompt: brief('1.8') }, { START_SESSION_GATE_LINK: LINK, PATH: '/nonexistent' }), '1.424', /node is missing/);
  passes(call(START, { prompt: 'fix the typo' }, { START_SESSION_GATE_LINK: LINK, PATH: '/nonexistent' }));
});

// Plan row 1.424: the tier check.
test('a sweep brief on Opus is refused with brief-tier\'s own line, and the row gate is not run', () => {
  const log = join(top, 'sweep-gate.txt');
  for (const [input, tp, label] of [
    [{ prompt: SWEEP, model: 'opus' }, undefined, 'model field opus'],
    [{ prompt: SWEEP, model: 'claude-opus-5-5' }, undefined, 'a full model id'],
    [{ prompt: SWEEP, model: 'fable' }, undefined, 'fable'],
    [{ prompt: SWEEP }, transcript('claude-opus-5-5'), 'no model field: the Opus caller is inherited'],
    [{ prompt: SWEEP.replace('Model: opus', 'Model: sonnet') }, transcript('claude-opus-5-5'), 'a Sonnet Model: line does not help an Opus start'],
    [{ prompt: SWEEP }, undefined, 'no model field and no transcript: unread'],
    [{ prompt: SWEEP }, join(top, 'missing.jsonl'), 'an unreadable transcript'],
    [{ prompt: SWEEP, model: '' }, undefined, 'an empty model field'],
    [{ prompt: 'Work: sweep\nrerun the cancelled reviews', model: 'opus' }, undefined, 'a Work: sweep line with no title'],
    [{ prompt: '\ufeff# Resume the paused PRs\nModel: opus', model: 'opus' }, undefined, 'a byte-order mark'],
    [{ prompt: 'intro\u2028# Resume the paused PRs', model: 'opus' }, undefined, 'a title after a line separator'],
  ]) {
    const r = callT(input, tp, { START_SESSION_GATE_LINK: LINK, FAKE_GATE_LOG: log });
    refusedBy(r, '1.424', /sweep work starts on Sonnet or Haiku/);
    assert.ok(!r.stderr.includes('brief-tier: '), `the temp file path is cut from the line (${label})`);
  }
  assert.ok(!existsSync(log), 'the row gate never ran');
});

test('the session model is the model field, else the caller\'s newest model, else "" (unread)', () => {
  const tlog = join(top, 'tier-model.txt');
  const seen = (input, tp) => { passes(callT(input, tp, { START_SESSION_GATE_LINK: LINK, FAKE_TIER_LOG: tlog })); return JSON.parse(readFileSync(tlog, 'utf8')); };
  const b = '# Brief: do it\nWork: build\n';
  assert.deepEqual(seen({ prompt: b, model: 'sonnet' }, transcript('claude-opus-5-5')), { flag: '--model', model: 'sonnet', text: b });
  assert.equal(seen({ prompt: b }, transcript('claude-sonnet-5-5')).model, 'claude-sonnet-5-5', 'the newest real model, past <synthetic>');
  assert.equal(seen({ prompt: b, model: null }, transcript('claude-opus-5-5')).model, 'claude-opus-5-5', 'a null field inherits');
  assert.equal(seen({ prompt: b }, undefined).model, '');
  assert.equal(seen({ prompt: 'x\r\n# Brief: do it\r\nWork: build' }, undefined).text, 'x\n# Brief: do it\nWork: build', 'line ends folded');
});

test('a build brief with a Work: line passes on Opus and goes on to the row gate', () => {
  const log = join(top, 'build-gate.txt');
  const b = '# Brief: plan row 1.8: build the thing\n\nModel: opus, effort high.\nWork: build\n';
  passes(callT({ prompt: b, model: 'opus' }, transcript('claude-opus-5-5'), { START_SESSION_GATE_LINK: LINK, FAKE_GATE_LOG: log }));
  assert.ok(existsSync(log), 'the row gate ran after the tier passed');
  refusedBy(callT({ prompt: b.replace('1.8', '1.9'), model: 'opus' }, undefined), '1.322', /landed/);
  passes(callT({ prompt: SWEEP, model: 'sonnet' }, transcript('claude-opus-5-5')), 'a sweep on Sonnet');
  passes(callT({ prompt: SWEEP, model: 'haiku' }, undefined), 'a sweep on Haiku');
});

test('a brief on Opus with no Work: line, or a Work: value off the list, is refused', () => {
  for (const prompt of ['# Fix the nav\nModel: opus', 'Model: opus\ndo the thing', 'intro\n\n# Brief: tidy the docs']) {
    refusedBy(callT({ prompt, model: 'opus' }, undefined), '1.424', /needs a Work: line/);
  }
  refusedBy(callT({ prompt: 'Work: tidy\nfix it', model: 'sonnet' }, undefined), '1.424', /names no known kind/);
  passes(callT({ prompt: '# Fix the nav\nModel: sonnet', model: 'sonnet' }, undefined), 'no Work: line on Sonnet');
});

test('every way the tier check can fail refuses the start', () => {
  refusedBy(callT({ prompt: '# Brief: x\nWork: build\nTIER-BOOM', model: 'sonnet' }), '1.424', /brief-tier exited 1/);
  refusedBy(callT({ prompt: '# Brief: x\nWork: build\nTIER-MUTE', model: 'sonnet' }), '1.424', /brief-tier exited 65 with no line/);
  refusedBy(callT({ prompt: '# Brief: x\nWork: build\n' + 'y'.repeat((1 << 20) + 1), model: 'sonnet' }), '1.424', /over 1 MiB/);
  const t0 = Date.now();
  refusedBy(callT({ prompt: '# Brief: x\nWork: build\nTIER-HANG', model: 'sonnet' }), '1.424', /ran past 10 seconds/);
  assert.ok(Date.now() - t0 < 20_000, 'the tier timeout is short');
  // A lone surrogate can't be written as UTF-8: an internal error once the check has begun refuses.
  refusedBy(callT({ prompt: '# Brief: x\nWork: build\n\ud800', model: 'sonnet' }), '1.424', /internal error UnicodeEncodeError/);
});

test('a signal during the tier check refuses the start', async () => {
  const child = spawn(PY, ['-I', HOOK], { env: { ...BASE_ENV, START_SESSION_GATE_LINK: LINK } });
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  child.stdin.end(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: START, tool_input: { prompt: '# Brief: x\nWork: build\nTIER-HANG', model: 'sonnet' } }));
  await new Promise((r) => setTimeout(r, 1500));
  child.kill('SIGTERM');
  const code = await new Promise((r) => child.on('close', r));
  assert.equal(code, 2, err);
  assert.match(err, /plan row 1\.424.*stopped by signal 15/);
});

test('the caller\'s model skips subagent and synthetic entries, and keeps an id it does not know', () => {
  const tlog = join(top, 'tier-caller.txt');
  const tp = join(top, 't-side.jsonl');
  const write = (entries) => writeFileSync(tp, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  const seen = () => JSON.parse(readFileSync(tlog, 'utf8')).model;
  const b = '# Brief: do it\nWork: build\n';
  write([{ type: 'assistant', message: { model: 'claude-opus-5-5' } }, { type: 'assistant', isSidechain: true, message: { model: 'claude-haiku-5-5' } }]);
  passes(callT({ prompt: b }, tp, { START_SESSION_GATE_LINK: LINK, FAKE_TIER_LOG: tlog }));
  assert.equal(seen(), 'claude-opus-5-5', 'a Haiku subagent entry is not the caller');
  write([{ type: 'assistant', message: { model: 'claude-sonnet-5-5' } }, { type: 'assistant', message: { model: 'claude-nova-1' } }]);
  passes(callT({ prompt: b }, tp, { START_SESSION_GATE_LINK: LINK, FAKE_TIER_LOG: tlog }));
  assert.equal(seen(), 'claude-nova-1', 'an unknown family is passed on, not skipped back to Sonnet');
  refusedBy(callT({ prompt: SWEEP }, tp), '1.424', /never claude-nova-1/);
});

test('fences: a closed fence hides a snippet, a stray or unclosed one hides nothing', () => {
  const opus = (prompt) => callT({ prompt, model: 'opus' }, undefined);
  passes(opus('Tighten this file:\n```\n---\nname: runner\nmodel: haiku\n---\n```\n'), 'fenced frontmatter');
  passes(opus('Fix the typo in this README:\n```md\nIntro\n```sh\n# install\nnpm ci\n```\n```\n'), 'an inner fence with an info string is not a closer');
  passes(opus('Run it:\n~~~~\n# install\n```\n~~~~\ndone'), 'a closer is the same character, at least as long');
  refusedBy(opus('```npm ci``` first, then:\n# Resume the paused PRs\n1. rerun the checks'), '1.424', /sweep work/);
  refusedBy(opus('Steps:\n```\n# Resume the paused PRs\nrerun them'), '1.424', /sweep work/);
});

test('Markdown spellings of a brief make it a brief', () => {
  const opus = (prompt) => callT({ prompt, model: 'opus' }, undefined);
  for (const prompt of ['**Model:** opus\nrerun the checks', '- Work: sweep\nrerun', '> Model: opus\nx', '## Brief: tidy up\nsteps']) {
    refusedBy(opus(prompt), '1.424');
  }
  refusedBy(opus('#\ufeffResume the paused PRs'), '1.424', /sweep work/);
  passes(opus('Homework: none\n## Next\n- [ ] merge'), 'neither is a brief label');
});

test('bad input passes', () => {
  passes(spawnHook('', {}));
  passes(spawnHook('not json', {}));
  passes(spawnHook('[]', {}));
});
