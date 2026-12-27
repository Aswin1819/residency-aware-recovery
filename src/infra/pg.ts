// PostgreSQL servers from npm-installed binaries. One prepared data directory is copied for every server.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, cp, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import pg from 'pg';
import { hashText } from '../core/seal.ts';
import { record, run, wipe } from './proc.ts';

async function binaries(): Promise<string> {
  const name = `@embedded-postgres/${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`;
  try { return dirname(((await import(name)) as { initdb: string }).initdb); } catch (cause) {
    throw new Error(`PostgreSQL binaries (${name}) are missing. Run "npm ci" again.`, { cause });
  }
}

export const pgUrl = (port: number, app = 'lab'): string => `postgresql://postgres@127.0.0.1:${port}/postgres?application_name=${app}`;

export class PgServer {
  readonly name: string; readonly dir: string; readonly port: number;
  constructor(root: string, name: string, port: number) { this.name = name; this.dir = join(root, name); this.port = port; }

  async start(settings: Record<string, string> = {}): Promise<void> {
    if (Object.keys(settings).length > 0) await appendFile(join(this.dir, 'postgresql.conf'), Object.entries(settings).map(([k, v]) => `${k} = '${v}'\n`).join(''));
    const bin = await binaries();
    // The server inherits these handles; a pipe would stay open for ever.
    const code = await new Promise<number | null>((ok, bad) => {
      spawn(join(bin, 'pg_ctl'), ['start', '-w', '-t', '60', '-D', this.dir, '-l', join(this.dir, 'server.log')], { stdio: 'ignore', windowsHide: true }).on('error', bad).on('exit', ok);
    });
    if (code !== 0) throw new Error(`${this.name} did not start: ${(await readFile(join(this.dir, 'server.log'), 'utf8').catch(() => '')).slice(-1500)}`);
    record(await this.pid(), 'postgres');
  }
  async stop(): Promise<void> {
    if (existsSync(join(this.dir, 'postmaster.pid'))) await run(join(await binaries(), 'pg_ctl'), ['stop', '-w', '-m', 'fast', '-D', this.dir]).catch(() => undefined);
  }
  async promote(): Promise<void> { await run(join(await binaries(), 'pg_ctl'), ['promote', '-w', '-D', this.dir]); }
  pid(): Promise<number> { return readFile(join(this.dir, 'postmaster.pid'), 'utf8').then((t) => Number(t.split('\n')[0]), () => 0); }
  /** Turns a copied directory into a streaming standby of another server. */
  async follow(viaPort: number, slotName: string): Promise<void> {
    await writeFile(join(this.dir, 'standby.signal'), '');
    await appendFile(join(this.dir, 'postgresql.conf'), `primary_conninfo = 'host=127.0.0.1 port=${viaPort} user=postgres application_name=${slotName}'\n`);
  }
}

/** A prepared data directory, made once per schema. */
export async function template(cache: string, schema: string, port: number): Promise<string> {
  const template = join(cache, `template2-${hashText(schema).slice(0, 12)}`);
  if (!existsSync(template)) {
    const making = new PgServer(cache, `making-${process.pid}`, port);
    await mkdir(cache, { recursive: true });
    await run(join(await binaries(), 'initdb'), ['-D', making.dir, '-U', 'postgres', '-A', 'trust', '-E', 'UTF8', '--locale=C', '--wal-segsize=4', '--no-sync']);
    await making.start({
      port: String(port), listen_addresses: '127.0.0.1', unix_socket_directories: '', shared_buffers: '24MB', max_connections: '40', max_wal_senders: '6',
      min_wal_size: '16MB', max_wal_size: '256MB', autovacuum_naptime: '30s', wal_keep_size: '64MB', hot_standby_feedback: 'on', TimeZone: 'UTC',
      // An error message may quote a row, so statements and details stay out of the server log.
      log_min_messages: 'warning', log_min_error_statement: 'panic', log_error_verbosity: 'terse',
    });
    const db = new pg.Client(pgUrl(port));
    await db.connect(); await db.query(schema);
    // Each database is about 300 files. Without the two templates a copy takes a third of the time.
    await db.query(`UPDATE pg_database SET datistemplate = false WHERE datname LIKE 'template%'`);
    await db.query('DROP DATABASE template0'); await db.query('DROP DATABASE template1'); await db.end();
    await making.stop();
    await rename(making.dir, template);
  }
  return template;
}
/** Creates the server's directory as a copy of the template. */
export async function prepare(cache: string, server: PgServer, schema: string): Promise<void> {
  await wipe(server.dir);
  await cp(await template(cache, schema, server.port), server.dir, { recursive: true });
  await appendFile(join(server.dir, 'postgresql.conf'), `port = '${server.port}'\n`);
}
