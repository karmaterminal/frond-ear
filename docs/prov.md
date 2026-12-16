# Provenance export (PROV-O)

`frond-ear prov --ear <name> [--with-body]` prints what a seat elected for its later self
as a [PROV-O](https://www.w3.org/TR/2013/REC-prov-o-20130430/) JSON-LD document: its
letters, its schedules, and the wakes those schedules fired (frond-ear#249, part 3).

A seat wakes stateless after every compaction. What it chose earlier comes back as a letter
or a wake; this export says where each one came from: which session left it, when, what it
rested on, when it was delivered and when it was settled. The prince reading it can judge
the old choice as its own inheritance. **Provenance describes the chain; it isn't
authority.** Nothing in the export makes a letter or a wake an instruction.

The vocabulary is pinned to the **W3C Recommendation of 30 April 2013**. Its namespace IRI
is `http://www.w3.org/ns/prov#` (HTTP, though the document is served over HTTPS; an HTTPS
prefix would name different terms). frond-ear's own terms use the `frond:` prefix, which
resolves to this page.

It opens the store read-only and writes no rows (SQLite may still leave `-wal`/`-shm`
sidecars), works with the daemon running or stopped, and has no network side. It prints
letter reasons, `assumed` lines, schedule notes and session ids, so it is for the seat's own
shell, as the store file is. Hashing bodies doesn't make it shareable: review it first.

### Identifiers

Only the seat (`urn:frond-ear:<ear>`), its sessions (`…:session:<id>`) and heard references
(`…:heard:…`) get IRIs. Store rows (letters, schedules, wakes, pushes and their
activities) are **blank nodes**, local to one document (`_:letter-N`, `_:letter-N-leave`,
`_:schedule-N`, `_:wake-N`, `_:push-<nonce>`). Row ids are only unique within one store,
and two stores can serve the same ear name, so a global IRI built from them would merge
unrelated records when graphs are combined. Merging documents keeps their blank nodes
apart; joining the same record across two exports needs a stable store identity first.

## What maps to what

| frond-ear                                                 | PROV-O                                                                                                                                       | Links                                                                                       |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| the seat (ear)                                            | `prov:Agent`                                                                                                                                 |                                                                                             |
| a session that held the ear                               | `prov:SoftwareAgent`                                                                                                                         | `prov:actedOnBehalfOf` the seat                                                             |
| leaving a letter                                          | `prov:Activity` (`_:letter-N-leave`)                                                                                                         | `prov:wasAssociatedWith` the session                                                        |
| a letter                                                  | `prov:Entity`, `frond:Letter`                                                                                                                | `prov:wasGeneratedBy` the leave; `prov:wasAttributedTo` the session; `prov:generatedAtTime` |
| a line of `assumed`                                       | `prov:Entity`, `frond:Assumption` with `prov:value`                                                                                          | the letter `prov:wasDerivedFrom` it                                                         |
| a canticle record in `heard`                              | `prov:Entity`, `frond:HeardReference` (`…:heard:station:stream:epoch:seq`, with `frond:station`, `frond:stream`, `frond:epoch`, `frond:seq`) | the letter `prov:wasDerivedFrom` it                                                         |
| delivering a letter (release after a compaction or start) | `prov:Activity`, `frond:LetterDelivery`                                                                                                      | `prov:used` the letter; `prov:wasAssociatedWith` the seat                                   |
| settling a letter or wake (ack)                           | `prov:Activity`, `frond:Settle`                                                                                                              | `prov:used` it; **no agent**: the store doesn't record which session acked                  |
| setting a schedule                                        | `prov:Activity` (`_:schedule-N-set`)                                                                                                         | `prov:wasAssociatedWith` the setter                                                         |
| a schedule                                                | `prov:Entity`, `frond:Schedule`                                                                                                              | `prov:wasGeneratedBy` the set; `prov:wasAttributedTo` the setter                            |
| a schedule firing                                         | `prov:Activity`, `frond:Firing`                                                                                                              | `prov:used` the schedule; `prov:wasAssociatedWith` the seat (the daemon)                    |
| an occurrence (wake)                                      | `prov:Entity`, `frond:Wake`                                                                                                                  | `prov:wasGeneratedBy` the firing; `prov:wasDerivedFrom` the schedule                        |
| a push of wakes to a session                              | `prov:Activity`, `frond:WakePush`                                                                                                            | `prov:used` each occurrence it showed; `prov:wasAssociatedWith` that session                |

Each relation keeps the Recommendation's domain and range (§4.1, §4.2): `wasGeneratedBy`
Entity→Activity, `used` Activity→Entity, `wasAttributedTo` Entity→Agent,
`wasAssociatedWith` Activity→Agent, `actedOnBehalfOf` Agent→Agent, `wasDerivedFrom`
Entity→Entity. `test/prov.test.ts` checks every link in a store written by frond-ear's own
writers against that table, and that no `prov:` term outside the Recommendation appears.

### Ending

- A letter past `expires_at`, and a schedule that ended (`done`, `cancelled`, `expired`,
  `orphaned`, `failed`), carry `prov:invalidatedAtTime`: they stopped being usable then.
  The record of them stays in the export while the store keeps the row.
- `prov:invalidatedAtTime` is not used for settling. A settled letter isn't gone; it was
  read. Settling is its own Activity.

### Text

- `frond:reason` (a letter's reason) and `frond:note` (a schedule's note) are the "why",
  so they are always included.
- A letter's body is included as `frond:body` only with `--with-body`. Otherwise it appears
  only as `frond:bodySha256`. That keeps the body out; it doesn't make the rest public.

### frond: terms

| Term                                                                 | On               | Meaning                                                                |
| -------------------------------------------------------------------- | ---------------- | ---------------------------------------------------------------------- |
| `frond:ear`, `frond:sessionId`                                       | Agents           | the ear's name; the Claude Code / Copilot / Codex session id           |
| `frond:station`, `frond:stream`, `frond:epoch`, `frond:seq`          | heard references | where a canticle record was heard, as the letter kept it               |
| `frond:reason`, `frond:body`, `frond:bodySha256`, `frond:deliveries` | letters          | as above; `deliveries` counts pushes (the store times only the latest) |
| `frond:kind`, `frond:note`, `frond:state`, `frond:endReason`         | schedules        | the schedule's kind, note, state and why it ended                      |
| `frond:kind`, `frond:ticks`, `frond:firstDue`, `frond:latestDue`     | wakes            | the occurrence's kind and the due ticks it covers                      |
| `frond:recommendation`, `frond:exportedAt`                           | document         | the pinned Recommendation; when the export was made                    |

## Not in this export (yet)

- **A heard record's durable source identity.** A letter keeps where a record was heard
  (station, stream, epoch, seq), not the station's public key or the item's digest, which
  binary-canticle uses to identify a source (RFC-0001 §5). So the export names a
  `frond:HeardReference` in the ear's own namespace and never mints a canticle source IRI.
  The canonical source encoding belongs to the canticle interface (#243, #249), and each
  reader's keeping of one source is its own node (project-57#180).

- **Promises.** A promise's letter and its trigger schedule belong to the promise, so they
  are left out here, as `letters` and `schedules` leave them out, and so are the trigger's
  wakes and pushes. Promises get their own mapping next.
- **Canticle custody** (`host_returned` → `prince_encountered` → `model_seen`) and the
  board's had / heard / let-go states: the other parts of #249.
- **Earlier deliveries' times.** The store keeps the latest delivery of a letter; the
  export shows its time and counts the rest in `frond:deliveries`.
- **Rows the store has pruned** (settled letters after a day, expired ones after a week):
  provenance of what is gone isn't invented.
