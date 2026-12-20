import type { EntryRecord } from '@earendil-works/pi-durable'
import { type Volume, volume } from '@justfiles/fs'
import { memStore } from '@justfiles/fs/mem'
import { describe, expect, it } from 'vitest'
import { createMirror, parseLines } from './mirror.ts'
import { layout } from './paths.ts'
import { openNodeSqliteState } from './state/node-sqlite.ts'
import { dec, put, sessionsOf, stateFile } from './test-support.ts'
import { ASK, step } from './transcript.ts'
import type { StateDatabase } from './types.ts'

// The session mirror on its own, fed pi's entries directly: each case is a history the
// conversation can leave behind, and what a shell's directory must hold afterwards.

const paths = layout({ agent: 'main', task: 'work' })
const DIR = '/agents/main/shells/test'

/** A conversation's entries, as the mirror scans them, and mirrors of it, one per restart. */
function conversation(world: Volume, state: StateDatabase, timeZone = 'UTC') {
	const records: EntryRecord[] = []
	const message = (role: string, content: unknown, at: string, extra = {}) => ({
		role,
		content,
		timestamp: Date.parse(at),
		...extra
	})
	const add = (record: Omit<EntryRecord, 'id' | 'conversationId'>) => {
		records.push({
			id: records.length + 1,
			conversationId: 'c',
			...record
		} as unknown as EntryRecord)
	}
	return {
		ask: (text: string, at: string) =>
			add({
				kind: ASK,
				model: [message('user', text, at)],
				data: { id: `ask-${records.length}` }
			} as never),
		answer: (text: string, at: string) =>
			add({
				kind: 'pi.assistant',
				model: [message('assistant', [{ type: 'text', text }], at, { stopReason: 'stop' })]
			} as never),
		reset: (handoff?: string, at?: string) =>
			add({
				kind: 'pi.reset',
				head: records.length + 1,
				...(handoff && at ? { model: [message('user', handoff, at)] } : {})
			} as never),
		compact: (summary: string, at: string) =>
			add({
				kind: 'pi.compaction',
				head: records.length,
				model: [message('user', summary, at)]
			} as never),
		/** A mirror as a newly opened ghost makes it, over `db`. */
		mirror: (db = state) =>
			createMirror({
				volume: world,
				paths,
				shellId: 'test',
				timeZone,
				state: db,
				async *scan(after) {
					yield* records.filter((record) => record.id > (after ?? 0))
				},
				async observingAfter(after) {
					let observing = false
					for (const record of records.filter((r) => r.id <= (after ?? 0)))
						observing = step(record, observing).observing
					return observing
				}
			})
	}
}

/** What each session file in the shell's directory says, by name, as kind and words. */
async function said(world: Volume) {
	const files = await sessionsOf(world)
	return Object.fromEntries(
		Object.entries(files).map(([name, text]) => [
			name,
			parseLines(text).map((entry) =>
				entry.kind === 'user' || entry.kind === 'assistant'
					? entry.text
					: entry.kind === 'reset'
						? `reset: ${entry.handoff}`
						: `${entry.kind}: ${'summary' in entry ? entry.summary : ''}`
			)
		])
	)
}

async function setup(timeZone?: string) {
	const world = volume(memStore())
	const state = await openNodeSqliteState(stateFile())
	return { world, state, talk: conversation(world, state, timeZone) }
}

