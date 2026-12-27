// always-pr-remind.py (PostToolUse on Bash after git commit/push) read the PR with
// `gh pr view --json url state`: gh took `state` as the PR selector, exited non-zero
// and the hook said "no open GitHub PR" for branches that had one (desk-log, PR 139).
// A stub `gh` first on PATH answers only to the exact args `pr view --json url,state`.
import '../scripts/lib/tempDir.mjs'
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import '../scripts/lib/quietGit.mjs'; // row 1.749

const here = dirname(fileURLToPath(import.meta.url));
const HOOK = join(here, '..', 'scripts', 'claude-hooks', 'always-pr-remind.py');

function repoOnFeatureBranch() {
  const dir = mkdtempSync(join(tmpdir(), 'alwayspr-repo-'));
  const git = (...a) => {
    const r = spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  git('init', '-q', '-b', 'feature-x');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x');
  return dir;
}

// The stub does this only for the exact args; any other call fails like gh does.
function stubGh({ stdout = '', stderr = '', status = 0 }) {
  const dir = mkdtempSync(join(tmpdir(), 'alwayspr-gh-'));
  const file = join(dir, 'gh');
  writeFileSync(
    file,
    `#!/bin/sh
if [ "$*" = "pr view --json url,state" ]; then
  printf '%s' '${stdout}'
  printf '%s' '${stderr}' >&2
  exit ${status}
fi
echo "unexpected gh args: $*" >&2
exit 1
`,
  );
  chmodSync(file, 0o755);
  return dir;
}

function run(stub, { cwd = repoOnFeatureBranch(), command = 'git push', env = {} } = {}) {
  const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd });
  const r = spawnSync('python3', ['-I', HOOK], {
    input,
    encoding: 'utf8',
    env: { ...process.env, ...env, PATH: `${stub}:${process.env.PATH}` },
  });
  assert.equal(r.status, 0, `hook exited ${r.status}: ${r.stderr}`);
  return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : '';
}

test('an open PR gives no reminder', () => {
  const msg = run(stubGh({ stdout: '{"url":"u","state":"OPEN"}' }));
  assert.doesNotMatch(msg, /has no open GitHub PR/);
  assert.equal(msg, '');
});

test('gh says no PR for the branch: reminder to open one', () => {
  const msg = run(stubGh({ stderr: 'no pull requests found for branch "feature-x"', status: 1 }));
  assert.match(msg, /`feature-x` has no open GitHub PR/);
});

test('any other gh failure: could-not-check message, not a false "no PR"', () => {
  const msg = run(stubGh({ stderr: 'HTTP 502: Bad Gateway', status: 1 }));
  assert.match(msg, /could not check/);
  assert.doesNotMatch(msg, /has no open GitHub PR/);
});

