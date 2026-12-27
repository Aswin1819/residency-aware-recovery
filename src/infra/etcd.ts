// etcd: download with a pinned checksum, start, and a small client for its JSON gateway.
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { run, startProcess } from './proc.ts';

const VERSION = 'v3.7.5';
const SHA256: Record<string, string> = {
  'darwin-amd64.zip': 'ad1349e367ea960e42d8a13921bec96ed6295024f57a4c287a2a27a73c38495a',
  'darwin-arm64.zip': 'a081a6600666139ead6de9b0bc60e05781d59735f910e48c1bd447a4e530f7e1',
  'linux-amd64.tar.gz': 'c94423a71b2fd7ce4f291968ae7d7bc76194ee16b99d2d8a83001f25f64712b4',
  'linux-arm64.tar.gz': 'f213bf7cad661ff125d07dae8f9453425861a214e27946eab7d71babba20b9db',
  'windows-amd64.zip': '48c4cf4a13823cef7715c13de14e1709c555476c3eb5d47944fcb942ee926b4b',
};
const TOOLS = resolve(import.meta.dirname, '../../.tools');

let binary: Promise<string> | null = null;
export const etcdBinary = (): Promise<string> => (binary ??= fetchBinary());
async function fetchBinary(): Promise<string> {
  const os = process.platform === 'win32' ? 'windows' : process.platform, arch = process.arch === 'x64' ? 'amd64' : process.arch;
  const file = `${os}-${arch}.${os === 'linux' ? 'tar.gz' : 'zip'}`, name = `etcd-${VERSION}-${os}-${arch}`;
  const exe = join(TOOLS, name, os === 'windows' ? 'etcd.exe' : 'etcd');
  if (existsSync(exe)) return exe;
  const want = SHA256[file];
  if (!want) throw new Error(`no pinned etcd build for ${file}`);
  process.stderr.write(`Downloading etcd ${VERSION} (24 MB, once)\n`);
  const r = await fetch(`https://github.com/etcd-io/etcd/releases/download/${VERSION}/etcd-${VERSION}-${file}`);
  if (!r.ok) throw new Error(`etcd download failed: HTTP ${r.status}`);
  const data = Buffer.from(await r.arrayBuffer());
  if (createHash('sha256').update(data).digest('hex') !== want) throw new Error('the etcd download does not match its pinned checksum');
  const tmp = join(TOOLS, `tmp-${process.pid}`);
  await mkdir(tmp, { recursive: true });
  await writeFile(join(tmp, file), data);
  // Windows and macOS ship a tar that also reads zip files.
  await run(os === 'windows' ? join(process.env.SystemRoot ?? 'C:/Windows', 'System32/tar.exe') : 'tar', ['-xf', join(tmp, file), '-C', tmp]);
  await rename(join(tmp, name), join(TOOLS, name));
  await rm(tmp, { recursive: true, force: true });
  return exe;
}

export async function startEtcd(m: { name: string; dir: string; client: number; peer: number; advertise: number; cluster: string }): Promise<ChildProcess> {
  await mkdir(m.dir, { recursive: true });
  return startProcess('etcd', await etcdBinary(), [
    '--name', m.name, '--data-dir', join(m.dir, 'data'), '--listen-client-urls', `http://127.0.0.1:${m.client}`, '--advertise-client-urls', `http://127.0.0.1:${m.client}`,
    '--listen-peer-urls', `http://127.0.0.1:${m.peer}`, '--initial-advertise-peer-urls', `http://127.0.0.1:${m.advertise}`,
    '--initial-cluster', m.cluster, '--initial-cluster-state', 'new', '--heartbeat-interval', '100', '--election-timeout', '1000', '--log-level', 'error', '--snapshot-count', '10000',
  ], join(m.dir, 'etcd.log'));
}

