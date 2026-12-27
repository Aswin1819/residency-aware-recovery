// Shows the question and the answer in about 40 seconds. usage: node experiments/demo.ts [T0|T1|T2]
import { siteSender } from '../src/clients.ts';
import { STREAMS, type Topology } from '../src/core/policy.ts';
import { checkReport } from '../src/core/report.ts';
import { sleep, until } from '../src/infra/proc.ts';
import { Lab, post } from '../src/lab.ts';
import { violations } from '../src/net/scanner.ts';
import { Workload } from '../src/workload.ts';

const topology = (process.argv[2] ?? 'T1') as Topology;
const has = { T0: 'nothing else in the country', T1: 'a small key site in the country', T2: 'a full second region in the country' }[topology];
console.log(`Starting: main region A1, ${has}, storage in B1, a witness in three regions. Everything is simulated on this machine.`);
const lab = new Lab({ topology });
try {
  await lab.up();
  let port = lab.port('a1');
  const w = new Workload(siteSender(() => port)).start(3);
  const read = async (stream: string, key: string): Promise<string> => JSON.stringify((await post<{ status: string; body?: string }>(port, '/read', { stream, key })).body, (k, v: unknown) => (k === 'body' ? '...' : v));
  await sleep(3000);
  const mine = w.acked('homebound').at(-1)!;
  console.log(`\nClients are writing. One of them holds a signed answer for homebound write number ${mine.ack!.seq}.`);
  console.log('Asking for a backup of homebound data abroad:', JSON.stringify((await post(port, '/backup', { stream: 'homebound', to: 'b1' })).body));
  console.log('\nDestroying region A1: processes killed, disks deleted.');
  const at = Date.now(), gone = lab.destroy('a1');
  port = lab.port(lab.recoverySite);
  const [report] = await Promise.all([lab.waitForReport(), gone]);
  console.log(`${lab.recoverySite.toUpperCase()} took over and signed a report ${((Date.parse(report.body.at) - at) / 1000).toFixed(1)} s after the loss:\n`);
  console.table(Object.fromEntries(report.body.streams.map((s) => [s.stream, { receipts: s.head?.seq ?? 'none kept', ...s.counts, 'at most unnamed': s.unnamedAtMost ?? 'unknown', opened: s.opened }])));
  for (const r of report.body.refusals) console.log(`Refused to ${r.what}: ${r.why}.`);
  if (topology !== 'T0') {
    await until('new writes', 10_000, async () => w.acked().some((a) => a.by === lab.recoverySite));
    const range = report.body.streams.find((s) => s.stream === 'homebound')!.ranges.find((r) => r[0] <= mine.ack!.seq && mine.ack!.seq <= r[1])!;
    console.log(`Our client's write ${mine.ack!.seq} is in the range ${range[0]}-${range[1]}: ${range[2]}.`);
    console.log('Reading a sealed record:', await read('sealed', w.acked('sealed')[0]!.key));
  }
  await w.stop();
  const found = checkReport(report, await lab.receipts(), lab.pubs, w.acked().map((a) => a.ack!));
  const unnamed = STREAMS.map((s) => `${s} ${found.filter((f) => f.stream === s && f.problem === 'unnamed').length}`).join(', ');
  console.log(`\nChecked against the ${w.acked().length} signed answers the clients hold. Not mentioned in the report: ${unnamed}.`);
  const hits = await lab.foreignHits();
  console.log('Markers found abroad:', JSON.stringify(hits), '- not allowed there:', JSON.stringify(violations(hits)));
} finally { await lab.down(); }
process.exit(0);
