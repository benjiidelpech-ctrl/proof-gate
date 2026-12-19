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
const BUDGET_MS = 2800; // internal budget; the hook timeout in hooks.json (5 s) is the hard bound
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
  rx("(?:i'm|i\\s+am|we're|we\\s+are)\\s+(?:now\\s+)?(?:done|finished)(?!\\s+(?:reading|looking|checking|reviewing|exploring|investigating|browsing|searching|analy[sz]ing|inspecting|examining|studying))"),
  rx("(?:all\\s+)?(?:the\\s+)?(?:tests?|specs?|checks?|suite|build)\\s+(?:are\\s+|is\\s+|now\\s+|all\\s+)*(?:pass(?:es|ed|ing)?|green)"),
  rx('(?:all\\s+)?green'),
  rx('everything\\s+(?:is\\s+)?(?:passing|passes|green|works|working)'),
  rx('ready\\s+(?:to|for)\\s+(?:merge|merging|ship|shipping|deploy|release|review)'),
  rx("(?:the\\s+)?(?:pr|pull\\s+request|change|fix|patch|feature)\\s+(?:is\\s+)?ready"),
  rx('(?:is|are|has\\s+been|have\\s+been|was|were)\\s+(?:now\\s+)?(?:fixed|resolved|completed|implemented)'),
  rx('(?:task|work|implementation|fix|migration|refactor(?:ing)?)\\s+(?:is\\s+)?(?:done|complete|completed|finished)'),
  rx('all\\s+set(?!\\s+(?:to|of|up|for|by|with|in|on))'),
  rx('good\\s+to\\s+go'),
  rx('(?:it|this|that)\\s+(?:now\\s+)?(?:works|is\\s+working)\\s+(?:now|fine|correctly|properly|as\\s+expected|as\\s+intended)'),
  rx('(?:it|this|that)\\s+now\\s+(?:works|is\\s+working)'),
  rx('works\\s+as\\s+(?:expected|intended)'),
  rx('(?:fix|change|patch|solution|implementation)\\s+is\\s+(?:now\\s+)?in\\s+place'),
  /^\s*(?:done|fixed|completed|finished|resolved)(?:\s*[.!:\u2014-])?\s*$/iu,
  /^\s*(?:fixed|completed|implemented|resolved|finished)\s+(?:the|a|an|all|both|it|this|that|these|those|your|my)(?![\p{L}\d])/iu,
];
const CHECK_MARK_RE = /[\u2705\u2714\u2713\u2611]/u;
// Two kinds of hedge. GLOBAL ones make the whole sentence hypothetical ("if", "once", "should", "make sure", "criteria"...).
// LOCAL ones deny or limit what stands next to them ("I was unable to reproduce it, but now it is fixed" still claims):
// they only cancel the comma-separated part they are in; after an inability ("unable", "cannot", "could not"), a "but" or "however" starts a new, independent sentence.
const HEDGE_RE = rx("if|once|when|until|unless|whether|should|would|could|can|might|may|will|need|needs|needed|to\\s+be|before|after|todo|want|wants|wanted|hope|hopes|hoped|what|which|how|make\\s+sure|ensure|verify|check\\s+(?:that|whether|if|it|this)|try|please|let's|let\\s+me|expect|expects|expected\\s+to|assuming|provided|criteria|criterion|definition\\s+of");
const LOCAL_HEDGE_RE = rx("not|never|cannot|unable|no\\s+longer|still|yet|fail|fails|failed|failing|remaining|won't|\\w+n't");
const ONLY_RE = rx('only\\s+(?:if|when|after|once|with|in|on|for)');
const QUESTION_START_RE = /^(?:is|are|was|were|do|does|did|has|have|had|can|could|would|should|will|shall|may|might|what|how|why|when|where|who|which)(?![\p{L}\d])/iu;
// Tails that qualify the work, not the claim: "Fixed the bug after reading the logs", "tests pass when run with X".
const TAIL_RE = /(?<!\s)\s+(?:after\s+\p{L}+ing|when\s+(?:run|ran|running|executed|tested|invoked))(?![\p{L}\d]).*$/iu;
// Markdown off, so that "**Done**", "- Done", "> Done", "## Done", "- [x] Done" read as "Done"; fenced blocks (quoted output) and
// unchecked boxes are not claims.
function normalise(txt) {
  let t = String(txt || '').replace(/```[\s\S]*?(?:```|$)/g, '\n').replace(/~~[^~\n]*~~/g, '');
  t = t.replace(/[\u2018\u2019\u02bc]/g, "'").replace(/`/g, '');
  return t.split('\n').map((l) => {
    l = l.replace(/^\s*(?:>\s*)+/, '').replace(/^\s*#{1,6}\s+/, '').replace(/^\s*(?:[-*+\u2022]|\d+[.)])\s+/, '');
    if (/^\[ \]/.test(l)) return '';
    l = l.replace(/^\[[xX]\]\s*/, '').replace(/\*\*|__/g, '');
    return l.replace(/(^|[\s(])[*_]+(?=\S)/g, '$1').replace(/(?<=\S)[*_]+(?=$|[\s.,;:!?)])/g, '');
  }).join('\n');
}
// Clauses with their end mark; a clause that ends with "?" or starts like a question is not a claim.
function clauses(txt) {
  const res = [];
  for (const m of String(txt).matchAll(/([^.!?;\n]+)([.!?;]*)/g)) {
    const parts = m[1].split(/\s[\u2014-]\s/).map((c) => c.trim());
    parts.forEach((c, i) => { if (c) res.push({ c, q: i === parts.length - 1 && m[2].includes('?') }); });
  }
  return res;
}
// After an inability ("unable", "cannot", "could not"), a "but" or "however" starts a new sentence: "I was unable to reproduce it, but now it is fixed".
// The cut is found in one pass (a lookbehind tried at every position, or \s+ tried from every blank of a run, is quadratic on a long line).
const INABILITY_RE = /(?<![\p{L}\d])(?:unable|cannot|can't|couldn't|could\s+not)(?![\p{L}\d])/giu;
const BUT_RE = /(?<!\s),?\s+(?:but|however)\s+/gi;
function splitAfterInability(c) {
  const parts = [];
  let from = 0, keyEnd = -1, comma = -1, scanned = 0, x;
  const keys = [];
  for (const k of c.matchAll(INABILITY_RE)) keys.push(k.index + k[0].length);
  let ki = 0;
  BUT_RE.lastIndex = 0;
  while ((x = BUT_RE.exec(c)) !== null) {
    const at = x.index;
    for (; scanned < at; scanned++) if (c[scanned] === ',') comma = scanned;
    while (ki < keys.length && keys[ki] <= at) keyEnd = keys[ki++];
    if (keyEnd >= 0 && comma < keyEnd) { parts.push(c.slice(from, at)); from = at + x[0].length; BUT_RE.lastIndex = from; } else BUT_RE.lastIndex = at + 1;
  }
  parts.push(c.slice(from));
  return parts;
}
function announces(txt) {
  const t = normalise(txt);
  if (CHECK_MARK_RE.test(t)) return true;
  return clauses(t).some(({ c, q }) => {
    if (q || QUESTION_START_RE.test(c) || ONLY_RE.test(c)) return false;
    return splitAfterInability(c).some((sub) => {
      const core = sub.replace(TAIL_RE, '');
      if (HEDGE_RE.test(core)) return false;
      return core.split(/,\s*/).some((seg) => CLAIM_PATTERNS.some((r) => r.test(seg)) && !LOCAL_HEDGE_RE.test(seg));
    });
  });
}
const BLOCKED_RE = /BLOCKED(?![A-Za-z])[\s:\-\u2014\u2013(]*[^\s:\-\u2014\u2013()][^\n]{4,}/; // BLOCKED + a cause of 5+ chars
// THE RULE OF PROOF. A run is a proof only if its output COUNTS tests that were EXECUTED, at least one of them passed.
// A line that merely announces tests ("collected 12 items", "running 1 test", "# tests 1", "2 tests collected") counts
// nothing, whether it appears alone or next to an execution summary. So, per output:
//   - one line that counts at least one executed (passed) test            -> a proof, whatever the tool;
//   - else a line that says no test ran (a count of zero, an announcement, "No tests found") -> "no test executed": not a proof;
//   - else nothing we know (home-made script, quiet runner)               -> unchanged: the exit code decides.
// A table line has a KIND, its third item. null = SIGNATURE: a form only one tool prints, it can say zero in any output, even
// under `npm test` or `make test`. A key of TOOL = BANAL: a form a home-made script can print too ("2 skipped", "Total tests: 5",
// "running 3 tests"); it can say zero only if the command run names that tool, else it is ignored. No kind = banal, no tool.
// A skipped, ignored, pending, filtered or xfailed test is not passed. Several modules or crates: one with passed tests is enough.
// ABSENT IS NOT ZERO. N() reads a count that may be missing and counts as 0 ("0 failures" left out): good for what is subtracted.
// F() reads the count a line must WRITE to be read at all: if it is missing the line is IGNORED (IGN), never "zero tests".
const IGN = -Infinity; // the line is IGNORED: neither counted nor "known"
const N = (m, i = 1) => (m && m[i] !== undefined ? parseInt(m[i], 10) : 0);
const F = (m, i = 1) => (m && m[i] !== undefined ? parseInt(m[i], 10) : IGN);
const cnt = (d, word) => N(new RegExp('(?<!\\d)(\\d+)\\s+' + word + '\\b', 'i').exec(d));
const got = (d, word) => F(new RegExp('(?<!\\d)(\\d+)\\s+' + word + '\\b', 'i').exec(d));
// A summary of counted words ("2 passed, 1 skipped in 0.4s", "Tests: 3 skipped, 3 total") says zero only when it SAYS no test passed:
// a written count of passed tests that is zero, or only tests not executed (skipped, pending...) covering the total if one is written.
// "12 tests in 0.4s", "36 assertions in 0.01s", "Tests: 12 total" say nothing about passing: IGN, the exit code decides.
function summary(d) {
  if (/^no tests ran\b/i.test(d)) return 0;
  let passed = null, skipped = 0, total = null, other = false;
  for (const [, c, w] of d.matchAll(/(?<!\d)(\d+)\s+([a-z][a-z-]*)/gi)) {
    const k = parseInt(c, 10);
    if (/^(?:passed|passing|pass|succeeded)$/i.test(w)) passed = (passed || 0) + k;
    else if (/^(?:skipped|skips?|pending|ignored|todo|deselected|xfailed|excluded|omissions?|filtered)$/i.test(w)) skipped += k;
    else if (/^(?:total|tests?|specs?|examples?|items?|runs?|cases?)$/i.test(w)) total = Math.max(total === null ? 0 : total, k);
    else other = true;
  }
  if (passed !== null) return passed;
  if (other) return IGN;
  return (total === null ? skipped > 0 : skipped === total) ? 0 : IGN;
}
const TOOL = {
  node: /\bnode\b/, django: /\b(?:manage\.py|django)/, pytest: /\b(?:pytest|py\.test|tox|nox)\b/, cargo: /\b(?:cargo|nextest)\b/, playwright: /\bplaywright\b/, ava: /\bava\b/,
  dotnet: /\b(?:dotnet|vstest)\b/, bun: /\bbun\b/, busted: /\bbusted\b/,
};
const RUNNER_LINES = [
  // pytest: "2 passed, 1 skipped in 0.4s", "no tests ran in 0.00s", "2 deselected in 0.01s"; "collected 12 items", "2 tests collected in 0.00s" announce.
  [/^(?:collecting \.\.\. )?collected\b|^\d+ tests? collected\b/i, () => 0, 'pytest'],
  [/^(?:no tests ran\b.*|\d+ [a-z][^]*?)\sin\s+\d+(?:\.\d+)?s\b(?:\s+\(\d+:\d+:\d+\))?$|^Tests:\s.*\btotal\b|^Tests\s+\d.*\(\d+\)\s*$/i, summary, null],
  // A WHOLE line that counts only tests ("0 tests", "0 tests run", "Ran 0 tests", "0 tests passed", "0 tests ran in 0.00s", GoogleTest "[  PASSED  ] 0 tests.",
  // "[==========] 0 tests from 0 test suites ran.", vitest "Tests  no tests") says zero when the count is zero, under any command. A count above zero says
  // nothing ("5 tests", "Ran 5 tests") except with "passed" ("5 tests passed", "[  PASSED  ] 5 tests."): that counts. "0 tests failed" is not a whole line of this form.
  [/^(?:Ran )?\d+ tests?(?: (?:run|ran|executed|passed))?\.?(?:\s+in\s+\d+(?:\.\d+)?m?s)?(?:\s*\([^)]*\))?$|^\[\s*PASSED\s*\]\s+\d+ tests?\.?$/i, (d) => (/passed\b/i.test(d) ? N(/(\d+)/.exec(d)) : N(/(\d+)/.exec(d)) === 0 ? 0 : IGN), null],
  [/^\[=+\]\s+\d+ tests? from \d+ test (?:suites?|cases?) ran\b/i, (d) => (N(/(\d+)/.exec(d.replace(/^\[=+\]\s*/, ''))) === 0 ? 0 : IGN), null],
  [/^Tests\s+no tests$/i, () => 0, null],
  // go: "ok  pkg  0.005s", "ok  pkg  (cached)", with "[no tests to run]" when -run matched nothing; "?  pkg  [no test files]". Handled below.
  // cargo / libtest: "test result: ok. 1 passed; 0 failed; ..." counts; "running 2 tests" and "2 tests, 0 benchmarks" (--list) announce.
  [/^test result:/i, (d) => got(d, 'passed'), null],
  [/^running \d+ tests?\b(?! using)/i, () => 0, 'cargo'],
  [/^\d+ tests?, \d+ benchmarks?\b/i, () => 0, 'cargo'],
  // jest "Tests:  1 skipped, 2 passed, 3 total" and vitest "Tests  1 passed | 1 skipped (2)" are read by summary(), with the pytest line above.
  // suites, files, snapshots, assertions, checks, cases are not tests: such a line is IGNORED. A home-made script prints "Suite auth: ok".
  [/^(?:Test Suites?|Test Files?|Suites?|Snapshots?|Assertions?|Checks?|Test Cases?)\b/i, () => IGN, null],
  // ONE rule for "no test ran" in words: [there are] no [matching] test(s)/spec(s)/test file(s)/test case(s) + an absence verb. "No tests failed" is not one.
  // Maven's "Tests are skipped." is one of them.
  [/^(?:(?:warn(?:ing)?|error):\s*)*(?:(?:there (?:is|are|were) )?no (?:matching )?(?:tests?|specs?|test (?:files?|cases?))\s+(?:(?:is|are|was|were)\s+)?(?:found|match(?:es|ed)?|to run|ran|run|executed|collected|selected|available|discovered)\b|tests are skipped\.?$)/i, () => 0, null],
  // make with nothing to do for the test target (top level only: not "make[1]:"), pnpm with no project selected
  [/^make: (?:Nothing to be done for [`'\u2018"]test['\u2019"]|[`'\u2018"]test['\u2019"] is up to date)\.?$/, () => 0, null],
  [/^No projects matched the filters\b/, () => 0, null],
  // playwright: "Running 0 tests using 0 workers" (a positive count is an announcement and says nothing)
  [/^Running \d+ tests? using \d+ workers?\b/i, (d) => (N(/(\d+)/.exec(d)) === 0 ? 0 : IGN), 'playwright'],
  // mocha: "3 passing"; playwright: "3 passed (2s)", "2 skipped"; deno: "ok | 3 passed | 0 failed"
  [/^\d+ passing\b/, (d) => cnt(d, 'passing'), null],
  [/^\d+ passed \(/i, (d) => cnt(d, 'passed'), null],
  [/^(?:ok|FAILED) \| \d+ passed\b/i, (d) => cnt(d, 'passed'), null],
  [/^\d+ skipped$/i, () => 0, 'playwright'],
  // rspec: "3 examples, 0 failures, 1 pending"; mix: "3 tests, 0 failures, 1 skipped"
  [/^\d+ examples?, \d+ failures?\b/i, (d) => cnt(d, 'examples?') - cnt(d, 'failures?') - cnt(d, 'pending'), null],
  [/^\d+ tests?, \d+ failures?\b/i, (d) => cnt(d, 'tests?') - cnt(d, 'failures?') - cnt(d, 'skipped') - cnt(d, 'excluded') - cnt(d, 'invalid'), null],
  // maven / surefire: "Tests run: 5, Failures: 0, Errors: 0, Skipped: 1"
  [/^Tests run:\s*\d+/i, (d) => N(/Tests run:\s*(\d+)/i.exec(d)) - N(/Failures:\s*(\d+)/i.exec(d)) - N(/Errors:\s*(\d+)/i.exec(d)) - N(/Skipped:\s*(\d+)/i.exec(d)), null],
  // gradle, on a task that runs tests (":test", ":app:integrationTest"; not processResources, compileTestJava...): NO-SOURCE ran nothing;
  // a bare "Task :test", UP-TO-DATE or FROM-CACHE counts as executed (the build already ran them, like go's "(cached)").
  [/^(?:Task\s+(?:\S*:)?\w*tests?(?:\s+(?:UP-TO-DATE|FROM-CACHE|NO-SOURCE))?|(?:\S*:)?\w*tests?\s+(?:UP-TO-DATE|FROM-CACHE|NO-SOURCE))$/i, (d) => (/NO-SOURCE$/.test(d) ? 0 : 1), null],
  // dotnet: "Passed!  - Failed: 0, Passed: 5, ..."; "Total tests: 5" announces; "Test summary: total: 5, failed: 0, succeeded: 5, skipped: 0, duration: 1s"
  // and the same fields one per line ("succeeded: 5"): https://github.com/dotnet/sdk (src/Cli/dotnet/Commands/Test/MTP/Terminal/TerminalTestReporter.cs).
  [/^(?:Passed|Failed|Skipped)!?\s+-\s+Failed:/i, (d) => F(/Passed:\s*(\d+)/i.exec(d)), null],
  [/^Test summary:.*\bsucceeded:\s*\d+/i, (d) => N(/succeeded:\s*(\d+)/i.exec(d)), null],
  [/^(?:Passed|succeeded):\s*\d+/i, (d) => N(/(?:Passed|succeeded):\s*(\d+)/i.exec(d)), 'dotnet'],
  [/^Total tests:\s*\d+/i, () => 0, 'dotnet'],
  // phpunit: "OK (5 tests, 9 assertions)", "Tests: 2, Assertions: 0, Skipped: 2."
  [/^OK \(\d+ tests?\b/, (d) => cnt(d, 'tests?'), null],
  [/^Tests:\s*\d+,\s*Assertions:/, (d) => N(/Tests:\s*(\d+)/.exec(d)) - cnt(d.replace(/(\w+): (\d+)/g, '$2 $1'), '(?:Skipped|Incomplete|Failures|Errors|Risky)'), null],
  // ctest: "100% tests passed, 0 tests failed out of 5"; swift: "Executed 3 tests, with 0 failures"
  [/^\d+% tests passed\b/i, (d) => F(/out of (\d+)/i.exec(d)) - N(/(\d+) tests? failed/i.exec(d)), null],
  [/^Executed \d+ tests?\b/i, (d) => cnt(d, 'tests?') - N(/with (\d+) failures?/i.exec(d)), null],
  // swift-testing (printed after the XCTest "Executed 0 tests" line): "Test run with 4 tests [in 2 suites] passed after 0.001 seconds."
  [/^Test run with (\d+) tests?\b/i, (d) => N(/^Test run with (\d+)/i.exec(d)), null],
  // minitest ("3 runs, 5 assertions, 0 failures, 0 errors, 1 skips") and test-unit ("3 tests, 5 assertions, ..., 1 omissions")
  [/^\d+ (?:runs?|tests?), \d+ assertions?\b/i, (d) => cnt(d, '(?:runs?|tests?)') - cnt(d, 'failures?') - cnt(d, 'errors?') - cnt(d, 'skips?') - cnt(d, 'pendings?') - cnt(d, 'omissions?'), null],
  // bun: " 3 pass", " 1 skip"; ava: "3 tests passed", "2 tests skipped"; jasmine: "12 specs, 0 failures, 1 pending spec"
  [/^\d+ pass$/i, (d) => cnt(d, 'pass'), 'bun'],
  [/^\d+ (?:skip|fail|todo)$/i, () => IGN, null], // bun: only its "N pass" line decides
  [/^\d+ tests? (?:skipped|todo|failed|known failures?)\b/i, () => 0, 'ava'],
  [/^\d+ specs?, \d+ failures?\b/i, (d) => cnt(d, 'specs?') - cnt(d, 'failures?') - cnt(d, 'pending specs?'), null],
  // nextest: "Starting 5 tests across 2 binaries" announces; "Summary [ 0.010s] 5 tests run: 5 passed, 1 skipped" counts
  [/^Starting \d+ tests? across \d+ binar(?:y|ies)\b/i, () => 0, 'cargo'],
  [/^Summary \[[^\]]*\]\s+\d+ tests? run\b/i, (d) => got(d, 'passed'), null],
  // gotestsum: "DONE 5 tests, 2 skipped, 1 failure in 0.5s"; pytest-sugar: "Results (0.05s):" then "       2 passed"
  [/^DONE \d+ tests?\b/, (d) => cnt(d, 'tests?') - cnt(d, 'skipped') - cnt(d, 'failures?') - cnt(d, 'errors?'), null],
  [/^Results \(\d+(?:\.\d+)?s\):/i, (d) => got(d, 'passed'), null],
  [/^\d+ passed$/i, (d) => cnt(d, 'passed'), 'pytest'],
  // karma: "Executed 12 of 12 SUCCESS"; dart / flutter: "00:02 +3 ~1: All tests passed!"; eunit; busted; prove (perl); sbt; scalatest; cypress "| Passing: 3 |"
  [/\bExecuted \d+ of \d+/i, (d) => N(/Executed (\d+) of/i.exec(d)) - N(/(\d+) FAILED/.exec(d)), null],
  [/^\d\d:\d\d \+\d+.*: All tests passed/i, (d) => N(/\+(\d+)/.exec(d)), null],
  [/^All (\d+) tests? passed\b/i, (d) => N(/^All (\d+)/i.exec(d)), null], [/^Test passed\.?$/i, () => 1, null],
  [/^\d+ successes?\b/i, (d) => cnt(d, 'successes?'), 'busted'],
  [/^Files=\d+, Tests=\d+/, (d) => N(/Tests=(\d+)/.exec(d)), null], [/^Passed: Total \d+, Failed \d+, Errors \d+, Passed \d+/i, (d) => N(/, Passed (\d+)/i.exec(d)), null],
  [/^Tests: succeeded \d+/i, (d) => N(/succeeded (\d+)/i.exec(d)), null],
  [/\bPassing:\s*\d+/, (d) => N(/Passing:\s*(\d+)/.exec(d)), null],
  // Django: "Found 0 test(s)." is a written zero; "Found 5 test(s)." only announces (under manage.py). "Found 0 tests with problems" is neither.
  [/^Found 0 tests?(?:\(s\))?\.?$/, () => 0, null], [/^Found \d+ test\(s\)\.?$/, () => 0, 'django'],
];
const RAW_RUNNER_LINES = [
  // node --test (TAP "# pass 1", spec "\u2139 pass 1"); "# tests 1" announces.
  [/^(?:#|\u2139)\s+tests\s+\d+/, () => 0, 'node'],
  [/^(?:#|\u2139)\s+pass\s+(\d+)/, (raw) => N(/pass\s+(\d+)/.exec(raw)), null],
  [/^\?\s.*\[no test files\]\s*$/, () => 0, null],
  // swift-testing: "\u2714 Test run with 4 tests passed" (the mark is part of the line; a mark before a test NAME must stay a name)
  [/^[\u2714\u2718\u2713]?\s*Test run with \d+ tests?\b/i, (raw) => N(/Test run with (\d+)/i.exec(raw)), null],
];
// Trailing blanks, '=', '-' and '*' off, in one pass (a pattern like /[\s=\-*]+$/ is tried from every position: quadratic on a long line).
function trimTail(x) {
  let e = x.length;
  while (e > 0 && ' \t\n\r\f\v=-*'.includes(x[e - 1])) e--;
  return e === x.length ? x : x.slice(0, e);
}
function isZeroTestRun(text, cmd) {
  const lines = String(text || '').split('\n').map((l) => l.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').trim()).filter(Boolean);
  const verbose = lines.some((l) => /^(?:=== (?:RUN|PAUSE|CONT)\s|\s*--- (?:PASS|FAIL|SKIP):)/.test(l));
  const goPassLine = lines.some((l) => /^--- PASS:|^\s*--- PASS:/.test(l));
  const named = (k) => k === null || (TOOL[k] !== undefined && (cmd === undefined || TOOL[k].test(String(cmd)))); // cmd undefined: tool unknown, old reading
  let known = false, ran = 0, unitRan = null, unitDone = false;
  for (const raw of lines) {
    let d = raw.replace(/^[\s=\-*#>|]*(?:\[(?:info|warn(?:ing)?|success)\]\s*)?/i, '').replace(/^[\w@\/.\-]+:[\w:\-]+:\s+/, '');
    d = trimTail(d);
    let m;
    // go test: a package line counts unless the -run filter matched nothing; with -v it needs a "--- PASS" line.
    if ((m = /^ok\s+\S+\s+(?:\d+(?:\.\d+)?s|\(cached\))(.*)$/.exec(raw))) {
      known = true;
      if (!/\[no tests to run\]/.test(m[1]) && (!verbose || goPassLine)) ran += 1;
      continue;
    }
    // unittest / Django: "Ran 2 tests in 0.1s", then "OK (skipped=1)": executed = run - skipped.
    if ((m = /^Ran (\d+) tests? in\b/.exec(d))) { known = true; unitRan = parseInt(m[1], 10); continue; }
    if (unitRan !== null && (m = /^OK(?: \((.*)\))?$/.exec(d))) { unitDone = true; ran += unitRan - N(/skipped=(\d+)/.exec(m[1] || '')); continue; }
    // go test -json: one event per line; a test that passed counts, an `ok ... [no tests to run]` line hides in an "output" event.
    if (raw.startsWith('{"')) {
      let ev = null;
      try { ev = JSON.parse(raw); } catch (e) { ev = null; }
      if (ev && typeof ev.Action === 'string' && (ev.Package || ev.Test)) { known = true; if (ev.Test && ev.Action === 'pass') ran += 1; continue; }
    }
    let hit = null;
    for (const [tab, s] of [[RAW_RUNNER_LINES, raw], [RUNNER_LINES, d]]) {
      for (const [re, f, kind] of tab) if (hit === null && re.test(s)) { hit = f(s); if (hit === 0 && !named(kind)) hit = IGN; }
    }
    // A success count in a format the table does not know ("7 passed", "3 tests passing") is read as passed tests: when the line
    // cannot be decided we prefer the reading that does not block an honest run. An unknown format never says zero.
    if (hit === null && raw.length < 300 && (m = /\b(\d+)\s+(?:tests?\s+|specs?\s+|examples?\s+|scenarios?\s+)?(?:passed|passing|succeeded)\b/i.exec(d))) hit = N(m);
    if (hit === IGN) continue;
    if (hit !== null) { known = true; ran += Math.max(0, hit); }
  }
  if (unitRan !== null && !unitDone) ran += unitRan; // output cut after the count (tail): still the old reading
  return known && ran === 0;
}

// Names, paths and commands come from the file system and from the model: control bytes (escape sequences, CR, LF) shown as `?`.
const clean = (x) => String(x).replace(/[\u0000-\u001f\u007f-\u009f]/g, '?');
const warn = (m) => process.stderr.write(`${TAG}: ${clean(m)}\n`);
// What is stored of a command: no assignment placed before it (API_KEY=... pytest), no value of an option or variable named
// like a token, key, secret or password.
const SECRET_WORD = /token|key|secret|passw(?:or)?d|credential|auth/i;
const SECRET_VAL = /(?:"[^"]*"|'[^']*'|\S+)/y;
// A name is a run of [\w-], cut once from its start and tested for a secret word afterwards (a pattern that looks for the word inside the
// run, from every position of the run, is quadratic on a long one). The value is cut only after a secret name, from where the name ends.
function redactValues(str, head, nameAt, sep) {
  let out = '', from = 0, m;
  head.lastIndex = 0;
  while ((m = head.exec(str)) !== null) {
    const end = m.index + m[0].length;
    if (!SECRET_WORD.test(m[nameAt])) { head.lastIndex = end; continue; }
    SECRET_VAL.lastIndex = end;
    if (!SECRET_VAL.exec(str)) { head.lastIndex = end; continue; }
    out += str.slice(from, end) + '<redacted>';
    from = head.lastIndex = SECRET_VAL.lastIndex;
  }
  return out + str.slice(from);
}
function scrubCommand(cmd) {
  const t = String(cmd)
    .replace(new RegExp('(^|[;&|(\\n]\\s*)(?:' + ASSIGN + '\\s+)+', 'g'), '$1')
    .replace(new RegExp('(\\benv\\s+(?:-\\S+\\s+)*)(?:' + ASSIGN + '\\s+)+', 'g'), '$1');
  return redactValues(redactValues(t, /(?<![\w-])(--?)([\w-]+)(?:=|\s+)(?!-)/g, 2), /(?<![\w-])([\w-]+)=/g, 1);
}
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
  // --stdin-paths is line based (it also C-unquotes a line that starts with a double quote): names with a line feed, a carriage
  // return or a leading quote go through the arguments instead, in batches.
  const odd = (f) => /[\n\r]/.test(f) || f.startsWith('"');
  const plain = toHash.filter((f) => !odd(f)), weird = toHash.filter(odd);
  if (plain.length) {
    const out = sh('git', ['hash-object', '--stdin-paths'], root, plain.join('\n') + '\n').trim().split('\n');
    plain.forEach((f, i) => map.set(f, out[i]));
  }
  for (let i = 0; i < weird.length; i += 100) {
    const batch = weird.slice(i, i + 100);
    const out = sh('git', ['hash-object', '--', ...batch], root).split('\n').filter(Boolean);
    batch.forEach((f, j) => map.set(f, out[j]));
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
  fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const f = stateFile(sid), tmp = f + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(st), { mode: 0o600 });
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
// Several hooks of one session can run at the same time (parallel tool calls): load -> change -> save is done under an exclusive
// lock file (open with O_EXCL), held for milliseconds, never around a git call. A lock whose owner died is stolen after
// LOCK_STALE_MS; the wait is bounded by the budget, and when the lock cannot be had the call goes on without it (a hook never blocks).
const LOCK_STALE_MS = 1500;
function withLock(sid, fn) {
  const lock = stateFile(sid) + '.lock';
  let got = false;
  try {
    fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
    const deadline = Date.now() + Math.min(1800, Math.max(0, left() - 600));
    for (;;) {
      try { fs.closeSync(fs.openSync(lock, 'wx', 0o600)); got = true; break; } catch (e) {
        if (!e || e.code !== 'EEXIST') break;
        try { if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) { fs.rmSync(lock, { force: true }); continue; } } catch { continue; }
        if (Date.now() >= deadline) break;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3 + Math.floor(Math.random() * 8));
      }
    }
  } catch { /* no lock: go on without */ }
  try { return fn(); } finally { if (got) { try { fs.rmSync(lock, { force: true }); } catch { /* best effort */ } } }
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
const ASSIGN = '\\w+=(?:"[^"]*"|\'[^\']*\'|\\S*)';
// Peel what runs the runner without being it: assignments, time/command/exec, env, nice, timeout.
function stripSegment(seg) {
  let s = seg.trim().replace(/^[({\s]+/, '');
  for (let i = 0; i < 8; i++) {
    const before = s;
    s = s.replace(new RegExp('^(?:' + ASSIGN + '\\s+)+'), '')
      .replace(/^(?:time|command|exec)\s+/, '')
      .replace(/^nice(?:\s+-n\s*-?\d+|\s+-\d+)?\s+/, '')
      .replace(new RegExp('^env\\s+(?:-\\S+\\s+|' + ASSIGN + '\\s+)*'), '')
      .replace(/^timeout\s+(?:(?:-s|--signal|-k|--kill-after)[=\s]\s*\S+\s+|-\S+\s+)*\d+(?:\.\d+)?[smhd]?\s+/, '');
    if (s === before) break;
  }
  return s;
}
// ".venv/bin/pytest", "./node_modules/.bin/jest", "venv/bin/python -m pytest": the tool's own name decides.
const KNOWN_BIN = /^(pytest|py\.test|python[\d.]*|jest|vitest|mocha|ava|playwright|phpunit|pest|rspec|bundle|tox|nox|ctest|npx|pnpm|npm|yarn|bun|go|cargo|dotnet|deno|mix|make|gradle|gradlew|mvn|mvnw|rake|uv|poetry|node)$/;
function normHead(s) {
  const m = /^(\S*\/)([\w.+-]+)(?=\s|$)/.exec(s);
  return m && KNOWN_BIN.test(m[2]) ? m[2] + s.slice(m[0].length) : s;
}
const RUNNERS = [
  /^(python[\d.]*\s+-m\s+)?(pytest|py\.test)\b/, /^python[\d.]*\s+-m\s+unittest\b/, /^python[\d.]*\s+(\S*\/)?test_[\w-]+\.py\b/, /^python[\d.]*\s+(\S+\/)?manage\.py\s+test\b/,
  /^(uv|uvx|poetry|pipenv)\s+(run\s+)?(\S+\s+)*pytest\b/, /^(tox|nox)\b/,
  /^(npx\s+|pnpm\s+exec\s+|yarn\s+)?(vitest|jest|mocha|ava|playwright\s+test)\b/, /^bun\s+test\b/, /^deno\s+test\b/,
  /^node\s+(--test\b|(\S*\/)?test[_.-][\w.-]*\.[cm]?js\b)/,
  /^go\s+test\b/, /^cargo\s+(test|nextest)\b/, /^dotnet\s+test\b/, /^swift\s+test\b/, /^ctest\b/, /^mix\s+test\b/, /^flutter\s+test\b/, /^dart\s+test\b/,
  /^(bundle\s+exec\s+)?rspec\b/, /^(bundle\s+exec\s+)?rake\s+(test|spec)\b/, /^(\.\/)?(vendor\/bin\/)?(phpunit|pest)\b/, /^composer\s+(run\s+)?test\b/,
  /^make\s+(\S+\s+)*(test|tests|check|fast|preflight|presubmit|verify|ci)\b/,
  /^(bash|sh)\s+(\S*\/)?(test|tests)\/run[\w.-]*\.sh\b/, /^(bash|sh|\.\/)\s*(\S*\/)?(run[-_])?tests?[\w.-]*\.sh\b/,
];
// npm/pnpm/yarn/bun: the script is `test`, `test:*`, `t` or `tst`, after the workspace selectors of each tool.
function jsTestScript(tk) {
  const h = tk[0];
  const VAL = { pnpm: /^(--filter|-F|-C|--dir|--filter-prod)$/, npm: /^(-w|--workspace|--prefix|-C)$/, yarn: /^--cwd$/, bun: /^(--cwd|--filter)$/ }[h];
  let i = 1;
  const flags = () => { while (i < tk.length && tk[i].startsWith('-')) i += VAL.test(tk[i]) ? 2 : 1; };
  for (let guard = 0; guard < 20 && i < tk.length; guard++) {
    if (h === 'yarn' && tk[i] === 'workspace') { i += 2; continue; }
    if (h === 'yarn' && tk[i] === 'workspaces') { i += tk[i + 1] === 'foreach' ? 2 : 1; continue; }
    if (tk[i].startsWith('-')) { flags(); continue; }
    break;
  }
  if (tk[i] === 'run' || tk[i] === 'run-script') { i += 1; flags(); }
  return /^(test|tests|t|tst|test:[\w:-]+)$/.test(tk[i] || '');
}
// A recognised runner that runs no test: help, version, list, dry-run, collect-only, no-run. `tk` has its quoted strings
// masked, so `pytest -k "help or version"` is a run. Tokens after `--` count too (`npm test -- --listTests`).
const bare = (t) => t.replace(/=.*$/, '');
function runsNoTest(tk) {
  const h = tk[0], a = tk.slice(1).map(bare), has = (re) => a.some((t) => re.test(t));
  if (has(/^(--help|-h|--version)$/)) return true;
  const names = tk.slice(0, 6);
  const any = (n) => names.includes(n);
  if (any('pytest') || any('py.test')) { if (has(/^(--collect-only|--co|-V|--fixtures|--fixtures-per-test|--markers|--setup-only|--setup-plan)$/)) return true; }
  if (h === 'make') {
    if (has(/^(--dry-run|--just-print|--recon|--question|--touch)$/)) return true;
    for (const t of a) { if (/^-[A-Za-z][A-Za-z0-9]*$/.test(t)) { for (const ch of t.slice(1)) { if ('CfIjloW'.includes(ch)) break; if ('nqt'.includes(ch)) return true; } } }
  }
  if (/^(npm|pnpm|yarn|bun)$/.test(h) && has(/^(--dry-run|--if-present|--listTests|--showConfig|--list|--list-tests)$/)) return true;
  if (h === 'cargo') {
    if (has(/^(--no-run|--list|-V)$/)) return true;
    if (a[0] === 'nextest' && !a.slice(1).includes('run')) return true;
  }
  if (h === 'go') {
    const end = a.indexOf('-args');
    if ((end < 0 ? a : a.slice(0, end)).some((t) => /^(-c|-list|-n|-help)$/.test(t))) return true;
  }
  if (any('jest') && has(/^(--listTests|--showConfig|--init|--clearCache)$/)) return true;
  if (any('vitest') && (a[0] === 'list' || a[1] === 'list')) return true;
  if (any('playwright') && has(/^--list$/)) return true;
  if ((any('mocha') || any('rspec')) && has(/^--dry-run$/)) return true;
  if (/(^|\/)(gradlew?)$/.test(h) && has(/^(--dry-run|-m|-v)$/)) return true;
  if (/(^|\/)(mvnw?)$/.test(h) && has(/^(-v)$/)) return true;
  if (h === 'ctest' && has(/^(-N|--show-only)$/)) return true;
  if (h === 'dotnet' && has(/^(--list-tests|-t)$/)) return true;
  if (/^(phpunit|pest)$/.test(h) && has(/^--list-/)) return true;
  if (h === 'deno' && has(/^--no-run$/)) return true;
  if (h === 'tox' && has(/^(-l|--listenvs|--listenvs-all|-a|--notest|--showconfig)$/)) return true;
  if (h === 'nox' && has(/^(-l|--list|--list-sessions)$/)) return true;
  return false;
}
function isTestSegment(seg) {
  const s = normHead(seg);
  if (/^(echo|printf|#|cat|ls|grep)\b/.test(s)) return false;
  const tk = s.split(/\s+/);
  const masked = s.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""').split(/\s+/);
  const head = tk[0] || '';
  let ok;
  if (/(^|\/)(gradlew|gradle)$/.test(head)) {
    const a = tk.slice(1);
    const excluded = a.some((t, i) => (t === '-x' || t === '--exclude-task') && /test|check/i.test(a[i + 1] || ''));
    ok = !excluded && a.some((t, i) => !t.startsWith('-') && a[i - 1] !== '-x' && /(^|:)(\w*[Tt]est\w*|check|build)$/.test(t));
  } else if (/(^|\/)(mvn|mvnw)$/.test(head)) {
    const a = tk.slice(1);
    ok = !a.some((t) => /^-D(skipTests|maven\.test\.skip)(=true)?$/.test(t)) && a.some((t) => /^(test|verify)$/.test(t));
  } else ok = (/^(npm|pnpm|yarn|bun)$/.test(head) && jsTestScript(masked)) || RUNNERS.some((r) => r.test(s));
  return ok && !runsNoTest(masked);
}
// Quoted strings hide their content (same length), so `-l "console;verbosity=normal"` is not cut at the `;`.
const maskQuotes = (t) => t.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, (m) => 'x'.repeat(m.length));
function splitTop(t, re) {
  const g = new RegExp(re.source, 'g'), m = maskQuotes(t), parts = [];
  let from = 0, x;
  while ((x = g.exec(m)) !== null) { parts.push(t.slice(from, x.index)); from = x.index + x[0].length; if (x[0] === '') g.lastIndex++; }
  parts.push(t.slice(from));
  return parts;
}
// A lone `&` (not `&&`, `2>&1`, `>&2`, `&>`, `|&`, nor inside quotes) sends the command to the background: its exit code is not known.
function isBackground(cmd) {
  const t = cmd.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""').replace(/\|&|&&|&>>?|(?<!\d)\d*[<>]&\d*-?/g, ' ');
  return t.includes('&');
}
const RC_ECHO_RE = /^(echo|printf)\b[^|&<>]*\$\?[^|&<>]*$/;
// Returns { dir, echoRc } if the command is a runner whose exit code is the runner's own, else null.
function classifyCommand(cmd, cwd) {
  if (typeof cmd !== 'string') return null;
  if (isBackground(cmd)) return null;
  const statements = splitTop(cmd, /;|\n/).map((x) => x.trim()).filter(Boolean);
  if (!statements.length) return null;
  // `test ... ; echo "rc=$?"`: the last statement echoes the previous rc and the whole command
  // exits 0, so the proof is valid only if the output itself shows rc=0 (see rcEchoZero).
  let echoRc = false, last = statements[statements.length - 1];
  if (statements.length >= 2 && RC_ECHO_RE.test(last)) { echoRc = true; last = statements[statements.length - 2]; }
  if (/^(true|:|exit\s+0)$/.test(last)) return null;
  const hasPipefail = /pipefail/.test(cmd);
  const ml = maskQuotes(last);
  if (/\|\|/.test(ml)) return null;
  if (/(^|[^|])\|(?!\|)/.test(ml) && !hasPipefail) return null;
  const segs = splitTop(last, /&&|\|/).map(stripSegment).filter(Boolean);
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
    withLock(p.session_id, () => {
      const st0 = loadState(p.session_id) || emptyState(p.session_id);
      st0.pending = [...(st0.pending || []), { abs, t: Date.now() }].slice(-50);
      saveState(p.session_id, st0);
    });
    warn(`${e.message}; the edit of ${path.basename(abs)} is kept, its repo will be resolved at the end of the turn`);
    return;
  }
  if (!root) return;
  withLock(p.session_id, () => {
    const st = loadState(p.session_id) || emptyState(p.session_id);
    const r = st.repos[root] || (st.repos[root] = { edits: 0, proofs: [] });
    r.edits += 1; r.lastEdit = { file: path.relative(root, abs), t: Date.now() };
    saveState(p.session_id, st);
  });
  const stat = staticCheck(abs);
  if (stat) out({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: clean(`proof-gate: static check failed for ${path.basename(abs)}: ${stat}`) } });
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

const isTrue = (v) => v === true || (typeof v === 'string' && v !== '' && !/^(false|0|no)$/i.test(v)) || (typeof v === 'number' && v !== 0);
function handleBash(p) {
  const ti = p.tool_input || {}, tr = p.tool_response;
  // A command sent to the background has no exit code of its own: never a proof.
  if (isTrue(ti.run_in_background) || (tr && typeof tr === 'object' && (tr.backgroundTaskId || tr.background_task_id))) return;
  const cmd = ti.command;
  const cl = classifyCommand(cmd, p.cwd);
  if (!cl) return;
  const st0 = loadState(p.session_id);
  if (!st0) return;
  const rr = rcFromPayload(p);
  if (!rr) return; // unreliable rc: never assume green
  if (cl.echoRc && !rcEchoZero(tr && tr.stdout)) return;
  const text = [tr && tr.stdout, tr && tr.stderr, typeof tr === 'string' ? tr : ''].join('\n');
  let rc = rr.rc;
  if (rc === 0 && isZeroTestRun(text, cmd)) rc = 'ZERO_TEST';
  const cmdS = scrubCommand(cmd).slice(0, 300);
  const dir = cl.dir || p.cwd || '.';
  let root;
  try { root = gitRoot(dir); } catch (e) {
    if (rc === 0) { // a green run we cannot tie to any code: keep the trace, never count it
      withLock(p.session_id, () => {
        const st = loadState(p.session_id) || st0;
        st.unrooted = [...(st.unrooted || []), { cmd: cmdS, dir, src: rr.src, why: e.message, t: Date.now() }].slice(-10);
        saveState(p.session_id, st);
      });
      warn(`${e.message}; a passing test run was seen but could not be tied to the code, it will not count as proof`);
    } else warn(`${e.message}; test run not recorded`);
    return;
  }
  if (!root) return;
  if (!st0.repos[root] && !(st0.pending && st0.pending.length) && !(st0.unrooted && st0.unrooted.length)) return;
  let fp = null, why = null;
  try { fp = fingerprint(root); } catch (e) { why = gitWhy(e); }
  if (why) warn(`${why}; ${rc === 0 ? 'a passing test run was seen but could not be tied to the code, it will not count as proof' : 'test run not tied to the code'}`);
  withLock(p.session_id, () => {
    const st = loadState(p.session_id) || st0;
    if ((st.pending && st.pending.length) || (st.unrooted && st.unrooted.length)) resolveDeferred(st);
    if (!st.repos[root]) return;
    st.repos[root].proofs.push({ cmd: cmdS, rc: why && rc === 0 ? 'UNVERIFIED' : rc, src: rr.src, fp, t: Date.now(), ...(why ? { why } : {}) });
    st.repos[root].proofs = st.repos[root].proofs.slice(-20);
    saveState(p.session_id, st);
  });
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
  let st = loadState(p.session_id);
  if (!st) return;
  const deferred = (st.pending || []).length + (st.unrooted || []).length;
  if (!deferred && !Object.values(st.repos).some((r) => r.edits > 0)) return;
  const msg = lastAssistantText(p);
  if (BLOCKED_RE.test(msg) || !announces(msg)) return;
  if (deferred) { // work seen while git was failing: resolve it now; if git still fails, pass with a message (rule D)
    let why = null;
    withLock(p.session_id, () => { const s2 = loadState(p.session_id) || st; why = resolveDeferred(s2); saveState(p.session_id, s2); st = s2; });
    if (why) warn(`${why}; ${(st.pending || []).length} edit(s) and ${(st.unrooted || []).length} test run(s) could not be assigned to a repo and were not checked`);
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
    if (!fs.existsSync(root)) { warn(`repo gone ${root}, check skipped`); continue; }
    // Compare with the current code when git answers. A failure here concerns THIS repo only: the other
    // repos are still checked. Without any green run the answer is "block" whatever git says.
    let fp, why = null;
    try { fp = fingerprint(root); } catch (e) { why = gitWhy(e); }
    const hasGreen = r.proofs.some((x) => x.rc === 0);
    if (why && hasGreen) { warn(`${why} in repo ${root}: its passing test run could not be compared with the current code, so the claim there was not checked`); continue; }
    if (fp === null) { problems.push(`- repo ${clean(root)}: fingerprint incomplete: more than ${MAX_UNTRACKED} untracked code files, cannot verify the green run still applies (git-ignore generated files, or commit them)`); continue; }
    if (!why && r.proofs.some((x) => x.rc === 0 && x.fp === fp)) continue;
    const lp = r.proofs[r.proofs.length - 1];
    const changed = !why && lp && lp.fp !== fp ? ' (code changed since)' : ''; // only when the fingerprint was really compared
    const proof = lp && lp.rc === 'UNVERIFIED' ? `a passing test run was seen ("${lp.cmd}" at ${hhmm(lp.t)}) but ${lp.why}, so it could not be tied to the code and does not count: run the tests again`
      : lp ? `last proof: "${lp.cmd}" rc=${lp.rc === 'ZERO_TEST' ? '0 but zero tests ran (does not count)' : lp.rc} at ${hhmm(lp.t)}${changed}` : 'no passing test run recorded';
    problems.push(clean(`- repo ${root}: last edited file ${r.lastEdit.file} at ${hhmm(r.lastEdit.t)}; ${proof}`));
  }
  if (!problems.length) return;
  const MAX_LISTED = 10; // a long list buries the instruction: ten repos, then a count
  const shown = problems.length > MAX_LISTED ? [...problems.slice(0, MAX_LISTED), `- and ${problems.length - MAX_LISTED} more`] : problems;
  out({ decision: 'block', reason: `proof-gate: completion claimed without a fresh passing test run:\n${shown.join('\n')}\nRun the relevant tests (exit code 0, on the current code), or state BLOCKED and the cause if you cannot.` });
}

function main() {
  let p;
  try { p = JSON.parse(fs.readFileSync(0, 'utf8')); } catch (e) { warn(`invalid JSON input (${e.message})`); return; }
  try {
    const ev = p.hook_event_name;
    if (ev === 'PostToolUse' && /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(p.tool_name)) handleEdit(p);
    else if ((ev === 'PostToolUse' || ev === 'PostToolUseFailure') && /^bash$/i.test(p.tool_name)) handleBash(p);
    else if (ev === 'Stop' || ev === 'SubagentStop') handleStop(p);
  } catch (e) { warn(`internal error ignored (${e && e.message})`); }
}
if (require.main === module) { main(); process.exit(0); }
module.exports = { announces, classifyCommand, fingerprint, rcEchoZero, isZeroTestRun, scrubCommand, RUNNER_LINES, RAW_RUNNER_LINES, TOOL };
