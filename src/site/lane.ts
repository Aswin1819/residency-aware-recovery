// One lane per data class: commit locally, copy, witness, and acknowledge in order.
import { copyPlaces, requirements, RULES, type Budgets, type Place, type Requirement, type Stream, type Topology } from '../core/policy.ts';
import { makeBatch, type Batch } from '../core/receipts.ts';
import { releasable, type Marks } from '../core/release.ts';
import { ackText, type Ack } from '../core/report.ts';
import { cipherHash, commitment, encrypt, keyTag, newBlind, signText, type Signer } from '../core/seal.ts';
import type { Compare, Etcd } from '../infra/etcd.ts';
import { sleep } from '../infra/proc.ts';
import type { Authority } from './authority.ts';
import { toReceipt } from './border.ts';
import { fitting, type Row, type Store } from './store.ts';

export interface Keys { kid: string; dek: Buffer; tagKey: Buffer }
export interface LaneContext {
  place: Place; topology: Topology; budgets: Budgets; store: Store; etcd: Etcd; authority: Authority; signer: Signer;
  keys: () => Keys; ship: (to: Place, stream: Stream, epoch: number, after: number, upTo: number, rows: Row[]) => Promise<{ mark: number } | { stale: number }>;
  failpoint: (name: string) => void;
}
export type WriteResult = { status: 'acked'; ack: Ack } | { status: 'refused' | 'unconfirmed'; why: string };
interface Waiting { row: Row; done: (r: WriteResult) => void }

const BATCH = 100, WAIT_MS = 2000;

export class Lane {
  committed: number;
  readonly marks: Marks = {};
  /** Highest lost sequence number per key tag, so reads can tell that a newer version is gone. */
  readonly lostTags = new Map<string, number>();
  readonly needs: Requirement[];
  private head: { seq: number; hash: string; mod: number };
  private readonly down = new Set<string>();
  private queue: { key: string; body: string; done: (r: WriteResult) => void }[] = [];
  private waiting: Waiting[] = [];
  private wake: (() => void)[] = [];
  private stopped = false;
  readonly stream: Stream; private readonly x: LaneContext;
  /** Fixed for the life of the lane: this site may be home again, with a newer epoch and new lanes, before this one has ended. */
  private readonly epoch: number;
  private readonly guard: Compare[];

  constructor(stream: Stream, x: LaneContext, committed: number, head: { seq: number; hash: string; mod: number }, copies: Partial<Record<Place, number>>) {
    this.stream = stream; this.x = x; this.epoch = x.authority.epoch; this.guard = x.authority.guard(); this.committed = committed; this.head = head;
    this.needs = requirements(stream, x.place, x.topology, x.budgets);
    // After the main region is gone there may be nowhere left to copy to. A class is then kept in one place, and answers say so.
    if (RULES[stream].receipt !== 'none') { this.marks.witness = head.seq; void this.guarded(this.witness()); }
    for (const p of copyPlaces(stream, x.place, x.topology)) { this.marks[p] = copies[p] ?? 0; void this.guarded(this.copy(p)); }
    void this.guarded(this.commit());
    void this.tick();
  }

  private async guarded(work: Promise<void>): Promise<void> {
    try { await work; } catch (e) {
      if (this.stopped) return;
      // Crash-only: after an unexpected database error the safest state is the one recovery builds from disk.
      process.stderr.write(`lane ${this.stream}: ${String(e)}\n`);
      process.exit(70);
    }
  }
  private notify(): void { const w = this.wake; this.wake = []; for (const f of w) f(); this.release(); }
  private changed(): Promise<void> { return new Promise((r) => { this.wake.push(r); setTimeout(r, 500); }); }

  get limit(): number { return releasable(this.committed, this.needs, this.marks); }

  /** A clean refusal happens before anything is stored. */
  refusal(): string | null {
    if (this.stopped || !this.x.authority.valid()) return 'not_home';
    const next = this.committed + this.queue.length + 1;
    for (const n of this.needs) {
      const best = Math.max(...n.anyOf.map((p) => this.marks[p] ?? 0));
      if (next > best + n.lag && n.anyOf.every((p) => this.down.has(p))) return `unreachable:${n.anyOf.join('|')}`;
    }
    return null;
  }

  write(key: string, body: string): Promise<WriteResult> {
    const why = this.refusal();
    if (why) return Promise.resolve({ status: 'refused', why });
    return new Promise((done) => {
      const timer = setTimeout(() => { finish({ status: 'unconfirmed', why: this.refusal() ?? 'timeout' }); }, WAIT_MS);
      let open = true;
      const finish = (r: WriteResult): void => { if (open) { open = false; clearTimeout(timer); done(r); } };
      this.queue.push({ key, body, done: finish });
      this.notify();
    });
  }

  private async commit(): Promise<void> {
    while (!this.stopped) {
      const batch = this.queue.splice(0, BATCH);
      if (batch.length === 0) { await this.changed(); continue; }
      const k = this.x.keys();
      const rows = batch.map(({ key, body }, i): Row => {
        const seq = this.committed + 1 + i, blind = newBlind(), plain = { key, body, blind };
        const sealed = RULES[this.stream].abroad === 'ciphertext';
        const ct = sealed ? encrypt(k.dek, this.stream, seq, k.kid, plain) : null;
        return { stream: this.stream, seq, epoch: this.epoch, key, body, blind, kid: sealed ? k.kid : null, ct,
          c: commitment(this.stream, seq, plain), e: ct && cipherHash(this.stream, seq, k.kid, ct),
          tag: RULES[this.stream].receipt === 'tagged' ? keyTag(k.tagKey, this.stream, key) : null };
      });
      await this.x.store.append(rows, this.epoch);
      this.x.failpoint('after-commit');
      this.waiting.push(...rows.map((row, i) => ({ row, done: batch[i]!.done })));
      this.committed += rows.length;
      this.notify();
    }
  }

