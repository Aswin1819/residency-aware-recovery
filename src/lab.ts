// Builds the simulated world, breaks it, and cleans it up.
import type { ChildProcess } from 'node:child_process';
import { createPrivateKey } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { Agent, request } from 'node:http';
import { join, resolve } from 'node:path';
import pg from 'pg';
import type { Budgets, Place, Stream, Topology } from './core/policy.ts';
import { readReceipts } from './site/recover.ts';
import type { Batch } from './core/receipts.ts';
import type { Report } from './core/report.ts';
import { newSigningKey, signText } from './core/seal.ts';
import { Etcd, startEtcd } from './infra/etcd.ts';
import { PgServer, pgUrl, prepare, template } from './infra/pg.ts';
import { PORTS } from './infra/ports.ts';
import { claim, killTree, release, sleep, startNode, until, wipe } from './infra/proc.ts';
import type { Link, NetConfig, Region } from './net/netsim.ts';
import { Scanner, type Hits } from './net/scanner.ts';
import type { SiteConfig } from './site/config.ts';

export const ROOT = resolve(import.meta.dirname, '../.data');
const SCHEMA = readFileSync(join(import.meta.dirname, 'site/schema.sql'), 'utf8');
export const DELAY = { inCountryMs: 5, borderMs: 40 };

const agent = new Agent({ keepAlive: true, maxSockets: 128 });
export function post<T = Record<string, unknown>>(port: number, path: string, body: unknown = {}, ms = 6000): Promise<{ code: number; body: T }> {
  return new Promise((ok, bad) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'POST', agent, signal: AbortSignal.timeout(ms) }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (d: Buffer) => parts.push(d)).on('error', bad).on('end', () => { ok({ code: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(parts).toString('utf8')) as T }); });
    });
    req.on('error', bad); req.end(JSON.stringify(body));
  });
}

/** The simulated network, shared by the system and the baselines. */
export class Network {
  private child: ChildProcess | null = null;
  /** Set when the simulator itself broke down. Then the run says nothing about the design under test. */
  died: string | null = null;
  async start(dir: string, links: Link[]): Promise<void> {
    const cfg: NetConfig = { control: PORTS.net, links, ...DELAY };
    this.child = await startNode(join(import.meta.dirname, 'net/netsim.ts'), { NET_CONFIG: JSON.stringify(cfg) }, join(dir, 'net.log'), PORTS.net);
    const child = this.child;
    child.on('exit', (code) => { if (this.child === child) this.died = `the network simulator ended with ${code}: ${readFileSync(join(dir, 'net.log'), 'utf8').slice(-600)}`; });
  }
  async cut(...pairs: [Region, Region][]): Promise<void> { await post(PORTS.net, '/cut', { pairs }); }
  /** Cuts one region off from all others. */
  async isolate(r: Region): Promise<void> { await this.cut(...(['a1', 'a2', 'b1', 'c1'] as Region[]).filter((x) => x !== r).map((x): [Region, Region] => [r, x])); }
  async heal(): Promise<void> { await post(PORTS.net, '/heal'); }
  async needle(name: string, raw: Buffer): Promise<void> { await post(PORTS.net, '/needle', { name, b64: raw.toString('base64') }); }
  async members(m: Record<string, Region>): Promise<void> { await post(PORTS.net, '/members', m); }
  async stats(): Promise<{ hits: Hits; bytes: Record<string, number> }> { return (await post<{ hits: Hits; bytes: Record<string, number> }>(PORTS.net, '/stats')).body; }
  async stop(): Promise<void> { const c = this.child; this.child = null; if (c?.pid) await killTree(c.pid); }
}

export interface LabOptions {
  topology: Topology; budgets?: Partial<Budgets>; broken?: string[]; failpoints?: Partial<Record<Place, string>>; ttl?: number;
  /** false: the recovery site does not take over by itself. */
  automatic?: boolean;
}

