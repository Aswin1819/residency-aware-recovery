// Every port the lab uses, 4500-4599. A shift lets two labs exist, for example in tests.
export const PORTS = {
  pg: { a1p: 4510, a1s: 4511, a2: 4512, b1: 4513 },
  etcd: { a1: 4520, b1: 4522, c1: 4524 },
  etcdPeer: { a1: 4521, b1: 4523, c1: 4525 },
  site: { a1: 4530, a2: 4531, b1: 4532 },
  net: 4540,
  link: {
    a1_a2: 4541, a1_b1: 4542, a2_b1: 4543, a2_a1: 4544, a2_etcd_b1: 4545, a2_etcd_c1: 4546,
    peer_a1: 4547, peer_b1: 4548, peer_c1: 4549, a2_pg_a1: 4550, b1_pg_a1: 4551, b1_etcd_c1: 4552,
  },
} as const;
