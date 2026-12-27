// The signed statement made after a loss, and the check anyone can run on it.
import { count, stateAt, type Range, type State } from './classify.ts';
import type { Stream } from './policy.ts';
import { checkChain, type Batch } from './receipts.ts';
import { checkText, hashText, signText, type Signer } from './seal.ts';

export interface StreamReport {
  stream: Stream;
  /** The last receipt. null: this class keeps no receipts. The report is stored abroad, so it says nothing about how many writes there were. */
  head: { seq: number; hash: string } | null;
  ranges: Range[];
  counts: Record<State, number>;
  /** Copies found beyond the last receipt and adopted. Their clients may or may not have had an answer. */
  adopted: number;
  /** At most this many further writes may have been acknowledged without a receipt. null: no limit known. */
  unnamedAtMost: number | null;
  /** Rows a returned old home holds beyond the last receipt. They are counted, never applied by themselves. */
  stranded: number;
  opened: boolean;
  reason?: string;
}
export interface ReportBody {
  epoch: number; previousEpoch: number; home: string; previousHome: string | null; at: string;
  amends: string | null;
  streams: StreamReport[];
  refusals: { what: string; why: string }[];
}
export interface Report { body: ReportBody; hash: string; by: string; sig: string }

export const countsOf = (r: Range[]): Record<State, number> =>
  ({ kept: count(r, 'kept'), unreadable: count(r, 'unreadable'), lost: count(r, 'lost') });

export function signReport(s: Signer, body: ReportBody): Report {
  const hash = hashText(JSON.stringify(body));
  return { body, hash, by: s.place, sig: signText(s, hash) };
}

/** The signed answer a client holds for one acknowledged write. */
export interface Ack { stream: Stream; seq: number; c: string; epoch: number; by: string; sig: string }
export const ackText = (a: Omit<Ack, 'sig'>): string => JSON.stringify(['ack', a.stream, a.seq, a.c, a.epoch, a.by]);

export interface Finding { stream: Stream; seq: number; problem: 'unnamed' | 'contradicts receipt' | 'bad signature' }

/**
 * Checks signatures, that every receipt has exactly one state, and what clients' signed answers say.
 * An 'unnamed' finding is an acknowledged write that the report does not mention.
 */
export function checkReport(r: Report, receipts: Partial<Record<Stream, Batch[]>>, pubs: Record<string, string>, acks: Ack[]): Finding[] {
  if (hashText(JSON.stringify(r.body)) !== r.hash || !checkText(pubs[r.by] ?? '', r.hash, r.sig)) throw new Error('the report was altered');
  const found: Finding[] = [];
  for (const s of r.body.streams) {
    let next = 1;
    for (const [from, to] of s.ranges) {
      if (from !== next || to < from) throw new Error(`the ranges of ${s.stream} have a gap at ${next}`);
      next = to + 1;
    }
    if (JSON.stringify(countsOf(s.ranges)) !== JSON.stringify(s.counts)) throw new Error(`the counts of ${s.stream} are wrong`);
    const items = s.head ? checkChain(s.stream, (receipts[s.stream] ?? []).filter((b) => b.from <= s.head!.seq), s.head, pubs) : null;
    if (s.head && s.head.seq !== next - 1) throw new Error(`the report of ${s.stream} does not cover every receipt`);
    for (const a of acks) {
      if (a.stream !== s.stream || a.epoch > r.body.previousEpoch) continue;
      const { sig, ...rest } = a;
      if (!checkText(pubs[a.by] ?? '', ackText(rest), sig)) found.push({ stream: a.stream, seq: a.seq, problem: 'bad signature' });
      else if (stateAt(s.ranges, a.seq) === null) found.push({ stream: a.stream, seq: a.seq, problem: 'unnamed' });
      else if (items && items.get(a.seq)?.[0] !== a.c) found.push({ stream: a.stream, seq: a.seq, problem: 'contradicts receipt' });
    }
  }
  return found;
}
