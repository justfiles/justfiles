# neo-fs design progress

Updated: 2026-12-02.

This is the handoff for the design discussion: where the design stands, every decision of the interface review with what was dropped and why, and what is left. The linked design documents contain the detail.

## Interface review

Done on 2026-12-02. Each interface was revisited alone, for a minimal contract, with its consequences for the other layers recorded here. The type files, the [main design](../../tasks/fs-sync-design.md) and the [state document](./sync-state.md) agree with it. Only the [walkthrough](./sync-walkthrough.html) still shows the design as it was before.

The rule of the review: decide out of necessity. A change goes in only when the design breaks without it, and surface nothing uses comes out.

| Interface | Status |
| --- | --- |
| Direction | Set, 2026-12-02 |
| Store | Done, 2026-12-02, amended the same day for the direction |
| Volume | Done, 2026-12-02 |
| Authority | Done, 2026-12-02 |
| Engine | Done, 2026-12-02 |
| Main design, state document | Rewritten to match, 2026-12-02 |
| Walkthrough | Out of date: redraw or drop |

### Direction: a synced filesystem is a Store

A Volume is the interface a consumer program holds, like `node:fs`, and it always sits on exactly one Store. What varies is the Store beneath it:

```ts
volume(idbStore(name))                                        // local only
volume(synced({ storage: idbStore(name), authority }).store)  // synced
volume(remoteStore(url))                                      // remote only
```

- `synced` takes a local Store and an Authority and returns a Store, with its controls (sync, status, conflicts) beside it. The local Store is whatever the platform has: IndexedDB, SQLite, a private directory.
- The local Store is the engine's private storage: its journal and state, and file bytes by hash. It is not a tree anyone browses, and no accepted tree is laid out at its root.
- Lazy content falls out of that: a file whose bytes are not local yet is fetched on its first read. A large volume costs its metadata, not its bytes.
- The journal stays. Every write goes through the Volume, so the engine records each edit and its base as it happens; nothing is found by scanning.
- A real folder that other programs edit is a separate component, mirroring a folder against a Volume. Scanning and comparing live only there.

This removed from the October design: `engine.volume` as a second Volume implementation, the accepted tree at the storage root and installing into it, entries the engine does not own, the reserved `.sync` name in the protocol, renaming removed folders into a trash directory, and the rule that storage must be one Store.

It left two questions, both settled below: the Authority sends each file's size, so a file can be described before its bytes arrive; and before its first bootstrap the synced Store rejects every call with `EAGAIN`.

### Store: done

Store is the primitive a backend implements, modeled on a real filesystem. It is not the place to guard against how it is used. The contract in [store.ts](./store.ts) now says:

- An ID is the backend's own identity for a node, such as an inode number or a database key. It survives move, write, update and reopening the store, is unique among existing nodes, and may be reused after a removal.
- Names hold no `/` or NUL. Whether two names are the same is the backend's to say, as on a filesystem that ignores case; a node reports the name it is stored under.
- Concurrent calls behave as if run one at a time. A Store assumes it is the only writer of its backing storage.
- `write` is in place and may be seen half-done. An atomic replacement is a new file moved over the old one. `move` always replaces.
- `flush` stays per node. Until flushed, a crash may lose a change, leave a write half-done, or keep a later change without an earlier one; a move is kept whole or not at all.
- A directory's `mtimeNs` and `size` are backend-defined. Mode is data: no call fails because of a node's mode.

Three changes follow from the direction, so that a synced filesystem can be a Store:

- `remove` takes a directory with everything beneath it, in one call, so removing a folder reaches a synced store as one edit. Refusing a nonempty directory is Volume's rule.
- An optional `watch`, the only signature change: a store that changes on its own reports the nodes that changed. A plain backend leaves it out. It is a wake, not a log, and it is what Volume reports as `remote`.
- One error code, `EAGAIN` in [error.ts](./error.ts): the data cannot be reached right now, for a lazy read while offline and for a remote store.

Considered and dropped:

- An atomic `write`: on a real filesystem the only atomic replacement is a rename, which gives a new inode, so it cannot keep the ID.
- A `replace` option on `move`: a refusing move is a lookup then a move, which the store's one owner can order for itself.
- Bytes on `create`, a store-wide `flush`, one exact name rule for every backend, and ranged reads.

Carried forward, and settled in the later reviews except the first:

