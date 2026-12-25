#!/usr/bin/env python3
"""Mine Claude Code transcripts for recurring failure signals.

Usage: mine_history.py OUT_DIR [PROJECTS_DIR]
Writes OUT_DIR/user_messages.tsv (every human/agent-authored prompt) and
OUT_DIR/tool_errors.tsv (every failed tool call with the command that caused it).
Output contains private transcript text: keep OUT_DIR out of the repo.
"""
import json, os, sys, glob, re

out = sys.argv[1]
root = sys.argv[2] if len(sys.argv) > 2 else os.path.expanduser("~/.claude/projects")
os.makedirs(out, exist_ok=True)
um = open(os.path.join(out, "user_messages.tsv"), "w")
te = open(os.path.join(out, "tool_errors.tsv"), "w")

def flat(s, n):
    return re.sub(r"\s+", " ", s)[:n]

for path in sorted(glob.glob(os.path.join(root, "*", "**", "*.jsonl"), recursive=True)):
    rel = os.path.relpath(path, root)
    proj = re.sub(r"^-home-[^-]+-+(t3-worktrees-|t3-scratch-|t3-projects-|Developer-)?", "", rel.split(os.sep)[0])
    proj = re.sub(r"-t3-[0-9a-f]{8}-[0-9a-f]{16}$", "", proj)
    sub = "sub" if "subagents" in rel else "top"
    sid = os.path.basename(path)[:8]
    calls = {}
    try:
        lines = open(path, errors="replace")
    except OSError:
        continue
    for line in lines:
        try:
            d = json.loads(line)
        except ValueError:
            continue
        t = d.get("type")
        if t not in ("user", "assistant"):
            continue
        content = (d.get("message") or {}).get("content")
        ts = (d.get("timestamp") or "")[:16]
        if t == "assistant" and isinstance(content, list):
            for b in content:
                if b.get("type") == "tool_use":
                    calls[b["id"]] = (b["name"], flat(json.dumps(b.get("input", {})), 400))
        elif t == "user":
            if isinstance(content, str):
                blocks = [{"type": "text", "text": content}]
            else:
                blocks = content or []
            for b in blocks:
                if b.get("type") == "text" and not d.get("isMeta"):
                    txt = b["text"]
                    if txt.startswith(("<system-reminder", "<task-notification", "<local-command", "Caveat:")):
                        continue
                    um.write(f"{ts}\t{proj}\t{sub}\t{sid}\t{flat(txt, 1500)}\n")
                elif b.get("type") == "tool_result" and b.get("is_error"):
                    c = b.get("content")
                    if isinstance(c, list):
                        c = " ".join(x.get("text", "") for x in c if isinstance(x, dict))
                    name, inp = calls.get(b.get("tool_use_id"), ("?", ""))
                    te.write(f"{ts}\t{proj}\t{sub}\t{sid}\t{name}\t{inp}\t{flat(str(c), 500)}\n")
