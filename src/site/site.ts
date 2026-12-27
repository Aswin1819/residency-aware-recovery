// One site: an HTTP server that is home, a copy destination, or both in turn.
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { Agent, createServer, request } from 'node:http';
import { createPrivateKey, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { formFor, mayServe, requirements, RULES, STREAMS, type Place, type Stream } from '../core/policy.ts';
import type { Report } from '../core/report.ts';
import { checkText, keyTag, signText, type Signer } from '../core/seal.ts';
import { Etcd } from '../infra/etcd.ts';
import { sleep } from '../infra/proc.ts';
import { Authority } from './authority.ts';
import { Forbidden, fromWire, toWire, type Wire } from './border.ts';
import type { SiteConfig } from './config.ts';
import type { Keys, Lane } from './lane.ts';
import { becomeHome, reconcile, type RecoverContext } from './recover.ts';
import { fitting, Store } from './store.ts';

const cfg = JSON.parse(process.env.SITE_CONFIG ?? '{}') as SiteConfig;
const broken = new Set(cfg.broken);
mkdirSync(cfg.dir, { recursive: true });
const store = new Store(cfg.pg), etcd = new Etcd(cfg.etcd), signer: Signer = { place: cfg.place, key: createPrivateKey(cfg.priv) };
const authority = new Authority(etcd, cfg.place, cfg.ttl, !broken.has('no-lease-clock'));
const agent = new Agent({ keepAlive: true, maxSockets: 16 });
const abroad = !mayServe('homebound', cfg.place);

/** At home the local log may say anything. What leaves the country, or is written abroad, is only the code and numbers. */
function log(code: string, numbers: Record<string, number> = {}, detail = '', local = false): void {
  appendFileSync(join(cfg.dir, 'site.log'), `${new Date().toISOString()} ${code} ${JSON.stringify(numbers)} ${abroad ? '' : detail}\n`);
  if (!local && !abroad && cfg.peers.b1) {
    const safe = { code: /^[a-z-]{1,40}$/.test(code) ? code : 'other', numbers: Object.fromEntries(Object.entries(numbers).filter(([, v]) => Number.isFinite(v))) };
    void call('b1', '/log', broken.has('raw-logs') ? { ...safe, detail } : safe).catch(() => undefined);
  }
}
/** Even the fact that a write exists stays at home for a class without receipts. */
const onlyHere = (s: Stream): boolean => RULES[s].receipt === 'none';
process.on('uncaughtException', (e) => { log('crash', {}, String(e.stack)); process.exit(71); });

const [fpName, fpHit] = (cfg.failpoint ?? '').split(':');
let hits = 0;
function failpoint(name: string): void { if (name === fpName && ++hits >= Number(fpHit ?? 1)) process.kill(process.pid, 'SIGKILL'); }

function call<T>(to: Place, path: string, body: unknown, ms = 1500): Promise<T> {
  return new Promise((ok, bad) => {
    const port = cfg.peers[to];
    if (!port) { bad(new Error(`no link to ${to}`)); return; }
    const text = JSON.stringify({ from: cfg.place, ...(body as object) });
    const req = request({ host: '127.0.0.1', port, path, method: 'POST', agent, headers: { 'x-signature': signText(signer, to + path + text) }, signal: AbortSignal.timeout(ms) }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (d: Buffer) => parts.push(d)).on('error', bad).on('end', () => {
        const text = Buffer.concat(parts).toString('utf8');
        if (res.statusCode === 200) ok(JSON.parse(text) as T); else bad(new Error(`${to}${path}: ${res.statusCode} ${text.slice(0, 200)}`));
      });
    });
    req.on('error', bad);
    req.end(text);
  });
}

// ---- keys ----
const deks = new Map<string, Buffer>();
let current: Keys | null = null;
/** A home abroad has no real keys. It gets a stand-in that opens nothing. */
const NO_KEY = 'none';
async function loadKeys(): Promise<void> {
  const all = await store.keys(), tag = all.find((k) => k.kid === 'tag');
  // Nothing waits between these steps, so nobody sees the map half filled.
  deks.clear();
  for (const k of all) if (k.kid !== 'tag') deks.set(k.kid, k.dek);
  const last = all.filter((k) => k.kid !== 'tag').at(-1);
  current = tag && last ? { kid: last.kid, dek: last.dek, tagKey: tag.dek } : null;
}
/**
 * The key site stores a new key before this site does. Otherwise a restart could pick up a key that exists only here, and
 * a ciphertext could outlive it. If the key site already has a key of that name, from an attempt that was interrupted, that one counts.
 */
