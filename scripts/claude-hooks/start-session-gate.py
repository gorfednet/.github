#!/usr/bin/env python3
"""Check a `start_session` brief's tier, then run the row gate on it (plan rows 1.424 and 1.322).

Claude Code user-level PreToolUse hook on the session-start tool. Live copy:
~/.claude/hooks/start-session-gate.py. Record copy: scripts/claude-hooks/ in
gorfednet/.github.

Why: on 5 December 2026 six sessions started on plan rows whose work had already
merged (row 1.322), and on 11 December a sweep ran on Opus (row 1.415).
`desk-start` runs the row gate and `brief-tier` before it starts a session.
Desk's own `start_session` skipped both.

Read: `start_session` and any `mcp__*__start_session`. The brief is the call's
`prompt`. Both checks read a brief from a file, so the prompt is written to a
temporary file with a random name and each is run on that.

1. Tier (row 1.424), fail closed. It runs when the prompt is shaped like a brief:
   outside closed fenced code, a line is a `# ` title or a `## Brief:` title, or
   starts `Model:` or `Work:` (list, quote and bold marks allowed), or the prompt
   names a plan row in a form the row gate reads. It runs `brief-tier <file>
   --model <m>`, where <m> is the call's `model` field, else the caller's own
   model from its transcript's newest main-thread entry (a start with no `model`
   inherits it; any id brief-tier doesn't know reads as above Sonnet), else ""
   (unread, which brief-tier treats as above Sonnet). Exit 0 goes on to step 2.
   Anything else refuses: exit 65 with brief-tier's own line, and also no
   brief-tier, no `node`, a timeout, another exit code, exit 65 with no line, a
   prompt over 1 MiB, or any internal error, exit or signal once the check has begun.
2. Row gate (row 1.322), fail open. It runs only when the prompt names a plan
   row outright: a `# Brief:` title, a `Row:` or `Plan row:` line, or a queue
   marker. Exit 65 with a line refuses with that line. No gate, a
   timeout, another exit or no line lets the start run: `desk-start` still gates
   the scripted route, and the gate fails closed itself when it can't read rows.

A prompt with none of these shapes is everyday work and passes with no check run.
Line ends of any kind (\\r, U+2028, U+2029) are folded to \\n first, as the
helpers' JavaScript reads them, and a leading byte-order mark is dropped.

Both helpers sit beside the real `desk-start` script: this hook follows the
`desk-start` link with `readlink -f` semantics (os.path.realpath).

Override: none on `start_session`. A meant start goes through `desk-start <brief>`
(`--allow-done` for the row gate; the tier has no override there either).

Test overrides: START_SESSION_GATE_BIN (the row gate), START_SESSION_TIER_BIN
(brief-tier), START_SESSION_GATE_LINK (the `desk-start` link).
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
import time

# The explicit forms the row gate itself reads. The gate's JS also ends a line at \r, U+2028 and U+2029, so those are folded to \n first.
EXPLICIT = re.compile(
    r"^<!-- queue-refresh-row: \S+ -->$"
    r"|^#\s*Brief:\s*(?:plan row\s+)?\d+\.\d+[A-Za-z]?\b"
    r"|^(?:Plan )?rows?:\s*`?\d+\.\d+[A-Za-z]?\b",
    re.IGNORECASE | re.MULTILINE,
)
# The lines brief-tier reads (its lineOf's `^Key[ \t]*:` with flags im), widened to Markdown spellings it doesn't read
# (`- Model:`, `**Work:**`, `> Model:`): those still make the prompt a brief, and brief-tier then finds no Work: line.
TIER_LINE = re.compile(r"^[ \t>*+-]*(?:Model|Work)\**[ \t]*\**:", re.IGNORECASE | re.MULTILINE)
# A title in brief-tier's form `^#\s` (JavaScript's \s also holds U+FEFF), or an h2 `## Brief:`.
TITLE = re.compile(r"^#[\s\ufeff]|^##[ \t]*Brief\b", re.IGNORECASE | re.MULTILINE)
# CommonMark fences: an opener's info string holds no backtick (so ```npm ci``` on one line is a span), and a closer
# is the same character, at least as long, with nothing after it.
FENCE_OPEN = re.compile(r"^ {0,3}(`{3,}(?=[^`]*$)|~{3,})")
FENCE_CLOSE = re.compile(r"^ {0,3}(`{3,}|~{3,})[ \t]*$")
NEWLINES = re.compile(r"\r\n?|\u2028|\u2029")
GATE_TIMEOUT = 25
TIER_TIMEOUT = 10
BUDGET = 27  # seconds for the whole hook; the settings timeout is 30
MAX_PROMPT = 1 << 20
TRANSCRIPT_TAIL = 2 << 20

ROW_MESSAGE = (
    "start-session-gate (plan row 1.322) refused this start: {line} "
    "`start_session` has no override. If this start is meant, start through `desk-start <brief path> --allow-done`."
)
TIER_MESSAGE = "start-session-gate (plan row 1.424) refused this start: {line} The session model read was {model} ({source})."
TIER_BROKEN = (
    "start-session-gate (plan row 1.424) refused this start: the brief's tier can't be checked ({why}), "
    "and that check fails closed. Fix it, or start through `desk-start <brief path>`, which runs the same check."
)

PHASE = "read"  # "tier" while the fail-closed check runs


def unfenced(text: str) -> str:
    """The text with closed fenced code blocks dropped. An unclosed fence's lines are kept, so a stray fence can't hide
    a brief's title from the trigger (fail closed)."""
    out: list[str] = []
    fence: str | None = None
    held: list[str] = []
    for line in text.split("\n"):
        if fence is None:
            m = FENCE_OPEN.match(line)
            if m:
                fence, held = m.group(1), [line]
            else:
                out.append(line)
            continue
        m = FENCE_CLOSE.match(line)
        if m and m.group(1)[0] == fence[0] and len(m.group(1)) >= len(fence):
            fence, held = None, []
        else:
            held.append(line)
    return "\n".join(out + held)


