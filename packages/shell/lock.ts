import { DatabaseSync } from 'node:sqlite'

/** An exclusive SQLite transaction. A crash releases it too. Only SQLITE_BUSY
 * means someone else owns the file. A stale file alone never blocks startup. */
export function lock(path: string, timeout = 0): (() => void) | undefined {
	const db = new DatabaseSync(path, { timeout })
	try {
		db.exec('PRAGMA journal_mode = MEMORY; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE')
	} catch (error) {
		db.close()
		if ((error as { errcode?: number }).errcode === 5) return undefined // SQLITE_BUSY
		throw error
	}
	return () => db.close()
}

// A process may open several agents together. Never block its own event loop on SQLite.
const pending = new Map<string, Promise<unknown>>()

/** Queue within the process before taking the cross-process SQLite lock. */
export function exclusive(path: string) {
	return <T>(fn: () => Promise<T>): Promise<T> => {
		const last = pending.get(path) ?? Promise.resolve()
		const next = last.then(async () => {
			const release = lock(path, 10_000)
			if (!release) throw new Error('Shared file busy, retry')
			try {
				return await fn()
			} finally {
				release()
			}
		})
		const clear = () => {
			if (pending.get(path) === done) pending.delete(path)
		}
		const done = next.then(clear, clear)
		pending.set(path, done)
		return next
	}
}
