# Design

This is an engineering study, not legal advice. "May not leave" below means a rule written in this project's policy
file. Nothing here says what any law permits, including whether a receipt or a ciphertext may cross a border.
Regions, distance and disasters are simulated on one laptop.

## Problem

A country has one main region. Some data may not leave the country. The region is destroyed: machines, disks and logs.
Two things are then hard:

1. **Surviving.** A record survives only if its bytes *and* the key to read them exist somewhere else that the rule allows.
2. **Knowing.** The list of what was acknowledged was in the region too. Survivors can see what they have, but not what
   they are missing.

In 2026 AWS confirmed permanent loss of data held only in its Bahrain region after damage to several zones
([InfoQ](https://www.infoq.com/news/2026/09/aws-middle-east-data-loss/)). The link to residency rules in that article is
commentary, not a confirmed cause, and is not claimed here.

## What is different here

Placement by data class, quorums inside a jurisdiction, witnesses, encrypted copies, fenced failover and signed logs all
exist. CockroachDB documents that restricted placement cannot survive its region. Informix and GitHub (2018) listed lost
writes *from the old primary's log*. Nimble (OSDI 2023) uses an external ledger to detect stale state. We did not find a
tool that does the following, after a short search: **witness a payload-free receipt outside the region before each
acknowledgement, so that after the region and its log are destroyed the survivors can name every write that was kept, lost
or unreadable, by data class, and check that list against what clients were really told.**

## Words

| Word | Meaning |
|---|---|
| A1, A2 | the main region, and a second place in the same country |
| B1, C1 | two regions abroad |
| Receipt | sequence number and two hashes with random blinding; no name, size or content |
| Witness | etcd with one member in A1, B1 and C1; stores receipts and who is in charge |
| Lag budget | how many writes a required place may be behind when a write is acknowledged |

## Data classes

| Class | Body abroad | Encrypted copy abroad | Receipt abroad |
|---|---|---|---|
| `open` | yes | yes | yes, with a key tag |
| `sealed` | no | yes, key stays in the country | yes, with a key tag |
| `homebound` | no | no | yes, without a key tag |
| `silent` | no | no | no |

A key tag is a keyed hash of the record's key. It lets a survivor say "this record had a newer version that was lost",
and it reveals abroad that two writes concern the same record. The four classes are examples, not legal categories.

## What exists in the country besides A1

| Topology | A2 holds |
|---|---|
| T0 | nothing |
| T1 "key site" | keys only, a few hundred bytes, and room to restore into |
| T2 "second region" | keys and every record |

## Requirements

- R1 An acknowledged write is reported correctly after A1 is destroyed.
- R2 No body, record key or encryption key goes where its class forbids, in data files, database logs, application logs,
  backups or traffic, also during recovery.
- R3 At most one home acknowledges writes at any time.
- R4 If a required place cannot be reached, the write is refused with a reason. The system never quietly weakens a rule.
- R5 Reads after recovery do not pretend: a lost record is not "never existed", and an old version is marked stale.

**Non-goals:** multi-writer regions, SQL features, loss of two regions at once, hostile operators in the home country,
real key hardware, legal classification.

## Size

50-300 writes/s of about 600 bytes. One receipt is 60 to 450 bytes in etcd, depending on how many writes share a batch, so 10 million writes need 1 to 4 GB there: above that,
receipts must be folded into roots, with leaves kept elsewhere. Round trips: 10 ms in the country, 80 ms across the border.
On the laptop: four PostgreSQL servers, three etcd members, four or five Node processes, about 1 GB of memory.

## Chosen design

```mermaid
flowchart LR
  C[Client] --> S1
  subgraph country
    subgraph A1
      S1[Site] --> P1[(PostgreSQL<br/>2 zones)]
    end
    S2[A2 site: keys,<br/>in T2 also records]
  end
  subgraph abroad
    S3[B1 store: open bodies,<br/>ciphertext]
    W[(etcd witness:<br/>receipts, epoch)]
  end
  S1 -- "keys, records" --> S2
  S1 -- border guard --> S3
  S1 -- receipts --> W
```

**One rule for acknowledgement.** Every class has its own gapless sequence. Each place reports how far its copy goes.
A write is acknowledged when each required place is at most its lag budget behind it. Budget 0 means the place must
have the write. A finite budget bounds the loss by construction. If the bound would be exceeded, writes are refused.

**Receipt.** `C = SHA-256(class, seq, random 32 bytes, key, body)` and `E = SHA-256(class, seq, ciphertext)`. The random part
travels only with the body, so C cannot be guessed. C proves that a found body is the acknowledged one. E proves that a
ciphertext is the right one even when nobody can open it. Receipts are chained and signed by the home site. A signature counts only if
the signer may be home of that class, so the site abroad cannot write history for `sealed`, `homebound` or `silent`.

**Authority.** A key in etcd bound to a lease names the home; an epoch number only grows. Receipts are appended in a
transaction that checks both, so an old home cannot add any. The old home also stops when its lease runs out on
its own clock. Copy destinations and its own database refuse older epochs. A2 waits until it has seen no home for one second after the
lease (3 s) ended, so that A1 can take the role back after a short loss of the witness.

**Recovery.** (1) Wait for the lease to end, raise the epoch. (2) Tell copy destinations to refuse the old epoch. (3) Read the
receipts, which can no longer change. (4) Fetch copies, open them in the country, compare with C and E. (5) Give every receipt
one state. (6) Sign the report, store it with the witness. (7) Open each class.

| State | Meaning |
|---|---|
| kept | a body matching C is held by the new home |
| unreadable | a ciphertext matching E exists, but no allowed place has its key |
| lost | no matching copy exists |

If the recovering site may not open or serve a class under the policy, it refuses to, and the refusal is in the report. A copy that fails
its check does not hide a good one elsewhere; it is set aside and never served. The report is stored abroad, so for `silent` it contains no numbers at all.

A receipt can exist for a write whose client never got an answer. The report therefore says "witnessed", and a client
proves its own acknowledgement with the signed answer it holds. Beyond the last receipt the report states a number: at most
this many further writes may have been acknowledged.

**Border guard.** One module builds every message that leaves the country, from an allow-list of fields per class. The store
abroad has a database constraint that rejects a body or record key for a class that is not `open`. Logs that leave carry only event codes and
numbers, and nothing about `silent`. The log of a site abroad never contains what a client sent. Clients in the country do not send a
forbidden body to a site abroad either, even when it is the only one left. Independently, a scanner searches all traffic across the border and all files abroad for markers planted in the data.

## Invariants

| | Invariant |
|---|---|
| I1 | acknowledged and unnamed writes after a loss ≤ receipt lag budget (0 by default) |
| I2 | acknowledged writes lost ≤ copy lag budget, for classes with a required copy outside A1 |
| I3 | every state in the report is true |
| I4 | nothing forbidden abroad |
| I5 | no acknowledgement by an old home after the new home opens |
| I6 | a sealed write is acknowledged only if its key is already stored at the key site |
| I7 | a read never returns an old or missing record as if nothing were wrong; with key tags it names the record, without them it says "possibly" |

## Failure modes

| Failure | Behaviour |
|---|---|
| A1 destroyed | recovery as above |
| A1 cut off, still running | stops acknowledging when the lease ends; may return its records later; the report is amended |
| Border link down | classes needing a receipt or copy abroad are refused; T2 `silent` continues until the lease ends |
| A2 unreachable | `homebound` and `silent` are refused in T2; `open` and `sealed` continue with the copy in B1 |
| Site crashes between commit, copy, receipt and answer | the client sees "unconfirmed"; the write may exist, and the receipt decides |
| Recovery crashes | starts again under a new epoch and reaches the same result |
| Witness loses its majority | nothing can be acknowledged after the lease ends |

## Targets, set before measuring

1. 0 acknowledged writes missing from the report with budget 0; never more than the budget otherwise.
2. 0 wrong states, 0 markers abroad, 0 double homes.
3. T1 keeps 100% of acknowledged `sealed` writes; T2 keeps 100% of all classes.
4. Each class that can be served is open again within 10 s of the loss.
5. Median write latency at most one border round trip plus 20 ms.

Result: 1, 2 and 3 were met. 4 was missed (up to 11.7 s) and 5 was missed (154-190 ms against 100 ms). See the README.

## Experiments

1. **Comparison.** Same writes, region destroyed: six designs on stock PostgreSQL and T0, T1, T2. Also with the link to the second place
   failing shortly before the loss, because disasters are not polite.
2. **Lag budget.** Latency against unnamed writes for budgets 0, 20, 100 and none.
3. **Cut off and return.** Double homes, refused writes, returned records.
4. **Crash points.** Kill at each step of a write and of a recovery.
5. **Removed safeguards.** Break each invariant once and show that a check notices.
