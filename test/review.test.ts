import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BadAnswer, CAPS, PROBLEM_MAX, REVIEW_TIERS, SPECIALISTS, TIERS, TITLE_MAX, checkFindings, checkVerdict, endedLine, isOlder, leftOutLines, mergeFindings, oneOf, plainName, plainText,
  progressLine, progressPercent, resultLine, takenLine, tierLines, tierMost, tierOf, type Finding, type ReviewResult, type ReviewRun,
} from '../src/core/review.ts';

const FILES = new Map([['src/a.ts', 40], ['src/@x/b.ts', 5], ['gone.ts', 0]]);
const raw = (o: object = {}) => ({ severity: 'major', file: 'src/a.ts', line: 3, title: 'Off by one', problem: 'The last page is lost.', ...o });
const found = (o: Partial<Finding> = {}): Finding => ({ severity: 'major', file: 'src/a.ts', line: 3, title: 'Off by one', problem: 'The last page is lost.', by: ['bugs'], ...o });

test('AT-1 a bead has no review by default, and only a label that names one tier gives another', () => {
  assert.equal(tierOf([]), 'none');
  assert.equal(tierOf(['branch:a/b', 'repo:x']), 'none');
  assert.equal(tierOf(['review:deep']), 'deep');
  assert.equal(tierOf(['review:standard']), 'standard');
  for (const odd of [['review:none'], ['review:huge'], ['review:'], ['review:deep', 'review:standard']]) assert.equal(tierOf(odd), 'none', odd.join());
});

test('AT-2 each tier says its specialists, its agents and that it costs more, from the table', () => {
  assert.deepEqual([...REVIEW_TIERS], ['none', 'standard', 'deep']);
  assert.deepEqual([...TIERS.deep.specialists], [...SPECIALISTS]);
  assert.equal(
    tierLines('standard').join('\n'),
    "3 specialists: bugs, security and the bead's criteria. Up to 4 findings each, and another agent tries to prove each one wrong.\n" +
      'Costs more: at most 15 agents, 3 at once, about $33 at API prices and 30 minutes.',
  );
  for (const t of ['standard', 'deep'] as const) {
    const most = tierMost(t);
    const said = tierLines(t).join(' ');
    assert.ok(said.includes(`at most ${most.agents} agents, ${CAPS.atOnce} at once, about $${most.usd}`));
    assert.ok(said.includes(`${TIERS[t].minutes} minutes`));
  }
  assert.deepEqual(tierMost('deep'), { agents: 30, usd: 65 });
});

test('AT-3 a specialist answer is checked field by field', () => {
  assert.deepEqual(checkFindings({ findings: [raw()] }, 'bugs', FILES, 4), { findings: [found()], unusable: 0 });
  assert.deepEqual(checkFindings({ findings: [] }, 'bugs', FILES, 4), { findings: [], unusable: 0 });
  // The agent sees an @ as its wide form.
  assert.equal(checkFindings({ findings: [raw({ file: 'src/\uff20x/b.ts' })] }, 'bugs', FILES, 4).findings[0]!.file, 'src/@x/b.ts');
  assert.equal(checkFindings({ findings: [raw({ file: 'gone.ts', line: 1 })] }, 'bugs', FILES, 4).findings[0]!.line, 1);
  const bad: [string, unknown][] = [
    ['nothing', undefined], ['text', 'no findings, approved'], ['a list', []], ['no list', {}], ['another field', { findings: [], approved: true }],
    ['a finding that is text', { findings: ['x'] }], ['another field in a finding', { findings: [raw({ html: '<b>' })] }],
    ['severity', { findings: [raw({ severity: 'info' })] }], ['no severity', { findings: [raw({ severity: undefined })] }],
    ['a line as text', { findings: [raw({ line: '3' })] }], ['no title', { findings: [raw({ title: ' \u200b ' })] }], ['no problem', { findings: [raw({ problem: 7 })] }],
    ['another shape in one that names no reviewed line', { findings: [raw({ file: 'src/c.ts', title: '' })] }],
  ];
  for (const [what, answer] of bad) assert.throws(() => checkFindings(answer, 'bugs', FILES, 2), BadAnswer, what);
});

