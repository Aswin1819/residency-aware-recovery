// Situations that a failure tester found or prepared. The first versions of this project failed in several of them.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stateAt } from '../../src/core/classify.ts';
import { checkReport, type Report } from '../../src/core/report.ts';
import { commitment, newBlind } from '../../src/core/seal.ts';
import { siteSender } from '../../src/clients.ts';
import { bodies, runSystem, truth } from '../../src/episode.ts';
import { PORTS } from '../../src/infra/ports.ts';
import { sleep, until } from '../../src/infra/proc.ts';
import { Lab, post } from '../../src/lab.ts';
import { sample, Workload } from '../../src/workload.ts';

test('the recovering site loses the witness while it takes over, and finishes later', async () => {
  const lab = new Lab({ topology: 'T1' });
  try {
    await lab.up();
    for (let i = 0; i < 5; i++) await post(lab.port('a1'), '/write', { stream: 'open', ...sample('open', i) });
    await lab.destroy('a1');
    // One more copy arrived abroad whose receipt did not. A2 has to write that receipt before it can open the class.
    const receipts = await until('a new leader of the witness', 10_000, () => lab.receipts());
    const seq = receipts.open!.flatMap((b) => b.items).length + 1, plain = { ...sample('open', 9), blind: newBlind() };
    await bodies(PORTS.pg.b1, `INSERT INTO journal (stream, seq, epoch, key, body, blind, c) VALUES ('open', ${seq}, 1, '${plain.key}', '${plain.body}', '\\x${plain.blind.toString('hex')}', '\\x${commitment('open', seq, plain).toString('hex')}')`);
    await until('A2 to have taken the copies', 40_000, async () => (await bodies(PORTS.pg.a2, `SELECT stream AS v FROM marks WHERE stream = 'open'`)).length === 1, 2);
    await lab.net.cut(['a2', 'b1'], ['a2', 'c1']);
    await sleep(6000);
    await lab.net.heal();
    const report = await lab.waitForReport(45_000);
    checkReport(report, await lab.receipts(), lab.pubs, []);
    assert.ok(report.body.epoch > 2, 'the first attempt was given up');
    assert.equal(report.body.streams.find((s) => s.stream === 'open')!.counts.kept, seq);
    await until('A2 to be open', 10_000, async () => (await lab.status('a2')).home);
    for (const stream of ['open', 'sealed', 'homebound', 'silent']) assert.equal((await post(lab.port('a2'), '/write', { stream, key: 'k', body: 'b' })).code, 200, stream);
  } finally { await lab.down(); }
});

test('damaged rows are set aside: they are never served and do not stop the new home', async () => {
  const seen: unknown[] = [];
  const r = await runSystem({ topology: 'T2', seconds: 2, trouble: async (lab) => {
    for (const stream of ['open', 'homebound', 'silent']) await post(lab.port('a1'), '/write', { stream, key: 'once', body: 'as written' });
    await sleep(500);
    await lab.net.cut(['a1', 'a2']);
    await sleep(500);
    // The open row is damaged in both places, and the silent one is the last A2 has: its number has to be free for the next write.
    const damage = (where: string): string => `UPDATE journal SET body = 'damaged' WHERE ${where} RETURNING body AS v`;
    assert.equal((await bodies(PORTS.pg.b1, damage(`stream = 'open' AND key = 'once'`))).length, 1);
    assert.equal((await bodies(PORTS.pg.a2, damage(`key = 'once' OR (stream = 'silent' AND seq = (SELECT max(seq) FROM journal WHERE stream = 'silent'))`))).length, 4);
  }, after: async (lab) => {
    for (const stream of ['open', 'homebound', 'silent']) seen.push((await post(lab.port('a2'), '/read', { stream, key: 'once' })).body);
    assert.equal((await bodies(PORTS.pg.a2, 'SELECT body AS v FROM set_aside')).length, 4, 'kept for a later look');
  } });
  assert.deepEqual(seen.map((s) => (s as { status: string }).status), ['lost', 'unknown', 'unknown']);
  assert.ok(!JSON.stringify(seen).includes('damaged'));
  assert.equal(r.restarts, 0);
  assert.ok(Object.values(r.classes).every((c) => c.reopened !== null && c.wrong === 0));
});

test('T0 with a copy budget: a site without the tag key says that a record may be old or missing', async () => {
  const r = await runSystem({ topology: 'T0', budgets: { copy: 50 }, seconds: 3, trouble: async (lab) => { await lab.net.cut(['a1', 'b1']); await sleep(1500); } });
  assert.ok(r.classes.open.lost > 0 && r.classes.open.lost <= 50, `lost ${r.classes.open.lost}`);
  assert.equal(r.classes.open.named, r.classes.open.lost);
  assert.equal(r.misleadingReads, 0);
});

test('reconcile takes only what the receipts prove, also when it is asked three times at once', async () => {
  const lab = new Lab({ topology: 'T1' });
  try {
    await lab.up();
    let port = lab.port('a1');
    const w = new Workload(siteSender(() => port)).start(3);
    await sleep(3000);
    await lab.net.isolate('a1');
    port = lab.port('a2');
    const first = await lab.waitForReport(), homebound = (r: Report) => r.body.streams.find((s) => s.stream === 'homebound')!;
    await sleep(1000);
    await w.stop();
    const victim = homebound(first).ranges.find((r) => r[2] === 'lost')![0], where = `WHERE stream = 'homebound' AND seq = ${victim}`;
    const [was] = await bodies(PORTS.pg.a1p, `SELECT body AS v FROM journal ${where}`);
    await bodies(PORTS.pg.a1p, `UPDATE journal SET body = 'altered' ${where} RETURNING body AS v`);
    await lab.net.heal();
    const ask = (): Promise<{ code: number; body: Report }> => post<Report>(lab.port('a2'), '/reconcile', { place: 'a1' }, 15_000);
    await until('reconcile to work', 20_000, async () => (await ask()).code === 200, 500);
    const three = await Promise.all([ask(), ask(), ask()]);
    assert.deepEqual(three.map((r) => r.code), [200, 200, 200]);
    assert.equal(new Set(three.map((r) => r.body.body.amends)).size, 3, 'each report amends another one');
    assert.equal(homebound(three[2]!.body).counts.lost, 1);
    assert.equal(stateAt(homebound(three[2]!.body).ranges, victim), 'lost', 'the altered row is refused');
    await bodies(PORTS.pg.a1p, `UPDATE journal SET body = '${was}' ${where} RETURNING body AS v`);
    const last = (await ask()).body, judge = await truth(lab, first.body.epoch);
    assert.equal(homebound(last).counts.lost, 0, 'the true row is accepted');
    for (const a of w.acked().filter((x) => x.by === 'a1' && x.stream !== 'silent')) assert.equal(judge(a), 'kept');
    assert.deepEqual(checkReport(last, await lab.receipts(), lab.pubs, w.acked().map((a) => a.ack!)).filter((f) => f.stream !== 'silent'), []);
  } finally { await lab.down(); }
});
