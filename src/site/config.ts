import type { Budgets, Place, Topology } from '../core/policy.ts';

export interface SiteConfig {
  place: Place; topology: Topology; budgets: Budgets; dir: string;
  port: number; pg: string; etcd: number[]; peers: Partial<Record<Place, number>>;
  priv: string; pubs: Record<string, string>; ttl: number;
  /** This site takes over when nobody is home. */
  candidate: boolean; firstHome: boolean;
  /** Safeguards to switch off, for the experiments that show each one matters. */
  broken: string[];
  failpoint?: string;
}
