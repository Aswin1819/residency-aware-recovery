// Rules that must hold while everything works.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { bodies } from '../../src/episode.ts';
import { PORTS } from '../../src/infra/ports.ts';
import { until } from '../../src/infra/proc.ts';
import { Lab, post } from '../../src/lab.ts';
import { violations } from '../../src/net/scanner.ts';
import { sample } from '../../src/workload.ts';

const lab = new Lab({ topology: 'T2', automatic: false });
before(() => lab.up());
after(() => lab.down());
const write = (stream: string, key: string, body: string): Promise<{ code: number; body: { status: string; why?: string; ack?: { seq: number } } }> => post(lab.port('a1'), '/write', { stream, key, body });
const s1 = sample('sealed', 1), h1 = sample('homebound', 1);

test('a write can be read, a newer version replaces it, and an unknown record is reported as never written', async () => {
  assert.equal((await write('sealed', s1.key, 'old')).code, 200);
  assert.equal((await write('sealed', s1.key, s1.body)).code, 200);
  assert.deepEqual((await post<{ status: string; body: string }>(lab.port('a1'), '/read', { stream: 'sealed', key: s1.key })).body, { status: 'current', seq: 2, body: s1.body });
  assert.equal((await post(lab.port('a1'), '/read', { stream: 'sealed', key: 'nobody' })).code, 404);
});
test('a site that is not home refuses reads and writes', async () => {
  for (const p of ['a2', 'b1'] as const) {
    assert.equal((await post(lab.port(p), '/write', { stream: 'open', key: 'k', body: 'b' })).code, 503);
    assert.equal((await post(lab.port(p), '/read', { stream: 'open', key: 'k' })).code, 503);
  }
});
test('malformed writes are refused and do not stop the site', async () => {
  for (const bad of [{ stream: 'nope', key: 'k', body: 'b' }, { stream: 'open', key: 5, body: 'b' }, { stream: 'open', key: 'k', body: 'a\0b' }, {}]) assert.equal((await post(lab.port('a1'), '/write', bad)).code, 400);
  assert.equal((await write('open', 'k', 'b')).code, 200);
  assert.equal(lab.restarts, 0);
});
test('backups follow the same rules as copies', async () => {
  await write('homebound', h1.key, h1.body);
  assert.deepEqual((await post(lab.port('a1'), '/backup', { stream: 'homebound', to: 'b1' })).body, { status: 'refused', why: 'policy' });
  assert.equal((await post(lab.port('a1'), '/backup', { stream: 'sealed', to: 'b1' })).code, 200);
  assert.equal((await post(lab.port('a1'), '/backup', { stream: 'homebound', to: 'a2' })).code, 200);
});
test('only a known site can ask for copies, and nobody can ask in the name of another', async () => {
  for (const from of ['a2', 'b1', 'c1']) assert.equal((await post(lab.port('a1'), '/copies', { from, stream: 'homebound', after: 0, limit: 10 })).code, 401);
  assert.equal((await post(lab.port('b1'), '/fence', { from: 'a2', epoch: 99 })).code, 401);
});
test('a signed request counts only at the site it was sent to', async () => {
  // What B1 could do with a request that A2 once sent it: pass it on to A1, which would answer A2 with plain bodies.
  const ask = { stream: 'sealed', after: 0, limit: 10 };
  assert.equal((await lab.postAs('a2', 'a1', '/copies', ask)).code, 200);
  assert.equal((await lab.postAs('a2', 'a1', '/copies', ask, 'b1')).code, 401);
});
test('the site abroad can neither fence a site at home nor find out how many rows a class has', async () => {
  assert.equal((await lab.postAs('b1', 'a1', '/fence', { epoch: 1 })).code, 403);
  for (const after of [0, 1_000_000]) for (const stream of ['homebound', 'silent']) assert.equal((await lab.postAs('b1', 'a1', '/copies', { stream, after, limit: 1 })).code, 403);
});
test('a site abroad writes nothing of a forbidden request to its log', async () => {
  for (const body of [`${h1.body}\0`, 'CNRY-homebound-'.repeat(10_000)]) assert.equal((await post(lab.port('b1'), '/write', { stream: 'homebound', key: h1.key, body })).code, 400);
});
test('many large writes still reach every place', async () => {
  const big = await Promise.all(Array.from({ length: 60 }, (_, i) => write('sealed', `big-${i}`, sample('sealed', i, 90_000).body)));
  // Clients wait two seconds. Those served last may be told "unconfirmed", but nothing may be refused or get stuck.
  assert.ok(big.every((r) => r.code === 200 || r.code === 504));
  await until('every copy to arrive', 15_000, async () => { const l = (await lab.status('a1')).lanes.sealed!; return Object.values(l.marks).every((m) => m === l.committed); });
  assert.equal((await write('sealed', 'after', 'x')).code, 200);
});
test('the database abroad rejects a readable row and any key', async () => {
  await assert.rejects(bodies(PORTS.pg.b1, `INSERT INTO journal (stream, seq, epoch, key, body, blind, ct, c) VALUES ('sealed', 999, 1, 'k', 'b', 'x', 'x', 'x')`), /abroad/);
  await assert.rejects(bodies(PORTS.pg.b1, `INSERT INTO journal (stream, seq, epoch, c) VALUES ('homebound', 999, 1, 'x')`), /abroad/);
  await assert.rejects(bodies(PORTS.pg.b1, `INSERT INTO keys VALUES ('k', 'x')`), /keys may not/);
});
test('after all of this the scanner finds nothing forbidden abroad, but does find what is allowed', async () => {
  const hits = await lab.foreignHits();
  assert.deepEqual(violations(hits), {});
  assert.ok(hits['ciphertext:sealed']! > 0);
});
test('when the second region is cut off, homebound is refused with a reason and sealed goes on', async () => {
  await lab.net.cut(['a1', 'a2']);
  let r = await write('homebound', h1.key, 'x');
  for (let i = 0; i < 5 && r.code === 504; i++) r = await write('homebound', h1.key, 'x');
  assert.deepEqual([r.code, r.body.why], [503, 'unreachable:a2']);
  assert.equal((await write('sealed', s1.key, 'x')).code, 200);
  await lab.net.heal();
});
