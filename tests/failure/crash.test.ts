// A sample of the crash matrix. `npm run experiment:crash` runs all of it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runSystem, type SystemResult } from '../../src/episode.ts';

function clean(r: SystemResult): void {
  for (const s of ['open', 'sealed', 'homebound'] as const) { assert.equal(r.classes[s].wrong, 0); assert.equal(r.classes[s].named, r.classes[s].lost + r.classes[s].unreadable); }
  assert.equal(r.classes.sealed.kept, r.classes.sealed.acked);
  assert.deepEqual([r.problems, r.misleadingReads, r.doubleHome, r.violations], [[], 0, 0, {}]);
}
test('A1 dies between the receipt and the answer, and is lost', async () => { clean(await runSystem({ topology: 'T1', failpoints: { a1: 'after-witness:40' }, seconds: 0, trouble: (lab) => lab.died('a1') })); });
test('the recovering site dies just before it stores the report', async () => {
  const r = await runSystem({ topology: 'T1', failpoints: { a2: 'recover-before-report' }, seconds: 2 });
  clean(r);
  assert.equal(r.report.body.previousHome, 'a1', 'the second attempt still reports the loss of A1');
  assert.ok(r.restarts >= 1);
});
