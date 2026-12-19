#!/usr/bin/env node
'use strict';
// =============================================================================
// proof-gate.cjs - tie a PROOF (a test run that exited 0) to the state of the
// code tree, and check a completion claim when Claude stops.
// One script, three modes chosen by `hook_event_name` (JSON on stdin):
//   PostToolUse Edit|Write|MultiEdit|NotebookEdit : records a code edit
//   PostToolUse Bash (+ PostToolUseFailure)       : records a proof if the command is a test runner
//   Stop / SubagentStop                           : blocks a "done" claim that has no fresh proof
// Contract: a broken hook NEVER blocks (any internal error => exit 0 + stderr).
// No dependencies. The hook never runs a test itself.
// Env: PROOF_GATE_STATE_DIR (override), else CLAUDE_PLUGIN_DATA, else ~/.claude/state/proof-gate.
// =============================================================================
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const TAG = 'proof-gate';
const BUDGET_MS = 2800; // internal budget, under 3 s
const T0 = Date.now();
const CODE_EXT = ['kt', 'kts', 'java', 'scala', 'py', 'ts', 'tsx', 'js', 'jsx', 'cjs', 'mjs', 'vue', 'svelte', 'sh', 'bash', 'sql', 'gradle',
  'go', 'rs', 'rb', 'php', 'cs', 'swift', 'c', 'cc', 'cpp', 'h', 'hpp', 'm', 'ex', 'exs', 'dart', 'lua'];
const CODE_RE = new RegExp('\\.(' + CODE_EXT.join('|') + ')$');
const PATHSPEC = CODE_EXT.map((e) => '*.' + e);
const MAX_UNTRACKED = 3000;
const IGNORE_DIRS = /(^|\/)(node_modules|\.gradle|build|dist|target|\.venv|venv|__pycache__|\.git|vendor)\//;

