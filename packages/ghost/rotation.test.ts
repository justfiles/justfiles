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