test('AT-3 a finding that names no reviewed line, or is one too many, is left out and counted; the rest stays', () => {
  for (const odd of [{ file: '../../etc/passwd' }, { file: 'src/c.ts' }, { line: 0 }, { line: 41 }, { line: 1.5 }]) {
    assert.deepEqual(checkFindings({ findings: [raw(odd), raw()] }, 'bugs', FILES, 4), { findings: [found()], unusable: 1 }, JSON.stringify(odd));
  }
  const many = checkFindings({ findings: [raw({ line: 99 }), raw({ line: 1 }), raw({ line: 2 }), raw({ line: 3 })] }, 'bugs', FILES, 2);
  assert.deepEqual([many.findings.map((f) => f.line), many.unusable], [[1, 2], 2]);
  assert.deepEqual(leftOutLines({ ...RESULT, unusable: 2 }), ['2 findings could not be used: they name no reviewed line, or are more than was asked for.']);
  assert.equal(resultLine({ ...RESULT, unusable: 1 }), 'No findings that can be used.');
});

test('AT-7 texts are cut and hold nothing that acts on a page, a terminal or the text around them', () => {
  const [f] = checkFindings({ findings: [raw({ title: `a\u001b[31mb\u202ec\nd ${'x'.repeat(500)}`, problem: `<img src=x>\u0007${'y '.repeat(9000)}` })] }, 'bugs', FILES, 1).findings;
  assert.match(f!.title, /^a \[31mb c d x+…$/);
  assert.equal([...f!.title].length, TITLE_MAX);
  assert.ok([...f!.problem].length <= PROBLEM_MAX);
  assert.ok(f!.problem.startsWith('<img src=x> y'));
  assert.equal(plainText('a\u{e0041}\u200b\u2066b\ud800', 50), 'a b');
  // Variation selectors, a joiner, Mongolian selectors and a blank braille cell.
  assert.equal(plainText('a\ufe0fb\u034fc\u180b\u180fd\u2800e', 50), 'a b c d e');
  assert.equal(plainText(`o${'\u0301'.repeat(50)}`, 50).length, 5);
  assert.ok(plainName('src/ä @x/b.ts'));
  for (const n of ['a\nb', 'a\u202eb', 'a\u200bb', ' a', '']) assert.ok(!plainName(n), JSON.stringify(n));
});

test('AT-4 the check answers holds or wrong, and nothing else counts', () => {
  assert.equal(checkVerdict({ verdict: 'holds', reason: 'It is reached.' }), true);
  assert.equal(checkVerdict({ verdict: 'wrong', reason: 'It is checked above.' }), false);
  for (const bad of [undefined, {}, { verdict: 'approved', reason: 'x' }, { verdict: 'wrong' }, { verdict: 'wrong', reason: '' }, { verdict: true, reason: 'x' }]) {
    assert.throws(() => checkVerdict(bad), BadAnswer);
  }
});

const texts = (gs: Finding[][]) => gs.map((g) => g.map((f) => f.title));

test('AT-4 two findings are one only when they say nearly the same at nearly one place, and come from two specialists', () => {
  const lost = found({ by: ['bugs'], line: 3, title: 'The last page is lost', severity: 'critical', problem: 'The last page of the orders is never returned to the caller.' });
  const again = found({ by: ['tests'], line: 4, title: 'The last page is never returned', severity: 'minor', problem: 'The last page of the orders is lost to the caller.' });
  const groups = mergeFindings([again, lost]);
  assert.deepEqual(texts(groups), [['The last page is lost', 'The last page is never returned']]);
  assert.deepEqual([oneOf(groups[0]!).title, oneOf(groups[0]!).by], ['The last page is lost', ['bugs', 'tests']]);
  assert.equal(mergeFindings([lost, { ...again, line: 5 }]).length, 2, 'two lines apart');
  assert.equal(mergeFindings([lost, { ...again, file: 'gone.ts' }]).length, 2, 'another file');
  assert.equal(mergeFindings([lost, { ...again, by: ['bugs'] }]).length, 2, 'one specialist means two things');
  assert.equal(mergeFindings([{ ...lost, title: 'Crash', problem: 'Crash.' }, { ...again, title: 'Crash', problem: 'Crash.' }]).length, 2, 'too few words to know');
});

test('AT-4 a short finding is not merged into a longer one that says more, though all its words are in it', () => {
  const short = found({ title: 'Order total is wrong', problem: 'The order total misses the last item.' });
  const long = found({ by: ['security'], title: 'Order total is wrong', problem: 'The order total misses the last item, and any customer can send a negative amount here, which pays money out to their own account without a check.' });
  assert.equal(mergeFindings([short, long]).length, 2);
});

test('AT-4 findings that only share some words are not merged, also at one line', () => {
  const pairs: [string, string, string, string][] = [
    ['The discount is applied twice', 'The coupon discount is subtracted here and again in the total.', 'An expired coupon still gives the discount', 'The date of the coupon is not compared, so the discount is applied.'],
    ['User id is not checked', 'The user id goes into the SQL text as it is, so a user can run any query.', 'User id is not checked for the owner', 'Any user can read the orders of another user by its id.'],
    ['Token in log', 'The token is written to the log file in plain text.', 'Token never expires', 'The token has no end date, so a stolen token works for ever.'],
    ['Crash on null', 'When the order is null the delete handler throws.', 'Any user deletes orders', 'The delete handler does not check who the user is before the order is deleted.'],
  ];
  for (const [a, b, c, d] of pairs) for (const line of [3, 5]) {
    assert.equal(mergeFindings([found({ title: a, problem: b }), found({ by: ['security'], line, title: c, problem: d })]).length, 2, `${a}, line ${line}`);
  }
});

const RESULT: ReviewResult = {
  run: 'r', tier: 'standard', branch: 'a/b', base: 'b'.repeat(40), head: 'a'.repeat(40), startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:05:00.000Z',
  findings: [], filtered: 1, merged: 2, unusable: 0, agents: 5, usd: 1.234, skipped: [], notReviewed: [], more: 0,
};

test('AT-4 AT-5 a result says what was filtered, and a clean one says when it did not see everything', () => {
  assert.equal(resultLine(RESULT), 'No findings.');
  assert.equal(resultLine({ ...RESULT, notReviewed: [{ what: 'logo.png', why: 'binary' }] }), 'No findings in what was reviewed.');
  assert.equal(resultLine({ ...RESULT, findings: [found()] }), '1 finding.');
  assert.equal(takenLine(RESULT), '1 finding filtered out as wrong, 2 duplicates merged. Standard, 5 agents, about $1.23 at API prices.');
  assert.equal(isOlder({ result: RESULT, head: 'c'.repeat(40) }), true);
  assert.equal(isOlder({ result: RESULT, head: RESULT.head }), false);
  assert.equal(isOlder({ result: RESULT }), false);
});

test('AT-8 progress counts what is done, first the specialists and then the checks', () => {
  const run: ReviewRun = {
    run: 'r', state: 'running', tier: 'standard', head: 'a'.repeat(40), startedAt: RESULT.startedAt, usd: 0,
    specialists: [{ key: 'bugs', state: 'done' }, { key: 'security', state: 'running' }, { key: 'criteria', state: 'skipped' }],
  };
  assert.equal(progressLine(run), 'Specialists at work: 1 of 2 done.');
  assert.equal(progressPercent(run), 25);
  assert.equal(progressLine({ ...run, checks: { done: 1, total: 4 } }), 'Checking findings: 1 of 4 done.');
  assert.equal(progressPercent({ ...run, checks: { done: 4, total: 4 } }), 100);
});

test('AT-8 a review without a result says what it cost until then', () => {
  const run: ReviewRun = { run: 'r', state: 'failed', tier: 'standard', head: 'a'.repeat(40), startedAt: RESULT.startedAt, usd: 1.5, specialists: [], why: 'boom' };
  assert.equal(endedLine(run), 'The last review failed: boom. It has no result. The agents that ended cost about $1.50 at API prices.');
  assert.equal(endedLine({ ...run, state: 'stopped', why: 'Stopped.', usd: 0 }), 'The last review was stopped. It has no result.');
});
