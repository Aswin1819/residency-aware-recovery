import { post } from './lab.ts';
import { mayServe } from './core/policy.ts';
import { PORTS } from './infra/ports.ts';
import type { Ack } from './core/report.ts';
import type { Send } from './workload.ts';

/** Sends to whichever site `where` names at that moment. The clients are in country A, so they too must not send a body across the border. */
export const siteSender = (where: () => number): Send => async (stream, key, body) => {
  if (where() === PORTS.site.b1 && !mayServe(stream, 'b1')) return { result: 'refused', why: 'policy' };
  const r = await post<{ status: 'acked' | 'refused' | 'unconfirmed'; why?: string; ack?: Ack }>(where(), '/write', { stream, key, body });
  if (!['acked', 'refused', 'unconfirmed'].includes(r.body.status)) return { result: 'unconfirmed', why: `HTTP ${r.code}` };
  return { result: r.body.status, ...(r.body.why ? { why: r.body.why } : {}), ...(r.body.ack ? { ack: r.body.ack, by: r.body.ack.by } : {}) };
};
