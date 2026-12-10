# debugging recipes — traps already stepped in

## windows traps

- **CRLF**: patch scripts must normalize `\r\n` -> `\n` on read, write LF.
  edit tool needs exact bytes. python byte-patch most reliable.
- **heredoc escape mangling**: bash heredocs EAT backslashes before python
  sees them. never patch regexes via `python - <<EOF`. write the patch as
  a .py FILE with the write tool, then execute it. (bitten 3x, 2026-12-09/10)
- **byte literals with CR/LF in source**: never write b"<CR><LF>" — use
  explicit byte compares (w[0]==13 && w[1]==10). silent-hung every request once.
- **EPERM teardown**: tests rmSync temp dirs while grandchild processes hold
  handles. cleanup = best-effort with retries, never fail tests on teardown.
- **bash /tmp != node /tmp**: git-bash /tmp is not where node resolves it.
  use real windows paths in cross-shell tests.
- **node src/cli.mjs is a LIBRARY** — entry point is bin/clik-agent.mjs.
  spawning src directly = exits 0 instantly doing nothing (fake-pass trap).

## node traps

- `req.on("close")` fires on NORMAL completion in node >=13. client
  disconnect detection must use `req.socket.once("close")`. round 39 bug
  destroyed every race upstream for 1.5h.
- spawn argv limits: windows cmdline ~32k. big prompts must pipe via stdin.
- child stdin: spawned agents reading stdin hang forever if parent never
  closes the pipe. test harnesses must `cp.stdin.end()`.

## fleet debugging

- FLEET_DEBUG=1 env = live silence/stdout instrumentation.
- silence-kill design: children die on quiet, not clock. 45s floor because
  free-lane first-token latency hits 5-25s. hard cap 4x.
- sibling shield: parallel children share cwd — pin the specific child
  session file or one child's progress hides another's death.
