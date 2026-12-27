// Who is home. One key in etcd, bound to a lease; the epoch only grows.
import type { Place } from '../core/policy.ts';
import type { Compare, Etcd } from '../infra/etcd.ts';
import { sleep } from '../infra/proc.ts';

export interface HomeRecord { place: Place; epoch: number }
/** Written when the home moves to another place, removed when the report about that move is stored. */
export interface Pending { previousHome: Place; previousEpoch: number }

export class Authority {
  epoch = 0;
  private lease = '';
  private until = 0;
  private revision = 0;
  private held = false;
  private readonly etcd: Etcd; private readonly place: Place; private readonly ttl: number; private readonly checksClock: boolean;
  onLost: () => void = () => undefined;
  constructor(etcd: Etcd, place: Place, ttlSeconds: number, checksClock = true) { this.etcd = etcd; this.place = place; this.ttl = ttlSeconds; this.checksClock = checksClock; }

  /** The lease is counted from before the request was sent, so it always ends here before it ends at the witness. */
  valid(): boolean { return this.held && (!this.checksClock || performance.now() < this.until); }
  /** Conditions that make a transaction fail once somebody else has become home. */
  guard(): Compare[] { return [{ key: '/auth', create: this.revision }]; }

  /** Returns null while another home still holds the lease. With `onlyIfLast`, also when another place was home since. */
  async acquire(onlyIfLast = false): Promise<{ previous: HomeRecord | null; pending: Pending | null } | null> {
    if (await this.etcd.get('/auth')) return null;
    const home = await this.etcd.get('/home'), pendingKv = await this.etcd.get('/pending');
    const previous = home ? JSON.parse(home.value) as HomeRecord : null;
    if (onlyIfLast && previous && previous.place !== this.place) return null;
    let pending = pendingKv ? JSON.parse(pendingKv.value) as Pending : null;
    if (!pending && previous && previous.place !== this.place) pending = { previousHome: previous.place, previousEpoch: previous.epoch };
    const epoch = (previous?.epoch ?? 0) + 1;
    const sent = performance.now();
    const lease = await this.etcd.grant(this.ttl);
    const r = await this.etcd.txn([{ key: '/auth', create: 0 }, { key: '/home', mod: home?.mod ?? 0 }], [
      { put: '/auth', value: JSON.stringify({ place: this.place, epoch }), lease },
      { put: '/home', value: JSON.stringify({ place: this.place, epoch } satisfies HomeRecord) },
      ...(pending ? [{ put: '/pending', value: JSON.stringify(pending) }] : []),
    ]);
    if (!r.ok) return null;
    this.epoch = epoch; this.lease = lease; this.revision = r.revision; this.until = sent + this.ttl * 1000 - 100; this.held = true;
    void this.keep();
    return { previous, pending };
  }

  private async keep(): Promise<void> {
    while (this.held) {
      await sleep((this.ttl * 1000) / 4);
      const sent = performance.now();
      try {
        if (!await this.etcd.renew(this.lease)) { this.lose(); return; }
        this.until = sent + this.ttl * 1000 - 100;
      } catch { if (this.checksClock && performance.now() >= this.until) { this.lose(); return; } }
    }
  }
  lose(epoch = this.epoch): void { if (this.held && epoch === this.epoch) { this.held = false; this.onLost(); } }
}
