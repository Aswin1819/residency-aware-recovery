// Each safeguard is switched off once, in a situation where it matters. The check must then fail; with it, it must pass.
import { NO_LIMIT } from './core/policy.ts';
import { runCutOff } from './cutoff.ts';
import { bodies, linkFirst, runSystem } from './episode.ts';
import { PORTS } from './infra/ports.ts';
import { sleep } from './infra/proc.ts';
import { post } from './lab.ts';

export interface Ablation { name: string; invariant: string; harm: string; run: (off: boolean) => Promise<number> }
const flag = (off: boolean, f: string): { broken?: string[] } => (off ? { broken: [f] } : {});
const total = (h: Record<string, number>): number => Object.values(h).reduce((a, b) => a + b, 0);

export const ABLATIONS: Ablation[] = [
  { name: 'wait for the receipt before answering', invariant: 'I1', harm: 'acknowledged homebound writes that the report does not name', run: async (off) => {
    const c = (await runSystem({ topology: 'T1', budgets: { receipt: off ? NO_LIMIT : 0 }, trouble: async (lab) => { await lab.net.cut(['a1', 'b1'], ['a1', 'c1']); await sleep(1500); } })).classes.homebound;
    return c.lost - c.named!;
  } },
  { name: 'wait for the copy before answering', invariant: 'I2', harm: 'acknowledged sealed writes lost', run: async (off) =>
    (await runSystem({ topology: 'T1', budgets: { copy: off ? NO_LIMIT : 0 }, trouble: linkFirst })).classes.sealed.lost },
  { name: 'compare every copy with its receipt', invariant: 'I3', harm: 'damaged writes that the report calls kept', run: async (off) => {
    // One row of each class is damaged at A2. The good copy of the open one is in B1 and has to be found there.
    const r = await runSystem({ topology: 'T2', ...flag(off, 'trust-copies'), trouble: async () => {
      for (const s of ['open', 'homebound']) await bodies(PORTS.pg.a2, `UPDATE journal SET body = 'damaged' WHERE stream = '${s}' AND seq = 20 RETURNING body AS v`);
    } });
    if (!off && (r.classes.open.lost !== 0 || r.classes.homebound.lost !== 1 || r.classes.homebound.named !== 1)) throw new Error('the damaged rows were not handled');
    return r.classes.open.wrong + r.classes.homebound.wrong;
  } },
  { name: 'fence at the place that receives copies', invariant: 'I3', harm: 'copies accepted from the old home after the new one has read them', run: async (off) => {
    let accepted = 0;
    await runSystem({ topology: 'T1', ...flag(off, 'no-copy-fence'), seconds: 3, after: async (lab) => {
      // The late request of an old home. Its epoch is old, everything else about it is right.
      for (const stream of ['open', 'sealed'] as const) for (let i = 0; i < 20; i++) {
        const mark = (await lab.status('a2')).lanes[stream]!.marks.b1!, r = await lab.postAs('a1', 'b1', '/copy', { stream, epoch: 1, after: mark, upTo: mark, rows: [] });
        if (r.code === 200 && r.body.stale === undefined) accepted++;
      }
    } });
    return accepted;
  } },
  { name: 'border guard and the constraint abroad', invariant: 'I4', harm: 'forbidden markers seen abroad', run: async (off) => total((await runSystem({ topology: 'T1', ...flag(off, 'no-guard') })).violations) },
  { name: 'only codes and numbers in logs sent abroad', invariant: 'I4', harm: 'forbidden markers seen abroad', run: async (off) => total((await runSystem({ topology: 'T1', ...flag(off, 'raw-logs'), trouble: async (lab) => {
    // A client sends a malformed request, and the site logs what it received.
    for (let i = 0; i < 5; i++) await post(lab.port('a1'), '/write', { stream: 'homebound', key: `SUBJ-homebound-${i}`, body: `CNRY-homebound-${i}\0` });
    await sleep(500);
  } })).violations) },
  { name: 'lease measured on the home\'s own clock', invariant: 'I5', harm: 'acknowledgements by the old home after the new one opened', run: async (off) => (await runCutOff({ topology: 'T1', ...flag(off, 'no-lease-clock') })).doubleHome },
  { name: 'new key stored at the key site before use', invariant: 'I6', harm: 'acknowledged sealed writes that nobody can read', run: async (off) => (await runSystem({ topology: 'T1', ...flag(off, 'key-later'), trouble: async (lab) => {
    await lab.net.cut(['a1', 'a2']);
    const r = await post(lab.port('a1'), '/rotate');
    if ((r.code === 200) !== off) throw new Error(`the key rotation answered ${r.code}`);
    await sleep(2500);
  } })).classes.sealed.unreadable },
  { name: 'key tags of lost writes', invariant: 'I7', harm: 'reads that return an old version as current, or say it never existed', run: async (off) =>
    (await runSystem({ topology: 'T1', budgets: { copy: NO_LIMIT }, ...flag(off, 'no-lost-tags'), trouble: linkFirst })).misleadingReads },
];
