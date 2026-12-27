// One episode of the system: clients write, something breaks, and the outcome is judged from outside.
import pg from 'pg';
import { stateAt, type State } from './core/classify.ts';
import { mayServe, STREAMS, type Stream } from './core/policy.ts';
import { checkReport, type Report } from './core/report.ts';
import { siteSender } from './clients.ts';
import { pgUrl } from './infra/pg.ts';
import { PORTS } from './infra/ports.ts';
import { sleep, until } from './infra/proc.ts';
import { Lab, post, type LabOptions, type Network } from './lab.ts';
import { violations, type Hits } from './net/scanner.ts';
import { percentile, Workload, type Attempt } from './workload.ts';

export type Scenario = 'sudden' | 'link-first' | 'cut-off';
export interface ClassResult {
  /** Writes that the old home acknowledged. Clients stop sending to it at the moment of the loss, in every design. */
  acked: number;
  /** Of those: the exact body is held by the new home / a ciphertext exists that nobody can open / neither. */
  kept: number; unreadable: number; lost: number;
  /** Lost or unreadable writes that the system's own report names. null: the design has no such report. */
  named: number | null;
  /** Writes about which the report says something untrue. */
  wrong: number;
  refused: number; unconfirmed: number;
  p50: number; p99: number;
  /** Milliseconds from the loss to the first acknowledged write at the new home. null: never opened. */
  reopened: number | null;
}
/** Something went wrong after the loss. That is a result about the design and not a spoiled run, so it is never repeated. */
export class CheckFailed extends Error {}
export async function afterLoss<T>(net: Network, work: () => Promise<T>): Promise<T> {
  try {
    const r = await work();
    if (net.died) throw new Error(net.died);
    return r;
  } catch (e) { throw net.died ? new Error(net.died) : e instanceof CheckFailed ? e : new CheckFailed(String(e), { cause: e }); }
}
/** Gives every class that may open some time to do so. A class that stays closed keeps `reopened: null`. */
export const allOpen = async (w: Workload, home: string, streams: readonly Stream[]): Promise<void> => { await until('every class to open', 10_000, async () => streams.every((s) => w.acked(s).some((a) => a.by === home))).catch(() => undefined); };

export interface EpisodeResult { classes: Record<Stream, ClassResult>; violations: Hits; reportMs: number | null; doubleHome: number; restarts: number }

export async function bodies(port: number, sql: string): Promise<string[]> {
  const db = new pg.Client(pgUrl(port));
  await db.connect();
  try { return (await db.query<{ v: string }>(sql)).rows.map((r) => r.v); } finally { await db.end(); }
}

/** Acknowledgements by the old home that come after the first one by the new home. */
export function overlap(w: Workload, newHome: string): number {
  const first = Math.min(...w.acked().filter((a) => a.by === newHome).map((a) => a.done));
  return w.acked().filter((a) => a.by !== newHome && a.done > first).length;
}

export function summarize(stream: Stream, all: Attempt[], cutAt: number, newHome: string, judge: (a: Attempt) => State, say: ((a: Attempt) => State | null) | null): ClassResult {
  const mine = all.filter((a) => a.stream === stream), acked = mine.filter((a) => a.result === 'acked' && a.by !== newHome);
  const before = mine.filter((a) => a.sent < cutAt), lat = acked.filter((a) => a.done < cutAt).map((a) => a.done - a.sent);
  const truth = acked.map((a) => ({ is: judge(a), said: say ? say(a) : null }));
  const bad = truth.filter((t) => t.is !== 'kept'), opened = Math.min(...mine.filter((a) => a.result === 'acked' && a.by === newHome).map((a) => a.done));
  return {
    acked: acked.length, kept: truth.length - bad.length, unreadable: bad.filter((t) => t.is === 'unreadable').length, lost: bad.filter((t) => t.is === 'lost').length,
    named: say ? bad.filter((t) => t.said !== null).length : null, wrong: say ? truth.filter((t) => t.said !== null && t.said !== t.is).length : 0,
    refused: before.filter((a) => a.result === 'refused').length, unconfirmed: before.filter((a) => a.result === 'unconfirmed').length,
    p50: percentile(lat, 0.5), p99: percentile(lat, 0.99), reopened: Number.isFinite(opened) ? opened - cutAt : null,
  };
}

