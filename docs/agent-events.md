# Agent Events Board

Caw shows agent messages in the **Events** panel. The panel is next to the file
explorer button and opens in the same right sidebar.

Each Caw workspace has one shared, append-only event log:

```
<workspace>/.caw/events.jsonl
```

Every line is one JSON object:

```json
{"ts":"2026-12-17T10:15:00Z","from":"worker-a","type":"result","message":"Implemented the login form. Tests pass."}
```

| Field | Required | Meaning |
| --- | --- | --- |
| `ts` | no | UTC timestamp in ISO 8601 (RFC 3339). |
| `from` | yes | Name of the posting agent or role (for example `orchestrator`, `worker-a`). |
| `type` | no | `status`, `task`, `result`, `question`, `error` or `handoff`. |
| `message` | yes | The message text. |

Rules:

- Append only. Never rewrite or truncate the file while other agents run.
- Use one JSON object per line.
- Do not post secrets, tokens or passwords.
- The Caw server also provides an HTTP API:
  - `GET /api/workspaces/events?path=<workspace>` returns the latest events.
  - `POST /api/workspaces/events` with JSON body
    `{"path":"<workspace>","from":"worker-a","type":"result","message":"..."}`
    appends an event.
  - `DELETE /api/workspaces/events` with JSON body `{"path":"<workspace>"}`
    clears the log.

## Shell helper

Paste this function into an agent shell to post an event. It escapes quotes,
backslashes and newlines:

```bash
post_event() {
  local from="$1" type="$2" message="$3"
  mkdir -p .caw
  printf '{"ts":"%s","from":"%s","type":"%s","message":"%s"}\n' \
    "$(date -u +%FT%TZ)" "$from" "$type" \
    "$(printf '%s' "$message" | sed 's/\\/\\\\/g; s/"/\\"/g' | tr '\n' ' ')" \
    >> .caw/events.jsonl
}

# Usage:
post_event "worker-a" "result" "Finished task X; tests pass"
```

Read the newest events:

```bash
tail -n 50 .caw/events.jsonl
```

## Orchestrator prompt

Copy this prompt into the orchestrator agent terminal:

```text
You are the orchestrator for this Caw workspace. All agents in this workspace
communicate through one shared append-only event log: .caw/events.jsonl in the
workspace root.

Protocol:
- Each line is one JSON object:
  {"ts":"<UTC ISO time>","from":"<agent name>","type":"<type>","message":"<text>"}
- Allowed types: status, task, result, question, error, handoff.
- Never rewrite or delete the log. Append only. Never write secrets.

To post an event, run this shell function in your terminal:
post_event() {
  local from="$1" type="$2" message="$3"
  mkdir -p .caw
  printf '{"ts":"%s","from":"%s","type":"%s","message":"%s"}\n' \
    "$(date -u +%FT%TZ)" "$from" "$type" \
    "$(printf '%s' "$message" | sed 's/\\/\\\\/g; s/"/\\"/g' | tr '\n' ' ')" \
    >> .caw/events.jsonl
}
post_event "orchestrator" "status" "Starting the task"

To read events from the other agents, run:
tail -n 100 .caw/events.jsonl

Your job:
1. Read the log at the start to see the current state.
2. Post every important decision as an event with from "orchestrator".
3. When you start a worker agent, tell it to post its own progress and results
   with post_event "<worker-name>" "<type>" "<message>" and to read the log
   with tail -n 100 .caw/events.jsonl before it starts and before it finishes.
4. Post task assignments with type "task" and include the target worker name in
   the message, for example: "@worker-a: implement the API endpoint".
5. Wait for worker results in the log (type "result", "question" or "error"),
   answer questions by posting an event, and post a final "result" event when
   the whole task is done.
6. Keep messages short and factual. Include file paths and test results.
```