def is_start_tool(tool: object) -> bool:
    return isinstance(tool, str) and (tool == "start_session" or (tool.startswith("mcp__") and tool.endswith("__start_session")))


def helper_path(name: str, env: str) -> str | None:
    override = os.environ.get(env)
    if override:
        return override if os.path.isfile(override) else None
    link = os.environ.get("START_SESSION_GATE_LINK") or os.path.expanduser("~/.local/bin/desk-start")
    if not os.path.exists(link):
        return None
    path = os.path.join(os.path.dirname(os.path.realpath(link)), name)
    return path if os.path.isfile(path) else None


def write_brief(tmp: str, prompt: str) -> str:
    # A name no plan row can carry: the row gate also reads row ids from a brief's file name and matches rows by it.
    brief = os.path.join(tmp, "prompt-" + os.path.basename(tmp)[len("start-gate-"):] + ".md")
    with open(brief, "w", encoding="utf-8") as f:
        f.write(prompt)
    return brief


def caller_model(transcript: object) -> str | None:
    """The model of the caller's newest assistant entry, or None. A start with no `model` field inherits it."""
    if not isinstance(transcript, str) or not transcript:
        return None
    try:
        with open(transcript, "rb") as f:
            f.seek(0, os.SEEK_END)
            size = f.tell()
            f.seek(max(0, size - TRANSCRIPT_TAIL))
            tail = f.read()
    except OSError:
        return None
    for raw in reversed(tail.splitlines()):
        if b'"assistant"' not in raw:
            continue
        try:
            entry = json.loads(raw)
        except ValueError:
            continue
        if not isinstance(entry, dict) or entry.get("type") != "assistant" or entry.get("isSidechain") is True:
            continue  # a subagent's entry is not the caller's model
        msg = entry.get("message")
        model = msg.get("model") if isinstance(msg, dict) else None
        if isinstance(model, str) and model.strip() and model != "<synthetic>":
            return model  # any other id, a family brief-tier doesn't know included: it reads that as above Sonnet
    return None


def session_model(payload: dict, tool_input: dict) -> tuple[str, str]:
    field = tool_input.get("model")
    if isinstance(field, str) and field.strip():
        return field.strip()[:100], "the call's model field"
    caller = caller_model(payload.get("transcript_path"))
    if caller:
        return caller[:100], "no model field, so the caller's own model, which the session inherits"
    return "", "no model field and the caller's model could not be read"


