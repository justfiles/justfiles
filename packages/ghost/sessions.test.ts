import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { type FauxResponseFactory, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai'
import { createRegistry, Harness } from '@earendil-works/pi-durable'
import { SqliteStorage } from '@earendil-works/pi-durable/storage/sqlite'
import { volume } from '@justfiles/fs'
import { memStore } from '@justfiles/fs/mem'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Ghost } from './index.ts'
import { parseLines } from './mirror.ts'
import { currentGeneration, REQUESTS_KEPT, useGeneration } from './rotation.ts'
import { openNodeSqliteState } from './state/node-sqlite.ts'
import {
	dailyOf,
	dec,
	faux,
	gate,
	models,
	openBounded,
	openOn,
	rotateAndReopen,
	snapshotOf,
	stateFile,
	systemPrompt,
	tables,
	today
} from './test-support.ts'
import * as timezone from './timezone.ts'
import { ASK } from './transcript.ts'

describe('state rotation', () => {
	function answerWithNotes(note: (messages: readonly object[]) => string | undefined) {
		faux.setResponses(
			Array.from({ length: 20 }, () => ({ messages }: { messages: readonly object[] }) => {
				const [system] = messages as { role: string; content?: unknown }[]
				if (system?.role !== 'system' || !String(system.content).startsWith('You are extracting'))
					return fauxAssistantMessage('ok')
				const result = note(messages)
				return result === undefined
					? fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'offline' })
					: fauxAssistantMessage(result)
			})
		)
	}

	it.each([
		'ghost_requests',
		'ghost_state'
	])('preserves the session when shutdown cannot write %s', async (table) => {
		const path = stateFile()
		const state = await openNodeSqliteState(path)
		const ghost = await openBounded(state, volume(memStore()), 0)
		await state.exec(`CREATE TRIGGER fail_write BEFORE INSERT ON ${table}
			BEGIN SELECT RAISE(ABORT, 'ledger unavailable'); END;`)
		faux.setResponses([fauxAssistantMessage('one'), fauxAssistantMessage('- Asked.')])
		const first = await ghost.ask('first', { id: 'a' })
		await ghost.newSession()
		await ghost.close()
		const reopened = await openOn(path)
		expect(snapshotOf(reopened).transcript.entries).toMatchObject([{ kind: 'reset' }])
		expect(await reopened.ask('first', { id: 'a' })).toEqual(first)
		expect(faux.state.callCount).toBe(2)
	})

	it.each([
		'DROP TABLE',
		'VACUUM'
	])('recovers when shutdown cleanup fails at %s', async (statement) => {
		const path = stateFile()
		const state = await openNodeSqliteState(path)
		const ghost = await openBounded(state, volume(memStore()), 0)
		const exec = state.exec.bind(state)
		let failed = false
		state.exec = async (sql) => {
			if (sql.startsWith(statement)) {
				failed = true
				throw new Error('cannot reclaim space')
			}
			return exec(sql)
		}
		faux.setResponses(['one', 'notes', 'two'].map((s) => fauxAssistantMessage(s)))
		const first = await ghost.ask('first', { id: 'a' })
		await ghost.newSession()
		expect(failed).toBe(false)
		await ghost.close()
		expect(failed).toBe(true)
		const reopened = await openOn(path)
		expect(await reopened.ask('first', { id: 'a' })).toEqual(first)
		expect(await reopened.ask('second', { id: 'b' })).toMatchObject({ text: 'two' })
	})

	it('keeps the previous retry window until a rotation succeeds', async () => {
		const path = stateFile()
		const state = await openNodeSqliteState(path)
		const ghost = await openBounded(state, volume(memStore()), 0)
		await useGeneration(
			state,
			0,
			{},
			Array.from({ length: REQUESTS_KEPT }, (_, i) => ({
				id: String(i),
				kind: ASK,
				outcome: { id: String(i), status: 'done', text: 'old answer' },
				seq: i - REQUESTS_KEPT
			}))
		)
		let offline = true
		answerWithNotes(() => (offline ? undefined : '- Asked.'))
		await ghost.ask('new', { id: 'new' })
		await ghost.newSession()
		expect(await ghost.ask('old', { id: '0' })).toMatchObject({ text: 'old answer' })
		await ghost.close()
		offline = false
		const reopened = await rotateAndReopen(path)
		expect(await reopened.ask('old', { id: '0' })).toMatchObject({ text: 'ok' })
	})

	it('recovers every pending reset in order after an outage spans two renewals', async () => {
		const path = stateFile()
		const world = volume(memStore())
		const state = await openNodeSqliteState(path)
		let offline = true
		answerWithNotes((messages) => {
			if (offline) return
			return JSON.stringify(messages).includes('apples') ? 'apples' : 'pears'
		})
		const ghost = await openBounded(state, world, 0)
		await ghost.ask('apples', { id: 'a' })
		await ghost.newSession()
		await ghost.ask('pears', { id: 'b' })
		await ghost.newSession()
		await ghost.close()
		offline = false
		const reopened = await openOn(path, undefined, world)
		await vi.waitFor(async () => expect(await dailyOf(world, today())).toBe('apples\n\npears\n'))
		await reopened.close()
	})

	it('reopens an oversized conversation without starting a session or asking for notes', async () => {
		const path = stateFile()
		const first = await openBounded(await openNodeSqliteState(path), volume(memStore()), 0)
		faux.setResponses([fauxAssistantMessage('one'), fauxAssistantMessage('two')])
		await first.ask('first', { id: 'a' })
		const session = snapshotOf(first).transcript.session
		await first.close()
		const ghost = await openBounded(await openNodeSqliteState(path), volume(memStore()), 0)
		expect(await ghost.ask('second', { id: 'b' })).toMatchObject({ text: 'two' })
		expect(snapshotOf(ghost).transcript.session).toBe(session)
		expect(snapshotOf(ghost).transcript.entries).toHaveLength(4)
		expect(faux.state.callCount).toBe(2)
	})

	it('lets Pi steer a follow-up running in the new session', async () => {
		const ghost = await openOn(':memory:')
		const firstTurn = gate()
		const resumed = gate()
		const followUpTurn = gate()
		faux.setResponses([
			async () => {
				await firstTurn.wait
				return fauxAssistantMessage('one')
			},
			async () => {
				resumed.resolve()
				await followUpTurn.wait
				return fauxAssistantMessage(fauxToolCall('read', { path: 'a.txt' }), {
					stopReason: 'toolUse'
				})
			},
			fauxAssistantMessage('steered'),
			fauxAssistantMessage('- First.')
		])
		const first = ghost.ask('first', { id: 'a' })
		const followUp = ghost.ask('second', { id: 'b' })
		await vi.waitFor(() => expect(snapshotOf(ghost).status.queued).toBe(1))
		const renewal = ghost.newSession()
		await vi.waitFor(() => expect(snapshotOf(ghost).status.queued).toBe(2))
		firstTurn.resolve()
		await resumed.wait
		const steer = ghost.ask('also check this', { id: 's', whenBusy: 'steer' })
		try {
			await vi.waitFor(() => expect(snapshotOf(ghost).status.queued).toBe(1))
		} finally {
			followUpTurn.resolve()
			await Promise.all([first, followUp, steer, renewal])
		}
		expect(await followUp).toMatchObject({ text: 'steered' })
		expect(await steer).toMatchObject({ text: 'steered' })
		expect(snapshotOf(ghost).transcript.entries.slice(0, 2)).toMatchObject([
			{ kind: 'reset' },
			{ kind: 'user', text: 'second' }
		])
	})

	it('honors notes saved by older versions after reopening', async () => {
		const path = stateFile()
		const storage = await SqliteStorage.open(await openNodeSqliteState(path))
		const harness = await Harness.open(storage, { models, registry: createRegistry() }, context)
		const root = await harness.root(context)
		await root.reset('old question', context)
		await root.reset(undefined, context)
		const reset = (await root.context(context)).head?.id
		if (!reset) throw new Error('missing reset')
		await root.submit({ type: 'write', entry: { kind: 'ghost.noted', data: { reset } } }, context)
		await harness.close(context)

		const ghost = await openOn(path)
		await ghost.newSession()
		expect(faux.state.callCount).toBe(0)
	})

	it('finds reset boundaries without paging through past turns', async () => {
		const ghost = await openOn(':memory:')
		faux.setResponses(
			['one', '- First.', 'two', '- Second.'].map((text) => fauxAssistantMessage(text))
		)
		await ghost.ask('first', { id: 'a' })
		const scans = vi.spyOn(SqliteStorage.prototype, 'scanEntries')
		try {
			await ghost.newSession()
			await ghost.ask('second', { id: 'b' })
			await ghost.newSession()
			expect(
				scans.mock.calls.filter(
					([query, limit]) => query.order !== 'ascending' && !query.maxEntryId && limit > 1
				)
			).toEqual([])
		} finally {
			scans.mockRestore()
		}
		expect(faux.state.callCount).toBe(4)
	})

	async function strandAsk(ghost: Ghost) {
		const held = gate()
		faux.setResponses([
			async () => {
				await held.wait
				return fauxAssistantMessage('malformed', { timestamp: NaN })
			}
		])
		const first = ghost.ask('first', { id: 'a' })
		const queued = ghost.ask('second', { id: 'b' })
		await vi.waitFor(() => expect(snapshotOf(ghost).status.queued).toBe(1))
		held.resolve()
		expect(await first).toMatchObject({ status: 'failed' })
		expect(snapshotOf(ghost).status).toMatchObject({ busy: false, queued: 1 })
		return { queued }
	}

	it.each([
		false,
		true
	])('keeps a stranded ask in the session that answers it (restart: %s)', async (restart) => {
		const path = stateFile()
		const world = volume(memStore())
		const start = async () => openBounded(await openNodeSqliteState(path), world, 0)
		let ghost = await start()
		const { queued } = await strandAsk(ghost)
		if (restart) {
			const interrupted = expect(queued).rejects.toThrow()
			await ghost.close()
			await interrupted
			ghost = await start()
		}

		faux.setResponses(['recovered', '- First.', '- Second.'].map((s) => fauxAssistantMessage(s)))
		await ghost.newSession()
		const answer = restart ? await ghost.ask('second', { id: 'b' }) : await queued
		expect(answer).toMatchObject({ status: 'done', text: 'recovered' })
		expect(snapshotOf(ghost).transcript.entries).toMatchObject([
			{ kind: 'reset' },
			{ kind: 'user', text: 'second' },
			{ kind: 'assistant', text: 'recovered' }
		])
		await ghost.close()
		const reopened = await rotateAndReopen(path, world)
		expect(await reopened.ask('second', { id: 'b' })).toEqual(answer)
	})

	function holdUntilAborted(started: ReturnType<typeof gate>): FauxResponseFactory {
		return (_, options) =>
			new Promise((_, reject) => {
				options?.signal?.addEventListener('abort', () => reject(options.signal?.reason))
				started.resolve()
			})
	}

	it('keeps Pi state when background compaction is still taking notes at shutdown', async () => {
		const path = stateFile()
		const ghost = await openBounded(await openNodeSqliteState(path), volume(memStore()), 0, {
			compaction: {
				reserveTokens: faux.getModel().contextWindow - 12000,
				keepRecentTokens: 1,
				backgroundTokens: 11999
			}
		})
		const started = gate()
		const hold = holdUntilAborted(started)
		const ok = fauxAssistantMessage('ok')
		const respond: FauxResponseFactory = (ctx, ...args) =>
			String(ctx.messages[0]?.content).startsWith('You are extracting') ? hold(ctx, ...args) : ok
		faux.setResponses([ok, respond, respond, fauxAssistantMessage('Notes')])
		await ghost.ask('x'.repeat(2000), { id: 'a' })
		await ghost.ask('next', { id: 'b' })
		await started.wait
		await ghost.newSession()
		await ghost.close()
		const db = await openNodeSqliteState(path)
		expect(await tables(db)).toContain('entries')
		await db.close()
	})

	it('rotates after a recovered reset preserving the marker number and aborted queued asks', async () => {
		const path = stateFile()
		const state = await openNodeSqliteState(path)
		const ghost = await openBounded(state, volume(memStore()), 0)
		const started = gate()
		faux.setResponses([holdUntilAborted(started), fauxAssistantMessage('Notes')])
		const ask = ghost.ask('question', { id: 'a' })
		await started.wait
		const queued = ghost.ask('queued', { id: 'b' })
		const reset = ghost.newSession()
		await vi.waitFor(() => expect(snapshotOf(ghost).status.queued).toBe(2))
		await ghost.abort()
		const [aborted] = await Promise.all([queued, ask, reset])
		expect(aborted.status).toBe('failed')
		const last = await state.get<{ id: number; record: string }>(
			'SELECT id, record FROM entries ORDER BY id DESC LIMIT 1'
		)
		expect.assert(last)
		expect(JSON.parse(last.record).kind).toBe('ghost.resume')
		await ghost.close()
		const db = await openNodeSqliteState(path)
		expect((await currentGeneration(db)).carried.idsBefore).toBe(last.id)
		await db.close()
		const reopened = await openOn(path)
		faux.setResponses([fauxAssistantMessage('unexpected retry')])
		expect(await reopened.ask('queued', { id: 'b' })).toEqual(aborted)
	})

	it('closes during a reset that resumed a stranded ask', async () => {
		const ghost = await openOn(':memory:')
		const { queued } = await strandAsk(ghost)
		const resumed = gate()
		faux.setResponses([holdUntilAborted(resumed)])
		const renewal = ghost.newSession()
		await resumed.wait
		const interrupted = expect(queued).rejects.toThrow()
		await ghost.close()
		await Promise.all([renewal, interrupted])
	})

	it('checks the cap only on shutdown and never during a live reset', async () => {
		const path = stateFile()
		const state = await openNodeSqliteState(path)
		const size = vi.spyOn(state, 'get')
		const ghost = await openBounded(state, volume(memStore()), 0)
		faux.setResponses([
			fauxAssistantMessage('Paris'),
			fauxAssistantMessage('- Asked about France.')
		])
		const answer = await ghost.ask('Capital of France?', { id: 'q1' })
		await ghost.newSession()
		expect(size).not.toHaveBeenCalledWith('PRAGMA page_count')
		expect(await tables(state)).toContain('entries')
		await ghost.close()
		expect(size).toHaveBeenCalledWith('PRAGMA page_count')
		const reopened = await openOn(path)
		expect(await reopened.ask('Capital of France?', { id: 'q1' })).toEqual(answer)
		expect(snapshotOf(reopened).transcript.entries).toEqual([])
		expect(faux.state.callCount).toBe(2)
	})

	it('carries asks whose ids name Object properties, and does not mistake them for answers', async () => {
		const path = stateFile()
		faux.setResponses([fauxAssistantMessage('Paris')])
		const first = await openOn(path)
		await first.ask('Capital of France?', { id: '__proto__' })
		await first.close()

		faux.setResponses([fauxAssistantMessage('- Asked about France.'), fauxAssistantMessage('Rome')])
		const second = await rotateAndReopen(path)

		expect(await second.ask('Capital of France?', { id: '__proto__' })).toEqual({
			id: '__proto__',
			status: 'done',
			text: 'Paris'
		})
		expect(await second.ask('Capital of Italy?', { id: 'constructor' })).toEqual({
			id: 'constructor',
			status: 'done',
			text: 'Rome'
		})
		expect(faux.state.callCount).toBe(3)
	})

	it('mirrors the new generation after the old one, with ids that go on rising', async () => {
		const path = stateFile()
		const world = volume(memStore())
		faux.setResponses([fauxAssistantMessage('one'), fauxAssistantMessage('two')])
		const first = await openOn(path, undefined, world)
		await first.ask('first', { id: '1' })
		await first.ask('second', { id: '2' })
		await first.close()

		faux.setResponses([fauxAssistantMessage('- Asked twice.'), fauxAssistantMessage('three')])
		const second = await rotateAndReopen(path, world)
		await second.ask('third', { id: '3' })
		await second.close()
		// A reopen carries on from the mirrored ids, not the generation's own.
		faux.setResponses([fauxAssistantMessage('four')])
		const third = await openOn(path, undefined, world)
		await third.ask('fourth', { id: '4' })
		await third.close()

		const lines = parseLines(
			dec(await world.readFile(`/.ghost/agents/main/transcripts/test/${today()}.jsonl`))
		)
		expect(lines).toMatchObject([
			{ kind: 'user', text: 'first' },
			{ kind: 'assistant', text: 'one' },
			{ kind: 'user', text: 'second' },
			{ kind: 'assistant', text: 'two' },
			{ kind: 'reset' },
			{ kind: 'user', text: 'third' },
			{ kind: 'assistant', text: 'three' },
			{ kind: 'user', text: 'fourth' },
			{ kind: 'assistant', text: 'four' }
		])
		const ids = lines.map((line) => line.id)
		expect(ids).toEqual([...new Set(ids)].sort((a, b) => a - b))
	})

	it('defers rotation while the mirror is unwritable without taking notes twice', async () => {
		const path = stateFile()
		const state = await openNodeSqliteState(path)
		const world = volume(memStore())
		faux.setResponses([fauxAssistantMessage('one'), fauxAssistantMessage('- Asked.')])
		const ghost = await openBounded(state, world, 0)
		const append = world.appendFile.bind(world)
		const failure = vi.spyOn(world, 'appendFile').mockImplementation(async (file, data) => {
			if (file.endsWith('.jsonl')) throw new Error('read-only transcript')
			await append(file, data)
		})
		await ghost.ask('first', { id: '1' })
		await ghost.newSession()
		expect(await tables(state)).toContain('entries')
		expect(await dailyOf(world, today())).toBe('- Asked.\n')
		await ghost.close()
		failure.mockRestore()
		const reopened = await openOn(path, undefined, world)
		expect(snapshotOf(reopened).transcript.entries).toMatchObject([{ kind: 'reset' }])
		expect(faux.state.callCount).toBe(2)
	})

	it('drops the old generation at open when the process died before it did', async () => {
		const path = stateFile()
		faux.setResponses([fauxAssistantMessage('one')])
		const first = await openOn(path)
		await first.ask('first', { id: '1' })
		await first.close()
		const state = await openNodeSqliteState(path)
		await state.run("INSERT INTO ghost_state (singleton, generation, carried) VALUES (1, 1, '{}')")

		const second = await openBounded(state, volume(memStore()), Number.POSITIVE_INFINITY)

		await vi.waitFor(() => expect(snapshotOf(second).transcript.entries).toEqual([]))
		expect(
			(await tables(state)).filter((name) => !/^(g1_|ghost_state$|ghost_requests$)/.test(name))
		).toEqual([])
	})
})

