import type { Node, NodeId, NodeSpec } from './node'

/**
 * Filesystem primitives over backend-local IDs. An ID is the backend's own identity for
 * a node, separate from its name: an inode number, a database key. It survives move,
 * write, update and reopening the store, and is unique among existing nodes; a removed
 * node's ID may be reused. Names are nonempty, hold no `/` or NUL, and are not `.` or
 * `..`. Whether two names are the same is the backend's to say, as on a filesystem that
 * ignores case; a node always reports the name it is stored under. Volume resolves paths
 * and follows symlinks. Mutating returned values does not change stored data. Concurrent
 * calls on one Store behave as if run one at a time; calls do not form transactions.
 * A Store assumes it is the only writer of its backing storage; other writers are
 * outside this contract.
 *
 * Store maintains node metadata. Writes update a file's size and mtimeNs; a directory's
 * mtimeNs and size are backend-defined. Mode is data: no call fails because of a node's
 * mode. Native backends expose only the modeled metadata; host permission details stay
 * behind the backend. Metadata queries do not read file contents.
 * Known filesystem failures follow the FsError contract in error.ts.
 */
export interface Store {
	/** The root is a directory with parent null and an empty name. */
	readonly root: NodeId

	/** Return null when the node does not exist. Other failures reject. */
	get(id: NodeId): Promise<Node | null>

	/** Return null for a missing name; a missing or non-directory parent rejects. */
	lookup(parent: NodeId, name: string): Promise<Node | null>

	/** Immediate children, unordered. A missing or non-directory parent rejects. */
	list(parent: NodeId): Promise<Node[]>

	/**
	 * Create an empty file/directory or a symlink with the specified mode; Volume supplies
	 * it and the store never substitutes a default. An occupied name or an invalid or
	 * unsupported mode rejects.
	 */
	create(parent: NodeId, name: string, spec: NodeSpec): Promise<Node>

	/**
	 * Set file or directory metadata. Missing nodes and symlinks reject.
	 * Omitted fields stay unchanged; an empty update on a file or directory does nothing.
	 * mode must be an integer from 0 to 0o777. mtimeNs is nanoseconds since the Unix
	 * epoch; backend precision may round it. Invalid or unsupported values reject.
	 * Does not flush. Updates across fields are not atomic; failures may leave partial changes.
	 */
	update(id: NodeId, changes: { mode?: number; mtimeNs?: bigint }): Promise<void>

	/** Read a regular file; missing nodes and other node types reject. */
	read(id: NodeId): Promise<Uint8Array>

	/**
	 * Replace a regular file's bytes in place, keeping its ID. Does not create; a reader
	 * may see the write half-done. For an atomic replacement, move a new file over it.
	 */
	write(id: NodeId, data: Uint8Array): Promise<void>

	/**
	 * Rename atomically within this store, replacing a file or empty directory of
	 * compatible type. Moving the root or a directory into its own subtree rejects.
	 */
	move(id: NodeId, parent: NodeId, name: string): Promise<void>

	/**
	 * Remove a node; a directory goes with everything beneath it, in this one call.
	 * A failure may leave part of a directory removed. Missing nodes and the root reject.
	 * Refusing a nonempty directory is Volume's rule, not the store's.
	 */
	remove(id: NodeId): Promise<void>

	/**
	 * Persist prior changes to a file or directory, including directory entries.
	 * Until flushed, a crash may lose a change, leave a write half-done, or keep a later
	 * change without an earlier one; a move is kept whole or not at all.
	 * Durability is limited to the backing storage's lifetime.
	 */
	flush(id: NodeId): Promise<void>

	/**
	 * Optional, for a store that changes on its own, such as one that syncs. Reports the
	 * nodes whose state or entries changed without a call on this store. A wake, not a
	 * log: nothing may depend on receiving every one. Returns the unsubscribe.
	 */
	watch?(listener: (ids: NodeId[]) => void): () => void
}
