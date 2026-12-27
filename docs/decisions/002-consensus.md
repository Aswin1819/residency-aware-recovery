# 002 Which consensus implementation

**Context.** Receipts and the current home need a store that survives the region and cannot disagree with itself.

| Option | Core x3 | Learn x3 | Safe x3 | Orig x2 | Simple x2 | Runs x2 | Total |
|---|---|---|---|---|---|---|---|
| A. etcd, one member per region | 5 | 4 | 5 | 3 | 4 | 4 | **64** |
| B. rqlite, one member per region | 4 | 3 | 4 | 3 | 4 | 4 | 55 |
| C. PostgreSQL synchronous standby abroad | 3 | 3 | 3 | 2 | 4 | 5 | 49 |
| D. Write our own Raft | 4 | 5 | 2 | 3 | 1 | 5 | 51 |

**A.** For: leases, compare-and-write transactions and linearizable reads are what fencing needs; mature. Against: a 24 MB download outside npm.

**B.** For: small, SQL. Against: no leases; those would be our own code.

**C.** For: no new part. Against: no election and no fencing.

**D.** For: instructive. Against: a mistake there would undermine every other claim.

**Decision: A.** **Would change it:** if a small in-country witness set were required, the same etcd could run there with no change to the protocol.
