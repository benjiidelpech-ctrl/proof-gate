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

## How it decides

Four hooks, one dependency-free Node script:

| Event | What it does |
| --- | --- |
| `PostToolUse` on `Edit`, `Write`, `MultiEdit`, `NotebookEdit` | Notes that a code file in a git repo changed (and runs a cheap syntax check for `.py`, `.sh`, `.js`). |
| `PostToolUse` / `PostToolUseFailure` on `Bash` | If the command is a test runner and it exited 0, stores a proof tied to a fingerprint of the repo's code files. |
| `Stop` / `SubagentStop` | If Claude's last message claims completion, and a repo it edited has no proof matching the current code, it blocks with the reason. |

Details that matter:

- **Fresh means "same code".** The fingerprint hashes every tracked and untracked code file (go, rs, rb, php, cs, swift, c, cpp, h, kt, java, py, ts, tsx, js, sh, sql and more). Editing a README or committing without changing code does not invalidate a proof; editing code does.
- **Recognised runners:** pytest, unittest, tox, npm/pnpm/yarn/bun test, vitest, jest, mocha, deno test, node --test, go test, cargo test/nextest, mvn test/verify, gradle test/check/build, rspec, rake test, phpunit, composer test, dotnet test, swift test, ctest, mix test, make test/check, `bash test/run.sh`.
- **Not proofs:** `pytest || true`, `pytest | tail` (without pipefail), `echo PASS`, `./gradlew build -x test`, `mvn -DskipTests`, interrupted or background runs, and any run that executed **zero tests** ("collected 0 items", "no tests ran", "[no test files]", ...).
- **Claims are matched narrowly,** clause by clause, in English: "done", "fixed the bug", "all tests pass", "tests are green", "ready to merge", "completed", a check mark. Clauses with a hedge or negation are ignored ("what needs to be done", "once it is fixed", "tests did not pass", "should I run the tests?").
- **It never blocks by accident.** Any internal error exits 0 with a message on stderr. A Stop already caused by the hook is not blocked again. The hook never runs your tests and stays well under 3 seconds.
- **State** lives in the plugin data directory (`CLAUDE_PLUGIN_DATA`, else `~/.claude/state/proof-gate`), one small JSON file per session, pruned after 14 days.

## Limits

- It checks evidence, not truth: a test that exited 0 may be a weak test. It also does not know which tests are *relevant* to your edit.
- Only claims written in English are detected. Other languages pass silently.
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

The state directory is removed with the plugin (or delete `~/.claude/state/proof-gate`).

## License and support

See `LICENSE.txt`. Issues: https://github.com/benjiidelpech-ctrl/proof-gate/issues

---

More small tools for Claude Code: https://runtally-tools.bdelpech.chatgpt.site/?via=cc-plugin
