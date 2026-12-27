# 004 Where the encryption keys live

**Context.** A ciphertext abroad helps only if a key survives the same disaster.

| Option | Core x3 | Learn x3 | Safe x3 | Orig x2 | Simple x2 | Runs x2 | Total |
|---|---|---|---|---|---|---|---|
| A. Full copy of the keys at a small site in the country | 5 | 4 | 4 | 3 | 5 | 5 | **65** |
| B. Key split 2-of-3 across A1, A2 and abroad | 5 | 4 | 4 | 4 | 2 | 4 | 59 |
| C. Only inside the region | 1 | 3 | 3 | 1 | 5 | 5 | 43 |
| D. Multi-region key abroad | 4 | 2 | 1 | 1 | 5 | 5 | 43 |

**A.** For: a few hundred bytes turn total loss into full recovery. Against: whoever takes the key site and the copies abroad can read them.

**B.** For: no single surviving place can read anything. Against: a share crosses the border, which is one more thing a rule may forbid; more code.

**C.** For: nothing to protect elsewhere. Against: the copy is unreadable in exactly the disaster it was made for. Measured as a baseline and in T0.

**D.** For: easiest. Against: the key leaves the country.

**Decision: A.** **Would change it:** a threat model in which the key site is not trusted: then B.
