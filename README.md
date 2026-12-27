# Residency-aware recovery

**If data may not leave a country, what can really survive losing its region, and how can the system prove what it kept, lost or refused to do?**

Only data that has **its bytes and its key** in another place the rule allows. Nothing else can be saved. It can be named, if a receipt without content may leave.
Over 18 simulated losses of a region (9 of them with a network failure first), clients held 6,353 confirmations for writes of the three classes that keep a receipt:

- **2,227 of those writes did not survive in readable form. The signed report named every one of them**, and no reported state was wrong. Plain PostgreSQL replication has no such report.
  The fourth class, `silent`, may not leave even a receipt. In T0 and T1 all 9,979 of its writes were lost, and nobody can list them.
- **A few hundred bytes of keys at a second place in the country saved every encrypted record** (596 of 596). With the key only in the lost region, 0 of 557 could be read.
- **If the country has a second region, plain synchronous PostgreSQL also lost nothing, and it was faster**: median write 31-48 ms against 154-162 ms here, and open again after 3.2-3.5 s (3 s of that a fixed wait)
  against 9-12 s. When it was set to carry on alone and the link failed before the region did, it lost 52-80 writes per class and run without a trace.

```mermaid
flowchart LR
  C[Client] -- write --> S1
  subgraph home [the country]
    subgraph A1 [region A1, destroyed in the tests]
      S1[Site] --> P1[(PostgreSQL,<br/>two zones)]
    end
    S2[A2: keys only,<br/>or a full second region]
  end
  subgraph abroad
    B1[(B1: open bodies,<br/>ciphertext)]
    W[(Witness: etcd in three regions,<br/>receipts without content)]
  end
  S1 -- keys, copies --> S2
  S1 -- border guard --> B1
  S1 -- "receipt, before the answer" --> W
  W -. after the loss .-> S2
  B1 -. ciphertext comes home .-> S2
  S2 --> R[Signed report:<br/>kept, unreadable, lost]
```

This is an engineering study, **not legal advice**. "May not leave" means a rule in this project's
[policy file](src/core/policy.ts). Nothing here says what a law permits. **Regions, distance, partitions and disasters are simulated on one laptop.**

## Quick start

Needs Node.js 24 or newer. PostgreSQL 18 comes with `npm ci`. The first run also downloads etcd (24 MB, checksum pinned). No Docker, no accounts.

```bash
npm ci && npm run demo
```

The demo writes under load, destroys region A1 with its disks, and prints the signed report. It takes under a minute. `npm run demo T0` shows a country
with nothing else in it, `T2` one with a second region. `npm test` runs everything on ports 4500-4599 on localhost.

## How it works

Four example classes of data, by what may leave the country:

| Class | May leave | A receipt abroad contains |
|---|---|---|
| `open` | everything | number, two hashes, key tag |
| `sealed` | ciphertext, never the key | number, two hashes, key tag |
| `homebound` | only a receipt | number, one hash |
| `silent` | nothing | there is none |

1. **One rule for every answer.** Each class has its own unbroken numbering. A write is acknowledged when every required place is at most
   its *lag budget* behind. The default budget is 0. [Twenty lines](src/core/release.ts) decide this, and the same lines give the largest possible loss.
2. **A receipt before the answer.** It holds hashes with random blinding, so the content cannot be guessed. After the loss it proves that a copy is
   the right one, or that something is missing.
3. **Keys first.** A new key is used only after the key site has stored it.
4. **One border guard** builds everything that leaves, from a list of allowed fields. The database abroad has a constraint of its own. An
   independent scanner searches traffic and files abroad for planted markers. For `silent`, not even a count leaves.
5. **One home.** An etcd lease and a growing epoch. Receipts of an old home fail, its copies are refused, and it stops by its own clock.
6. **Honest reads.** After recovery a record can be `current`, `stale`, `lost` or `unknown`. It is never just "not found".
7. **Refusal, not degradation.** If a required place is unreachable, the class that needs it is refused with a reason. The others go on.

