# Filesystem and sync design

Build a complete local filesystem first. Add synchronization as a filesystem of its own: a Store built from a local Store and one logical authority per shared tree, holding the authority's tree with a durable journal of pending local edits applied. Use the same client engine and persistence format across runtimes. This document defines the target architecture; implementation and migration are separate work.

**Glossary**

| Term | Meaning |
| --- | --- |
| Store | The primitive a backend implements: nodes addressed by the backend's own IDs. Modeled on a real filesystem. |
| Volume | The interface a consumer program holds, like `node:fs`: paths, over exactly one Store. |
| Tree | One shared filesystem with one root and one authority history. Its identity is the root's entity ID. |
| Replica | One device's copy of a tree, with a permanent replica ID the engine generates on first open. |
| Authority | The one service per tree that accepts or rejects proposals, orders accepted changes, and keeps the history and content. |
| Bootstrap | Fetching a complete snapshot of the tree's metadata at one cursor, to start from or to recover when history has expired. |
| Cursor | An opaque bookmark in a tree's history. The engine stores the cursor of the last batch it installed and asks for changes after it. |
| Generation | A replica's current bootstrap generation. Every proposal carries it; an old generation is refused until the replica bootstraps again. |
| Entity | A replicated file, directory or symlink with a global ID that survives moves. In the synced Store, an entity's ID is its node ID. |
| Hash | SHA-256 of a file's bytes; how content is referenced everywhere. |
| Content | A file's bytes described without holding them: the hash and the size. |
| Edit | One local journal record: the operations of one call on the synced Store, with their before-state and dependencies. |
| Operation | One create or update addressed by entity ID. Edits and proposals are made of them. |
| Proposal | One request to the authority: operations plus the exact base they were authored against, under a generation, with an immutable ID. |
| Outcome | The authority's verdict on a proposal: accepted with a cursor, rejected with a reason and cursor, or bootstrap required. |
| Change, batch | What the authority actually committed: full entity states or deletions, grouped per accepted proposal and delivered in cursor order. |
| Accepted | The last authority state this replica has installed, held as entity metadata in the engine's state. |
| Pending | Local edits not yet retired by an installed acceptance. |
| Synced Store | `engine.store`: accepted state with pending edits applied. The filesystem consumers use, through a Volume. |
| Conflict | A preserved version: local work the authority refused, kept with its bytes until dismissed. Never blocks sync. |
| Detach, purge | Removal sets an entity's parent to null; the authority deletes it after its retention period. |

**Why a redesign**

The current `packages/fs` syncs one replicated table between two Stores that share a seam, where a remote peer is just another Store. Rows carry a version with an author tag, deletions are tombstone rows in the same table, private subtrees are mount rows, and the host keeps the replica ID, both cursors and a discard flag in slots of its own. Writes are guarded by compare-and-set against whatever the peer holds at push time, which was already found insufficient: a guard taken at push time cannot tell a write that is merely stale from one that competes with another author, so the push guard was removed and conflicts were left to structural recovery rules such as revive, rename and re-parent, plus two whole-store resets. The model has no durable record of what state an edit was authored against, so it cannot preserve a losing edit, cannot explain a rejection, and cannot keep a replica usable while its own history is unsettled.

This design keeps a durable accepted baseline and a journal of pending intent with the exact base each edit was authored against, one filesystem-aware authority that rebases by identity and decides atomically, a tree that always converges to the authority while losing work is preserved with its bytes, and engine-owned state in the engine's own storage instead of in the replicated table or the host. Store and Volume are plain filesystem primitives with no sync vocabulary. The old package stays until the new one is implemented and migration is designed.

**Responsibilities**

| Part | Owns |
| --- | --- |
| `Store` | Filesystem primitives over the backend's own IDs, implemented by each backend. |
| `Volume` | The consumer interface: paths, file contents, directories, links, metadata, change notification. |
| `Node` | A filesystem node and its identity in its Store. No cursors or tombstones. |
| Sync engine | A Store: the accepted baseline, the pending journal, lazy file bytes, preserved versions, transfers, and recovery. |
| Authority | Filesystem-aware rebasing, tree invariants, atomic acceptance, ordering, and retained history. |

A Volume always sits on exactly one Store. What varies is the Store beneath it:

