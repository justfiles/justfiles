import { ASK, OBSERVE } from './transcript.ts'
import type { Observed, Settled, StateDatabase } from './types.ts'

// The state database holds one generation of pi's tables at a time, each under its own
// prefix; generation 0 is pi's unprefixed tables, as the first ghosts wrote them. Rotating
// moves to a fresh generation and drops the old one, which is what bounds the file: pi keeps
// every entry and task it ever stored, so nothing short of new tables shrinks it.

const META = 'ghost_state'
/** How the inputs of retired generations settled, by request id; it outlives every rotation. */
const REQUESTS = 'ghost_requests'

/** How many of the latest asks, and apart from them observations, the request ledger keeps. */
export const REQUESTS_KEPT = 50

/** pi's table prefix for `generation`. */
export function prefixOf(generation: number): string | undefined {
	return generation === 0 ? undefined : `g${generation}_`
}

/**
 * What a generation hands the next: the day its consolidation was to start the next night at,
 * and the entry ids used so far, so the transcript mirror's ids keep rising.
 */
export interface Carried {
	from?: string
	idsBefore?: number
}

/**
 * A settled input of a retired generation: its request id, entry kind and outcome, and `seq`,
 * its entry id counted across generations, which orders the newest.
 */
export interface Request {
	id: string
	kind: string
	outcome: Settled | Observed
	seq: number
}

/**
 * Keep `requests` and, of each kind, the newest `keep` the ledger holds, so a retry of one is
 * answered instead of asked again. Taking the same request twice keeps the first.
 */
export async function rememberRequests(
	db: StateDatabase,
	requests: readonly Request[],
	keep = REQUESTS_KEPT
): Promise<void> {
	await db.transaction(async (tx) => {
		for (const { id, kind, outcome, seq } of requests)
			await tx.run(
				`INSERT OR IGNORE INTO ${REQUESTS} (id, kind, outcome, seq) VALUES (?, ?, ?, ?)`,
				id,
				kind,
				JSON.stringify(outcome),
				seq
			)
		for (const kind of new Set(requests.map((request) => request.kind)))
			await tx.run(
				`DELETE FROM ${REQUESTS} WHERE kind = ? AND id NOT IN (SELECT id FROM ${REQUESTS} WHERE kind = ? ORDER BY seq DESC LIMIT ?)`,
				kind,
				kind,
				keep
			)
	})
}

/** How the retired request `id` settled, and its kind; undefined when the ledger has none. */
export async function recalledRequest(
	db: StateDatabase,
	id: string
): Promise<{ kind: string; outcome: Settled | Observed } | undefined> {
	const row = await db.get<{ kind: string; outcome: string }>(
		`SELECT kind, outcome FROM ${REQUESTS} WHERE id = ?`,
		id
	)
	return row && { kind: row.kind, outcome: JSON.parse(row.outcome) }
}

/** The generation in use, 0 for a database that has never rotated, and what it was handed. */
export async function currentGeneration(
	db: StateDatabase
): Promise<{ generation: number; carried: Carried }> {
	await db.exec(
		`CREATE TABLE IF NOT EXISTS ${META} (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), generation INTEGER NOT NULL, carried TEXT NOT NULL)`
	)
	await db.exec(
		`CREATE TABLE IF NOT EXISTS ${REQUESTS} (id TEXT PRIMARY KEY, kind TEXT NOT NULL, outcome TEXT NOT NULL, seq INTEGER NOT NULL)`
	)
	const row = await db.get<{ generation: number; carried: string }>(
		`SELECT generation, carried FROM ${META}`
	)
	if (row === undefined) return { generation: 0, carried: {} }
	const generation = Number(row.generation)
	const { asked, observed, ...carried }: Carried & Legacy = JSON.parse(row.carried)
	if (asked !== undefined || observed !== undefined) {
		// Handed on by a version before the ledger: its outcomes move there, older than any since.
		const requests = [
			...Object.entries(asked ?? {}).map(([id, outcome]) => ({ id, kind: ASK, outcome })),
			...Object.entries(observed ?? {}).map(([id, outcome]) => ({ id, kind: OBSERVE, outcome }))
		].map((request) => ({ ...request, seq: 0 }))
		await rememberRequests(db, requests, requests.length)
		await useGeneration(db, generation, carried)
	}
	return { generation, carried }
}

/** What a generation handed on before the request ledger: its latest outcomes, by request id. */
interface Legacy {
	asked?: Record<string, Settled>
	observed?: Record<string, Observed>
}

/**
 * Make `generation` the one in use, handed `carried`, then drop every other table and give
 * their space back.
 */
export async function useGeneration(
	db: StateDatabase,
	generation: number,
	carried: Carried
): Promise<void> {
	await db.run(
		`INSERT INTO ${META} (singleton, generation, carried) VALUES (1, ?, ?) ON CONFLICT (singleton) DO UPDATE SET generation = excluded.generation, carried = excluded.carried`,
		generation,
		JSON.stringify(carried)
	)
	await dropOtherGenerations(db, generation)
}

/** Drop the tables of every generation but `generation`; the ghost owns the whole database. */
export async function dropOtherGenerations(db: StateDatabase, generation: number): Promise<void> {
	const prefix = prefixOf(generation)
	if (prefix === undefined) return
	const tables = await db.all<{ name: string }>(
		"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'"
	)
	const old = tables.filter(
		({ name }) => name !== META && name !== REQUESTS && !name.startsWith(prefix)
	)
	if (old.length === 0) return
	for (const { name } of old) await db.exec(`DROP TABLE "${name}"`)
	await db.exec('VACUUM')
}

/** Bytes the database holds, free pages left out. */
export async function liveBytes(db: StateDatabase): Promise<number> {
	const pragma = async (name: string) =>
		Number(Object.values((await db.get<Record<string, number>>(`PRAGMA ${name}`)) ?? {})[0] ?? 0)
	return (
		((await pragma('page_count')) - (await pragma('freelist_count'))) * (await pragma('page_size'))
	)
}