More: [design](docs/design.md) · [scored decisions](docs/decisions/README.md) · [study guide](LEARN.md)

## Evidence

One laptop (AMD Ryzen 7 250, 14.7 GB, Windows 11, Node 24.15), 27 December 2026. **Regions, delays, cuts and disasters are simulated.** Border round trip 80 ms, in the
country 10 ms. 16 clients write 600-byte records, 4 per class. 3 runs per cell. Raw data and an [HTML report](results/report.html) are in [results](results).

**Region destroyed without warning.** Per class: share of *acknowledged writes* that the new home can read. An acknowledged write is one that the lost region confirmed to a client.
Clients stop using that region at the same moment in every design.

| Design | open | sealed | homebound | silent | Forbidden data abroad | Median write¹ | Open again² |
|---|---|---|---|---|---|---|---|
| One region, two zones | 0% | 0% | 0% | 0% | none | 1-19 ms | never |
| Asynchronous copy abroad | 99% | 99% | 99% | 99% | **bodies of 3 classes** | 1-2 ms | 3.3-3.4 s |
| The same, encrypted, key in the region | 0% | 0% | 0% | 0% | **ciphertext of 2 classes** | 1-2 ms | never |
| Synchronous encrypted copy abroad, key also at a second place | 100% | 100% | 100% | 100% | **ciphertext of 2 classes** | 92-107 ms | 3.3-3.7 s |
| Second region at home, synchronous | 100% | 100% | 100% | 100% | none | 31-44 ms | 3.2-3.4 s |
| This project T0: nothing else at home | 100% | 0%³ | 0%³ | 0% | none | 154-181 ms | 7.9-9.1 s (`open`) |
| This project T1: key site | 100% | 100% | 0%³ | 0% | none | 156-170 ms | 9.6-10.9 s |
| This project T2: second region | 100% | 100% | 100% | 100% | none | 154-162 ms | 9.3-11.7 s |

¹ Range over runs and classes of the per-run median; for this project without `silent`, which waits for no receipt (4-7 ms in T0 and T1, 48-53 ms in T2). ² From the loss to the first acknowledged write. The PostgreSQL designs wait a fixed 3 s and promote the standby, with no detection or fencing. This project waits for a real lease to end. ³ Every one of these writes is named in the report.

**The link to the second place fails four seconds before the loss**

| Design | Acknowledged writes lost, per class and run | Named |
|---|---|---|
| Asynchronous copy abroad | 320-372 | no report |
| Second region, synchronous | 0; it stops answering all writes | no report |
| Synchronous encrypted copy abroad, key also at a second place | 0; it stops answering all writes | no report |
| Second region, carries on alone after about 2.5 s | 52-80 | no report |
| T1 | `open`, `sealed`: 0, new ones refused with a reason. `homebound`: 184-189. `silent`: 1,062-1,134 | all except `silent` |
| T2 | 0; only `homebound` and `silent` are refused | nothing to name |

**Lag budget for receipts** (`homebound`, T1). *Unnamed* = acknowledged, lost and missing from the report. In these runs the witness is unreachable for two seconds before the loss.

| Budget | Median write | Unnamed per run | The report says "at most" |
|---|---|---|---|
| 0 (default) | 162-172 ms | 0 | 0 |
| 20 | 5-6 ms | 7-20 | 20 |
| 100 | 4-6 ms | 88-100 | 100 |
| none | 5 ms | 176-280 | unknown |

**Cut off but still running.** *Double home* = acknowledgements by the old home after the first one by the new home. Asynchronous copy: 193-198 per run. Second region with fallback: 200-231.
Strict synchronous: 0. This project: 0. After A1 came back, all 81-84 `homebound` writes per run that the T1 report had called lost were found, checked against their receipts and accepted.

**Crashes.** A process killed at 8 named steps of a write or a recovery, in 11 situations, each in T1 and T2 (22 cases, 3,321 acknowledged writes with receipts): 0 unnamed, 0 wrong states, 0 misleading reads of `open` and `sealed`, 0 double homes, 0 leaks,
and every class took writes again.