async function addKey(kid: string, dek: Buffer): Promise<void> {
  let agreed = dek;
  if (cfg.place === 'a1' && cfg.topology !== 'T0') {
    const sent = call<{ dek: string }>('a2', '/key', { kid, dek: dek.toString('base64') });
    if (broken.has('key-later')) sent.catch(() => undefined); else agreed = Buffer.from((await sent).dek, 'base64');
  }
  await store.addKey(kid, agreed);
}
const newKid = (): string => `k${Date.now()}`;
async function rotate(): Promise<string> { const kid = newKid(); await addKey(kid, randomBytes(32)); await loadKeys(); return kid; }

// ---- home ----
let lanes = new Map<Stream, Lane>(), report: Report | null = null, busy = false, reconciling: Promise<unknown> = Promise.resolve();
const ctx: RecoverContext = {
  place: cfg.place, topology: cfg.topology, budgets: cfg.budgets, store, etcd, authority, signer, pubs: cfg.pubs, deks, failpoint, log, broken,
  keys: () => { if (!current) throw new Error('no keys'); return current; },
  copyPlaces: cfg.place === 'a1' ? [...(cfg.topology === 'T2' ? ['a2' as const] : []), 'b1'] : cfg.place === 'a2' ? ['b1'] : [],
  oldNeeds: (s) => requirements(s, 'a1', cfg.topology, cfg.budgets),
  ship: (to, stream, epoch, after, upTo, rows) => call(to, '/copy', { stream, epoch, after, upTo, rows: rows.map((r) => (broken.has('no-guard') ? toWire(r, 'a1', 'a2') : toWire(r, cfg.place, to))) }),
  peers: {
    fence: async (p, epoch) => (await call<{ marks: Partial<Record<Stream, number>> }>(p, '/fence', { epoch })).marks,
    copies: async (p, stream, after, limit) => (await call<{ rows: Wire[] }>(p, '/copies', { stream, after, limit }, 5000)).rows.map(fromWire),
  },
};
authority.onLost = () => { log('home-lost', { epoch: authority.epoch }); for (const l of lanes.values()) l.stop(); lanes = new Map(); };

async function takeOver(): Promise<boolean> {
  if (busy || authority.valid()) return authority.valid();
  busy = true;
  try {
    // Nothing has been taken yet, so a failed attempt is simply tried again.
    const got = await authority.acquire(cfg.firstHome).catch((e: unknown) => { log('acquire-failed', {}, String(e)); return null; });
    if (!got) return false;
    log('home-acquired', { epoch: authority.epoch });
    await loadKeys();
    if (!current && cfg.place === 'a1') { await addKey('tag', randomBytes(32)); await rotate(); }
    if (!current) { deks.clear(); current = { kid: NO_KEY, dek: randomBytes(32), tagKey: randomBytes(32) }; }
    const r = await becomeHome(ctx, got.pending);
    if (!authority.valid()) return false;
    const stored = r.report ? null : await etcd.get('/report-latest');
    report = r.report ?? (stored ? JSON.parse(stored.value) as Report : null);
    lanes = r.lanes;
    log('home-open', { epoch: authority.epoch, lanes: lanes.size });
    return true;
  } catch (e) {
    // Start again from the beginning with a new epoch. Lanes that were already started must not go on.
    log('takeover-failed', { epoch: authority.epoch }, String((e as Error).stack));
    process.stderr.write(`takeover: ${String(e)}\n`);
    process.exit(72);
  } finally { busy = false; }
}

// ---- requests ----
interface Req { from?: Place; stream: Stream; key: string; body: string; epoch: number; after: number; upTo: number; limit: number; rows: Wire[]; kid: string; dek: string; to: Place; place: Place; code: string; detail?: string; numbers: Record<string, number> }
type Reply = [status: number, body: unknown];

