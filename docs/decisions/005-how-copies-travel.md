# 005 How copies travel

**Context.** PostgreSQL can copy a whole server, but a rule applies to each class.

| Option | Core x3 | Learn x3 | Safe x3 | Orig x2 | Simple x2 | Runs x2 | Total |
|---|---|---|---|---|---|---|---|
| A. Ship each class separately from the site, through one guard | 5 | 4 | 4 | 4 | 3 | 5 | **63** |
| B. PostgreSQL physical replication | 2 | 3 | 4 | 1 | 5 | 5 | 49 |
| C. PostgreSQL logical replication with filters | 4 | 3 | 4 | 2 | 3 | 4 | 51 |

**A.** For: the place that decides also sends; one module to check; budgets per class. Against: our own code instead of proven replication.

**B.** For: proven and fast. Against: everything goes everywhere, including catalogs and old row versions. Used for zones inside A1, where that is allowed, and in the baselines.

**C.** For: proven, can filter. Against: encryption and receipts would still need our code, and a changed filter leaks silently.

**Decision: A.** **Would change it:** a product rather than a study would start from C and keep the guard and the receipts.
