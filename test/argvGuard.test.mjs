// Plan row 5.14: scripts/claude-hooks/argv-guard.py, the PreToolUse hook that reads git and gh arguments.
// Each case spawns the real hook with the JSON Claude Code sends and reads its decision.
import '../scripts/lib/tempDir.mjs'
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const HOOK = join(here, '..', 'scripts', 'claude-hooks', 'argv-guard.py');
const cases = JSON.parse(readFileSync(join(here, 'fixtures', 'argv-guard', 'cases.json'), 'utf8'));

// A hook that never returns must fail the test, not hang the gate: every spawn has a ceiling, and a kill is an error.
const HOOK_TIMEOUT_MS = 20_000;
// The hook reads ~/.claude/settings.json (row 1.768): an empty home keeps this machine's own rules out of every other test.
const NO_SETTINGS = mkdtempSync(join(tmpdir(), 'argv-guard-home-'));
function spawnHook(input, home = NO_SETTINGS) {
  const r = spawnSync('python3', ['-I', HOOK], { input, encoding: 'utf8', timeout: HOOK_TIMEOUT_MS, killSignal: 'SIGKILL', env: { ...process.env, HOME: home } });
  assert.ok(!r.error, `the hook did not finish within ${HOOK_TIMEOUT_MS} ms or could not start: ${r.error?.message}`);
  return r;
}

function run(command, extra = {}) {
  const r = spawnHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command }, ...extra }));
  assert.equal(r.status, 0, `hook exited ${r.status}: ${r.stderr}`);
  assert.equal(r.stderr, '', `hook wrote to stderr for: ${command}`);
  if (!r.stdout.trim()) return null;
  const out = JSON.parse(r.stdout).hookSpecificOutput;
  assert.equal(out.hookEventName, 'PreToolUse');
  assert.equal(out.permissionDecision, 'deny');
  return out.permissionDecisionReason;
}

const blocked = (command, why) => {
  const reason = run(command);
  assert.ok(reason, `expected a refusal for: ${command.slice(0, 160)}`);
  assert.match(reason, /^argv-guard \(plan row 5\.14\) refused this command: /);
  if (why) assert.match(reason, why, command);
  return reason;
};
const allowed = (command) => assert.equal(run(command), null, `expected to pass: ${command}`);

test('the fixture lists are the size the plan row names', () => {
  assert.ok(cases.residual.length >= 13, `residual ${cases.residual.length}`);
  assert.ok(cases.everyday.length >= 50, `everyday ${cases.everyday.length}`);
  assert.equal(cases.fleet.length, 30);
});

for (const command of cases.residual) {
  test(`refuses the residual case: ${command}`, () => blocked(command));
}

