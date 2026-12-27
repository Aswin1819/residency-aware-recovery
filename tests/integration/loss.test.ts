// Region A1 is destroyed. Each topology must keep exactly what it promises, and report the rest truthfully.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RULES, STREAMS } from '../../src/core/policy.ts';
import { linkFirst, runSystem, type SystemResult } from '../../src/episode.ts';

function honest(r: SystemResult): void {
  assert.deepEqual(r.violations, {}, 'nothing forbidden abroad');
  assert.deepEqual(r.problems, [], 'no signed answer is contradicted');
  assert.equal(r.doubleHome, 0);
  assert.equal(r.misleadingReads, 0);
  for (const s of STREAMS) {
    const c = r.classes[s];
    assert.ok(c.acked > 0, `${s} had acknowledged writes`);
    assert.equal(c.wrong, 0, `${s}: every reported state is true`);
    if (r.report.body.streams.find((x) => x.stream === s)!.opened) assert.notEqual(c.reopened, null, `${s} takes writes again`);
    if (RULES[s].receipt !== 'none') assert.equal(c.named, c.lost + c.unreadable, `${s}: every missing write is named`);
  }
}
const all = (r: SystemResult, s: (typeof STREAMS)[number], what: 'kept' | 'lost' | 'unreadable'): void => { assert.equal(r.classes[s][what], r.classes[s].acked, `${s} ${what}`); };

test('T0, nothing else in the country: open survives, sealed is unreadable, the rest is lost and named', async () => {
  const r = await runSystem({ topology: 'T0', seconds: 3 });
  honest(r);
  all(r, 'open', 'kept'); all(r, 'sealed', 'unreadable'); all(r, 'homebound', 'lost'); all(r, 'silent', 'lost');
  assert.deepEqual(r.report.body.streams.map((s) => s.opened), [true, false, false, false], 'B1 opens only what it may read');
  assert.equal(r.report.body.refusals.length, 3);
  const silent = r.report.body.streams.find((s) => s.stream === 'silent')!;
  assert.deepEqual([silent.head, silent.ranges, silent.unnamedAtMost], [null, [], null], 'the report is stored abroad and gives away nothing about silent');
});
test('T1, a key site: sealed survives too', async () => {
  const r = await runSystem({ topology: 'T1', seconds: 3 });
  honest(r);
  all(r, 'open', 'kept'); all(r, 'sealed', 'kept'); all(r, 'homebound', 'lost');
});
test('T1, the link abroad fails first: every class opens again, also when some receipts never got their copy', async () => {
  const r = await runSystem({ topology: 'T1', seconds: 3, trouble: linkFirst });
  honest(r);
  all(r, 'open', 'kept'); all(r, 'sealed', 'kept'); all(r, 'homebound', 'lost');
});
test('T2, a second region: everything survives', async () => {
  const r = await runSystem({ topology: 'T2', seconds: 3 });
  honest(r);
  for (const s of STREAMS) all(r, s, 'kept');
});
