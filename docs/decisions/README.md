# Scored decisions

Each option is scored 1-5. Weights: solves the core problem x3, learning value x3, correctness and safety x3,
originality x2, simplicity x2, runs on this machine x2 (maximum 75).

| Decision | Chosen |
|---|---|
| [001 Where the proof lives](001-where-the-proof-lives.md) | Receipt per write, witnessed abroad before the answer |
| [002 Which consensus implementation](002-consensus.md) | etcd, one member per region |
| [003 When a required place is unreachable](003-when-a-place-is-unreachable.md) | Lag budget per place and class, then refuse |
| [004 Where the encryption keys live](004-where-keys-live.md) | Full copy of the keys at a small site in the country |
| [005 How copies travel](005-how-copies-travel.md) | Ship each class separately from the site, through one guard |
