# Cross-platform audit (example-209)

Status of each platform-sensitive area on Windows, Linux and macOS. "Tested" means a test in
`npm test` covers it; CI (`.github/workflows/ci.yml`) is configured to run that suite on
`windows-latest`, `ubuntu-latest` and `macos-latest` with Node 22 and 24. Verification in
this change: Linux Node 20.20.2, 22.23.2 and 24.21.0, and Windows Node 22.23.1 with
`core.autocrlf=true`: 67 passed, 0 failed, 1 platform-specific skip on each. Windows also
checked for orphaned test processes after the suite. macOS and the hosted CI matrix have
not been executed; read macOS entries as coverage configured and reasoned from the code.

Legend: **ok** works, with a test or by inspection as noted · **gap** a known limit, documented ·
**bug** a defect, with a follow-up issue.

## Process lifetime (example-206)

| Area | Windows | Linux / macOS |
|---|---|---|
| Stop is bounded | ok, tested (forceful tree kill) | ok, tested (bounded graceful close) |
| Whole adapter tree killed on stop/shutdown | ok, tested (`taskkill /T /F`) | ok, tested (own process group, SIGTERM then SIGKILL) |
| Adapter behind a `.cmd` shim | ok, tested (Windows only, since shims don't exist elsewhere) | n/a |
| Adapter that exits on `session/close` or EOF, leaving children | ok, tested (no polite close; stdin closed after the kill) | ok, tested |
| Adapter that exits spontaneously (crash), leaving children | ok, tested (example-211: children swept by exact start-time proof) | ok (group kill), tested |
| Hub killed outright (SIGKILL, TerminateProcess) | ok, tested (example-210: the next hub recovers proven orphans) | ok, tested |

**Decision: `taskkill` plus the process table, not a Job Object.** A Job Object with
`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` would cover both of the cases `taskkill /T` cannot, but Node
has no API for one, so using it means a native addon (or an FFI dependency) compiled for every
Node ABI we support — still more than this is worth. Both cases are instead closed by reading the
process table (`src/process-table.ts`), which costs a spawned tool but no build step and no
native dependency: a PowerShell CIM query on Windows, `/proc` on Linux, `ps` elsewhere. It is
read at two moments only, startup orphan recovery (example-210) and an adapter exiting on its own
(example-211), never on a hot path. `taskkill /T` finds descendants by parent pid, so:

- On Windows `AgentRun.stop()` sends no `session/close` and goes straight to the tree kill, and
  it closes the adapter's stdin only after the kill. Otherwise an adapter that exits once its
  session closes, or on EOF, would unlink its children from the tree before taskkill reached
  them. The kill is forceful there anyway (Windows has no SIGTERM to handle), so the close
  bought nothing but that race. The cost: an adapter that saves state only on `session/close`
  doesn't get to. The bundled providers save sessions as they go, which resume after a hub
  restart already relies on. POSIX keeps the bounded polite close followed by SIGTERM.
- An adapter that exits spontaneously (a crash) while its children keep running leaves
  children `taskkill /T` can no longer link to a dead parent on Windows. On POSIX the process
  group outlives its leader, so the group kill still reaches them. **Fixed on Windows
  (example-211)**: the hub sees the `exit` event, notes the exact moment, and sweeps the process
  table for descendants of that pid. Reusing the dead adapter's pid is the hazard there, and
  the exit time closes it — a process that reused the pid can only have started *after* the
  adapter exited, so a candidate must have started while the adapter was alive. Windows reports
  process creation to 100 ns, so both bounds are exact and the query may take as long as it
  likes. Anything outside the window is reported, not killed.
- `killTree` waits at most the grace period for taskkill. If taskkill takes longer it is left to
  finish rather than killed, and since Windows does not end a child with its parent it completes
  even after the hub exits.

**Timing.** An MCP client closes the hub's stdin, waits 2 s, then sends SIGTERM (on Windows that is
an immediate `TerminateProcess`), then SIGKILL 2 s later. The hub shuts down on stdin close. Each
agent's stop waits up to `stopTimeoutMs` (default 500) for `session/close`, then up to the same
again for the tree to exit, and agents stop in parallel. On Windows the first wait is skipped.
So shutdown takes about 1 s even with
hung adapters, which is tested with three busy agents that ignore both `session/close` and
SIGTERM.

