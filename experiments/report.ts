// Turns the raw results into results/summary.json (the numbers the README quotes) and results/report.html.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { NO_LIMIT, STREAMS } from '../src/core/policy.ts';
import type { CutOffResult } from '../src/cutoff.ts';
import type { EpisodeResult } from '../src/episode.ts';
import type { BudgetResult } from './budget.ts';
import type { ResultFile } from './common.ts';
import type { CrashResult } from './crash.ts';

const DIR = resolve(import.meta.dirname, '../results');
const load = <T>(f: string): ResultFile<T> => (existsSync(join(DIR, f)) ? JSON.parse(readFileSync(join(DIR, f), 'utf8')) as ResultFile<T> : { about: '', machine: {}, runs: [], spoiled: [], failed: [] });
const compare = load<EpisodeResult>('compare.json'), budget = load<BudgetResult>('budget.json'), cutoff = load<{ doubleHome: number } & Partial<CutOffResult>>('cutoff.json'), crash = load<CrashResult>('crash.json'), ablation = load<number>('ablation.json');
const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);
type Span = [low: number, high: number] | null;
const span = (xs: (number | null)[]): Span => { const n = xs.filter((x): x is number => x !== null && Number.isFinite(x)); return n.length ? [Math.round(Math.min(...n)), Math.round(Math.max(...n))] : null; };
const say = (s: Span, unit = ''): string => (s ? `${s[0] === s[1] ? s[0].toLocaleString('en') : `${s[0].toLocaleString('en')}-${s[1].toLocaleString('en')}`}${unit}` : 'never');
const group = <T>(f: ResultFile<T>): Map<string, T[]> => Map.groupBy(f.runs, (r) => r.id.slice(0, r.id.lastIndexOf('/'))) as unknown as Map<string, T[]>;
const grouped = <T>(f: ResultFile<T>): [string, T[]][] => [...group(f)].map(([k, v]) => [k, (v as unknown as { result: T }[]).map((r) => r.result)]);

const NAMES: Record<string, string> = {
  'one-region': 'One region, two zones', 'async-abroad': 'Asynchronous copy abroad', 'async-abroad-encrypted': 'The same, encrypted, key in the region',
  'sync-abroad-key-at-home': 'Synchronous encrypted copy abroad, key at a second place at home', 'second-region': 'Second region at home, synchronous', 'second-region-fallback': 'The same, carries on alone after about 2.5 s',
  T0: 'This project, nothing else at home (T0)', T1: 'This project, key site (T1)', T2: 'This project, second region (T2)',
};
const rows = grouped(compare).map(([id, rs]) => {
  const [scenario, design] = id.split('/') as [string, string];
  return { scenario, design, runs: rs.length, violations: sum(rs.map((r) => sum(Object.values(r.violations)))), forbiddenKinds: [...new Set(rs.flatMap((r) => Object.keys(r.violations)))].sort(),
    classes: Object.fromEntries(STREAMS.map((s) => { const c = rs.map((r) => r.classes[s]); return [s, {
      acked: sum(c.map((x) => x.acked)), kept: sum(c.map((x) => x.kept)), unreadable: sum(c.map((x) => x.unreadable)), lost: sum(c.map((x) => x.lost)), lostPerRun: span(c.map((x) => x.lost)),
      named: c.some((x) => x.named === null) ? null : sum(c.map((x) => x.named!)), wrong: sum(c.map((x) => x.wrong)), refused: sum(c.map((x) => x.refused)), unconfirmed: sum(c.map((x) => x.unconfirmed)),
      p50: span(c.map((x) => x.p50)), p99: span(c.map((x) => x.p99)), reopenedMs: span(c.map((x) => x.reopened)), reopenedRuns: c.filter((x) => x.reopened !== null).length }]; })) };
});
const budgets = grouped(budget).map(([id, rs]) => { const [scenario, b] = id.split('/') as [string, string]; return { scenario, budget: b, runs: rs.length, p50: span(rs.map((r) => r.p50)), p99: span(rs.map((r) => r.p99)), acked: span(rs.map((r) => r.acked)), refused: span(rs.map((r) => r.refused)), unnamed: span(rs.map((r) => r.unnamed)), stated: rs[0]!.stated }; });
const cut = grouped(cutoff).map(([design, rs]) => ({ design, runs: rs.length, doubleHome: span(rs.map((r) => r.doubleHome)), homeboundLostFirst: span(rs.map((r) => r.first?.homebound?.lost ?? null)), homeboundLostAfterReturn: span(rs.map((r) => r.amended?.homebound?.lost ?? null)), silentStillMissing: span(rs.map((r) => r.stillMissing?.silent ?? null)) }));
const crashes = { cases: crash.runs.length, acked: sum(crash.runs.map((r) => r.result.acked)), harm: Object.fromEntries((['unnamed', 'wrong', 'problems', 'misleadingReads', 'doubleHome', 'violations', 'sealedLost', 'notReopened'] as const).map((k) => [k, sum(crash.runs.map((r) => r.result[k]))])) };
const guards = Object.entries(Object.groupBy(ablation.runs, (r) => r.id.slice(0, r.id.lastIndexOf('/')))).map(([name, rs]) => ({ name, on: rs!.find((r) => r.id.endsWith('/on'))?.result ?? null, off: rs!.find((r) => r.id.endsWith('/off'))?.result ?? null }));
const files = { compare, budget, cutoff, crash, ablation };
const summary = { machine: compare.machine, measured: Object.fromEntries(Object.entries(files).map(([k, f]) => [k, { first: f.runs[0]?.at, last: f.runs.at(-1)?.at, runs: f.runs.length, spoiled: f.spoiled.length, failed: f.failed }])), compare: rows, budget: budgets, cutoff: cut, crash: crashes, safeguards: guards };
writeFileSync(join(DIR, 'summary.json'), `${JSON.stringify(summary, null, 1)}\n`);

