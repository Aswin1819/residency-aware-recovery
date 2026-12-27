import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runCutOff } from '../../src/cutoff.ts';

test('a home that was cut off stops, and what it brings back is checked and accepted', async () => {
  const r = await runCutOff({ topology: 'T1' });
  assert.equal(r.doubleHome, 0);
  assert.ok(r.oldHomeRefuses);
  assert.ok(r.first.homebound!.lost > 0, 'lost at first');
  assert.equal(r.amended.homebound!.lost, 0, 'and found again');
  assert.equal(r.stillMissing.homebound, 0);
  assert.equal(r.stillMissing.sealed, 0);
  assert.equal(r.problems, 0);
});
test('a home that lost only its witness cannot send copies either', async () => {
  const r = await runCutOff({ topology: 'T1' }, 'witness');
  assert.equal(r.doubleHome, 0);
  assert.equal(r.problems, 0);
});
