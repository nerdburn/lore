#!/usr/bin/env python3
"""Run lore tickets through an enso project, one enso task per ticket.

Two entry points, both model-free:

  lore_bridge.py dispatch     scheduled (an enso command job): heartbeat, start
                              tickets assigned to the agent, reconcile the rest
  lore_bridge.py transition   enso project hook `after_transition`: write each
                              stage change back to the ticket

A ticket is never run twice at once. Two guards, either of which is enough:
lore gives a ticket one claim (`lore work claim` exits 3 when it is held), and
enso refuses a second unfinished task for the ticket
(`enso task add --unique-ref lore:<KEY>`).

Configuration (environment):
  LORE_PROJECT    lore project name (`lore -p`)                      required
  LORE_HOLDER     the name this runner claims under, e.g. enso:athena required
  LORE_ASSIGNEE   tickets assigned to this name are started           dispatch
  ENSO_PROJECT    enso project key new tasks go to                    dispatch
  ENSO_WORKSPACE  enso workspace (enso sets it for jobs and hooks)    required
  LORE_QUEUE_LABEL  optional committed queue in Lore rank order, including unassigned work
  LORE_MAX_NEW    most tickets to start per run (default 3)
  LORE_MAX_IN_FLIGHT  concurrent tickets per runner/assignee in this project (default 1)
  LORE_STATUS_MAP JSON {"<enso stage>": "<lore status>"} overriding the defaults
  LORE_BIN / ENSO_BIN  executables (default: lore / enso)

Standard library only; python3 3.9+.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys

FINISHED = ("done", "cancelled")
STATUS = {"backlog": "todo", "blocked": "blocked", "build": "in_progress", "review": "review", "qa": "review", "merge": "review", "deploy": "review"}
DEFERRED = 4  # rank or capacity changed before the dispatch claim
HELD = 3  # `lore work claim` / `release`: someone else holds the ticket


def env(name: str, default: str | None = None) -> str:
    value = os.environ.get(name, default)
    if not value:
        sys.exit(f"lore_bridge: set {name}")
    return value


def run(cmd: list[str], stdin: str | None = None) -> subprocess.CompletedProcess[str]:
    return subprocess.run(cmd, input=stdin, capture_output=True, text=True)


def last_json(text: str):
    """The JSON document a CLI printed, pretty-printed or not, after any log lines.

    lore and enso print `--json` results indented over many lines, so a single line can
    be a fragment that is itself valid JSON (a bare string inside an array). Parse the
    whole output first, then the tail starting at the last line that opens an object or
    array.
    """
    text = text.strip()
    try:
        return json.loads(text)
    except ValueError:
        pass
    lines = text.splitlines()
    for start in range(len(lines) - 1, -1, -1):
        if lines[start][:1] in "{[":
            try:
                return json.loads("\n".join(lines[start:]))
            except ValueError:
                continue
    return None


def lore(*args: str, ok: tuple[int, ...] = (0,)) -> tuple[int, object]:
    proc = run([os.environ.get("LORE_BIN", "lore"), *args, "-p", env("LORE_PROJECT")])
    if proc.returncode not in ok:
        raise RuntimeError(f"lore {' '.join(args[:3])}: {proc.stderr.strip() or proc.stdout.strip()}")
    return proc.returncode, last_json(proc.stdout)


def enso(*args: str, stdin: str | None = None) -> tuple[int, object, str]:
    proc = run([os.environ.get("ENSO_BIN", "enso"), *args, "--workspace", env("ENSO_WORKSPACE"), "--json"], stdin)
    return proc.returncode, last_json(proc.stdout), proc.stderr.strip() or proc.stdout.strip()


def status_for(stage: str) -> str:
    table = {**STATUS, **json.loads(os.environ.get("LORE_STATUS_MAP", "{}"))}
    return table.get(stage, "in_progress")


def lore_key(task: dict) -> str | None:
    for ref in task.get("refs") or []:
        if ref.get("kind") == "lore":
            return str(ref.get("value"))
    return None


class DispatchDeferred(Exception):
    """The ranked queue or available capacity changed before the claim."""


def claim(key: str, *, fresh: bool = False, **fields: str | None) -> bool:
    """Take or confirm the claim; False when someone else holds the ticket."""
    args = ["work", "claim", key, "--holder", env("LORE_HOLDER"), "--json"]
    for flag, value in fields.items():
        if value:
            args += [f"--{flag}", value]
    if fresh:
        args += ["--next-for", env("LORE_ASSIGNEE"), "--max-in-flight", env("LORE_MAX_IN_FLIGHT", "1")]
        if label := os.environ.get("LORE_QUEUE_LABEL"):
            args += ["--queue-label", label]
    code, result = lore(*args, ok=(0, HELD, DEFERRED))
    if code == DEFERRED:
        raise DispatchDeferred(result["deferred"])
    return code == 0


def release(key: str, reason: str, ref: str | None = None, status: str | None = None) -> None:
    args = ["work", "release", key, "--holder", env("LORE_HOLDER"), "--reason", reason, "--json"]
    if ref:
        args += ["--ref", ref]
    if status:
        args += ["--status", status]
    lore(*args, ok=(0, HELD))


def start(ticket: dict, *, fresh: bool = False) -> str:
    """Claim the ticket, then create its enso task. Returns a line for the log."""
    key = ticket["key"].upper()
    if not claim(key, fresh=fresh, stage="queued"):
        return f"{key}: held by someone else, skipped"
    body = "\n\n".join(filter(None, [
        (ticket.get("description") or "").strip(),
        f"Lore ticket: {key}" + (f" (priority {ticket['priority']})" if ticket.get("priority") else ""),
        "Sources:\n" + "\n".join(f"- {s}" for s in ticket["sources"]) if ticket.get("sources") else "",
    ]))
    code, out, err = enso("task", "add", f"{key}: {ticket['title']}", "--project", env("ENSO_PROJECT"), "--body-file", "-", "--unique-ref", f"lore:{key}", stdin=body)
    task = out if code == 0 else (out or {}).get("existing") if isinstance(out, dict) else None
    if not isinstance(task, dict) or not task.get("ref"):
        release(key, f"could not create the enso task: {err[:300]}")
        return f"{key}: enso refused the task ({err[:120]}); claim released"
    stage = str(task.get("stage") or "")
    claim(key, ref=task["ref"], stage=stage, status=status_for(stage))
    return f"{key}: {'started as' if code == 0 else 'already running as'} {task['ref']} ({stage})"


def reconcile(ticket: dict) -> str | None:
    """Bring one of our claims back in line with its enso task, in case a hook was missed."""
    key, held = ticket["key"].upper(), ticket["claim"]
    ref = held.get("ref")
    if not ref:
        return start(ticket)  # a run that died between the claim and the task
    code, task, err = enso("task", "show", ref)
    if code != 0 or not isinstance(task, dict):
        return f"{key}: cannot read enso task {ref} ({err[:120]}); claim left as is"
    stage = str(task.get("stage") or "")
    if stage == "done":
        release(key, f"{ref} finished", ref=ref, status="done")
        return f"{key}: {ref} done; released"
    if stage == "cancelled":
        release(key, f"{ref} was cancelled", ref=ref)
        return f"{key}: {ref} cancelled; released"
    if ticket.get("state") == "closed":
        # A person closed the ticket while it was running: stop the work, then let go.
        message = f"{key} was closed in lore"
        enso("task", "stop", ref, "--message", message)
        code, _, err = enso("task", "drop", ref, "--message", message)
        if code != 0:
            return f"{key}: closed in lore but {ref} is still running ({err[:120]}); will retry"
        release(key, f"{ref} dropped: the ticket was closed", ref=ref)
        return f"{key}: closed in lore; {ref} dropped and released"
    if stage != held.get("stage"):
        claim(key, ref=ref, stage=stage, status=status_for(stage))
        return f"{key}: caught up to {ref} ({stage})"
    return None


def carries_label(ticket: dict, label: str) -> bool:
    wanted = " ".join(label.lower().split())
    return any(" ".join(value.lower().split()) == wanted for value in ticket.get("labels") or [])


def queue_candidates(tickets: list[dict], assignee: str, label: str) -> list[dict]:
    ready = []
    for ticket in tickets:
        if ticket.get("status") != "todo" or ticket.get("claim"):
            continue
        owner = (ticket.get("assignee") or "").strip().lower()
        if label:
            if not carries_label(ticket, label) or carries_label(ticket, "no-agent") or owner not in ("", assignee):
                continue
        elif owner != assignee:
            continue
        ready.append(ticket)
    return ready


def queue_preview() -> None:
    label = env("LORE_QUEUE_LABEL")
    _, tickets = lore("work", "list", "--json")
    ready = queue_candidates(tickets, env("LORE_ASSIGNEE").strip().lower(), label)
    for ticket in tickets:
        if carries_label(ticket, label) and ticket not in ready:
            reason = ticket.get("status") if ticket.get("status") != "todo" else (
                "claimed" if ticket.get("claim") else "no-agent" if carries_label(ticket, "no-agent") else ticket.get("assignee"))
            print(f"{ticket['key']}: skipping ({reason})")
    print("Eligible in Lore rank order: " + (", ".join(t["key"] for t in ready) or "none"))


def dispatch() -> None:
    holder, assignee = env("LORE_HOLDER"), env("LORE_ASSIGNEE").lower()
    lore("work", "renew", "--holder", holder, "--json")
    _, tickets = lore("work", "list", "--all", "--json")
    lines: list[str] = []
    for t in tickets or []:
        if (t.get("claim") or {}).get("holder") == holder:
            line = reconcile(t)
            if line:
                lines.append(line)
    fresh = queue_candidates(tickets or [], assignee, os.environ.get("LORE_QUEUE_LABEL", ""))
    for t in fresh[: int(os.environ.get("LORE_MAX_NEW", "3"))]:
        try:
            lines.append(start(t, fresh=True))
        except DispatchDeferred as deferred:
            lines.append(str(deferred))
            break
    print("\n".join(lines) if lines else "nothing to do")


def transition() -> None:
    ref, stage = env("ENSO_TASK"), env("ENSO_TO_STAGE")
    code, task, err = enso("task", "show", ref)
    if code != 0 or not isinstance(task, dict):
        sys.exit(f"lore_bridge: cannot read {ref}: {err}")
    key = lore_key(task)
    if not key:
        return  # not a lore ticket
    message = os.environ.get("ENSO_MESSAGE", "").strip()
    if stage == "done":
        release(key, message[:500] or f"{ref} finished", ref=ref, status="done")
    elif stage == "cancelled":
        release(key, message[:500] or f"{ref} was cancelled", ref=ref)
    else:
        if not claim(key, ref=ref, stage=stage, status=status_for(stage), reason=message[:500] or None):
            sys.exit(f"lore_bridge: {key} is held by someone else; {ref} should not be running")
        if stage == "blocked" and message:
            lore("work", "comment", key, f"Blocked at {os.environ.get('ENSO_FROM_STAGE', '?')} ({ref}): {message}", "--by", env("LORE_HOLDER"))
    print(f"{key}: {ref} → {stage}")


if __name__ == "__main__":
    commands = {"dispatch": dispatch, "transition": transition, "queue-preview": queue_preview}
    if len(sys.argv) != 2 or sys.argv[1] not in commands:
        sys.exit("usage: lore_bridge.py dispatch | transition | queue-preview")
    commands[sys.argv[1]]()
