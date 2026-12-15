import { fauxAssistantMessage } from '@earendil-works/pi-ai'
import { type Volume, volume } from '@justfiles/fs'
import { memStore } from '@justfiles/fs/mem'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Ghost } from './index.ts'
import { openNodeSqliteState } from './state/node-sqlite.ts'
import {
	dec,
	enc,
	faux,
	openBounded,
	openOn,
	put,
	snapshotOf,
	stateFile,
	tables
} from './test-support.ts'

describe('daily consolidation', () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'] })
		vi.setSystemTime(new Date('2026-10-19T12:00:00Z'))
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	const CORE = '/.ghost/core.md'
	const stateOf = (ghost: Ghost) => snapshotOf(ghost).status.consolidation
	const day = (iso: string) => vi.setSystemTime(new Date(`${iso}T09:00:00Z`))
	/** Long enough for a run that was going to start to have asked the model. */
	const settle = () => new Promise((resolve) => setTimeout(resolve, 50))

	/**
	 * Answer consolidation requests with `answers` in turn, running the functions among them
	 * first, and everything else 'ok'; returns each consolidation request's prompt.
	 */
	function consolidations(...answers: (string | (() => unknown))[]): string[] {
		const requests: string[] = []
		const steps = [...answers]
		faux.setResponses(
			Array.from({ length: 40 }, () => async (context: { messages: readonly object[] }) => {
				const [system] = context.messages as { role: string; content?: unknown }[]
				if (!String(system?.content).startsWith('You are extracting durable facts'))
					return fauxAssistantMessage('ok')
				requests.push(String((context.messages.at(-1) as { content: unknown }).content))
				for (let step = steps.shift(); step !== undefined; step = steps.shift()) {
					if (typeof step === 'string') return fauxAssistantMessage(step)
					await step()
				}
				throw new Error('no answer left')
			})
		)
		return requests
	}

	it("appends the finished days' notes from every shell to core.md after an ask, and waits for the next", async () => {
		const world = volume(memStore())
		await put(world, CORE, '- Likes tea.\n')
		const requests = consolidations('- Prefers dark mode.')
		const ghost = await openOn(':memory:', undefined, world)
		expect(stateOf(ghost)).toEqual({ from: '2026-10-19', running: false })
		await put(world, '/.ghost/daily/2026-10-19.test.md', '- Fixed the login test.')
		await put(world, '/.ghost/daily/2026-10-19.laptop.md', '- Prefers dark mode.')
		// The 19th is not over yet.
		await ghost.ask('Same day.', { id: '1' })
		await settle()
		expect(requests).toEqual([])

		day('2026-10-20')
		await put(world, '/.ghost/daily/2026-10-20.test.md', '- Still today.')
		await settle()
		expect(requests).toEqual([])
		await ghost.ask('Next day.', { id: '2' })

		await vi.waitFor(() => expect(stateOf(ghost)).toEqual({ from: '2026-10-20', running: false }))
		expect(dec(await world.readFile(CORE))).toBe(
			'- Likes tea.\n\n## 2026-10-19\n\n- Prefers dark mode.\n'
		)
		expect(requests).toHaveLength(1)
		expect(requests[0]).toContain('- Likes tea.')
		expect(requests[0]).toContain('# Daily notes, 2026-10-19, shell laptop\n\n- Prefers dark mode.')
		expect(requests[0]).toContain(
			'# Daily notes, 2026-10-19, shell test\n\n- Fixed the login test.'
		)
		expect(requests[0]).not.toContain('Still today')
		expect(await world.exists(`${CORE}.tmp`)).toBe(false)
	})

	it('waits for the asks queued behind the one that answered', async () => {
		const world = volume(memStore())
		const order: string[] = []
		let release: () => void = () => {}
		const held = new Promise<void>((resolve) => {
			release = resolve
		})
		faux.setResponses([
			async () => {
				await held
				order.push('first')
				return fauxAssistantMessage('one')
			},
			// Slow, so a run that did not wait for it would ask the model first.
			async () => {
				await settle()
				order.push('second')
				return fauxAssistantMessage('two')
			},
			() => {
				order.push('consolidation')
				return fauxAssistantMessage('- From A.')
			}
		])
		const ghost = await openOn(':memory:', undefined, world)
		await put(world, '/.ghost/daily/2026-10-19.test.md', '- A.')
		day('2026-10-20')

		const first = ghost.ask('First.', { id: '1' })
		await vi.waitFor(() => expect(snapshotOf(ghost).status.busy).toBe(true))
		const second = ghost.ask('Second.', { id: '2' })
		await vi.waitFor(() => expect(snapshotOf(ghost).status.queued).toBe(1))
		release()
		await Promise.all([first, second])

		await vi.waitFor(() => expect(stateOf(ghost)).toEqual({ from: '2026-10-20', running: false }))
		expect(order).toEqual(['first', 'second', 'consolidation'])
	})

	it('leaves core.md alone when it changed during the run, and takes those days again the next', async () => {
		const world = volume(memStore())
		await put(world, CORE, '- Likes tea.\n')
		const requests = consolidations(
			// The agent appends a bullet while the run's answer is being made.
			() => world.appendFile(CORE, enc('- Added meanwhile.\n')),
			'- From A.',
			'- From A and B.'
		)
		const ghost = await openOn(':memory:', undefined, world)
		await put(world, '/.ghost/daily/2026-10-19.test.md', '- A.')

		day('2026-10-20')
		await ghost.ask('hi', { id: '1' })
		await vi.waitFor(() => {
			expect(requests).toHaveLength(1)
			expect(stateOf(ghost)).toEqual({ from: '2026-10-19', running: false })
		})
		expect(dec(await world.readFile(CORE))).toBe('- Likes tea.\n- Added meanwhile.\n')

		await put(world, '/.ghost/daily/2026-10-20.test.md', '- B.')
		day('2026-10-21')
		await ghost.ask('hi', { id: '2' })
		await vi.waitFor(() => expect(stateOf(ghost)).toEqual({ from: '2026-10-21', running: false }))
		expect(dec(await world.readFile(CORE))).toBe(
			'- Likes tea.\n- Added meanwhile.\n\n## 2026-10-19 to 2026-10-20\n\n- From A and B.\n'
		)
		expect(requests[1]).toContain('- A.')
		expect(requests[1]).toContain('- B.')
	})

	it('takes every day missed while closed after the first ask, not at open', async () => {
		const path = stateFile()
		const world = volume(memStore())
		for (const day of ['2026-10-19', '2026-10-20', '2026-10-21'])
			await put(world, `/.ghost/daily/${day}.test.md`, `- On ${day}.`)
		const requests = consolidations('- Three days.')
		await (await openOn(path, undefined, world)).close()

		day('2026-10-22')
		const ghost = await openOn(path, undefined, world)
		await settle()
		expect(requests).toEqual([])
		await ghost.ask('Morning.', { id: '1' })

		await vi.waitFor(() => expect(stateOf(ghost)).toEqual({ from: '2026-10-22', running: false }))
		expect(dec(await world.readFile(CORE))).toBe('## 2026-10-19 to 2026-10-21\n\n- Three days.\n')
		for (const day of ['2026-10-19', '2026-10-20', '2026-10-21'])
			expect(requests[0]).toContain(`- On ${day}.`)
	})

	it('keeps one task however often consolidation was turned off and on', async () => {
		const path = stateFile()
		const world = volume(memStore())
		await put(world, '/.ghost/daily/2026-10-19.test.md', '- A.')
		const requests = consolidations('- From A.', '- Again.')
		for (let i = 0; i < 51; i++) {
			await (await openOn(path, undefined, world)).close()
			await (await openOn(path, undefined, world, { consolidate: false })).close()
		}
		await (await openOn(path, undefined, world)).close()
		const ghost = await openOn(path, undefined, world)

		day('2026-10-20')
		await ghost.ask('hi', { id: '1' })

		await vi.waitFor(() => expect(stateOf(ghost)).toEqual({ from: '2026-10-20', running: false }))
		await settle()
		expect(requests).toHaveLength(1)
	})

	it('neither runs nor writes with consolidation off, and stops a task armed before', async () => {
		const path = stateFile()
		const world = volume(memStore())
		await put(world, '/.ghost/daily/2026-10-19.test.md', '- A.')
		const requests = consolidations('- From A.')
		await (await openOn(path, undefined, world)).close()

		const ghost = await openOn(path, undefined, world, { consolidate: false })
		day('2026-10-20')
		await ghost.ask('hi', { id: '1' })
		await settle()

		expect(stateOf(ghost)).toBeUndefined()
		expect(requests).toEqual([])
		expect(await world.exists(CORE)).toBe(false)
	})

	it('takes the days of a run whose write failed at the next', async () => {
		const world = volume(memStore())
		let failures = 1
		const flaky = new Proxy(world, {
			get(target, key) {
				if (key !== 'writeFile') return Reflect.get(target, key)
				return async (...args: Parameters<Volume['writeFile']>) => {
					if (args[0] === `${CORE}.tmp` && failures-- > 0) throw new Error('EIO: disk')
					return target.writeFile(...args)
				}
			}
		})
		const requests = consolidations('- From A.', '- From A and B.')
		const ghost = await openOn(':memory:', undefined, flaky)
		await put(world, '/.ghost/daily/2026-10-19.test.md', '- A.')

		day('2026-10-20')
		await ghost.ask('hi', { id: '1' })
		await vi.waitFor(() => {
			expect(requests).toHaveLength(1)
			expect(stateOf(ghost)).toEqual({ from: '2026-10-19', running: false })
		})
		expect(await world.exists(CORE)).toBe(false)

		await put(world, '/.ghost/daily/2026-10-20.test.md', '- B.')
		day('2026-10-21')
		await ghost.ask('hi', { id: '2' })
		await vi.waitFor(() => expect(stateOf(ghost)).toEqual({ from: '2026-10-21', running: false }))
		expect(dec(await world.readFile(CORE))).toBe('## 2026-10-19 to 2026-10-20\n\n- From A and B.\n')
		expect(requests[1]).toContain('- A.')
	})

	it('keeps the days a run left for the next one through a reopen and a rotation', async () => {
		const path = stateFile()
		const world = volume(memStore())
		await put(world, CORE, '- Likes tea.\n')
		const requests = consolidations(
			() => world.appendFile(CORE, enc('- Added meanwhile.\n')),
			'- From A.',
			'- From A and B.'
		)
		const first = await openOn(path, undefined, world)
		await put(world, '/.ghost/daily/2026-10-19.test.md', '- A.')
		day('2026-10-20')
		await first.ask('hi', { id: '1' })
		await vi.waitFor(() => {
			expect(requests).toHaveLength(1)
			expect(stateOf(first)).toEqual({ from: '2026-10-19', running: false })
		})
		await first.close()

		// Two megabytes that make the open rotate.
		const state = await openNodeSqliteState(path)
		await state.exec('CREATE TABLE ballast (bytes BLOB)')
		await state.run('INSERT INTO ballast VALUES (zeroblob(2097152))')
		const ghost = await openBounded(state, world, 1024 * 1024)
		await vi.waitFor(async () => expect(await tables(state)).not.toContain('ballast'))
		await put(world, '/.ghost/daily/2026-10-20.test.md', '- B.')
		day('2026-10-21')
		await ghost.ask('hi', { id: '2' })

		await vi.waitFor(() => expect(stateOf(ghost)).toEqual({ from: '2026-10-21', running: false }))
		expect(requests[1]).toContain('# Daily notes, 2026-10-19, shell test')
		expect(dec(await world.readFile(CORE))).toBe(
			'- Likes tea.\n- Added meanwhile.\n\n## 2026-10-19 to 2026-10-20\n\n- From A and B.\n'
		)
	})

	it('starts the new generation at the day a rotation the process died in kept', async () => {
		const world = volume(memStore())
		await put(world, '/.ghost/daily/2026-10-17.test.md', '- Older.')
		const state = await openNodeSqliteState(':memory:')
		await state.exec(
			'CREATE TABLE ghost_state (singleton INTEGER PRIMARY KEY, generation INTEGER NOT NULL, carried TEXT NOT NULL)'
		)
		await state.run(`INSERT INTO ghost_state VALUES (1, 1, '{"from":"2026-10-17"}')`)
		const requests = consolidations('- From the 17th.')
		const ghost = await openBounded(state, world, Number.POSITIVE_INFINITY)

		await ghost.ask('hi', { id: '1' })

		await vi.waitFor(() => expect(stateOf(ghost)).toEqual({ from: '2026-10-19', running: false }))
		expect(requests[0]).toContain('- Older.')
	})

	it('keeps the retry records a rotation handed on before the request ledger', async () => {
		const state = await openNodeSqliteState(':memory:')
		await state.exec(
			'CREATE TABLE ghost_state (singleton INTEGER PRIMARY KEY, generation INTEGER NOT NULL, carried TEXT NOT NULL)'
		)
		const carried = {
			from: '2026-10-17',
			asked: { a: { id: 'a', status: 'done', text: 'Asked before.' } },
			observed: { o: { id: 'o', status: 'silent' } }
		}
		await state.run('INSERT INTO ghost_state VALUES (1, 1, ?)', JSON.stringify(carried))
		const ghost = await openBounded(state, volume(memStore()), Number.POSITIVE_INFINITY)

		expect(await ghost.ask('again', { id: 'a' })).toEqual(carried.asked.a)
		expect(await ghost.observe('again', { id: 'o' })).toEqual(carried.observed.o)
		await expect(ghost.observe('again', { id: 'a' })).rejects.toThrow(/request a/)
		expect(faux.state.callCount).toBe(0)
		const row = await state.get<{ carried: string }>('SELECT carried FROM ghost_state')
		expect(JSON.parse(row?.carried ?? '')).toEqual({ from: '2026-10-17' })
	})

	it('allows growth during the day and starts the next day in a fresh store', async () => {
		const world = volume(memStore())
		const state = await openNodeSqliteState(':memory:')
		const ghost = await openBounded(state, world, 1024 * 1024, { consolidate: false })
		await state.exec(
			'CREATE TABLE ballast (bytes BLOB); INSERT INTO ballast VALUES (zeroblob(2097152))'
		)
		faux.setResponses(['one', 'two', '- Yesterday', 'three'].map((s) => fauxAssistantMessage(s)))
		await ghost.ask('morning', { id: 'a' })
		const before = snapshotOf(ghost).transcript.session
		await ghost.ask('evening', { id: 'b' })
		expect(await tables(state)).toContain('ballast')
		expect(snapshotOf(ghost).transcript.entries).toHaveLength(4)
		day('2026-10-20')
		await ghost.ask('next day', { id: 'c' })
		expect(snapshotOf(ghost).transcript.session).not.toBe(before)
		expect(await tables(state)).not.toContain('ballast')
		expect(await ghost.ask('morning', { id: 'a' })).toMatchObject({ text: 'one' })
		expect(faux.state.callCount).toBe(4)
	})
})