// ---- completion-claim detection (tested in test/proof-gate.test.cjs) ---------
// A claim is a clause that matches a positive pattern and carries no hedge or negation.
const B = '(?<![\\p{L}\\d])', E = '(?![\\p{L}\\d])'; // JS \b is not Unicode-aware
const rx = (src) => new RegExp(B + '(?:' + src + ')' + E, 'iu');
const CLAIM_PATTERNS = [
  rx("(?:i|we)(?:'ve|\\s+have|\\s+just)?\\s+(?:fixed|resolved|completed|finished|implemented)"),
  rx("(?:it|that|this|everything|all)(?:'s|\\s+is|\\s+are)?\\s+(?:now\\s+)?(?:done|fixed|resolved|complete|completed|finished)"),
  rx("(?:i'm|i\\s+am|we're|we\\s+are)\\s+(?:now\\s+)?(?:done|finished)"),
  rx("(?:all\\s+)?(?:the\\s+)?(?:tests?|specs?|checks?|suite|build)\\s+(?:are\\s+|is\\s+|now\\s+|all\\s+)*(?:pass(?:es|ed|ing)?|green)"),
  rx('(?:all\\s+)?green'),
  rx('everything\\s+(?:is\\s+)?(?:passing|passes|green|works)'),
  rx('ready\\s+(?:to|for)\\s+(?:merge|merging|ship|shipping|deploy|release|review)'),
  rx("(?:the\\s+)?(?:pr|pull\\s+request|change|fix|patch|feature)\\s+(?:is\\s+)?ready"),
  rx('(?:is|are|has\\s+been|have\\s+been|was|were)\\s+(?:now\\s+)?(?:fixed|resolved|completed|implemented)'),
  rx('(?:task|work|implementation|fix|migration|refactor(?:ing)?)\\s+(?:is\\s+)?(?:done|complete|completed|finished)'),
  /^\s*(?:done|fixed|completed|finished|resolved)\s*[.!:\u2014-]?\s*$/iu,
  /^\s*(?:fixed|completed|implemented|resolved|finished)\s+(?:the|a|an|all|both|it|this|that|these|those|your|my)(?![\p{L}\d])/iu,
  /\u2705/u,
];
const HEDGE_RE = rx("if|once|when|until|unless|whether|should|would|could|can|might|may|will|won't|need|needs|needed|to\\s+be|not|never|no\\s+longer|still|yet|fail|fails|failed|failing|before|after|todo|remaining|want|wants|hope|hopefully|\\w+n't|what|which|how");
const clauses = (txt) => String(txt || '').split(/[.!?;\n]+|\s[\u2014-]\s/).map((c) => c.trim()).filter(Boolean);
function announces(txt) {
  const t = String(txt || '');
  if (/\u2705/u.test(t)) return true;
  return clauses(t).some((c) => CLAIM_PATTERNS.some((r) => r.test(c)) && !HEDGE_RE.test(c));
}
const BLOCKED_RE = /BLOCKED(?![A-Za-z])[\s:\-\u2014\u2013(]*[^\s:\-\u2014\u2013()][^\n]{4,}/; // BLOCKED + a cause of 5+ chars
const ZERO_TEST_RE = new RegExp([
  'Ran 0 tests?', '(?<![\\d.])0 tests?\\b', 'no tests? ran', 'NO-SOURCE', 'collected 0 items', 'No tests found', 'running 0 tests',
  'Tests run: 0,', 'Total tests: 0', 'No test is available', '(?<![\\d.])0 examples?\\b', 'no tests? (?:were )?(?:executed|found|to run)', 'Found 0 tests?',
].join('|'), 'i');
const GO_NO_TEST_FILES_RE = /no test files/i;

const stateDir = () => process.env.PROOF_GATE_STATE_DIR || process.env.CLAUDE_PLUGIN_DATA || path.join(os.homedir(), '.claude', 'state', 'proof-gate');
const left = () => Math.max(150, BUDGET_MS - (Date.now() - T0));
const sh = (cmd, args, cwd, input, env) => execFileSync(cmd, args, { cwd, env, encoding: 'utf8', timeout: left(), input, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
const sha = (s) => crypto.createHash('sha1').update(s).digest('hex');

// Returns the repo root, null when `p` is not in a git repository (silent, by design), and THROWS
// when git itself failed (timeout, not installed, signal, other error): that is never "not a repo".
function gitRoot(p) {
  let d = fs.existsSync(p) && fs.statSync(p).isDirectory() ? p : path.dirname(p);
  while (d && !fs.existsSync(d)) { const n = path.dirname(d); if (n === d) return null; d = n; }
  try {
    return fs.realpathSync(sh('git', ['rev-parse', '--show-toplevel'], d, undefined, { ...process.env, LC_ALL: 'C' }).trim());
  } catch (e) {
    if (e && e.status === 128 && /not a git repository|must be run in a work tree/i.test(String(e.stderr))) return null;
    throw new Error(gitWhy(e));
  }
}
function gitWhy(e) {
  if (e && e.code === 'ETIMEDOUT') return 'git did not answer in time';
  if (e && e.code === 'ENOENT') return 'git was not found';
  if (e && e.signal) return 'git was killed by ' + e.signal;
  return 'git failed (' + String((e && (e.stderr || e.message)) || e).trim().split('\n')[0].slice(0, 120) + ')';
}

// Fingerprint of the CODE tree: hash of (path, blob) for every code file (index + modified +
// untracked, not ignored). Independent of HEAD: a commit with identical content keeps a proof
// valid; editing docs, JSON or state does not invalidate it.
// Returns null when the tree has more than MAX_UNTRACKED untracked code files: the fingerprint
// would be incomplete, so no proof can be tied to it (the caller treats the claim as unproven).
function fingerprint(root) {
  const lines = sh('git', ['ls-files', '-s', '-z', '--', ...PATHSPEC], root).split('\0').filter(Boolean);
  const map = new Map();
  for (const l of lines) { const m = /^(\d+) ([0-9a-f]+) \d\t(.*)$/.exec(l); if (m && m[1] !== '160000') map.set(m[3], m[2]); }
  const dirty = sh('git', ['diff', '--name-only', '-z', '--', ...PATHSPEC], root).split('\0').filter(Boolean);
  let untracked = sh('git', ['ls-files', '-o', '--exclude-standard', '-z', '--', ...PATHSPEC], root).split('\0').filter(Boolean);
  untracked = untracked.filter((f) => !IGNORE_DIRS.test(f));
  if (untracked.length > MAX_UNTRACKED) return null; // incomplete fingerprint: never silently truncate
  const toHash = [...dirty, ...untracked].filter((f) => fs.existsSync(path.join(root, f)));
  for (const f of dirty) if (!fs.existsSync(path.join(root, f))) map.delete(f);
  if (toHash.length) {
    const out = sh('git', ['hash-object', '--stdin-paths'], root, toHash.join('\n') + '\n').trim().split('\n');
    toHash.forEach((f, i) => map.set(f, out[i]));
  }
  return sha([...map.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([k, v]) => k + '\t' + v).join('\n'));
}

// ---- per-session state ------------------------------------------------------
const stateFile = (sid) => path.join(stateDir(), String(sid).replace(/[^A-Za-z0-9._-]/g, '_') + '.json');
function loadState(sid) {
  const f = stateFile(sid);
  if (!fs.existsSync(f)) return null;
  return JSON.parse(fs.readFileSync(f, 'utf8')); // corrupt => throws => pass + stderr
}
function saveState(sid, st) {
  fs.mkdirSync(stateDir(), { recursive: true });
  const f = stateFile(sid), tmp = f + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(st));
  fs.renameSync(tmp, f);
  prune();
}
function prune() { // drop session files untouched for 14 days; best effort
  try {
    const cutoff = Date.now() - 14 * 86400000;
    for (const n of fs.readdirSync(stateDir())) {
      const f = path.join(stateDir(), n);
      if (n.endsWith('.json') && fs.statSync(f).mtimeMs < cutoff) fs.rmSync(f, { force: true });
    }
  } catch { /* optional */ }
}
const emptyState = (sid) => ({ session: sid, repos: {} });

// Work that could not be attached to a repo because git failed at the time (see gitRoot):
//   st.pending  = code edits seen without a repo root;  st.unrooted = green test runs seen without one.
// Tries again now. Returns null when all is resolved, else the reason git failed (the rest is kept).
function resolveDeferred(st) {
  const pend = st.pending || [], unr = st.unrooted || [];
  if (!pend.length && !unr.length) return null;
  const keepP = [], keepU = [];
  let why = null;
  const rootOf = (p) => { if (why) return undefined; try { return gitRoot(p); } catch (e) { why = e.message; return undefined; } };
  for (const x of pend) {
    const root = rootOf(x.abs);
    if (root === undefined) { keepP.push(x); continue; }
    if (!root) continue; // not a git repository: ignored, as for any other edit
    const r = st.repos[root] || (st.repos[root] = { edits: 0, proofs: [] });
    r.edits += 1;
    if (!r.lastEdit || x.t >= r.lastEdit.t) r.lastEdit = { file: path.relative(root, x.abs), t: x.t };
  }
  for (const x of unr) {
    const root = rootOf(x.dir);
    if (root === undefined) { keepU.push(x); continue; }
    if (!root || !st.repos[root]) continue;
    const r = st.repos[root];
    r.proofs.push({ cmd: x.cmd, rc: 'UNVERIFIED', why: x.why, src: x.src, fp: null, t: x.t });
    r.proofs = r.proofs.sort((a, b) => a.t - b.t).slice(-20);
  }
  st.pending = keepP; st.unrooted = keepU;
  return why;
}

// ---- test-runner recognition ------------------------------------------------
function stripSegment(seg) {
  return seg.trim().replace(/^\(+/, '').replace(/^(\w+=\S*\s+)+/, '').replace(/^(time|command|exec)\s+/, '');
}
const RUNNERS = [
  /^(python3?\s+-m\s+)?pytest\b/, /^python3?\s+-m\s+unittest\b/, /^python3?\s+(\S*\/)?test_[\w-]+\.py\b/, /^(uv|uvx|poetry|pipenv)\s+(run\s+)?(\S+\s+)*pytest\b/, /^(tox|nox)\b/,
  /^(npm|pnpm|yarn|bun)\s+(run\s+)?test(:[\w:-]+)?\b/, /^(npx\s+|pnpm\s+exec\s+|yarn\s+)?(vitest|jest|mocha|ava|playwright\s+test)\b/, /^bun\s+test\b/, /^deno\s+test\b/,
  /^node\s+(--test\b|(\S*\/)?test[_.-][\w.-]*\.[cm]?js\b)/,
  /^go\s+test\b/, /^cargo\s+(test|nextest)\b/, /^dotnet\s+test\b/, /^swift\s+test\b/, /^ctest\b/, /^mix\s+test\b/, /^flutter\s+test\b/, /^dart\s+test\b/,
  /^(bundle\s+exec\s+)?rspec\b/, /^(bundle\s+exec\s+)?rake\s+(test|spec)\b/, /^(\.\/)?(vendor\/bin\/)?(phpunit|pest)\b/, /^composer\s+(run\s+)?test\b/,
  /^make\s+(\S+\s+)*(test|tests|check|fast|preflight|presubmit|verify|ci)\b/,
  /^(bash|sh)\s+(\S*\/)?(test|tests)\/run[\w.-]*\.sh\b/, /^(bash|sh|\.\/)\s*(\S*\/)?(run[-_])?tests?[\w.-]*\.sh\b/,
];
function isTestSegment(s) {
  if (/^(echo|printf|#|cat|ls|grep)\b/.test(s)) return false;
  const tk = s.split(/\s+/);
  const head = tk[0] || '';
  if (/(^|\/)(gradlew|gradle)$/.test(head)) {
    const a = tk.slice(1);
    const excluded = a.some((t, i) => (t === '-x' || t === '--exclude-task') && /test|check/i.test(a[i + 1] || ''));
    if (excluded) return false;
    return a.some((t, i) => !t.startsWith('-') && a[i - 1] !== '-x' && /(^|:)(\w*[Tt]est\w*|check|build)$/.test(t));
  }
  if (/(^|\/)(mvn|mvnw)$/.test(head)) {
    const a = tk.slice(1);
    if (a.some((t) => /^-D(skipTests|maven\.test\.skip)(=true)?$/.test(t))) return false;
    return a.some((t) => /^(test|verify)$/.test(t));
  }
  return RUNNERS.some((r) => r.test(s));
}
const RC_ECHO_RE = /^(echo|printf)\b[^|&<>]*\$\?[^|&<>]*$/;
// Returns { dir, echoRc } if the command is a runner whose exit code is the runner's own, else null.
function classifyCommand(cmd, cwd) {
  if (typeof cmd !== 'string') return null;
  const statements = cmd.split(/;|\n/).map((x) => x.trim()).filter(Boolean);
  if (!statements.length) return null;
  // `test ... ; echo "rc=$?"`: the last statement echoes the previous rc and the whole command
  // exits 0, so the proof is valid only if the output itself shows rc=0 (see rcEchoZero).
  let echoRc = false, last = statements[statements.length - 1];
  if (statements.length >= 2 && RC_ECHO_RE.test(last)) { echoRc = true; last = statements[statements.length - 2]; }
  if (/^(true|:|exit\s+0)$/.test(last)) return null;
  const hasPipefail = /pipefail/.test(cmd);
  if (/\|\|/.test(last)) return null;
  if (/(^|[^|])\|(?!\|)/.test(last) && !hasPipefail) return null;
  const segs = last.split(/&&|\|/).map(stripSegment).filter(Boolean);
  if (!segs.some(isTestSegment)) return null;
  const untilde = (t) => t.replace(/^~(?=\/|$)/, os.homedir());
  let dir = cwd;
  for (const sgm of segs) {
    const m = /^cd\s+("([^"]+)"|'([^']+)'|(\S+))/.exec(sgm);
    if (m) dir = path.resolve(dir || '.', untilde(m[2] || m[3] || m[4]));
  }
  for (const st of statements.slice(0, -1)) { // a `cd` in an earlier statement (cd x; pytest)
    const m = /^cd\s+("([^"]+)"|'([^']+)'|(\S+))$/.exec(st);
    if (m) dir = path.resolve(dir || '.', untilde(m[2] || m[3] || m[4]));
  }
  return { dir, echoRc };
}

// The last line of output must be the `rc=0` echoed by `echo "rc=$?"`.
function rcEchoZero(stdout) {
  const lines = String(stdout || '').split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.length > 0 && /^\W*rc[\w .-]*[=:]\s*0$/i.test(lines[lines.length - 1]);
}

// Exit code from the payload. A successful Bash call arrives as PostToolUse with no exit code
// (stdout/stderr only); a failing one arrives as PostToolUseFailure with "Exit code N".
function rcFromPayload(p) {
  const r = p.tool_response;
  if (p.hook_event_name === 'PostToolUseFailure') {
    const m = /Exit code (\d+)/.exec(String(p.error || (r && r.error) || r || ''));
    return m ? { rc: Number(m[1]), src: 'failure-event' } : { rc: 1, src: 'failure-event-no-rc' };
  }
  if (typeof r === 'string') { const m = /^(Error: )?Exit code (\d+)/.exec(r); return m ? { rc: Number(m[2]), src: 'string' } : null; }
  if (!r || typeof r !== 'object') return null;
  for (const k of ['exit_code', 'exitCode', 'returncode', 'rc', 'code']) if (Number.isInteger(r[k])) return { rc: r[k], src: 'field-' + k };
  if (r.interrupted === true) return null;
  if (typeof r.stdout === 'string') return { rc: 0, src: 'post-tool-use-success' };
  return null;
}

const out = (o) => process.stdout.write(JSON.stringify(o));
const hhmm = (t) => new Date(t).toTimeString().slice(0, 8);

function handleEdit(p) {
  const fp = p.tool_input && (p.tool_input.file_path || p.tool_input.notebook_path);
  if (!fp || !CODE_RE.test(fp)) return;
  const abs = path.resolve(p.cwd || '.', fp);
  let root;
  try { root = gitRoot(abs); } catch (e) {
    const st0 = loadState(p.session_id) || emptyState(p.session_id);
    st0.pending = [...(st0.pending || []), { abs, t: Date.now() }].slice(-50);
    saveState(p.session_id, st0);
    process.stderr.write(`${TAG}: ${e.message}; the edit of ${path.basename(abs)} is kept, its repo will be resolved at the end of the turn\n`);
    return;
  }
  if (!root) return;
  const st = loadState(p.session_id) || emptyState(p.session_id);
  const r = st.repos[root] || (st.repos[root] = { edits: 0, proofs: [] });
  r.edits += 1; r.lastEdit = { file: path.relative(root, abs), t: Date.now() };
  saveState(p.session_id, st);
  const stat = staticCheck(abs);
  if (stat) out({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: `proof-gate: static check failed for ${path.basename(abs)}: ${stat}` } });
}
function staticCheck(abs) {
  try {
    if (!fs.existsSync(abs)) return null;
    const t = Math.min(1000, left());
    const run = (c, a) => { try { execFileSync(c, a, { encoding: 'utf8', timeout: t, stdio: ['ignore', 'pipe', 'pipe'] }); return null; } catch (e) { return String(e.stderr || e.message).trim().split('\n').slice(-3).join(' / ').slice(0, 300); } };
    if (/\.py$/.test(abs)) return run('python3', ['-c', 'import sys;compile(open(sys.argv[1]).read(),sys.argv[1],"exec")', abs]);
    if (/\.(sh|bash)$/.test(abs)) return run('bash', ['-n', abs]);
    if (/\.(c|m)?js$/.test(abs)) return run('node', ['--check', abs]);
  } catch { /* optional check */ }
  return null;
}

function handleBash(p) {
  const cmd = p.tool_input && p.tool_input.command;
  if (p.tool_input && p.tool_input.run_in_background) return;
  const cl = classifyCommand(cmd, p.cwd);
  if (!cl) return;
  const st = loadState(p.session_id);
  if (!st) return;
  const rr = rcFromPayload(p);
  if (!rr) return; // unreliable rc: never assume green
  if (cl.echoRc && !rcEchoZero(p.tool_response && p.tool_response.stdout)) return;
  const text = [p.tool_response && p.tool_response.stdout, p.tool_response && p.tool_response.stderr, typeof p.tool_response === 'string' ? p.tool_response : ''].join('\n');
  let rc = rr.rc;
  if (rc === 0 && (ZERO_TEST_RE.test(text) || (GO_NO_TEST_FILES_RE.test(text) && !/^ok\s/m.test(text)))) rc = 'ZERO_TEST';
  const cmdS = String(cmd).slice(0, 300);
  const dir = cl.dir || p.cwd || '.';
  let root;
  try { root = gitRoot(dir); } catch (e) {
    if (rc === 0) { // a green run we cannot tie to any code: keep the trace, never count it
      st.unrooted = [...(st.unrooted || []), { cmd: cmdS, dir, src: rr.src, why: e.message, t: Date.now() }].slice(-10);
      saveState(p.session_id, st);
      process.stderr.write(`${TAG}: ${e.message}; a passing test run was seen but could not be tied to the code, it will not count as proof\n`);
    } else process.stderr.write(`${TAG}: ${e.message}; test run not recorded\n`);
    return;
  }
  if (!root) return;
  if ((st.pending && st.pending.length) || (st.unrooted && st.unrooted.length)) resolveDeferred(st);
  if (!st.repos[root]) return;
  let fp = null, why = null;
  try { fp = fingerprint(root); } catch (e) { why = gitWhy(e); }
  if (why) process.stderr.write(`${TAG}: ${why}; ${rc === 0 ? 'a passing test run was seen but could not be tied to the code, it will not count as proof' : 'test run not tied to the code'}\n`);
  st.repos[root].proofs.push({ cmd: cmdS, rc: why && rc === 0 ? 'UNVERIFIED' : rc, src: rr.src, fp, t: Date.now(), ...(why ? { why } : {}) });
  st.repos[root].proofs = st.repos[root].proofs.slice(-20);
  saveState(p.session_id, st);
}

function lastAssistantText(p) {
  if (typeof p.last_assistant_message === 'string' && p.last_assistant_message) return p.last_assistant_message;
  const f = p.agent_transcript_path || p.transcript_path;
  if (!f || !fs.existsSync(f)) return '';
  const lines = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    let o; try { o = JSON.parse(lines[i]); } catch { continue; }
    if (o.type !== 'assistant' && !(o.message && o.message.role === 'assistant')) continue;
    const c = o.message && o.message.content;
    const txt = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n') : '';
    if (txt.trim()) return txt;
  }
  return '';
}

// Timestamp (ms) of the last real user message (not a tool_result); null if unreadable.
function lastUserTs(p) {
  const f = p.agent_transcript_path || p.transcript_path;
  if (!f || !fs.existsSync(f)) return null;
  const lines = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    let o; try { o = JSON.parse(lines[i]); } catch { continue; }
    if (!(o.type === 'user' || (o.message && o.message.role === 'user'))) continue;
    const c = o.message && o.message.content;
    if (Array.isArray(c) && c.some((b) => b && b.type === 'tool_result')) continue;
    const t = Date.parse(o.timestamp);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

function branchOf(root) { try { return sh('git', ['rev-parse', '--abbrev-ref', 'HEAD'], root).trim(); } catch { return ''; } }
function named(msg, root) {
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const names = [root, path.basename(root)];
  const br = branchOf(root);
  if (br && br !== 'HEAD') names.push(br);
  return names.some((n) => n && new RegExp(B + esc(n) + E, 'u').test(msg));
}

function handleStop(p) {
  if (p.stop_hook_active) return;
  const st = loadState(p.session_id);
  if (!st) return;
  const deferred = (st.pending || []).length + (st.unrooted || []).length;
  if (!deferred && !Object.values(st.repos).some((r) => r.edits > 0)) return;
  const msg = lastAssistantText(p);
  if (BLOCKED_RE.test(msg) || !announces(msg)) return;
  if (deferred) { // work seen while git was failing: resolve it now; if git still fails, pass with a message (rule D)
    const why = resolveDeferred(st);
    saveState(p.session_id, st);
    if (why) process.stderr.write(`${TAG}: ${why}; ${(st.pending || []).length} edit(s) and ${(st.unrooted || []).length} test run(s) could not be assigned to a repo and were not checked\n`);
  }
  const repos = Object.entries(st.repos).filter(([, r]) => r.edits > 0);
  if (!repos.length) return;
  const problems = [];
  // Only repos of the current task: edited since the last user message, or named in the claim.
  // Unreadable timestamp => check everything (never a silent pass).
  let userTs = null;
  try { userTs = lastUserTs(p); } catch { userTs = null; }
  for (const [root, r] of repos) {
    if (userTs !== null && !(r.lastEdit && r.lastEdit.t >= userTs) && !named(msg, root)) continue;
    if (!fs.existsSync(root)) { process.stderr.write(`${TAG}: repo gone ${root}, check skipped\n`); continue; }
    // Compare with the current code when git answers. A failure here concerns THIS repo only: the other
    // repos are still checked. Without any green run the answer is "block" whatever git says.
    let fp, why = null;
    try { fp = fingerprint(root); } catch (e) { why = gitWhy(e); }
    const hasGreen = r.proofs.some((x) => x.rc === 0);
    if (why && hasGreen) { process.stderr.write(`${TAG}: ${why} in repo ${root}: its passing test run could not be compared with the current code, so the claim there was not checked\n`); continue; }
    if (fp === null) { problems.push(`- repo ${root}: fingerprint incomplete: more than ${MAX_UNTRACKED} untracked code files, cannot verify the green run still applies (git-ignore generated files, or commit them)`); continue; }
    if (!why && r.proofs.some((x) => x.rc === 0 && x.fp === fp)) continue;
    const lp = r.proofs[r.proofs.length - 1];
    const changed = !why && lp && lp.fp !== fp ? ' (code changed since)' : ''; // only when the fingerprint was really compared
    const proof = lp && lp.rc === 'UNVERIFIED' ? `a passing test run was seen ("${lp.cmd}" at ${hhmm(lp.t)}) but ${lp.why}, so it could not be tied to the code and does not count: run the tests again`
      : lp ? `last proof: "${lp.cmd}" rc=${lp.rc === 'ZERO_TEST' ? '0 but zero tests ran (does not count)' : lp.rc} at ${hhmm(lp.t)}${changed}` : 'no passing test run recorded';
    problems.push(`- repo ${root}: last edited file ${r.lastEdit.file} at ${hhmm(r.lastEdit.t)}; ${proof}`);
  }
  if (!problems.length) return;
  out({ decision: 'block', reason: `proof-gate: completion claimed without a fresh passing test run:\n${problems.join('\n')}\nRun the relevant tests (exit code 0, on the current code), or state BLOCKED and the cause if you cannot.` });
}

function main() {
  let p;
  try { p = JSON.parse(fs.readFileSync(0, 'utf8')); } catch (e) { process.stderr.write(`${TAG}: invalid JSON input (${e.message})\n`); return; }
  try {
    const ev = p.hook_event_name;
    if (ev === 'PostToolUse' && /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(p.tool_name)) handleEdit(p);
    else if ((ev === 'PostToolUse' || ev === 'PostToolUseFailure') && /^bash$/i.test(p.tool_name)) handleBash(p);
    else if (ev === 'Stop' || ev === 'SubagentStop') handleStop(p);
  } catch (e) { process.stderr.write(`${TAG}: internal error ignored (${e && e.message})\n`); }
}
if (require.main === module) { main(); process.exit(0); }
module.exports = { announces, classifyCommand, fingerprint, rcEchoZero };
