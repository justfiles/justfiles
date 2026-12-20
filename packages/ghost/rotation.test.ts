import { expect, it } from 'vitest'
import { currentGeneration, recalledRequest, useGeneration } from './rotation.ts'
import { openNodeSqliteState } from './state/node-sqlite.ts'

it('keeps the newest requests of each kind by when they were made, not by id', async () => {
	const db = await openNodeSqliteState(':memory:')
	await currentGeneration(db)
	const request = (n: number, kind = 'ghost.observe') => ({
		id: String(n),
		kind,
		outcome: { id: String(n), status: 'silent' as const },
		seq: n
	})
	await useGeneration(db, 1, {}, [request(100, 'ghost.ask'), request(1), request(2), request(3)], 3)
	expect(await recalledRequest(db, '1')).toBeDefined()
	await useGeneration(db, 2, {}, [request(4), request(3)], 3)
	expect(await recalledRequest(db, '1')).toBeUndefined()
	for (const id of ['2', '3', '4'])
		expect(await recalledRequest(db, id)).toEqual({
			kind: 'ghost.observe',
			outcome: { id, status: 'silent' }
		})
	// Another kind's budget is its own.
	expect(await recalledRequest(db, '100')).toMatchObject({ kind: 'ghost.ask' })
	await db.close()
})

it('keeps where a request came from, and opens a ledger from before origins', async () => {
	const db = await openNodeSqliteState(':memory:')
	await db.exec(
		'CREATE TABLE ghost_requests (id TEXT PRIMARY KEY, kind TEXT NOT NULL, outcome TEXT NOT NULL, seq INTEGER NOT NULL)'
	)
	await db.run(
		'INSERT INTO ghost_requests VALUES (\'old\', \'ghost.ask\', \'{"id":"old","status":"done","text":""}\', 1)'
	)
	await currentGeneration(db)
	const origin = { workspace: '/w', cwd: '/src', kb: null }
	const outcome = { id: 'new', status: 'silent' as const }
	await useGeneration(db, 1, {}, [{ id: 'new', kind: 'ghost.observe', outcome, origin, seq: 2 }])
	expect(await recalledRequest(db, 'new')).toEqual({ kind: 'ghost.observe', outcome, origin })
	expect(await recalledRequest(db, 'old')).not.toHaveProperty('origin')
	await db.close()
})