**POSIX process groups.** Adapters are spawned with `detached: true`, which on POSIX also means
`setsid`: they have no controlling terminal. Ctrl+C in a terminal reaches only the hub, which
stops them through its SIGINT handler. The hub handles SIGINT, SIGTERM and SIGHUP, plus SIGBREAK
on Windows. An adapter that moves its own children into another group or session escapes the
group kill.

**Hard kill: orphan recovery (example-210).** If the hub is killed outright, nothing runs to stop its
adapters. Most ACP adapters exit when their stdin closes, which happens when the hub dies, but
that depends on the adapter. Each spawned adapter is now recorded in
`<stateDir>/adapters/<agent_id>.<pid>.json` (`src/adapter-owners.ts`), and the next hub to start
ends the ones it can *prove* are orphaned. The two objections that stopped a plain pid file are
answered rather than ignored:

- **A sibling hub's adapters.** Several live hubs can share one state directory, so the owning
  hub's pid *and its own start identity* are recorded. A record whose hub is still running is
  left strictly alone; a record whose hub pid is live but is now a different process is treated
  as orphaned.
- **A reused pid.** The adapter's start identity is recorded too, read from the same process
  table. A mismatch means "already gone", never "kill it". A record whose identity could not be
  captured — the query is asynchronous, so a hub killed within a second or two of a dispatch
  leaves one — is **reported, never acted on**.

Records for another host sharing the directory are ignored, and recovery runs in the background
after the transport is up, so it never delays the first dispatch. With no records it costs
nothing at all: the process table is not read.

**The remaining limit.** Children of an orphaned adapter which has *itself* already exited are
reported (`possible_orphan_children`), not killed: with the parent gone there is no bound left
on when its pid might have been reused, so a candidate cannot be shown to be its child rather
than a stranger's. Killing an innocent process is worse than leaving one behind.

**Worth knowing when testing this.** Whether a hard-killed parent leaves a plain child behind is
the *host's* business, not the hub's. Measured on Windows 11: a child of a process ended with
`TerminateProcess` dies with it, because the launching host (a terminal, an IDE, a CI runner)
owns a job object the child joined; a `detached` child survives. On Linux and macOS it survives
either way. So `test/orphan-recovery.test.mjs` proves the kill path against a deliberately
detached orphan, and the end-to-end hard-kill test asserts the outcome that matters — nothing of
the dead hub's is left running once the next hub has started — reporting which path got there.

## Child processes other than adapters