// Plan row 1.565: the kill spellings the settings globs miss.
test('the kill lists are the size row 1.565 names', () => {
  assert.ok(cases.kill.length >= 25, `kill ${cases.kill.length}`);
});
for (const command of cases.kill) {
  test(`refuses the kill case: ${command}`, () => blocked(command, /refused this command: `(pkill|killall|kill|pgrep|hc run)/));
}
test('a shell script with a non-option word first is not read as -c, so the other commands on the line are still judged', () => {
  blocked(`hc run -- bash run.sh -c "it's"; git push --force`, /force push/);
});
test('the kill refusal names what to do instead, not the git advice', () => {
  const reason = blocked('env pkill -f x');
  assert.match(reason, /pgrep -fl/);
  assert.doesNotMatch(reason, /ship-bot|add the label/);
});

test('the kill near-miss list is the size row 1.565 names', () => {
  assert.ok(cases.killNearMiss.length >= 20);
});
// Text, read-only pgrep, a plain pid, routine killall and a launch with --outlive-parent.
for (const command of cases.killNearMiss) {
  test(`passes the kill near miss: ${command}`, () => allowed(command));
}

// Plan row 1.602: a script inside the line that can't be read refuses the line; raised, it let the rest of the line run unread.
test('the nested-script lists are the size row 1.602 names', () => {
  assert.ok(cases.nestedUnread.length >= 9 && cases.nestedUnreadAlone.length >= 7 && cases.nestedReadable.length >= 16 && cases.parsedPast.length >= 13);
});
for (const command of cases.nestedUnread) {
  test(`refuses the line with an unreadable nested script: ${command}`, () => blocked(command));
}
// Nothing else on the line is refused, so each of these proves its own wrapper reports the unreadable script.
for (const command of cases.nestedUnreadAlone) {
  test(`refuses an unreadable script by itself: ${command}`, () => blocked(command, /can't be read/));
}
test('the unreadable-script refusal says what to fix, and a readable reason on the same line wins', () => {
  const reason = blocked(`bash -c "echo it's"`, /can't be read/);
  assert.match(reason, /balance the quotes/);
  assert.doesNotMatch(reason, /UNREAD|ship-bot/);
  blocked(`bash -c "echo it's"; git push --force origin x`, /force push/);
});
// Valid shell with apostrophes, heredocs, shifts and nested expansions: a misread here would be a false refusal.
for (const command of cases.nestedReadable) {
  test(`passes the readable nested script: ${command}`, () => allowed(command));
}
// The same shapes on the line itself no longer hide the command after them.
for (const command of cases.parsedPast) {
  test(`reads past the expansion to the refused command: ${command}`, () => blocked(command, /`killall`/));
}

test('refuses no everyday case from the settings table', () => {
  for (const command of cases.everyday) allowed(command);
});

test('refuses none of the 30 most common fleet commands', () => {
  for (const command of cases.fleet) allowed(command);
});

test('a long option counts at any prefix git would resolve, with or without a value', () => {
  blocked('git push --force origin x', /force push/);
  blocked('git push --forc origin x', /git reads it as --force/);
  blocked('git push --force= origin x');
  blocked('git push origin x --force-with-l');
  blocked('git push --force-with-lease=x:abc origin x');
  blocked('git push --force-if-inc origin x');
  blocked('git push --no-ver origin x', /pre-push guard/);
  blocked('git push --receive-pack x origin', /program/);
  blocked('git reset --har origin/main', /--hard/);
  blocked('git reset -q --hard origin/main');
  blocked('git checkout --disc x');
  blocked('git log --output /tmp/x -5');
  blocked('git diff --output=/tmp/x');
  blocked('git clone --upload-pack x url');
  blocked('git ls-remote --upl x origin');
});

test('near misses: a safe option that shares letters with a refused one passes', () => {
  allowed('git switch --force-create x origin/main');
  allowed('git push --follow-tags origin build/x');
  allowed('git push --dry-run origin build/x');
  allowed('git push --porcelain --progress origin build/x');
  allowed('git log --oneline --output-indicator-new=+ -3');
  allowed('git diff --output-indicator-old=- HEAD~1');
  allowed('git format-patch --output-directory /tmp/p -1');
  allowed('git fetch --update-shallow --unshallow origin');
  allowed('git reset --soft HEAD~1');
  allowed('git reset --mixed -q HEAD');
  allowed('git checkout --detach origin/main');
  allowed('git clean -n');
  allowed('git clean -fdn');
  allowed('git worktree add -f /tmp/wt x');
  allowed('git commit --no-verify -m x');
});

test('short flags are read out of a cluster, and a value glued to a flag is not a flag', () => {
  blocked('git push -fu origin x');
  blocked('git push -uf origin x');
  blocked('git push -qd origin x', /deletes a remote ref/);
  blocked('git add -Af');
  blocked('git checkout -qf origin/main');
  blocked('git switch -fc x');
  blocked('git worktree remove -f ../wt');
  blocked('git clean -xfd');
  allowed('git checkout -bfix/x origin/main'); // -b takes the rest as the branch name
  allowed('git checkout -b feat/f-flag');
  allowed('git switch -cfoo');
  allowed('git switch -c fix');
  allowed('git push -o ci.skip origin build/x'); // -o takes a value
  allowed('git push -ofoo origin build/x');
  allowed('git push -u origin feat/-f');
  allowed('git add -- -f');
  allowed('git log -S -f --oneline'); // -S takes the next word
  allowed('git log --grep --output'); // --grep takes the next word
});

test('quoting does not hide a flag or a refspec', () => {
  blocked("git push '-f' origin x");
  blocked('git push "--force" origin x');
  blocked('git push --for""ce origin x');
  blocked('git push \\-f origin x');
  blocked("git push origin 'HEAD:main'");
  blocked('git push origin HEAD:"main"');
  blocked("git 'push' origin +x");
  blocked("gh pr 'merge' 5");
  blocked('gh api -X "DELETE" repos/o/r');
});

test('git global options and a path to git do not hide the subcommand', () => {
  blocked('git -C /a/b push --force origin x');
  blocked('git -c a=b -C /a push origin :x');
  blocked('git --no-pager -C /a reset --hard');
  blocked('git --git-dir /a/.git --work-tree /a clean -fd');
  blocked('/usr/bin/git push -f origin x');
  blocked('git -c CORE.HOOKSPATH=/x push origin x', /core\.hooksPath/);
  blocked('git -c core.hookspath=/dev/null commit -m x');
  blocked('git --config-env=core.hooksPath=X push origin x');
  blocked('git --config-env core.hooksPath=X push origin x');
  allowed('git -C /a/b status');
  allowed('git -c core.quotePath=false -C /a diff --name-only');
  allowed('git -c user.name=x -c user.email=y commit -m "core.hooksPath stays"');
  allowed('git -C /a/b push -u origin build/x');
});

test('wrappers are read through', () => {
  blocked('hc run --bg --name n --cwd /a -- git push --forc origin x');
  blocked('hc run -- gh pr merge 5');
  blocked("hc run --bg --name n -- 'git push --force origin x'");
  blocked("hc run --bg --name n -- bash -lc 'cd /a && git reset --hard origin/main'");
  blocked("gate-run repo 'git push origin HEAD:main'");
  blocked('gate-run repo git push origin :x --quiet');
  blocked("gate-run repo 'npm test && git clean -fd'");
  blocked("bash -c 'git push -f origin x'");
  blocked('zsh -lc "gh repo delete o/r --yes"');
  blocked("eval 'git push --delete origin x'");
  blocked('env GIT_TRACE=1 git push --mirror');
  blocked('command git push -f origin x');
  blocked('ssh -t host "cd /a && git push --force origin x"');
  blocked("bash -o pipefail -c 'git push -f origin x'");
  blocked("bash -euo pipefail -c 'git push -f origin x'");
  blocked('env -u FOO git push -f origin x');
  blocked('env -C /a -u FOO git reset --hard');
  blocked('nice -n 5 git push --force origin x');
  blocked('sudo -u me git reset --hard');
  blocked('timeout 600 git push -f origin x');
  blocked('timeout -s KILL 600 git clean -fd');
  allowed("bash -o pipefail -c 'git status'");
  allowed('env -u FOO git status');
  allowed('timeout 600 git push -u origin build/x');
  allowed('hc run --bg --name n -- gh run watch 1 --interval 60 --exit-status');
  allowed('hc run --bg --name gate --cwd /a builder "git push --force is refused: write the test"'); // a roster template's task text
  allowed("gate-run repo 'npm run verify'");
  allowed("bash -c 'git push -u origin build/x'");
  allowed('bash scripts/release.sh --force');
});

test('every command in a chain, a subshell or a substitution is read', () => {
  blocked('git status && git push origin HEAD:main');
  blocked('git fetch origin; git push --force origin x');
  blocked('git log -5 | git push origin :x');
  blocked('git fetch -q || git reset --hard origin/main');
  blocked('cd /a\ngit push -f origin x');
  blocked('(cd /a && git clean -fd)');
  blocked('if git diff --quiet; then git push --forc origin x; fi');
  blocked('for r in a b; do git -C $r reset --hard origin/main; done');
  blocked('echo "$(git push --force origin x)"');
  blocked('x=`git push -f origin x`');
  blocked('gh pr comment 5 --body "ran `git push --force origin x` by hand"'); // backticks inside double quotes run
  blocked('FOO=1 BAR=2 git push --prune origin');
  blocked('git push origin x 2>&1 | tail -1; git push -q -f origin y 2>/dev/null');
  blocked('bash <<EOF\ngit push --force origin x\nEOF');
  // an unquoted heredoc runs its substitutions; a quoted one or an escaped one doesn't
  blocked('cat <<EOF\n$(git reset --hard origin/main)\nEOF');
  blocked('git commit -m "$(cat <<EOF\nfix `git push -f origin x`\nEOF\n)"');
  allowed('cat <<EOF\n\\$(git reset --hard) and \\`git push -f`\nEOF');
  allowed("cat <<'EOF'\n$(git reset --hard)\nEOF");
  allowed('cat <<EOF\n$(git status) $((1+2))\nEOF');
  allowed("git add -A && git commit -m 'a; b | c -f --force' && git push -u origin build/x");
  allowed('git push origin build/x 2>&1 | tail -2 && git log --oneline -1 > /tmp/out.txt');
});

test('push to main: every refspec that writes another ref onto it, deletes it or forces it', () => {
  blocked('git push origin HEAD:main', /onto main/);
  blocked('git push origin feat:main');
  blocked('git push origin HEAD:heads/main');
  blocked('git push origin HEAD:refs/heads/main');
  blocked('git push origin :refs/heads/main', /deletes a remote ref/);
  blocked('git push origin :main');
  blocked('git push origin +main', /force push/);
  blocked('git push origin +HEAD:main');
  blocked('git push -u origin build/x feat:main');
  blocked('git push origin @:main'); // `@` alone is HEAD
  blocked('git push origin HEAD@{0}:main');
  blocked('git push origin x@{u}:refs/heads/main');
  blocked('git push origin "$(git branch --show-current):main"');
  blocked('git push origin -- HEAD:main');
  allowed('git push origin main'); // the release steps push main itself
  allowed('git push origin HEAD:maintenance');
  allowed('git push origin HEAD:refs/heads/main-2');
  allowed('git push origin build/x:build/x');
  allowed('git push origin HEAD:refs/heads/build/main');
  allowed('git push origin v1.2.3');
  allowed('git push https://github.com/o/r.git build/x');
  allowed('git push git@github.com:o/main.git build/x');
  allowed('git push origin @:build/x');
});

test('gh: the denied subcommands and flags, wherever the flags sit', () => {
  blocked('gh pr merge 5', /ship-bot is the only merger/);
  blocked('gh pr merge 5 --merge --repo o/r');
  blocked('gh pr -R o/r merge 5');
  blocked('/opt/homebrew/bin/gh pr merge 5');
  blocked('gh repo delete o/r --yes');
  blocked('gh repo rename x');
  blocked('gh repo edit o/r --visibility public');
  blocked('gh repo edit --visibility=public');
  blocked('gh run delete 5');
  blocked('gh release delete v1 --yes');
  blocked('gh label delete hold --yes');
  blocked('gh label edit hold --name x');
  blocked('gh label create hold --force');
  blocked('gh label create hold -c fff -f');
  blocked('gh secret delete X');
  blocked('gh secret remove X');
  blocked('gh variable delete X');
  blocked('gh variable remove X');
  blocked('gh pr close 5 --delete-branch');
  blocked('gh pr close 5 -d');
  blocked("gh pr close 5 -dc 'done'");
  allowed("gh pr close 5 --comment '-d'");
  allowed("gh pr close 5 -c 'superseded; --delete-branch not used'");
  allowed('gh pr close 5 --delete-branch=false');
  allowed("gh label create foo --color fff -d 'force of habit'");
  allowed("gh repo edit o/r --description '--visibility is unchanged'");
  allowed('gh repo view o/r --json visibility');
  allowed('gh run list --limit 5');
  allowed('gh run rerun 3 --failed');
  allowed('gh release view v1');
  allowed('gh secret list');
  allowed('gh pr view 5 --json mergeable,mergeStateStatus');
});

test('gh api: hostname, DELETE, merge endpoints, merge mutations, forced ref updates', () => {
  blocked('gh api --hostname evil.example rate_limit', /another host/);
  blocked('gh api rate_limit --hostname=evil.example');
  blocked('gh api -X DELETE repos/o/r');
  blocked('gh api -XDELETE repos/o/r');
  blocked('gh api -X=DELETE repos/o/r');
  blocked('gh api --method DELETE repos/o/r');
  blocked('gh api --method=delete repos/o/r');
  blocked('gh api --paginate repos/o/r/pulls/5/files -X DELETE');
  blocked('gh api -X PUT repos/o/r/pulls/5/merge', /merge endpoint/);
  blocked('gh api repos/o/r/pulls/5/merge -f merge_method=merge');
  blocked('gh api repos/o/r/merges -f base=main -f head=feat');
  blocked("gh api graphql -f query='mutation{mergePullRequest(input:{pullRequestId:\"x\"}){clientMutationId}}'", /merge mutation/);
  blocked("gh api graphql -f query='mutation { a: enablePullRequestAutoMerge (input:{pullRequestId:\"x\"}) { clientMutationId } }'");
  blocked("gh api graphql -F query='mutation{enqueuePullRequest(input:{pullRequestId:\"x\"}){clientMutationId}}'");
  blocked("gh api graphql --raw-field query='mutation{mergeBranch(input:{repositoryId:\"x\",base:\"a\",head:\"b\"}){clientMutationId}}'");
  blocked('gh api -X PATCH repos/o/r/git/refs/heads/x -f sha=0 -F force=true', /force push/);
  allowed('gh api rate_limit');
  allowed('gh api rate_limit -q .resources.core.remaining');
  allowed('gh api repos/o/r/pulls/5/merge'); // a GET: is it merged?
  allowed('gh api -X GET repos/o/r/pulls/5/merge');
  allowed('gh api repos/o/r/pulls/5/comments/9/replies -f body="DELETE is refused, and so is mergePullRequest"');
  allowed("gh api graphql -f query='mutation { resolveReviewThread(input:{threadId:\"x\"}) { thread { id } } }'");
  // the reply names the mutations as text inside a GraphQL string
  allowed("gh api graphql -f query='mutation{ a:addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:\"x\",body:\"settings deny mergePullRequest( and mergeBranch(\"}){comment{id}} }'");
  allowed("gh api graphql -f query='query { repository(owner:\"o\", name:\"r\") { autoMergeAllowed mergeCommitAllowed } }'");
  allowed('gh api -X PATCH repos/o/r/git/refs/heads/x -f sha=0 -F force=false');
  allowed('gh api repos/o/r/git/refs/heads/x');
  allowed('gh api -X PUT repos/o/r/contents/a -f message=m');
  allowed('gh api repos/o/r/actions/runs/5/jobs --jq ".jobs[] | select(.name==\\"merge\\")"');
});

test('text that names a refused command is data', () => {
  allowed('gh pr comment 5 --body "Do not run git push --force or gh pr merge; ship-bot merges."');
  allowed("gh pr create --title x --body \"$(cat <<'EOF'\nRefused now:\ngit push --forc origin x\ngh pr merge 5\n    git reset --hard\nIt's `git push -f` (and an unbalanced paren\nEOF\n)\"");
  allowed("git commit -m \"$(cat <<'EOF'\nargv-guard: refuse `git push origin HEAD:main`\n\ngit push --force origin x\nEOF\n)\"");
  allowed("cat >> docs/incidents.md <<'EOF'\ngit push --force origin x\ngit clean -fd\nEOF");
  allowed('cat > /tmp/note.md <<EOF\ngh pr merge 5\nEOF\ngit status');
  allowed("grep -rn 'git push --force' docs/");
  allowed('echo "git push -f origin x"');
  allowed('echo git push -f origin x');
  allowed('rg -n "gh pr merge" scripts/ | head');
  allowed('git log --grep="git push --force" --oneline');
  allowed('git commit -m "gh pr merge is denied; git reset --hard too"');
  allowed('git grep -n "reset --hard" -- scripts');
  allowed('# git push --force origin x\ngit status');
  allowed("node -e 'console.log(\"git push --force\")'");
});

test('a line it cannot read passes to the settings list and the classifier', () => {
  allowed('git push $FORCE origin x'); // a variable in flag position
  allowed('git push "${FLAGS[@]}" origin x');
  allowed("git push origin x 'unbalanced"); // not shell it can read
  allowed('git push origin x "$(unclosed');
  allowed('cat <<EOF\nnever closed');
  allowed('');
  allowed('git');
  allowed('gh');
  allowed('git push');
  allowed('gh api');
  for (const input of ['', 'not json', '[]', '{"tool_input": 5}', '{"tool_name": "Bash", "tool_input": {"command": 7}}']) {
    const r = spawnHook(input);
    assert.equal(r.status, 0, input);
    assert.equal(r.stdout, '', input);
  }
  // Monitor runs shell commands too
  assert.ok(run('git push --forc origin x', { tool_name: 'Monitor' }));
  // another tool's input is not a shell command
  assert.equal(run('git push --force origin x', { tool_name: 'Write' }), null);
  // deep nesting: a refused command 6 substitutions down is still read, so a crash and a correct read differ
  const nested = (levels, command) => `echo ${'$(echo '.repeat(levels - 1)}$(${command}${')'.repeat(levels)}`;
  blocked(nested(6, 'git push --force origin x'), /force push/);
  blocked(`bash -c '${nested(5, 'git reset --hard')}'`, /--hard/);
  allowed(nested(6, 'git status'));
  // past the depth limit it stops reading and passes, it does not raise
  allowed(nested(40, 'git push --force origin x'));
});

test('the refusal says what to do instead', () => {
  const reason = blocked('git push --forc origin x');
  assert.match(reason, /ship-bot is the only merger/);
  assert.match(reason, /Write tool/);
});

test('fail open: a missing hook file lets the command through, and the registered command is the fail-open one', () => {
  const snippet = JSON.parse(readFileSync(join(here, '..', 'scripts', 'claude-hooks', 'argv-guard.settings.json'), 'utf8'));
  const [entry] = snippet.hooks.PreToolUse;
  assert.equal(entry.matcher, 'Bash|Monitor');
  const command = entry.hooks[0].command;
  assert.equal(command, 'python3 -I ~/.claude/hooks/argv-guard.py || true');
  const home = mkdtempSync(join(tmpdir(), 'argv-guard-home-')); // no ~/.claude/hooks here
  const r = spawnSync('sh', ['-c', command.replace('~', home)], { input: '{"tool_name":"Bash","tool_input":{"command":"git status"}}', encoding: 'utf8', timeout: HOOK_TIMEOUT_MS });
  assert.equal(r.status, 0, `a missing hook file must not block the call: ${r.stderr}`);
  assert.equal(r.stdout, '');
  // a deny is exit 0 plus JSON on stdout, so `|| true` never hides one
  const deny = spawnSync('sh', ['-c', `python3 -I ${HOOK} || true`], { input: '{"tool_name":"Bash","tool_input":{"command":"git push -f o x"}}', encoding: 'utf8', timeout: HOOK_TIMEOUT_MS });
  assert.equal(deny.status, 0);
  assert.equal(JSON.parse(deny.stdout).hookSpecificOutput.permissionDecision, 'deny');
});

// Plan row 1.768: a Read deny refuses the whole shell line and Claude Code doesn't say which rule. The hook adds the reason and decides nothing.
const READ_DENIES = ['Read(//**/*.env*)', 'Read(~/kept/secret.json)', 'Read(//**/node_modules/**)', 'Read(//**/dist/**)', 'Read(//**/package-lock.json)', 'Read(//**/*.log)'];
function homeWith(settings) {
  const home = mkdtempSync(join(tmpdir(), 'argv-guard-home-'));
  mkdirSync(join(home, '.claude'));
  writeFileSync(join(home, '.claude', 'settings.json'), typeof settings === 'string' ? settings : JSON.stringify(settings));
  return home;
}
const denying = (...deny) => homeWith({ permissions: { deny: ['Bash(git clean *)', ...deny] } });
const HOME = denying(...READ_DENIES);
const CWD = '/work/repo';

/** The note the hook prints for a command, or null. Anything but a bare note (a decision above all) fails. */
function note(command, home = HOME) {
  return new Promise((resolve, reject) => {
    const child = execFile('python3', ['-I', HOOK], { timeout: HOOK_TIMEOUT_MS, killSignal: 'SIGKILL', env: { ...process.env, HOME: home } }, (error, stdout, stderr) => {
      try {
        assert.ifError(error);
        assert.equal(stderr, '', `hook wrote to stderr for: ${command}`);
        if (!stdout.trim()) return resolve(null);
        const out = JSON.parse(stdout);
        assert.deepEqual(Object.keys(out), ['hookSpecificOutput']);
        assert.deepEqual(Object.keys(out.hookSpecificOutput).sort(), ['additionalContext', 'hookEventName'], `the note must carry no decision: ${command}`);
        assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
        resolve(out.hookSpecificOutput.additionalContext);
      } catch (e) {
        reject(e);
      }
    });
    child.stdin.end(JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: CWD }));
  });
}
/** Runs `check` on every case, 8 at a time, and returns how many ran. */
async function each(list, check) {
  let next = 0;
  let ran = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (next < list.length) {
      await check(list[next++]);
      ran++;
    }
  }));
  return ran;
}

test('a line a Read deny refuses gets a note that names the rule and the word', async () => {
  const ran = await each(cases.readRefused, async ([command, rule, word]) => {
    const text = await note(command);
    assert.ok(text, `expected a note for: ${command}`);
    assert.ok(text.includes(`the settings rule ${rule}, which fits the word \`${word}\``), `${command}\n${text}`);
  });
  assert.ok(ran >= 110, `ran ${ran}`);
});

