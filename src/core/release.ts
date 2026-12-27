// The acknowledgement rule and the loss bound that follows from it.
import type { Place, Requirement } from './policy.ts';

export type Marks = Partial<Record<Place | 'witness', number>>;

/** The highest sequence number that may be acknowledged, given how far each place has got. */
export function releasable(committed: number, needs: Requirement[], marks: Marks): number {
  let limit = committed;
  for (const n of needs) limit = Math.min(limit, Math.max(...n.anyOf.map((p) => marks[p] ?? 0)) + n.lag);
  return limit;
}

/** How many writes beyond the last receipt may have been acknowledged. null: no limit is known. */
export function unnamedBound(head: number, needs: Requirement[], marks: Marks): number | null {
  const limit = releasable(Infinity, needs, marks);
  return limit === Infinity ? null : Math.max(0, limit - head);
}
