// Looks for planted markers in any byte stream or file. It knows nothing about how the system encrypts or sends,
// so it is evidence independent of the border guard. It sees raw, base64, hex and UTF-16 text. It does not see
// compressed or otherwise transformed data.
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { RULES, STREAMS, type Stream } from '../core/policy.ts';

export type Kind = 'body' | 'subject' | 'ciphertext' | 'key';
export type Hits = Record<string, number>;
const MARK: Record<Exclude<Kind, 'key'>, (s: Stream) => string> = {
  body: (s) => `CNRY-${s}-`, subject: (s) => `SUBJ-${s}-`, ciphertext: (s) => `SEALED1|${s}|`,
};

/** All forms in which the text may appear, whatever its position inside a base64 stream. */
export function forms(raw: Buffer): Buffer[] {
  const out = [raw, Buffer.from(raw.toString('hex')), Buffer.from(raw.toString('latin1'), 'utf16le')];
  for (let shift = 0; shift < 3; shift++) {
    const b = Buffer.concat([Buffer.alloc(shift), raw]).toString('base64');
    // Drop the characters that depend on the neighbouring bytes.
    const from = Math.ceil((shift * 8) / 6), to = Math.floor(((shift + raw.length) * 8) / 6);
    out.push(Buffer.from(b.slice(from, to)));
  }
  return out;
}

export class Scanner {
  readonly hits: Hits = {};
  private needles: { bytes: Buffer; name: string }[] = [];
  private longest = 0;
  constructor() {
    for (const s of STREAMS) for (const k of ['body', 'subject', 'ciphertext'] as const) this.add(Buffer.from(MARK[k](s)), `${k}:${s}`);
  }
  add(raw: Buffer, name: string): void {
    for (const f of forms(raw)) { this.needles.push({ bytes: f, name }); this.longest = Math.max(this.longest, f.length); }
  }
  /** Returns the tail to pass to the next call, so a marker split over two chunks is still seen, once. */
  feed(chunk: Buffer, tail: Buffer = Buffer.alloc(0)): Buffer {
    const all = Buffer.concat([tail, chunk]);
    for (const n of this.needles) {
      for (let at = all.indexOf(n.bytes); at >= 0; at = all.indexOf(n.bytes, at + 1)) {
        if (at + n.bytes.length > tail.length) this.hits[n.name] = (this.hits[n.name] ?? 0) + 1;
      }
    }
    return Buffer.from(all.subarray(Math.max(0, all.length - this.longest + 1)));
  }
  async directory(dir: string): Promise<number> {
    let files = 0;
    for (const e of await readdir(dir, { recursive: true, withFileTypes: true })) {
      if (!e.isFile()) continue;
      const data = await readFile(join(e.parentPath, e.name)).catch(() => null);
      if (data) { this.feed(data); files++; }
    }
    return files;
  }
}

/** The hits that the policy does not allow outside the country. */
export function violations(hits: Hits): Hits {
  return Object.fromEntries(Object.entries(hits).filter(([name]) => {
    const [kind, s] = name.split(':') as [Kind, Stream];
    if (kind === 'key') return true;
    return kind === 'ciphertext' ? RULES[s].abroad === 'nothing' : RULES[s].abroad !== 'body';
  }));
}
