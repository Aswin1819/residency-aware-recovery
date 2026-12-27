# Study guide

Read this next to the code. It takes about three hours with the exercises.

## 1. The problem from first principles

**A copy is not a rescue.** To get a record back after a disaster you need three things in a place that survived: the
bytes, the key that opens them, and permission to be there. Remove any one and the record is gone.

- One region with three zones: all bytes and keys share one disaster.
- An encrypted copy abroad with the key at home: the bytes survive, the key does not. It looks like a backup until the day it is needed.
- A plain copy abroad: bytes and key survive, permission was never there.

**The rule decides, not the technology.** If a record may not leave in any form and the country has one region, nothing can
save it. No protocol changes that. An honest design says so beforehand and names the victims afterwards.

**Keys are small.** A second region costs as much as the first. A place that holds a few hundred bytes of keys costs almost
nothing, and it turns an encrypted copy abroad from useless into complete. This is the most useful idea in the project.

**You cannot count what you cannot see.** After the loss, survivors know what they have. They do not know what they lack,
because the list was in the region as well. So something about each write must leave *before* the client is told
"saved". That something is a receipt: a number and two hashes.

**Order matters.** Commit at home, then receipt abroad, then answer. This gives one direction only: every answer has a receipt.
A receipt without an answer is possible, if the crash comes between them. So the report speaks of *witnessed* writes, and
clients keep their signed answers.

## 2. Reading order

1. [src/core/policy.ts](src/core/policy.ts): the four classes, what each may send where, and what each write waits for.
2. [src/core/release.ts](src/core/release.ts): twenty lines that hold the main rule. `releasable` decides what may be
   acknowledged. `unnamedBound` turns the same rule round and says how much could be missing.
3. [src/core/seal.ts](src/core/seal.ts): the commitment C (needs the body and a random value to check) and E (needs only the ciphertext).
4. [src/core/receipts.ts](src/core/receipts.ts) and [src/core/classify.ts](src/core/classify.ts): the signed chain, and how a state is decided from evidence.
5. [src/site/lane.ts](src/site/lane.ts): the write path. Four loops per class: commit, copy, witness, release. They share only the marks.
6. [src/site/border.ts](src/site/border.ts): the only place where a record becomes a message.
7. [src/site/authority.ts](src/site/authority.ts): lease, epoch, and why the time is taken *before* the request is sent.
8. [src/site/recover.ts](src/site/recover.ts): `becomeHome` runs at the first start, after a restart and after a disaster. One path, so it is used every day.
9. [src/core/report.ts](src/core/report.ts): the signed report and `checkReport`, which trusts nothing but public keys.
10. [src/net/netsim.ts](src/net/netsim.ts), [src/net/scanner.ts](src/net/scanner.ts): distance, cuts, and the independent search for leaks.
11. [src/episode.ts](src/episode.ts): how truth is established without asking the system.

## 3. Decisions in one paragraph each

**Receipt per write, not just a counter** ([001](docs/decisions/001-where-the-proof-lives.md)). A counter tells how many are missing. A receipt also proves that a found copy
is the right one and, with a key tag, tells a reader that the version in front of them is old.

**etcd, not our own consensus** ([002](docs/decisions/002-consensus.md)). Leases, compare-and-write and linearizable reads are exactly what fencing needs.

**A lag budget, not "sync or async"** ([003](docs/decisions/003-when-a-place-is-unreachable.md)). Synchronous is budget 0. Asynchronous is a budget nobody wrote down. Writing it down
gives a loss bound, and a reason to refuse when it is used up.

**Keys at a small site at home** ([004](docs/decisions/004-where-keys-live.md)). Splitting the key in shares would remove trust in that site; it would also send a share across the border.

**Copies per class, through one guard** ([005](docs/decisions/005-how-copies-travel.md)). Physical replication cannot tell classes apart. It copies all or nothing.

## 4. What is easy to get wrong

- **The signed answer proves the write, not the rescue.** Do not sell it as a guarantee that data comes back.
- **Two fences.** Receipts are fenced by a transaction in etcd. Copies abroad are fenced by an epoch at the destination. The home also
  stops by its own clock. Class `silent` has no receipts, so in T1 only the clock protects it.
- **A new key must be stored at the key site first, and in that order.** Our first version stored it at home first; a restart could then have
  picked up a key that existed nowhere else.