| Area | Status |
|---|---|
| `onTurnEnd` hook (`src/hooks.ts`) | **gap, by design.** It is fire-and-forget (`detached`, `unref`) so a slow hook never delays a turn. It is not tracked, has no timeout, and is not killed at shutdown, because it may be delivering the very turn-end the hub is exiting after. Now spawned with `windowsHide`. The quoting defect is **fixed, tested** (example-213): reproduced on Windows, where `spawn(cmd.exe, ["/c", command])` had libuv escape the command's own `"` as `\"`, so a hook whose path was quoted did not run at all (`'\"C:\...\hook.cmd\"' is not recognized`). It is now `cmd.exe /d /s /c "<command>"` with `windowsVerbatimArguments`. |
| `agent_update` npm install (`src/updates.ts`) | **bounded, tested** (example-217). The *wait* now has a deadline (`AGENT_HUB_UPDATE_TIMEOUT_MS`, 10 min), not the install: on the deadline the hub stops waiting, unrefs npm and reports `outcome: "timeout"` with the pid still running. npm is deliberately **not** killed — interrupting `npm install` leaves `node_modules` half-written, which is worse than an out-of-date adapter — so the install may outlive the hub (Windows does not end a child with its parent; elsewhere the child is unref'd). Success is read off the installed versions on disk, never off npm's output, so a timeout or a non-zero exit can never be reported as a completed update. It works from paths with spaces, because the checkout is passed as `cwd` and never spliced into the command line, and the arguments are fixed package names. |

## Spawning adapters

| Area | Windows | Linux / macOS |
|---|---|---|
| Bundled adapters (`process.execPath` + resolved JS entry) | ok, no shell | ok |
| `.cmd`/`.bat` commands (`needsCmd`, `src/win-cmd.ts`) | **fixed, tested** (example-212). cmd.exe expanded `%VAR%` even inside double quotes, and a quoted argument ending in `\` reached the program with a literal `"`. Each `%` is now emitted between quoted runs as `^%`, and backslashes before any quote — the closing one included — are doubled. Everything else stays inside the quotes, because a shim's `%*` makes cmd.exe parse the tail a second time and a caret-escaped `&` would split the command on that pass. | n/a |
| `npx` fallback | ok (`npx.cmd`) | ok |
| Cursor lookup (`resolveCursorCommand`) | **fixed, tested** (example-214). Reproduced: with both npm shims in one PATH directory the bare name was picked and `spawn` failed with `ENOENT`. Candidates are now tried in `PATHEXT` order, with the bare name last — still reachable for an extensionless native binary, which `CreateProcess` can run. | ok |

## Signals

SIGINT and SIGTERM were already handled. SIGHUP (terminal closed) and, on Windows, SIGBREAK
(Ctrl+Break, console closed) now run the same bounded shutdown. Windows never delivers SIGTERM.

## Paths

| Area | Status |
|---|---|
| Home folder in tests | ok, tested. `USERPROFILE` is set alongside `HOME`, since `os.homedir()` reads USERPROFILE on Windows. HOMEDRIVE/HOMEPATH are not read by Node or preferred by git, so they are left alone. |
| Worktree cwd through a symlink, junction or 8.3 short name | **fixed, tested.** git reports the resolved top level, so an unresolved `cwd` (macOS `/var` → `/private/var`, or `C:\Users\RUNNER~1`) produced a relative path that climbed out of the worktree, putting the agent back in the original checkout. |
| Worktree path length (`MAX_PATH`) | **gap**. The worktree root is `<stateDir>/worktrees/<8 hex>`, which is short, but deep repos can still exceed 260 characters under a deep state dir. Git for Windows needs `core.longpaths=true` for those, and the hub does not set it. |
| Branch names from agent names | **fixed, tested** (example-215). A name containing `..` yielded a ref git refuses, so `git worktree add` failed. Consecutive dots now collapse to one and the trim runs again after truncation; every generated ref is checked with `git check-ref-format`, including punctuation-only names, non-ASCII names and the truncation boundary. |
| Case-insensitive comparison (`definitionDirs` dedupe) | **gap, harmless.** Paths are compared as strings, so a home folder reached by a different case or a symlink is listed twice in `search_path`. Definitions are still deduplicated by name. |
| `\\?\` and UNC `cwd` | Not tested or verified. The hub passes them through unchanged to `spawn` and `git -C`. |

## Line endings

| Area | Status |
|---|---|
| Worktree "has work?" check under `core.autocrlf=true` / `input` | ok, tested. An untouched worktree, with LF, CRLF and mixed blobs, is clean and removed on stop. The test repos pin `core.autocrlf=false` so the developer's global setting cannot change them. |
| Definition files saved with CRLF (and a BOM) | ok, tested. Same result as LF, persona included. |
| `test/fixtures/fake-acp-agent.cmd` | Checked out with CRLF everywhere (`.gitattributes`). |

## File handling

| Area | Status |
|---|---|
| `agents.json` / `wake-targets.json` write-then-rename | **fixed, tested** (example-216). Node opens files with `FILE_SHARE_DELETE`, so another hub reading the file does not block the rename, and no real antivirus or indexer lock was reproduced — so the decision was made by fault injection instead (`test/fs-retry.test.mjs`). Both writes now go through `replaceFileSync`, which retries `EPERM`/`EACCES`/`EBUSY` for about 2 s on Windows only, the same policy as the claim files. Replacement stays atomic, so a concurrent hub still reads either the whole old table or the whole new one, and the read-modify-write still keeps a sibling's records. A failure that outlives the retries is reported — `agent_status.state_not_persisted`, `agent_wake(action: "list").not_persisted` — rather than only logged, and the records this hub wrote are carried forward to the next write instead of being dropped by the next re-read. |
| Turn claims (`src/claims.ts`, example-226) | **fixed, tested.** On Windows 8 processes racing for one session gave zero winners: the winner's rewrite of its claim (rename over it) failed with `EPERM` while losers were reading that file, so it gave the claim up as `claim_failed`. Each claim-file operation now retries `EPERM`/`EACCES`/`EBUSY` for about 2 s on Windows only, which also covers a just-deleted claim whose name stays taken until its last reader closes it. The exclusive create is still `link(2)`, so a reader never sees a half-written claim. |

## Event bus and wake-ups

| Area | Status |
|---|---|
| Bind, HTTP long-poll, websocket, webhook | ok. Plain Node `http`/`ws` on 127.0.0.1, covered by the wake suites. |
| OpenCode port re-discovery | **gap**: Linux only (reads `/proc`). A macOS version would need `lsof -iTCP -sTCP:LISTEN -a -c opencode`, and a Windows one `Get-NetTCPConnection` joined to processes, both spawning a tool on every failed delivery. Not built. Re-register with the new URL instead. |

## Tests

`npm test` is `node test/run-tests.mjs`. It lists `test/*.test.mjs` itself, because Node 20 and
Windows shells don't expand the glob. It adds `--test-timeout` (default 120 s, from
`AGENT_HUB_TEST_TIMEOUT_MS`) where the runtime supports it (Node ≥ 20.11), and stops the whole run
after an overall deadline (default 15 min, from `AGENT_HUB_TEST_DEADLINE_MS`). A hung test fails
instead of blocking forever. CI then fails the job if any `fake-acp-agent` or `dist/index.js`
process outlived the suite.

## Follow-up issues

All nine follow-ups the audit raised (example-210 to example-218) are now closed, and each is described
in the table above that covers its area. The investigation tickets were treated as investigations:
example-213 and example-214 were reproduced on Windows before being fixed, and example-216 — where no real
antivirus or indexer lock could be reproduced — was decided by fault injection instead.

| Issue | Where it is covered | Evidence |
|---|---|---|
| [example-210](https://linear.app/example/issue/example-210) | Process lifetime — orphan recovery | `test/orphan-recovery.test.mjs` |
| [example-211](https://linear.app/example/issue/example-211) | Process lifetime — crashed-adapter children | `test/orphan-recovery.test.mjs` |
| [example-212](https://linear.app/example/issue/example-212) | Spawning adapters | `test/win-cmd.test.mjs` |
| [example-213](https://linear.app/example/issue/example-213) | Child processes other than adapters | `test/win-cmd.test.mjs` |
| [example-214](https://linear.app/example/issue/example-214) | Spawning adapters | `test/cursor-lookup.test.mjs` |
| [example-215](https://linear.app/example/issue/example-215) | Paths | `test/worktree.test.mjs` |
| [example-216](https://linear.app/example/issue/example-216) | File handling | `test/fs-retry.test.mjs` |
| [example-217](https://linear.app/example/issue/example-217) | Child processes other than adapters | `test/update-bounds.test.mjs` |
| [example-218](https://linear.app/example/issue/example-218) | Node support (below) | `test/bundled-adapters.test.mjs` |

## Node support

The advertised floor is **Node 22** (`package.json` engines `>=22`), because the bundled Claude
ACP adapter declares `>=22` and Node 20 went out of support in April 2026. A fake ACP adapter
passing on Node 20 proved nothing about the real ones, which was example-218's point, so
`test/bundled-adapters.test.mjs` starts each bundled adapter for real and completes the ACP
`initialize` handshake with it — no session, no prompt, no credentials and no tokens. The same
file keeps `package.json`, the CI matrix and the README's Requirements from drifting apart: CI may
not run a runtime below the floor, must include the floor itself, and the README must name both.

Verified on Windows 11, Node 22.23.1, `core.autocrlf=true` — 161 passed, 0 failed, 1
platform-specific skip, with no fixture process left behind. macOS and Linux coverage is the
hosted CI matrix.