```ts
volume(idbStore(name))                                        // local only
volume(synced({ storage: idbStore(name), authority }).store)  // synced
volume(remoteStore(url))                                      // remote only
```

Store is the least a backend must implement, modeled on a real filesystem; it is not the place to guard against how it is used. Volume is judged by what a consumer program needs. Decisions in both are made out of necessity: a change goes in only when the design breaks without it. [store.ts](../packages/neo-fs/store.ts) and [volume.ts](../packages/neo-fs/volume.ts) hold the contracts; the points that shape the rest of this document:

- A node ID is the backend's own identity for a node, separate from its name. It survives move, write, update and reopening, and may be reused after a removal.
- Whether two names are the same is the backend's to say, as on a filesystem that ignores case. The authority and the synced Store say: only when identical.
- A Store assumes it is the only writer of its backing storage. Opening a store once, the two-tab case, is the host's job.
- `write` is in place and may be seen half-done; an atomic replacement is a new file moved over the old one. `move` always replaces. `remove` takes a directory with everything beneath it in one call, and refusing a nonempty directory is Volume's rule.
- `flush` is per node. Until flushed, a crash may lose a change, leave a write half-done, or keep a later change without an earlier one; a move is kept whole or not at all.
- A store that changes on its own reports it through the optional `Store.watch`, a wake and not a log. Volume reports those as `remote` and writes through itself as `local`.
- `EAGAIN` says the data cannot be reached right now.

`NodeSpec.mode` represents owner/group/other rwx bits (`0..0o777`) for files and directories; symlinks have a fixed `0o777` mode. `Node` and `EntityData` share this representation. Special bits, ownership, and host access enforcement are outside the model. Mode is data: no Store call fails because of a node's mode, and native permission handling stays behind the backend. `Store.create` receives the mode explicitly and never defaults it: Volume creates files with `FILE_MODE` (`0o644`) and directories with `DIR_MODE` (`0o755`), an overwrite through `writeFile` keeps the existing mode, and no layer applies a umask, because the value is replicated verbatim and a umask default such as `0o666` would install world-writable files on every replica. A created entity's mode travels in its create operation; a later `chmod` collapses into that create when both are still pending.

`Store.update(id, { mode?, mtimeNs? })` sets writable metadata on files and directories. Volume resolves paths and symlinks for `chmod` and `utimes` before calling it. `write` maintains a file's size and modified time. A directory's modified time and size are backend-defined.

**The engine is a Store**

`synced` receives `storage`, a local Store, and an `authority`. It returns a controller whose `store` is the synced filesystem; the host wraps it with `volume()`. The controller also runs sync passes, reports status, and lists and dismisses preserved versions.

`storage` is the engine's private storage, managed through ordinary Store calls with no backend database access: its journal and state, and file bytes by hash. The private [state layout](../packages/neo-fs/sync-state.md) describes it. It is not a tree of the user's files, so nobody browses it, no name is reserved in the shared tree, and nothing depends on how the backend treats names: `a.txt` and `A.txt` are two files on every device. Any backend the platform has will do: IndexedDB in a browser, SQLite or a private directory elsewhere.

The synced Store meets the Store contract and is stronger where it can be:

- Its node IDs are entity IDs, and its root is `Authority.root`.
- A call that resolves is durable locally, so `flush` adds nothing. A reader never sees a half-done write, because the bytes are saved before the edit is recorded.
- `remove` detaches, in one edit, a file or a directory with everything beneath it.
- It implements `Store.watch`, reporting installed authority changes and the removal of refused local work.
- A file's size comes from its `Content`; its bytes are fetched on the first read.

The shared tree has no mount points: one authority, one root. A host that wants private data beside synced data keeps it in another Store; joining the two under one path space is host code, not part of this package.

**Startup**

Opening never uses the network. Fresh storage gets the private layout and a replica identity and returns an uninitialized replica: `status().initialized` is false, every call on the synced Store rejects with `EAGAIN`, and nothing exists to lose. Storage that holds state replays its journal before returning. Persisted state records the authority root; opening compares it with `Authority.root` and rejects a mismatch with `TREE_MISMATCH`, offline included. Pending work is never retargeted to another tree.

Bootstrap is one path. `sync()` runs it when no authority cursor is installed or when the authority answers bootstrap-required, and an interrupted bootstrap resumes on the next pass. A bootstrap is metadata only, so a fresh replica is usable after one snapshot, whatever the size of its files. Pre-existing files elsewhere carry no shared identity; adopting them is a migration tool's job, copying through a Volume after bootstrap.

