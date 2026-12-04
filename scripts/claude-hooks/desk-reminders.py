# Claude Code hook (UserPromptSubmit, SessionStart): in the Desk session only, print the owner's open
# checklist items as hook additional context, so the reply opens with what is waiting on him.
# Desk session = the input's session_id equals "session" in ~/.desk/desk-session.json. Missing, unreadable or
# non-matching: print nothing. Items = the "- [ ]" lines under "YOU:" up to the first blank line, in file
# order, at most 8, each cut to 200 characters. "- [x]" lines never print. Nothing open prints nothing.
# No network, no gh, no model call. It never blocks, never changes a tool call, and always exits 0.
# Test overrides: DESK_SESSION_FILE, DESK_CHECKLIST_FILE.
import json, os, sys

MAX_ITEMS = 8
MAX_CHARS = 200
HEADER = 'Owner open items (open the reply with these):'
DEFAULT_CHECKLIST = '~/Developer/gorfednet/ops/.claude/worktrees/desk-log/control/desk/checklist.md'


def open_items(text):
    items, in_you = [], False
    for line in text.splitlines():
        if not in_you:
            in_you = line.strip() == 'YOU:'
            continue
        if not line.strip():
            break
        if line.startswith('- [ ]'):
            items.append(line.rstrip()[:MAX_CHARS])
    return items[:MAX_ITEMS]


def context_for(inp, env=os.environ):
    sid = inp.get('session_id')
    if not sid or not isinstance(sid, str):
        return None
    session_file = env.get('DESK_SESSION_FILE') or os.path.expanduser('~/.desk/desk-session.json')
    with open(session_file, encoding='utf-8') as f:
        desk = json.load(f).get('session')
    if desk != sid:
        return None
    checklist = env.get('DESK_CHECKLIST_FILE') or os.path.expanduser(DEFAULT_CHECKLIST)
    with open(checklist, encoding='utf-8') as f:
        items = open_items(f.read())
    if not items:
        return None
    return HEADER + '\n' + '\n'.join(items)


def main():
    try:
        inp = json.loads(sys.stdin.read() or '{}')
        text = context_for(inp)
        if text:
            event = inp.get('hook_event_name')
            if event in ('UserPromptSubmit', 'SessionStart'):
                out = {'hookSpecificOutput': {'hookEventName': event, 'additionalContext': text}}
                sys.stdout.write(json.dumps(out) + '\n')
    except Exception:
        pass
    sys.exit(0)


if __name__ == '__main__':
    main()
