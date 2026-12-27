import { post } from './lab.ts';
import type { Ack } from './core/report.ts';
import type { Send } from './workload.ts';

/** Sends to whichever site `where` names at that moment. */
export const siteSender = (where: () => number): Send => async (stream, key, body) => {
  const r = await post<{ status: 'acked' | 'refused' | 'unconfirmed'; why?: string; ack?: Ack }>(where(), '/write', { stream, key, body });
  if (!['acked', 'refused', 'unconfirmed'].includes(r.body.status)) return { result: 'unconfirmed', why: `HTTP ${r.code}` };
  return { result: r.body.status, ...(r.body.why ? { why: r.body.why } : {}), ...(r.body.ack ? { ack: r.body.ack, by: r.body.ack.by } : {}) };
};