**Reads and lazy content**

The visible tree is the accepted entities with pending edits applied. Listings, lookups and metadata are answered from the engine's state and never need the network once the replica is initialized.

A file's bytes are fetched from the authority on its first read, verified against the hash, kept, and returned. A large tree costs its metadata, not its bytes. The authority keeps only current content, so a null answer means the file has moved on: catch up, install, and read the bytes the newer state names. A read that cannot reach the authority rejects with `EAGAIN`; it never returns partial or empty bytes. Bytes of pending edits and preserved versions were written here and are always local. Which bytes to fetch ahead of a read, to keep, or to evict is a policy for later: the minimum fetches none until read and evicts none.

Modified time is local and never synced. It says when this replica's copy changed: a file edited elsewhere a week ago and installed today is modified today, here. For a file whose bytes are not local yet it is when the change arrived, and fetching the bytes later does not move it. An app that wants the time a person last edited a file keeps it itself. Timestamps are never conflict clocks.

**Writes**

For a mutating call on the synced Store:

1. Validate the operation against the visible tree.
2. Publish required content, then the edit, in the journal.
3. Show the updated tree and return. Submit the edit once its local prerequisites have been accepted and installed, or together with them when the rules below allow.

Derive each changed component from the edit's original base, including the complete intended location; leave untouched components at their accepted values. Pending work survives restart and may remain offline indefinitely.

| Event | Accepted content | Pending content | Visible file |
| --- | --- | --- | --- |
| Initially synchronized | A | None | A |
| Local save B | A | B | B |
| Local save C while B is submitted | A | B, C | C |
| Install authority acceptance of B | B | C | C |
| Install authority acceptance of C | C | None | C |

The table shows acceptance without rebasing. The authority may instead accept B as M. Install M from the canonical change feed before retiring B, then preserve C's original B-to-C intent; never relabel C as an M-to-C edit. An acknowledgment alone does not supply the accepted result or retire pending work.

A new file through a Volume is two Store calls, `create` then `write`, so two edits. A crash between them leaves an empty file, which syncs like any other. That is a known edge, as on a real filesystem.

**Change notification**

`Volume.watch` is one wake-style primitive: the entry at a path, its immediate entries for a directory, or everything beneath it with `recursive`. A delivery says the entry or listing is stale and carries no per-change detail, so bursts coalesce into bounded deliveries with a guaranteed trailing one. The event carries only its source, so an app can ignore its own writes: `local` is a write through this Volume, `remote` a change the store reported through `Store.watch`.

`volume(store)` knows which nodes its own calls touched and wakes after them. A plain backend changes only through those calls and implements no `Store.watch`. The synced Store does, and reports every entity whose visible state changed when an installation completes, including the removal of refused local work and the first bootstrap. `Store.watch` only wakes consumers; sync never depends on a delivery, since every edit is in the journal.

**Removal is detachment**

`remove` on the synced Store, for a file or a directory with contents, records one update that sets the entity's parent to null. Its base is that entity's before-state alone; the subtree keeps its identities and parent references and is never enumerated. The proposal, the journal record and the authority's check are all O(1), and a rejected detach involves one entity. Pending creates beneath it keep their dependencies and simply land in the detached tree; the detach does not depend on them.

Detached entities are unreachable from the root by construction, so the tree needs no filtering rule, no reserved trash name exists, and detached entities have no siblings to collide with. Only the subtree root has a null parent; its descendants keep their parents and are detached by ancestry. They stay in the engine's accepted entities until purged, and their cached bytes may be dropped. Restoring is one move back under a parent; browsing and restoring are deferred to a later interface.

Every replica installs a detachment. In the feed it is a put whose parent is null and whose ID is not the root; a purge is deletes. Bootstrap includes detached entities and their descendants.

Purging is the authority's retention policy, not a client operation, so clients have no delete operation. A purge deletes detached entities and arrives at replicas as ordinary deletion changes.

Concurrent work beneath a detached directory combines by identity like any ancestor move: it rides into the detached tree and stays recoverable at the authority until purge, rather than rejecting the removal. That replica sees its entry leave the tree, without notice.

A plain backend has nothing to detach into: its `remove` removes, and a failure may leave part of a directory removed.