describe('a new session each day', () => {
	// 2026-10-19 12:00 UTC; with the default boundary the next day starts at 04:00.
	const NOW = new Date('2026-10-19T12:00:00Z')

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'] })
		vi.setSystemTime(NOW)
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	const kinds = (ghost: Ghost) => snapshotOf(ghost).transcript.entries.map((entry) => entry.kind)

	/** Answers for an ask, the note on it, and the next day's ask; `next` is what that one saw. */
	function acrossDays() {
		const seen = { note: '', next: { messages: [] as { role: string }[] } }
		faux.setResponses([
			fauxAssistantMessage('noted'),
			(context) => {
				seen.note = JSON.stringify(context.messages)
				return fauxAssistantMessage('- The secret is 42.')
			},
			(context) => {
				seen.next = context
				return fauxAssistantMessage('fresh')
			}
		])
		return seen
	}

	it('starts a new session at the first ask of a day, with notes on the old one in its prompt', async () => {
		const world = volume(memStore())
		const ghost = await openOn(':memory:', undefined, world)
		const seen = acrossDays()
		await ghost.ask('The secret is 42.', { id: '1' })

		vi.setSystemTime(new Date('2026-10-20T04:00:00Z'))
		const settled = await ghost.ask('What now?', { id: '2' })

		expect(settled).toMatchObject({ status: 'done', text: 'fresh' })
		expect(seen.note).toContain('The secret is 42.')
		expect(await dailyOf(world, '2026-10-20')).toBe('- The secret is 42.\n')
		const sent = seen.next.messages.filter((message) => message.role !== 'system')
		expect(JSON.stringify(sent)).not.toContain('The secret is 42.')
		expect(systemPrompt(seen.next)).toContain('## 2026-10-20, shell test\n\n- The secret is 42.')
		expect(systemPrompt(seen.next)).toContain('Each day starts a new conversation')
		expect(snapshotOf(ghost).transcript.entries).toMatchObject([
			{ kind: 'reset' },
			{ kind: 'user', text: 'What now?' },
			{ kind: 'assistant', text: 'fresh' }
		])
	})

	it('opens the day for an observation too, but never under a running turn', async () => {
		const ghost = await openOn(':memory:')
		const { wait: held, resolve: release } = gate()
		faux.setResponses([
			fauxAssistantMessage('noted'),
			async () => {
				await held
				return fauxAssistantMessage('late answer')
			},
			fauxAssistantMessage('- Asked late.'),
			fauxAssistantMessage('Try x.')
		])
		await ghost.ask('The secret is 42.', { id: '1' })

		vi.setSystemTime(new Date('2026-10-20T04:00:00Z'))
		// Steered in, so it does not open the day itself; the observation must not either.
		const late = ghost.ask('One more thing.', { id: '2', whenBusy: 'steer' })
		await vi.waitFor(() => expect(snapshotOf(ghost).status.busy).toBe(true))
		const day = vi.spyOn(timezone, 'sessionDay')
		try {
			expect(await ghost.observe('saved a.c', { id: 'o1' })).toMatchObject({ status: 'busy' })
			expect(day).not.toHaveBeenCalled()
		} finally {
			day.mockRestore()
			release()
			expect(await late).toMatchObject({ status: 'done', text: 'late answer' })
		}
		expect(kinds(ghost)).not.toContain('reset')

		expect(await ghost.observe('saved a.c', { id: 'o2' })).toMatchObject({ status: 'remark' })
		expect(kinds(ghost)).toEqual(['reset', 'assistant'])
	})

	it("admits a steer racing an observation's new day only after the observation", async () => {
		const ghost = await openOn(':memory:')
		const { wait: noting, resolve: release } = gate()
		faux.setResponses([
			fauxAssistantMessage('noted'),
			async () => {
				await noting
				return fauxAssistantMessage('- The secret is 42.')
			},
			fauxAssistantMessage('Try x.'),
			fauxAssistantMessage('Because.')
		])
		await ghost.ask('The secret is 42.', { id: '1' })

		vi.setSystemTime(new Date('2026-10-20T04:00:00Z'))
		const observed = ghost.observe('saved a.c', { id: 'o' })
		await vi.waitFor(() => expect(faux.state.callCount).toBe(2))
		const steered = ghost.ask('Why?', { id: '2', whenBusy: 'steer' })
		// Held behind the observation's reset, not running under it.
		await new Promise((resolve) => setTimeout(resolve, 50))
		expect(snapshotOf(ghost).status.busy).toBe(false)
		release()

		expect(await observed).toMatchObject({ status: 'remark', text: 'Try x.' })
		expect(await steered).toEqual({ id: '2', status: 'done', text: 'Because.' })
		expect(kinds(ghost)).toEqual(['reset', 'assistant', 'user', 'assistant'])
	})

	it("turns an observation away at once while an ask's new day is still taking notes", async () => {
		const ghost = await openOn(':memory:')
		const { wait: noting, resolve: release } = gate()
		faux.setResponses([
			fauxAssistantMessage('noted'),
			async () => {
				await noting
				return fauxAssistantMessage('- The secret is 42.')
			},
			fauxAssistantMessage('Next.')
		])
		await ghost.ask('The secret is 42.', { id: '1' })

		vi.setSystemTime(new Date('2026-10-20T04:00:00Z'))
		const asked = ghost.ask('And now?', { id: '2' })
		await vi.waitFor(() => expect(faux.state.callCount).toBe(2))
		const late = new Promise((resolve) => setTimeout(() => resolve('waited'), 1000))
		expect(await Promise.race([ghost.observe('saved a.c', { id: 'o' }), late])).toEqual({
			id: 'o',
			status: 'busy'
		})
		release()
		expect(await asked).toEqual({ id: '2', status: 'done', text: 'Next.' })
	})

	it('lets a retry join an observation still opening the day behind which an ask waits', async () => {
		const ghost = await openOn(':memory:')
		const { wait: noting, resolve: release } = gate()
		faux.setResponses([
			fauxAssistantMessage('noted'),
			async () => {
				await noting
				return fauxAssistantMessage('- The secret is 42.')
			},
			fauxAssistantMessage('Try x.'),
			fauxAssistantMessage('Next.')
		])
		await ghost.ask('The secret is 42.', { id: '1' })

		vi.setSystemTime(new Date('2026-10-20T04:00:00Z'))
		const observed = ghost.observe('saved a.c', { id: 'o' })
		await vi.waitFor(() => expect(faux.state.callCount).toBe(2))
		const asked = ghost.ask('And now?', { id: '2' })
		const retried = ghost.observe('saved a.c', { id: 'o' })
		release()

		const remark = { id: 'o', status: 'remark', text: 'Try x.' }
		expect(await observed).toEqual(remark)
		expect(await retried).toEqual(remark)
		expect(await asked).toEqual({ id: '2', status: 'done', text: 'Next.' })
		expect(faux.state.callCount).toBe(4)
	})

	it('reports an observation answer cut off at its token limit as failed, not silent', async () => {
		const ghost = await openOn(':memory:')
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall('bash', { command: 'rm -rf /' })], {
				stopReason: 'length'
			})
		])

		expect(await ghost.observe('saved a.c', { id: 'o' })).toEqual({
			id: 'o',
			status: 'failed',
			failure: { kind: 'error', message: 'length' }
		})
	})

	it('keeps the session until the boundary hour', async () => {
		const ghost = await openOn(':memory:')
		faux.setResponses([fauxAssistantMessage('one'), fauxAssistantMessage('two')])
		await ghost.ask('First.', { id: '1' })

		vi.setSystemTime(new Date('2026-10-20T03:59:00Z'))
		await ghost.ask('Second.', { id: '2' })

		expect(kinds(ghost)).toEqual(['user', 'assistant', 'user', 'assistant'])
		expect(faux.state.callCount).toBe(2)
	})

	it('takes the day from the time zone, at its boundary hour', async () => {
		const world = volume(memStore())
		// 2026-10-20 01:00 in Auckland: before 04:00, so still the 19th's session.
		const ghost = await openOn(':memory:', undefined, world, { timeZone: 'Pacific/Auckland' })
		acrossDays()
		await ghost.ask('The secret is 42.', { id: '1' })

		// 04:00 on the 20th in Auckland, while UTC is still on the 19th.
		vi.setSystemTime(new Date('2026-10-19T15:00:00Z'))
		await ghost.ask('What now?', { id: '2' })

		expect(kinds(ghost)).toEqual(['reset', 'user', 'assistant'])
		expect(await dailyOf(world, '2026-10-20')).toBe('- The secret is 42.\n')
	})

	function withCompaction(keepRecentTokens: number, path = ':memory:') {
		return openOn(path, undefined, undefined, {
			compaction: {
				reserveTokens: faux.getModel().contextWindow - 500,
				keepRecentTokens,
				backgroundTokens: 0
			}
		})
	}

	it('recovers the session ID through Pi head markers when reopening a compacted session', async () => {
		const path = stateFile()
		const ghost = await withCompaction(1, path)
		await ghost.newSession()
		const session = snapshotOf(ghost).transcript.session
		faux.setResponses(Array.from({ length: 12 }, () => () => fauxAssistantMessage('ok')))
		await ghost.ask('x'.repeat(2000), { id: 'a' })
		await ghost.ask('next', { id: 'b' })
		const [head] = snapshotOf(ghost).transcript.entries
		if (head?.kind !== 'compaction') throw new Error('expected a compacted context')
		await ghost.close()
		const lookup = vi.spyOn(SqliteStorage.prototype, 'findLatestHeadMarker')
		try {
			const reopened = await openOn(path)
			expect(snapshotOf(reopened).transcript.session).toBe(session)
			await reopened.close()
			expect(lookup).toHaveBeenCalledWith(expect.anything(), head.id - 1, expect.anything())
		} finally {
			lookup.mockRestore()
		}
	})

	it('resets after a compaction that crossed the boundary and kept the old history', async () => {
		const ghost = await withCompaction(120)
		// Answers, notes and summaries alike, each timed when asked for; only the kinds and
		// times of the entries matter here.
		faux.setResponses(Array.from({ length: 12 }, () => () => fauxAssistantMessage('ok')))
		vi.setSystemTime(new Date('2026-10-19T03:00:00Z'))
		await ghost.ask('x'.repeat(2000), { id: 'a' })
		vi.setSystemTime(new Date('2026-10-19T03:50:00Z'))
		await ghost.ask('Still the same day.', { id: 'b' })
		const session = snapshotOf(ghost).transcript.session
		// Past the boundary, a steer compacts without a reset: pi writes the system message
		// anew, with this time, ahead of the history it keeps from before the boundary.
		vi.setSystemTime(new Date('2026-10-19T04:10:00Z'))
		await ghost.ask('Go on.', { id: 'c', whenBusy: 'steer' })
		expect(kinds(ghost)).toContain('compaction')
		expect(snapshotOf(ghost).transcript.session).toBe(session)
		expect(kinds(ghost)).not.toContain('reset')

		vi.setSystemTime(new Date('2026-10-19T09:00:00Z'))
		await ghost.ask('What now?', { id: 'd' })

		expect(kinds(ghost)).toEqual(['reset', 'user', 'assistant'])
		expect(snapshotOf(ghost).transcript.session).not.toBe(session)
	})

	it('leaves a queued handoff to Pi without judging the outgoing session by its date', async () => {
		const ghost = await openOn(':memory:')
		const held = gate()
		faux.setResponses([
			async () => {
				await held.wait
				return fauxAssistantMessage('one')
			},
			fauxAssistantMessage('two'),
			fauxAssistantMessage('- First.')
		])
		const first = ghost.ask('First.', { id: '1' })
		await vi.waitFor(() => expect(faux.state.callCount).toBe(1))
		vi.setSystemTime(new Date('2026-10-20T04:00:00Z'))
		const reset = ghost.newSession('keep this')
		const day = vi.spyOn(timezone, 'sessionDay')
		const followUp = ghost.ask('Second.', { id: '2' })
		try {
			await vi.waitFor(() => expect(snapshotOf(ghost).status.queued).toBe(2))
			expect(day).not.toHaveBeenCalled()
		} finally {
			day.mockRestore()
			held.resolve()
			await Promise.all([first, reset, followUp])
		}
		expect(snapshotOf(ghost).transcript.entries).toMatchObject([
			{ kind: 'reset', handoff: 'keep this' },
			{ kind: 'user', text: 'Second.' },
			{ kind: 'assistant', text: 'two' }
		])
	})

	it('lets a steer into the running turn, whatever the day', async () => {
		const ghost = await openOn(':memory:')
		const { wait: answering, resolve: started } = gate()
		const { wait: held, resolve: release } = gate()
		faux.setResponses([
			async () => {
				started()
				await held
				return fauxAssistantMessage('one')
			},
			fauxAssistantMessage('two')
		])

		const first = ghost.ask('First.', { id: '1' })
		await answering
		vi.setSystemTime(new Date('2026-10-20T04:00:00Z'))
		const second = ghost.ask('Second.', { id: '2', whenBusy: 'steer' })
		release()
		await Promise.all([first, second])

		expect(kinds(ghost)).not.toContain('reset')
		expect(faux.state.callCount).toBe(2)
	})

	it('does not start another session when the day opens on a fresh one', async () => {
		const ghost = await openOn(':memory:')
		faux.setResponses([
			fauxAssistantMessage('one'),
			fauxAssistantMessage('- First.'),
			fauxAssistantMessage('two')
		])
		await ghost.ask('First.', { id: '1' })
		await ghost.newSession()

		vi.setSystemTime(new Date('2026-10-20T04:00:00Z'))
		await ghost.ask('Second.', { id: '2' })

		expect(kinds(ghost)).toEqual(['reset', 'user', 'assistant'])
		expect(faux.state.callCount).toBe(3)
	})

	it('answers a retried ask from its record without opening the day', async () => {
		const ghost = await openOn(':memory:')
		faux.setResponses([fauxAssistantMessage('one')])
		const first = await ghost.ask('First.', { id: '1' })

		vi.setSystemTime(new Date('2026-10-20T04:00:00Z'))
		const again = await ghost.ask('First.', { id: '1' })

		expect(again).toEqual(first)
		expect(kinds(ghost)).toEqual(['user', 'assistant'])
		expect(faux.state.callCount).toBe(1)
	})

	it('keeps one session across days with the boundary off', async () => {
		const ghost = await openOn(':memory:', undefined, undefined, { dayBoundary: false })
		faux.setResponses([
			(context) => {
				expect(systemPrompt(context)).not.toContain('Each day starts a new conversation')
				return fauxAssistantMessage('one')
			},
			fauxAssistantMessage('two')
		])
		await ghost.ask('First.', { id: '1' })

		vi.setSystemTime(new Date('2026-10-21T12:00:00Z'))
		await ghost.ask('Second.', { id: '2' })

		expect(kinds(ghost)).toEqual(['user', 'assistant', 'user', 'assistant'])
		expect(faux.state.callCount).toBe(2)
	})

	it('refuses a boundary that is not an hour', async () => {
		await expect(openOn(':memory:', undefined, undefined, { dayBoundary: 24 })).rejects.toThrow(
			'dayBoundary'
		)
	})
})
