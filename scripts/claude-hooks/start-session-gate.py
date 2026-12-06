#!/usr/bin/env python3
"""Run the row gate on a `start_session` prompt and refuse a start on finished work (plan row 1.322).

Claude Code user-level PreToolUse hook on the session-start tool. Live copy:
~/.claude/hooks/start-session-gate.py. Record copy: scripts/claude-hooks/ in
gorfednet/.github.

Why: on 5 December 2026 six sessions started on plan rows whose work had already
merged. `desk-start` runs the row gate before it starts a session. Desk's own
`start_session` skipped it.

Read: `start_session` and any `mcp__*__start_session`. The brief is the call's
`prompt`. The gate reads a brief from a file, so the prompt is written to a
temporary file and the gate is run on that.

The gate runs only when the prompt names a plan row outright, the way the gate
reads one (line ends of any kind): a `# Brief:` title, a `Row:` or `Plan row:` line, or a queue marker.
A prompt with none is everyday work and passes with no gate run (the gate
fetches before it reads, so it is not free).

The row gate is the sibling `row-gate` of the real `desk-start` script: this
hook follows the `desk-start` link with `readlink -f` semantics (os.path.realpath).

Decisions:
  - the gate exits 0: the start runs;
  - the gate exits 65 with a line: the start is refused with that line (the
    gate's own text, which says how to override);
  - no gate found, no `node`, a gate that times out, exits another code, exits
    65 with no line, or any internal error: the start RUNS. Failing open is
    deliberate: a missing helper must not stop every session start, and
    `desk-start` still gates the scripted route. A gate that can't read its
    plan rows fails closed itself (exit 65), and that line is relayed as is.

Override: start through `desk-start <brief> --allow-done`.

Test overrides: START_SESSION_GATE_BIN (path to the gate), START_SESSION_GATE_LINK
(path to the `desk-start` link).
"""
from __future__ import annotations

import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile

# The explicit forms the gate itself reads. The gate's JS also ends a line at \r, U+2028 and U+2029, so those are folded to \n first.
EXPLICIT = re.compile(
    r"^<!-- queue-refresh-row: \S+ -->$"
    r"|^#\s*Brief:\s*(?:plan row\s+)?\d+\.\d+[A-Za-z]?\b"
    r"|^(?:Plan )?rows?:\s*`?\d+\.\d+[A-Za-z]?\b",
    re.IGNORECASE | re.MULTILINE,
)
NEWLINES = re.compile(r"\r\n?|\u2028|\u2029")
GATE_TIMEOUT = 25
MAX_PROMPT = 1 << 20

MESSAGE = (
    "start-session-gate (plan row 1.322) refused this start: {line} "
    "`start_session` has no override. If this start is meant, start through `desk-start <brief path> --allow-done`."
)


def is_start_tool(tool: object) -> bool:
    return isinstance(tool, str) and (tool == "start_session" or (tool.startswith("mcp__") and tool.endswith("__start_session")))


def gate_path() -> str | None:
    override = os.environ.get("START_SESSION_GATE_BIN")
    if override:
        return override if os.path.isfile(override) else None
    link = os.environ.get("START_SESSION_GATE_LINK") or os.path.expanduser("~/.local/bin/desk-start")
    if not os.path.exists(link):
        return None
    path = os.path.join(os.path.dirname(os.path.realpath(link)), "row-gate")
    return path if os.path.isfile(path) else None


def run_gate(gate: str, prompt: str) -> str | None:
    """The gate's refusal line, or None to let the start run."""
    node = shutil.which("node")
    if not node:
        return None
    with tempfile.TemporaryDirectory(prefix="start-gate-") as tmp:
        # A name no plan row can carry: the gate also reads row ids from a brief's file name and matches rows by it.
        brief = os.path.join(tmp, "prompt-" + os.path.basename(tmp)[len("start-gate-"):] + ".md")
        with open(brief, "w", encoding="utf-8") as f:
            f.write(prompt)
        try:
            r = subprocess.run([node, gate, brief], capture_output=True, text=True, timeout=GATE_TIMEOUT, stdin=subprocess.DEVNULL)
        except (subprocess.TimeoutExpired, OSError):
            return None
    if r.returncode != 65:
        return None
    lines = [ln.strip() for ln in r.stderr.splitlines() if ln.strip()]
    if not lines:
        return None
    line = lines[-1]  # warnings come first, the refusal is last
    return line[len("row-gate: "):] if line.startswith("row-gate: ") else line


def decide(payload: object) -> str | None:
    if not isinstance(payload, dict) or payload.get("hook_event_name") != "PreToolUse":
        return None
    if not is_start_tool(payload.get("tool_name")):
        return None
    tool_input = payload.get("tool_input")
    prompt = tool_input.get("prompt") if isinstance(tool_input, dict) else None
    if not isinstance(prompt, str) or len(prompt) > MAX_PROMPT or not EXPLICIT.search(NEWLINES.sub("\n", prompt)):
        return None
    gate = gate_path()
    if not gate:
        return None
    line = run_gate(gate, prompt)
    return MESSAGE.format(line=line) if line else None


def main() -> int:
    try:
        signal.signal(signal.SIGALRM, lambda *_: os._exit(0))  # out of time: let the start run
        signal.alarm(GATE_TIMEOUT + 3)
        refusal = decide(json.loads(sys.stdin.read() or "{}"))
    except Exception:  # fail open
        return 0
    if not refusal:
        return 0
    try:
        sys.stderr.write(refusal + "\n")
        sys.stderr.flush()
    except Exception:
        pass
    return 2


if __name__ == "__main__":
    sys.exit(main())