**Preserved versions**

Journaled edits preserve affected before-state metadata and content hashes; applying their operations derives the after-state. They do not require tree snapshots. Pending writes store complete replacement bytes, not byte-level patches.

Conflicts never block and never wait for a person. The authority's state always installs. When a submission is rejected as a conflict or an invalid tree, or when an incoming change invalidates pending work, the engine captures the affected edits and their dependents as a preserved version, drops them from pending, and installs the authority state, all in one local transition. The tree never shows work the authority has refused. Unrelated work and the incoming cursor are unaffected. Operational errors never cause a capture; they are retried.

A preserved version holds only the losing side: for each affected entity, the local state that lost and the path it had, with the file bytes readable locally. What won is the tree itself, and the state the work started from is not kept. It is immutable from capture, appears in `conflicts()`, and stays until dismissed; there is no automatic expiry yet. Restoring needs no engine operation: the host writes it back through a Volume, a `writeFile` for a lost content edit, a `rename` for a lost move, as ordinary pending work against current state, which may lose again. `dismiss` releases the version and its bytes and is a no-op for unknown IDs. The winner is whoever synced first, not whoever edited last, so recovery UI should group preserved versions by the pass that produced them and restore in bulk.

There is no list of errors. A failed pass rejects `sync()` with the failure and the next pass retries. Apps that keep state in files treat their own save as provisional and read again on a `remote` wake.

**Authority contract**

| Operation | Contract |
| --- | --- |
| Bootstrap | A consistent snapshot of the shared tree's metadata, its identity, cursor `S`, and a replica submission generation. |
| Changes | Ordered accepted changes after a cursor, or an explicit bootstrap-required response. |
| Submit | A generation, immutable proposal ID, filesystem operations, and their exact base metadata; returns acceptance or rejection with the cursor at the decision. |
| Purge | Delete detached entities after the retention period, as ordinary deletion changes in the feed. Content for detached entities is retained until then. |
| Content transfer | Upload and download immutable content by hash; verify bytes before accepting references to them. |

Pending edits and submissions share `Operation`: create, or update selected fields. An edit to `/notes/a.txt`, a rename of `/notes` to `/text`, and an edit to `/text/a.txt` become three ordered edits: change F's content, change D's name, change F's content again. F retains its parent D and identity; descendant paths need no rewrite. Operations within one `Proposal` describe an atomic change, with each entity appearing at most once. Sequential edits remain ordered journal entries.

`Proposal.base` contains exactly the operated IDs: null for a create, complete before-state `EntityData` for an update. Base metadata is small; content is a hash and a size. It describes the author's input, not a strict guard on current state. Carrying it explicitly also covers intermediate local states that the authority never accepted verbatim, so no historical-state lookup is needed. The authority can use retained history and bytes, but must not assume its journal contains every client's intermediate state.

Keep necessary dependencies in the client journal: creation of a referenced entity, or an earlier edit whose result is the next edit's input. A renamed ancestor alone does not make an ID-based content write dependent on that rename. Submit dependent work after prerequisites are installed, retaining the original base. Once a request may have been sent, never change its base, operations, generation, or ID.

**Preparing submissions**

Edits stay separate journal records; these rules apply when a proposal is prepared, and they are permissions, not obligations. An engine that submits one edit per proposal satisfies the contract.

1. Collapse per entity. Consecutive pending edits to one entity become one operation: base from the earliest edit, intended values from the latest per component. Intermediate states carry no information, because bytes are opaque whole replacements and location and mode are whole values. A create followed by updates becomes one create; a create followed by a detach with nothing submitted cancels both locally, and the authority never learns the ID.
2. Bundle create-trees. A connected group of new entities, including collapsed updates on those same entities, may share one proposal. Nothing remote can touch an entity the authority has never seen, so such a group can only fail at its root, where every dependent fails anyway. An edit to a pre-existing entity goes in a proposal of its own and waits for its prerequisites to be installed, so a rejection always concerns one edit or one create-tree and needs no attribution from the authority.
3. Chunk along dependencies. A large group may be split into several proposals, provided every prerequisite is in the same or an earlier proposal. Later chunks wait for installation.
4. Fly independent groups concurrently. Proposals with no dependency between them may be in flight at once; the authority serializes them.
5. Retire together. An accepted proposal retires every edit it covered once canonical effects are installed, not before. A rejection captures every edit it covered and their dependents as one preserved version.