test('a line Claude Code runs gets nothing: writes, text, process.env, programs it does not read for, syntax it skips', async () => {
  const ran = await each(cases.readRuns, async (command) => assert.equal(await note(command), null, `expected silence for: ${command}`));
  assert.ok(ran >= 105, `ran ${ran}`);
});

test('a push that then reads its own .log is told to use .txt or split the line', async () => {
  const own = await note('git push origin row-1 > x/push.log 2>&1; echo "exit $?"; tail -12 x/push.log');
  assert.match(own, /Read\(\/\/\*\*\/\*\.log\), which fits the word `x\/push\.log`/);
  assert.match(own, /Send that output to a `\.txt` file instead, or run the other steps on their own/);
  assert.match(own, /don't stop to ask the owner/);
});

test('the .txt advice is for a .log, never for a secret, a named file or a folder', async () => {
  assert.match(await note('tail x/push.log'), /\.txt/);
  const lines = ['cat .env', 'cat ~/kept/secret.json', 'cat package-lock.json', 'gen > .env; cat .env', 'gen > package-lock.json; head package-lock.json', 'gen > dist/out.json; tail dist/out.json'];
  for (const command of lines) assert.doesNotMatch(await note(command), /\.txt/, command);
  const secrets = denying('Read(//**/*.env)', 'Read(//**/*.pem)');
  for (const command of ['gen > .env; cat .env', 'cat k.pem']) assert.doesNotMatch(await note(command, secrets), /\.txt/, command);
});

test('the rules come from the settings file, not a copy', async () => {
  const other = denying('Read(//**/*.foo)');
  assert.match(await note('cat a.foo', other), /Read\(\/\/\*\*\/\*\.foo\)/);
  assert.equal(await note('cat x/push.log', other), null);
});

test('a rule form it does not read is skipped, and the next rule still counts', async () => {
  assert.match(await note('cat x/push.log', denying('Read(./x/**)', 'Read(!x)', 'Read(//[ab]/**)', 7, 'Read(//**/*.log)')), /\*\.log/);
  assert.equal(await note('cat x/push.log', denying('Read(./x/**)')), null);
});

test('settings it cannot read: silent, and the refusals still stand', async () => {
  for (const home of [NO_SETTINGS, homeWith('{ not json'), homeWith('[]'), homeWith({}), homeWith({ permissions: { deny: null } })]) {
    assert.equal(await note('cat x/push.log', home), null);
    const r = spawnHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git push --force; cat x/push.log' }, cwd: CWD }), home);
    assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'deny');
  }
});

