import { ABLATIONS } from '../src/ablation.ts';
import { series } from './common.ts';
await series<number>('ablation.json', 'Harm counted with each safeguard on and off. On must be 0, off must not be 0.',
  ABLATIONS.flatMap((a) => [false, true].map((off) => ({ id: `${a.name}/${off ? 'off' : 'on'}`, run: () => a.run(off), show: (n: number) => `${n} ${a.harm}` }))).filter((j) => j.id.includes(process.argv[2] ?? '')));
process.exit(0);
