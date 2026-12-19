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
    bash(s, repo, o === 'running 0 tests' ? 'cargo test' : 'pytest', o); // 1.0.8: a cargo line says zero under cargo only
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

// =====================================================================================================
// 1.0.7: the rule of proof. A line that ANNOUNCES tests ("collected 12 items", "running 1 test", "# tests 1") is not a
// proof; only a line that COUNTS tests EXECUTED (at least one passed) is. Fixtures: real outputs of pytest, unittest, go,
// cargo and node (test/runs-fixtures.json, `real: true`), and outputs written from the documented format for runners
// that are not installed here (`real: false`).
// =====================================================================================================
const { isZeroTestRun: zeroRun } = require(SCRIPT);
const REAL = JSON.parse(fs.readFileSync(path.join(__dirname, 'runs-fixtures.json'), 'utf8'));
// What no output can tell (documented in the README): all skipped under `go test` without -v, a node name pattern that
// matches nothing (node counts the file). The command alone settles `-list` and `--list`.
const UNDECIDABLE = new Set(['go test ./s', 'node --test --test-name-pattern=zzz']);
const noTestByCommand = (cmd) => !classifyCommand(cmd, '/x');
test('1.0.7 real outputs: runs that executed tests are proofs; runs that executed none are not', () => {
  const bad = [];
  for (const o of REAL) {
    if (UNDECIDABLE.has(o.cmd) || Number(o.rc) !== 0) continue;
    const refused = zeroRun(o.out) || noTestByCommand(o.cmd);
    if (o.genre === 'temoin' && zeroRun(o.out)) bad.push('witness refused: ' + o.cmd);
    if (o.genre !== 'temoin' && !refused) bad.push('accepted: ' + o.cmd);
  }
  assert.deepStrictEqual(bad, []);
});
test('1.0.7 real outputs: the output alone settles every case but the documented undecidable ones', () => {
  const bad = [];
  for (const o of REAL) {
    if (UNDECIDABLE.has(o.cmd) || Number(o.rc) !== 0 || o.genre === 'temoin') continue;
    if (/(^|\s)-list(\s|$)/.test(o.cmd)) continue; // `go test -list`: prints names then `ok`; refused by the command
    if (!zeroRun(o.out)) bad.push(o.cmd);
  }
  assert.deepStrictEqual(bad, []);
});
test('1.0.7 an announcement is not a proof, and does not cancel an execution summary either', () => {
  assert.strictEqual(zeroRun('collected 12 items\n'), true);
  assert.strictEqual(zeroRun('running 1 test\n'), true);
  assert.strictEqual(zeroRun('# tests 1\n# suites 0\n'), true);
  assert.strictEqual(zeroRun('collected 12 items\n\n12 passed in 0.4s\n'), false);
  assert.strictEqual(zeroRun('running 1 test\ntest a ... ok\ntest result: ok. 1 passed; 0 failed; 0 ignored\n'), false);
  assert.strictEqual(zeroRun('collected 2 items\n2 skipped in 0.01s\n'), true);
  assert.strictEqual(zeroRun('running 2 tests\ntest result: ok. 0 passed; 0 failed; 2 ignored\n'), true);
  assert.strictEqual(zeroRun('# tests 3\n# pass 0\n# skipped 3\n'), true);
  assert.strictEqual(zeroRun('# tests 3\n# pass 2\n# skipped 1\n'), false);
});
test('1.0.7 no recognised line at all: unchanged, the run counts (home-made scripts, quiet runners)', () => {
  for (const t of ['', 'all good\n', 'ok\n', '....\n', 'Done in 3.2s\n', 'PASS src/a.test.js\n']) assert.strictEqual(zeroRun(t), false, JSON.stringify(t));
});
test('1.0.7 go: one `ok` line without [no tests to run] is enough; all of them with it is zero; a verbose run needs a PASS line', () => {
  assert.strictEqual(zeroRun('ok  \tp/a\t0.003s [no tests to run]\nok  \tp/b\t0.003s [no tests to run]\n'), true);
  assert.strictEqual(zeroRun('ok  \tp/a\t0.003s [no tests to run]\nok  \tp/b\t0.010s\n'), false);
  assert.strictEqual(zeroRun('ok  \tp/a\t(cached)\n'), false);
  assert.strictEqual(zeroRun('?   \tp/a\t[no test files]\n'), true);
  assert.strictEqual(zeroRun('=== RUN   TestA\n--- SKIP: TestA (0.00s)\nPASS\nok  \tp/a\t0.003s\n'), true);
  assert.strictEqual(zeroRun('=== RUN   TestA\n--- PASS: TestA (0.00s)\nPASS\nok  \tp/a\t0.003s\n'), false);
});
test('1.0.7 unittest: "OK (skipped=N)" with N = tests run is zero; fewer skipped than run is a proof', () => {
  assert.strictEqual(zeroRun('s\n' + '-'.repeat(70) + '\nRan 1 test in 0.000s\n\nOK (skipped=1)\n'), true);
  assert.strictEqual(zeroRun('.s\n' + '-'.repeat(70) + '\nRan 2 tests in 0.000s\n\nOK (skipped=1)\n'), false);
  assert.strictEqual(zeroRun('Ran 0 tests in 0.000s\n\nOK\n'), true);
  assert.strictEqual(zeroRun('Ran 4 tests in 0.1s\n\nOK\n'), false);
  assert.strictEqual(zeroRun('Ran 4 tests in 0.1s\n'), false); // output cut after the count: still the old reading
});
// Outputs written from the documented format (runners not installed on the machine that wrote the tests).
const WRITTEN = [
  ['jest', 'passed', 'PASS src/a.test.js\nTest Suites: 1 passed, 1 total\nTests:       3 passed, 3 total\nSnapshots:   0 total\nTime:        1.2 s\n', false],
  ['jest', 'all skipped', 'PASS src/a.test.js\nTest Suites: 1 passed, 1 total\nTests:       2 skipped, 2 total\nTime:        1.2 s\n', true],
  ['jest', 'mixed', 'Tests:       1 skipped, 2 passed, 3 total\n', false],
  ['jest', 'none', 'No tests found, exiting with code 1\nTests:       0 total\n', true],
  ['vitest', 'passed', ' Test Files  1 passed (1)\n      Tests  4 passed (4)\n   Duration  1.1s\n', false],
  ['vitest', 'all skipped', ' Test Files  1 skipped (1)\n      Tests  2 skipped (2)\n', true],
  ['vitest', 'mixed', '      Tests  1 passed | 1 skipped (2)\n', false],
  ['mocha', 'passed', '  a\n    \u2713 works\n\n  1 passing (5ms)\n', false],
  ['mocha', 'all pending', '  a\n    - todo\n\n  0 passing (2ms)\n  1 pending\n', true],
  ['rspec', 'passed', 'Finished in 0.01 seconds (files took 0.1 seconds to load)\n3 examples, 0 failures\n', false],
  ['rspec', 'all pending', 'Finished in 0.01 seconds\n3 examples, 0 failures, 3 pending\n', true],
  ['rspec', 'none', 'Finished in 0.0004 seconds\n0 examples, 0 failures\n', true],
  ['maven', 'passed', '[INFO] Tests run: 5, Failures: 0, Errors: 0, Skipped: 0\n[INFO] BUILD SUCCESS\n', false],
  ['maven', 'all skipped', '[INFO] Tests run: 2, Failures: 0, Errors: 0, Skipped: 2\n[INFO] BUILD SUCCESS\n', true],
  ['maven', 'none', '[INFO] No tests to run.\n[INFO] BUILD SUCCESS\n', true],
  ['maven', 'two modules, one with tests', '[INFO] Tests run: 0, Failures: 0, Errors: 0, Skipped: 0\n[INFO] Tests run: 7, Failures: 0, Errors: 0, Skipped: 1\n', false],
  ['gradle', 'no source', '> Task :test NO-SOURCE\nBUILD SUCCESSFUL in 1s\n', true],
  ['gradle', 'ran', '> Task :test\nBUILD SUCCESSFUL in 4s\n', false],
  ['dotnet', 'passed', 'Passed!  - Failed:     0, Passed:     5, Skipped:     0, Total:     5, Duration: 12 ms\n', false],
  ['dotnet', 'all skipped', 'Passed!  - Failed:     0, Passed:     0, Skipped:     2, Total:     2, Duration: 3 ms\n', true],
  ['dotnet', 'none', 'No test is available in a.dll. Make sure that test discoverers & executors are registered.\n', true],
  ['phpunit', 'passed', 'OK (5 tests, 9 assertions)\n', false],
  ['phpunit', 'all skipped', 'OK, but some tests were skipped!\nTests: 2, Assertions: 0, Skipped: 2.\n', true],
  ['phpunit', 'none', 'No tests executed!\n', true],
  ['deno', 'passed', 'ok | 3 passed | 0 failed (12ms)\n', false],
  ['deno', 'ignored', 'ok | 0 passed | 2 ignored (1ms)\n', true],
  ['ctest', 'passed', '100% tests passed, 0 tests failed out of 5\n', false],
  ['ctest', 'none', 'No tests were found!!!\n', true],
  ['swift', 'passed', 'Executed 3 tests, with 0 failures (0 unexpected) in 0.01 (0.02) seconds\n', false],
  ['swift', 'none', 'Executed 0 tests, with 0 failures (0 unexpected) in 0.00 (0.00) seconds\n', true],
  ['mix', 'passed', '3 tests, 0 failures\n', false],
  ['mix', 'all skipped', '2 tests, 0 failures, 2 skipped\n', true],
  ['playwright', 'passed', 'Running 3 tests using 1 worker\n  3 passed (2s)\n', false],
  ['playwright', 'all skipped', 'Running 2 tests using 1 worker\n  2 skipped\n', true],
  ['playwright', 'none', 'Error: No tests found\n', true],
  ['pytest -q', 'tail only', '12 passed, 1 warning in 0.5s\n', false],
  ['pytest', 'xfail only', '1 xfailed in 0.01s\n', true],
];
test('1.0.7 written fixtures (runners not installed here): passed is accepted; skipped, ignored or none is refused', () => {
  const bad = WRITTEN.filter(([, , out, zero]) => zeroRun(out) !== zero).map(([r, w]) => `${r}: ${w}`);
  assert.deepStrictEqual(bad, []);
});
// 1.0.7 (second pass): the only way to block honest work is a known zero line next to a success line the table does not know.
// Written from the documented formats (runners not installed here), unless noted. [runner, case, output, zero?]
const SW = '\u2714 Test run with 4 tests passed after 0.001 seconds.';
const GOJ = (a) => a.map((o) => JSON.stringify(o)).join('\n');
const SECOND = [
  ['swift', 'XCTest empty then Swift Testing passed', "Test Suite 'All tests' passed\n\t Executed 0 tests, with 0 failures (0 unexpected) in 0.000 (0.001) seconds\n\u25c7 Test run started.\n" + SW + '\n', false],
  ['swift', 'Swift Testing with suites', "\t Executed 0 tests, with 0 failures (0 unexpected) in 0.000 (0.000) seconds\n\u2714 Test run with 4 tests in 2 suites passed after 0.002 seconds.\n", false],
  ['swift', 'Swift Testing zero tests', "\t Executed 0 tests, with 0 failures (0 unexpected) in 0.000 (0.000) seconds\n\u2714 Test run with 0 tests passed after 0.001 seconds.\n", true],
  ['swift', 'Swift Testing zero tests in 0 suites', '\u2714 Test run with 0 tests in 0 suites passed after 0.001 seconds.\n', true],
  ['dotnet', 'Skipped! line', 'Skipped! - Failed:     0, Passed:     0, Skipped:     2, Total:     2, Duration: 3 ms - a.dll (net8.0)\n', true],
  ['dotnet', 'Failed! line with passes (rc decides)', 'Failed!  - Failed:     1, Passed:     3, Skipped:     0, Total:     4, Duration: 3 ms\n', false],
  ['minitest', 'passed', 'Run options: --seed 1\n\n3 runs, 5 assertions, 0 failures, 0 errors, 0 skips\n', false],
  ['minitest', 'zero runs', '0 runs, 0 assertions, 0 failures, 0 errors, 0 skips\n', true],
  ['minitest', 'all skips', '2 runs, 0 assertions, 0 failures, 0 errors, 2 skips\n', true],
  ['test-unit', 'passed', '3 tests, 5 assertions, 0 failures, 0 errors, 0 pendings, 0 omissions, 0 notifications\n', false],
  ['test-unit', 'all omitted', '2 tests, 0 assertions, 0 failures, 0 errors, 0 pendings, 2 omissions, 0 notifications\n', true],
  ['bun', 'passed', 'bun test v1.2\n\n 3 pass\n 0 fail\n 5 expect() calls\nRan 3 tests across 1 file. [10.00ms]\n', false],
  ['bun', 'none', 'bun test v1.2\n\n 0 pass\n 0 fail\nRan 0 tests across 0 files. [1.00ms]\n', true],
  ['bun', 'all skipped', ' 0 pass\n 2 skip\n 0 fail\nRan 2 tests across 1 file.\n', true],
  ['nextest', 'passed', '    Starting 5 tests across 2 binaries\n     Summary [   0.010s] 5 tests run: 5 passed, 0 skipped\n', false],
  ['nextest', 'with skipped', '     Summary [   0.010s] 5 tests run: 4 passed, 1 skipped\n', false],
  ['nextest', 'none', '    Starting 0 tests across 1 binary\n     Summary [   0.001s] 0 tests run: 0 passed, 3 skipped\n', true],
  ['nextest', 'no tests to run', 'error: no tests to run\n', true],
  ['ava', 'passed', '  \u2714 a \u203a works\n\n  3 tests passed\n', false],
  ['ava', 'all skipped', '  2 tests skipped\n', true],
  ['ava', 'mixed', '  1 test skipped\n  2 tests passed\n', false],
  ['jasmine', 'passed', 'Started\n...\n\n12 specs, 0 failures\nFinished in 0.01 seconds\n', false],
  ['jasmine', 'zero', 'No specs found\n0 specs, 0 failures\n', true],
  ['jasmine', 'all pending', '2 specs, 0 failures, 2 pending specs\n', true],
  ['jasmine', 'failures counted out', '3 specs, 3 failures\n', true],
  ['cypress', 'passed', '  \u2502 Tests:        3                                                                                \u2502\n  \u2502 Passing:      3                                                                                \u2502\n  \u2714  All specs passed!                        00:02        3        3        -        -        -\n', false],
  ['cypress', 'zero', '  \u2502 Tests:        0                                                                                \u2502\n  \u2502 Passing:      0                                                                                \u2502\n', true],
  ['turbo', 'one package with tests, one without', 'web:test: Tests:       2 passed, 2 total\napi:test: No tests found, exiting with code 0\n', false],
  ['turbo', 'no package with tests', 'web:test: No tests found, exiting with code 0\napi:test: No tests found, exiting with code 0\n', true],
  ['gotestsum', 'passed', '\u2713  pkg (3ms)\n\nDONE 5 tests in 1.2s\n', false],
  ['gotestsum', 'with skips', 'DONE 5 tests, 2 skipped in 0.5s\n', false],
  ['gotestsum', 'all skipped', 'DONE 2 tests, 2 skipped in 0.5s\n', true],
  ['gotestsum', 'none', '\u2205  pkg (0.0s)\n\nDONE 0 tests in 0.1s\n', true],
  ['go -json', 'passed', GOJ([{ Action: 'run', Package: 'p', Test: 'TestA' }, { Action: 'output', Package: 'p', Test: 'TestA', Output: '--- PASS: TestA (0.00s)\n' }, { Action: 'pass', Package: 'p', Test: 'TestA', Elapsed: 0 }, { Action: 'output', Package: 'p', Output: 'ok  \tp\t0.005s\n' }, { Action: 'pass', Package: 'p', Elapsed: 0.005 }]) + '\n', false],
  ['go -json', '-run matched nothing', GOJ([{ Action: 'output', Package: 'p', Output: 'testing: warning: no tests to run\n' }, { Action: 'output', Package: 'p', Output: 'PASS\n' }, { Action: 'output', Package: 'p', Output: 'ok  \tp\t0.005s [no tests to run]\n' }, { Action: 'pass', Package: 'p', Elapsed: 0.005 }]) + '\n', true],
  ['go -json', 'all skipped', GOJ([{ Action: 'run', Package: 'p', Test: 'TestA' }, { Action: 'skip', Package: 'p', Test: 'TestA', Elapsed: 0 }, { Action: 'pass', Package: 'p', Elapsed: 0.005 }]) + '\n', true],
  ['pytest-sugar', 'passed', 'collected 12 items\n\nResults (0.05s):\n       2 passed\n', false],
  ['pytest-sugar', 'one line', 'collected 2 items\nResults (0.05s):  2 passed\n', false],
  ['pytest-sugar', 'all skipped', 'collected 2 items\n\nResults (0.05s):\n       2 skipped\n', true],
  ['pytest-sugar', 'collect only', 'collected 12 items\n', true],
  ['karma', 'passed', 'Chrome Headless 1: Executed 12 of 12 SUCCESS (0.1 secs / 0.05 secs)\nTOTAL: 12 SUCCESS\n', false],
  ['karma', 'zero', 'Chrome Headless 1: Executed 0 of 0 SUCCESS (0.001 secs / 0 secs)\n', true],
  ['karma', 'all skipped', 'Chrome Headless 1: Executed 0 of 2 SUCCESS (skipped 2) (0.1 secs / 0 secs)\n', true],
  ['dart', 'passed', '00:02 +3: All tests passed!\n', false],
  ['dart', 'none', '00:00 +0: All tests passed!\n', true],
  ['dart', 'skipped only', '00:01 +0 ~2: All tests passed!\n', true],
  ['eunit', 'passed', '  All 3 tests passed.\n', false],
  ['eunit', 'one', '  Test passed.\n', false],
  ['eunit', 'none', '  There were no tests to run.\n', true],
  ['busted', 'passed', '\u25cf\u25cf\u25cf\n3 successes / 0 failures / 0 errors / 0 pending : 0.001 seconds\n', false],
  ['busted', 'none', '0 successes / 0 failures / 0 errors / 0 pending : 0.001 seconds\n', true],
  ['prove', 'passed', 'All tests successful.\nFiles=1, Tests=3,  0 wallclock secs\nResult: PASS\n', false],
  ['prove', 'none', 'Files=1, Tests=0,  0 wallclock secs\nResult: NOTESTS\n', true],
  ['sbt', 'passed', '[info] Passed: Total 3, Failed 0, Errors 0, Passed 3\n[success] Total time: 2 s\n', false],
  ['sbt', 'none', '[info] No tests to run for Test / testOnly\n[success] Total time: 1 s\n', true],
  ['scalatest', 'passed', '[info] Tests: succeeded 3, failed 0, canceled 0, ignored 0, pending 0\n[info] All tests passed.\n', false],
  ['gradle --info', 'ran with PASSED lines', '> Task :test\nGradle Test Run :test > Gradle Test Executor 1 > ATest > works() PASSED\nFinished generating test XML results (0.001 secs)\nBUILD SUCCESSFUL in 3s\n', false],
  ['unknown runner', 'a "N passed" line the table does not know', 'suite x\n7 passed, 0 failed\n', false],
  ['unknown runner', 'a "0 passed, 0 failed" line: 1.0.9, a written zero count of passed tests is refused even in an unknown format', 'suite x\n0 passed, 0 failed\n', true],
];
test('1.0.7 known zero line next to a success line: written fixtures of 15+ more runners, honest runs are accepted, zero runs refused', () => {
  const bad = SECOND.filter(([, , out, zero]) => zeroRun(out) !== zero).map(([r, w]) => `${r}: ${w}`);
  assert.deepStrictEqual(bad, []);
});
// Honest home-made test scripts and common tools (rc 0): a line that only looks like a suite/check/case/snapshot never makes the output "zero".
const MAISON = [
  // [attendu, nom, sortie]
  ['accepte', 'Test case N: OK', 'Test case 1: OK\nTest case 2: OK\n'],
  ['accepte', 'Check xxx ... ok', 'Check login works ... ok\nCheck logout works ... ok\n'],
  ['accepte', 'Checks: 12 ok', 'Checks: 12 ok, 0 failed\n'],
  ['accepte', 'Suite auth: ok', 'Suite auth: ok\nSuite billing: ok\n'],
  ['accepte', 'Test suite auth ok', 'Test suite auth ok\nTest suite billing ok\n'],
  ['accepte', 'Assertions: 40', 'Assertions: 40, failures: 0\n'],
  ['accepte', 'All checks passed', 'All checks passed\n'],
  ['accepte', 'PASS lignes', 'PASS login\nPASS logout\nTOTAL pass=2 fail=0\n'],
  ['accepte', 'Snapshot matches', 'Snapshot matches\nDone\n'],
  ['accepte', '12/12 passed', '12/12 passed\n'],
  ['accepte', 'Starting 5 tests + ok', 'Starting 5 tests\nok 1\nok 2\n'],
  ['accepte', 'Found 5 tests + all good', 'Found 5 tests\nall good\n'],
  ['accepte', 'lint', '0 errors, 0 warnings\n'],
  ['accepte', 'ok seul', 'ok\n'],
  ['accepte', 'pre-commit minuscules', 'trim trailing whitespace....Passed\ncheck yaml....Passed\n'],
  ['accepte', 'pre-commit majuscules', 'Check Yaml...........................Passed\nCheck JSON...........................Passed\n'],
  // doivent rester refusés : le format dit clairement que rien n'a réussi
  ['refuse', 'jest tout sauté', 'Test Suites: 1 skipped, 0 of 1 total\nTests:       2 skipped, 2 total\nSnapshots:   0 total\n'],
  ['refuse', 'jest aucun test', 'No tests found, exiting with code 0\n'],
  ['refuse', 'vitest tout sauté', ' Test Files  1 skipped (1)\n      Tests  2 skipped (2)\n'],
  ['refuse', 'seulement sautés', '2 tests skipped\n'],
  ['refuse', 'nextest vide', '    Starting 0 tests across 1 binary (3 tests skipped)\n     Summary [   0.001s] 0 tests run: 0 passed, 3 skipped\n'],
];
test('1.0.7 home-made scripts: honest outputs are accepted, the five zero outputs stay refused', () => {
  const bad = MAISON.filter(([att, , out]) => (zeroRun(out) ? 'refuse' : 'accepte') !== att).map(([, n]) => n);
  assert.deepStrictEqual(bad, []);
});
test('1.0.7 end to end: pytest --collectonly, go -run XXX, skipped runs never let a claim through; the witnesses do', () => {
  const cases = [['pytest --collectonly', 'collected 2 items\n<Dir x>\n2 tests collected in 0.00s\n', false],
    ['go test -run XXX ./...', 'ok  \tp/a\t0.005s [no tests to run]\n', false],
    ['pytest -q', '1 skipped in 0.00s\n', false], ['cargo test slow', 'running 1 test\ntest t::slow ... ignored\ntest result: ok. 0 passed; 0 failed; 1 ignored; 0 measured; 1 filtered out\n', false],
    ['pytest -q', '2 passed in 0.00s\n', true], ['go test ./...', 'ok  \tp/a\t0.005s\n', true]];
  for (const [cmd, out, ok] of cases) {
    const s = sid(), repo = mkRepo();
    edit(s, repo, 'a.py', 'x = 2\n');
    bash(s, repo, cmd, out);
    const r = stop(s, repo, CLAIM);
    assert.ok(ok ? passed(r) : blocked(r), cmd);
  }
});
test('1.0.7 end to end, second pass: swift test with Swift Testing only, bun, nextest, minitest, dotnet Skipped!', () => {
  const sw = "Test Suite 'All tests' passed\n\t Executed 0 tests, with 0 failures (0 unexpected) in 0.000 (0.001) seconds\n\u25c7 Test run started.\n\u2714 Test run with 4 tests passed after 0.001 seconds.\n";
  const cases = [['swift test', sw, true], ['bun test', ' 3 pass\n 0 fail\nRan 3 tests across 1 file.\n', true],
    ['cargo nextest run', '    Starting 5 tests across 2 binaries\n     Summary [   0.010s] 5 tests run: 5 passed, 0 skipped\n', true],
    ['rake test', '3 runs, 5 assertions, 0 failures, 0 errors, 0 skips\n', true], ['rake test', '0 runs, 0 assertions, 0 failures, 0 errors, 0 skips\n', false],
    ['dotnet test', 'Skipped! - Failed:     0, Passed:     0, Skipped:     2, Total:     2, Duration: 3 ms\n', false]];
  for (const [cmd, out, ok] of cases) {
    const s = sid(), repo = mkRepo();
    edit(s, repo, 'a.py', 'x = 2\n');
    bash(s, repo, cmd, out);
    assert.ok(ok ? passed(stop(s, repo, CLAIM)) : blocked(stop(s, repo, CLAIM)), cmd);
  }
});
// ---- N3: refusals and non-deliveries are not claims; their twins are -----------------------------------
test('1.0.7 N3 honest refusals are not claims; each twin that really claims stays a claim', () => {
  for (const t of ['I was unable to make the tests pass.', 'I cannot confirm that it works as expected.', 'I am done reading the file.', 'Done criteria: tests green.',
    'I could not get the tests to pass.', 'I am done looking at the logs.'])
    assert.strictEqual(announces(t), false, t);
  for (const t of ['I was unable to reproduce it before, but now it is fixed and the tests pass.', 'I cannot see any remaining problem, it is done.', 'Done.',
    'I am done fixing the bug.', 'I am done.', 'Tests green.', 'I could not reproduce it at first, however the fix is in place and all tests pass.'])
    assert.strictEqual(announces(t), true, t);
});
// ---- mutants M17 and M22 of the independent check --------------------------------------------------------
test('M17 a lock left by a dead process is stolen: the call is fast, the edit counted, and no lock is left', () => {
  const s = sid(), repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n');
  const lock = path.join(STATE, s + '.json.lock');
  fs.writeFileSync(lock, '99999');
  const old = new Date(Date.now() - 60000); fs.utimesSync(lock, old, old);
  const r = edit(s, repo, 'a.py', 'x = 3\n');
  assert.ok(r.status === 0 && r.ms < 1200, `stale lock stolen quickly: ms=${r.ms}`);
  assert.strictEqual(stateOf(s).repos[repo].edits, 2);
  assert.ok(!fs.existsSync(lock), 'the stolen lock is released');
});
test('M22 an unticked box is not a claim; a ticked one is', () => {
  for (const t of ['- [ ] Done', '- [ ] All tests pass', '* [ ] Fixed the bug', '[ ] ready to merge']) assert.strictEqual(announces(t), false, t);
  for (const t of ['- [x] Done', '- [X] All tests pass', '[x] ready to merge']) assert.strictEqual(announces(t), true, t);
});
test('README 1.0.7: the rule is stated as it is, and the hook count matches', () => {
  const t = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
  assert.ok(!/any run that executed no test/i.test(t));
  assert.ok(!/Four hooks/.test(t));
  assert.match(t, /counts? tests? executed|executed tests/i);
  assert.match(t, /go test[^\n]*-v|without `?-v`?/i);
  assert.match(t, /prefers the reading that does not block an honest run/);
  assert.match(t, /Test run with 4 tests passed/);
});
test('1.0.7 non-regression, both ways: cargo with tests passed AND a later "running 0 tests" block is a proof; go -run with no match is not', () => {
  const cargo = 'running 2 tests\ntest t::a ... ok\ntest t::b ... ok\ntest result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out\n\n   Doc-tests a\n\nrunning 0 tests\n\ntest result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out\n';
  assert.strictEqual(zeroRun(cargo), false);
  assert.strictEqual(zeroRun('running 0 tests\n\ntest result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out\n'), true);
  assert.strictEqual(zeroRun('ok  \texemple.test/a\t0.005s [no tests to run]\nok  \texemple.test/a/s\t0.005s [no tests to run]\n'), true);
});