def run_tier(prompt: str, model: str) -> str | None:
    """None when brief-tier passes the brief on `model`, else the refusal line. Every failure is a refusal."""
    tier = helper_path("brief-tier", "START_SESSION_TIER_BIN")
    if not tier:
        return "TIER_BROKEN:brief-tier is missing beside desk-start"
    node = shutil.which("node")
    if not node:
        return "TIER_BROKEN:node is missing"
    with tempfile.TemporaryDirectory(prefix="start-gate-") as tmp:
        brief = write_brief(tmp, prompt)
        try:
            r = subprocess.run([node, tier, brief, "--model", model], capture_output=True, text=True, timeout=TIER_TIMEOUT, stdin=subprocess.DEVNULL)
        except subprocess.TimeoutExpired:
            return f"TIER_BROKEN:brief-tier ran past {TIER_TIMEOUT} seconds"
        except OSError as e:
            return f"TIER_BROKEN:brief-tier could not run ({type(e).__name__})"
    if r.returncode == 0:
        return None
    lines = [ln.strip() for ln in r.stderr.splitlines() if ln.strip()]
    if r.returncode != 65 or not lines:
        return f"TIER_BROKEN:brief-tier exited {r.returncode}{' with no line' if not lines else ''}"
    line = lines[-1]
    prefix = f"brief-tier: {brief}: "
    return line[len(prefix):] if line.startswith(prefix) else line


def run_gate(gate: str, prompt: str, timeout: float) -> str | None:
    """The row gate's refusal line, or None to let the start run."""
    node = shutil.which("node")
    if not node or timeout <= 1:
        return None
    with tempfile.TemporaryDirectory(prefix="start-gate-") as tmp:
        brief = write_brief(tmp, prompt)
        try:
            r = subprocess.run([node, gate, brief], capture_output=True, text=True, timeout=timeout, stdin=subprocess.DEVNULL)
        except (subprocess.TimeoutExpired, OSError):
            return None
    if r.returncode != 65:
        return None
    lines = [ln.strip() for ln in r.stderr.splitlines() if ln.strip()]
    if not lines:
        return None
    line = lines[-1]  # warnings come first, the refusal is last
    return line[len("row-gate: "):] if line.startswith("row-gate: ") else line


def decide(payload: object, started: float) -> str | None:
    global PHASE
    if not isinstance(payload, dict) or payload.get("hook_event_name") != "PreToolUse":
        return None
    if not is_start_tool(payload.get("tool_name")):
        return None
    tool_input = payload.get("tool_input")
    if not isinstance(tool_input, dict):
        return None
    prompt = tool_input.get("prompt")
    if not isinstance(prompt, str):
        return None
    text = NEWLINES.sub("\n", prompt[1:] if prompt.startswith("\ufeff") else prompt)
    explicit = EXPLICIT.search(text) is not None
    prose = unfenced(text)
    if not (explicit or TIER_LINE.search(prose) or TITLE.search(prose)):
        return None  # everyday work: no check runs

    PHASE = "tier"
    if len(prompt) > MAX_PROMPT:
        return TIER_BROKEN.format(why="the prompt is over 1 MiB")
    model, source = session_model(payload, tool_input)
    why = run_tier(text, model)
    if why is not None:
        if why.startswith("TIER_BROKEN:"):
            return TIER_BROKEN.format(why=why[len("TIER_BROKEN:"):])
        return TIER_MESSAGE.format(line=why, model=json.dumps(model), source=source)
    PHASE = "row"

    if not explicit:
        return None
    gate = helper_path("row-gate", "START_SESSION_GATE_BIN")
    if not gate:
        return None
    line = run_gate(gate, prompt, min(GATE_TIMEOUT, BUDGET - (time.monotonic() - started)))
    return ROW_MESSAGE.format(line=line) if line else None


def refuse(text: str) -> None:
    try:
        sys.stderr.write(text + "\n")
        sys.stderr.flush()
    except Exception:
        pass
    os._exit(2)


def on_signal(signum: int, *_: object) -> None:
    if PHASE == "tier":
        why = "the hook ran out of time" if signum == signal.SIGALRM else f"the hook was stopped by signal {signum}"
        refuse(TIER_BROKEN.format(why=why))
    os._exit(0)  # the row gate ran out of time or was stopped: let the start run


def main() -> int:
    started = time.monotonic()
    try:
        for sig in (signal.SIGALRM, signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
            signal.signal(sig, on_signal)
        signal.alarm(BUDGET + 1)
        refusal = decide(json.loads(sys.stdin.read() or "{}"), started)
    except BaseException as e:  # SystemExit and KeyboardInterrupt too
        if PHASE == "tier":  # the fail-closed check had begun
            refusal = TIER_BROKEN.format(why=f"internal error {type(e).__name__}")
        else:
            return 0
    if not refusal:
        return 0
    refuse(refusal)
    return 2


if __name__ == "__main__":
    sys.exit(main())