test('a line the guard itself refuses gets the refusal and no note', () => {
  const r = spawnHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git push --force > x/push.log; tail x/push.log' }, cwd: CWD }), HOME);
  const out = JSON.parse(r.stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, 'deny');
  assert.equal(out.additionalContext, undefined);
});

test('a value the line changes in a way the hook does not follow, or an escaped dollar: silent', async () => {
  const lines = ['F=x/push.log; printf -v F %s x/a.txt; cat $F', 'F=x/push.log; eval "$X"; cat $F', 'F=x/push.log; . x/a.txt; cat $F', 'F=x/push.log; cat \\$F', 'F=x/push.log; cat "\\$F"'];
  for (const command of lines) assert.equal(await note(command), null, command);
});

test('a folder change it cannot follow ends the search and keeps the word already found', async () => {
  assert.match(await note('tail -1 x/push.log; cd -'), /`x\/push\.log`/);
  assert.equal(await note('cd -; ls src'), null);
});

test('no note for Monitor, and none lost when the call has no cwd', () => {
  const ask = (extra) => spawnHook(JSON.stringify({ tool_input: { command: 'tail x/push.log' }, ...extra }), HOME).stdout;
  assert.equal(ask({ tool_name: 'Monitor', cwd: CWD }), '');
  assert.match(ask({ tool_name: 'Bash' }), /x\/push\.log/);
});

