# Sync state storage

Private persistence for the [filesystem and sync design](../../tasks/fs-sync-design.md). These are storage responsibilities and field sketches, not an implemented format. Public sync types live in [sync.authority.ts](./sync.authority.ts) and [sync.engine.ts](./sync.engine.ts); journal and checkpoint schemas remain internal.

**What the storage is**

`synced` is given one local Store, `storage`, and it is the engine's alone. It holds the engine's state and file bytes by hash. It is not a tree of the user's files: no file is laid out under its own name, so nothing here depends on how the backend treats names, and nobody browses it. Any backend the platform has will do.

Consumers hold a Volume over `engine.store`, the synced filesystem: the authority's tree as last installed, with pending local edits applied. Reads, listings, paths, links, and metadata all come from that. Local saves persist here and are shown at once. Work the authority refuses is captured as a preserved version and removed from the tree; nothing blocks incoming authority changes.

A Store assumes it is the only writer of its backing storage, so the engine keeps no lock of its own. Seeing that one engine opens a storage is the host's job.

**Folder layout**

Paths are from the root of `storage`:

```text
/
├── checkpoint.json
├── journal/
│   └── <first-sequence>-<last-sequence>.json
├── content/
│   └── <sha256>
└── tmp/
    └── <temporary-id>
```

The journal is logically append-only. Each segment holds an ordered array of one or more events published together. Use immutable segments through ordinary Store calls: create, write, flush, move. Later events go into new segments. Sequence ranges in filenames are zero-padded and must agree with their contents. Publishing several events together lets related state changes commit as one local transition.

There is no required physical append operation in Store. A future append optimization would need record framing and recovery from a torn tail; it must preserve the same journal semantics. Checkpointing and collection bound retained history without rewriting a growing JSON file on every save.

**`journal/<first>-<last>.json`: durable events**

Each event has a monotonically increasing local `sequence`, a `type`, and its payload. The sequence is also its stable record reference; compaction never renumbers records. Published segments after the checkpoint form a contiguous sequence without overlaps. This is the replica's order of actions and observations, not the authority's global order.

| Event | Payload |
| --- | --- |
| Edit | `Operation[]`, the before-state of the affected entities, and `dependsOn: number[]` of earlier edit IDs. |
| Submission | The edits it covers and the exact `Proposal` prepared for transmission. |
| Outcome | Submission record reference and the returned `Outcome`. |
| Installed | An incoming batch or a bootstrap: the entities put and deleted, the new authority cursor, the edits it retires, and the preserved versions it captures. |
| Preserved/dismissed | A stored conflict with the edits it captures and drops, or a dismissal releasing it. |
| Local metadata | A local modified time for an entity. |

These are payload sketches; exact event tags remain to be defined. Persist bigint values, including nanosecond timestamps and sizes, as decimal strings.

An edit's ID is its journal sequence. Its before-state is the visible state immediately before that edit, as `EntityData` with captured paths; it may include earlier local changes. Null means an entity is absent before creation. Record the same entity IDs as the operations, without capturing the whole tree or ancestors solely for display paths. Operations within an edit describe one atomic change, with each entity appearing at most once. Sequential updates to the same entity belong in separate edits; submission preparation may collapse them, as the main design describes.

Dependencies preserve causal order: writing a new file depends on its creation; a write based on B depends on the edit producing B; moving into a new directory depends on its creation. A renamed ancestor alone does not make a content write dependent on that rename, since operations name entities by ID. A rejected edit and its dependents leave pending together as a preserved version. Derive the pending list from edits and later lifecycle events; accepted edits awaiting installation still count. Lifecycle changes append events without rewriting edits. Local metadata does not count as pending.

**One operation vocabulary**

Pending edits and submissions share `Operation`: create, or update selected fields. Each Store call on `engine.store` becomes an edit addressed by entity ID, which is the node ID the caller already holds. Editing file F, renaming its parent D, and editing F again requires no path rewriting in the operations. A content update supplies a `Content`, the hash and size; a directory move leaves its descendants' identities and parent references intact. A removal is an update that sets the parent to null.