async function read(stream: Stream, key: string): Promise<Reply> {
  const lane = lanes.get(stream);
  if (!lane) return [503, { status: 'refused', why: authority.valid() ? 'policy' : 'not_home' }];
  const row = await store.latest(stream, key);
  if (row && !await lane.readable(row.seq)) return [503, { status: 'refused', why: 'not_confirmed' }];
  if (!authority.valid()) return [503, { status: 'refused', why: 'not_home' }];
  const tagged = RULES[stream].receipt === 'tagged';
  const gone = tagged ? lane.lostTags.get(keyTag(ctx.keys().tagKey, stream, key).toString('base64')) ?? 0 : 0;
  const about = report?.body.streams.find((s) => s.stream === stream);
  // Without key tags the site knows that writes are missing, but not which records they belonged to.
  // The same holds for a site without the tag key, and for writes that were acknowledged without a receipt.
  const canName = tagged && ctx.keys().kid !== NO_KEY;
  const maybe = about !== undefined && (about.head === null || about.unnamedAtMost !== 0 || (!canName && about.counts.lost + about.counts.unreadable > 0));
  const certain = !maybe || (row !== null && row.epoch > (report?.body.previousEpoch ?? 0));
  if (row) return [200, { status: gone > row.seq ? 'stale' : certain ? 'current' : 'possibly_stale', seq: row.seq, body: row.body, ...(gone > row.seq ? { lostSeq: gone } : {}) }];
  return gone > 0 ? [410, { status: 'lost', lostSeq: gone }] : [404, { status: maybe ? 'unknown' : 'never_written' }];
}

/** PostgreSQL cannot store a NUL, and an insert that fails stops the whole site. */
/** Small enough that one more record never makes a batch too large to arrive in time. */
const MAX_BODY = 100_000;
const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max && !v.includes('\0');

const routes: Record<string, (b: Req) => Promise<Reply>> = {
  '/write': async (b) => {
    if (!STREAMS.includes(b.stream) || !text(b.key, 500) || !text(b.body, MAX_BODY)) { log('write-invalid', {}, JSON.stringify(b).slice(0, 500), STREAMS.includes(b.stream) && onlyHere(b.stream)); return [400, { status: 'invalid' }]; }
    const lane = lanes.get(b.stream);
    if (!lane) return [503, { status: 'refused', why: authority.valid() && lanes.size > 0 ? 'policy' : 'not_home' }];
    const r = await lane.write(b.key, b.body);
    if (r.status === 'refused') log('write-refused', { index: STREAMS.indexOf(b.stream) }, r.why, onlyHere(b.stream));
    return [r.status === 'acked' ? 200 : r.status === 'refused' ? 503 : 504, r];
  },
  '/read': (b) => read(b.stream, b.key),
  '/status': async () => [200, {
    place: cfg.place, home: authority.valid() && lanes.size > 0, epoch: authority.epoch,
    lanes: Object.fromEntries([...lanes].map(([s, l]) => [s, { committed: l.committed, marks: l.marks, needs: l.needs }])),
  }],
  '/report': async () => [200, report],
  '/copy': async (b) => {
    if (!STREAMS.includes(b.stream) || b.rows.some((r) => r.stream !== b.stream)) return [400, { error: 'mixed classes' }];
    return [200, await store.receive(b.stream, broken.has('no-copy-fence') ? 1e9 : b.epoch, b.after, b.upTo, b.rows.map(fromWire))];
  },
  // Only a site that may be home of every class can fence another one or learn how far its classes go.
  '/fence': async (b) => {
    if (!mayServe('homebound', b.from!)) return [403, { error: 'only a site at home may fence' }];
    const known = broken.has('no-copy-fence') ? b.epoch : await store.fence(b.epoch); return known > b.epoch ? [409, { error: 'newer epoch' }] : [200, { marks: await store.marks() }];
  },
  '/copies': async (b) => {
    // Checked before looking, so that the answer does not tell whether there are rows.
    if (!STREAMS.includes(b.stream) || formFor(b.stream, cfg.place, b.from!) === 'nothing') return [403, { status: 'refused', why: 'policy' }];
    const rows = fitting(await store.rows(b.stream, b.after, Math.min(b.limit, 1000)));
    return [200, { rows: rows.map((r) => toWire(r, cfg.place, b.from!)) }];
  },
  '/key': async (b) => {
    if (abroad || !b.from || !mayServe('homebound', b.from)) return [403, { error: 'keys stay in the country' }];
    return [200, { dek: (await store.addKey(b.kid, Buffer.from(b.dek, 'base64'))).toString('base64') }];
  },
  '/rotate': async () => [200, { kid: await rotate() }],
  '/reconcile': async (b) => {
    // One at a time, so that each report amends the one before it.
    const mine = reconciling.catch(() => undefined).then(async (): Promise<Reply> => {
      if (!report || lanes.size === 0) return [409, { error: 'nothing to reconcile' }];
      report = await reconcile(ctx, lanes, report, b.place);
      return [200, report];
    });
    reconciling = mine;
    return mine;
  },
  // A backup is one more copy, so it passes the same guard.
  '/backup': async (b) => {
    if (formFor(b.stream, cfg.place, b.to) === 'nothing') { log('backup-refused', { index: STREAMS.indexOf(b.stream) }, '', onlyHere(b.stream)); return [403, { status: 'refused', why: 'policy' }]; }
    const lines = (await store.rows(b.stream, 0, 100_000)).map((r) => JSON.stringify(toWire(r, cfg.place, b.to)));
    await call(b.to, '/store-backup', { stream: b.stream, body: lines.join('\n') });
    return [200, { rows: lines.length }];
  },
  '/store-backup': async (b) => { appendFileSync(join(cfg.dir, `backup-${STREAMS.indexOf(b.stream)}.jsonl`), b.body); return [200, {}]; },
  '/log': async (b) => { appendFileSync(join(cfg.dir, 'central.log'), `${b.from} ${b.code} ${JSON.stringify(b.numbers)} ${b.detail ?? ''}\n`); return [200, {}]; },
};

