// The usual designs, built from stock PostgreSQL replication: one server is copied as a whole, whatever its rows are.
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import pg from 'pg';
import type { State } from '../core/classify.ts';
import { STREAMS, type Stream } from '../core/policy.ts';
import { decrypt, encrypt, newBlind } from '../core/seal.ts';
import { afterLoss, allOpen, overlap, summarize, type ClassResult, type EpisodeResult, type Scenario } from '../episode.ts';
import { PgServer, pgUrl, prepare, template } from '../infra/pg.ts';
import { PORTS } from '../infra/ports.ts';
import { claim, killTree, release, sleep, until, wipe } from '../infra/proc.ts';
import { Network, ROOT } from '../lab.ts';
import { Scanner, violations } from '../net/scanner.ts';
import { Workload, type Attempt, type Send } from '../workload.ts';

export interface Design { standby: 'a2' | 'b1' | null; sync: boolean; fallback: boolean; encrypted: boolean; /** where the key is kept besides A1 */ keyAt: 'a2' | null }
export const DESIGNS = {
  /** One region, two zones. */
  'one-region': { standby: null, sync: false, fallback: false, encrypted: false, keyAt: null },
  /** Plain asynchronous copy abroad. */
  'async-abroad': { standby: 'b1', sync: false, fallback: false, encrypted: false, keyAt: null },
  /** The same, encrypted by the application, with the key kept in the region. */
  'async-abroad-encrypted': { standby: 'b1', sync: false, fallback: false, encrypted: true, keyAt: null },
  /** Everything encrypted, synchronous copy abroad, key also at a second place in the country. */
  'sync-abroad-key-at-home': { standby: 'b1', sync: true, fallback: false, encrypted: true, keyAt: 'a2' },
  /** A full second region in the country, synchronous. */
  'second-region': { standby: 'a2', sync: true, fallback: false, encrypted: false, keyAt: null },
  /** The same, but it carries on alone when the second region has not answered for about 2.5 s: a last reply older than 1.5 s, seen for 1 s. */
  'second-region-fallback': { standby: 'a2', sync: true, fallback: true, encrypted: false, keyAt: null },
} as const satisfies Record<string, Design>;
export type DesignName = keyof typeof DESIGNS;

const SCHEMA = 'CREATE TABLE records (id bigserial PRIMARY KEY, class text NOT NULL, key text, body text, ct bytea)';
const DETECT_MS = 3000;

