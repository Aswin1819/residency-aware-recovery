// Becoming home: at the first start, after a restart, and after another region is gone. All three run the same steps.
import { classify, toRanges, type Copy, type State } from '../core/classify.ts';
import { mayServe, RULES, STREAMS, type Place, type Requirement, type Stream } from '../core/policy.ts';
import { checkChain, GENESIS, type Batch, type Item } from '../core/receipts.ts';
import { unnamedBound } from '../core/release.ts';
import { countsOf, signReport, type Report, type ReportBody, type StreamReport } from '../core/report.ts';
import { commitment, decrypt, type Plain } from '../core/seal.ts';
import type { Etcd } from '../infra/etcd.ts';
import type { Pending } from './authority.ts';
import { Lane, type LaneContext } from './lane.ts';
import type { Row } from './store.ts';

export interface Peers {
  fence(p: Place, epoch: number): Promise<Partial<Record<Stream, number>>>;
  copies(p: Place, stream: Stream, after: number, limit: number): Promise<Row[]>;
}
export interface RecoverContext extends LaneContext { broken: Set<string>; peers: Peers; pubs: Record<string, string>; deks: Map<string, Buffer>; copyPlaces: Place[]; oldNeeds: (stream: Stream) => Requirement[]; log: (code: string, n?: Record<string, number>, detail?: string, local?: boolean) => void }

export async function readReceipts(etcd: Etcd, stream: Stream, pubs: Record<string, string>): Promise<{ items: Map<number, Item>; head: { seq: number; hash: string; mod: number } }> {
  const kv = await etcd.get(`/head/${stream}`);
  const listed = (await etcd.list(`/receipts/${stream}/`)).map((k) => JSON.parse(k.value) as Batch);
  const head = kv ? { ...(JSON.parse(kv.value) as { seq: number; hash: string }), mod: kv.mod } : { seq: 0, hash: GENESIS, mod: 0 };
  // The home may be adding receipts at this moment. What came after the head was read is not part of this answer.
  return { items: checkChain(stream, listed.filter((b) => b.from <= head.seq), head, pubs), head };
}

/** The readable form of a copy, or null if no key held here opens it. */
export function open(r: Row, deks: Map<string, Buffer>): Plain | null {
  if (r.key !== null && r.body !== null && r.blind) return { key: r.key, body: r.body, blind: r.blind };
  const dek = r.kid && r.ct ? deks.get(r.kid) : undefined;
  if (!dek) return null;
  try { return decrypt(dek, r.stream, r.seq, r.kid!, r.ct!); } catch { return null; }
}
/** Does the readable form match the commitment stored next to it? */
const intact = (r: Row, plain: Plain): boolean => commitment(r.stream, r.seq, plain).equals(r.c);
const asCopy = (r: Row, plain: Plain | null): Copy => ({ ...(plain ? { plain } : {}), ...(r.ct ? { ct: r.ct } : {}), ...(r.kid ? { kid: r.kid } : {}) });

export async function allRows(page: (after: number) => Promise<Row[]>): Promise<Map<number, Row>> {
  const out = new Map<number, Row>();
  for (let after = 0; ;) {
    const rows = await page(after);
    if (rows.length === 0) return out;
    for (const r of rows) out.set(r.seq, r);
    after = rows.at(-1)!.seq;
  }
}