Mode (`0..0o777`) is replicated through `EntityData` and pending `update` operations. Setting a mode creates an edit; it is not local metadata. Symlink mode is fixed at `0o777`, and a symlink's target is fixed at creation. Modified time is local metadata and never part of an edit.

`Proposal` adds a submission ID, generation, and `base: Record<EntityId, EntityData | null>`. Derive base from the edit's before-state, omitting display paths. It contains exactly the operated IDs, null for creates and complete data for updates. These are merge inputs, not strict equality guards against the whole current entity. Accepted `Change` records remain distinct: canonical full entity states, or explicit deletions from the authority's purge. The [main design](../../tasks/fs-sync-design.md) defines the rebasing rules.

The client submits original intent for the authority to rebase, waiting for prerequisites to be installed unless the preparation rules in the main design allow bundling them. The submission record names every edit the proposal covers. The tree derives each touched component from the edit's base, including both parent and name for a location change, and leaves untouched components alone. It never relabels edits with a newer base.

| Step | Accepted content | Pending work |
| --- | --- | --- |
| Save B, then save C | A | Edit 1: A → B; edit 2: B → C, dependent on 1. |
| Authority accepts edit 1 as M | A | Record the acknowledgment; keep both edits. |
| Install canonical M | M | Retire edit 1; edit 2 still describes B → C. |
| Submit edit 2 | M | Send base B and intended C; authority compares them with M. |

File replacements remain opaque in v1: distinct competing hashes conflict. The same flow handles structural rebasing that combines local changes with authority changes to other components. Hash equality is state equality, not proof that nothing happened in between.

Persist the exact submission before sending it, and upload its bytes before submitting. Retries reuse its ID, generation, operations, and base unchanged. Corrections use a new submission ID. An absent outcome means unknown, not rejected. A recorded acceptance retires its edit only after the canonical effects are installed. Accepted no-ops also have a change batch, possibly empty. A `conflict` or `invalid-tree` rejection carries the authority cursor at its decision; catch up to that position or later, then capture the preserved version. A `missing-content` rejection loses nothing: upload the bytes again and propose under a new ID. If history expired, bootstrap while preserving pending work.

**`checkpoint.json`: saved engine state**

A checkpoint periodically captures accumulated engine state through a complete journal segment. It is not rewritten for each event and holds no file bytes.

| Field | Data |
| --- | --- |
| `formatVersion` | Private persistence format version. |
| `replicaId` | Stable replica identity, generated by the engine on first open. |
| `through` | Last local journal sequence included in this checkpoint. |
| `accepted` | Authority root, generation, installed authority cursor, and every entity's `EntityData`, detached ones included; absent until initialized. Opening rejects when the saved root differs from `Authority.root`. |
| `localMetadata` | Local modified times by entity ID. |
| `pending` | Ordered array of unretired edit record references. |
| `records` | Retained journal records required by pending work, submissions, or recovery, keyed by their original sequences. |
| `conflicts` | Current preserved versions. |

The fields describe a recovery snapshot, not a second mutable source of truth. Replay updates this state in memory. Retained records serve as lookup data; they are not replayed as new events. Saving a checkpoint can include old pending edits: `through = 103` does not mean edits through 103 have synchronized.

| Position | Meaning |
| --- | --- |
| `through` | Local journal events included in the saved engine state. |
| `accepted.cursor` | Authority changes installed in the accepted entities. |

For example, events 101 and 102 can record two edits, and 103 a rejection of the first. A checkpoint through 103 still contains both edits in pending. Their status is determined by their recorded lifecycle, not by comparing their sequence with a cursor.

Node IDs of `engine.store` are entity IDs, so no map between identities is stored. A detached entity stays in `accepted` with a null parent until the authority purges it; it is unreachable from the root, which is all that keeps it out of the tree.

