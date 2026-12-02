import type { Authority, EntityData, EntityId } from './sync.authority'
import type { Store } from './store'

/**
 * Open a synced filesystem without network access. It is a Store, built from a local Store
 * and an Authority; hand `store` to volume(). Fresh storage becomes a new, uninitialized
 * replica. Storage that holds state replays its journal and finishes interrupted work before
 * returning. State bound to a tree other than authority.root rejects with TREE_MISMATCH.
 * Synchronization, including the first bootstrap, runs only when the caller invokes sync().
 */
export declare function synced(props: SyncProps): Promise<SyncEngine>

interface SyncProps {
	/**
	 * The engine's private storage: its journal and state, and file bytes by hash. It is not
	 * a tree anyone browses, and only the engine writes here. Any backend the platform has
	 * will do. The engine generates and keeps the replica identity here.
	 */
	storage: Store

	/** Connection to the shared filesystem authority. */
	authority: Authority
}

export interface SyncEngine {
	/**
	 * The synced filesystem: the authority's tree with pending local edits applied.
	 * Its node IDs are the tree's entity IDs and its root is authority.root. Names are
	 * the same only when identical. A file's bytes are fetched on its first read and
	 * kept; a read that cannot reach them rejects with EAGAIN, and so does every call
	 * before the first bootstrap completes.
	 * A write is recorded locally and shown at once; it does not wait for the authority.
	 * A call that resolves is durable here, so flush adds nothing.
	 * Authority state always installs. Local work the authority refuses is captured as a
	 * preserved version and removed from the tree; nothing ever blocks catch-up.
	 * remove detaches: one update setting the entity's parent to null, for a file or a
	 * directory with everything beneath it. Browsing and restoring what was removed are
	 * not exposed yet. An edit the authority accepts into something removed elsewhere
	 * goes with it, without notice.
	 * watch reports installed authority changes and the removal of refused local work,
	 * after an installation completes and never during a partial batch.
	 * Modified time is local: it says when this replica's copy changed, and fetching
	 * bytes does not move it.
	 */
	readonly store: Store

	/**
	 * Exchange ready proposals and apply accepted changes in one pass.
	 * Bootstrap first when no authority cursor is installed or the authority requires it;
	 * an interrupted bootstrap resumes on the next pass.
	 * Refused local work becomes a preserved version and never blocks later work.
	 * Concurrent calls serialize. Completion does not imply all pending work was accepted.
	 * An operational failure rejects and is retried by the next pass; a preserved version
	 * does not fail the pass.
	 */
	sync(): Promise<void>

	/** What a host cannot work out for itself; answers without waiting for a sync pass. */
	status(): Promise<SyncStatus>

	/** The preserved versions, including those from prior passes. They never block synchronization. */
	conflicts(): Promise<Conflict[]>

	/**
	 * Release a preserved version and its bytes. Unknown IDs are a no-op.
	 * Restoring needs no engine operation: write the preserved version back through a Volume.
	 */
	dismiss(id: string): Promise<void>
}

export type SyncStatus = {
	/** False until the first bootstrap completes; sync() performs it. */
	initialized: boolean
	/** Local edits not yet retired, including acceptance awaiting catch-up. */
	pending: number
}

/**
 * Local work that lost to the authority, preserved for recovery. Immutable from capture,
 * it survives restarts until dismissed; later authority changes never alter or discard it.
 * It holds only the losing side: what won is the tree itself.
 */
export type Conflict = {
	id: string
	message: string
	/**
	 * The local state that lost, per affected entity, with the absolute path it had.
	 * Each node's ID matches its key.
	 */
	entries: Record<EntityId, { path: string; node: EntityData }>
	/**
	 * Read the losing bytes of one file. They are always local, since they were written
	 * here. Other entries reject. Returned bytes are detached.
	 */
	readFile(id: EntityId): Promise<Uint8Array>
}

/** Opening storage that holds another tree's state. */
export interface ReplicaError extends Error {
	readonly code: 'TREE_MISMATCH'
}
