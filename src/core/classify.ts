// Decides the state of every receipt from what the survivors actually hold.
import type { Stream } from './policy.ts';
import type { Item } from './receipts.ts';
import { cipherHash, commitment, type Plain } from './seal.ts';

export type State = 'kept' | 'unreadable' | 'lost';
export type Range = [from: number, to: number, state: State];
export interface Copy { plain?: Plain; ct?: Buffer; kid?: string }

export function classify(stream: Stream, seq: number, item: Item, copies: Copy[]): State {
  let best: State = 'lost';
  for (const c of copies) {
    if (c.plain && commitment(stream, seq, c.plain).toString('base64') === item[0]) return 'kept';
    // Reached only when nobody could open it: an opened ciphertext arrives with its plain form.
    if (c.ct && c.kid && item[1] && cipherHash(stream, seq, c.kid, c.ct).toString('base64') === item[1]) best = 'unreadable';
  }
  return best;
}

export function toRanges(states: Iterable<[number, State]>): Range[] {
  const out: Range[] = [];
  for (const [seq, s] of states) {
    const last = out.at(-1);
    if (last && last[1] === seq - 1 && last[2] === s) last[1] = seq;
    else out.push([seq, seq, s]);
  }
  return out;
}
export const stateAt = (ranges: Range[], seq: number): State | null => ranges.find((r) => r[0] <= seq && seq <= r[1])?.[2] ?? null;
export const count = (ranges: Range[], s: State): number => ranges.reduce((n, r) => n + (r[2] === s ? r[1] - r[0] + 1 : 0), 0);
