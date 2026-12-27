// Each safeguard is switched off once, in a situation where it matters. The check must then fail; with it, it must pass.
import { NO_LIMIT } from './core/policy.ts';
import { runCutOff } from './cutoff.ts';
import { linkFirst, runSystem } from './episode.ts';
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