export class Lab {
  readonly dir: string; readonly net = new Network(); readonly options: LabOptions;
  readonly pubs: Record<string, string> = {};
  readonly recoverySite: Place;
  private readonly privs: Record<string, string> = {};
  private readonly servers: Partial<Record<'a1p' | 'a1s' | 'a2' | 'b1', PgServer>> = {};
  private readonly etcds: Partial<Record<Region, ChildProcess>> = {};
  private readonly sites: Partial<Record<Place, ChildProcess>> = {};
  private readonly gone = new Set<Place>();
  private closing = false;
  restarts = 0;
  readonly keys: { kid: string; dek: Buffer }[] = [];

  constructor(options: LabOptions, name = 'lab') {
    this.options = options; this.dir = join(ROOT, name);
    this.recoverySite = options.topology === 'T0' ? 'b1' : 'a2';
    for (const p of ['a1', 'a2', 'b1']) { const k = newSigningKey(); this.pubs[p] = k.pub; this.privs[p] = k.priv; }
  }
  get places(): Place[] { return this.options.topology === 'T0' ? ['a1', 'b1'] : ['a1', 'a2', 'b1']; }
  port(p: Place): number { return PORTS.site[p]; }

  async up(): Promise<this> {
    await claim(join(ROOT, 'pids'));
    await wipe(this.dir);
    await mkdir(this.dir, { recursive: true });
    const L = PORTS.link, S = PORTS.site, E = PORTS.etcd, P = PORTS.etcdPeer;
    await this.net.start(this.dir, [
      { port: L.a1_a2, to: S.a2, src: 'a1', dst: 'a2' }, { port: L.a1_b1, to: S.b1, src: 'a1', dst: 'b1' }, { port: L.a2_b1, to: S.b1, src: 'a2', dst: 'b1' }, { port: L.a2_a1, to: S.a1, src: 'a2', dst: 'a1' },
      { port: L.a2_etcd_b1, to: E.b1, src: 'a2', dst: 'b1' }, { port: L.a2_etcd_c1, to: E.c1, src: 'a2', dst: 'c1' }, { port: L.b1_etcd_c1, to: E.c1, src: 'b1', dst: 'c1' },
      { port: L.peer_a1, to: P.a1, src: 'peer', dst: 'a1' }, { port: L.peer_b1, to: P.b1, src: 'peer', dst: 'b1' }, { port: L.peer_c1, to: P.c1, src: 'peer', dst: 'c1' },
    ]);
    const t = performance.now(), took = (what: string) => (): void => { if (process.env.LAB_TRACE) process.stderr.write(`${what} ${Math.round(performance.now() - t)} ms\n`); };
    await Promise.all([this.startEtcds().then(took('witness')), this.startDatabases().then(took('databases'))]);
    for (const p of this.places.toReversed()) await this.startSite(p);
    await until('the first home', 30_000, async () => (await post<{ home: boolean }>(this.port('a1'), '/status')).body.home);
    took('home')();
    await this.watchKeys();
    return this;
  }

  private async startEtcds(): Promise<void> {
    const adv = { a1: PORTS.link.peer_a1, b1: PORTS.link.peer_b1, c1: PORTS.link.peer_c1 };
    const cluster = Object.entries(adv).map(([n, p]) => `${n}=http://127.0.0.1:${p}`).join(',');
    await Promise.all((['a1', 'b1', 'c1'] as const).map(async (r) => {
      this.etcds[r] = await startEtcd({ name: r, dir: join(this.dir, r, 'etcd'), client: PORTS.etcd[r], peer: PORTS.etcdPeer[r], advertise: adv[r], cluster });
    }));
    const e = new Etcd([PORTS.etcd.a1]);
    const list = await until('the witness', 30_000, async () => (await e.call<{ members: { ID: string; name: Region }[] }>('cluster/member/list', { linearizable: true })).members);
    await this.net.members(Object.fromEntries(list.map((m) => [BigInt(m.ID).toString(16), m.name])));
    const a1 = list.find((m) => m.name === 'a1')!.ID;
    await until('the witness leader in A1', 20_000, async () => {
      const st = await e.call<{ leader?: string }>('maintenance/status', {});
      if (st.leader === a1) return true;
      for (const r of ['b1', 'c1'] as const) await new Etcd([PORTS.etcd[r]]).call('maintenance/transfer-leadership', { targetID: a1 }).catch(() => undefined);
      return false;
    }, 300);
  }

