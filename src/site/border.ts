// The border guard. Every record that leaves this site for another passes through `toWire`, which builds the message from
// an allow-list. Nothing else in the site may send a Row.
import { formFor, RULES, type Place, type Stream } from '../core/policy.ts';
import type { Item } from '../core/receipts.ts';
import type { Row } from './store.ts';

export class Forbidden extends Error {}
const b64 = (b: Buffer | null): string | null => b?.toString('base64') ?? null;
const buf = (s: string | null | undefined): Buffer | null => (s == null ? null : Buffer.from(s, 'base64'));

export interface Wire { stream: Stream; seq: number; epoch: number; key?: string | null; body?: string | null; blind?: string | null; kid?: string | null; ct?: string | null; c: string; e: string | null; tag: string | null }

export function toWire(r: Row, from: Place, to: Place): Wire {
  const form = formFor(r.stream, from, to);
  if (form === 'nothing') throw new Forbidden(`${r.stream} may not go from ${from} to ${to}`);
  const base = { stream: r.stream, seq: r.seq, epoch: r.epoch, c: b64(r.c)!, e: b64(r.e), tag: b64(r.tag) };
  if (form === 'ciphertext') {
    if (!r.ct) throw new Forbidden(`${r.stream}/${r.seq} has no encrypted form`);
    return { ...base, kid: r.kid, ct: b64(r.ct) };
  }
  return { ...base, key: r.key, body: r.body, blind: b64(r.blind), kid: r.kid, ct: b64(r.ct) };
}
export const fromWire = (w: Wire): Row => ({
  stream: w.stream, seq: w.seq, epoch: w.epoch, key: w.key ?? null, body: w.body ?? null, blind: buf(w.blind), kid: w.kid ?? null, ct: buf(w.ct),
  c: buf(w.c)!, e: buf(w.e), tag: buf(w.tag),
});

/** What the witness abroad may learn about a write. */
export function toReceipt(r: Row): Item {
  const rule = RULES[r.stream].receipt;
  if (rule === 'none') throw new Forbidden(`${r.stream} may not have a receipt abroad`);
  return [b64(r.c)!, b64(r.e), rule === 'tagged' ? b64(r.tag) : null];
}
