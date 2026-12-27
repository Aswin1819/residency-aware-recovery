// Every invariant has a check that fails when its safeguard is removed. ABLATION=text runs a part.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ABLATIONS } from '../../src/ablation.ts';

for (const a of ABLATIONS.filter((x) => x.name.includes(process.env.ABLATION ?? ''))) {
  test(`${a.invariant}: ${a.name}`, async () => {
    assert.equal(await a.run(false), 0, `with the safeguard: ${a.harm}`);
    assert.ok(await a.run(true) > 0, `without the safeguard: ${a.harm}`);
  });
}