  private async startDatabases(): Promise<void> {
    const cache = join(ROOT, 'cache');
    const at = { a1p: join(this.dir, 'a1'), a1s: join(this.dir, 'a1'), a2: join(this.dir, 'a2'), b1: join(this.dir, 'b1') };
    const names = (['a1p', 'a1s', 'a2', 'b1'] as const).filter((n) => n !== 'a2' || this.options.topology !== 'T0');
    await template(cache, SCHEMA, PORTS.pg.a1p);
    await Promise.all(names.map(async (n) => {
      const s = new PgServer(at[n], `pg-${n}`, PORTS.pg[n]);
      this.servers[n] = s;
      await mkdir(at[n], { recursive: true });
      await prepare(cache, s, SCHEMA);
      if (n === 'a1s') await s.follow(PORTS.pg.a1p, 'a1s');
    }));
    // Two zones: a commit in A1 is on both disks.
    await this.servers.a1p!.start({ synchronous_standby_names: 'a1s' });
    await Promise.all(names.filter((n) => n !== 'a1p').map((n) => this.servers[n]!.start()));
  }

  private siteConfig(p: Place, failpoint: string | undefined): SiteConfig {
    const L = PORTS.link, o = this.options;
    const peers = { a1: { b1: L.a1_b1, ...(o.topology === 'T0' ? {} : { a2: L.a1_a2 }) }, a2: { b1: L.a2_b1, a1: L.a2_a1 }, b1: {} }[p];
    return {
      place: p, topology: o.topology, budgets: { receipt: 0, copy: 0, ...o.budgets }, dir: join(this.dir, p, 'site'), port: this.port(p),
      pg: pgUrl(PORTS.pg[p === 'a1' ? 'a1p' : p]), etcd: { a1: [PORTS.etcd.a1], a2: [L.a2_etcd_b1, L.a2_etcd_c1], b1: [PORTS.etcd.b1, L.b1_etcd_c1] }[p], peers,
      priv: this.privs[p]!, pubs: this.pubs, ttl: o.ttl ?? 3, candidate: p === this.recoverySite && o.automatic !== false, firstHome: p === 'a1',
      broken: o.broken ?? [], ...(failpoint ? { failpoint } : {}),
    };
  }
  async startSite(p: Place, failpoint = this.options.failpoints?.[p]): Promise<void> {
    const log = join(this.dir, p, 'site.out');
    const child = await startNode(join(import.meta.dirname, 'site/site.ts'), { SITE_CONFIG: JSON.stringify(this.siteConfig(p, failpoint)) }, log, this.port(p));
    this.sites[p] = child;
    // A supervisor restarts a crashed site, without its failpoint.
    child.on('exit', () => { if (!this.closing && !this.gone.has(p) && this.sites[p] === child) { this.restarts++; void sleep(300).then(() => (this.closing || this.gone.has(p) ? undefined : this.startSite(p, ''))).catch(() => undefined); } });
  }

  /** Registers the encryption keys as things that must never be seen abroad: in traffic from now on, and in every file at the end. */
  async watchKeys(): Promise<void> {
    const db = new pg.Client(pgUrl(PORTS.pg.a1p));
    await db.connect();
    const { rows } = await db.query<{ kid: string; dek: Buffer }>('SELECT kid, dek FROM keys');
    await db.end();
    for (const k of rows) if (!this.keys.some((x) => x.kid === k.kid)) { this.keys.push(k); await this.net.needle(`key:${k.kid}`, k.dek); }
  }

