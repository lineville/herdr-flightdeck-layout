#!/usr/bin/env python3
"""Claude Code hook: publishes a session's built-in subagents to Herdr.

Claude Code runs its Agent (Task) subagents inside its own process, so Herdr has
no terminal for them. Wired to the PreToolUse (Agent|Task), SubagentStart,
SubagentStop, Stop, SessionStart and SessionEnd hooks, this keeps the label
`claude.subagents` on the session's terminal ($HC_TERMINAL_ID) set to a JSON
list of the running ones: [{"id", "title", "type", "at"}]. deck-spaces and
flightdeck draw a sub-agent for each. Outside Herdr it does nothing.

It prints nothing and always exits 0, so it never changes what Claude does.
"""
import fcntl
import json
import os
import shutil
import subprocess
import sys
import time

LABEL = "claude.subagents"
MAX_AGENTS = 12
MAX_TITLE = 60


def running(tasks):
    return [t for t in tasks or [] if t.get("type") == "subagent" and t.get("status") == "running" and t.get("id")]


def main():
    terminal = os.environ.get("HC_TERMINAL_ID")
    hc = shutil.which("hc") or os.path.expanduser("~/.local/bin/hc")
    if not terminal or not os.path.exists(hc):
        return
    event = json.load(sys.stdin)
    name = event.get("hook_event_name")
    folder = os.path.expanduser("~/.local/state/herdr-claude-subagents")
    os.makedirs(folder, exist_ok=True)
    path = os.path.join(folder, terminal.replace("/", "_") + ".json")
    with open(path, "a+") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        f.seek(0)
        try:
            state = json.load(f)
        except ValueError:
            state = {}
        agents = state.get("agents", [])
        pending = state.get("pending", [])
        before = json.dumps(agents)

        if name in ("SessionStart", "SessionEnd"):
            agents, pending = [], []
        elif name == "PreToolUse":
            tool = event.get("tool_input") or {}
            pending.append({"title": tool.get("description") or "", "type": tool.get("subagent_type") or ""})
            pending = pending[-MAX_AGENTS:]
        elif name == "SubagentStart" and event.get("agent_id"):
            kind = event.get("agent_type") or ""
            match = next((p for p in pending if p["type"] == kind), pending[0] if pending else None)
            if match:
                pending.remove(match)
            if not any(a["id"] == event["agent_id"] for a in agents):
                agents.append({"id": event["agent_id"], "title": (match or {}).get("title") or kind or "subagent",
                               "type": kind, "at": int(time.time())})
        elif name == "SubagentStop":
            agents = [a for a in agents if a["id"] != event.get("agent_id")]
        elif name == "Stop" and "background_tasks" in event:
            # The turn is over: only background subagents can still be running.
            alive = {t["id"] for t in running(event["background_tasks"])}
            agents = [a for a in agents if a["id"] in alive]
            pending = []

        # Claude's own list names every running background subagent; trust its titles.
        known = {a["id"]: a for a in agents}
        for t in running(event.get("background_tasks")):
            if name == "SubagentStop" and t["id"] == event.get("agent_id"):
                continue
            if t["id"] in known:
                known[t["id"]]["title"] = t.get("description") or known[t["id"]]["title"]
            else:
                agents.append({"id": t["id"], "title": t.get("description") or t.get("agent_type") or "subagent",
                               "type": t.get("agent_type") or "", "at": int(time.time())})
        for a in agents:
            a["title"] = a["title"][:MAX_TITLE]
        agents = agents[-MAX_AGENTS:]

        f.seek(0)
        f.truncate()
        json.dump({"agents": agents, "pending": pending}, f)
        f.flush()
        if json.dumps(agents) != before or name in ("SessionStart", "SessionEnd"):
            value = json.dumps(agents, separators=(",", ":")) if agents else ""
            subprocess.run([hc, "label", terminal, f"{LABEL}={value}"], stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, timeout=4)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        pass