export async function runStock(name: DesignName, scenario: Scenario, clients = 4, seconds = 5): Promise<EpisodeResult> {
  const d: Design = DESIGNS[name], dir = join(ROOT, 'lab'), at = d.standby, where = { a1p: join(dir, 'a1'), a1s: join(dir, 'a1'), a2: join(dir, 'a2'), b1: join(dir, 'b1') };
  const net = new Network(), servers: PgServer[] = [];
  let watching = true;
  const pools: pg.Pool[] = [];
  const pool = (port: number, max = 1): pg.Pool => { const p = new pg.Pool({ connectionString: pgUrl(port), max, query_timeout: 2000, connectionTimeoutMillis: 2000 }); p.on('error', () => undefined); pools.push(p); return p; };
  try {
    await claim(join(ROOT, 'pids'));
    await wipe(dir);
    for (const p of Object.values(where)) await mkdir(p, { recursive: true });
    await net.start(dir, [{ port: PORTS.link.a2_pg_a1, to: PORTS.pg.a1p, src: 'a2', dst: 'a1' }, { port: PORTS.link.b1_pg_a1, to: PORTS.pg.a1p, src: 'b1', dst: 'a1' }]);
    const cache = join(ROOT, 'cache'), via = { a2: PORTS.link.a2_pg_a1, b1: PORTS.link.b1_pg_a1 };
    await template(cache, SCHEMA, PORTS.pg.a1p);
    const names = ['a1p', 'a1s', ...(at ? [at] : [])] as const;
    await Promise.all(names.map(async (n) => {
      const s = new PgServer(where[n], `pg-${n}`, PORTS.pg[n]);
      servers.push(s);
      await prepare(cache, s, SCHEMA);
      if (n !== 'a1p') await s.follow(n === 'a1s' ? PORTS.pg.a1p : via[n], n);
    }));
    const find = (n: string): PgServer => servers.find((s) => s.name === `pg-${n}`)!;
    const both = at && d.sync ? `FIRST 2 (a1s, ${at})` : 'a1s';
    await find('a1p').start({ synchronous_standby_names: both });
    await Promise.all(names.slice(1).map((n) => find(n).start({ wal_receiver_status_interval: '1s' })));
    const admin = pool(PORTS.pg.a1p);
    await until('replication', 20_000, async () => (await admin.query('SELECT 1 FROM pg_stat_replication WHERE state = $1', ['streaming'])).rowCount === names.length - 1);

    const dek = randomBytes(32), keyFiles = [join(where.a1p, 'key'), ...(d.keyAt ? [join(where.a2, 'key')] : [])];
    if (d.encrypted) { for (const f of keyFiles) await writeFile(f, dek); await net.needle('key:app', dek); }
    let active = pool(PORTS.pg.a1p, clients * STREAMS.length), home = 'a1', canWrite = true;
    const send: Send = async (stream, key, body) => {
      const by = home, db = active;
      if (!canWrite) return { result: 'refused', why: 'no home' };
      const ct = d.encrypted ? encrypt(dek, stream, 0, 'app', { key, body, blind: newBlind() }) : null;
      await db.query('INSERT INTO records (class, key, body, ct) VALUES ($1, $2, $3, $4)', [stream, ct ? null : key, ct ? null : body, ct]);
      return { result: 'acked', by };
    };
    const w = new Workload(send).start(clients);
    // In a cut-off some clients are inside the region with the old home and keep using it.
    const oldHome = pool(PORTS.pg.a1p, STREAMS.length), inside = new Workload(async (stream, key, body) => {
      await oldHome.query('INSERT INTO records (class, key, body) VALUES ($1, $2, $3)', [stream, key, body]);
      return { result: 'acked', by: 'a1' };
    });
    if (scenario === 'cut-off') inside.start(1);
    // The fallback rule that high-availability tools offer: if the standby does not answer, go on without it.
    const fallback = (async (): Promise<void> => {
      if (!d.fallback) return;
      let quiet = 0;
      while (watching) {
        await sleep(250);
        const ok = await admin.query(`SELECT 1 FROM pg_stat_replication WHERE application_name = $1 AND reply_time > now() - interval '1.5 s'`, [at]).then((r) => r.rowCount === 1, () => true);
        quiet = ok ? 0 : quiet + 1;
        if (quiet === 4) { await admin.query(`ALTER SYSTEM SET synchronous_standby_names = 'a1s'`).then(() => admin.query('SELECT pg_reload_conf()')).catch(() => undefined); return; }
      }
    })();
    await sleep(seconds * 1000);
    if (scenario === 'link-first' && at) { await net.cut(['a1', at]); await sleep(4000); }

    const cutAt = Date.now();
    // Clients leave A1 at the same moment as in the system under study.
    if (scenario !== 'cut-off') canWrite = false;
    return await afterLoss(net, async () => {
      await net.isolate('a1');
      const destroyed = (async (): Promise<void> => {
        if (scenario === 'cut-off') return;
        await killTree(...(await Promise.all([find('a1p').pid(), find('a1s').pid()])).filter((x) => x > 0));
        await wipe(where.a1p);
      })();
      if (at) {
        // Same patience as the lease of the system under study. There is no detection or fencing here: a fixed wait, then the promotion.
        await sleep(DETECT_MS);
        await find(at).promote();
        active = pool(PORTS.pg[at], clients * STREAMS.length); home = at;
        const key = d.encrypted ? await readFile(join(where.a2, 'key')).catch(() => null) : null;
        canWrite = !d.encrypted || key !== null;
        if (canWrite) { await until('writes at the new home', 15_000, async () => w.acked().some((a) => a.by === at)); await allOpen(w, at, STREAMS); }
        await sleep(1500);
      }
      watching = false;
      await Promise.all([w.stop(), inside.stop(), destroyed, fallback]);
      w.journal.push(...inside.journal);

      const readable = new Set<string>(), closed: Attempt[] = [];
      let sealedCount: Partial<Record<Stream, number>> = {};
      if (at) {
        const rows = (await pool(PORTS.pg[at]).query<{ class: Stream; body: string | null; ct: Buffer | null }>('SELECT class, body, ct FROM records')).rows;
        const key = d.encrypted ? await readFile(join(where.a2, 'key')).catch(() => null) : null;
        for (const r of rows) {
          if (r.body) readable.add(r.body);
          else if (key && r.ct) readable.add(decrypt(key, r.class, 0, 'app', r.ct).body);
          else sealedCount[r.class] = (sealedCount[r.class] ?? 0) + 1;
        }
      }
      // Without the key nobody can tell which ciphertext belongs to which write. In order of commit, the first ones arrived.
      for (const s of STREAMS) closed.push(...w.acked(s).toSorted((a, b) => a.done - b.done).slice(0, sealedCount[s] ?? 0));
      const unreadable = new Set(closed.map((a) => a.body));
      const judge = (a: Attempt): State => (readable.has(a.body) ? 'kept' : unreadable.has(a.body) ? 'unreadable' : 'lost');
      const files = new Scanner();
      if (d.encrypted) files.add(dek, 'key:app');
      await files.directory(where.b1);
      const hits = { ...(await net.stats()).hits };
      for (const [k, v] of Object.entries(files.hits)) hits[k] = (hits[k] ?? 0) + v;
      return {
        classes: Object.fromEntries(STREAMS.map((s) => [s, summarize(s, w.journal, cutAt, at ?? '-', judge, null)])) as Record<Stream, ClassResult>,
        violations: violations(hits), reportMs: null, doubleHome: at ? overlap(w, at) : 0, restarts: 0,
      };
    });
  } finally {
    watching = false;
    await killTree(...(await Promise.all(servers.map((s) => s.pid()))).filter((x) => x > 0));
    await net.stop();
    await Promise.all(pools.map((p) => Promise.race([p.end().catch(() => undefined), sleep(500)])));
    if (!process.env.KEEP_DATA) await wipe(dir);
    release();
  }
}