const b64 = (s: string): string => Buffer.from(s).toString('base64');
const txt = (s: string | undefined): string => Buffer.from(s ?? '', 'base64').toString();
export interface Kv { key: string; value: string; mod: number; create: number; lease: string }
interface RawKv { key: string; value?: string; mod_revision?: string; create_revision?: string; lease?: string }
const kv = (r: RawKv): Kv => ({ key: txt(r.key), value: txt(r.value), mod: Number(r.mod_revision ?? 0), create: Number(r.create_revision ?? 0), lease: r.lease ?? '0' });

export type Compare = { key: string; mod: number } | { key: string; create: number };
export type Op = { put: string; value: string; lease?: string } | { del: string };

export class Etcd {
  private readonly endpoints: string[]; private readonly timeout: number; private at: Promise<number> | null = null;
  constructor(ports: readonly number[], timeout = 1500) { this.endpoints = ports.map((p) => `http://127.0.0.1:${p}`); this.timeout = timeout; }

  /**
   * The endpoint that leads. A follower would have to forward each request, and a lease renewal forwarded through a
   * half-broken network is how a healthy home loses its lease.
   */
  private async leader(): Promise<number> {
    if (this.endpoints.length === 1) return 0;
    const asked = await Promise.allSettled(this.endpoints.map(async (e) => {
      const s = await this.send<{ header: { member_id: string }; leader?: string }>(e, 'maintenance/status', {}, 700);
      return s.leader === s.header.member_id;
    }));
    const lead = asked.findIndex((a) => a.status === 'fulfilled' && a.value);
    if (lead < 0) throw new Error('etcd: none of the reachable members leads');
    return lead;
  }
  async call<T>(path: string, body: unknown): Promise<T> {
    const at = this.at ??= this.leader();
    try { return await this.send<T>(this.endpoints[await at]!, path, body, this.timeout); } catch (e) { if (this.at === at) this.at = null; throw e; }
  }
  private async send<T>(endpoint: string, path: string, body: unknown, timeout: number): Promise<T> {
    const r = await fetch(`${endpoint}/v3/${path}`, { method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(timeout) });
    const text = await r.text();
    if (!r.ok) throw new Error(`etcd ${path}: ${r.status} ${text.slice(0, 200)}`);
    return JSON.parse(text) as T;
  }
  /** Linearizable read. */
  async get(key: string): Promise<Kv | null> {
    const r = await this.call<{ kvs?: RawKv[] }>('kv/range', { key: b64(key) });
    return r.kvs?.[0] ? kv(r.kvs[0]) : null;
  }
  async list(prefix: string, page = 400): Promise<Kv[]> {
    const end = b64(prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1));
    const out: Kv[] = [];
    for (let from = prefix; ;) {
      const r = await this.call<{ kvs?: RawKv[]; more?: boolean }>('kv/range', { key: b64(from), range_end: end, limit: page });
      out.push(...(r.kvs ?? []).map(kv));
      if (!r.more) return out;
      from = `${out.at(-1)!.key}\0`;
    }
  }
  async txn(compare: Compare[], ops: Op[]): Promise<{ ok: boolean; revision: number }> {
    const r = await this.call<{ succeeded?: boolean; header: { revision: string } }>('kv/txn', {
      compare: compare.map((c) => ('mod' in c ? { key: b64(c.key), target: 'MOD', mod_revision: String(c.mod) } : { key: b64(c.key), target: 'CREATE', create_revision: String(c.create) })),
      success: ops.map((o) => ('put' in o ? { request_put: { key: b64(o.put), value: b64(o.value), ...(o.lease ? { lease: o.lease } : {}) } } : { request_delete_range: { key: b64(o.del) } })),
    });
    return { ok: r.succeeded ?? false, revision: Number(r.header.revision) };
  }
  async grant(ttl: number): Promise<string> { return (await this.call<{ ID: string }>('lease/grant', { TTL: String(ttl) })).ID; }
  /** Returns false when the lease no longer exists. */
  async renew(lease: string): Promise<boolean> {
    return Number((await this.call<{ result: { TTL?: string } }>('lease/keepalive', { ID: lease })).result.TTL ?? 0) > 0;
  }
}