  /** A request as another site would send it, signature included. */
  async postAs(from: Place, to: Place, path: string, body: object, signedFor: Place = to): Promise<{ code: number; body: Record<string, unknown> }> {
    const text = JSON.stringify({ from, ...body }), sig = signText({ place: from, key: createPrivateKey(this.privs[from]!) }, signedFor + path + text);
    const r = await fetch(`http://127.0.0.1:${this.port(to)}${path}`, { method: 'POST', body: text, headers: { 'x-signature': sig } });
    return { code: r.status, body: await r.json() as Record<string, unknown> };
  }

  /** Destroys a region: every process is killed and every file is deleted. */
  async destroy(p: 'a1' | 'a2'): Promise<number> {
    this.gone.add(p);
    const at = Date.now();
    await this.net.isolate(p);
    const pids = [this.sites[p]?.pid, this.etcds[p]?.pid].filter((x) => x !== undefined);
    const dbs = await Promise.all((p === 'a1' ? [this.servers.a1p, this.servers.a1s] : [this.servers.a2]).map((s) => s?.pid() ?? 0));
    await killTree(...pids, ...dbs.filter((x) => x > 0));
    await wipe(join(this.dir, p));
    if (existsSync(join(this.dir, p))) throw new Error(`${p} still exists`);
    return at;
  }
  /** Resolves when the running process of a site has ended. */
  async died(p: Place): Promise<void> { const c = this.sites[p]!; await until(`${p} to crash`, 20_000, async () => c.exitCode !== null || c.signalCode !== null, 10); }
  async killWitness(r: 'a1' | 'b1' | 'c1'): Promise<void> { await killTree(this.etcds[r]!.pid!); }
  async killSite(p: Place): Promise<void> { if (this.sites[p]?.pid) await killTree(this.sites[p].pid); }

  async status(p: Place): Promise<{ home: boolean; epoch: number; lanes: Record<string, { committed: number; marks: Record<string, number> }> }> {
    return (await post<{ home: boolean; epoch: number; lanes: Record<string, { committed: number; marks: Record<string, number> }> }>(this.port(p), '/status', {}, 1500)).body;
  }
  async waitForReport(ms = 40_000): Promise<Report> {
    return until('the recovery report', ms, async () => (await post<Report | null>(this.port(this.recoverySite), '/report', {}, 1500)).body);
  }
  async receipts(): Promise<Partial<Record<Stream, Batch[]>>> {
    const e = new Etcd([PORTS.etcd.b1, PORTS.etcd.c1], 5000);
    const out: Partial<Record<Stream, Batch[]>> = {};
    for (const s of ['open', 'sealed', 'homebound'] as const) {
      await readReceipts(e, s, this.pubs);
      out[s] = (await e.list(`/receipts/${s}/`)).map((k) => JSON.parse(k.value) as Batch);
    }
    return out;
  }
  /** Everything the independent scanner found abroad: in traffic that left the country and in all files there. */
  async foreignHits(): Promise<Hits> {
    const files = new Scanner();
    for (const k of this.keys) files.add(k.dek, `key:${k.kid}`);
    for (const r of ['b1', 'c1']) await files.directory(join(this.dir, r));
    const total = { ...(await this.net.stats()).hits };
    for (const [k, v] of Object.entries(files.hits)) total[k] = (total[k] ?? 0) + v;
    return total;
  }
  async down(): Promise<void> {
    this.closing = true;
    const kids = [...Object.values(this.sites), ...Object.values(this.etcds)].map((c) => c?.pid).filter((x) => x !== undefined);
    const dbs = await Promise.all(Object.values(this.servers).map((s) => s.pid()));
    await killTree(...kids, ...dbs.filter((x) => x > 0));
    await this.net.stop();
    if (!process.env.KEEP_DATA) await wipe(this.dir);
    release();
  }
}
