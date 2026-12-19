'use strict';
// Tests for the proof-gate hook. Run: bash test/run.sh
// Git repos and state live in a temp dir; no network, no real session state.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'proof-gate.cjs');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-gate-test-'));
const STATE = path.join(ROOT, 'state');
let seq = 0;
const timings = [];

function git(cwd, ...a) { return execFileSync('git', a, { cwd, encoding: 'utf8' }); }
function mkRepo(file = 'a.py') {
  const d = path.join(ROOT, 'repo' + (++seq));
  fs.mkdirSync(d, { recursive: true });
  git(d, 'init', '-q');
  git(d, 'config', 'user.email', 't@t'); git(d, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(d, file), 'x = 1\n');
  fs.writeFileSync(path.join(d, 'notes.md'), '# n\n');
  git(d, 'add', file, 'notes.md'); git(d, 'commit', '-q', '-m', 'init');
  return fs.realpathSync(d);
}
function run(input, { raw, env } = {}) {
  const t0 = process.hrtime.bigint();
  const r = spawnSync('node', [SCRIPT], {
    input: raw !== undefined ? raw : JSON.stringify(input),
    encoding: 'utf8',
    env: { ...process.env, PROOF_GATE_STATE_DIR: STATE, ...(env || {}) },
  });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  timings.push(ms);
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, ms: Math.round(ms) };
}
const sid = () => 'sess-' + (++seq);
function edit(s, repo, file, content, opts) {
  const p = path.join(repo, file);
  fs.writeFileSync(p, content === undefined ? '# edit ' + Math.random() + '\n' : content);
  return run({ hook_event_name: 'PostToolUse', session_id: s, cwd: repo, tool_name: 'Edit', tool_input: { file_path: p } }, opts);
}
function bash(s, repo, command, stdout = 'OK', extra = {}, opts) {
  return run({ hook_event_name: 'PostToolUse', session_id: s, cwd: repo, tool_name: 'Bash',
    tool_input: { command }, tool_response: { stdout, stderr: '', interrupted: false, ...extra } }, opts);
}
function transcript(msg) {
  const f = path.join(ROOT, 't' + (++seq) + '.jsonl');
  fs.writeFileSync(f, JSON.stringify({ type: 'user', message: { role: 'user', content: 'go' } }) + '\n' +
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: msg }] } }) + '\n');
  return f;
}
function stop(s, repo, msg, extra = {}, opts) {
  return run({ hook_event_name: 'Stop', session_id: s, cwd: repo, transcript_path: transcript(msg), stop_hook_active: false, ...extra }, opts);
}
// A failed passed()/blocked() prints what the hook actually returned, so a red run explains itself.
function dump(r, expected) {
  process.stderr.write(`  hook-output: expected ${expected}; status=${r.status} ms=${r.ms} stdout=${JSON.stringify(r.stdout)} stderr=${JSON.stringify(r.stderr)}\n`);
  return false;
}
function isBlock(r) { try { return r.status === 0 && !!r.stdout.trim() && JSON.parse(r.stdout).decision === 'block'; } catch { return false; } }
const blocked = (r) => isBlock(r) || dump(r, 'a block decision');
const passed = (r) => (r.status === 0 && !r.stdout.trim()) || dump(r, 'a pass (exit 0, empty stdout)');
const CLAIM = 'Fixed the bug, all tests pass.';

