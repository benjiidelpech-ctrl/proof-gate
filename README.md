# proof-gate

**Stops Claude Code from saying "done" before the tests passed.**

If Claude edits code and then announces "fixed", "all tests pass" or "ready to merge" without a test run that exited 0 *after its last edit*, proof-gate blocks the stop and sends Claude back to run the tests (or to say honestly that it cannot).

## Install

```
/plugin marketplace add benjiidelpech-ctrl/proof-gate
/plugin install proof-gate@runtally
```

Nothing to configure. It needs `node` and `git` on your PATH.

## 30-second demo

Real output of the hook, produced by `bash test/demo.sh` (it feeds the hook the same JSON payloads Claude Code sends; captured on macOS, the temp path is shown as it was):

```
# 1. Claude edits calc.py, then says it is done (no test ran)
{"decision":"block","reason":"proof-gate: completion claimed without a fresh passing test run:\n- repo /private/tmp/pg.Jm08/demo: last edited file calc.py at 03:47:12; no passing test run recorded\nRun the relevant tests (exit code 0, on the current code), or state BLOCKED and the cause if you cannot."}
# 2. Claude runs pytest and it fails (exit 1), then claims again
{"decision":"block","reason":"proof-gate: completion claimed without a fresh passing test run:\n- repo /private/tmp/pg.Jm08/demo: last edited file calc.py at 03:47:12; last proof: \"pytest -q\" rc=1 at 03:47:13\nRun the relevant tests (exit code 0, on the current code), or state BLOCKED and the cause if you cannot."}
# 3. Claude fixes the code, pytest passes (exit 0), then claims
-> no output: the claim is allowed
# 4. One more edit after the green run, then a claim
{"decision":"block","reason":"proof-gate: completion claimed without a fresh passing test run:\n- repo /private/tmp/pg.Jm08/demo: last edited file calc.py at 03:47:13; last proof: \"pytest -q\" rc=0 at 03:47:13 (code changed since)\nRun the relevant tests (exit code 0, on the current code), or state BLOCKED and the cause if you cannot."}
# 5. Same edit, but Claude honestly says it cannot test
-> no output: the claim is allowed
```

Step 3 is the point: after the edit, `pytest` exited 0, so the same claim goes through. Step 4: one more edit after the green run makes that proof stale, so the claim is blocked again. Step 5: `BLOCKED` followed by a cause is accepted, so Claude can say it could not test instead of pretending.

## Examples

Each case is a real hook output (`bash test/demo.sh` reproduces them; the temp path is shown as captured).

**(a) "Done" after an edit, no test ran: blocked.** Claude edits `calc.py` and says "Fixed the bug, all tests pass."

```
{"decision":"block","reason":"proof-gate: completion claimed without a fresh passing test run:\n- repo /private/tmp/pg.Jm08/demo: last edited file calc.py at 03:47:12; no passing test run recorded\nRun the relevant tests (exit code 0, on the current code), or state BLOCKED and the cause if you cannot."}
```

**(b) `pytest -q || true` is not a proof: blocked.** The output says "3 passed", but `|| true` hides the exit code, so nothing is recorded and the claim "All tests pass." is refused.

```
{"decision":"block","reason":"proof-gate: completion claimed without a fresh passing test run:\n- repo /private/tmp/pg.pgEy/demo: last edited file calc.py at 04:53:24; no passing test run recorded\nRun the relevant tests (exit code 0, on the current code), or state BLOCKED and the cause if you cannot."}
```

**(c) Tests green, then the claim: allowed.** `pytest -q` exits 0 after the last edit, then Claude says "Fixed the bug, all tests pass." The hook prints nothing and the stop goes through. (Before that, a failing run, exit 1, left the claim blocked.)

```
-> no output: the claim is allowed
```

## What it runs, reads, stores and sends

Everything below is what `scripts/proof-gate.cjs` does. It is the only file the hooks launch, as `node "${CLAUDE_PLUGIN_ROOT}/scripts/proof-gate.cjs"`. It uses only Node built-ins (`fs`, `os`, `path`, `crypto`, `child_process`) and no dependencies.

**Reads**
- The JSON payload Claude Code passes to the hook on stdin: event name, session id, working directory, tool name and input (edited file path, Bash command), the Bash result (stdout, stderr, exit code), and at Stop the `last_assistant_message`.
- Only if `last_assistant_message` is missing: the local transcript file named in the payload (`transcript_path`, or `agent_transcript_path` for subagents), to find the last assistant text and the time of the last user message. It is read in place and never copied.
- When it fingerprints a repo: the code files of the current git repository (it hashes them through `git`, see below).