  private async pending(after: number): Promise<Row[]> {
    const i = this.waiting.findIndex((w) => w.row.seq === after + 1);
    // Rows that were acknowledged under a budget have left memory; the database still has them.
    return i >= 0 ? this.waiting.slice(i, i + BATCH).map((w) => w.row) : this.x.store.rows(this.stream, after, BATCH);
  }

  private async copy(to: Place): Promise<void> {
    while (!this.stopped) {
      const after = this.marks[to] ?? 0;
      if (after >= this.committed) { await this.changed(); continue; }
      const committed = this.committed, found = await this.pending(after), rows = fitting(found), last = rows.at(-1)?.seq ?? 0;
      // Numbers without a row are writes that a recovery called lost. The copy must be able to pass them.
      const upTo = found.length < BATCH && rows.length === found.length ? Math.max(last, committed) : last;
      try {
        const r = await this.x.ship(to, this.stream, this.epoch, after, upTo, rows);
        if ('stale' in r) { this.x.authority.lose(this.epoch); return; }
        this.marks[to] = r.mark; this.down.delete(to);
        this.x.failpoint('after-copy');
        this.notify();
      } catch { this.down.add(to); await sleep(200); }
    }
  }

  private async witness(): Promise<void> {
    const { etcd, authority, signer } = this.x;
    let uncertain = false;
    while (!this.stopped) {
      if (this.head.seq >= this.committed && !uncertain) { await this.changed(); continue; }
      try {
        if (uncertain) {
          // The last transaction may have been applied although its answer was lost.
          const kv = await etcd.get(`/head/${this.stream}`);
          if (kv && kv.mod !== this.head.mod) {
            const h = JSON.parse(kv.value) as { seq: number; hash: string; epoch: number };
            if (h.epoch !== this.epoch) { authority.lose(this.epoch); return; }
            this.advance({ ...h, mod: kv.mod });
          }
          uncertain = false;
          continue;
        }
        const rows = await this.pending(this.head.seq);
        const b: Batch = makeBatch(signer, { stream: this.stream, epoch: this.epoch, from: this.head.seq + 1, items: rows.map(toReceipt), prev: this.head.hash });
        const seq = rows.at(-1)!.seq;
        const r = await etcd.txn([...this.guard, { key: `/head/${this.stream}`, mod: this.head.mod }], [
          { put: `/receipts/${this.stream}/${String(b.from).padStart(12, '0')}`, value: JSON.stringify(b) },
          { put: `/head/${this.stream}`, value: JSON.stringify({ seq, hash: b.hash, epoch: this.epoch }) },
        ]);
        if (!r.ok) { if (!await etcd.get('/auth').then((a) => a && JSON.parse(a.value).epoch === this.epoch)) { authority.lose(this.epoch); return; } uncertain = true; continue; }
        this.x.failpoint('after-witness');
        this.advance({ seq, hash: b.hash, mod: r.revision });
      } catch { this.down.add('witness'); uncertain = true; await sleep(200); }
    }
  }
  private advance(h: { seq: number; hash: string; mod: number }): void { this.head = h; this.marks.witness = h.seq; this.down.delete('witness'); this.notify(); }
  headNow(): { seq: number; hash: string } { return { seq: this.head.seq, hash: this.head.hash }; }

  /** Acknowledges in order, and only while this site is certainly still home. */
  private release(): void {
    const limit = this.limit;
    while (this.waiting[0] && this.waiting[0].row.seq <= limit) {
      if (this.stopped || !this.x.authority.valid()) return;
      const { row, done } = this.waiting.shift()!;
      const a = { stream: this.stream, seq: row.seq, c: row.c.toString('base64'), epoch: row.epoch, by: this.x.place };
      done({ status: 'acked', ack: { ...a, sig: signText(this.x.signer, ackText(a)) } });
    }
  }
  private async tick(): Promise<void> { while (!this.stopped) { await sleep(500); this.release(); } }

  /** A read may not show a write that could still turn out to be unwitnessed. */
  async readable(seq: number): Promise<boolean> {
    for (const end = performance.now() + WAIT_MS; performance.now() < end; await this.changed()) {
      if (!this.x.authority.valid() || this.stopped) return false;
      if (seq <= this.limit) return true;
    }
    return false;
  }
  /** Waits until everything taken over has a receipt. Throws if this site stops being home meanwhile, so the takeover starts again. */
  async caughtUp(): Promise<void> {
    while (this.marks.witness !== undefined && this.marks.witness < this.committed) {
      if (this.stopped || !this.x.authority.valid()) throw new Error('no longer home while taking over');
      await this.changed();
    }
  }
  stop(): void {
    this.stopped = true;
    for (const w of [...this.queue, ...this.waiting]) w.done({ status: 'unconfirmed', why: 'not_home' });
    this.queue = []; this.waiting = []; this.notify();
  }
}