**Each safeguard is needed.** [Nine safeguards](src/ablation.ts) are switched off one at a time. Each time a check fails that passes with it, for example 179 unnamed writes without receipts and 44 unreadable ones when
the key is stored late. CI repeats this.

**Targets set before measuring:** no unnamed write, no wrong state, no leak, no double home, `sealed` complete in T1, everything complete in T2: **met**. Open again within 10 s: **missed** (up to 11.7 s).
Median write at most 100 ms: **missed** (154-190 ms over both scenarios), because receipts of one class are sent one batch at a time and a write often waits for the batch before it.

**Spoiled runs:** 4 of 134. The simulator crashed with a Node error known on this computer, and the runs were repeated. Twice the measuring program itself stopped without a message and was started again. The first spoiled run was counted as a failure of the design until repeats showed the cause; the note is in
[compare.json](results/compare.json). A run in which something fails *after* the loss for any other reason is reported and never repeated. There was none.

**Which version was measured:** all of it at commit `c088c01`, except the crashes, which were repeated after a later fix. That fix concerns damaged rows and who may call internal routes, so the other numbers were not measured again.
The tests, including all nine safeguards, pass on the final version.

### Which one to use

- A second region in the country: **synchronous PostgreSQL**, unless you need the list of losses, or refusal per class instead of for everything.
- One region, and ciphertext may leave: **a synchronous encrypted copy abroad with the key at a second place at home**. This is simple and faster than this project. Test that the key is really there.
- Mixed rules, or data that may not leave even encrypted: then the classes, the guard and the receipts of this project start to pay.

## Limits

- **Simulated.** One laptop, delays and cuts made by a proxy, 80 ms across the border and 10 ms in the country. Latencies are not predictions. The counts depend on the order of steps.
- **The report is complete up to the last receipt it names.** If the witness hid the newest receipts, only clients with signed answers could show it.
- **`silent` cannot be proven.** Without a receipt, nobody can say what is missing, and what a returned region brings back cannot be checked. It stays there and is not taken over (567-629 writes per run in T1).
- **Receipts and tags reveal something:** how many writes happen and when, and with tags which writes concern the same record.
- **The scanner finds planted markers** in plain, base64, hex and UTF-16 form. It would miss compressed or otherwise changed data.
- **Sites are trusted to sign honestly.** The site abroad cannot forge receipts for classes it may not serve, but whoever holds a home site's signing key can.
- **The key site is trusted.** Whoever holds it and the copies abroad can read `sealed`. Keys lie in PostgreSQL here, not in key hardware.
- **One disaster at a time.** Losing A1 and A2 together loses everything that needs the country.
- **After recovery there is less protection.** `homebound` then has one place left. Going back to A1 is not automated.
- **Four classes, one writer per class, one process per site.** Not meant for production use.

## Prior work

The parts are known. [CockroachDB](https://docs.cockroachlabs.com/docs/stable/data-domiciling) places data by jurisdiction and documents that restricted placement cannot survive its region.
[Spanner](https://docs.cloud.google.com/spanner/docs/data-residency) lists which metadata may sit elsewhere. [Informix](https://help.hcl-software.com/hclinformix/15.0/admin/ids_admin_0870.html) and
[GitHub in 2018](https://blog.github.com/news-insights/company-news/oct21-post-incident-analysis/) listed lost writes from the old primary's log, which must still exist for that.
[Nimble](https://www.usenix.org/conference/osdi23/presentation/angel) uses an external ledger to detect stale state. The motivation was the
[loss of data in AWS regions in the Middle East in 2026](https://www.infoq.com/news/2026/09/aws-middle-east-data-loss/); we do not claim that residency rules caused it.

What we did not find, after a short search, is a report per write and data class that still works when the region **and its log** are gone, checked against what clients
had been told. No code was copied.

Built with AI assistance (Claude Code). MIT licence.