// Plan row 1.471 (part 5). Fault 1: the hook read the session's folder, so `git -C <worktree> commit` from a
// main checkout was told "HEAD is main". Fault 2: it matched text inside a heredoc or a quoted body.
// One clone: `checkout` on one branch, and a worktree `wt` (inside it, untracked) on the other.
function cloneWithWorktree({ checkout, worktree }) {
  const dir = mkdtempSync(join(tmpdir(), 'alwayspr-wt-'));
  const git = (...a) => {
    const r = spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x');
  git('branch', 'feature-x');
  if (checkout !== 'main') git('checkout', '-q', checkout);
  git('worktree', 'add', '-q', join(dir, 'wt'), worktree);
  return { dir, wt: join(dir, 'wt') };
}

const openPr = () => stubGh({ stdout: '{"url":"u","state":"OPEN"}' });

test('git -C a feature-branch worktree with an open PR, run from a main checkout: no reminder', () => {
  const { dir, wt } = cloneWithWorktree({ checkout: 'main', worktree: 'feature-x' });
  assert.equal(run(openPr(), { cwd: dir, command: `git -C ${wt} commit -q -m x` }), '');
  assert.equal(run(openPr(), { cwd: dir, command: 'git -C wt -c core.quotepath=off commit -m "y"' }), '', 'a relative -C reads from the session folder');
});

test('git -C a worktree whose HEAD is main, run from a feature checkout with an open PR: reminds', () => {
  const { dir, wt } = cloneWithWorktree({ checkout: 'feature-x', worktree: 'main' });
  assert.match(run(openPr(), { cwd: dir, command: `git -C ${wt} commit -q -m x` }), /HEAD is main/);
  assert.equal(run(openPr(), { cwd: dir, command: 'git commit -q -m x' }), '', 'without -C the feature checkout is read');
});

test('a heredoc, a quoted body or a comment that only mentions a commit or push: no reminder', () => {
  const { dir } = cloneWithWorktree({ checkout: 'main', worktree: 'feature-x' });
  for (const command of [
    "cat > msg.txt <<'EOF'\nRun git commit -m x, then git push.\nEOF",
    'cat > msg.txt <<-EOF\n\tgit push origin main\n\tEOF\necho done',
    'echo "next: git commit and git push"',
    "printf '%s' 'git push'",
    'ls # git commit later',
    'git log --grep commit',
  ]) {
    assert.equal(run(openPr(), { cwd: dir, command }), '', JSON.stringify(command));
  }
});

test('a plain git commit on main reminds, and so does one after a heredoc', () => {
  const { dir } = cloneWithWorktree({ checkout: 'main', worktree: 'feature-x' });
  assert.match(run(openPr(), { cwd: dir, command: 'git commit -m "msg"' }), /HEAD is main/);
  assert.match(run(openPr(), { cwd: dir, command: "cat > m <<'EOF'\nbody\nEOF\ngit commit -F m" }), /HEAD is main/);
  assert.match(run(openPr(), { cwd: dir, command: 'git add . && git commit -m "$(cat m)"' }), /HEAD is main/);
});

// Row 1.608: the example names BinderCurve's release skill. Claude Code's bundled skill answers to the old name.
test('the default-branch message names /bc-ship as the release step', () => {
  const { dir } = cloneWithWorktree({ checkout: 'main', worktree: 'feature-x' });
  const msg = run(openPr(), { cwd: dir, command: 'git commit -m "msg"' });
  assert.match(msg, /HEAD is main/);
  assert.match(msg, /\(e\.g\. \/bc-ship\)/);
});

test('a tag push stays quiet; a branch push in the same command still reminds', () => {
  const { dir } = cloneWithWorktree({ checkout: 'main', worktree: 'feature-x' });
  assert.equal(run(openPr(), { cwd: dir, command: 'git push origin v1.2.3' }), '');
  assert.equal(run(openPr(), { cwd: dir, command: 'git push --tags' }), '');
  assert.match(run(openPr(), { cwd: dir, command: 'git push origin v1.2.3 && git push' }), /HEAD is main/);
});

// R2 read fixes (row 1.471 part 5). Each test below fails with its fix removed; a few assertions inside them
// are positive twins that pass either way.
const noPr = () => stubGh({ stderr: 'no pull requests found for branch "feature-x"', status: 1 });

test('git -C reads the target in the loud direction too, and names the repository it read', () => {
  const main = cloneWithWorktree({ checkout: 'main', worktree: 'feature-x' });
  assert.match(run(noPr(), { cwd: main.dir, command: 'git -C wt commit -m x' }), /`feature-x` in `[^`]*wt` has no open GitHub PR/);
  const feat = cloneWithWorktree({ checkout: 'feature-x', worktree: 'main' });
  assert.match(run(openPr(), { cwd: feat.dir, command: 'git -C wt commit -m x' }), /HEAD is main in `[^`]*wt`/);
  assert.match(run(openPr(), { cwd: '/', command: `git -C ${feat.dir} -C wt push` }), /HEAD is main in `[^`]*wt`/, 'each -C in turn');
});

test('a heredoc inside "$( )" that quotes a git push, in a PR comment body: no reminder', () => {
  const { dir } = cloneWithWorktree({ checkout: 'main', worktree: 'feature-x' });
  for (const command of [
    `gh pr comment 1 --body "$(cat <<'EOF'\nSaid "then git push now" ok\nEOF\n)"`,
    `gh pr create --body "$(cat <<'EOF'\nRun "cd wt && git commit -m x" (twice)\nEOF\n)"`,
    'echo git push',
  ]) {
    assert.equal(run(openPr(), { cwd: dir, command }), '', JSON.stringify(command));
  }
});

test('a real git call inside "$( )", after an assignment, by full path, after arithmetic or after `--` reminds', () => {
  const { dir } = cloneWithWorktree({ checkout: 'main', worktree: 'feature-x' });
  for (const command of [
    'echo "$(git push 2>&1)"',
    'X=/usr/bin/git git push',
    '/usr/bin/git commit -m x',
    'n=$((1 << 4))\ngit commit -m x',
    'hc run --bg --name p -- git push',
    'if git diff --quiet; then git commit -m x; fi',
    'while true; do git push && break; done',
    'timeout 60 git push',
    'sudo git push',
    'env A=b git push',
    'echo $((a << b))\ngit commit -m x',
    "cat > m <<'END-OF-MSG'\nbody\nEND-OF-MSG\ngit commit -F m",
    `git commit -m "$(cat <<'EOF'\nbody "q" (x)\nEOF\n)" && echo ok`,
  ]) {
    assert.match(run(openPr(), { cwd: dir, command }), /HEAD is main/, JSON.stringify(command));
  }
});

test('a cd earlier in the command moves the folder later git calls read', () => {
  const feat = cloneWithWorktree({ checkout: 'feature-x', worktree: 'main' });
  assert.match(run(openPr(), { cwd: feat.dir, command: 'cd wt && git commit -m x' }), /HEAD is main/);
  assert.match(run(openPr(), { cwd: '/', command: `cd ${feat.dir} && git -C wt push` }), /HEAD is main/);
  // The session already followed the cd, so its folder is `wt` and `wt/wt` doesn't exist: it stays put.
  assert.match(run(openPr(), { cwd: join(feat.dir, 'wt'), command: 'cd wt && git commit -m x' }), /HEAD is main/);
  // A relative cd that goes up is not followed: the payload may already be past it.
  assert.match(run(openPr(), { cwd: join(feat.dir, 'wt'), command: 'cd .. && git commit -m x' }), /HEAD is main/);
});

test('a cd inside a subshell or a substitution moves only the calls inside it', () => {
  const feat = cloneWithWorktree({ checkout: 'feature-x', worktree: 'main' });
  assert.equal(run(openPr(), { cwd: feat.dir, command: '(cd wt && make) && git commit -m x' }), '');
  assert.equal(run(openPr(), { cwd: feat.dir, command: 'git commit -m "$(cd wt && cat m)"' }), '');
  assert.match(run(openPr(), { cwd: feat.dir, command: '(cd wt && git commit -m x)' }), /HEAD is main/);
});

test('two repositories in one command get one message each', () => {
  const a = cloneWithWorktree({ checkout: 'main', worktree: 'feature-x' });
  const b = cloneWithWorktree({ checkout: 'main', worktree: 'feature-x' });
  const msg = run(openPr(), { cwd: '/', command: `git -C ${a.dir} commit -m x && git -C ${b.dir} push` });
  assert.equal(msg.split('\n').filter((l) => l.startsWith('Always-PR: HEAD is main in')).length, 2);
});

test('malformed or non-object input exits 0 silently', () => {
  for (const input of ['not json', '[]', '5', '{"tool_input":"git push"}', '{"tool_input":{"command":7}}']) {
    const r = spawnSync('python3', ['-I', HOOK], { input, encoding: 'utf8' });
    assert.equal(r.status, 0, input);
    assert.equal(r.stdout, '', input);
  }
});

test('a heredoc with a dashed or dotted delimiter is still a heredoc', () => {
  const { dir } = cloneWithWorktree({ checkout: 'main', worktree: 'feature-x' });
  for (const command of ["cat > m <<'END-OF-MSG'\ngit push\nEND-OF-MSG", "cat > m <<'---'\ngit push\n---", 'cat > m <<EOF.\ngit push\nEOF.']) {
    assert.equal(run(openPr(), { cwd: dir, command }), '', JSON.stringify(command));
  }
});

test('a -C value from an exported variable is expanded', () => {
  const feat = cloneWithWorktree({ checkout: 'feature-x', worktree: 'main' });
  const command = 'git -C "$ALWAYSPR_WT" commit -m x';
  assert.match(run(openPr(), { cwd: feat.dir, command, env: { ALWAYSPR_WT: join(feat.dir, 'wt') } }), /HEAD is main in/);
});

test('at most 3 repositories are read per command', () => {
  const dirs = Array.from({ length: 4 }, () => cloneWithWorktree({ checkout: 'main', worktree: 'feature-x' }).dir);
  const msg = run(openPr(), { cwd: '/', command: dirs.map((d) => `git -C ${d} push`).join(' && ') });
  assert.equal(msg.split('\n').filter((l) => l.startsWith('Always-PR: HEAD is main in')).length, 3);
});