- Host: opening a store once, the two-tab case, is the host's job. Nothing in this package does it.
- Engine: the lease built from Store calls is redundant, and is gone. The engine may be stronger than the Store contract, for instance never showing a half-done write, since it journals them.
- Volume: `rename` keeps replacing by calling `move`; `writeFile` is not atomic on a plain store.
- Known limit: a file must fit in memory, to revisit with sync.

### Volume: done

Volume is the interface a consumer program holds, like `node:fs`, over exactly one Store. `volume(store)` is its one implementation; a proxy across a process or frame only forwards calls.

Decisions are made out of necessity: a change goes in only when the design breaks without it. Reviewed on that test, [volume.ts](./volume.ts) stays as it was, with one sentence added and two comments following the direction:

- Paths start with `/`; empty components and `.` are skipped, so a doubled or trailing slash changes nothing.
- A `remote` watch event is a change the store reported through `Store.watch`; a `local` one is a write through this Volume.
- `rm` keeps refusing a nonempty directory unless `recursive`, now over a `Store.remove` that takes the whole subtree.

Considered, and not needed:

- An atomic `writeFile`. It takes the whole buffer in one call, so sync never sees partial bytes, and a synced store saves the bytes before it records the edit. Only a plain real-folder backend can show a half-written file, to a reader during the write or after a crash, as a real filesystem does.
- `rename` refusing to overwrite, a `flush` that also covers the parent directory, `exists`, `mkdir` with parents, `rm` ignoring a missing path, and more detail in a watch event. Each is a few lines over the existing calls, or works as written.

Known edge: a new file is a `create`, which makes it empty, then a `write`. A crash between the two leaves an empty file, and a synced store sends it on, as it would any file.

### Authority: done

Reviewed on the necessity test, under the direction above. Most of the contract stands. Changed in [sync.authority.ts](./sync.authority.ts):

- A file's bytes are described by `Content`, a hash and a size that travel together, so a synced Store can answer for a file whose bytes are not local yet. The authority checks the size against the bytes.
- No name is reserved. `STATE_DIR` and the rule that refused a root entry named `.sync` are gone, since the engine's storage no longer shares a root with the user's files.
- Uploaded bytes that no entity refers to yet are kept long enough to submit the proposal that does. Without that sentence an authority could drop an upload at once and the client would retry forever. A `missing-content` rejection loses nothing: upload again and propose under a new ID.
- Names follow Store's rule and are the same only when identical, so `a.txt` and `A.txt` are two files on every device. Synced names live in the engine's records and are never used as backend file names, so no device has trouble holding both; the folder mirror will have to deal with a disk that ignores case.
- Modified time stays local and is not synced. It says when this replica's copy changed: a file edited elsewhere a week ago and synced today is modified today, here. For a file whose bytes are not local yet, that is when the change arrived, and fetching the bytes later does not move it. An app that wants the time of the last edit by a person keeps it itself.

Removed, as surface nothing uses under the direction; each can come back without breaking anything:

- `Revision` and `Entity`. A revision compared an installed file with its target, and nothing is installed into a tree now. A bootstrap and a change carry plain `EntityData`.
- `delete` in `Operation`. No client writes one: removal is an update that detaches, and only the authority purges, which still reaches clients as a `Change`.
- `target` in an update. Nothing in Store or Volume can retarget a symlink, so its target is fixed at creation, and the authority merges content, location and mode.

Checked and left as written:

- Generations and stored outcomes. The cost is that the authority can discard outcomes only by expiring a generation, which makes that replica bootstrap again.
- Settling pending work after a rebootstrap. Known edge: an edit whose outcome was never learned is proposed again when the entity still equals its base, so it can apply twice if someone reverted the entity to exactly that state in between.
- Authorization failures reject and are retried, which is right while a tree belongs to one user.
- A bootstrap arrives in one response. Fine at the sizes in scope; paging is a known limit beyond that.
- `changes` is pull only; when to call it is the host's business.
- Lazy reads against "only current content is retained": bytes that are gone mean the file has moved on, so catch up and read the newer ones.

Carried to the engine review, and settled there:

- An edit accepted into a detached subtree vanishes from the tree without a word. The authority combines by identity, as designed; the engine says nothing.
- A preserved version's remote side could name bytes that are not local, now that content is lazy. The remote side is no longer kept.

