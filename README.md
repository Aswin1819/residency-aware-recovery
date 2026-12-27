# Residency-aware recovery

**If data may not leave a country, what can really survive losing its region, and how can the system prove what it kept, lost or refused to do?**

_The measurements have not been run on this version yet. The result goes here when they have._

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

_Not measured yet._

## Limits

- **Simulated.** One laptop, delays and cuts made by a proxy, 80 ms across the border and 10 ms in the country. Latencies are not predictions. The counts depend on the order of steps.
- **The report is complete up to the last receipt it names.** If the witness hid the newest receipts, only clients with signed answers could show it.
- **`silent` cannot be proven.** Without a receipt, nobody can say what is missing.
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