/** Asks the new home for every record of the classes with key tags that it may serve, and compares with what clients know was saved. */
async function readBack(lab: Lab, w: Workload): Promise<Pick<SystemResult, 'misleadingReads' | 'reads'>> {
  const last = new Map<string, Attempt>(), reads: Record<string, number> = {};
  for (const a of w.acked()) if ((a.stream === 'open' || a.stream === 'sealed') && mayServe(a.stream, lab.recoverySite)) { const k = `${a.stream} ${a.key}`, b = last.get(k); if (!b || a.ack!.seq > b.ack!.seq) last.set(k, a); }
  let misleadingReads = 0;
  for (const a of last.values()) {
    const r = await post<{ status: string; seq?: number }>(lab.port(lab.recoverySite), '/read', { stream: a.stream, key: a.key });
    reads[r.body.status] = (reads[r.body.status] ?? 0) + 1;
    // A newer version from a write without an answer is fine. An older one, or none, must be announced.
    if ((r.body.status === 'current' && r.body.seq! < a.ack!.seq) || r.body.status === 'never_written') misleadingReads++;
  }
  return { misleadingReads, reads };
}

/** What really survived, read from the databases and not from the report. */
export async function truth(lab: Lab, epoch: number): Promise<(a: Attempt) => State> {
  const home = lab.recoverySite === 'a2' ? PORTS.pg.a2 : PORTS.pg.b1;
  const readable = new Set(await bodies(home, 'SELECT body AS v FROM journal WHERE body IS NOT NULL'));
  const sealed = new Set(await bodies(PORTS.pg.b1, `SELECT stream || seq AS v FROM journal WHERE ct IS NOT NULL AND epoch < ${epoch}`));
  return (a) => (readable.has(a.body) ? 'kept' : sealed.has(`${a.stream}${a.ack!.seq}`) ? 'unreadable' : 'lost');
}

export interface EpisodeOptions extends LabOptions {
  clients?: number; seconds?: number;
  /** What goes wrong between normal work and the destruction of A1. */
  trouble?: (lab: Lab) => Promise<void>;
  /** Something that happens while the new home is already working. */
  after?: (lab: Lab) => Promise<void>;
}
/** Disasters often start small: the link to the place that holds the copies fails four seconds earlier. */
export const linkFirst = async (lab: Lab): Promise<void> => { await lab.net.cut(['a1', lab.options.topology === 'T2' ? 'a2' : 'b1']); await sleep(4000); };
export interface SystemResult extends EpisodeResult {
  report: Report;
  /** Signed answers that the receipts or the report contradict. */
  problems: string[];
  /** Reads after the recovery that present an older or missing version as if nothing were wrong. */
  misleadingReads: number; reads: Record<string, number>;
}
export async function runSystem(o: EpisodeOptions): Promise<SystemResult> {
  const lab = new Lab(o);
  try {
    await lab.up();
    let port = lab.port('a1');
    const w = new Workload(siteSender(() => port)).start(o.clients ?? 4);
    await sleep((o.seconds ?? 5) * 1000);
    await o.trouble?.(lab);
    await lab.watchKeys().catch(() => undefined);
    const cutAt = Date.now();
    return await afterLoss(lab.net, async () => {
      const gone = lab.destroy('a1');
      port = lab.port(lab.recoverySite);
      const [report] = await Promise.all([lab.waitForReport(), gone]);
      const reportMs = Date.parse(report.body.at) - cutAt;
      await until('writes at the new home', 15_000, async () => w.acked().some((a) => a.by === lab.recoverySite));
      await allOpen(w, lab.recoverySite, STREAMS.filter((s) => mayServe(s, lab.recoverySite)));
      await o.after?.(lab);
      await sleep(1500);
      await w.stop();
      const judge = await truth(lab, report.body.epoch), reading = await readBack(lab, w);
      const say = (a: Attempt): State | null => stateAt(report.body.streams.find((s) => s.stream === a.stream)!.ranges, a.ack!.seq);
      const found = checkReport(report, await lab.receipts(), lab.pubs, w.acked().map((a) => a.ack!));
      return {
        classes: Object.fromEntries(STREAMS.map((s) => [s, summarize(s, w.journal, cutAt, lab.recoverySite, judge, say)])) as Record<Stream, ClassResult>,
        violations: violations(await lab.foreignHits()), reportMs, doubleHome: overlap(w, lab.recoverySite), restarts: lab.restarts, report, ...reading,
        problems: found.filter((f) => f.problem !== 'unnamed').map((f) => `${f.stream}/${f.seq} ${f.problem}`),
      };
    });
  } finally { await lab.down(); }
}
