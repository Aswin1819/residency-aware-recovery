// Kill a process at each named step of a write or of a recovery, and lose the region right then or after a restart.
import { STREAMS } from '../src/core/policy.ts';
import { afterLoss, runSystem, type EpisodeOptions, type SystemResult } from '../src/episode.ts';
import { sleep, until } from '../src/infra/proc.ts';
import { series } from './common.ts';

export interface CrashResult { acked: number; unnamed: number; wrong: number; problems: number; misleadingReads: number; doubleHome: number; violations: number; restarts: number; sealedLost: number;
  /** Classes that never took writes again. */
  notReopened: number }
/** `silent` has no receipts, so what is missing there cannot be named by design. */
export const digest = (r: SystemResult): CrashResult => {
  const named = STREAMS.filter((s) => s !== 'silent').map((s) => r.classes[s]);
  return { acked: named.reduce((n, c) => n + c.acked, 0), unnamed: named.reduce((n, c) => n + c.lost + c.unreadable - c.named!, 0), wrong: named.reduce((n, c) => n + c.wrong, 0), problems: r.problems.length,
    misleadingReads: r.misleadingReads, doubleHome: r.doubleHome, violations: Object.keys(r.violations).length, restarts: r.restarts, sealedLost: r.classes.sealed.lost + r.classes.sealed.unreadable, notReopened: STREAMS.filter((s) => r.classes[s].reopened === null).length };
};
const cases: [string, Omit<EpisodeOptions, 'topology'>][] = [
  ...['after-commit', 'after-copy', 'after-witness'].flatMap((p): [string, Omit<EpisodeOptions, 'topology'>][] => [
    [`write/${p}/region-lost-at-once`, { failpoints: { a1: `${p}:60` }, seconds: 0, trouble: (lab) => lab.died('a1') }],
    [`write/${p}/restart-then-loss`, { failpoints: { a1: `${p}:60` }, seconds: 0, trouble: async (lab) => {
      await lab.died('a1');
      await afterLoss(lab.net, () => until('A1 to be home again', 20_000, async () => (await lab.status('a1')).home));
      await sleep(1500);
    } }],
  ]),
  ...['recover-epoch', 'recover-fence', 'recover-sealed', 'recover-before-report', 'recover-after-report'].map((p): [string, Omit<EpisodeOptions, 'topology'>] => [`recovery/${p}`, { failpoints: { a2: p }, seconds: 3 }]),
];
await series('crash.json', 'A process is killed at a named step. Every count except acked and restarts should be 0.',
  cases.flatMap(([name, o]) => (['T1', 'T2'] as const).map((topology) => ({ id: `${topology}/${name}`, run: async () => digest(await runSystem({ topology, ...o })), show: (r: CrashResult) => JSON.stringify(r) }))).filter((j) => j.id.includes(process.argv[2] ?? '')));
process.exit(0);