**A preserved version stores the losing side**

A stored conflict is private serializable data embedded in a journal event:

| Field | Data |
| --- | --- |
| `id` | Identity of this preserved version. |
| `message` | Why the work was refused. |
| `entries` | A map from entity ID to `{ path, node: EntityData }`: the local state that lost, for each affected entity. |

Paths are captured absolute paths, so later moves do not change their historical meaning. Each node's ID matches its key. The map freezes small metadata, not file bytes: each file node's content hash points to bytes under `content`, which stay there while the version does. Those bytes were written on this replica, so they are always local.

It holds only the losing side. What won is the tree itself, and the state the work started from is not kept. `engine.conflicts()` returns the stored versions with a `readFile` that resolves a file's hash locally and never asks the authority.

Capture happens in one segment: the preserved version, the edits it drops, and the installation of the authority state that displaced them. Later authority updates keep advancing accepted state and never change a preserved version; it is immutable from capture. Dismissal appends a release in its own segment, after which the version's bytes become collectable. Operational errors never trigger a capture.

**`content/<sha256>`: file bytes**

Each file holds raw bytes matching its SHA-256 name; identical content shares one file. Bytes are here for two different reasons, and the difference decides what may be dropped:

| Bytes | Why they are here | May be dropped |
| --- | --- | --- |
| Local work | A pending edit, a prepared submission, or a preserved version refers to them. | No. They may exist nowhere else. |
| Cache | An accepted file's bytes, fetched on a read. | Any time. The authority has them. |

A read of a file resolves its hash here first. If the bytes are absent, fetch them from the authority, verify the hash, publish them here, and return them. A null answer from the authority means the file has moved on: fetch newer changes, install them, and read the bytes they name. A read that cannot reach the authority rejects with `EAGAIN`; it never returns partial or empty bytes in place of content.

Pending writes store complete replacement bytes; byte-level patches are deferred. Which bytes to fetch ahead of a read, to keep, or to evict is policy, not format: the minimum fetches none until read and evicts none.

**Publication, recovery, and collection**

Temporary files are unpublished. To publish content or a segment, write under `tmp`, flush the file, move it to its final path, and flush the affected directories. Publish required content before its referencing segment. A call on `engine.store` resolves only after its segment is durable. Final journal filenames identify published segments; temporary files do not. A corrupt final segment or a gap is a recovery error. If a publication outcome is uncertain, recover it before assigning further sequences.

Installing authority state is one event, not a procedure. Coalesce every received batch into the latest state per entity, then publish one Installed event that puts and deletes entities, advances the authority cursor, retires the edits those batches accepted, and captures any preserved version they displace. No file bytes are needed for it, so it never waits on the network once the batches are in hand, and a batch is visible whole or not at all. After it is durable, the engine wakes `Store.watch` with the entities whose visible state changed.

Bootstrap is the same event from an empty accepted set, and the replica is initialized when it is published. A fresh replica is therefore usable after one snapshot of metadata, whatever the size of its files.

On load, read the checkpoint and replay subsequent segments to reconstruct engine state. Replay does not resend requests. Later `sync()` calls resume outstanding exchanges using persisted request identities. Startup needs no network. Fresh storage has no checkpoint: the engine writes the layout and replica identity, and the replica stays uninitialized until the first sync pass bootstraps.

To compact, capture a consistent state at a segment boundary, including all still-required old records and their transitive references. Publish the new checkpoint over the old one by a move, and flush. Only then remove covered segments. A crash can leave both the checkpoint and covered segments; recovery ignores the covered prefix. No older checkpoint is needed to interpret the retained records.

Collect local-work bytes only when the durable checkpoint, the uncovered journal tail, pending work, prepared submissions, and current preserved versions no longer refer to them; after that they are cache. The local journal is bounded recovery history, not a permanent mirror of the authority's log. Durability depends on the storage Store's flush guarantees.

Exact event schemas and authority retention limits remain to be specified.