### Engine: done

The engine takes a local Store and an Authority and presents a Store. [sync.engine.ts](./sync.engine.ts) is now:

```ts
synced({ storage: Store, authority }): Promise<SyncEngine>

interface SyncEngine {
	readonly store: Store
	sync(): Promise<void>
	status(): Promise<{ initialized: boolean; pending: number }>
	conflicts(): Promise<Conflict[]>
	dismiss(id: string): Promise<void>
}
```

- `storage` is a Store, the engine's private storage; `store` replaces `volume`, and the host wraps it with `volume()`.
- The synced Store's node IDs are the tree's entity IDs, so the map between view IDs, backend IDs and entity IDs is gone.
- Before the first bootstrap every call on the Store rejects with `EAGAIN`. `ReplicaError` keeps one code, `TREE_MISMATCH`; `UNINITIALIZED` became `EAGAIN`, and `LOCKED` went with the lease.
- A call that resolves is durable locally, which is stronger than Store requires.
- An edit the authority accepts into something removed elsewhere goes with it, without notice. It stays in the authority's trash until purge.

Cut, as more than the design needs:

- `close()`. Its job was the lease, and the engine runs nothing in the background.
- The status phase. A host knows when a pass is running, since it called `sync()`; it cannot know whether a bootstrap ever completed or how much is pending.
- Error issues. `sync()` rejects with the failure, and the lasting sources of errors, the lease and collisions with entries the engine did not own, are gone. `issues()` and `conflict(id)` became `conflicts()`.
- The base and remote sides of a conflict and its operation list. A preserved version holds the local state that lost and its bytes, the only thing that exists nowhere else; what won is the tree. Those bytes are always local, so lazy content does not touch it.
- The private `StoredConflict` type, which is the implementation's format.

Considered and dropped for the client as a whole: the Dropbox pattern, where consumers write a plain store and sync works beside it by comparing the store with a record of what was last synced. It would make a real folder the working copy, but a comparison is only as good as its scan: changes made before the store is open are found only by walking the tree, modified times are not trustworthy, and hashing to be sure is slow. Every write goes through a Volume instead, so the engine journals it with its exact base. Scanning is left to the folder mirror, the one place that needs it.

## What exists

`@justfiles/neo-fs` sits beside the existing filesystem package. It is an interface skeleton, not a working filesystem: `volume()` throws its TODO error, `synced()` is a declaration, and `index.ts` exports nothing. No runtime code exists.

| Artifact | Role | State |
| --- | --- | --- |
| [node.ts](./node.ts) | `NodeId`, `NodeSpec`, `Node`. | Unchanged by the review. |
| [store.ts](./store.ts) | The backend primitive. | Reviewed. |
| [volume.ts](./volume.ts) | The consumer interface over one Store. | Reviewed. |
| [error.ts](./error.ts) | Filesystem error codes. | `EAGAIN` added. |
| [sync.authority.ts](./sync.authority.ts) | The authority contract and protocol types. | Reviewed. |
| [sync.engine.ts](./sync.engine.ts) | `synced`, the engine's controls, the preserved version. | Reviewed. |
| [Main design](../../tasks/fs-sync-design.md) | Responsibilities and behavioral contracts. | Rewritten to match. |
| [State storage design](./sync-state.md) | The engine's private storage: journal, checkpoint, content. | Rewritten to match. |
| [Visual walkthrough](./sync-walkthrough.html) | Nine SVG diagrams and an interactive save timeline. | Out of date: it shows the accepted tree, `.sync` and `engine.volume`. |
| [Permission research](./mode-sync-research.md) | Prior-art notes on syncing file modes. | Unchanged. |

## What still holds from October

The first pass closed on 2026-10-10. The review changed how the client is put together, not the model. These decisions stand, and the main design carries their detail:

- An accepted baseline plus pending intent. A local save persists its bytes and a journal record before returning, and an acknowledgment alone never retires pending work: only installed canonical effects do.
- One dedicated, filesystem-aware authority per tree. Not symmetric sync between two stores, and not a generic object engine.
- One operation vocabulary for pending edits and submissions, addressed by entity ID. A proposal carries an immutable ID, a generation and the exact base of the entities it operates on; each entity appears once.
- Submission preparation: collapse per entity, bundle create-trees, chunk along dependencies, fly independent proposals concurrently. An edit to a pre-existing entity submits alone, so a rejection needs no attribution.
- The authority rebases each component separately and validates the whole resulting tree before committing. State, outcome and one change batch commit atomically.
- Removal is detachment, in one O(1) update; purging is the authority's retention policy.
- File bytes are opaque whole-file replacements in v1.
- Four retention guarantees: outcomes live with the generation, history may expire, only current content is kept, purged IDs stay refused. After a rebootstrap, pending work is settled by comparison, never by replay.
- Remote always wins. Losing local work is preserved and informational, restored by writing it back.
- Mode is ordinary `0o777`, replicated as one whole value, with creation defaults from Volume and no umask at any layer. Timestamps are local and never conflict clocks.
- `Volume.watch` is one wake-style primitive with a `local` or `remote` source.
- State is immutable journal segments, a periodic checkpoint, content files by hash, and unpublished temporary files, written through ordinary Store calls.
- Opening never uses the network; bootstrap runs inside `sync()`, on one path.

Three positions stay distinct: a content `Hash`, the authority's `Cursor`, and the local journal sequence. The checkpoint's `through` field does not say which edits have synchronized.

Replaced by the review, and no longer in any document but the walkthrough: `engine.volume` as a second Volume implementation; a storage Volume with the accepted tree at its root and state under a reserved `.sync`; the lease at `.sync/lock`; installing by reconciling the tree; ignoring entries the engine does not own; a path router over Volumes; the trash directory and the one-Store rule; revisions; issues, the three-sided conflict and its operation list; `UNINITIALIZED` and `LOCKED`.

## Reasons worth keeping

- **Removal.** Deleting a subtree as one edit with N delete operations was rejected: it makes the proposal, the journal record and any conflict O(N), and parent deletes would wait on child deletes. Detachment needs no reserved shared name and cannot collide. The policy shift is explicit: concurrent work beneath a removed directory is preserved with it rather than rejecting the removal.
- **Retention.** The one judgment call: a create that was sent with an unknown outcome and whose entity is absent after a rebootstrap becomes a preserved version instead of being proposed again, because it may have been accepted and then purged, and bringing back what another user removed is the wrong kind of automatic.
- **Hands-free conflicts.** The product promise is that the tree converges without attention, so the authority always wins and the losing version is preserved. No outcome is unrecoverable, so none needs manual resolution. Two consequences: the winner is whoever synced first, not whoever edited last, so bulk restore matters; and apps that keep state in files treat their own save as provisional and read again on a remote wake.
- **Submission preparation.** Adding the offending entity IDs to a rejection, so a bundled proposal could fail partially, was dropped: partial failure only arises when new and pre-existing entities share a proposal, and keeping edits to pre-existing entities in their own proposals removes the case at the cost of one round trip.
- **Bootstrap inside `sync()`.** Bootstrapping inside `synced()` would hide a network dependency in opening and add a second bootstrap path. The engine must already bootstrap inside a pass, because `changes()` can answer bootstrap-required.
- **Vocabulary.** `Checkpoint` became `Cursor` (it collided with the local `checkpoint.json`), `Epoch` became `Generation`, `Mutation` became `Proposal`, and the result type `Submission` became `Outcome`.

## What to do next

1. Decide about the walkthrough: redraw its nine diagrams for the synced Store, or drop it until the design has been implemented once.
2. Implement `volume(store)` with a memory Store and a conformance suite: `watch` with both sources, `rm` over a `remove` that takes a subtree, creation defaults, the path rule, and the FsError contract.
3. Implement the engine against a memory authority: journal, checkpoint, lazy reads, detachment, preserved versions, submission preparation and the rebootstrap settling rules, exercising the demonstration list in the main design.
4. Design migration from `packages/fs`, including the import tool that copies existing files through a Volume, and the folder mirror the Mac needs.

Left open on purpose, to settle when something needs them:

- Exact journal event schemas, compaction tuning and authority retention limits.
- Fetch-ahead, pinning and eviction of file bytes.
- How a host joins private data beside synced data under one path space.
- Browsing and restoring removed entries.
- Bootstrap paging, files larger than memory, and a tree shared between users with different rights.

## Verification so far

The package typechecks at every commit of the review. The walkthrough passed Biome and browser checks in October, for the design as it then was. These verify declarations and documents, not runtime behavior; no runtime code exists yet.