const esc = (s: unknown): string => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const table = (head: string[], body: unknown[][]): string => `<div class="scroll"><table><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${body.map((r) => `<tr>${r.map((c, i) => `<${i ? 'td' : 'th scope="row"'}>${esc(c)}</${i ? 'td' : 'th'}>`).join('')}</tr>`).join('')}</tbody></table></div>`;
const bar = (c: (typeof rows)[number]['classes'][string]): string => {
  const parts = (['kept', 'unreadable', 'lost'] as const).filter((k) => c[k] > 0);
  const pct = (n: number): string => { const p = (100 * n) / c.acked; return n > 0 && p < 1 ? '<1%' : p > 99 && n < c.acked ? '>99%' : `${Math.round(p)}%`; };
  return `<div class="bar" tabindex="0" role="img" aria-label="${parts.map((k) => `${k} ${c[k]} of ${c.acked}`).join(', ')}" data-tip="${parts.map((k) => `${k} ${c[k].toLocaleString('en')}`).join(', ')} of ${c.acked.toLocaleString('en')} acknowledged">${parts.map((k) => `<i class="${k}" style="flex:${c[k]}"></i>`).join('')}</div><small>${parts.map((k) => `${pct(c[k])} ${k}`).join(', ')}</small>`;
};
const chart = (scenario: string): string => `<div class="scroll"><table class="chart"><thead><tr><th>Design</th>${STREAMS.map((s) => `<th>${s}</th>`).join('')}<th>Forbidden abroad</th></tr></thead><tbody>${rows.filter((r) => r.scenario === scenario).map((r) => `<tr><th scope="row">${esc(NAMES[r.design] ?? r.design)}</th>${STREAMS.map((s) => `<td>${bar(r.classes[s]!)}</td>`).join('')}<td>${r.violations ? `yes: ${[...new Set(r.forbiddenKinds.map((k) => k.replace(':', ' of ')))].map(esc).join(', ')}` : 'nothing found'}</td></tr>`).join('')}</tbody></table></div>`;
const cap = (s: string): string => s[0]!.toUpperCase() + s.slice(1);
const m = compare.machine as Record<string, string>;
writeFileSync(join(DIR, 'report.html'), `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>What survives losing a region</title><style>
:root{color-scheme:light dark;--bg:#f9f9f9;--card:#fff;--ink:#191919;--soft:#666;--line:#e7e7e7;--kept:#0aac23;--unreadable:#fbb315;--lost:#dc3c3d}
@media(prefers-color-scheme:dark){:root{--bg:#0b0b0b;--card:#191919;--ink:#efefef;--soft:#9c9c9c;--line:#303030}}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 system-ui,sans-serif}main{max-width:1100px;margin:auto;padding:24px 16px}section{background:var(--card);border-radius:8px;padding:16px 20px;margin:16px 0}
h1{font-size:26px;margin:0 0 8px}h2{font-size:18px;margin:0 0 4px}p{margin:4px 0 12px;max-width:75ch}.soft,small{color:var(--soft)}.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:8px 12px 8px 0;border-bottom:1px solid var(--line);vertical-align:top;font-variant-numeric:tabular-nums}
thead th{color:var(--soft);font-weight:500}tbody th{font-weight:500}.chart td{min-width:140px}.bar{display:flex;gap:2px;height:14px;margin-top:4px;cursor:default}.bar i{min-width:4px;border-radius:2px}.kept{background:var(--kept)}.unreadable{background:var(--unreadable)}.lost{background:var(--lost)}
.key span{display:inline-flex;align-items:center;gap:6px;margin-right:16px}.key i{width:12px;height:12px;border-radius:2px}#tip{position:fixed;pointer-events:none;background:var(--ink);color:var(--card);padding:4px 8px;border-radius:4px;font-size:13px;display:none}
</style><main><h1>What survives losing a region, when data may not leave the country</h1>
<p class="soft">Regions, distance and disasters are simulated on one computer: ${esc(m.cpu)}, ${esc(m.memoryGb)} GB, Node ${esc(m.node)}. Measured ${esc(compare.runs[0]?.at.slice(0, 10))}. This is engineering, not legal advice.</p>
<section><h2>The region is destroyed without warning</h2><p>Share of the writes that clients were told are saved. ${rows[0]?.runs ?? 0} runs per design, added up.</p><p class="key"><span><i class="kept"></i>kept</span><span><i class="unreadable"></i>unreadable: a copy exists, its key does not</span><span><i class="lost"></i>lost</span></p>${chart('sudden')}</section>
<section><h2>The link to the second place fails four seconds earlier</h2><p>Lower loss can also mean fewer writes were accepted. The table below shows what was refused.</p>${chart('link-first')}</section>
<section><h2>Numbers behind the charts</h2><p>"Named" counts lost or unreadable writes that the design's own report lists. "Reopened" is the time from the loss to the first acknowledged write. For the PostgreSQL designs 3 s of it are a fixed wait before the standby is promoted. Ranges are the lowest and highest run.</p>${table(['Design', 'Scenario', 'Class', 'Acknowledged', 'Lost per run', 'Named', 'Refused or unanswered', 'Median write', 'p99 write', 'Reopened'], rows.flatMap((r) => STREAMS.map((s) => { const c = r.classes[s]!; return [NAMES[r.design] ?? r.design, r.scenario, s, c.acked, say(c.lostPerRun), c.named === null ? 'no report' : `${c.named} of ${c.lost + c.unreadable}`, c.refused + c.unconfirmed, say(c.p50, ' ms'), say(c.p99, ' ms'), `${say(c.reopenedMs, ' ms')}${c.reopenedRuns > 0 && c.reopenedRuns < r.runs ? ` (${c.reopenedRuns} of ${r.runs} runs)` : ''}`]; })))}</section>
<section><h2>Lag budget for receipts</h2><p>Class homebound in T1. "Unnamed" are acknowledged writes that were lost and are missing from the report. In "witness-first" the witness is unreachable for two seconds before the loss.</p>${table(['Scenario', 'Budget', 'Median', 'p99', 'Acknowledged', 'Refused', 'Unnamed', 'Report says at most'], budgets.map((b) => [b.scenario, b.budget, say(b.p50, ' ms'), say(b.p99, ' ms'), say(b.acked), say(b.refused), say(b.unnamed), b.stated ?? 'unknown']))}</section>
<section><h2>Cut off, but still running</h2><p>"Two homes" counts acknowledgements by the old home after the new one started to acknowledge.</p>${table(['Design', 'Two homes', 'Homebound lost at first', 'after A1 returned'], cut.map((c) => [NAMES[c.design] ?? c.design, say(c.doubleHome), c.homeboundLostFirst ? say(c.homeboundLostFirst) : '-', c.homeboundLostAfterReturn ? say(c.homeboundLostAfterReturn) : '-']))}</section>
<section><h2>Crashes at named steps</h2><p>${crashes.cases} cases, ${crashes.acked.toLocaleString('en')} acknowledged writes with receipts. Every count below should be 0.</p>${table(Object.keys(crashes.harm).map((k) => cap(k.replace(/[A-Z]/g, (c) => ` ${c.toLowerCase()}`))), [Object.values(crashes.harm)])}</section>
<section><h2>Safeguards removed one at a time</h2>${table(['Safeguard', 'Harm with it', 'Harm without it'], guards.map((g) => [cap(g.name), g.on, g.off]))}</section>
<p class="soft">Runs that broke down and were repeated: ${sum(Object.values(files).map((f) => f.spoiled.length))} of ${sum(Object.values(files).map((f) => f.runs.length + f.spoiled.length))}. Runs in which something failed after the loss, never repeated: ${sum(Object.values(files).map((f) => f.failed.length))}. Raw data is in the JSON files next to this page.</p></main><div id="tip"></div><script>
const tip=document.getElementById('tip'),show=(e,x,y)=>{tip.textContent=e.dataset.tip;tip.style.display='block';tip.style.left=Math.min(x+12,innerWidth-tip.offsetWidth-8)+'px';tip.style.top=y+14+'px'};
for(const b of document.querySelectorAll('.bar')){b.onmousemove=e=>show(b,e.clientX,e.clientY);b.onmouseleave=b.onblur=()=>tip.style.display='none';b.onfocus=()=>{const r=b.getBoundingClientRect();show(b,r.left,r.bottom)}}
</script></html>\n`);
console.log(`report written; budget "none" means ${NO_LIMIT}`);
