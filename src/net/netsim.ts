// The simulated network between regions: one process, one listening port per link, with delay and cuts.
// It also scans everything that crosses the border.
import { createServer as createHttp } from 'node:http';
import { connect, createServer, type Socket } from 'node:net';
import { Scanner, type Hits } from './scanner.ts';

export type Region = 'a1' | 'a2' | 'b1' | 'c1';
export interface Link { port: number; to: number; dst: Region; /** 'peer': read the sender from etcd's X-Server-From header */ src: Region | 'peer' }
export interface NetConfig { control: number; links: Link[]; inCountryMs: number; borderMs: number }

const cfg = JSON.parse(process.env.NET_CONFIG ?? '{}') as NetConfig;
const country = (r: Region): string => r[0]!;
const members = new Map<string, Region>();
const cuts = new Set<string>();
const scanner = new Scanner();
const bytes: Record<string, number> = {};
const pipes = new Set<Pipe>();
type End = () => Region;
const key = (a: Region, b: Region): string => [a, b].sort().join('-');

/** One direction of a connection. A cut holds the data back; a healed link delivers it late, as a real network may. */
class Pipe {
  private queue: { due: number; data: Buffer | null }[] = [];
  private timer: NodeJS.Timeout | null = null;
  private tail: Buffer = Buffer.alloc(0);
  private readonly out: Socket; private readonly from: End; private readonly to: End;
  constructor(out: Socket, from: End, to: End) { this.out = out; this.from = from; this.to = to; pipes.add(this); }
  // Looked up on every use: etcd opens connections that live for ever before its member list is known.
  private get src(): Region { return this.from(); }
  private get dst(): Region { return this.to(); }
  push(data: Buffer | null): void {
    const abroad = country(this.src) !== country(this.dst);
    if (data && abroad && country(this.src) === 'a') this.tail = scanner.feed(data, this.tail);
    if (data) bytes[`${this.src}>${this.dst}`] = (bytes[`${this.src}>${this.dst}`] ?? 0) + data.length;
    this.queue.push({ due: performance.now() + (abroad || country(this.src) === 'b' || country(this.src) === 'c' ? cfg.borderMs : cfg.inCountryMs), data });
    this.run();
  }
  run(): void {
    if (this.timer || cuts.has(key(this.src, this.dst))) return;
    const now = performance.now();
    while (this.queue[0] && this.queue[0].due <= now + 0.5) {
      const { data } = this.queue.shift()!;
      if (data) this.out.write(data); else { this.out.end(); pipes.delete(this); }
    }
    if (this.queue[0]) this.timer = setTimeout(() => { this.timer = null; this.run(); }, Math.max(1, this.queue[0].due - now));
  }
  close(): void { pipes.delete(this); if (this.timer) clearTimeout(this.timer); }
}

function join(a: Socket, first: Buffer, src: End, l: Link): void {
  const b = connect(l.to, '127.0.0.1');
  a.setNoDelay(true); b.setNoDelay(true);
  const there = new Pipe(b, src, () => l.dst), back = new Pipe(a, () => l.dst, src);
  const stop = (): void => { there.close(); back.close(); a.destroy(); b.destroy(); };
  if (first.length > 0) there.push(first);
  a.on('data', (d) => there.push(d)).on('end', () => there.push(null)).on('error', stop).on('close', () => there.push(null));
  b.on('data', (d) => back.push(d)).on('end', () => back.push(null)).on('error', stop).on('close', () => back.push(null));
}

for (const l of cfg.links) {
  createServer({ allowHalfOpen: true }, (a) => {
    a.on('error', () => a.destroy());
    if (l.src !== 'peer') { const src = l.src; join(a, Buffer.alloc(0), () => src, l); return; }
    let head = Buffer.alloc(0);
    const read = (d: Buffer): void => {
      head = Buffer.concat([head, d]);
      if (!head.includes('\r\n\r\n')) return;
      a.off('data', read); a.pause();
      const id = /x-server-from: *([0-9a-f]+)/i.exec(head.toString('latin1'))?.[1];
      // Without a known name the sender counts as A1: the strict choice for cuts and for the scanner. Only A1's member forwards
      // such requests, because sites elsewhere talk to the leader directly.
      join(a, head, () => (id ? members.get(id) : undefined) ?? 'a1', l); a.resume();
    };
    a.on('data', read);
  }).listen(l.port, '127.0.0.1');
}

createHttp((req, res) => {
  let body = '';
  req.on('data', (d: Buffer) => { body += d; }).on('end', () => {
    const arg = body ? JSON.parse(body) as Record<string, unknown> : {};
    let out: unknown = { ok: true };
    if (req.url === '/members') for (const [id, r] of Object.entries(arg)) members.set(id, r as Region);
    if (req.url === '/cut') for (const p of arg.pairs as [Region, Region][]) cuts.add(key(...p));
    if (req.url === '/heal') { cuts.clear(); for (const p of pipes) p.run(); }
    if (req.url === '/needle') scanner.add(Buffer.from(arg.b64 as string, 'base64'), arg.name as string);
    if (req.url === '/stats') out = { hits: scanner.hits, bytes } satisfies { hits: Hits; bytes: Record<string, number> };
    res.end(JSON.stringify(out));
  });
}).listen(cfg.control, '127.0.0.1')
  // Tests pause for longer than the default of five seconds between two commands.
  .keepAliveTimeout = 120_000;