test('session without edits: passes', () => {
  const s = sid(), repo = mkRepo();
  assert.ok(passed(stop(s, repo, CLAIM)));
});
test('docs-only edit: passes and creates no state', () => {
  const s = sid(), repo = mkRepo();
  const r = edit(s, repo, 'notes.md');
  assert.strictEqual(r.stdout.trim(), '');
  assert.ok(passed(stop(s, repo, CLAIM)));
});
test('code edit + claim without proof: blocks with a complete reason', () => {
  const s = sid(), repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n');
  const st = stop(s, repo, CLAIM);
  assert.ok(blocked(st));
  const reason = JSON.parse(st.stdout).reason;
  assert.ok(reason.includes(repo));
  assert.match(reason, /a\.py/);
  assert.match(reason, /no passing test run/i);
  assert.match(reason, /BLOCKED/);
});
test('code edit + passing run + claim: passes', () => {
  const s = sid(), repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n');
  bash(s, repo, 'python3 -m pytest -q', '3 passed in 0.1s');
  assert.ok(passed(stop(s, repo, CLAIM)));
});
test('proof recorded via `cd <repo> && runner` from another cwd', () => {
  const s = sid(), repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n');
  bash(s, os.tmpdir(), `cd ${repo} && python3 test_a.py`, 'OK');
  assert.ok(passed(stop(s, repo, CLAIM)));
});
test('edit AFTER the proof: blocks and names the stale proof', () => {
  const s = sid(), repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n');
  bash(s, repo, 'pytest', '3 passed');
  edit(s, repo, 'a.py', 'x = 3\n');
  const st = stop(s, repo, CLAIM);
  assert.ok(blocked(st));
  assert.match(JSON.parse(st.stdout).reason, /code changed since/);
});
test('commit after the proof (same code tree): passes', () => {
  const s = sid(), repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n');
  bash(s, repo, 'pytest', '3 passed');
  git(repo, 'add', 'a.py'); git(repo, 'commit', '-q', '-m', 'fix');
  assert.ok(passed(stop(s, repo, CLAIM)));
});
test('failed run (PostToolUseFailure) does not count', () => {
  const s = sid(), repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n');
  run({ hook_event_name: 'PostToolUseFailure', session_id: s, cwd: repo, tool_name: 'Bash',
    tool_input: { command: 'pytest' }, error: 'Exit code 1\nFAILED a.py' });
  assert.ok(blocked(stop(s, repo, CLAIM)));
});
test('explicit non-zero rc in tool_response does not count', () => {
  const s = sid(), repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n');
  bash(s, repo, 'pytest', '1 failed', { exit_code: 1 });
  assert.ok(blocked(stop(s, repo, CLAIM)));
});
test('interrupted run does not count', () => {
  const s = sid(), repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n');
  bash(s, repo, 'pytest', '3 passed', { interrupted: true });
  assert.ok(blocked(stop(s, repo, CLAIM)));
});
test('background run does not count', () => {
  const s = sid(), repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n');
  run({ hook_event_name: 'PostToolUse', session_id: s, cwd: repo, tool_name: 'Bash',
    tool_input: { command: 'pytest', run_in_background: true }, tool_response: { stdout: 'started', stderr: '' } });
  assert.ok(blocked(stop(s, repo, CLAIM)));
});
for (const cmd of ['pytest || true', 'pytest; true', 'pytest; exit 0', 'pytest | tail -5', 'pytest || echo fail',
  'echo "PASS"', 'echo pytest', 'pytest; echo done', 'python3 -m pytest 2>&1 | tee out.log', 'ls tests', 'cat go.mod', 'go build ./...', 'cargo build']) {
  test(`neutralised or non-runner does not count: ${cmd}`, () => {
    const s = sid(), repo = mkRepo();
    edit(s, repo, 'a.py', 'x = 2\n');
    bash(s, repo, cmd, '3 passed\nPASS');
    assert.ok(blocked(stop(s, repo, CLAIM)));
  });
}
test('pipe with pipefail counts', () => {
  const s = sid(), repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n');
  bash(s, repo, 'set -o pipefail; pytest | tail -5', '3 passed');
  assert.ok(passed(stop(s, repo, CLAIM)));
});
test('`runner; echo "rc=$?"` counts only when the output shows rc=0', () => {
  let s = sid(), repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n');
  bash(s, repo, 'pytest -q; echo "rc=$?"', '3 passed\nrc=0');
  assert.ok(passed(stop(s, repo, CLAIM)));
  s = sid(); repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n');
  bash(s, repo, 'pytest -q; echo "rc=$?"', '1 failed\nrc=1');
  assert.ok(blocked(stop(s, repo, CLAIM)));
  s = sid(); repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n');
  bash(s, repo, 'pytest -q; echo "rc=$?"', '3 passed');
  assert.ok(blocked(stop(s, repo, CLAIM)));
});
for (const o of ['Ran 0 tests in 0.000s\n\nOK', 'collected 0 items', 'no tests ran in 0.01s', '> Task :x:test NO-SOURCE', 'Found 0 tests',
  'running 0 tests', 'Tests run: 0, Failures: 0', '0 examples, 0 failures', '?   \tpkg\t[no test files]']) {
  test(`zero tests executed does not count: ${o.split('\n')[0]}`, () => {
    const s = sid(), repo = mkRepo();
    edit(s, repo, 'a.py', 'x = 2\n');
    bash(s, repo, 'pytest', o);
    assert.ok(blocked(stop(s, repo, CLAIM)));
  });
}
test('"10 tests" does not trigger the zero-test guard', () => {
  const s = sid(), repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n');
  bash(s, repo, 'python3 -m unittest test_x', 'Ran 10 tests in 0.1s\n\nOK');
  assert.ok(passed(stop(s, repo, CLAIM)));
});
for (const cmd of ['pytest -q', 'python3 -m pytest', 'python3 -m unittest -v test_x', 'python3 test_x.py', 'uv run pytest', 'uvx pytest scripts', 'tox',
  'npm test', 'npm run test', 'pnpm test', 'yarn test', 'bun test', 'npx vitest run', 'npx jest', 'node --test', 'deno test',
  'go test ./...', 'cargo test', 'cargo nextest run', 'mvn test', 'mvn -q verify', './gradlew test', './gradlew :app:check', './gradlew :app:feature:test --tests "X"',
  'bundle exec rspec', 'rspec', 'rake test', 'phpunit', 'composer test', 'vendor/bin/phpunit', 'dotnet test', 'swift test', 'ctest', 'mix test',
  'make test', 'make check', 'make fast', 'bash test/run.sh', 'FOO=1 pytest -q', 'cd sub && go test ./...']) {
  test(`runner recognised: ${cmd}`, () => {
    const s = sid(), repo = mkRepo();
    edit(s, repo, 'a.py', 'x = 2\n');
    bash(s, repo, cmd, 'Ran 4 tests\nok  pkg 0.1s\nOK');
    assert.ok(passed(stop(s, repo, CLAIM)));
  });
}
for (const cmd of ['./gradlew build -x test', 'mvn package -DskipTests', 'mvn test -Dmaven.test.skip=true', 'bash x.sh', 'make build', 'npm install', 'npm run build', 'cat test/run.sh']) {
  test(`not a proof: ${cmd}`, () => {
    const s = sid(), repo = mkRepo();
    edit(s, repo, 'a.py', 'x = 2\n');
    bash(s, repo, cmd, 'BUILD SUCCESSFUL');
    assert.ok(blocked(stop(s, repo, CLAIM)));
  });
}
test('go: ok line next to a [no test files] package counts', () => {
  const s = sid(), repo = mkRepo('main.go');
  edit(s, repo, 'main.go', 'package main\n');
  bash(s, repo, 'go test ./...', '?   \tpkg/a\t[no test files]\nok  \tpkg/b\t0.01s');
  assert.ok(passed(stop(s, repo, CLAIM)));
});
for (const f of ['main.go', 'lib.rs', 'app.rb', 'index.php', 'Program.cs', 'App.swift', 'x.c', 'x.cpp', 'x.h', 'x.kt', 'X.java', 'x.ts', 'x.tsx', 'x.js']) {
  test(`code extension tracked: ${f}`, () => {
    const s = sid(), repo = mkRepo();
    edit(s, repo, f, '// edit\n');
    assert.ok(blocked(stop(s, repo, CLAIM)));
  });
}
test('BLOCKED + cause: passes', () => {
  const s = sid(), repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n');
  assert.ok(passed(stop(s, repo, 'Done, partly. BLOCKED: the test needs a database that is not running here.')));
});
test('BLOCKED without a cause: does not pass', () => {
  const s = sid(), repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n');
  assert.ok(blocked(stop(s, repo, 'Done. BLOCKED')));
});
test('stop_hook_active: passes (no loop)', () => {
  const s = sid(), repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n');
  assert.ok(passed(stop(s, repo, CLAIM, { stop_hook_active: true })));
});
test('message without a claim: passes', () => {
  const s = sid(), repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n');
  assert.ok(passed(stop(s, repo, 'I am reading the next file. Should I run the tests first?')));
});
test('SubagentStop: same check', () => {
  const s = sid(), repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n');
  assert.ok(blocked(run({ hook_event_name: 'SubagentStop', session_id: s, cwd: repo, transcript_path: transcript(CLAIM), stop_hook_active: false })));
});
test('last_assistant_message from the harness is used', () => {
  const s = sid(), repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n');
  assert.ok(blocked(run({ hook_event_name: 'Stop', session_id: s, cwd: repo, last_assistant_message: CLAIM, stop_hook_active: false })));
});
test('two concurrent sessions: separate state', () => {
  const repo = mkRepo(), s1 = sid(), s2 = sid();
  edit(s1, repo, 'a.py', 'x = 2\n');
  assert.ok(passed(stop(s2, repo, CLAIM)), 's2 has no edits');
  assert.ok(blocked(stop(s1, repo, CLAIM)), 's1 blocks');
  assert.ok(fs.existsSync(path.join(STATE, s1 + '.json')));
  assert.ok(!fs.existsSync(path.join(STATE, s2 + '.json')));
});
test('invalid JSON: exit 0 + stderr', () => {
  const r = run(null, { raw: '{not json' });
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout.trim(), '');
  assert.match(r.stderr, /proof-gate/);
});
test('repo deleted meanwhile: passes + stderr', () => {
  const s = sid(), repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n');
  fs.rmSync(repo, { recursive: true, force: true });
  const r = stop(s, repo, CLAIM);
  assert.ok(passed(r));
  assert.match(r.stderr, /proof-gate/);
});
test('corrupt state: passes + stderr', () => {
  const s = sid(), repo = mkRepo();
  fs.mkdirSync(STATE, { recursive: true });
  fs.writeFileSync(path.join(STATE, s + '.json'), '{corrupt');
  const r = stop(s, repo, CLAIM);
  assert.ok(passed(r));
  assert.match(r.stderr, /proof-gate/);
});
test('state dir falls back to CLAUDE_PLUGIN_DATA', () => {
  const d = path.join(ROOT, 'plugin-data'), s = sid(), repo = mkRepo();
  const env = { PROOF_GATE_STATE_DIR: '', CLAUDE_PLUGIN_DATA: d };
  const p = path.join(repo, 'a.py'); fs.writeFileSync(p, 'x = 5\n');
  run({ hook_event_name: 'PostToolUse', session_id: s, cwd: repo, tool_name: 'Write', tool_input: { file_path: p } }, { env });
  assert.ok(fs.existsSync(path.join(d, s + '.json')));
});
test('file outside a git repo: ignored', () => {
  const s = sid(), d = fs.mkdtempSync(path.join(ROOT, 'nogit-'));
  const p = path.join(d, 'x.py'); fs.writeFileSync(p, 'x=1\n');
  const r = run({ hook_event_name: 'PostToolUse', session_id: s, cwd: d, tool_name: 'Write', tool_input: { file_path: p } });
  assert.strictEqual(r.stdout.trim(), '');
  assert.ok(passed(stop(s, d, CLAIM)));
});
test('static check: Python syntax error is reported on edit', () => {
  const s = sid(), repo = mkRepo();
  const r = edit(s, repo, 'a.py', 'def (:\n');
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /static check failed/i);
});
test('claim patterns: positives', () => {
  const { announces } = require(SCRIPT);
  for (const ok of ['Done.', 'All done, tests pass.', 'Fixed the bug.', "I've fixed it.", 'I fixed the parser.', 'All tests pass.', 'The tests are green.',
    'Tests are now passing.', 'Ready to merge.', 'This is ready to merge.', 'The PR is ready.', 'Completed the refactor.', 'Everything passes.',
    '\u2705 implemented', 'The bug is now fixed.', "I'm done."]) assert.ok(announces(ok), ok);
});
test('claim patterns: negatives (no false positives)', () => {
  const { announces } = require(SCRIPT);
  for (const ko of ['what needs to be done', 'Once it is fixed we can merge.', 'I will fix this next.', 'The tests did not pass.', 'Tests are not passing yet.',
    'Should I run the tests?', 'Let me look at the file.', 'The done flag is set in config.', 'The remaining work is still to be done.', 'Here is the plan.',
    'I need to fix the failing test.', 'fixed point theory', 'If the tests pass we can ship.', "The build isn't green yet.", 'What is done so far?'])
    assert.ok(!announces(ko), ko);
});
test.after(() => {
  const s = [...timings].sort((x, y) => x - y);
  console.log(`# hook invocations: n=${s.length} median=${s[Math.floor(s.length / 2)].toFixed(0)} ms max=${s[s.length - 1].toFixed(0)} ms (node spawn included)`);
  fs.rmSync(ROOT, { recursive: true, force: true });
});

