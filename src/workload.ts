// Clients. Their journal is kept outside every region and is the truth that reports are checked against.
import { STREAMS, type Stream } from './core/policy.ts';
import type { Ack } from './core/report.ts';
import { sleep } from './infra/proc.ts';

export interface Attempt { stream: Stream; key: string; body: string; sent: number; done: number; result: 'acked' | 'refused' | 'unconfirmed'; why?: string; ack?: Ack; by?: string }
export type Send = (stream: Stream, key: string, body: string) => Promise<{ result: Attempt['result']; why?: string; ack?: Ack; by?: string }>;

let serial = 0;
/** Every body and record key carries a marker the scanner can recognise. */
export function sample(stream: Stream, subject: number, size = 600): { key: string; body: string } {
  return { key: `SUBJ-${stream}-${subject}`, body: `CNRY-${stream}-${++serial} `.padEnd(size, 'lorem ipsum dolor sit amet ') };
}

export class Workload {
  readonly journal: Attempt[] = [];
  private stopping = false;
  private workers: Promise<void>[] = [];
  private readonly send: Send; private readonly subjects: number;
  constructor(send: Send, subjects = 200) { this.send = send; this.subjects = subjects; }
  /** Closed loop: each client waits for its answer, then for a short pause. */
  start(clientsPerClass: number, streams: readonly Stream[] = STREAMS, pauseMs = 20): this {
    for (const s of streams) for (let i = 0; i < clientsPerClass; i++) this.workers.push(this.client(s, pauseMs));
    return this;
  }
  private async client(stream: Stream, pause: number): Promise<void> {
    await sleep(Math.random() * pause);
    while (!this.stopping) {
      const { key, body } = sample(stream, Math.floor(Math.random() * this.subjects)), sent = Date.now(), t = performance.now();
      const r = await this.send(stream, key, body).catch((e: unknown) => ({ result: 'unconfirmed' as const, why: String(e).slice(0, 80) }));
      this.journal.push({ stream, key, body, sent, done: sent + performance.now() - t, ...r });
      await sleep(r.result === 'acked' ? pause : 100);
    }
  }
  async stop(): Promise<void> { this.stopping = true; await Promise.all(this.workers); }
  acked(stream?: Stream): Attempt[] { return this.journal.filter((a) => a.result === 'acked' && (!stream || a.stream === stream)); }
}

export const percentile = (xs: number[], p: number): number => {
  if (xs.length === 0) return NaN;
  const s = xs.toSorted((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]!;
};
