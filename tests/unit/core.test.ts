import assert from 'node:assert/strict';
import { createPrivateKey, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { classify, toRanges } from '../../src/core/classify.ts';
import { copyPlaces, formFor, mayServe, NO_LIMIT, requirements, STREAMS, type Place, type Requirement } from '../../src/core/policy.ts';
import { checkChain, GENESIS, makeBatch, type Batch, type Item } from '../../src/core/receipts.ts';
import { releasable, unnamedBound, type Marks } from '../../src/core/release.ts';
import { ackText, checkReport, countsOf, signReport, type Ack, type ReportBody } from '../../src/core/report.ts';
import { cipherHash, commitment, decrypt, encrypt, newBlind, newSigningKey, signText, type Plain, type Signer } from '../../src/core/seal.ts';
import { forms, Scanner, violations } from '../../src/net/scanner.ts';
import { Forbidden, toReceipt, toWire } from '../../src/site/border.ts';
import type { Row } from '../../src/site/store.ts';

const k = newSigningKey(), signer: Signer = { place: 'a1', key: createPrivateKey(k.priv) }, pubs = { a1: k.pub };
const plain = (body = 'CNRY-sealed-1', key = 'SUBJ-sealed-1'): Plain => ({ key, body, blind: newBlind() });

test('every small case: what is acknowledged is never further ahead of a place than its budget', () => {
  let cases = 0;
  for (let committed = 0; committed <= 4; committed++) for (let w = 0; w <= committed; w++) for (let a2 = 0; a2 <= committed; a2++) for (let b1 = 0; b1 <= committed; b1++)
    for (const lagW of [0, 1, 2]) for (const lagC of [0, 1, 2]) for (const anyOf of [['a2'], ['b1'], ['a2', 'b1']] as Place[][]) {
      const needs: Requirement[] = [{ anyOf: ['witness'], lag: lagW }, { anyOf, lag: lagC }], marks: Marks = { witness: w, a2, b1 };
      const r = releasable(committed, needs, marks);
      const best = Math.max(...anyOf.map((p) => marks[p]!));
      assert.ok(r <= committed && r <= w + lagW && r <= best + lagC);
      assert.ok(r === committed || r === w + lagW || r === best + lagC, 'and nothing is held back without need');
      // After a loss only the marks are known. The bound must cover everything that was acknowledged.
      assert.ok(Math.max(0, r - w) <= unnamedBound(w, needs, marks)!);
      cases++;
    }
  assert.ok(cases > 5000);
});
test('without a requirement no bound is claimed', () => {
  assert.equal(unnamedBound(0, [], {}), null);
  assert.deepEqual(requirements('homebound', 'a1', 'T1', { receipt: NO_LIMIT, copy: 0 }), []);
});

test('the policy never sends a body, or a class that must stay, across the border', () => {
  for (const s of STREAMS) {
    assert.equal(formFor(s, 'a1', 'a2'), 'body');
    assert.equal(mayServe(s, 'a2'), true);
    assert.equal(mayServe(s, 'b1'), s === 'open');
    assert.equal(formFor(s, 'a2', 'b1'), { open: 'body', sealed: 'ciphertext', homebound: 'nothing', silent: 'nothing' }[s]);
  }
  for (const t of ['T0', 'T1', 'T2'] as const) for (const s of ['homebound', 'silent'] as const) assert.ok(!copyPlaces(s, 'a1', t).includes('b1'));
});

const row = (stream: Row['stream'], p = plain()): Row => {
  const dek = randomBytes(32), ct = encrypt(dek, stream, 7, 'k1', p);
  return { stream, seq: 7, epoch: 1, ...p, kid: 'k1', ct, c: commitment(stream, 7, p), e: cipherHash(stream, 7, 'k1', ct), tag: randomBytes(16) };
};
test('the border guard sends only allowed fields', () => {
  const w = toWire(row('sealed'), 'a1', 'b1');
  assert.deepEqual(Object.keys(w).sort(), ['c', 'ct', 'e', 'epoch', 'kid', 'seq', 'stream', 'tag']);
  assert.ok(!JSON.stringify(w).includes('CNRY'));
  assert.throws(() => toWire(row('homebound'), 'a1', 'b1'), Forbidden);
  assert.throws(() => toWire(row('silent'), 'a2', 'b1'), Forbidden);
  assert.throws(() => toWire({ ...row('sealed'), ct: null }, 'a1', 'b1'), Forbidden);
  assert.equal(toWire(row('homebound'), 'a1', 'a2').body, 'CNRY-sealed-1');
  assert.equal(toReceipt(row('homebound'))[2], null);
  assert.throws(() => toReceipt(row('silent')), Forbidden);
});

test('encryption is bound to class, position and key', () => {
  const dek = randomBytes(32), p = plain(), ct = encrypt(dek, 'sealed', 3, 'k1', p);
  assert.deepEqual(decrypt(dek, 'sealed', 3, 'k1', ct), p);
  assert.throws(() => decrypt(dek, 'sealed', 4, 'k1', ct));
  assert.throws(() => decrypt(dek, 'sealed', 3, 'k2', ct));
  assert.throws(() => decrypt(randomBytes(32), 'sealed', 3, 'k1', ct));
});
test('equal bodies give different commitments, so a receipt cannot be guessed', () => {
  assert.notDeepEqual(commitment('sealed', 1, plain('yes')), commitment('sealed', 1, plain('yes')));
});

const item = (seq: number, p: Plain, ct?: Buffer): Item => [commitment('sealed', seq, p).toString('base64'), ct ? cipherHash('sealed', seq, 'k1', ct).toString('base64') : null, null];
test('each state needs its own evidence', () => {
  const p = plain(), ct = encrypt(randomBytes(32), 'sealed', 1, 'k1', p), it = item(1, p, ct);
  assert.equal(classify('sealed', 1, it, [{ plain: p }]), 'kept');
  assert.equal(classify('sealed', 1, it, [{ ct, kid: 'k1' }]), 'unreadable');
  assert.equal(classify('sealed', 1, it, []), 'lost');
  assert.equal(classify('sealed', 1, it, [{ plain: { ...p, body: 'changed' } }]), 'lost', 'a changed copy is not a copy');
  assert.equal(classify('sealed', 1, it, [{ ct: Buffer.concat([ct, Buffer.from('x')]), kid: 'k1' }]), 'lost');
  assert.equal(classify('sealed', 2, it, [{ plain: p }]), 'lost', 'nor is a copy of another position');
});

function chain(sizes: number[]): Batch[] {
  let prev = GENESIS, from = 1;
  return sizes.map((n) => { const b = makeBatch(signer, { stream: 'sealed', epoch: 1, from, items: Array.from({ length: n }, (_, i) => item(from + i, plain())), prev }); prev = b.hash; from += n; return b; });
}
test('a receipt chain with any change is refused', () => {
  const c = chain([2, 3, 1]), head = { seq: 6, hash: c[2]!.hash };
  assert.equal(checkChain('sealed', c, head, pubs).size, 6);
  assert.throws(() => checkChain('sealed', [c[0]!, c[2]!], head, pubs), /broken/);
  assert.throws(() => checkChain('sealed', c.slice(0, 2), head, pubs), /does not end/);
  const edited = structuredClone(c); edited[1]!.items[0]![0] = 'AAAA';
  assert.throws(() => checkChain('sealed', edited, head, pubs), /altered/);
  assert.throws(() => checkChain('sealed', c, head, { a1: newSigningKey().pub }), /altered/);
  const abroad = newSigningKey(), b = makeBatch({ place: 'b1', key: createPrivateKey(abroad.priv) }, { stream: 'sealed', epoch: 1, from: 1, items: [['AAAA', null, null]], prev: GENESIS });
  assert.throws(() => checkChain('sealed', [b], { seq: 1, hash: b.hash }, { ...pubs, b1: abroad.pub }), /may not be home/);
});

test('the report check finds unnamed, contradicted and forged claims', () => {
  const c = chain([3]), ranges = toRanges([[1, 'kept'], [2, 'lost'], [3, 'lost']]);
  assert.deepEqual(ranges, [[1, 1, 'kept'], [2, 3, 'lost']]);
  const body: ReportBody = { epoch: 2, previousEpoch: 1, home: 'a2', previousHome: 'a1', at: '', amends: null, refusals: [],
    streams: [{ stream: 'sealed', head: { seq: 3, hash: c[0]!.hash }, ranges, counts: countsOf(ranges), adopted: 0, unnamedAtMost: 0, stranded: 0, opened: true }] };
  const ack = (seq: number, cc: string): Ack => { const a = { stream: 'sealed' as const, seq, c: cc, epoch: 1, by: 'a1' }; return { ...a, sig: signText(signer, ackText(a)) }; };
  const good = ack(2, c[0]!.items[1]![0]), r = signReport(signer, body);
  assert.deepEqual(checkReport(r, { sealed: c }, pubs, [good]), []);
  assert.equal(checkReport(r, { sealed: c }, pubs, [ack(4, 'x')])[0]!.problem, 'unnamed');
  assert.equal(checkReport(r, { sealed: c }, pubs, [ack(2, 'x')])[0]!.problem, 'contradicts receipt');
  assert.equal(checkReport(r, { sealed: c }, pubs, [{ ...good, seq: 1 }])[0]!.problem, 'bad signature');
  assert.throws(() => checkReport({ ...r, body: { ...body, epoch: 3 } }, { sealed: c }, pubs, []), /altered/);
  const gap = signReport(signer, { ...body, streams: [{ ...body.streams[0]!, ranges: [[1, 1, 'kept'], [3, 3, 'lost']] }] });
  assert.throws(() => checkReport(gap, { sealed: c }, pubs, []), /gap/);
});

test('the scanner finds a marker in every encoding, at every offset, and across chunks', () => {
  const secret = Buffer.from('CNRY-homebound-42 text');
  for (let pad = 0; pad < 4; pad++) {
    const raw = Buffer.concat([randomBytes(pad), secret, randomBytes(9)]);
    for (const [name, data] of Object.entries({ raw, base64: Buffer.from(raw.toString('base64')), hex: Buffer.from(raw.toString('hex')) })) {
      for (const cut of [0, 5, 9, 17]) {
        const s = new Scanner();
        s.feed(data.subarray(cut), s.feed(data.subarray(0, cut)));
        assert.equal(s.hits['body:homebound'], 1, `${name} pad ${pad} cut ${cut}`);
      }
    }
  }
  const s = new Scanner(); s.feed(Buffer.from('CNRY-homebound-42', 'utf16le'));
  assert.equal(s.hits['body:homebound'], 1);
  assert.equal(forms(Buffer.from('abc')).length, 6);
});
test('the scanner result is judged by the policy', () => {
  assert.deepEqual(violations({ 'body:open': 3, 'ciphertext:sealed': 2 }), {});
  assert.deepEqual(Object.keys(violations({ 'body:sealed': 1, 'ciphertext:homebound': 1, 'subject:silent': 1, 'key:k1': 1 })).length, 4);
});
