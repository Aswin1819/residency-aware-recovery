# 001 Where the proof lives

**Context.** After the region is gone, something outside it must know what was acknowledged. That something may not contain the data.

| Option | Core x3 | Learn x3 | Safe x3 | Orig x2 | Simple x2 | Runs x2 | Total |
|---|---|---|---|---|---|---|---|
| A. Receipt per write, witnessed abroad before the answer | 5 | 5 | 5 | 4 | 3 | 4 | **67** |
| B. Only the highest sequence number abroad | 3 | 3 | 4 | 2 | 5 | 5 | 54 |
| C. Signed receipt kept only by each client | 3 | 3 | 2 | 3 | 5 | 5 | 50 |
| D. Replication lag from monitoring | 1 | 2 | 1 | 1 | 5 | 5 | 34 |

**A.** For: names each write and can check a copy that turns up later. Against: a border round trip per batch; reveals counts and timing.

**B.** For: nearly free; tells how many are missing. Against: cannot tell a damaged or replaced copy from the real one, nor which records are stale.

**C.** For: no central store. Against: complete only if every client comes forward.

**D.** For: already there. Against: an estimate that is wrong exactly when the link fails first.

**Decision: A.** **Would change it:** if volume made receipts too large: B plus Merkle roots, with the leaves kept in the country. Clients also get signed answers, so C comes for free as a cross-check.