- **Sequence numbers are text until you say otherwise.** The PostgreSQL driver returns `bigint` as a string. The first end-to-end run reported every
  copy as lost because of that. The state "lost" was wrong although no error appeared. That is why the tests compare every state
  with the databases.
- **A gap has to travel too.** Suppose recovery calls writes 101 to 104 lost. The next copy abroad then has to say "I go up to 104 and those four do not exist". Our first
  version waited for rows that would never come, and the class refused every write for ever. Every report was correct, so no check of the reports noticed.
  A test that asks "does every class take writes again?" did.
- **Move the clients in every design at the same moment.** In our first comparison, the PostgreSQL designs went on writing to the dying region a little longer
  than ours. That made them look worse than they are.
- **Finding damage is not enough.** Our recovery noticed a damaged row and left it where it was. Its number was then taken when the next write needed it, the site stopped, started again and stopped again: one bad row kept every
  class closed. Now such a row moves to a table of its own. A second review found this, in the code that fixed the findings of the first.
- **A log line is a copy.** So is an error message, a backup, an index in a foreign region and a support ticket.

## 5. Exercises

Each lab run needs ports 4500-4599. Predict first, then run.

1. Run `npm run demo T0`, then `T1`, then `T2`. Before each, write down what every class will show.
2. In `policy.ts`, give `homebound` a tagged receipt. Which test fails? What has become better for readers, and what is now visible abroad?
3. In `lane.ts`, remove the check `this.x.authority.valid()` from `release`. Run `node --test tests/failure/cutoff.test.ts`. Why is a check at the start of the request not enough?
4. In `classify.ts`, return `'kept'` whenever a copy has a plain body, without comparing C. Which unit test fails, and which real accident does it stand for? Then read the ablation "compare every copy with its receipt".
5. Set the receipt budget to 20 in `demo.ts` (`new Lab({ topology, budgets: { receipt: 20 } })`). What does the column "at most unnamed" say, and is it reached?
6. In `border.ts`, add `key: r.key` to the ciphertext branch. Three independent things should object. Which, and in what order?
7. Set `borderMs` in `lab.ts` to 100. Predict the median latency of `homebound` and of `silent`.

## 6. Answers

1. T0: `open` kept, `sealed` unreadable, `homebound` lost and named, `silent` unknown. T1: `sealed` becomes kept. T2: everything is kept.
2. The unit test of the border guard fails, because it expects no tag. Readers can now be told "this record was lost" and no longer only "unknown". Abroad one can see which writes concern the same record.
3. Acknowledgements by the old home after the new one opened, mostly in class `silent`. The lease can end while a write waits. The decision has to be made at the moment of answering.
4. "Each state needs its own evidence". It stands for a damaged or replaced copy, for example an old backup restored under a newer number.
5. 20. Usually it is not reached in a sudden loss, because few writes are in flight. If the witness is unreachable first, it is.
6. The unit test of the guard (list of fields). Then the constraint in the database abroad, which rejects the row, so writes stop. Then the scanner, because the key crossed the border before the database could reject it. The third one matters most: the constraint alone comes too late.
7. `homebound` waits for one to two border round trips (200 ms each) because batches do not overlap. `silent` in T1 does not wait for the border at all and stays the same.

## 7. Interview questions

**What survives losing a region if data may not leave the country?** Only what has its bytes and its key in another place that the rule allows. With one region and
no permitted copy, nothing. The design can still say exactly what was lost.

**Why not just use three zones?** They protect against a zone. The disaster in question is larger than the region.

**Then why not a second region at home?** If you can have one, take it. Synchronous PostgreSQL replication to it lost nothing in our runs and was faster than this
project. What remains is what happens while the link to it is down: stop, or go on and lose the proof.

**So your system lost to the simple one?** For that topology, on durability and latency, it was no better. It adds the statement about what is missing, refusal per class instead of for everything, and answers
for countries that have only one region.

**Your receipts leave the country. Is a hash of personal data not personal data?** That is a legal question, and I do not claim an answer. Technically the hash includes 32 random bytes that never leave
with it, so it cannot be guessed. It still reveals counts and timing, and with tags also which writes belong together. For classes where even that is too much there is `silent`, and its price is shown.

**Why sign receipts?** The witness is abroad. It can delete or withhold, but it cannot invent a write or change one. The site abroad does have a signing key, because it may be home of `open`. So a receipt
also has to be signed by a site that may be home of its class. A review found that this check was missing in the first version. A shortened chain is contradicted by any client's signed answer beyond its end.

