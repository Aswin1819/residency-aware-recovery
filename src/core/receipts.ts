// Receipt batches: a signed hash chain per class, stored with the witness.
import { mayServe, type Place, type Stream } from './policy.ts';
import { checkText, hashText, signText, type Signer } from './seal.ts';

/** [C, E or null, key tag or null], base64 */
export type Item = [string, string | null, string | null];
export interface Batch { stream: Stream; epoch: number; by: string; from: number; items: Item[]; prev: string; hash: string; sig: string }
export const GENESIS = '0'.repeat(64);

const text = (b: Omit<Batch, 'hash' | 'sig'>): string => JSON.stringify([b.stream, b.epoch, b.by, b.from, b.items, b.prev]);

export function makeBatch(s: Signer, b: Omit<Batch, 'hash' | 'sig' | 'by'>): Batch {
  const body = { ...b, by: s.place };
  const hash = hashText(text(body));
  return { ...body, hash, sig: signText(s, hash) };
}

/** Throws unless the batches form one gapless, correctly signed chain that ends at the given head. */
export function checkChain(stream: Stream, batches: Batch[], head: { seq: number; hash: string }, pubs: Record<string, string>): Map<number, Item> {
  const items = new Map<number, Item>();
  let prev = GENESIS, next = 1, epoch = 0;
  for (const b of batches) {
    if (b.stream !== stream || b.from !== next || b.prev !== prev || b.epoch < epoch) throw new Error(`receipt chain of ${stream} is broken at ${next}`);
    if (hashText(text(b)) !== b.hash || !checkText(pubs[b.by] ?? '', b.hash, b.sig)) throw new Error(`receipt batch ${stream}/${b.from} was altered`);
    // The site abroad has a signing key and can reach the witness. That must not let it write history for a class it may not serve.
    if (!mayServe(stream, b.by as Place)) throw new Error(`receipt batch ${stream}/${b.from} was signed by ${b.by}, which may not be home of ${stream}`);
    for (const it of b.items) items.set(next++, it);
    prev = b.hash; epoch = b.epoch;
  }
  if (head.seq !== next - 1 || head.hash !== prev) throw new Error(`receipt chain of ${stream} does not end at its head`);
  return items;
}