/**
 * Routes only another site may call. A site proves which one it is, because the answer depends on where it goes. The signature
 * also covers the destination. Otherwise B1 could pass a request it got from A2 on to A1, and get the plain bodies meant for A2.
 */
const INTERNAL = new Set(['/copy', '/fence', '/copies', '/key', '/store-backup', '/log']);

const server = createServer((req, res) => {
  const parts: Buffer[] = [];
  req.on('data', (d: Buffer) => parts.push(d)).on('end', () => {
    void (async (): Promise<void> => {
      let out: Reply;
      try {
        const url = req.url ?? '', route = routes[url], text = Buffer.concat(parts).toString('utf8') || '{}', body = JSON.parse(text) as Req;
        const known = !INTERNAL.has(url) || checkText(cfg.pubs[body.from ?? ''] ?? '', cfg.place + url + text, String(req.headers['x-signature'] ?? ''));
        out = !route ? [404, { error: 'no such route' }] : known ? await route(body) : [401, { error: 'unknown site' }];
      } catch (e) {
        const forbidden = e instanceof Forbidden;
        log(forbidden ? 'forbidden' : 'request-failed', {}, String(e));
        out = forbidden ? [403, { status: 'refused', why: 'policy' }] : [500, { error: 'internal' }];
      }
      res.writeHead(out[0], { 'content-type': 'application/json' }).end(JSON.stringify(out[1]));
    })();
  });
});
server.keepAliveTimeout = 60_000;

if (abroad && !broken.has('no-guard') && !await store.getMeta('abroad')) {
  await store.pool.query(readFileSync(join(import.meta.dirname, 'abroad.sql'), 'utf8'));
  await store.setMeta('abroad', 'yes');
}
await loadKeys();
server.listen(cfg.port, '127.0.0.1');

// The main site becomes home again after a short loss of the witness, unless somebody else took over meanwhile.
if (cfg.firstHome) for (;;) { if (!authority.valid()) await takeOver(); await sleep(200); }
if (cfg.candidate) {
  // The recovery site waits until it has seen a home once, so it cannot win the very first election.
  while (!await etcd.get('/home').catch(() => null)) await sleep(200);
  for (let absent = 0; ;) {
    await sleep(250);
    // One second of patience lets a main site that is still alive come back first.
    absent = await etcd.get('/auth').then((a) => (a ? 0 : absent + 1), () => 0);
    if (absent >= 4 && !authority.valid()) await takeOver();
  }
}
