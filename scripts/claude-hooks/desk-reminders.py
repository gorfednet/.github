# Claude Code hook (UserPromptSubmit, SessionStart): in the Desk session only, print the owner's open
# checklist items as hook additional context, so the reply opens with what is waiting on him.
# Desk session = the input's session_id equals "session" in ~/.desk/desk-session.json. Missing, unreadable or
# non-matching: print nothing. Items = the "- [ ]" lines under "YOU:" up to the first blank line, in file
# order, at most 8, each cut to 300 characters (the last is an ellipsis when cut). More than 8 add a last line "+N more in the checklist". "- [x]" lines never print. Nothing open prints nothing.
# Prints only on change (plan row 1.471, cut 7): on UserPromptSubmit the items print only when they differ from what
# it last recorded for this session, in ~/.desk/desk-reminders-last.json ({"session", "sha"}). SessionStart (a new
# session, a resume, a compaction) always prints. A missing or unreadable record prints. Every Desk run records the
# current items, an empty list included, so items that close and open again print again.
# No network, no gh, no model call. It never blocks, never changes a tool call, and always exits 0.
# Test overrides: DESK_SESSION_FILE, DESK_CHECKLIST_FILE, DESK_REMINDERS_STATE_FILE.
import hashlib, json, os, sys

MAX_ITEMS = 8
MAX_CHARS = 300
HEADER = 'Owner open items (open the reply with these):'
DEFAULT_CHECKLIST = '~/Developer/gorfednet/ops/.claude/worktrees/desk-log/control/desk/checklist.md'
DEFAULT_STATE = '~/.desk/desk-reminders-last.json'
EVENTS = ('UserPromptSubmit', 'SessionStart')


def cut(line):
    return line if len(line) <= MAX_CHARS else line[:MAX_CHARS - 1] + '\u2026'


def open_items(text):
    items, in_you = [], False
    for line in text.splitlines():
        if not in_you:
            in_you = line.strip() == 'YOU:'
            continue
        if not line.strip():
            break
        if line.startswith('- [ ]'):
            items.append(cut(line.rstrip()))
    if len(items) > MAX_ITEMS:
        more = len(items) - MAX_ITEMS
        items = items[:MAX_ITEMS] + ['+%d more in the checklist' % more]
    return items


def last_printed(path):
    try:
        with open(path, encoding='utf-8') as f:
            rec = json.load(f)
        return rec if isinstance(rec, dict) else {}
    except Exception:
        return {}


def record(path, sid, sha):
    tmp = '%s.%d.tmp' % (path, os.getpid())
    try:
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump({'session': sid, 'sha': sha}, f)
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except Exception:
            pass


def context_for(inp, env=os.environ):
    sid = inp.get('session_id')
    event = inp.get('hook_event_name')
    if not sid or not isinstance(sid, str) or event not in EVENTS:
        return None
    session_file = env.get('DESK_SESSION_FILE') or os.path.expanduser('~/.desk/desk-session.json')
    with open(session_file, encoding='utf-8') as f:
        desk = json.load(f).get('session')
    if desk != sid:
        return None
    checklist = env.get('DESK_CHECKLIST_FILE') or os.path.expanduser(DEFAULT_CHECKLIST)
    with open(checklist, encoding='utf-8') as f:
        items = open_items(f.read())
    text = HEADER + '\n' + '\n'.join(items) if items else ''
    sha = hashlib.sha256(text.encode('utf-8')).hexdigest()
    state = env.get('DESK_REMINDERS_STATE_FILE') or os.path.expanduser(DEFAULT_STATE)
    last = last_printed(state)
    unchanged = last.get('session') == sid and last.get('sha') == sha
    record(state, sid, sha)
    if not text or (event == 'UserPromptSubmit' and unchanged):
        return None
    return text


def main():
    try:
        inp = json.loads(sys.stdin.read() or '{}')
        text = context_for(inp)
        if text:
            event = inp.get('hook_event_name')
            out = {'hookSpecificOutput': {'hookEventName': event, 'additionalContext': text}}
            sys.stdout.write(json.dumps(out) + '\n')
    except Exception:
        pass
    sys.exit(0)


if __name__ == '__main__':
    main()
