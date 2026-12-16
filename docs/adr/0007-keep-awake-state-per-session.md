# 7. Keep-awake state per session

- Status: Accepted
- Date: 2026-12-16
- Deciders: Rocco Debellis

## Context

The whole Mac had one state file and one tracked `caffeinate`. With several
Claude Code sessions open, the first one to finish or ask for something stopped
it for all of them, until another session started its next tool. `stay_awake`
used the same file, so the `Stop` hook also ended an assertion that was
documented to last until the session ends.

## Decision

Each owner has its own state file and its own `caffeinate`:

- **Hooks**: the owner is `session_id` from the hook payload. `keep-awake` now
  reads the payload too.
- **MCP tools**: the owner is the server process, one per session.
- **No owner** (manual `keep-awake`): the shared `caffeinate.json`, as before.

The owner is hashed into the file name, never used as a path. macOS already
combines the assertions: the Mac stays awake while at least one is held, so no
reference counting is needed.

`mac-awake-mcp release` is a manual command and releases everything. `let_sleep`
releases only what `stay_awake` started in the same session.

## Consequences

- Sessions no longer affect each other.
- There can be one `caffeinate` per working session, plus one per `stay_awake`.
- `stay_awake` now outlives the end of a turn and an alert. It ends with
  `let_sleep`, its time cap or the end of the session.
- A session that crashes leaves a small state file. Its `caffeinate` still ends
  by TTL, and `status` or `release` removes the file.
