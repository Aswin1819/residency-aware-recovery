// A1 is cut off and keeps running. Do two places acknowledge writes, and what comes back when it returns?
import { runStock, type DesignName } from '../src/baselines/stock.ts';
import { runCutOff, type CutOffResult } from '../src/cutoff.ts';
import { series } from './common.ts';

type Result = { doubleHome: number } | CutOffResult;
const jobs = [1, 2, 3].flatMap((i) => [
  ...(['async-abroad', 'second-region', 'second-region-fallback'] as DesignName[]).map((d) => ({ id: `${d}/${i}`, run: async (): Promise<Result> => ({ doubleHome: (await runStock(d, 'cut-off')).doubleHome }) })),
  ...(['T1', 'T2'] as const).map((topology) => ({ id: `${topology}/${i}`, run: (): Promise<Result> => runCutOff({ topology }) })),
]);
await series<Result>('cutoff.json', 'A1 is cut off but alive. doubleHome = acknowledgements by A1 after the first one by the new home.', jobs.filter((j) => j.id.includes(process.argv[2] ?? '')).map((j) => ({ ...j, show: (r: Result) => JSON.stringify(r) })));
process.exit(0);
