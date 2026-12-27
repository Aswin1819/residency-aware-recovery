# 003 When a required place is unreachable

**Context.** The usual choices are "stop" or "carry on and hope". Both appear in practice.

| Option | Core x3 | Learn x3 | Safe x3 | Orig x2 | Simple x2 | Runs x2 | Total |
|---|---|---|---|---|---|---|---|
| A. Lag budget per place and class, then refuse | 5 | 5 | 5 | 4 | 4 | 5 | **71** |
| B. Always wait for every place | 4 | 3 | 5 | 1 | 5 | 5 | 58 |
| C. Fall back to fewer copies after a timeout | 2 | 3 | 1 | 1 | 4 | 5 | 38 |

**A.** For: one number states the largest possible loss; 0 gives B. Against: someone must choose the number.

**B.** For: simple and safe. Against: every write pays for the slowest place.

**C.** For: stays available. Against: the loss is unbounded and nobody is told. It is a baseline here.

**Decision: A.** **Would change it:** nothing in this scope. The default is budget 0.