export async function becomeHome(x: RecoverContext, pending: Pending | null): Promise<{ lanes: Map<Stream, Lane>; report: Report | null }> {
  const { store, etcd, authority, place } = x;
  x.failpoint('recover-epoch');
  await store.fence(authority.epoch);
  // From here on the old home can add neither receipts nor copies, so what is read next is final.
  const marks: Partial<Record<Place, Partial<Record<Stream, number>>>> = {};
  for (const p of x.copyPlaces) {
    try { marks[p] = await x.peers.fence(p, authority.epoch); } catch (e) { if (pending) throw e; }
  }
  x.failpoint('recover-fence');
  const lanes = new Map<Stream, Lane>(), streams: StreamReport[] = [], refusals: ReportBody['refusals'] = [];
  await Promise.all(STREAMS.map(async (stream) => {
    const receipted = RULES[stream].receipt !== 'none';
    const { items, head } = receipted ? await readReceipts(etcd, stream, x.pubs) : { items: new Map<number, Item>(), head: { seq: 0, hash: GENESIS, mod: 0 } };
    const held = await allRows((after) => store.rows(stream, after, 1000));
    const mine = await store.marks();
    const stateOf = (seq: number, r: Row | undefined): State => {
      if (r && x.broken.has('trust-copies')) return open(r, x.deks) ? 'kept' : 'unreadable';
      return classify(stream, seq, items.get(seq)!, r ? [asCopy(r, open(r, x.deks))] : []);
    };
    let missing = false;
    for (let s = 1; s <= head.seq && !missing; s++) missing = stateOf(s, held.get(s)) !== 'kept';
    if (pending || missing) {
      for (const p of x.copyPlaces) {
        if (RULES[stream].abroad === 'nothing') continue;
        for (const [seq, r] of await allRows((after) => x.peers.copies(p, stream, after, 500))) {
          // A damaged row here must not hide a good one there.
          if (!held.has(seq) || (seq <= head.seq && stateOf(seq, held.get(seq)) !== 'kept' && stateOf(seq, r) !== 'lost')) held.set(seq, r);
        }
      }
    }
    const good: Row[] = [], states: [number, State][] = [], lost = new Map<string, number>();
    let end = head.seq;
    const accept = (r: Row, plain: Plain): void => { good.push({ ...r, key: plain.key, body: plain.body, blind: plain.blind }); };
    for (let seq = 1; seq <= head.seq; seq++) {
      const r = held.get(seq), item = items.get(seq)!, state = stateOf(seq, r);
      if (state === 'kept') accept(r!, open(r!, x.deks)!);
      else if (item[2]) lost.set(item[2], seq);
      states.push([seq, state]);
    }
    // Copies beyond the last receipt: their clients may have had no answer, but the data is good, so it is adopted.
    const serve = mayServe(stream, place);
    if (serve) {
      const beyond = [...held.keys()].filter((s) => s > head.seq).sort((a, b) => a - b);
      for (const seq of beyond) {
        const r = held.get(seq)!, opened = open(r, x.deks), plain = opened && intact(r, opened) ? opened : null;
        if (receipted && (seq !== end + 1 || !plain)) break;
        if (plain) { accept(r, plain); states.push([seq, 'kept']); end = seq; }
      }
    }
    const adopted = receipted ? end - head.seq : 0;
    if (serve) {
      // What was not accepted must not be served, and its number must be free for the next write. A right ciphertext without its key stays.
      const accepted = new Set(good.map((r) => r.seq)), locked = new Set(states.filter((s) => s[1] === 'unreadable').map((s) => s[0]));
      await store.setAside(stream, [...held.keys()].filter((s) => !accepted.has(s) && !locked.has(s)));
      await store.adopt(good);
      if (end > 0) await store.setMark(stream, end);
      const lane = new Lane(stream, x, end, head, Object.fromEntries(x.copyPlaces.map((p) => [p, marks[p]?.[stream] ?? 0])));
      if (!x.broken.has('no-lost-tags')) for (const [tag, seq] of lost) lane.lostTags.set(tag, seq);
      await lane.caughtUp();
      lanes.set(stream, lane);
    } else {
      refusals.push({ what: `open ${stream} at ${place}`, why: 'the policy does not allow its bodies outside the country' });
    }
    if (pending) {
      const old = x.oldNeeds(stream), reached = Object.fromEntries([['witness', head.seq], [place, mine[stream] ?? 0], ...x.copyPlaces.map((p) => [p, marks[p]?.[stream] ?? 0])]);
      // The report is stored abroad. About a class without receipts it says only that nothing can be said.
      const bound = receipted ? unnamedBound(end, old, reached) : null, ranges = receipted ? toRanges(states) : [], lane = lanes.get(stream);
      streams.push({
        stream, head: receipted ? (lane?.headNow() ?? { seq: head.seq, hash: head.hash }) : null, ranges, counts: countsOf(ranges), adopted,
        unnamedAtMost: bound, stranded: 0, opened: serve,
      });
    }
    x.log('stream-ready', { index: STREAMS.indexOf(stream), kept: good.length, receipts: head.seq }, '', !receipted);
    x.failpoint(`recover-${stream}`);
  }));
  streams.sort((a, b) => STREAMS.indexOf(a.stream) - STREAMS.indexOf(b.stream));
  let report: Report | null = null;
  if (pending) {
    report = signReport(x.signer, {
      epoch: authority.epoch, previousEpoch: pending.previousEpoch, home: place, previousHome: pending.previousHome, at: new Date().toISOString(), amends: null, streams, refusals,
    });
    x.failpoint('recover-before-report');
    await storeReport(x, report, true);
    x.failpoint('recover-after-report');
  }
  return { lanes, report };
}

export async function storeReport(x: RecoverContext, report: Report, first: boolean): Promise<void> {
  const r = await x.etcd.txn(x.authority.guard(), [
    { put: `/report/${String(report.body.epoch).padStart(6, '0')}/${report.hash}`, value: JSON.stringify(report) },
    { put: '/report-latest', value: JSON.stringify(report) }, ...(first ? [{ del: '/pending' }] : []),
  ]);
  if (!r.ok) throw new Error('no longer home, the report was not stored');
}

/** A region that was only cut off has returned. Take back what the report called lost, after checking it against the receipts. */
export async function reconcile(x: RecoverContext, lanes: Map<Stream, Lane>, before: Report, from: Place): Promise<Report> {
  const streams: StreamReport[] = [];
  for (const s of before.body.streams) {
    const lane = lanes.get(s.stream);
    if (!lane || !s.head) { streams.push(s); continue; }
    const { items } = await readReceipts(x.etcd, s.stream, x.pubs);
    const theirs = await allRows((after) => x.peers.copies(from, s.stream, after, 500));
    const states: [number, State][] = [], good: Row[] = [];
    let stranded = 0;
    for (const [a, b, was] of s.ranges) for (let seq = a; seq <= b; seq++) {
      const r = theirs.get(seq), plain = was !== 'kept' && r ? open(r, x.deks) : null;
      const now = was !== 'kept' && r ? classify(s.stream, seq, items.get(seq)!, [asCopy(r, plain)]) : was;
      if (now === 'kept' && was !== 'kept') good.push({ ...r!, ...plain! });
      states.push([seq, now === 'lost' ? was : now]);
    }
    for (const [seq, r] of theirs) if (seq > s.head.seq && r.epoch <= before.body.previousEpoch) stranded++;
    await x.store.adopt(good);
    const ranges = toRanges(states);
    lane.lostTags.clear();
    for (const [seq, state] of states) { const tag = items.get(seq)![2]; if (state !== 'kept' && tag) lane.lostTags.set(tag, seq); }
    streams.push({ ...s, ranges, counts: countsOf(ranges), stranded });
  }
  const report = signReport(x.signer, { ...before.body, at: new Date().toISOString(), amends: before.hash, streams });
  await storeReport(x, report, false);
  return report;
}
