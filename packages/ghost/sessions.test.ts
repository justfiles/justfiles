import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai'
import { volume } from '@justfiles/fs'
import { memStore } from '@justfiles/fs/mem'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Ghost } from './index.ts'
import { parseLines } from './mirror.ts'
import { REQUESTS_KEPT, stageRequests } from './rotation.ts'
import { openNodeSqliteState } from './state/node-sqlite.ts'
import {
	dailyOf,
	dec,
	faux,
	gate,
	openBounded,
	openOn,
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

	it('opens and renews when SQLite cannot report its size', async () => {
		const state = await openNodeSqliteState(':memory:')
		const get = state.get.bind(state)
		state.get = (sql, ...args) => {
			if (sql === 'PRAGMA page_count') throw new Error('page count unavailable')
			return get(sql, ...args)
		}
		const ghost = await openBounded(state, volume(memStore()), 0)
		faux.setResponses([fauxAssistantMessage('one'), fauxAssistantMessage('- Asked.')])
		await ghost.ask('first', { id: 'a' })
		await ghost.newSession('next')
		expect(snapshotOf(ghost).transcript.entries).toMatchObject([{ kind: 'reset', handoff: 'next' }])
	})

	it('resets without losing retries or repeating notes when the ledger rejects a write', async () => {
		const state = await openNodeSqliteState(':memory:')
		const ghost = await openBounded(state, volume(memStore()), 0)
		await state.exec(`CREATE TRIGGER fail_write BEFORE INSERT ON ghost_requests
			BEGIN SELECT RAISE(ABORT, 'ledger unavailable'); END;`)
		faux.setResponses([fauxAssistantMessage('one'), fauxAssistantMessage('- Asked.')])
		const first = await ghost.ask('first', { id: 'a' })
		await ghost.newSession()
		expect(snapshotOf(ghost).transcript.entries).toMatchObject([{ kind: 'reset' }])
		expect(await ghost.ask('first', { id: 'a' })).toEqual(first)
		expect(faux.state.callCount).toBe(2)
	})

	it('keeps the previous retry window until a rotation succeeds', async () => {
		const state = await openNodeSqliteState(':memory:')
		const ghost = await openBounded(state, volume(memStore()), 0)
		await stageRequests(
			state,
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
		offline = false
		await ghost.newSession()
		expect(await ghost.ask('old', { id: '0' })).toMatchObject({ text: 'ok' })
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

	it('serves watchers and refuses new observations while startup rotation waits for a note', async () => {
		const path = stateFile()
		const world = volume(memStore())
		const started = gate()
		const held = gate()
		faux.setResponses([
			fauxAssistantMessage('one'),
			async () => {
				started.resolve()
				await held.wait
				return fauxAssistantMessage('- Asked once.')
			}
		])
		const first = await openOn(path, undefined, world)
		await first.ask('first', { id: 'a' })
		await first.close()
		let available = false
		const opening = openBounded(await openNodeSqliteState(path), world, 0)
		void opening.then(() => {
			available = true
		})
		await started.wait
		try {
			await vi.waitFor(() => expect(available).toBe(true))
			const ghost = await opening
			expect(snapshotOf(ghost).transcript.entries).toHaveLength(2)
			expect(await ghost.observe('build', { id: 'o' })).toEqual({ id: 'o', status: 'busy' })
		} finally {
			held.resolve()
		}
		const ghost = await opening
		expect(await ghost.ask('first', { id: 'a' })).toMatchObject({ text: 'one' })
		expect(snapshotOf(ghost).transcript.entries).toEqual([])
	})

	it('checks the cap after a turn that was still running when renewal was requested', async () => {
		const state = await openNodeSqliteState(':memory:')
		const ghost = await openBounded(state, volume(memStore()), 1024 * 1024)
		const started = gate()
		const held = gate()
		faux.setResponses([
			async () => {
				started.resolve()
				await held.wait
				return fauxAssistantMessage('done')
			},
			fauxAssistantMessage('- Asked.')
		])
		const ask = ghost.ask('question', { id: 'a' })
		await started.wait
		await state.exec(
			'CREATE TABLE ballast (bytes BLOB); INSERT INTO ballast VALUES (zeroblob(2097152))'
		)
		const renewal = ghost.newSession()
		await new Promise((resolve) => setImmediate(resolve))
		held.resolve()
		expect(await ask).toMatchObject({ text: 'done' })
		await renewal
		expect(await tables(state)).not.toContain('ballast')
		expect(await ghost.ask('question', { id: 'a' })).toMatchObject({ text: 'done' })
	})

	it('moves to a fresh generation once the state outgrows its bound, after a note on the old one', async () => {
		const path = stateFile()
		const world = volume(memStore())
		faux.setResponses([fauxAssistantMessage('one'), fauxAssistantMessage('two')])
		const first = await openOn(path, undefined, world)
		await first.ask('first', { id: '1' })
		await first.ask('second', { id: '2' })
		await first.close()

		faux.setResponses([fauxAssistantMessage('- Asked twice.'), fauxAssistantMessage('three')])
		const second = await openBounded(await openNodeSqliteState(path), world, 0)
		const settled = await second.ask('third', { id: '3' })

		expect(settled).toEqual({ id: '3', status: 'done', text: 'three' })
		expect(snapshotOf(second).transcript.entries).toMatchObject([
			{ kind: 'user', text: 'third' },
			{ kind: 'assistant', text: 'three' }
		])
		expect(await dailyOf(world, today())).toBe('- Asked twice.\n')
		expect(snapshotOf(second).status.consolidation).toEqual({ from: today(), running: false })
		await second.close()
		const state = await openNodeSqliteState(path)
		expect(
			(await tables(state)).filter((name) => !/^(g1_|ghost_state$|ghost_requests$)/.test(name))
		).toEqual([])
		await state.close()

		// The new generation is the one a later open finds.
		const third = await openOn(path, undefined, world)
		expect(snapshotOf(third).transcript.entries).toMatchObject([
			{ kind: 'user', text: 'third' },
			{ kind: 'assistant', text: 'three' }
		])
	})

	it('answers a retry of an ask from before the rotation without asking again', async () => {
		const path = stateFile()
		faux.setResponses([fauxAssistantMessage('Paris')])
		const first = await openOn(path)
		await first.ask('Capital of France?', { id: 'q1' })
		await first.close()

		faux.setResponses([fauxAssistantMessage('- Asked about France.')])
		const second = await openBounded(await openNodeSqliteState(path), volume(memStore()), 0)
		await vi.waitFor(() => expect(snapshotOf(second).transcript.entries).toEqual([]))
		const retried = await second.ask('Capital of France?', { id: 'q1' })
		await second.close()

		expect(retried).toEqual({ id: 'q1', status: 'done', text: 'Paris' })
		expect(faux.state.callCount).toBe(2)
		// Also once the process that rotated is gone.
		const third = await openOn(path)
		expect(await third.ask('Capital of France?', { id: 'q1' })).toEqual(retried)
		expect(snapshotOf(third).transcript.entries).toEqual([])
	})

	it('carries asks whose ids name Object properties, and does not mistake them for answers', async () => {
		const path = stateFile()
		faux.setResponses([fauxAssistantMessage('Paris')])
		const first = await openOn(path)
		await first.ask('Capital of France?', { id: '__proto__' })
		await first.close()

		faux.setResponses([fauxAssistantMessage('- Asked about France.'), fauxAssistantMessage('Rome')])
		const second = await openBounded(await openNodeSqliteState(path), volume(memStore()), 0)
		await vi.waitFor(() => expect(snapshotOf(second).transcript.entries).toEqual([]))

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
		const second = await openBounded(await openNodeSqliteState(path), world, 0)
		await vi.waitFor(() => expect(snapshotOf(second).transcript.entries).toEqual([]))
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
			{ kind: 'user', text: 'third' },
			{ kind: 'assistant', text: 'three' },
			{ kind: 'user', text: 'fourth' },
			{ kind: 'assistant', text: 'four' }
		])
		const ids = lines.map((line) => line.id)
		expect(ids).toEqual([...new Set(ids)].sort((a, b) => a - b))
	})

	it('keeps unmirrored history and takes notes only once when renewal falls back to reset', async () => {
		const path = stateFile()
		const world = volume(memStore())
		faux.setResponses([fauxAssistantMessage('one'), fauxAssistantMessage('- Asked.')])
		const first = await openOn(path, undefined, world)
		const append = world.appendFile.bind(world)
		const failure = vi.spyOn(world, 'appendFile').mockImplementation(async (file, data) => {
			if (file.endsWith('.jsonl')) throw new Error('read-only transcript')
			await append(file, data)
		})
		await first.ask('first', { id: '1' })
		await first.close()
		const second = await openBounded(await openNodeSqliteState(path), world, 0)
		await second.ask('first', { id: '1' })
		expect(snapshotOf(second).transcript.entries).toHaveLength(2)
		expect(faux.state.callCount).toBe(1)
		await second.newSession()
		expect(faux.state.callCount).toBe(2)
		expect(await dailyOf(world, today())).toBe('- Asked.\n')
		failure.mockRestore()
		await second.close()
		const third = await openBounded(await openNodeSqliteState(path), world, 0)
		await vi.waitFor(() => expect(snapshotOf(third).transcript.entries).toEqual([]))
	})

	it('keeps the old generation when its note fails, and rotates once one is taken', async () => {
		const path = stateFile()
		const world = volume(memStore())
		let notesFail = true
		answerWithNotes(() => (notesFail ? undefined : '- Asked.'))
		const first = await openOn(path, undefined, world)
		await first.ask('first', { id: '1' })
		await first.close()

		const ghost = await openBounded(await openNodeSqliteState(path), world, 0)
		await ghost.ask('second', { id: '2' })
		const state = await openNodeSqliteState(path)
		expect(await tables(state)).toContain('entries')
		await state.close()

		notesFail = false
		await ghost.newSession()
		expect(snapshotOf(ghost).transcript.entries).toEqual([])
		expect(await dailyOf(world, today())).toBe('- Asked.\n')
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

	it('resets after a compaction that crossed the boundary and kept the old history', async () => {
		const ghost = await openOn(':memory:', undefined, undefined, {
			compaction: {
				reserveTokens: faux.getModel().contextWindow - 500,
				keepRecentTokens: 120,
				backgroundTokens: 0
			}
		})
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
