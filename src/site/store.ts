// Everything a site keeps in its own PostgreSQL.
import pg from 'pg';
import type { Stream } from '../core/policy.ts';

// Sequence numbers stay far below 2^53. Without this they arrive as text, and '9' > '10'.
pg.types.setTypeParser(20, Number);

export interface Row {
  stream: Stream; seq: number; epoch: number;
  key: string | null; body: string | null; blind: Buffer | null;
  kid: string | null; ct: Buffer | null; c: Buffer; e: Buffer | null; tag: Buffer | null;
}
/** The first rows that together stay below about a megabyte, and at least one. */
export function fitting(rows: Row[], max = 1_000_000): Row[] {
  let size = 0, n = 0;
  while (n < rows.length && (n === 0 || size < max)) { size += (rows[n]!.body?.length ?? 0) + (rows[n]!.ct?.length ?? 0); n++; }
  return rows.slice(0, n);
}
const COLS = 'stream, seq, epoch, key, body, blind, kid, ct, c, e, tag';

export class Store {
  readonly pool: pg.Pool;
  constructor(url: string) {
    this.pool = new pg.Pool({ connectionString: url, max: 8 });
    this.pool.on('error', () => undefined);
  }
  private async insert(db: pg.ClientBase | pg.Pool, rows: Row[], epoch = 2 ** 31 - 1, taken = 'DO NOTHING'): Promise<number> {
    if (rows.length === 0) return 0;
    const col = <K extends keyof Row>(k: K): Row[K][] => rows.map((r) => r[k]);
    return (await db.query(`WITH allowed AS (SELECT 1 FROM meta WHERE k = 'epoch' AND v::int <= $12 FOR SHARE)
      INSERT INTO journal (${COLS}) SELECT u.* FROM allowed, unnest($1::text[], $2::bigint[], $3::int[], $4::text[], $5::text[], $6::bytea[], $7::text[], $8::bytea[], $9::bytea[], $10::bytea[], $11::bytea[]) AS u
      ON CONFLICT (stream, seq) ${taken}`, [col('stream'), col('seq'), col('epoch'), col('key'), col('body'), col('blind'), col('kid'), col('ct'), col('c'), col('e'), col('tag'), epoch])).rowCount ?? 0;
  }
  /** New writes of the home. Fails if a newer home has fenced this database, or if a number is already taken. */
  async append(rows: Row[], epoch: number): Promise<void> {
    if (await this.insert(this.pool, rows, epoch) !== rows.length) throw new Error('an append was fenced off');
  }
  /** Rows that recovery has checked. A row here that differs was damaged or is another write, so it is replaced. */
  async adopt(rows: Row[]): Promise<void> {
    const cols = COLS.split(', ').slice(2), list = (t: string): string => `(${cols.map((c) => `${t}.${c}`).join(', ')})`;
    const replace = `DO UPDATE SET ${cols.map((c) => `${c} = excluded.${c}`).join(', ')} WHERE ${list('journal')} IS DISTINCT FROM ${list('excluded')}`;
    for (let i = 0; i < rows.length; i += 500) await this.insert(this.pool, rows.slice(i, i + 500), undefined, replace);
  }

  /** Takes rows that failed their check out of use. They are kept, because someone may want to look at them. */
  async setAside(stream: Stream, seqs: number[]): Promise<void> {
    if (seqs.length > 0) await this.pool.query('WITH bad AS (DELETE FROM journal WHERE stream = $1 AND seq = ANY($2::bigint[]) RETURNING *) INSERT INTO set_aside SELECT * FROM bad', [stream, seqs]);
  }

  /** Accepts shipped rows only from the newest known epoch and only directly after what is already here. */
  async receive(stream: Stream, epoch: number, after: number, upTo: number, rows: Row[]): Promise<{ mark: number } | { stale: number }> {
    const db = await this.pool.connect();
    try {
      await db.query('BEGIN');
      const known = Number((await db.query<{ v: string }>(`SELECT v FROM meta WHERE k = 'epoch' FOR SHARE`)).rows[0]?.v ?? 0);
      if (epoch < known) { await db.query('ROLLBACK'); return { stale: known }; }
      const mark = (await db.query<{ seq: number }>('SELECT seq FROM marks WHERE stream = $1 FOR UPDATE', [stream])).rows[0]?.seq ?? 0;
      if (after !== mark) { await db.query('ROLLBACK'); return { mark }; }
      await this.insert(db, rows);
      await db.query('INSERT INTO marks VALUES ($1, $2) ON CONFLICT (stream) DO UPDATE SET seq = excluded.seq', [stream, upTo]);
      await db.query('COMMIT');
      return { mark: upTo };
    } catch (e) { await db.query('ROLLBACK').catch(() => undefined); throw e; } finally { db.release(); }
  }
  /** After this returns, rows of an older epoch are refused and none is in progress. */
  async fence(epoch: number): Promise<number> {
    const r = await this.pool.query<{ v: string }>(`INSERT INTO meta VALUES ('epoch', $1) ON CONFLICT (k) DO UPDATE SET v = greatest(meta.v::int, excluded.v::int)::text RETURNING v`, [String(epoch)]);
    return Number(r.rows[0]!.v);
  }
  async rows(stream: Stream, after: number, limit: number): Promise<Row[]> {
    return (await this.pool.query<Row>(`SELECT ${COLS} FROM journal WHERE stream = $1 AND seq > $2 ORDER BY seq LIMIT $3`, [stream, after, limit])).rows;
  }
  async latest(stream: Stream, key: string): Promise<Row | null> {
    return (await this.pool.query<Row>(`SELECT ${COLS} FROM journal WHERE stream = $1 AND key = $2 ORDER BY seq DESC LIMIT 1`, [stream, key])).rows[0] ?? null;
  }
  async last(stream: Stream): Promise<number> {
    return (await this.pool.query<{ m: number | null }>('SELECT max(seq) AS m FROM journal WHERE stream = $1', [stream])).rows[0]?.m ?? 0;
  }
  async marks(): Promise<Partial<Record<Stream, number>>> {
    return Object.fromEntries((await this.pool.query<{ stream: Stream; seq: number }>('SELECT stream, seq FROM marks')).rows.map((r) => [r.stream, r.seq]));
  }
  async setMark(stream: Stream, seq: number): Promise<void> {
    await this.pool.query('INSERT INTO marks VALUES ($1, $2) ON CONFLICT (stream) DO UPDATE SET seq = greatest(marks.seq, excluded.seq)', [stream, seq]);
  }
  /** Returns the stored key, which is the older one if the name was already taken. */
  async addKey(kid: string, dek: Buffer): Promise<Buffer> {
    await this.pool.query('INSERT INTO keys VALUES ($1, $2) ON CONFLICT DO NOTHING', [kid, dek]);
    return (await this.pool.query<{ dek: Buffer }>('SELECT dek FROM keys WHERE kid = $1', [kid])).rows[0]!.dek;
  }
  async keys(): Promise<{ kid: string; dek: Buffer }[]> { return (await this.pool.query<{ kid: string; dek: Buffer }>('SELECT kid, dek FROM keys ORDER BY made_at, kid')).rows; }
  async getMeta(k: string): Promise<string | null> { return (await this.pool.query<{ v: string }>('SELECT v FROM meta WHERE k = $1', [k])).rows[0]?.v ?? null; }
  async setMeta(k: string, v: string): Promise<void> { await this.pool.query('INSERT INTO meta VALUES ($1, $2) ON CONFLICT (k) DO UPDATE SET v = excluded.v', [k, v]); }
}