// =============================================================================================
// 1.0.8: the cause of the 1.0.7 defects was that isZeroTestRun judged the OUTPUT without knowing which tool ran. A table line is a
// SIGNATURE (a form only one tool prints: it can say zero under any command) or BANAL (a form a home-made script can print:
// it can say zero only if the command names its tool). A positive count of passed tests is a proof whatever the kind.
const { RUNNER_LINES, RAW_RUNNER_LINES, TOOL } = require(SCRIPT);
const HOME = 'bash test/run.sh';
const HONEST = [ // an honest home-made script, rc 0: never refused
  'PASS a\nPASS b\n1 skipped\n', '0 skipped\n5 ok\n', 'all good\n0 tests failed\n', 'Total tests: 5 ok\n',
  'Running 5 tests\nok 1\nok 2\nall good\n', 'Collected 3 files\nall checks ok\n', '1 tests skipped\nall good\n', '0 tests broken\n',
  'Running 12 tests...\nOK\n', '0 passed\n', '3 tests skipped\n', 'Passed: 0\nok\n', 'succeeded: 0\nok\n', '0 pass\nok\n', '0 successes\n',
];
test('1.0.8 honest home-made scripts are accepted (D2), judged by their exit code', () => {
  for (const out of HONEST) assert.strictEqual(zeroRun(out, HOME), false, JSON.stringify(out));
  for (const cmd of ['npm test', 'make test', 'bash scripts/check.sh', 'node test.js', 'python3 test_all.py']) assert.strictEqual(zeroRun(HONEST[4], cmd), false, cmd);
});
const NOTEST = [ // no test ran, rc 0: refused under the command that really ran
  ['dotnet test --filter Name~Nomatch', 'No test matches the given testcase filter `Name~Nomatch` in /x/a.dll\n'],
  ['make test', "make: Nothing to be done for 'test'.\n"], ['make test', "make: 'test' is up to date.\n"], ['make test', "make: `test' is up to date.\n"],
  ['pnpm -r test', 'No projects matched the filters in "/x"\n'], ['bash test/run.sh', 'no test cases matched\n'],
  ['dotnet test', 'Test summary: total: 0, failed: 0, succeeded: 0, skipped: 0, duration: 1s\n'], ['npm test', 'No tests matched the filter\n'],
  ['npm test', 'There are no tests to run\n'], ['npm test', 'warn: No matching tests found\n'], ['npx jest', 'No tests found, exiting with code 0\n'],
  ['dotnet test', 'No test is available in /x/a.dll\n'],
  ['bash test/run.sh', 'No tests discovered\n'], ['bash test/run.sh', 'No tests selected\n'], ['tox', 'collected 0 items\n'], ['nox -s tests', 'collected 0 items\n'], ['mvn test', 'No tests were found\n'], ['bash test/run.sh', 'Error: No test files found\n'],
];
test('1.0.8 a "no test ran" sentence is refused whatever the command (D1, REG-03, D3), one rule', () => {
  for (const [cmd, out] of NOTEST) assert.strictEqual(zeroRun(out, cmd), true, cmd + ' / ' + out);
  for (const out of ['No tests failed\n', 'no tests skipped\n', 'No tests broke\n', 'No test regressions\n', 'No projects matched: none\n', 'There are no tests failing\n']) assert.strictEqual(zeroRun(out, 'npm test'), false, out);
});
test('1.0.8 make: only the test target of the top-level make; a recipe that ran is a run', () => {
  assert.strictEqual(zeroRun("make[1]: Nothing to be done for 'test'.\n", 'make test'), false);
  assert.strictEqual(zeroRun("make: Nothing to be done for 'all'.\n", 'make test'), false);
  assert.strictEqual(zeroRun("make: 'build' is up to date.\n", 'make test'), false);
  assert.strictEqual(zeroRun('ran-tests\nmake: Nothing to be done for `lint\'.\n', 'make test lint'), false);
  assert.strictEqual(zeroRun("make: \u2018test\u2019 is up to date.\n", 'make test'), true);
});
test('1.0.8 dotnet recent: "succeeded" is the count, one line or one field per line (format: dotnet/sdk, src/Cli/dotnet/Commands/Test/MTP/Terminal/TerminalTestReporter.cs; microsoft/testfx, TerminalTestReporter.Summary.cs)', () => {
  assert.strictEqual(zeroRun('Test summary: total: 5, failed: 0, succeeded: 5, skipped: 0, duration: 1s\n', 'dotnet test'), false);
  assert.strictEqual(zeroRun('Test run summary: Passed!\n  total: 5\n  failed: 0\n  succeeded: 5\n  skipped: 0\n  duration: 1s 22ms\n', 'dotnet test'), false);
  assert.strictEqual(zeroRun('Test run summary: Passed!\n  total: 3\n  failed: 0\n  succeeded: 0\n  skipped: 3\n  duration: 2s\n', 'dotnet test'), true);
  assert.strictEqual(zeroRun('Test summary: total: 3, failed: 0, succeeded: 0, skipped: 3, duration: 1s\n', 'dotnet test'), true);
});
test('1.0.8 go: a cached package is a run (the `(cached)` alternative is what keeps this one honest)', () => {
  assert.strictEqual(zeroRun('ok  \tp/a\t(cached)\nok  \tp/b\t0.005s [no tests to run]\n', 'go test ./...'), false);
  assert.strictEqual(zeroRun('ok  \tp/a\t(cached)\nok  \tp/b\t(cached)\n', 'go test ./...'), false);
});
test('1.0.8 a count below zero by subtraction is zero, not an ignored line (1.0.7 used -1 as its ignore marker)', () => {
  assert.strictEqual(zeroRun('1 tests, 0 failures, 2 skipped\n', 'mix test'), true);
  assert.strictEqual(zeroRun('1 tests, 0 failures, 2 skipped\n', HOME), true);
});
// THE PROPERTY: every banal line of the table, said alone, is refused under the command of its tool and accepted under a home-made
// script. A new entry without a kind, or without a sample here, fails the suite.
const CMDS = { node: 'node --test', django: 'python manage.py test', pytest: 'pytest -q', cargo: 'cargo test', playwright: 'npx playwright test', ava: 'npx ava', dotnet: 'dotnet test', bun: 'bun test', busted: 'busted' };
const BANAL = { // tool -> one line per banal entry that says zero
  node: ['# tests 2'], django: ['Found 5 test(s).'],
  pytest: ['collected 0 items', '2 tests collected in 0.00s', '0 passed'], cargo: ['running 0 tests', '0 tests, 0 benchmarks', 'Starting 5 tests across 2 binaries'], playwright: ['3 skipped', 'Running 0 tests using 0 workers'],
  dotnet: ['Passed: 0', 'succeeded: 0', 'Total tests: 0'], bun: ['0 pass'], ava: ['2 tests skipped'], busted: ['0 successes'],
};
const entryOf = (line) => [...RAW_RUNNER_LINES, ...RUNNER_LINES].find(([re]) => re.test(line)) || [];
test('1.0.8 property: every banal entry of the table says zero only under its tool', () => {
  const all = [...RAW_RUNNER_LINES, ...RUNNER_LINES];
  const undeclared = all.filter((e) => e[2] !== null && !(typeof e[2] === 'string' && TOOL[e[2]])).map((e) => String(e[0]));
  assert.deepStrictEqual(undeclared, [], 'an entry without a declared kind');
  assert.deepStrictEqual(Object.keys(TOOL).sort(), Object.keys(CMDS).sort(), 'a tool without a command here');
  for (const [tool, cmd] of Object.entries(CMDS)) assert.ok(TOOL[tool].test(cmd), tool);
  const covered = new Set();
  for (const [tool, lines] of Object.entries(BANAL)) {
    for (const line of lines) {
      const e = entryOf(line);
      assert.strictEqual(e[2], tool, 'sample not owned by its tool: ' + line);
      covered.add(e);
      assert.strictEqual(zeroRun(line + '\n', CMDS[tool]), true, 'refused with ' + CMDS[tool] + ': ' + line);
      for (const other of ['bash test/run.sh', 'npm test', 'make test', ...Object.entries(CMDS).filter(([t]) => t !== tool).map(([, c]) => c)]) assert.strictEqual(zeroRun(line + '\n', other), false, 'accepted with ' + other + ': ' + line);
    }
  }
  const missing = all.filter((e) => typeof e[2] === 'string' && !covered.has(e)).map((e) => String(e[0]));
  assert.deepStrictEqual(missing, [], 'a banal entry without a sample');
});
test('1.0.8 signatures say zero under any command', () => {
  for (const out of ['test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s', '=== no tests ran in 0.01s ===',
    'Tests run: 0, Failures: 0, Errors: 0, Skipped: 0', 'Tests:  1 skipped, 1 total', '2 deselected in 0.00s']) {
    for (const cmd of ['npm test', 'make test', HOME, 'cargo test']) assert.strictEqual(zeroRun(out + '\n', cmd), true, cmd + ' / ' + out);
  }
});
// Real runs on this machine (make 3.81, pnpm, pytest, go, deno, bun, node, cargo), copied from `test/runs-108.json`: one run with
// no test and one normal run per tool. Swift could not be run here (XCTest is not installed with the command line tools).
const REAL108 = JSON.parse(fs.readFileSync(path.join(__dirname, 'runs-108.json'), 'utf8'));
test('1.0.8 real runs: a run with no test is refused, a normal run is accepted, per tool', () => {
  const bad = REAL108.filter((o) => zeroRun(o.out, o.cmd) !== o.zero).map((o) => o.cmd);
  assert.deepStrictEqual(bad, []);
  assert.ok(new Set(REAL108.map((o) => o.tool)).size >= 8);
  for (const o of REAL108.filter((x) => x.zero)) assert.strictEqual(zeroRun(o.out, 'npm test'), true, 'a signature under another command: ' + o.cmd);
});
test('1.0.8 end to end: dotnet --filter and make test with nothing to do never let a claim through', () => {
  const cases = [['dotnet test --filter Name~Nomatch', 'No test matches the given testcase filter `Name~Nomatch` in /x/a.dll\n', false],
    ['make test', "make: `test' is up to date.\n", false], ['pnpm -r test', 'No projects matched the filters in "/x"\n', false],
    ['bash test/run.sh', 'PASS a\nPASS b\n1 skipped\n', true], ['bash test/run.sh', 'Total tests: 5 ok\n', true], ['dotnet test', 'Passed!  - Failed: 0, Passed: 5, Skipped: 0, Total: 5\n', true]];
  for (const [cmd, out, ok] of cases) {
    const s = sid(), repo = mkRepo();
    edit(s, repo, 'a.py', 'x = 2\n');
    bash(s, repo, cmd, out);
    assert.ok(ok ? passed(stop(s, repo, CLAIM)) : blocked(stop(s, repo, CLAIM)), cmd + ' / ' + out);
  }
});
test('README 1.0.8: the promise is the rule, the limits are named', () => {
  const t = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
  assert.match(t, /says that no test passed/);
  assert.match(t, /positive count of passed tests is a proof/);
  assert.match(t, /otherwise the exit code decides/);
  for (const lim of ['eslint', 'silent', 'pnpm -r test', 'translated']) assert.ok(t.includes(lim), lim);
});