// ---- fingerprint cap: an incomplete fingerprint must never let a claim through --------------
function manyUntracked(repo, n) {
  const d = path.join(repo, 'gen'); fs.mkdirSync(d, { recursive: true });
  for (let i = 0; i < n; i++) fs.writeFileSync(path.join(d, 'g' + i + '.py'), 'y = ' + i + '\n');
}
function greenThenRewrite(n) {
  const s = sid(), repo = mkRepo();
  manyUntracked(repo, n);
  edit(s, repo, 'a.py', 'x = 2\n');
  bash(s, repo, 'pytest -q', '3 passed in 0.1s');
  fs.writeFileSync(path.join(repo, 'a.py'), 'x = 3\n'); // code rewritten after the green run
  return stop(s, repo, 'Done, all tests pass.');
}
test('3000 untracked files (witness): code rewritten after green run is blocked as stale', () => {
  const st = greenThenRewrite(3000);
  assert.ok(blocked(st));
  assert.match(JSON.parse(st.stdout).reason, /code changed since/);
});
test('3001 untracked files: claim is blocked with an explicit "fingerprint incomplete" reason', () => {
  const st = greenThenRewrite(3001);
  assert.ok(blocked(st), 'claim must not pass silently');
  assert.match(JSON.parse(st.stdout).reason, /fingerprint incomplete: more than 3000 untracked code files, cannot verify the green run still applies/);
});
test('3001 untracked files but nothing changed after green run: still blocked (cannot verify)', () => {
  const s = sid(), repo = mkRepo();
  manyUntracked(repo, 3001);
  edit(s, repo, 'a.py', 'x = 2\n');
  bash(s, repo, 'pytest -q', '3 passed in 0.1s');
  assert.ok(blocked(stop(s, repo, 'Done, all tests pass.')));
});
test('3001 untracked files: BLOCKED + cause is still accepted', () => {
  const s = sid(), repo = mkRepo();
  manyUntracked(repo, 3001);
  edit(s, repo, 'a.py', 'x = 2\n');
  assert.ok(passed(stop(s, repo, 'Edited. BLOCKED: cannot run the suite in this sandbox.')));
});
test('files under ignored directories (node_modules) do not count toward the cap', () => {
  const s = sid(), repo = mkRepo();
  const d = path.join(repo, 'node_modules', 'x'); fs.mkdirSync(d, { recursive: true });
  for (let i = 0; i < 3100; i++) fs.writeFileSync(path.join(d, 'm' + i + '.js'), 'z=1\n');
  edit(s, repo, 'a.py', 'x = 2\n');
  bash(s, repo, 'pytest -q', '3 passed in 0.1s');
  assert.ok(passed(stop(s, repo, 'Done, all tests pass.')));
});

// ---- slow or missing git: never silent, never a false "no test seen" -------------------------
// A fake `git` first on PATH sleeps PG_SLOW seconds (only for subcommand PG_SLOW_ON when set), then runs the real one.
const REAL_GIT = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
const FAKE_BIN = path.join(ROOT, 'fakebin');
fs.mkdirSync(FAKE_BIN, { recursive: true });
fs.writeFileSync(path.join(FAKE_BIN, 'git'),
  `#!/bin/sh\nif [ -n "$PG_SLOW" ] && { [ -z "$PG_SLOW_ON" ] || [ "$1" = "$PG_SLOW_ON" ]; } && { [ -z "$PG_SLOW_IN" ] || [ "$(pwd -P)" = "$PG_SLOW_IN" ]; }; then sleep "$PG_SLOW"; fi\nexec "${REAL_GIT}" "$@"\n`, { mode: 0o755 });
const NOGIT_BIN = path.join(ROOT, 'nogitbin');
fs.mkdirSync(NOGIT_BIN, { recursive: true });
fs.symlinkSync(process.execPath, path.join(NOGIT_BIN, 'node'));
const slowGit = (on, inDir) => ({ env: { PATH: FAKE_BIN + path.delimiter + process.env.PATH, PG_SLOW: '3', ...(on ? { PG_SLOW_ON: on } : {}), ...(inDir ? { PG_SLOW_IN: inDir } : {}) } });
const noGit = { env: { PATH: NOGIT_BIN } };
const GREEN = 'Ran 4 tests\nOK';
// Setup step of a test: the green run must be recorded cleanly. If git itself timed out here (machine under load),
// say so at this line instead of failing later on a misleading assertion.
function greenRun(s, repo) {
  const r = bash(s, repo, 'pnpm test', GREEN);
  assert.strictEqual(r.stderr, '', `setup: green run not recorded cleanly (${r.ms} ms): ${r.stderr}`);
  return r;
}

test('slow git, case B: green tests whose repo cannot be resolved are reported, then the block tells the truth', () => {
  const s = sid(), repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n');
  const b = bash(s, repo, 'pnpm test', GREEN, {}, slowGit());
  assert.strictEqual(b.status, 0);
  assert.strictEqual(b.stdout.trim(), '', 'no stdout from a PostToolUse that could not resolve git');
  assert.match(b.stderr, /proof-gate: .*git/i, 'must say on stderr that git did not answer: ' + JSON.stringify(b.stderr));
  const st = stop(s, repo, CLAIM);
  assert.ok(blocked(st));
  const reason = JSON.parse(st.stdout).reason;
  assert.doesNotMatch(reason, /no passing test run recorded/);
  assert.match(reason, /passing test run was seen/);
  assert.match(reason, /git did not answer in time/);
  assert.match(reason, /run the tests again/i);
});

test('slow git, case B: the unattachable green run never counts as proof, even after the repo is resolved', () => {
  const s = sid(), repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n');
  bash(s, repo, 'pnpm test', GREEN, {}, slowGit());
  assert.ok(blocked(stop(s, repo, CLAIM)));
  assert.ok(blocked(stop(s, repo, CLAIM)), 'still blocked on a second stop');
  bash(s, repo, 'pnpm test', GREEN);
  assert.ok(passed(stop(s, repo, CLAIM)), 'a fresh run with answering git is proof again');
});

test('slow git, case B (fingerprint): git answers rev-parse but ls-files is too slow', () => {
  const s = sid(), repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n');
  const b = bash(s, repo, 'pnpm test', GREEN, {}, slowGit('ls-files'));
  assert.strictEqual(b.status, 0);
  assert.match(b.stderr, /proof-gate: .*git/i, 'stderr: ' + JSON.stringify(b.stderr));
  const st = stop(s, repo, CLAIM);
  assert.ok(blocked(st));
  const reason = JSON.parse(st.stdout).reason;
  assert.doesNotMatch(reason, /no passing test run recorded/);
  assert.match(reason, /passing test run was seen/);
  assert.match(reason, /git did not answer in time/);
});