describe('session mirror', () => {
	it('names a session by its local start and keeps writing it after a restart', async () => {
		const { world, talk } = await setup('Pacific/Auckland')
		talk.ask('Repot the fern?', '2026-12-19T20:00:00Z')
		talk.answer('Yes.', '2026-12-19T20:00:05Z')
		expect(await talk.mirror().sync()).toBe(true)

		talk.ask('With what?', '2026-12-19T20:10:00Z')
		talk.answer('Peat-free compost.', '2026-12-19T20:10:05Z')
		expect(await talk.mirror().sync()).toBe(true)

		expect(await said(world)).toEqual({
			'2026-12-20T090000.jsonl': ['Repot the fern?', 'Yes.', 'With what?', 'Peat-free compost.']
		})
		const lines = parseLines(Object.values(await sessionsOf(world))[0] ?? '')
		expect(lines[0]).toEqual({
			at: '2026-12-19T20:00:00.000Z',
			id: 1,
			kind: 'user',
			text: 'Repot the fern?'
		})
	})

	it('resumes its own file, never the newest one, after the clock goes back', async () => {
		const { world, talk } = await setup()
		talk.ask('Before.', '2026-12-20T12:00:00Z')
		talk.answer('One.', '2026-12-20T12:00:01Z')
		talk.reset()
		// The clock goes back an hour, and the new session begins before the last one.
		talk.ask('After.', '2026-12-20T11:00:00Z')
		talk.answer('Two.', '2026-12-20T11:00:01Z')
		await talk.mirror().sync()
		// Another writer's file, later than both.
		await put(
			world,
			`${DIR}/2026-12-20T130000.jsonl`,
			'{"at":"2026-12-20T13:00:00.000Z","id":1,"kind":"user","text":"Elsewhere."}\n'
		)

		talk.ask('Still here?', '2026-12-20T12:30:00Z')
		talk.answer('Three.', '2026-12-20T12:30:01Z')
		await talk.mirror().sync()

		expect(await said(world)).toEqual({
			'2026-12-20T110000.jsonl': ['After.', 'Two.', 'Still here?', 'Three.'],
			'2026-12-20T120000.jsonl': ['Before.', 'One.'],
			'2026-12-20T130000.jsonl': ['Elsewhere.']
		})
	})

	it('numbers the sessions that begin within one second, and leaves a plain reset out', async () => {
		const { world, talk } = await setup()
		talk.ask('One.', '2026-12-20T12:00:00.100Z')
		talk.reset()
		talk.ask('Two.', '2026-12-20T12:00:00.400Z')
		talk.reset()
		talk.ask('Three.', '2026-12-20T12:00:00.700Z')
		await talk.mirror().sync()

		expect(await said(world)).toEqual({
			'2026-12-20T120000.jsonl': ['One.'],
			'2026-12-20T120000-1.jsonl': ['Two.'],
			'2026-12-20T120000-2.jsonl': ['Three.']
		})
	})

	it('writes each session to its own file when one flush spans a reset', async () => {
		const { world, talk } = await setup()
		talk.ask('Morning.', '2026-12-20T08:00:00Z')
		talk.answer('Hi.', '2026-12-20T08:00:01Z')
		talk.reset('Carry on with the fern.', '2026-12-20T09:00:00Z')
		talk.ask('Where were we?', '2026-12-20T09:00:10Z')
		// Nothing is mirrored until hours later.
		await talk.mirror().sync()

		expect(await said(world)).toEqual({
			'2026-12-20T080000.jsonl': ['Morning.', 'Hi.'],
			'2026-12-20T090000.jsonl': ['reset: Carry on with the fern.', 'Where were we?']
		})
	})

	it('keeps compaction, and a session across midnight, in one file', async () => {
		const { world, talk } = await setup()
		talk.ask('Late.', '2026-12-20T23:59:00Z')
		talk.compact('Talked late.', '2026-12-21T00:00:30Z')
		talk.answer('Early.', '2026-12-21T00:01:00Z')
		await talk.mirror().sync()

		expect(await said(world)).toEqual({
			'2026-12-20T235900.jsonl': ['Late.', 'compaction: Talked late.', 'Early.']
		})
	})

	it('finishes a half-written line and skips what the file already holds', async () => {
		const { world, state, talk } = await setup()
		talk.ask('One.', '2026-12-20T12:00:00Z')
		talk.answer('Two.', '2026-12-20T12:00:01Z')
		// The binding cannot be saved after the lines are written, as if the process died.
		let failing = false
		const flaky: StateDatabase = {
			...state,
			exec: (sql) => state.exec(sql),
			get: (sql, ...params) => state.get(sql, ...params),
			run: (sql, ...params) => {
				if (failing) throw new Error('disk I/O error')
				return state.run(sql, ...params)
			}
		}
		const dying = talk.mirror(flaky)
		talk.ask('Three.', '2026-12-20T12:00:02Z')
		await dying.sync()
		failing = true
		talk.answer('Four.', '2026-12-20T12:00:03Z')
		expect(await dying.sync()).toBe(false)
		await world.appendFile(
			`${DIR}/2026-12-20T120000.jsonl`,
			new TextEncoder().encode('{"at":"2026-12-20T12:00:04.000Z","id":5,"ki')
		)
		talk.ask('Five.', '2026-12-20T12:00:04Z')

		await talk.mirror().sync()

		const text = dec(await world.readFile(`${DIR}/2026-12-20T120000.jsonl`))
		expect(text).toContain('"id":5,"ki\n')
		expect(parseLines(text).map(({ id }) => id)).toEqual([1, 2, 3, 4, 5])
	})

	it('never claims a file whose creation it did not see through', async () => {
		const { world, state, talk } = await setup()
		// A process created this name and died before binding it.
		await put(world, `${DIR}/2026-12-20T120000.jsonl`, '')
		talk.ask('One.', '2026-12-20T12:00:00Z')
		// This one creates the next name and cannot bind it either.
		let failing = true
		const flaky: StateDatabase = {
			...state,
			exec: (sql) => state.exec(sql),
			get: (sql, ...params) => state.get(sql, ...params),
			run: (sql, ...params) => {
				if (failing && params[0] !== null) throw new Error('database is locked')
				return state.run(sql, ...params)
			}
		}
		expect(await talk.mirror(flaky).sync()).toBe(false)
		failing = false

		await talk.mirror().sync()

		expect(await sessionsOf(world)).toEqual({
			'2026-12-20T120000.jsonl': '',
			'2026-12-20T120000-1.jsonl': expect.stringContaining('One.')
		})
	})

	it('carries on after a conversation mirrored by day, without writing it again', async () => {
		const { world, talk } = await setup()
		talk.ask('Old.', '2026-12-19T12:00:00Z')
		talk.answer('Kept by day.', '2026-12-19T12:00:01Z')
		talk.ask('New.', '2026-12-20T12:00:00Z')
		await put(
			world,
			'/agents/main/transcripts/work/test/2026-12-19.jsonl',
			'{"at":"2026-12-19T12:00:00.000Z","id":1,"kind":"user","text":"Old."}\n{"at":"2026-12-19T12:00:01.000Z","id":2,"kind":"assistant","text":"Kept by day.","toolCalls":[]}\n'
		)

		await talk.mirror().sync()

		expect(await said(world)).toEqual({ '2026-12-20T120000.jsonl': ['New.'] })
	})
})
