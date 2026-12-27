// The same writes and the same loss for every design. usage: node experiments/compare.ts [part of an id] [runs]
import { DESIGNS, runStock, type DesignName } from '../src/baselines/stock.ts';
import { STREAMS } from '../src/core/policy.ts';
import { linkFirst, runSystem, type EpisodeResult, type Scenario } from '../src/episode.ts';
import { series } from './common.ts';

const only = process.argv[2] ?? '', runs = Number(process.argv[3] ?? 3);
const show = (r: EpisodeResult): string => `${STREAMS.map((s) => { const c = r.classes[s]; return `${s} ${c.kept}/${c.acked} kept, ${c.unreadable} unread., ${c.lost} lost, named ${c.named}, wrong ${c.wrong}, open ${c.reopened?.toFixed(0) ?? '-'}, p50 ${c.p50.toFixed(0)}, ref ${c.refused}`; }).join(' | ')} | abroad ${JSON.stringify(r.violations)}`;
const jobs: { id: string; run: () => Promise<EpisodeResult>; show: typeof show }[] = [];
// Runs are interleaved, so a slow phase of the machine does not hit only one design.
for (let i = 1; i <= runs; i++) {
  for (const scenario of ['sudden', 'link-first'] as Scenario[]) {
    for (const d of Object.keys(DESIGNS) as DesignName[]) if (scenario === 'sudden' || DESIGNS[d].standby) jobs.push({ id: `${scenario}/${d}/${i}`, run: () => runStock(d, scenario), show });
    for (const topology of ['T0', 'T1', 'T2'] as const) jobs.push({ id: `${scenario}/${topology}/${i}`, run: async () => { const { report: _r, ...rest } = await runSystem({ topology, ...(scenario === 'link-first' ? { trouble: linkFirst } : {}) }); return rest; }, show });
  }
}
await series('compare.json', 'One region is destroyed while clients write. See README for the meaning of each field.', jobs.filter((j) => j.id.includes(only)));
process.exit(0);