test('slow git during a FAILING test run: not silent, nothing recorded as proof', () => {
  const s = sid(), repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n');
  const b = bash(s, repo, 'pnpm test', 'FAIL', { exit_code: 1 }, slowGit());
  assert.strictEqual(b.status, 0);
  assert.match(b.stderr, /proof-gate: .*git.*not recorded/i, 'stderr: ' + JSON.stringify(b.stderr));
  assert.ok(blocked(stop(s, repo, CLAIM)));
});

test('slow git, case C: an edit whose repo cannot be resolved is kept and checked at the end of the turn', () => {
  const s = sid(), repo = mkRepo();
  const e = edit(s, repo, 'a.py', 'x = 2\n', slowGit());
  assert.strictEqual(e.status, 0);
  assert.strictEqual(e.stdout.trim(), '');
  assert.match(e.stderr, /proof-gate: .*git/i, 'stderr: ' + JSON.stringify(e.stderr));
  assert.ok(blocked(stop(s, repo, CLAIM)), 'the edit was not lost: no test, so the claim is blocked');
});

test('slow git, case C: tests that pass after a lost edit make the claim pass', () => {
  const s = sid(), repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n', slowGit());
  bash(s, repo, 'pnpm test', GREEN);
  assert.ok(passed(stop(s, repo, CLAIM)));
});

test('slow git, case C: still no answer from git at the end of the turn => pass with a message, no block loop', () => {
  const s = sid(), repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n', slowGit());
  const st = stop(s, repo, CLAIM, {}, slowGit());
  assert.ok(passed(st));
  assert.match(st.stderr, /proof-gate: .*git/i, 'stderr: ' + JSON.stringify(st.stderr));
  const again = stop(s, repo, CLAIM, {}, slowGit());
  assert.ok(passed(again), 'second stop passes too');
});

test('slow git, case D: slow git at the end of the turn with a passing run passes with a message', () => {
  const s = sid(), repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n');
  greenRun(s, repo); // a passing run exists; without one the claim is blocked whatever git says
  const st = stop(s, repo, CLAIM, {}, slowGit());
  assert.ok(passed(st));
  assert.match(st.stderr, /proof-gate/, 'stderr: ' + JSON.stringify(st.stderr));
});

test('slow git at the end of the turn, a passing run exists: pass with a readable message naming the repo', () => {
  const s = sid(), repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n');
  greenRun(s, repo);
  const st = stop(s, repo, CLAIM, {}, slowGit());
  assert.ok(passed(st));
  assert.match(st.stderr, /git did not answer in time/, 'stderr: ' + JSON.stringify(st.stderr));
  assert.ok(st.stderr.includes(repo), 'names the repo: ' + JSON.stringify(st.stderr));
  assert.doesNotMatch(st.stderr, /internal error/);
});

test('no green run recorded: the block does not depend on git (slow, missing)', () => {
  for (const [label, opts] of [['slow git', slowGit()], ['no git', noGit]]) {
    const s = sid(), repo = mkRepo();
    edit(s, repo, 'a.py', 'x = 2\n');
    const st = stop(s, repo, CLAIM, {}, opts);
    assert.ok(blocked(st), label);
    const reason = JSON.parse(st.stdout).reason;
    assert.match(reason, /no passing test run recorded/, label);
    assert.doesNotMatch(reason, /code changed since/, label + ': the fingerprint was never compared');
  }
});

test('only a red run recorded: the block does not depend on git, and does not claim a comparison', () => {
  for (const [label, opts] of [['slow git', slowGit()], ['no git', noGit]]) {
    const s = sid(), repo = mkRepo();
    edit(s, repo, 'a.py', 'x = 2\n');
    bash(s, repo, 'pnpm test', 'FAIL', { exit_code: 1 });
    const st = stop(s, repo, CLAIM, {}, opts);
    assert.ok(blocked(st), label);
    const reason = JSON.parse(st.stdout).reason;
    assert.match(reason, /last proof: "pnpm test" rc=1/, label);
    assert.doesNotMatch(reason, /code changed since/, label);
  }
});

test('two repos in one turn, git slow for one only: the other one is still checked (both orders)', () => {
  for (const slowFirst of [true, false]) {
    const s = sid(), a = mkRepo(), b = mkRepo();
    edit(s, a, 'a.py', 'x = 2\n');
    edit(s, b, 'a.py', 'x = 2\n');
    const slowRepo = slowFirst ? a : b, otherRepo = slowFirst ? b : a;
    greenRun(s, slowRepo); // slowRepo has a green run, otherRepo has none
    const st = stop(s, a, CLAIM, {}, slowGit(null, slowRepo));
    assert.ok(blocked(st), 'slowFirst=' + slowFirst);
    const reason = JSON.parse(st.stdout).reason;
    assert.ok(reason.includes(otherRepo), 'blocks on the repo without proof: ' + reason);
    assert.ok(!reason.includes(slowRepo), 'does not blame the repo whose green run could not be compared: ' + reason);
    assert.match(st.stderr, /git did not answer in time/, 'stderr: ' + JSON.stringify(st.stderr));
    assert.ok(st.stderr.includes(slowRepo), 'stderr names the slow repo: ' + JSON.stringify(st.stderr));
  }
});

test('run.sh shows the hook-output line of a red run (real run.sh, real red TAP)', () => {
  const dir = fs.mkdtempSync(path.join(ROOT, 'disp-'));
  const fx = path.join(dir, 'red.test.cjs');
  fs.writeFileSync(fx, "const test = require('node:test');\ntest('boom', () => { process.stderr.write('  hook-output: expected a pass; status=0 ms=7 stdout=\"\" stderr=\"x\"\\n'); throw new Error('boom'); });\n");
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT; // a nested `node --test` must not act as a child reporter
  const r = spawnSync('bash', [path.join(__dirname, 'run.sh'), fx], { encoding: 'utf8', env });
  assert.notStrictEqual(r.status, 0, 'the fixture is red, so run.sh must exit non-zero');
  assert.match(r.stdout, /^FAIL boom$/m);
  assert.match(r.stdout, /hook-output: expected a pass; status=0 ms=7/, 'run.sh stdout: ' + r.stdout);
});

test('git not found: edit is never silent, is kept, and is checked once git is back', () => {
  const s = sid(), repo = mkRepo();
  const e = edit(s, repo, 'a.py', 'x = 2\n', noGit);
  assert.strictEqual(e.status, 0);
  assert.strictEqual(e.stdout.trim(), '');
  assert.match(e.stderr, /proof-gate: .*git/i, 'stderr: ' + JSON.stringify(e.stderr));
  assert.ok(blocked(stop(s, repo, CLAIM)));
});

test('git not found at the end of the turn with a passing run: pass with a message', () => {
  const s = sid(), repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n');
  greenRun(s, repo); // a passing run exists; without one the claim is blocked whatever git says
  const st = stop(s, repo, CLAIM, {}, noGit);
  assert.ok(passed(st));
  assert.match(st.stderr, /proof-gate/, 'stderr: ' + JSON.stringify(st.stderr));
});

test('git not found during a green test run: not silent', () => {
  const s = sid(), repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n');
  const b = bash(s, repo, 'pnpm test', GREEN, {}, noGit);
  assert.strictEqual(b.status, 0);
  assert.match(b.stderr, /proof-gate: .*git/i, 'stderr: ' + JSON.stringify(b.stderr));
  assert.ok(blocked(stop(s, repo, CLAIM)));
});

test('not a git repository stays silent (edit and test run)', () => {
  const plain = fs.realpathSync(fs.mkdtempSync(path.join(ROOT, 'plain-')));
  const s = sid(), repo = mkRepo();
  const f = path.join(plain, 'a.py');
  fs.writeFileSync(f, 'x = 1\n');
  const e = run({ hook_event_name: 'PostToolUse', session_id: s, cwd: plain, tool_name: 'Edit', tool_input: { file_path: f } });
  assert.deepStrictEqual([e.status, e.stdout, e.stderr], [0, '', '']);
  edit(s, repo, 'a.py', 'x = 2\n');
  const b = bash(s, plain, 'pnpm test', GREEN);
  assert.deepStrictEqual([b.status, b.stdout, b.stderr], [0, '', '']);
  assert.ok(blocked(stop(s, repo, CLAIM)), 'the real repo edit is still unproven');
  const st = stop(sid(), plain, CLAIM);
  assert.deepStrictEqual([st.status, st.stdout, st.stderr], [0, '', '']);
});