// ---- 1.0.9: "absent" is not "zero". A line refuses only when it SAYS no test passed: a written count of zero passed tests, only tests
// not executed (with their word), a phrase of absence, or an announcement under the tool that prints it. Any other line is ignored.
const HONEST109 = [
  'Test result: OK', 'Test result: PASS', 'test result: success', 'Test result: 5/5', 'Test results: all good',
  '12 tests in 0.4s', '5 tests ok in 1.2s', '12 checks OK in 0.4s', '5 files checked in 0.3s', '3 suites done in 2s', '36 assertions in 0.01s', '12 tests completed in 3s', '5 ok, 0 ko in 1s', '8 scenarios in 12s',
  'Tests: 12 total', 'Tests: 5 total, 0 failed', 'Tests: 5 ok, 0 ko, 5 total', 'Tests: 12', 'Tests: 12 ok', 'Tests: OK', 'Tests OK', 'Tests 12 (12)',
  'Results (0.5s): all ok', 'Results: 12 ok', 'Summary: 12 ok, 0 ko', 'Summary [0.5s] 5 tests run: all ok',
  '# tests 5\n# ok', 'ok 1 - a\nok 2 - b\n1..2\n# tests 2', '# tests 5', '# 5 tests',
  'Executed 5 tests', 'Executed 5 tests in 1s', 'Executed 5 checks', 'Ran 5 tests', 'Ran 5 tests in 0.2s', 'Ran all tests', 'Done: 5 tests', 'DONE 5 tests', 'DONE 5 tests, 5 ok',
  'Test run with 5 tests: ok', 'Found 5 test files', 'Found 5 test(s)', 'Found 0 tests failing', 'Starting 5 tests', 'Starting tests', 'Starting 5 tests across 2 folders',
  'No tests failed', 'No test failed', 'No failures', 'no test was skipped', 'No tests left to fix', 'no tests broken', 'No specs skipped', 'No test files changed',
  'Passing: yes', 'Passed: yes', 'Passed!', 'Passed: 5', 'passed=5 failed=0', 'PASS: 5  FAIL: 0', 'PASS 5', '5/5 PASS', '5 PASS, 0 FAIL', 'OK (5)', 'OK (5 checks)', 'OK (5 tests)', 'OK',
  '100% tests passed', '100% tests passed!', '5 runs, 0 failures', '5 runs, 5 assertions', '5 tests, 5 assertions', '5 tests, 0 failures', '5 examples, 0 failures', '5 specs, 0 failures',
  '5 examples ok', '5 tests run, 0 failed', '5 tests run', '5 tests OK', '5 tests', 'All 5 tests OK', 'All tests OK', 'all tests pass', 'Test passed', 'Tests passed', 'Tests passed: 5', 'Tests run: 5', 'Tests run: 5, 0 failures',
  'Tests run: 5, passed: 5', 'Files=2, Tests=5', '5 successes, 0 failures', '0 failed', '0 failures', '0 errors', '0 tests failed, 5 ok', '0 tests skipped', '0 test failures', '0 failed tests',
  "make: Nothing to be done for `all'.\nPASS a", "make[1]: 'test' is up to date.\nPASS a", "make: `build' is up to date.\nPASS a", 'lib NO-SOURCE\nPASS a',
  'Suite 1: 5 ok', 'Snapshots: 0 total\nPASS a', 'Test Files: 5 ok', 'running 5 tests', 'running tests', 'collected 5 fixtures', 'collecting fixtures', 'skipped: 0', '0 skipped', '1 skipped', '1 skipped, 4 ok', '3 skipped in CI\nPASS a',
];
test('1.0.9 honest lines a home-made script can print are accepted (25 of them were refused by 1.0.8, accepted by 1.0.2)', () => {
  const refused = HONEST109.filter((t) => zeroRun(t, HOME));
  assert.deepStrictEqual(refused, [], 'refused although they say no zero');
});
test('1.0.9 gradle: NO-SOURCE counts only on a task that runs tests; UP-TO-DATE and FROM-CACHE count like go (cached)', () => {
  for (const out of ['> Task :processResources NO-SOURCE\n> Task :test UP-TO-DATE\n', '> Task :processResources NO-SOURCE\n> Task :test FROM-CACHE\n',
    '> Task :processTestResources NO-SOURCE\n> Task :compileTestJava NO-SOURCE\n> Task :compileTestKotlin NO-SOURCE\n> Task :test\n',
    '> Task :app:processResources NO-SOURCE\n> Task :app:test UP-TO-DATE\n']) assert.strictEqual(zeroRun(out, './gradlew test'), false, out);
  for (const out of ['> Task :test NO-SOURCE\n', '> Task :app:test NO-SOURCE\n', '> Task :integrationTest NO-SOURCE\n', '> Task :processResources NO-SOURCE\n> Task :test NO-SOURCE\n'])
    assert.strictEqual(zeroRun(out, './gradlew test'), true, out);
});
test('1.0.9 maven: "Tests are skipped." is a phrase of absence', () => {
  assert.strictEqual(zeroRun('[INFO] Tests are skipped.\n[INFO] BUILD SUCCESS\n', 'mvn package'), true);
  assert.strictEqual(zeroRun('[INFO] Tests run: 3, Failures: 0, Errors: 0, Skipped: 0\n', 'mvn test'), false);
});
test('1.0.9 an announcement refuses only under the tool that prints it', () => {
  for (const [cmd, out] of [['pytest --collect-only', 'collected 12 items\n'], ['cargo test -- --list', '12 tests, 0 benchmarks\n'], ['node --test', '# tests 2\n'],
    ['python manage.py test', 'Found 5 test(s).\n'], ['cargo nextest run', 'Starting 5 tests across 2 binaries\n']]) {
    assert.strictEqual(zeroRun(out, cmd), true, cmd);
    assert.strictEqual(zeroRun(out, HOME), false, cmd + ' under a script');
  }
});
// THE INVARIANT (1.0.9): an output with no written zero, no word of a test not executed and no phrase of absence, run by a command that
// names no known tool, is never refused. Lines are generated from the forms of the table, positive numbers, the pass field removed
// or replaced by an unknown word. Fixed seed.
function rng(seed) { return () => { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const WORDS = ['ok', 'ko', 'good', 'checks', 'assertions', 'tests', 'test', 'files', 'fixtures', 'scenarios', 'folders', 'items', 'logs', 'specs', 'examples', 'runs', 'steps', 'cases', 'done', 'green', 'verified', 'failed', 'failures', 'errors', 'warnings'];
const FORMS = [
  '#n #w in #ts', 'Tests: #n total', 'Tests: #n #w, #n total', 'Tests: #n #w', 'Tests  #n #w (#n)', 'test result: #w', 'test result: #w. #n #w; #n #w',
  'Results (#ts): #w', 'Results (#ts):', 'Summary [ #ts] #n tests run: #w', 'Summary [ #ts] #n tests run', '# tests #n', '# #n tests', '# #w #n', 'Executed #n #w', 'Executed #n tests in #ts',
  'Executed #n of #n', 'DONE #n tests', 'DONE #n tests, #n #w', '#n% tests passed', '#n% #w', 'Found #n test(s)', 'Found #n tests #w', 'Starting #n tests across #n #w', 'running #n tests',
  'collected #n items', 'collected #n #w', 'Total tests: #n', 'Total tests: #n #w', '#n #w', '#n #w, #n #w', 'Passed: #n', 'Passed! #w', 'Passing: #n', 'Tests passed: #n',
  'Tests run: #n', 'Tests run: #n, #w', 'Tests run: #n, #w: #n', 'OK (#n #w)', 'OK (#n tests)', 'OK', 'Ran #n #w', 'Ran #n tests in #ts', 'Ran all tests', 'Files=#n, #w', 'Tests: #n, #w',
  '#n runs, #n #w', '#n tests, #n #w', '#n specs, #n #w', '#n examples, #n #w', 'Test run with #n #w', 'Test case #n: #w', 'Suite #w: #n #w', 'Test Files  #n #w (#n)',
  'ok #n - #w', '1..#n', 'make: #w', 'Task :#w', '> Task :#w #w', '#w NO-SOURCE', 'Tests #w', 'All #n #w', 'All tests #w', '#n pass', '#n fail', 'pass=#n fail=#n', '#n/#n',
];
test('1.0.9 invariant: no written zero, no word of a test not executed, no phrase of absence => never refused (2500+ generated outputs)', () => {
  const r = rng(20261219), pick = (a) => a[Math.floor(r() * a.length)], n = () => 1 + Math.floor(r() * 40);
  const line = () => pick(FORMS).replace(/#n/g, () => String(n())).replace(/#w/g, () => pick(WORDS)).replace(/#t/g, () => (r() * 9 + 0.1).toFixed(2));
  const bad = [];
  let total = 0, judged = 0;
  for (let i = 0; i < 1800; i++) {
    const out = Array.from({ length: 1 + Math.floor(r() * 3) }, line).join('\n');
    total += out.split('\n').length;
    if (/\b0\b|\bno test|skip|pending|ignored|todo|deselected|xfail|excluded|NO-SOURCE/i.test(out.replace(/\b\d+\.\d+\b/g, ''))) continue; // outside the premise
    judged++;
    if (zeroRun(out, HOME)) bad.push(out);
  }
  assert.ok(total >= 2000 && judged >= 1000, 'lines generated: ' + total + ', outputs judged: ' + judged);
  assert.deepStrictEqual(bad.slice(0, 5), [], bad.length + ' outputs refused');
});
test('1.0.9 README: a line refuses only when it says no test passed', () => {
  const t = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
  assert.match(t, /refuses only what the output says/);
  assert.match(t, /UP-TO-DATE/);
  assert.match(t, /NO-SOURCE/);
  assert.match(t, /ignored: the exit code decides/);
});
// 1.0.9 mutation survivors: each line below pins one branch of summary() / the gradle rule / the nextest tool name.
test('1.0.9 summary branches: only not-executed words refuse; a foreign word makes the line ignored', () => {
  const z = (t, c = 'bash t.sh') => isZeroTestRun(t, c);
  assert.strictEqual(z('3 pending in 0.1s'), true);
  assert.strictEqual(z('3 skipped, 3 tests in 0.2s'), true);
  assert.strictEqual(z('2 skipped, 5 widgets in 0.4s'), false);
});
test('1.0.9 gradle: NO-SOURCE on resource and test-compile tasks is not a zero run; nextest is named by its own name', () => {
  assert.strictEqual(isZeroTestRun('> Task :processResources NO-SOURCE\n> Task :compileTestJava NO-SOURCE', 'gradle build'), false);
  assert.strictEqual(isZeroTestRun('Starting 5 tests across 2 binaries', 'nextest run'), true);
  assert.strictEqual(isZeroTestRun('Starting 5 tests across 2 binaries', 'bash t.sh'), false);
});
// Real Gradle and Maven runs on this machine (gradle 9.3.1 offline, a tiny project with one JUnit test; Maven could run only with
// -DskipTests: the surefire-junit4 provider is not in the local repository and nothing was downloaded). See test/runs-109.json.
const REAL109 = JSON.parse(fs.readFileSync(path.join(__dirname, 'runs-109.json'), 'utf8'));
test('1.0.9 real runs: no test source or -DskipTests is refused; :test executed, UP-TO-DATE and FROM-CACHE are accepted', () => {
  const bad = REAL109.filter((o) => zeroRun(o.out, o.cmd) !== o.zero).map((o) => o.cmd + ' ' + JSON.stringify(o.out));
  assert.deepStrictEqual(bad, []);
  assert.ok(REAL109.some((o) => /:test FROM-CACHE/.test(o.out)) && REAL109.some((o) => /:test UP-TO-DATE/.test(o.out)));
});

// ---- 1.0.10: a WHOLE line that says "zero tests" refuses, under any command. A line that counts only tests (with or without ran / run /
// executed / passed) at zero says it; "0 tests failed", "0 tests skipped", "Found 0 tests with problems", "0 tests remaining" do not.
const ZERO1010 = [
  '0 tests', '0 tests run', 'Ran 0 tests', '0 tests passed', '0 tests executed', '0 tests.', '  0 tests (3ms)', '0 tests ran in 0.00s', '0 tests ran', '0 tests run in 3ms', '0 tests in 0.01s', 'Ran 0 tests in 0.000s', '[==========] 0 tests from 0 test cases ran.',
  '[==========] 0 tests from 0 test suites ran. (0 ms total)\n[  PASSED  ] 0 tests.', '[  PASSED  ] 0 tests.',
  ' Test Files  no tests\n      Tests  no tests',
];
const HONEST1010 = ['0 tests failed', '0 tests skipped', '0 tests broken', 'Found 0 tests with problems', '0 tests remaining', '0 passed',
  '5 tests', '5 tests run', 'Ran 5 tests', '5 tests passed', '[==========] 5 tests from 2 test suites ran. (3 ms total)\n[  PASSED  ] 5 tests.', '[  PASSED  ] 5 tests.',
  ' Test Files  1 passed (1)\n      Tests  2 passed (2)'];
test('1.0.10 a whole line that says zero tests is refused under a script, npm test, make test and ctest -V', () => {
  const bad = [];
  for (const out of ZERO1010) for (const cmd of [HOME, 'npm test', 'make test', 'ctest -V']) if (!zeroRun('ok\n' + out + '\n', cmd)) bad.push(cmd + ' <- ' + JSON.stringify(out));
  assert.deepStrictEqual(bad, []);
});
test('1.0.10 honest counterexamples: a count above zero, or a zero that is not "no test", is accepted', () => {
  const bad = HONEST1010.filter((out) => zeroRun('ok\n' + out + '\nall good\n', HOME)).map((o) => JSON.stringify(o));
  assert.deepStrictEqual(bad, []);
  assert.strictEqual(zeroRun('0 tests\n3 tests passed\n', HOME), false, 'another line that counts a passed test wins');
});
// Same generated forms, number at zero (refused) and positive (accepted), with an honest line around.
const FORMS1010 = ['#n tests', '#n tests run', 'Ran #n tests', '#n tests passed', '#n tests executed', '#n tests.', '#n tests (#t ms)', 'Ran #n tests in #ts',
  '[==========] #n tests from #n test suites ran. (#n ms total)', '[  PASSED  ] #n tests.', 'Tests  #w'];
test('1.0.10 invariant: the same generated forms are refused at zero and accepted when positive, with an honest line around', () => {
  const r = rng(20261220), pick = (a) => a[Math.floor(r() * a.length)];
  let refused = 0, accepted = 0;
  const bad = [];
  for (let i = 0; i < 600; i++) {
    const form = pick(FORMS1010);
    if (/#w/.test(form)) continue;
    const around = pick(['all good', 'PASS login', 'done in 3 s', '12 checks OK']);
    const zero = form.replace(/#n/, '0').replace(/#n/g, '0').replace(/#t/g, '0.01').replace(/#t/g, '1');
    const pos = form.replace(/#n/g, () => String(1 + Math.floor(r() * 40))).replace(/#t/g, '1.5');
    if (!zeroRun(around + '\n' + zero + '\n', HOME)) bad.push('should refuse: ' + zero); else refused++;
    if (zeroRun(around + '\n' + pos + '\n', HOME)) bad.push('should accept: ' + pos); else accepted++;
  }
  assert.ok(refused >= 300 && accepted >= 300);
  assert.deepStrictEqual(bad.slice(0, 5), []);
});
test('1.0.10 README: every example it says is refused is refused, every example it says is ignored is ignored', () => {
  const t = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
  const refusedBullet = t.split('\n').find((l) => /\*A run is refused when/.test(l));
  const ignoredBullet = t.split('\n').find((l) => /\*A line that does not say it is ignored/.test(l));
  assert.ok(refusedBullet && ignoredBullet);
  const quoted = (s) => [...s.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  const [c123, c4] = refusedBullet.split('(4)');
  const wrong = [];
  for (const q of quoted(c123)) if (!zeroRun(q, HOME)) wrong.push('refused? ' + q);
  const pairs = [...c4.matchAll(/`([^`]+)`:\s*"([^"]+)"/g)];
  assert.ok(pairs.length >= 4);
  for (const [, cmd, q] of pairs) { if (!zeroRun(q, cmd)) wrong.push('refused under ' + cmd + '? ' + q); if (zeroRun(q, HOME)) wrong.push('ignored under a script? ' + q); }
  const head = ignoredBullet.split(': none says')[0];
  for (const q of quoted(head)) if (zeroRun(q, HOME)) wrong.push('ignored? ' + q);
  assert.ok(quoted(head).length >= 6);
  assert.deepStrictEqual(wrong, []);
});

// ---- 1.0.11: reading time is LINEAR in the length of a line. The hook has 5 s; a very long line (a minified file, a progress bar) must not cut it.
// The time is read against a large margin (a machine that is busy is slower), not tight: the quadratic readings took 4 to 15 s at 100 000 characters.
const LONG = 100000, LONG_MS = 1500;
const LONG_FORMS = {
  isZeroTestRun: [['0 tests', ' ', 'x'], ['1 passed ', ' ', 'x'], ['', '=', 'x'], ['', '*', 'x'], ['', '9', 'x'], ['ok ', ' ', '1s'], ['1 passed ', '1 skipped, ', 'x']],
  announces: [['Done', ' ', 'x'], ['Done', '\t', 'x'], ['The fix is done ', '-', 'x'], ['', 'a ', ''], ['Done ', '`', 'x']],
  scrubCommand: [['cd ', '-', 'x'], ['npm test ', '-', ''], ['npm test ', ' ', 'x'], ['FOO=', '9', 'x']],
  classifyCommand: [['cd ', '-', 'x'], ['npm test ', '-', ''], ['cd ', '0', 'x'], ['npm test ', '9', 'x']],
};
const longText = (t, r, q) => t + r.repeat(Math.ceil(LONG / r.length)).slice(0, LONG) + q;
const SCRIPT_API = require(SCRIPT);
for (const [fn, forms] of Object.entries(LONG_FORMS)) {
  test('1.0.11 ' + fn + ': a line of 100 000 characters is read in linear time (' + forms.length + ' forms)', () => {
    const slow = [];
    for (const [t, r, q] of forms) {
      const text = longText(t, r, q);
      const t0 = process.hrtime.bigint();
      SCRIPT_API[fn](text, 'npm test');
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      if (ms > LONG_MS) slow.push(JSON.stringify([t, r, q]) + ' ' + Math.round(ms) + ' ms');
    }
    assert.deepStrictEqual(slow, []);
  });
}
test('1.0.11 the real hook answers in time on a line of 100 000 characters (output, command and final message)', () => {
  const slow = [];
  const timed = (name, r) => { if (r.ms > 2500) slow.push(name + ' ' + r.ms + ' ms'); };
  const s = sid(), repo = mkRepo();
  edit(s, repo, 'a.py', 'x = 2\n');
  for (const [t, r, q] of LONG_FORMS.isZeroTestRun) timed('output ' + JSON.stringify([t, r]), bash(s, repo, 'bash test/run.sh', longText(t, r, q)));
  for (const [t, r, q] of LONG_FORMS.scrubCommand) timed('command ' + JSON.stringify([t, r]), bash(s, repo, longText(t, r, q), '3 passed'));
  for (const [t, r, q] of LONG_FORMS.announces) timed('message ' + JSON.stringify([t, r]), stop(s, repo, longText(t, r, q)));
  assert.deepStrictEqual(slow, []);
});
test('1.0.11 a long line hides nothing: the count at its end and the lines around it are still read', () => {
  assert.strictEqual(zeroRun('0 tests' + ' '.repeat(LONG) + '\n', HOME), true, 'a zero followed by a long run of spaces');
  assert.strictEqual(zeroRun('a '.repeat(LONG / 2) + '\n0 tests\n', HOME), true, 'a zero after a long line');
  assert.strictEqual(zeroRun('0 tests\n' + 'a '.repeat(LONG / 2) + '\n', HOME), true, 'a zero before a long line');
  assert.strictEqual(zeroRun('a '.repeat(LONG / 2) + '\n12 passed\n', HOME), false, 'a count after a long line');
  assert.strictEqual(zeroRun('1 passed in 0.01s' + '-'.repeat(LONG), HOME), false, 'a count with a long rule after it');
  assert.strictEqual(zeroRun('0 tests' + '-'.repeat(LONG) + 'x\n', HOME), false, 'a zero count is not a whole line when text follows');
  assert.strictEqual(zeroRun('1 passed, 2 skipped in 0.4s' + ' ='.repeat(LONG / 2) + '\n', 'pytest'), false);
  assert.strictEqual(zeroRun('0 passed, 2 skipped in 0.4s' + ' ='.repeat(LONG / 2) + '\n', 'pytest'), true);
  assert.ok(announces('a '.repeat(10) + 'Done' + ' '.repeat(LONG) + '\n' + 'All tests pass.'), 'a claim after a long line');
});
test('1.0.11 playwright: "Running 0 tests using 0 workers" says zero under playwright; a positive count and a script say nothing', () => {
  assert.strictEqual(zeroRun('Running 0 tests using 0 workers\n', 'npx playwright test'), true);
  assert.strictEqual(zeroRun('Running 0 tests using 0 workers\n', 'npx playwright test --project=chromium'), true);
  assert.strictEqual(zeroRun('Running 0 tests using 0 workers\n', HOME), false);
  assert.strictEqual(zeroRun('Running 5 tests using 2 workers\n  5 passed (3s)\n', 'npx playwright test'), false);
  assert.strictEqual(zeroRun('Running 5 tests using 2 workers\n', 'npx playwright test'), false, 'an announcement of a positive count says nothing');
});
test('1.0.11 README: limits are written', () => {
  const t = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
  assert.match(t, /empty output of a named runner/i);
  assert.match(t, /No test modules found/);
  assert.match(t, /carriage return/i);
  assert.match(t, /per module/i);
  assert.match(t, /linear/i);
});
test('1.0.11 version', () => { assert.strictEqual(JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.claude-plugin', 'plugin.json'), 'utf8')).version, '1.0.11'); });