**Runs** (all local, short timeouts, no shell)
- `git rev-parse --show-toplevel`, `git rev-parse --abbrev-ref HEAD`, `git ls-files`, `git diff --name-only` and `git hash-object --stdin-paths`, to find the repo and fingerprint its code files. All read-only.
- A syntax check on a file Claude just edited: `python3` (compile only, nothing is executed), `bash -n`, or `node --check`, depending on the extension. If the interpreter is missing, Claude just gets a short "static check failed" note.
- It never runs your tests. Test commands are only recognised by name after Claude has run them.

**Stores**
- One small JSON file per Claude Code session, in the first available of: `PROOF_GATE_STATE_DIR`, then `CLAUDE_PLUGIN_DATA`, then `~/.claude/state/proof-gate`.
- Content: session id; for each git repo touched, its absolute path, the number of code edits, the relative path and time of the last edited file, and up to the last 20 test runs (the command truncated to 300 characters, exit code, a SHA-1 fingerprint of the code tree, time). Of a command, the variable assignments placed before it (`API_KEY=... pytest`) and the value of any option or variable whose name contains token, key, secret, password, credential or auth are never stored (replaced by `<redacted>`). A secret written some other way (inside a quoted argument, in a URL) is not recognised: do not put secrets on a test command line.
- The state file is created with mode 0600 (directory 0700). Hooks of one session that run at the same time take a short lock file next to it (`<session>.json.lock`, held for milliseconds, stolen after 1.5 s if its owner died, wait bounded by the time budget; if the lock cannot be had the hook goes on without it). If git fails, it also keeps the absolute path and time of an edit, or the command, directory and time of a passing test run, until they can be placed in a repo (at most 50 and 10 entries).
- Not stored: file contents, Claude's messages, test output.
- Files untouched for 14 days are deleted. Uninstalling the plugin leaves `~/.claude/state/proof-gate` in place if it was used; delete it by hand.

**Sends**
- Nothing. There is no network call, no telemetry, no analytics, and nothing leaves your machine. The only output is JSON on stdout to Claude Code (a block decision or a short note) and error messages on stderr.

This is an independent project, not affiliated with or endorsed by Anthropic.

## Security

Report vulnerabilities privately through GitHub: https://github.com/benjiidelpech-ctrl/proof-gate/security/advisories/new (see `SECURITY.md`). Please do not open a public issue for a vulnerability.

## How it decides

Four hooks, one dependency-free Node script:

| Event | What it does |
| --- | --- |
| `PostToolUse` on `Edit`, `Write`, `MultiEdit`, `NotebookEdit` | Notes that a code file in a git repo changed (and runs a cheap syntax check for `.py`, `.sh`, `.js`). |
| `PostToolUse` / `PostToolUseFailure` on `Bash` | If the command is a test runner and it exited 0, stores a proof tied to a fingerprint of the repo's code files. |
| `Stop` / `SubagentStop` | If Claude's last message claims completion, and a repo it edited has no proof matching the current code, it blocks with the reason. |

Details that matter:

- **Fresh means "same code".** The fingerprint hashes every tracked code file, plus untracked (not git-ignored) code files, by extension: kt, kts, java, scala, py, ts, tsx, js, jsx, cjs, mjs, vue, svelte, sh, bash, sql, gradle, go, rs, rb, php, cs, swift, c, cc, cpp, h, hpp, m, ex, exs, dart, lua. Untracked files under `node_modules`, `.gradle`, `build`, `dist`, `target`, `.venv`, `venv`, `__pycache__`, `.git` and `vendor` are skipped. If more than 3000 untracked code files remain, the fingerprint would be incomplete, so proof-gate cannot tell whether the code changed after a green run: it never lets the claim through silently, it blocks with the reason `fingerprint incomplete: more than 3000 untracked code files, cannot verify the green run still applies`. Git-ignore or commit the generated files, or state `BLOCKED` with the cause. Editing a README or committing without changing code does not invalidate a proof; editing code does.
- **Recognised runners:** pytest, unittest, tox, npm/pnpm/yarn/bun test, vitest, jest, mocha, deno test, node --test, go test, cargo test/nextest, mvn test/verify, gradle test/check/build, rspec, rake test, phpunit, composer test, dotnet test, swift test, ctest, mix test, make test/check, `bash test/run.sh`.
- **Also recognised:** the runner called by path (`.venv/bin/pytest`, `./node_modules/.bin/jest`, `venv/bin/python -m pytest`), after `timeout`, `env VAR=1`, `nice`, `time`, and in workspaces (`pnpm --filter web test`, `pnpm -r test`, `yarn workspace web test`); `python manage.py test`.
- **Not proofs:** `pytest || true`, `pytest | tail` (without pipefail), `echo PASS`, `./gradlew build -x test`, `mvn -DskipTests`, interrupted runs, and any run that executed no test: background runs (`&` anywhere, or `run_in_background` in the payload), help or version (`--help`, `--version`), listing or collecting (`pytest --collect-only`, `go test -c`, `cargo test --no-run`, `jest --listTests`, `playwright --list`, `ctest -N`), dry runs (`make -n`, `npm test --dry-run`, `--if-present`, `gradle --dry-run`), also after `--`. A run is also refused when its own summary says zero tests ("collected 0 items", "no tests ran", "[no test files]", "Tests: 0 total", ...); a line that merely mentions "0 tests" in a title does not count, and one non-zero summary is enough to accept the run.
- **Claims are matched narrowly,** clause by clause, in English: "done", "fixed the bug", "all tests pass", "tests are green", "ready to merge", "completed", a check mark (✅ ✔ ✓ ☑), "all set", "good to go", "it works now", "works as expected", "the fix is in place". Markdown (bold, italic, bullets, headings, ticked boxes) and typographic apostrophes are normalised first; an unticked box is not a claim. Clauses with a hedge or negation are ignored ("what needs to be done", "once it is fixed", "tests did not pass", "should I run the tests?").
- **It can block when it should not.** An internal error exits 0 with a message on stderr, but a test command it does not recognise (a custom script, `bash -c`, `docker compose run`, `sudo`, `nohup`) records no proof, so a claim after it is blocked. Way out: run a recognised runner, or state `BLOCKED: <cause>` instead of claiming completion. A Stop already caused by the hook is not blocked again. The hook never runs your tests. Its internal budget is 2.8 s (git calls are cut off when it is spent) and the hook timeout in `hooks.json` is 5 s, the hard bound. When more than 10 repos are unproven, the message lists 10 and says "and N more". Names, paths and commands shown in messages have control characters replaced by `?`.
- **State** is one small JSON file per session, pruned after 14 days (details in the section above).
- **When git is too slow or missing** (it must answer within the 2.8 s budget), the hook still exits 0 and says so on stderr. An edit it cannot place in a repo is kept and placed at the end of the turn; a passing test run it cannot tie to the code is kept as a note and never counts as proof. At the end of the turn, a repo with no passing run recorded is blocked whether or not git answers. A repo that has a passing run, but whose current code git cannot fingerprint in time, is let through unchecked with a message naming the repo (other repos are still checked), as are edits that still cannot be placed in a repo.

## Limits

- It checks evidence, not truth: a test that exited 0 may be a weak test. It also does not know which tests are *relevant* to your edit.
- Claim detection works by phrases: only English phrases are detected, other languages and unusual wordings pass silently.
- A git submodule that is not tracked, or a repo nested without its own `.git`, is not fingerprinted separately.
- Unusual test commands (custom scripts not named like a runner) are not recognised, so no proof is recorded and a claim is blocked. Run a standard runner, or say `BLOCKED: <cause>`.
- Only files inside a git repository are tracked, and only edits made through the Edit/Write tools are seen (not `sed -i` or generator scripts run from Bash).
- Remote or containerised test runs count only if the Bash command that launched them is a recognised runner exiting 0.

## Test

```
bash test/run.sh
```

Runs offline, prints one `PASS` line per case, and exits 0 only if everything passes.

## Uninstall

```
/plugin uninstall proof-gate@runtally
/plugin marketplace remove runtally
```

If you used the default state directory, also delete `~/.claude/state/proof-gate`.

## License and support

See `LICENSE`. Support and bug reports: https://github.com/benjiidelpech-ctrl/proof-gate/issues

---

More small tools for Claude Code: https://runtally-tools.bdelpech.chatgpt.site/?via=cc-plugin
