// The rules: what each class of data may do, and what a write needs before it is acknowledged.
export const STREAMS = ['open', 'sealed', 'homebound', 'silent'] as const;
export type Stream = (typeof STREAMS)[number];
export type Place = 'a1' | 'a2' | 'b1';
export type Topology = 'T0' | 'T1' | 'T2';
export const COUNTRY: Record<Place, string> = { a1: 'A', a2: 'A', b1: 'B' };

export interface ClassRule {
  /** What may leave the country: the body, only a ciphertext, or nothing. */
  abroad: 'body' | 'ciphertext' | 'nothing';
  /** What a receipt abroad may contain. A tagged receipt also links versions of the same record. */
  receipt: 'tagged' | 'opaque' | 'none';
}
export const RULES: Record<Stream, ClassRule> = {
  open: { abroad: 'body', receipt: 'tagged' },
  sealed: { abroad: 'ciphertext', receipt: 'tagged' },
  homebound: { abroad: 'nothing', receipt: 'opaque' },
  silent: { abroad: 'nothing', receipt: 'none' },
};

/** A write is acknowledged when, for every requirement, at least one place is at most `lag` writes behind it. */
export interface Requirement { anyOf: (Place | 'witness')[]; lag: number }
export interface Budgets { receipt: number; copy: number }
/** A budget this large means the place gets its copy but is never waited for. */
export const NO_LIMIT = 1e9;

export const sameCountry = (a: Place, b: Place): boolean => COUNTRY[a] === COUNTRY[b];

/** May `to` receive this class from `from`, and in what form? */
export function formFor(stream: Stream, from: Place, to: Place): 'body' | 'ciphertext' | 'nothing' {
  return sameCountry(from, to) ? 'body' : RULES[stream].abroad;
}

/** May this place act as the home of a class, that is, read and serve its bodies? */
export const mayServe = (stream: Stream, place: Place): boolean => COUNTRY[place] === 'A' || RULES[stream].abroad === 'body';

/** Which places get a copy of a class while A1 is home. */
export function copyPlaces(stream: Stream, home: Place, topology: Topology): Place[] {
  if (home !== 'a1') return home === 'a2' && RULES[stream].abroad !== 'nothing' ? ['b1'] : [];
  const places: Place[] = [];
  if (topology === 'T2') places.push('a2');
  if (RULES[stream].abroad !== 'nothing') places.push('b1');
  return places;
}

export function requirements(stream: Stream, home: Place, topology: Topology, budgets: Budgets): Requirement[] {
  const out: Requirement[] = [];
  if (RULES[stream].receipt !== 'none' && budgets.receipt < NO_LIMIT) out.push({ anyOf: ['witness'], lag: budgets.receipt });
  const places = copyPlaces(stream, home, topology);
  if (places.length > 0 && budgets.copy < NO_LIMIT) out.push({ anyOf: places, lag: budgets.copy });
  return out;
}
