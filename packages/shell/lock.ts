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