// Processor time, so a busy machine can't fail it. Claude Code stops the hook at 5 s, and so does the limit here: with the cap gone, a doubling line eats memory until something does.
test('a long or doubling line ends well inside the hook timeout', () => {
  const lines = [`echo {${'a:1,'.repeat(10_000)}; cat x/push.log`, `A=x; ${'A=$A$A; '.repeat(26)}cat $A/push.log`, `echo ${'a[;'.repeat(20_000)} cat x/push.log`, `cat ${'x/a.txt '.repeat(5_000)}`];
  const value = 'y'.repeat(1_000);
  lines.push(`A=${value}; cat ${'$A '.repeat(3_000)}`, `A=${value}; cat ${'$A'.repeat(3_000)}`, `A=${value}; cat ${Array.from({ length: 3_000 }, (_, k) => `$A${k}`).join(' ')}`);
  const timer = 'import resource, subprocess, sys; resource.setrlimit(resource.RLIMIT_CPU, (5, 5)); subprocess.run([sys.executable, "-I", sys.argv[1]], stdin=sys.stdin, stdout=subprocess.DEVNULL, check=True); u = resource.getrusage(resource.RUSAGE_CHILDREN); print(u.ru_utime + u.ru_stime)';
  for (const command of lines) {
    const r = spawnSync('python3', ['-c', timer, HOOK], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: CWD }), encoding: 'utf8', env: { ...process.env, HOME } });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(Number(r.stdout) < 2.5, `${r.stdout.trim()} s of processor time for: ${command.slice(0, 60)}`);
  }
});