**Filesystem rebasing**

The authority compares base, intended result, and current state for each semantic component: content, location `(parent, name)`, and mode. Mode is one whole value, with no per-bit merge. A symlink's target is fixed at creation. A partial location update first derives the intended location from its base. If current equals base, apply the intended value; if current already equals the intended value, the change is satisfied. Otherwise competing values conflict. Different components can combine. A location update to parent null detaches; detached entities keep their name, are exempt from sibling-name validation, and may be re-attached anywhere except beneath their own subtree. An update never brings back a deleted entity. Creates require fresh identities, even when an old path is reused.

| Concurrent intent | Initial policy |
| --- | --- |
| Edit a file; move it or rename its ancestor | Combine by identity. |
| Different content replacements on one file | Conflict. Bytes are opaque in v1. |
| Change content; change mode on the same file | Combine; competing mode values conflict. |
| Different moves/renames of the same entity | Conflict on location. |
| Different entries claim one parent/name | Conflict on the occupied name. |
| Detach a directory; edit or add a descendant | Combine by identity: the work rides into the detached tree and remains recoverable. |
| Move A into B; move B into A | Reject the later proposal if it creates a cycle. |

After rebasing, validate authorization and the complete resulting tree: root, existence, directory parents, unique sibling names, and no cycles. Names follow Store's rule and are the same only when identical. Name replacement must explicitly detach or move the known occupant. Validate and commit against the same authority state. A stale proposal is not itself a conflict; incompatible intent is. `invalid-tree` diagnoses an invalid proposal and `conflict` an intent that cannot safely apply to current state; both mean the local work lost and is preserved. `missing-content` means the proposed bytes are not there: nothing lost, upload them again and propose under a new ID.

This uses OT's ideas of identity, intent, and rebasing, with one authority ordering accepted results. It does not require a transform for every operation sequence or a decentralized tree CRDT. Future content-specific merging belongs on the authority and need not change `Operation`; automatic byte merging is deferred.

Entities are compared by their data; there is no revision hash on the wire. A → B → A is the same state as A: equality tests state, not the absence of intervening operations. The opaque ordered `Cursor` governs catch-up. Neither belongs to a plain backend's Store.

Canonical state, outcome, and one `ChangeBatch` commit atomically, including an empty batch for an accepted no-op. Clients install those accepted effects, which may differ from the proposal. A rejection durably records its outcome and decision cursor without changing the tree; catch up to that position or later before capturing the preserved version. Repeated submissions return the original outcome without rerunning rebasing.

**Durability and recovery**

The private [state layout](../packages/neo-fs/sync-state.md) uses immutable journal segments, a periodic checkpoint, content files by hash, and unpublished temporary writes. Publish content before its referencing segment through write, flush, move, and directory flush. Segments can contain several events; ordinary saves never rewrite a growing checkpoint. Store needs no physical append primitive.

The local checkpoint covers recorded events, not synchronized edits. The separate authority cursor advances when accepted effects are installed. Acknowledgment awaiting catch-up remains pending even when covered by the local checkpoint. Compaction retains required records and bytes, publishes a durable checkpoint, then collects covered segments. Recovery replays the uncovered tail without repeating network requests.

Installing authority state is one journal event: it puts and deletes entities, advances the cursor, retires the edits the batches accepted, and captures any preserved version they displace. No file bytes are needed for it, so a batch is visible whole or not at all and installation never waits on a transfer. Bootstrap is the same event from an empty accepted set.

Missing or corrupt required state stops sync for recovery; inaccessible storage never means deletion. Durability depends on storage honoring file and directory flushes. An ephemeral backend supports only an ephemeral replica.

**A real folder other programs edit**

The synced filesystem is reached through a Volume. A folder on disk that editors, Git or shell tools read and write is a separate component: it mirrors a folder against a Volume, and owns its own scanning, comparing, identity tracking, races, and any extra copies. Scanning and comparing live only there; the engine never finds an edit by scanning, because every edit passes through it. The mirror will also have to place names on a disk that ignores case. It is deferred.

**Catch-up and retention**

The authority gives exactly these retention guarantees, and the engine relies on nothing else.