**What if the witness and the clients both stay quiet about a missing end?** Then nobody knows. The report is complete relative to the head of the chain, and says which head.

**Why is "lost" different from "unreadable"?** An unreadable record comes back if the key turns up. Destroying ciphertexts would be a mistake. A lost record comes back only if the region does.

**How do you prevent split brain?** Three layers: the receipt transaction checks the holder; copy destinations refuse old epochs; the home stops answering when its lease ends on its own clock.

**Clocks lie.** Only the rate of one local clock matters, over three seconds, not agreement between clocks. A paused process is covered because validity is checked at the moment of answering. A pause between that check
and the network card is not covered. Receipted classes do not depend on this: their receipt was accepted under the lease.

**What about a write that got a receipt but no answer?** It is in the report with its true state. The client knows that it had no answer. The report does not claim that it was acknowledged.

**Why not Merkle roots only?** To name single writes you need the leaves. If the leaves stay in the region they are lost with it. At high volume I would send roots abroad and the leaves to the key site.

**What does a write cost?** One to two border round trips for receipted classes, about 160 ms at the median with an 80 ms round trip. Sending the next batch before the last one is confirmed would bring it near one round trip. The copy travels at the same time, so for `sealed` it costs nothing extra.
That also means that for a class with a synchronous copy, the receipt adds proof but no durability.

**How do you know that nothing leaked?** I do not know it in general. I planted markers in every body and record key, and searched all traffic across the border and all files abroad for them in several encodings. The encryption keys are searched for in all files abroad, and in traffic from the moment the test
knows them, which is just after the start. Compressed data would be missed.

**Could B1 ask A1 for plain data?** Requests between sites are signed, and the form of the answer depends on who asks. B1 gets what B1 may have. The test tries it.

**What breaks first at scale?** The receipts: about 60 to 450 bytes per write in etcd, depending on how many share a batch, which is meant for a few gigabytes. Then the single writer per class.

**What if the key site is stolen?** Whoever also gets the copies abroad can read `sealed`. Splitting the key would fix that. See decision 004.

**What if both places at home are destroyed?** `sealed` is unreadable, `homebound` is lost. The witness still has the receipts, but no one in the country is left to sign a report in this design.

**Why should I believe numbers from a laptop?** For latency, do not. The delays are set by me. The counts of lost, named and leaked writes do not depend on the size of the machine, but on the order of steps.

## 8. Two minutes, spoken

"Imagine a country with one cloud region and a rule that some data may not leave. The region is destroyed. Two questions follow: what can survive, and how would you even know what is missing?

I sorted data into four classes by what may leave: everything, a ciphertext, only a receipt, or nothing. Then I built the write path so that each class waits for what it needs, and destroyed the region under load.

The first finding is simple. An encrypted copy abroad is worthless if its key was in the region. Putting a few hundred bytes of keys in a second place at home made every one of those records readable again. You do not need a second region for that.

The second finding is about proof. Before a client hears 'saved', a receipt with no content goes to a witness abroad. After the disaster the survivor reads the receipts, compares them with the copies it can find, and signs a report that says for each write: kept, unreadable or lost. I checked those reports against what the clients had really been told, with crashes at eight named steps.

I also compared it with plain PostgreSQL. If you have a second region at home, synchronous replication lost nothing either and was three to five times faster per write. The trouble starts when it is set to carry on alone after a timeout and the link fails first: then it lost 52 to 80 writes per class in each run, and nobody could say which.

I missed two of my own targets. Writes take about 160 milliseconds instead of 100, and opening again takes up to 12 seconds instead of 10. The first one I can explain: receipts travel one batch at a time. I left both numbers in.

It all runs on one laptop with simulated distance, so the latencies mean little. The counts are the result."

## 9. Resume bullets

Personal project; every number was measured on one laptop with simulated regions.

- Built a personal project that studies losing a region when data may not leave the country: per-class replication, receipts without content and a signed recovery report. In 18 simulated losses it named all 2,227
  acknowledged writes that could no longer be read, out of 6,353, with no wrong statement (Node.js, TypeScript, PostgreSQL, etcd).
- Showed that keeping only the encryption keys at a second place in the country made 596 of 596 encrypted records recoverable, against 0 of 557 with the key in the lost region.
- Compared it with six PostgreSQL replication setups and published where the simple one wins (31-48 ms against 154-162 ms median write); proved nine safeguards by removing each one.