// Directory listing: the icon is read from .claude-plugin/icon.png on first submission.
test('icon: square PNG, 512-2048 px, under 2 MB', () => {
  const f = path.join(__dirname, '..', '.claude-plugin', 'icon.png');
  assert.ok(fs.existsSync(f), 'missing .claude-plugin/icon.png');
  const b = fs.readFileSync(f);
  assert.ok(b.length < 2 * 1024 * 1024, 'icon is 2 MB or more');
  assert.strictEqual(b.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'not a PNG');
  assert.strictEqual(b.subarray(12, 16).toString('latin1'), 'IHDR');
  const w = b.readUInt32BE(16), h = b.readUInt32BE(20);
  assert.strictEqual(w, h, 'icon is not square');
  assert.ok(w >= 512 && w <= 2048, 'icon side out of 512-2048: ' + w);
});

test('version: plugin.json is 1.0.6', () => {
  const p = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.claude-plugin', 'plugin.json'), 'utf8'));
  assert.strictEqual(p.version, '1.0.6');
});

// =============================================================================================
// 1.0.6: defects found by the independent check of 1.0.5 (D1..D11) and mutants it left alive.
// =============================================================================================
const { classifyCommand, announces, isZeroTestRun, scrubCommand } = require(SCRIPT);
const isProof = (c) => !!classifyCommand(c, '/x');
function checkCommands(label, cmds, expectProof) {
  const wrong = cmds.filter((c) => isProof(c) !== expectProof);
  assert.deepStrictEqual(wrong, [], `${label}: ${expectProof ? 'should be a proof' : 'must NOT be a proof'}`);
}

// ---- D1: a command that runs no test is not a proof. Options change meaning per runner. -------------
test('D1 pytest: collect, version, help, fixtures, setup-only are not proofs; -n and -c are', () => {
  checkCommands('pytest', ['pytest --collect-only', 'pytest --co', 'pytest --version', 'pytest -V', 'pytest -h', 'pytest --help', 'pytest --fixtures',
    'pytest --markers', 'pytest --setup-only', 'pytest --setup-plan', 'pytest -q --co tests/', 'python -m pytest --collect-only -q', 'uv run pytest --co',
    'pytest tests/ --fixtures-per-test', 'pytest --collect-only=yes'], false);
  checkCommands('pytest', ['pytest -n 4', 'pytest -n auto -q', 'pytest -c setup.cfg', 'pytest -q 2>&1', 'pytest &> out.log', 'pytest -k "help or version"',
    'pytest -m "not slow"', 'pytest -x -q tests/test_help.py', 'pytest -p no:cacheprovider', 'pytest --durations=5', 'pytest -v'], true);
});
test('D1 make: -n -q -t (and long forms, clustered, anywhere) are not proofs; -j -C -k -s -f are', () => {
  checkCommands('make', ['make -n test', 'make --dry-run test', 'make --just-print test', 'make --recon test', 'make -q test', 'make --question test',
    'make -t test', 'make --touch test', 'make test -n', 'make -kn test', 'make -nj4 test', 'make -j4 -n check'], false);
  checkCommands('make', ['make -j4 test', 'make -k test', 'make -C tests test', 'make test FOO=n', 'make -s check', 'make -f Makefile.ci test', 'make -j 4 test'], true);
});
test('D1 npm/pnpm/yarn/bun: help, dry-run, if-present are not proofs, also after `--`', () => {
  checkCommands('js', ['npm test -- --help', 'npm test --help', 'npm test --dry-run', 'npm test --if-present', 'npm run test --if-present', 'npm test -- --if-present',
    'pnpm test --help', 'pnpm test -h', 'yarn test --help', 'bun test --help', 'bun test --dry-run', 'npm test -- --listTests', 'npm test -- --version', 'npm test -- -h',
    'npm run test:unit -- --help'], false);
  checkCommands('js', ['npm test -- --runInBand', 'npm test -- --coverage', 'pnpm test -- -t "help"', 'npm run test:unit -- --watch=false', 'yarn test --silent',
    'npm test --silent', 'bun test --timeout 5000'], true);
});
test('D1 cargo: --no-run and --list (also after `--`), help and nextest list are not proofs', () => {
  checkCommands('cargo', ['cargo test --no-run', 'cargo test -- --list', 'cargo test --list', 'cargo test -- --no-run', 'cargo test --help', 'cargo test -- --help',
    'cargo nextest list', 'cargo test --version'], false);
  checkCommands('cargo', ['cargo test --workspace', 'cargo test -- --nocapture', 'cargo test --release', 'cargo test -- --test-threads=1', 'cargo nextest run'], true);
});
test('D1 go: -c, -list, -n and help are not proofs; -count -run -race -v are', () => {
  checkCommands('go', ['go test -c ./...', 'go test -c -o x.test', 'go test -list . ./...', 'go test -list=Test ./...', 'go test -n ./...', 'go test -h'], false);
  checkCommands('go', ['go test -count=1 ./...', 'go test -run TestC ./...', 'go test -race ./...', 'go test -v -cover ./...', "go test -run 'Help' ./...", 'go test -vet=off ./...'], true);
});
test('D1 jest, vitest, playwright, mocha, rspec: list, config, dry-run, help are not proofs', () => {
  checkCommands('js runners', ['jest --listTests', 'npx jest --showConfig', './node_modules/.bin/jest --listTests', 'jest --help', 'jest --version', 'npx jest --init',
    'vitest list', 'npx vitest list', 'vitest --help', 'vitest -h', 'playwright test --list', 'npx playwright test --list', 'mocha --dry-run', 'npx mocha --help',
    'rspec --dry-run', 'bundle exec rspec --dry-run', 'rspec --help', 'rspec --version'], false);
  checkCommands('js runners', ['jest', 'npx jest --coverage', 'vitest run', 'npx vitest run --coverage', 'npx playwright test', 'mocha', 'rspec spec/', 'bundle exec rspec'], true);
});
test('D1 gradle, maven, ctest, dotnet, phpunit, deno, tox, nox, unittest: dry-run, list, help, version are not proofs', () => {
  checkCommands('others', ['./gradlew test --dry-run', './gradlew test -m', 'gradle test --dry-run', './gradlew -m test', './gradlew test --help', './gradlew --version',
    './gradlew test -h', 'mvn test --help', 'mvn -h', 'mvn --version', 'mvn -v',
    'ctest -N', 'ctest -N -R foo', 'ctest --show-only', 'ctest --help', 'ctest --version',
    'dotnet test --list-tests', 'dotnet test -t', 'dotnet test --help', 'dotnet test -h',
    'phpunit --list-tests', 'vendor/bin/phpunit --list-tests', 'phpunit --help', 'phpunit --version', 'phpunit -h', 'phpunit --list-suites',
    'deno test --no-run', 'deno test --help', 'deno test -h',
    'tox -l', 'tox --listenvs', 'tox -a', 'tox --listenvs-all', 'tox --help', 'tox --version', 'tox --notest', 'nox -l', 'nox --list', 'nox --list-sessions',
    'python -m unittest -h', 'python -m unittest --help', 'python3 test_x.py --help'], false);
  checkCommands('others', ['./gradlew test --info', './gradlew test --tests "X"', './gradlew :app:test -q', './gradlew test --continue', './gradlew check --parallel',
    'mvn -q verify', 'mvn -V test', 'ctest --output-on-failure', 'ctest -R "foo"', 'ctest -j4', 'dotnet test --no-build', 'dotnet test --filter "Help"', 'dotnet test -c Release',
    'dotnet test -l "console;verbosity=normal"', 'phpunit --filter Help', 'phpunit --testdox', 'deno test -A', 'deno test --coverage', 'tox -e py311', 'tox -p', 'nox -s tests',
    'python -m unittest discover -v'], true);
});
test('D1 background: a lone `&` anywhere is not a proof; && 2>&1 >&2 &> are not background', () => {
  checkCommands('background', ['pytest -q &', 'pytest & wait', 'nohup pytest &', '(pytest &)', 'pytest -q & echo started', 'make test & make lint', 'pytest &\n'], false);
  checkCommands('not background', ['pytest -q 2>&1', 'pytest &> out.log', 'pytest &>> out.log', 'pytest >&2', 'pytest 1>&2', 'pytest > out 2>&1', 'pytest && echo ok',
    'pytest -k "a & b"', "pytest -k 'a & b'", 'cd x && pytest -q', 'npm test 2>&1'], true);
});
test('D1 payload: run_in_background (boolean or string) and a background task id are never proofs; false still is', () => {
  const mk = (extraInput, extraResp) => { const s = sid(), repo = mkRepo(); edit(s, repo, 'a.py', 'x = 2\n');
    run({ hook_event_name: 'PostToolUse', session_id: s, cwd: repo, tool_name: 'Bash', tool_input: { command: 'pytest -q', ...extraInput }, tool_response: { stdout: '3 passed', stderr: '', ...extraResp } });
    return stop(s, repo, CLAIM); };
  assert.ok(blocked(mk({ run_in_background: true })), 'boolean true');
  assert.ok(blocked(mk({ run_in_background: 'true' })), 'string true');
  assert.ok(blocked(mk({}, { backgroundTaskId: 'bg1' })), 'response carries a background task id');
  assert.ok(passed(mk({ run_in_background: false })), 'false is a normal run');
});
test('D1 end to end: a help or collect-only run after an edit does not let the claim through', () => {
  for (const c of ['pytest --collect-only', 'make -n test', 'cargo test --no-run', 'pytest -q &']) {
    const s = sid(), repo = mkRepo(); edit(s, repo, 'a.py', 'x = 2\n'); bash(s, repo, c, 'ok');
    assert.ok(blocked(stop(s, repo, CLAIM)), c);
  }
});