1. **Outcomes live with the generation.** While a generation is live, a repeated proposal ID returns its recorded outcome. Once it expires, every proposal under it answers bootstrap-required, even if its outcome was never collected. The authority may expire generations by age, by inactivity, or whenever it compacts; the client never learns the policy.
2. **History may expire at any time.** `changes` may answer bootstrap-required at any cursor. The engine must be able to rebootstrap from any state without losing pending work.
3. **Only current content is retained.** The authority keeps bytes for the current state of every live entity, for detached entities until purge, and for a bootstrap snapshot until that generation expires. It need not keep superseded content, so a null content read for a hash learned from `changes` means the state was superseded: fetch newer changes and read what they name. Uploaded bytes that no entity refers to yet are kept long enough to submit the proposal that does. Rejected proposals' bytes are the client's own.
4. **Purged IDs stay refused.** The authority remembers purged entity IDs for at least as long as any live generation could carry a create for them, and rejects such a create as invalid-tree. This is what keeps a stale replica from resurrecting an entity another user removed and the authority purged.

Bootstrap installs the snapshot at cursor `S`, then consumes changes after `S` without a gap. Preserve pending bases and local work across bootstrap; never silently reinterpret them against the new baseline.

Deletion history belongs to the authority's log. Removal is detachment; deletions come from purges. A new entry at a removed path has a new ID.

**Settling after a rebootstrap.** For each pending edit, the engine compares the fresh snapshot with the edit per component. If the entity already equals the edit's intended state, the proposal was accepted: retire the edit. If the entity still equals the edit's base, it was never applied: re-propose it under the new generation with the same base and a new proposal ID. Otherwise someone else changed it: capture a preserved version. One exception keeps deleted things deleted: a create that was sent, whose outcome is unknown, and whose entity is absent from the snapshot might have been accepted and then purged, so it becomes a preserved version rather than a re-proposal; a create that was never sent is re-proposed as usual. Updates and moves carry no resurrection risk, because the authority rejects a reference to a purged entity. Known edge: "still equals the base" cannot tell "never applied" from "applied, then reverted by someone to exactly the base", so such an edit can apply twice.

Locally, preserved versions have no expiry until a retention knob exists, the journal is bounded by checkpoints, and cached content may be dropped at any time.

**Initial scope**

V1 sync covers file bytes, directory structure, symlinks, and mode (`0o777`, including executable bits). Timestamps remain local; a file's size travels with its content. A `chmod` records a pending mode update, while `utimes` records local metadata. Symlinks are entries; sync does not traverse their targets. File content is lazy: fetched on first read.

Known limits: a file must fit in memory; a bootstrap arrives in one response; authorization failures are retried, which is right while a tree belongs to one user; `changes` is pull only, and when to call it is the host's business.

Defer fetch-ahead, pinning and eviction, browsing and restoring removed entries, byte-level patches, the folder mirror, symmetric P2P, automatic content merging, hard-link topology, full ACL/xattr fidelity, and a generic object-sync framework. Version the protocol and state format; incompatible clients stop or bootstrap through an explicit upgrade path while preserving pending work.

Before implementation is complete, demonstrate offline save and restart, namespace and metadata operations, edit/move/edit sequences, rebased acceptance with dependent edits, competing moves and cycles, detach/edit and detach/create, purge installation, remote-wins capture and restore through a Volume, a first read that fetches, a read while offline, a read of superseded content, an interrupted publish, duplicate submissions, expired history, and a missing-content retry. Exercise combinations against a small reference tree, checking invariants, idempotency, and agreement with the authority after pending work drains.

**Status**

The interface design was first completed on 2026-10-10. It was reviewed interface by interface on 2026-12-02, which set the direction that a synced filesystem is a Store and reshaped the engine. The handoff in [design-progress.md](../packages/neo-fs/design-progress.md) records every decision of that review, what was dropped, and what is left. Runtime implementation has not started.

The accepted-baseline and pending-operation model takes inspiration from the [Linear sync-engine study](https://raw.githubusercontent.com/wzhudev/reverse-linear-sync-engine/refs/heads/main/README.md); ordered authority updates and rebasing also appear in [CodeMirror's collaboration design](https://codemirror.net/examples/collab/). [Verified OT for trees](https://pschuprikov.me/www/publications/verif-ot.pdf) establishes that OT applies beyond text. The filesystem policies above are this design's choices, not claims about Linear's server implementation.
