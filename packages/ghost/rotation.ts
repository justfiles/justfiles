import { ASK, OBSERVE } from './transcript.ts'
import type { Observed, Origin, Settled, StateDatabase } from './types.ts'

// The state database holds one generation of pi's tables at a time, each under its own
// prefix; generation 0 is pi's unprefixed tables, as the first ghosts wrote them. Rotating
// moves to a fresh generation and drops the old one, which is what bounds the file: pi keeps
// every entry and task it ever stored, so nothing short of new tables shrinks it.

const META = 'ghost_state'
/** How the inputs of retired generations settled, by request id; it outlives every rotation. */
const REQUESTS = 'ghost_requests'

/** Which file the session in progress is mirrored to, and how far; it outlives every rotation. */
export const TRANSCRIPT_BINDING = 'ghost_transcript'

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
	session?: string
	from?: string
	idsBefore?: number
}

/**
 * A settled input of a retired generation: its request id, entry kind, outcome and origin when
 * known, and `seq`, its submission id counted across generations, which orders the newest.
 */
export interface Request {
	id: string
	kind: string
	outcome: Settled | Observed
	origin?: Origin
	seq: number
}

/** How the retired request `id` settled, its kind and origin; undefined when the ledger has none. */
export async function recalledRequest(
	db: StateDatabase,
	id: string
): Promise<Omit<Request, 'id' | 'seq'> | undefined> {
	const row = await db.get<{ kind: string; outcome: string; origin: string | null }>(
		`SELECT kind, outcome, origin FROM ${REQUESTS} WHERE id = ?`,
		id
	)
	if (row === undefined) return undefined
	const { kind, outcome, origin } = row
	return {
		kind,
		outcome: JSON.parse(outcome),
		...(origin === null ? {} : { origin: JSON.parse(origin) })
	}
}

/** The generation in use, 0 for a database that has never rotated, and what it was handed. */
export async function currentGeneration(
	db: StateDatabase
): Promise<{ generation: number; carried: Carried }> {
	await db.exec(
		`CREATE TABLE IF NOT EXISTS ${META} (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), generation INTEGER NOT NULL, carried TEXT NOT NULL)`
	)
	await db.exec(
		`CREATE TABLE IF NOT EXISTS ${REQUESTS} (id TEXT PRIMARY KEY, kind TEXT NOT NULL, outcome TEXT NOT NULL, seq INTEGER NOT NULL, origin TEXT)`
	)
	// A ledger from before origins gains the column; its requests stay without one.
	const columns = await db.all<{ name: string }>(`PRAGMA table_info(${REQUESTS})`)
	if (!columns.some(({ name }) => name === 'origin'))
		await db.exec(`ALTER TABLE ${REQUESTS} ADD COLUMN origin TEXT`)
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
		await useGeneration(db, generation, carried, requests, requests.length)
	}
	return { generation, carried }
}

/** What a generation handed on before the request ledger: its latest outcomes, by request id. */
interface Legacy {
	asked?: Record<string, Settled>
	observed?: Record<string, Observed>
}

export async function useGeneration(
	db: StateDatabase,
	generation: number,
	carried: Carried,
	requests: readonly Request[],
	keep = REQUESTS_KEPT
): Promise<void> {
	await db.transaction(async (tx) => {
		for (const { id, kind, outcome, origin, seq } of requests)
			await tx.run(
				`INSERT OR IGNORE INTO ${REQUESTS} (id, kind, outcome, seq, origin) VALUES (?, ?, ?, ?, ?)`,
				id,
				kind,
				JSON.stringify(outcome),
				seq,
				origin === undefined ? null : JSON.stringify(origin)
			)
		await tx.run(
			`INSERT INTO ${META} (singleton, generation, carried) VALUES (1, ?, ?) ON CONFLICT (singleton) DO UPDATE SET generation = excluded.generation, carried = excluded.carried`,
			generation,
			JSON.stringify(carried)
		)
		for (const kind of [ASK, OBSERVE])
			await tx.run(
				`DELETE FROM ${REQUESTS} WHERE kind = ? AND id NOT IN (SELECT id FROM ${REQUESTS} WHERE kind = ? ORDER BY seq DESC LIMIT ?)`,
				kind,
				kind,
				keep
			)
	})
}

/** Drop the tables of every generation but `generation`; the ghost owns the whole database. */
export async function dropOtherGenerations(db: StateDatabase, generation: number): Promise<void> {
	const prefix = prefixOf(generation)
	if (prefix === undefined) return
	const tables = await db.all<{ name: string }>(
		"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'"
	)
	const old = tables.filter(
		({ name }) => ![META, REQUESTS, TRANSCRIPT_BINDING].includes(name) && !name.startsWith(prefix)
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
