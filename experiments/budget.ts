// What a lag budget for receipts buys, and what it costs when the witness is unreachable before the loss.
import { NO_LIMIT } from '../src/core/policy.ts';
import { runSystem } from '../src/episode.ts';
import { sleep } from '../src/infra/proc.ts';
import { series } from './common.ts';

export interface BudgetResult { p50: number; p99: number; acked: number; refused: number; unnamed: number; stated: number | null }
const jobs = [1, 2, 3].flatMap((i) => (['sudden', 'witness-first'] as const).flatMap((scenario) => [0, 20, 100, NO_LIMIT].map((budget) => ({
  id: `${scenario}/${budget === NO_LIMIT ? 'none' : budget}/${i}`,
  run: async (): Promise<BudgetResult> => {
    const r = await runSystem({ topology: 'T1', budgets: { receipt: budget }, ...(scenario === 'sudden' ? {} : { trouble: async (lab) => { await lab.net.cut(['a1', 'b1'], ['a1', 'c1']); await sleep(2000); } }) });
    const c = r.classes.homebound;
    return { p50: c.p50, p99: c.p99, acked: c.acked, refused: c.refused, unnamed: c.lost - c.named!, stated: r.report.body.streams.find((s) => s.stream === 'homebound')!.unnamedAtMost };
  },
  show: (r: BudgetResult): string => JSON.stringify(r),
}))));
await series('budget.json', 'Class homebound in T1. budget = how many writes may be acknowledged before their receipt is abroad.', jobs.filter((j) => j.id.includes(process.argv[2] ?? '')));
process.exit(0);
