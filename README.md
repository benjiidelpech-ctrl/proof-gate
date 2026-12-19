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

One dependency-free Node script, run for four events (`Stop` and `SubagentStop` share a row):

| Event | What it does |
| --- | --- |
| `PostToolUse` on `Edit`, `Write`, `MultiEdit`, `NotebookEdit` | Notes that a code file in a git repo changed (and runs a cheap syntax check for `.py`, `.sh`, `.js`). |
| `PostToolUse` / `PostToolUseFailure` on `Bash` | If the command is a test runner and it exited 0, stores a proof tied to a fingerprint of the repo's code files. |
| `Stop` / `SubagentStop` | If Claude's last message claims completion, and a repo it edited has no proof matching the current code, it blocks with the reason. |

Details that matter:

- **Fresh means "same code".** The fingerprint hashes every tracked code file, plus untracked (not git-ignored) code files, by extension: kt, kts, java, scala, py, ts, tsx, js, jsx, cjs, mjs, vue, svelte, sh, bash, sql, gradle, go, rs, rb, php, cs, swift, c, cc, cpp, h, hpp, m, ex, exs, dart, lua. Untracked files under `node_modules`, `.gradle`, `build`, `dist`, `target`, `.venv`, `venv`, `__pycache__`, `.git` and `vendor` are skipped. If more than 3000 untracked code files remain, the fingerprint would be incomplete, so proof-gate cannot tell whether the code changed after a green run: it never lets the claim through silently, it blocks with the reason `fingerprint incomplete: more than 3000 untracked code files, cannot verify the green run still applies`. Git-ignore or commit the generated files, or state `BLOCKED` with the cause. Editing a README or committing without changing code does not invalidate a proof; editing code does.
- **Recognised runners:** pytest, unittest, tox, npm/pnpm/yarn/bun test, vitest, jest, mocha, deno test, node --test, go test, cargo test/nextest, mvn test/verify, gradle test/check/build, rspec, rake test, phpunit, composer test, dotnet test, swift test, ctest, mix test, make test/check, `bash test/run.sh`.
- **Also recognised:** the runner called by path (`.venv/bin/pytest`, `./node_modules/.bin/jest`, `venv/bin/python -m pytest`), after `timeout`, `env VAR=1`, `nice`, `time`, and in workspaces (`pnpm --filter web test`, `pnpm -r test`, `yarn workspace web test`); `python manage.py test`.
- **What counts as a proof.** proof-gate refuses only what the output says: a line refuses a run only when it says that no test passed; a positive count of passed tests is a proof; otherwise the exit code decides. Everything else is ignored: the exit code decides. In detail:
  - *A positive count of passed tests is a proof, under any command* (pytest "2 passed in 0.1s", unittest "Ran 4 tests ... OK", cargo "test result: ok. 3 passed", go "ok pkg 0.005s" or "(cached)", node "# pass 2", jest/vitest/mocha/rspec/Maven/dotnet/phpunit/deno/ctest/swift/mix/playwright summaries, Gradle `:test` that ran, `:test UP-TO-DATE` or `:test FROM-CACHE`). Skipped, ignored, pending, filtered and xfailed tests are not passed tests; with several modules or crates, one with passed tests is enough; in Go, one `ok` line without `[no tests to run]` is enough, and `go test -v` also needs a `--- PASS` line. A runner that prints a zero line and, separately, a success line (`swift test` with Swift Testing prints XCTest's "Executed 0 tests", then "Test run with 4 tests passed"; Turborepo prints one package's "No tests found" next to another's "2 passed") is a proof as soon as one line counts passed tests.
  - *A run is refused when its output says one of four things, whatever the command:* (1) a written count of zero passed tests ("0 passing", "test result: ok. 0 passed", "Tests run: 0", "Executed 0 tests", "# pass 0", "Found 0 test(s)."), or a whole line that counts only tests, with or without ran, run, executed or passed, and the count is zero ("0 tests", "0 tests run", "Ran 0 tests", "0 tests passed", "[  PASSED  ] 0 tests.", "Tests  no tests"); (2) only tests that were not executed, named by their word (skipped, pending, ignored, todo, deselected, xfailed, excluded, filtered), with no passed count, and if a total is written, entirely covered by them ("Tests: 3 skipped, 3 total", "2 deselected in 0.01s", "no tests ran in 0.01s"); (3) a phrase of absence: [there are] no [matching] test, spec, test file or test case followed by found, matched, to run, ran, executed, collected, selected, available or discovered ("No tests found", "No test matches the given testcase filter"), Maven's "Tests are skipped.", "make: Nothing to be done for 'test'." or "make: 'test' is up to date." (top-level `make` only, not `make[1]`), pnpm's "No projects matched the filters", Gradle's `NO-SOURCE` on a task that runs tests (`:test`, `:app:integrationTest`; not `processResources`, `compileTestJava`...), Go's `[no tests to run]`; (4) an announcement of tests with no execution, only if the command names the tool that prints it (`pytest --collect-only`: "collected 12 items"; `cargo test -- --list`; `node --test`: "# tests 2"; `manage.py test`: "Found 5 test(s)."; `cargo nextest`: "Starting 5 tests across 2 binaries").
  - *A line that does not say it is ignored.* "12 tests in 0.4s", "5 tests", "5 tests run", "0 tests failed", "0 tests skipped", "Found 0 tests with problems", "36 assertions in 0.01s", "Tests: 12 total", "Test result: OK", "100% tests passed", "5 tests ok", "Results: all ok", "# tests 2" under a script, "Found 5 tests": none says that no test passed, so the exit code decides. A word that is not a test word ("ok", "checks", "assertions") never turns a count into zero. The same goes for a line only one tool prints when the command does not name it: "0 passed", "N skipped", "Total tests: N", "running N tests", "collected N items", "N pass" say zero only under playwright, dotnet, cargo, pytest, bun, ava or busted. Lines beginning with Suite, Test Suites, Test Files, Snapshot, Assertions, Check or Test Case are ignored.
  - *Unknown success lines:* a count followed by `passed`, `passing` or `succeeded` in a format the table does not know ("7 passed", "3 tests passing") is read as that many passed tests, so "0 passed, 0 failed" in an unknown format is refused; a bare "0 passed" line is read only by the tool that prints it (pytest, or a script's own line is ignored): proof-gate prefers the reading that does not block an honest run.
- **Not proofs:** `pytest || true`, `pytest | tail` (without pipefail), `echo PASS`, `./gradlew build -x test`, `mvn -DskipTests`, interrupted runs, background runs (`&` anywhere, or `run_in_background` in the payload), help or version, listing or collecting (`--collect-only`, `go test -c`, `cargo test --no-run`, `jest --listTests`, `ctest -N`), dry runs (`make -n`, `--dry-run`, `--if-present`), also after `--`, and every run whose output shows zero executed tests as described above.
- **What the output cannot tell (so these runs may be accepted):** `npm test` that only runs `eslint .` or `tsc` (rc 0, no test line); a silent `bash test/run.sh`; `pnpm -r test` or `make test` with nothing to run when the message is not one of the forms above (pnpm's "Scope: all 0 workspace projects", a make recipe that does nothing); outputs translated into another language; a banal line such as "3 skipped" when the tool that printed it is hidden behind `npm test` or a script; any unknown-format line that says `N passed` with N above zero, even if the runner skipped most of its tests; `go test` without `-v` when every test skips itself (`ok pkg 0.009s`); `node --test --test-name-pattern=<nothing matches>` (node counts the file as one passing test); `django-admin test` and `setup.py test` (not recognised as runners); output reduced by `| tail` or `2>&1 | tail`. Say `BLOCKED: <cause>` rather than rely on them.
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
- An empty output of a named runner is accepted: the exit code decides.
- `deno test` with "No test modules found" is accepted.
- A lone carriage return is not treated as a line end (progress bars rewrite one line).
- A "0 tests" printed per module next to a success line of unknown format blocks the run.
- Reading is linear in the length of the output, of the command and of the message: a single line of 100 000 characters is read in a few milliseconds, with no cap that could hide a "0 tests" or "12 passed" at its end.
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
