// A1 is cut off but keeps running, another home opens, and later A1 comes back.
import { siteSender } from './clients.ts';
import { afterLoss, overlap, truth } from './episode.ts';
import { sleep, until } from './infra/proc.ts';
import { Lab, post, type LabOptions } from './lab.ts';
import { checkReport, type Report } from './core/report.ts';
import { STREAMS } from './core/policy.ts';
import { Workload } from './workload.ts';

export interface CutOffResult {
  /** Acknowledgements by A1 after the first one by the new home. */
  doubleHome: number;
  first: Record<string, { kept: number; unreadable: number; lost: number }>;
  amended: Record<string, { kept: number; unreadable: number; lost: number; stranded: number }>;
  /** Acknowledged writes of A1 that are missing at the new home after A1 returned. */
  stillMissing: Record<string, number>;
  oldHomeRefuses: boolean; problems: number;
}
export async function runCutOff(o: LabOptions, how: 'network' | 'witness' = 'network'): Promise<CutOffResult> {
  const lab = new Lab(o);
  try {
    await lab.up();
    let port = lab.port('a1');
    const w = new Workload(siteSender(() => port)).start(3), inside = new Workload(siteSender(() => lab.port('a1'))).start(1);
    await sleep(4000);
    if (how === 'network') await lab.net.isolate('a1'); else await lab.killWitness('a1');
    port = lab.port(lab.recoverySite);
    return await afterLoss(lab.net, async () => {
      const first = await lab.waitForReport();
      await until('writes at the new home', 15_000, async () => w.acked().some((a) => a.by === lab.recoverySite));
      await sleep(2500);
      await lab.net.heal();
      await sleep(1000);
      const refused = await post<{ status: string }>(lab.port('a1'), '/write', { stream: 'silent', key: 'x', body: 'x' });
      // An operator would press the button again: the witness elects a new leader when A1 returns, and that may interrupt the first try.
      const amended = await until('the amended report', 30_000, async () => { const r = await post<Report>(lab.port(lab.recoverySite), '/reconcile', { place: 'a1' }, 15_000); return r.code === 200 && r.body; }, 500);
      await Promise.all([w.stop(), inside.stop()]);
      w.journal.push(...inside.journal);
      const judge = await truth(lab, first.body.epoch), old = w.acked().filter((a) => a.by === 'a1');
      const pick = (r: Report): CutOffResult['amended'] => Object.fromEntries(r.body.streams.map((s) => [s.stream, { ...s.counts, stranded: s.stranded }]));
      return {
        doubleHome: overlap(w, lab.recoverySite), first: Object.fromEntries(first.body.streams.map((s) => [s.stream, s.counts])), amended: pick(amended),
        stillMissing: Object.fromEntries(STREAMS.map((s) => [s, old.filter((a) => a.stream === s && judge(a) !== 'kept').length])),
        oldHomeRefuses: refused.code === 503, problems: checkReport(amended, await lab.receipts(), lab.pubs, w.acked().map((a) => a.ack!)).filter((f) => f.stream !== 'silent').length,
      };
    });
  } finally { await lab.down(); }
}