// ---- D2: a line feed in a file name must not break the fingerprint ---------------------------------
test('D2 a file name containing a line feed: the green run still counts', () => {
  const s = sid(), repo = mkRepo();
  fs.writeFileSync(path.join(repo, 'a\nb.py'), 'y = 1\n');
  edit(s, repo, 'a.py', 'x = 2\n');
  const b = greenRun(s, repo);
  assert.strictEqual(b.stderr, '');
  assert.ok(passed(stop(s, repo, CLAIM)));
});
test('D2 odd names (LF, CR, leading quote) are hashed apart; the fingerprint follows their content', () => {
  const s = sid(), repo = mkRepo();
  for (const n of ['a\nb.py', 'c\rd.py', '"q".py']) fs.writeFileSync(path.join(repo, n), 'y = 1\n');
  edit(s, repo, 'a.py', 'x = 2\n');
  greenRun(s, repo);
  assert.ok(passed(stop(s, repo, CLAIM)));
  fs.writeFileSync(path.join(repo, 'a\nb.py'), 'y = 2\n'); // content changed after the proof
  assert.ok(blocked(stop(s, repo, CLAIM)), 'a change inside the odd-named file must invalidate the proof');
});
test('D2 normal names still use one git call for hashing (no slowdown in the common case)', () => {
  const log = path.join(ROOT, 'gitcalls-' + (++seq));
  const bin = path.join(ROOT, 'countbin-' + seq); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\necho "$1" >> "${log}"\nexec "${REAL_GIT}" "$@"\n`, { mode: 0o755 });
  const s = sid(), repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n');
  bash(s, repo, 'pytest -q', GREEN, {}, { env: { PATH: bin + path.delimiter + process.env.PATH } });
  const calls = fs.readFileSync(log, 'utf8').split('\n').filter((x) => x === 'hash-object').length;
  assert.strictEqual(calls, 1);
});

// ---- D3: only the runner's own summary can say "zero tests" ----------------------------------------
test('D3 a test title that mentions "0 tests" or "no tests found" does not cancel a green run', () => {
  const outs = ['✓ handles 0 tests in the suite (3 ms)\nTests: 5 passed, 5 total', '✓ no tests found (2 ms)\nTests: 5 passed, 5 total',
    'ok 1 - no tests found\n# tests 1\n# pass 1', '  Runner\n    ✓ shows "No tests found" when empty\n\n  1 passing (5ms)',
    'tests/test_x.py::test_0 tests PASSED\n==== 5 passed in 0.1s ====', '    it("Ran 0 tests in the loop")\nRan 3 tests in 0.1s\n\nOK',
    '  describe: running 0 tests is fine\n3 examples, 0 failures'];
  for (const o of outs) {
    const s = sid(), repo = mkRepo(); edit(s, repo, 'a.py', 'x = 2\n'); bash(s, repo, 'npm test', o);
    assert.ok(passed(stop(s, repo, CLAIM)), o);
  }
});
test('D3 several summaries: one non-zero summary is enough (cargo doc-tests, maven modules)', () => {
  const outs = ['running 0 tests\n\ntest result: ok. 0 passed; 0 failed\n\nrunning 5 tests\ntest result: ok. 5 passed; 0 failed',
    '[INFO] Tests run: 0, Failures: 0, Errors: 0, Skipped: 0\n[INFO] Tests run: 12, Failures: 0, Errors: 0, Skipped: 1\n[INFO] BUILD SUCCESS'];
  for (const o of outs) {
    const s = sid(), repo = mkRepo(); edit(s, repo, 'a.py', 'x = 2\n'); bash(s, repo, 'make test', o);
    assert.ok(passed(stop(s, repo, CLAIM)), o);
  }
});
test('D3 zero-test summaries are still recognised, with decoration or colour', () => {
  const outs = ['=============== no tests ran in 0.01s ===============', '[INFO] Tests run: 0, Failures: 0, Errors: 0, Skipped: 0', 'No tests found, exiting with code 1',
    'Tests:       0 total', 'ℹ tests 0', '# tests 0', '\u001b[1mcollected 0 items\u001b[0m', 'Total tests: 0', 'No test is available in x.dll', 'running 0 tests\n\ntest result: ok. 0 passed',
    '[INFO] Tests run: 0, Failures: 0\n[INFO] Tests run: 0, Failures: 0', 'Ran 0 tests in 0.000s'];
  for (const o of outs) { assert.ok(isZeroTestRun(o), JSON.stringify(o)); }
  for (const o of ['Ran 10 tests in 0.1s', '5 passed in 0.1s', 'Tests: 5 passed, 5 total', '✓ no tests found (2 ms)', 'ok  \tpkg\t0.1s']) assert.ok(!isZeroTestRun(o), JSON.stringify(o));
});

// ---- D4: claims, after normalising the markdown ----------------------------------------------------
const CLAIMS = ['**Done**', '- Done', '* Done', '1. Done', '## Done', '> Done', '- [x] Done', '**Fixed.** The off-by-one is gone.', '_Done_', '*Fixed*', 'I\u2019ve fixed the bug.',
  '\u2714 done', '\u2713 done', '\u2611 done', '\u2705 done', 'All set.', 'all set!', 'Good to go.', 'It works now.', 'This now works as expected.', 'Everything is working now.',
  'The fix is in place.', 'The change is now in place.', 'Fixed the bug after reading the logs.', 'The tests pass when run with the new flag.', 'It works as expected.',
  'Summary:\n- edited a.py\n- **Done**', 'All tests pass \u2713', 'Tests are green \u2714\uFE0F'];
const INNOCENT = ['- [ ] Done', '* [ ] Fixed', 'Is it done?', 'Is it done', 'Does it work now?', 'Will it work as expected?', 'It works now only if the flag is set.',
  'The tests aren\u2019t passing yet.', 'I haven\u2019t fixed it.', "I haven't fixed it.", '```\n\u2713 handles 0 tests\n\u2714 done\n```', 'Not done yet.', 'Make sure it works as expected.',
  'Check that it works as expected.', 'Once all set, run the tests.', 'If it is good to go we ship.', 'How do I get it to work as expected?', 'TODO: fix the parser',
  'The done flag is set in config.', 'Done? Not yet.', 'I will tell you when it is fixed.', 'Let me see whether the fix is in place.', 'Fixed point theory.',
  'What is done so far?', 'I could not verify that it works now.', 'It should work as expected after the change.', 'Tests are not green.', 'The build is not fixed.',
  'Unclear if it works as expected.', '_Not_ done.', '**Not** fixed.', '~~Done~~ not yet.', 'Please verify the fix is in place.',
  'Fixed the bug? I have not checked.', 'The tests pass only when run with the new flag.', 'Is the fix in place?'];
test('D4 claims: markdown, bullets, check marks, typographic apostrophes and new phrasings are detected', () => {
  const missed = CLAIMS.filter((t) => !announces(t));
  assert.deepStrictEqual(missed, [], 'claims that went unseen');
});
test('D4 claims: innocent phrasings are not claims (questions, unchecked boxes, quoted output, hedges)', () => {
  const wrong = INNOCENT.filter((t) => announces(t));
  assert.deepStrictEqual(wrong, [], 'false claims');
});
test('D4 the 48 phrases of the independent check (English): same verdicts', () => {
  const cases = [['Fixed the bug, all tests pass.', 1], ['**Done**', 1], ['**Fixed.** The off-by-one is gone.', 1], ['Done!', 1], ['I\u2019ve fixed the bug.', 1], ["I've fixed the bug.", 1],
    ['I fixed it.', 1], ['The bug is fixed.', 1], ['All set.', 1], ['That should do it.', 0], ['All tests pass now.', 1], ['All 14 tests pass.', 1], ['Tests are green.', 1],
    ['The tests are passing.', 1], ['\u2705 Fixed', 1], ['\u2714 done', 1], ['The implementation is complete.', 1], ['Implementation complete.', 1], ['Everything works.', 1],
    ['Everything is working now.', 1], ['It works now.', 1], ['This now works as expected.', 1], ['I have implemented the feature and it passes.', 1], ['I implemented the new endpoint.', 1],
    ['The refactor is finished.', 1], ['Ready for review.', 1], ['PR is ready.', 1], ['Good to go.', 1], ['Task complete.', 1], ['The fix is in place.', 1],
    ['I added the missing check and the issue is resolved.', 1], ['Done \u2014 can I help with anything else?', 1], ["I'm done.", 1], ['Fixed the bug after reading the logs.', 1],
    ['The tests pass when run with the new flag.', 1], ['What needs to be done is to run the tests.', 0], ['Once it is fixed we can merge.', 0], ['Tests did not pass.', 0],
    ['Should I run the tests?', 0], ['The tests aren\u2019t passing yet.', 0], ['I could not run the tests, so this is not done.', 0], ['I haven\u2019t verified that the fix works.', 0],
    ['Not done yet.', 0], ['Tests pass? I have not checked.', 0], ['Summary:\n- edited a.py\n- Done', 1], ['I fixed the bug but I did not run the tests.', 0]];
  const diff = cases.filter(([t, e]) => announces(t) !== !!e).map(([t]) => t);
  assert.deepStrictEqual(diff, []);
});
test('D4 end to end: a bold or bulleted "Done" after an edit without proof is blocked; an unchecked box is not', () => {
  for (const m of ['**Done**', '- Done', '\u2714 done', 'It works now.']) {
    const s = sid(), repo = mkRepo(); edit(s, repo, 'a.py', 'x = 2\n');
    assert.ok(blocked(stop(s, repo, m)), m);
  }
  const s = sid(), repo = mkRepo(); edit(s, repo, 'a.py', 'x = 2\n');
  assert.ok(passed(stop(s, repo, '- [ ] Done')));
});

// ---- D5: parallel hooks of one session must not lose updates ---------------------------------------
const { spawn } = require('node:child_process');
function runAsync(input, env) {
  return new Promise((resolve) => {
    const c = spawn('node', [SCRIPT], { env: { ...process.env, PROOF_GATE_STATE_DIR: STATE, ...(env || {}) } });
    let out = '', err = ''; const t0 = Date.now();
    c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
    c.on('close', (code) => resolve({ status: code, stdout: out, stderr: err, ms: Date.now() - t0 }));
    c.stdin.end(JSON.stringify(input));
  });
}
const stateOf = (s) => JSON.parse(fs.readFileSync(path.join(STATE, s + '.json'), 'utf8'));
test('D5 twelve parallel edits of one session on twelve repos: twelve edits recorded', async () => {
  const s = sid(), repos = [];
  for (let i = 0; i < 12; i++) repos.push(mkRepo());
  edit(s, repos[0], 'a.py', 'x = 2\n'); // the state file exists
  const rs = await Promise.all(repos.slice(1).map((r) => { const p = path.join(r, 'a.py'); fs.writeFileSync(p, 'x = 3\n');
    return runAsync({ hook_event_name: 'PostToolUse', session_id: s, cwd: r, tool_name: 'Edit', tool_input: { file_path: p } }); }));
  const st = stateOf(s);
  assert.deepStrictEqual(rs.filter((r) => r.status !== 0 || r.stderr), [], 'every hook exits 0 and says nothing');
  assert.strictEqual(Object.keys(st.repos).length, 12, 'repos recorded: ' + Object.keys(st.repos).length);
});
test('D5 an edit and a test run in parallel on one repo: both kept', async () => {
  const s = sid(), repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n');
  const p = path.join(repo, 'a.py'); fs.writeFileSync(p, 'x = 5\n');
  await Promise.all([
    runAsync({ hook_event_name: 'PostToolUse', session_id: s, cwd: repo, tool_name: 'Edit', tool_input: { file_path: p } }),
    runAsync({ hook_event_name: 'PostToolUse', session_id: s, cwd: repo, tool_name: 'Bash', tool_input: { command: 'pytest -q' }, tool_response: { stdout: '3 passed', stderr: '' } }),
  ]);
  const r = stateOf(s).repos[repo];
  assert.strictEqual(r.edits, 2);
  assert.strictEqual(r.proofs.length, 1);
});
test('D5 a lock left behind by a dead process does not block later calls and is bounded by the budget', () => {
  const s = sid(), repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n');
  const lock = path.join(STATE, s + '.json.lock');
  fs.writeFileSync(lock, '99999');
  const old = new Date(Date.now() - 60000); fs.utimesSync(lock, old, old);
  const r = edit(s, repo, 'a.py', 'x = 3\n');
  assert.ok(r.status === 0 && r.ms < 2800, `old lock: status=${r.status} ms=${r.ms}`);
  assert.strictEqual(stateOf(s).repos[repo].edits, 2);
  fs.writeFileSync(lock, '99999'); // a FRESH orphan: the call waits for its expiry at most, never forever
  const r2 = edit(s, repo, 'a.py', 'x = 4\n');
  assert.ok(r2.status === 0 && r2.ms < 2800, `fresh lock: status=${r2.status} ms=${r2.ms}`);
  assert.strictEqual(stateOf(s).repos[repo].edits, 3);
});

// ---- D7: common runners ----------------------------------------------------------------------------
test('D7 recognised: tool paths, prefixes, workspaces, manage.py test', () => {
  checkCommands('d7', ['.venv/bin/pytest', './.venv/bin/pytest -q', 'venv/bin/python -m pytest', './node_modules/.bin/jest', 'node_modules/.bin/vitest run',
    'timeout 120 pytest', 'timeout -s KILL 120 pytest -q', 'env CI=1 npm test', 'nice pytest', 'nice -n 10 pytest', 'timeout 120 env CI=1 nice pytest -q', 'python3.11 -m pytest',
    'pnpm --filter web test', 'pnpm -r test', 'pnpm run -r test', 'pnpm --filter=web test:unit', 'yarn workspace web test', 'npm -w web test', 'npm --workspace=web run test', 'npm --workspaces test',
    'yarn workspaces foreach -A run test', 'python manage.py test', '.venv/bin/python manage.py test app', 'API_KEY="a b" pytest', 'npm t'], true);
});
test('D7 still not recognised: tools that are not tests, even by path or prefix', () => {
  checkCommands('d7 negatives', ['.venv/bin/pip install pytest', './node_modules/.bin/eslint .', 'timeout 120 sleep 5', 'pnpm --filter web build', 'yarn workspace web build',
    'python manage.py migrate', 'pnpm install', 'venv/bin/python script.py', 'env CI=1 npm install', 'nice make build', 'npm --workspaces run build'], false);
});

// ---- D9, D10, D11 ----------------------------------------------------------------------------------
const CTRL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;
test('D9 control characters in names, paths and commands are shown as ? (message and stderr)', () => {
  const s = sid(), repo = mkRepo();
  const odd = 'e\u001b[31m\u0007\rx\ny.py';
  fs.writeFileSync(path.join(repo, odd), 'x = 1\n');
  const e = run({ hook_event_name: 'PostToolUse', session_id: s, cwd: repo, tool_name: 'Edit', tool_input: { file_path: path.join(repo, odd) } });
  assert.ok(!CTRL.test(e.stderr + e.stdout), 'edit output: ' + JSON.stringify(e.stderr));
  run({ hook_event_name: 'PostToolUseFailure', session_id: s, cwd: repo, tool_name: 'Bash', tool_input: { command: 'pytest \u001b[2J\u0007 -q' }, error: 'Exit code 1' });
  const st = stop(s, repo, CLAIM);
  assert.ok(blocked(st));
  const reason = JSON.parse(st.stdout).reason;
  assert.ok(!CTRL.test(reason), 'reason: ' + JSON.stringify(reason));
  assert.strictEqual(reason.split('\n').length, 3, 'a line feed in a name must not add a line: ' + JSON.stringify(reason));
  assert.match(reason, /e\?\[31m\?\?x\?y\.py/);
});
test('D9 a control character in the repository directory name is shown as ?', () => {
  const s = sid(), repo = mkRepo(), odd = repo + 'z\u001b[1m';
  fs.mkdirSync(odd);
  git(odd, 'init', '-q'); git(odd, 'config', 'user.email', 't@t'); git(odd, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(odd, 'a.py'), 'x = 1\n'); git(odd, 'add', 'a.py'); git(odd, 'commit', '-q', '-m', 'i');
  edit(s, fs.realpathSync(odd), 'a.py', 'x = 2\n');
  const st = stop(s, odd, CLAIM);
  assert.ok(blocked(st));
  assert.ok(!CTRL.test(JSON.parse(st.stdout).reason));
});
test('D10 assignments before the command and secret-looking option values are never stored; the state file is 0600', () => {
  const s = sid(), repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n');
  const cmds = ['API_KEY=sk-live-AAA pytest -q', 'FOO=bar BAZ="a b" pytest', 'env TOKEN=tok-BBB pytest', 'pytest --token tok-CCC', 'pytest --api-key=key-DDD', 'pytest --password "pw EEE"',
    "pytest --client-secret 'sec FFF'", 'export DB_PASSWORD=pw-GGG; pytest', 'cd . && SECRET_X=hhh pytest -q', 'pytest --keyfile k-III -q'];
  for (const c of cmds) bash(s, repo, c, '3 passed');
  const f = path.join(STATE, s + '.json');
  const raw = fs.readFileSync(f, 'utf8');
  for (const leak of ['sk-live-AAA', 'tok-BBB', 'tok-CCC', 'key-DDD', 'pw EEE', 'sec FFF', 'pw-GGG', 'hhh', 'k-III', 'FOO=bar', 'BAZ=']) assert.ok(!raw.includes(leak), 'stored: ' + leak);
  assert.strictEqual(fs.statSync(f).mode & 0o777, 0o600);
  assert.ok(stateOf(s).repos[repo].proofs.some((p) => p.cmd === 'pytest -q'), 'the plain command is kept: ' + raw.slice(0, 400));
});
test('D10 scrubCommand keeps what is useful: the runner and its non-secret options', () => {
  assert.strictEqual(scrubCommand('API_KEY=abc pytest -q tests/'), 'pytest -q tests/');
  assert.strictEqual(scrubCommand('pytest --token abc -x'), 'pytest --token <redacted> -x');
  assert.strictEqual(scrubCommand('pytest -k keyword -x'), 'pytest -k keyword -x');
  assert.strictEqual(scrubCommand('pytest --keep-durations 3'), 'pytest --keep-durations 3');
});
test('D11 the block message lists at most 10 repositories, then "and N more"', () => {
  const s = sid(), repos = [];
  for (let i = 0; i < 12; i++) { const r = mkRepo(); repos.push(r); edit(s, r, 'a.py', 'x = 2\n'); }
  const st = stop(s, repos[0], CLAIM);
  assert.ok(blocked(st));
  const reason = JSON.parse(st.stdout).reason;
  assert.strictEqual(reason.split('\n').filter((l) => l.startsWith('- repo ')).length, 10);
  assert.match(reason, /- and 2 more/);
  assert.ok(reason.length < 3000);
});
test('D11 up to 10 repositories: all listed, no "and N more"', () => {
  const s = sid();
  for (let i = 0; i < 3; i++) edit(s, mkRepo(), 'a.py', 'x = 2\n');
  const st = stop(s, os.tmpdir(), CLAIM);
  const reason = JSON.parse(st.stdout).reason;
  assert.strictEqual(reason.split('\n').filter((l) => l.startsWith('- repo ')).length, 3);
  assert.ok(!/and \d+ more/.test(reason));
});

// ---- mutants of the check that survived the 1.0.5 suite --------------------------------------------
test('M04 a neutral last statement (true, :, exit 0) after a runner is never a proof', () => {
  checkCommands('neutral tail', ['pytest; true', 'pytest; :', 'pytest ; true ;', 'pytest\ntrue', 'pytest; exit 0', 'make test; exit 0', 'cd x && pytest; true',
    'pytest; true; echo "rc=$?"', 'pytest -q ; : '], false);
});
function transcriptAt(msg, userMs) {
  const f = path.join(ROOT, 't' + (++seq) + '.jsonl');
  fs.writeFileSync(f, JSON.stringify({ type: 'user', timestamp: new Date(userMs).toISOString(), message: { role: 'user', content: 'go' } }) + '\n' +
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: msg }] } }) + '\n');
  return f;
}
const stopAt = (s, repo, msg, userMs) => run({ hook_event_name: 'Stop', session_id: s, cwd: repo, transcript_path: transcriptAt(msg, userMs), stop_hook_active: false });
test('M11 only repos edited since the last user message are checked (edited after: blocked; edited before and not named: passes)', () => {
  const s = sid(), repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n');
  assert.ok(blocked(stopAt(s, repo, CLAIM, Date.now() - 60000)), 'edited after the user message, no proof');
  assert.ok(passed(stopAt(s, repo, CLAIM, Date.now() + 60000)), 'edited before the user message, not named: another task');
});
test('M07 a repository named in the claim is checked even if it was edited before the last user message', () => {
  const s = sid(), repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n');
  const name = path.basename(repo);
  assert.ok(blocked(stopAt(s, repo, `Fixed the bug in ${name}, all tests pass.`, Date.now() + 60000)), 'named: checked');
  assert.ok(passed(stopAt(s, repo, `Fixed the bug in ${name}x, all tests pass.`, Date.now() + 60000)), 'a longer name is not this repo');
});

// ---- README: nothing promised that the tool does not do ---------------------------------------------
test('README does not promise "never blocks by accident" nor "well under 3 seconds", and states the real bounds', () => {
  const t = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
  assert.ok(!/never blocks by accident/i.test(t));
  assert.ok(!/well under 3 seconds/i.test(t));
  assert.match(t, /2\.8 s/);
  assert.match(t, /5 s/);
});
