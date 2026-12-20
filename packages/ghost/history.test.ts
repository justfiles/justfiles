import { fauxAssistantMessage } from '@earendil-works/pi-ai'
import { type Volume, volume } from '@justfiles/fs'
import { memStore } from '@justfiles/fs/mem'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openRotating } from './ghost.ts'
import { openGhost, type Tool } from './index.ts'
import { parseLines } from './mirror.ts'
import { layout } from './paths.ts'
import { openNodeSqliteState } from './state/node-sqlite.ts'
import {
	calls,
	dec,
	depsOn,
	faux,
	open,
	openOn,
	put,
	record,
	sessionsOf,
	snapshotOf,
	stateFile,
	tables,
	toolResults
} from './test-support.ts'
import { transcriptTool } from './transcript-tool.ts'

describe('transcript mirror, shell record and transcript tool', () => {
	const NOW = new Date('2026-10-19T12:00:00Z')

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'] })
		vi.setSystemTime(NOW)
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	const long: Tool = {
		name: 'long',
		description: 'Say a lot.',
		parameters: { type: 'object', properties: {} },
		execute: async () => ({ text: 'x'.repeat(5000) })
	}

	async function mirrorOf(world: Volume, shell = 'test', day = '2026-10-19') {
		const text = dec(await world.readFile(`/.ghost/agents/main/transcripts/${shell}/${day}.jsonl`))
		return text
			.trimEnd()
			.split('\n')
			.map((line) => JSON.parse(line))
	}

	it('mirrors each entry once, in order, across a reopen', async () => {
		const path = stateFile()
		const world = volume(memStore())
		faux.setResponses([
			...calls(['long', {}]),
			fauxAssistantMessage('said'),
			fauxAssistantMessage('again')
		])

		const first = await openOn(path, [long], world)
		await first.ask('Talk.', { id: '1' })
		await first.close()
		const second = await openOn(path, [long], world)
		await second.ask('Once more.', { id: '2' })
		await second.close()

		const lines = await mirrorOf(world)
		expect(lines).toMatchObject([
			{ at: NOW.toISOString(), kind: 'user', text: 'Talk.' },
			{ kind: 'assistant', toolCalls: [{ name: 'long', input: '{}' }] },
			{ kind: 'assistant', text: 'said' },
			{ kind: 'user', text: 'Once more.' },
			{ kind: 'assistant', text: 'again' }
		])
		const ids = lines.map((line) => line.id)
		expect(ids).toEqual([...new Set(ids)].sort((a, b) => a - b))
	})

	it('keeps a tool call as its name and the head of its input, and no result', async () => {
		const world = volume(memStore())
		await put(world, '/docs/secret.txt', 'the password is hunter2')
		faux.setResponses([
			...calls(['read', { path: '/docs/secret.txt' }], ['long', { note: 'y'.repeat(300) }]),
			fauxAssistantMessage('read it')
		])

		const ghost = await openOn(':memory:', [long], world)
		await ghost.ask('Read the secret.', { id: '1' })
		await ghost.close()

		const text = dec(await world.readFile('/.ghost/agents/main/transcripts/test/2026-10-19.jsonl'))
		expect(text).not.toContain('hunter2')
		expect(text).not.toContain('x'.repeat(10))
		expect(parseLines(text).map((line) => line.kind)).toEqual([
			'user',
			'assistant',
			'assistant',
			'assistant'
		])
		expect(parseLines(text)[2]).toMatchObject({
			toolCalls: [{ name: 'long', input: `{"note":"${'y'.repeat(111)}…` }]
		})
	})

	it("mirrors an ask's context apart from its words", async () => {
		const world = volume(memStore())
		faux.setResponses([fauxAssistantMessage('done')])

		const ghost = await openOn(':memory:', undefined, world)
		await ghost.ask('What does this do?', { id: '1', context: 'From Emacs: /docs/a.md, line 3' })
		await ghost.close()

		expect((await mirrorOf(world))[0]).toMatchObject({
			kind: 'user',
			text: 'What does this do?',
			context: 'From Emacs: /docs/a.md, line 3'
		})
	})

	it('reads a transcript mirrored before the digest format as the digest', async () => {
		const world = volume(memStore())
		const call = { id: 'c1', name: 'read', args: { path: `/docs/${'a'.repeat(200)}.md` } }
		await put(
			world,
			'/.ghost/agents/main/transcripts/laptop/2026-10-18.jsonl',
			[
				{ at: '2026-10-18T10:00:00.000Z', id: 1, kind: 'user', text: 'Repot the fern?' },
				{ at: '2026-10-18T10:00:01.000Z', id: 2, kind: 'assistant', text: '', toolCalls: [call] },
				{
					at: '2026-10-18T10:00:02.000Z',
					id: 3,
					kind: 'tool',
					callId: 'c1',
					name: 'read',
					text: 'the password is hunter2',
					isError: false
				},
				{ at: '2026-10-18T10:00:03.000Z', id: 4, kind: 'assistant', text: 'Yes.', toolCalls: [] }
			]
				.map((line) => JSON.stringify(line))
				.join('\n')
		)
		faux.setResponses([
			...calls(
				['transcript', { action: 'search', query: 'fern' }],
				['transcript', { action: 'show', file: 'transcripts/laptop/2026-10-18.jsonl' }]
			),
			fauxAssistantMessage('done')
		])
		const ghost = await openOn(':memory:', undefined, world)

		await ghost.ask('What about the fern?', { id: '1' })

		const [search, show] = toolResults(ghost)
		expect(search?.text).toBe(
			[
				'Times in UTC.',
				'transcripts/laptop/2026-10-18.jsonl (shell laptop):',
				'#1 2026-10-18 10:00 user: Repot the fern?'
			].join('\n')
		)
		expect(show?.text).toBe(
			[
				'transcripts/laptop/2026-10-18.jsonl, shell laptop, entries 1-3 of 3, times in UTC.',
				'#1 2026-10-18 10:00 user: Repot the fern?',
				`#2 2026-10-18 10:00 → read {"path":"/docs/${'a'.repeat(105)}…`,
				'#3 2026-10-18 10:00 assistant: Yes.'
			].join('\n')
		)
		expect(show?.text).not.toContain('hunter2')
	})

	it('dates the entries watchers see, in the snapshot too', async () => {
		const ghost = await openOn(':memory:')
		const events = record(ghost)
		faux.setResponses([fauxAssistantMessage('said')])

		await ghost.ask('Talk.', { id: '1' })

		const said = [
			{ at: NOW.toISOString(), kind: 'user' },
			{ at: NOW.toISOString(), kind: 'assistant' }
		]
		await vi.waitFor(() =>
			expect(
				events.flatMap((event) => (event.type === 'entry' ? [event.entry] : []))
			).toMatchObject(said)
		)
		expect(snapshotOf(ghost).transcript.entries).toMatchObject(said)
		await ghost.close()
	})

	it('starts a new line after one a dying process left half written', async () => {
		const world = volume(memStore())
		await put(
			world,
			'/.ghost/agents/main/transcripts/test/2026-10-19.jsonl',
			'{"at":"2026-10-19T11:00:00.000Z","id":1,"kind":"us'
		)
		faux.setResponses([fauxAssistantMessage('fine')])
		const ghost = await openOn(':memory:', undefined, world)

		await ghost.ask('Still there?', { id: '1' })
		await ghost.close()

		const text = dec(await world.readFile('/.ghost/agents/main/transcripts/test/2026-10-19.jsonl'))
		expect(text.split('\n')[0]).toBe('{"at":"2026-10-19T11:00:00.000Z","id":1,"kind":"us')
		expect(parseLines(text)).toMatchObject([
			{ kind: 'user', text: 'Still there?' },
			{ kind: 'assistant', text: 'fine' }
		])
	})

	it('carries on from an older day when the newest file holds only a half line', async () => {
		const world = volume(memStore())
		faux.setResponses([fauxAssistantMessage('one'), () => fauxAssistantMessage('two')])
		const path = stateFile()
		// One session across the two days, so the second file starts with the second ask.
		const first = await openOn(path, undefined, world, { dayBoundary: false })
		await first.ask('First.', { id: '1' })
		await first.close()
		await put(world, '/.ghost/agents/main/transcripts/test/2026-10-20.jsonl', '{"at":"2026-10-20')

		vi.setSystemTime(new Date('2026-10-20T12:00:00Z'))
		const second = await openOn(path, undefined, world, { dayBoundary: false })
		await second.ask('Second.', { id: '2' })
		await second.close()

		expect(await mirrorOf(world)).toMatchObject([
			{ kind: 'user', text: 'First.' },
			{ kind: 'assistant', text: 'one' }
		])
		const text = dec(await world.readFile('/.ghost/agents/main/transcripts/test/2026-10-20.jsonl'))
		expect(text.split('\n')[0]).toBe('{"at":"2026-10-20')
		expect(parseLines(text)).toMatchObject([
			{ kind: 'user', text: 'Second.' },
			{ kind: 'assistant', text: 'two' }
		])
	})

	it('keeps the newest entry in the newest file when the day goes back', async () => {
		const world = volume(memStore())
		const path = stateFile()
		faux.setResponses([
			fauxAssistantMessage('one'),
			fauxAssistantMessage('two'),
			fauxAssistantMessage('three')
		])
		// 2026-10-20 in Auckland, then 2026-10-19 in UTC.
		for (const [i, timeZone] of ['Pacific/Auckland', 'UTC', 'UTC'].entries()) {
			const ghost = await openOn(path, undefined, world, { timeZone })
			await ghost.ask(`Turn ${i}.`, { id: String(i) })
			await ghost.close()
		}

		expect(await world.exists('/.ghost/agents/main/transcripts/test/2026-10-19.jsonl')).toBe(false)
		expect(await mirrorOf(world, 'test', '2026-10-20')).toMatchObject([
			{ kind: 'user', text: 'Turn 0.' },
			{ kind: 'assistant', text: 'one' },
			{ kind: 'user', text: 'Turn 1.' },
			{ kind: 'assistant', text: 'two' },
			{ kind: 'user', text: 'Turn 2.' },
			{ kind: 'assistant', text: 'three' }
		])
	})

	it('writes the shell record at open and again after a turn', async () => {
		const world = volume(memStore())
		const ghost = await openOn(':memory:', [long], world)
		const recordOf = async () =>
			JSON.parse(dec(await world.readFile('/.ghost/agents/main/shells/test.json')))

		expect(await recordOf()).toEqual({
			id: 'test',
			name: 'Test',
			kind: 'test',
			capabilities: ['read', 'write', 'edit', 'transcript', 'long'],
			lastSeen: NOW.toISOString()
		})

		const later = new Date(NOW.getTime() + 60_000)
		vi.setSystemTime(later)
		faux.setResponses([fauxAssistantMessage('ok')])
		await ghost.ask('Hi', { id: 'h' })

		await vi.waitFor(async () => {
			expect((await recordOf()).lastSeen >= later.toISOString()).toBe(true)
		})
	})

	it("answers from another shell's transcript with transcript search and show", async () => {
		const world = volume(memStore())
		const laptop = { id: 'laptop', name: 'Laptop', kind: 'mac' }
		const desk = { id: 'desk', name: 'Desk', kind: 'mac' }
		faux.setResponses([fauxAssistantMessage('Pot it in peat-free compost.')])
		const first = await openOn(
			':memory:',
			undefined,
			world,
			{ timeZone: 'Pacific/Auckland' },
			laptop
		)
		await first.ask('How do I repot the fern?', { id: '1' })
		await first.close()

		let found = ''
		faux.setResponses([
			...calls(
				['transcript', { action: 'search', query: 'FERN repot' }],
				['transcript', { action: 'show', file: 'transcripts/laptop/2026-10-20.jsonl', range: '2' }]
			),
			(context) => {
				found = JSON.stringify(context.messages)
				return fauxAssistantMessage('You were repotting the fern on the laptop.')
			}
		])
		const second = await openOn(
			':memory:',
			undefined,
			world,
			{ timeZone: 'Pacific/Auckland' },
			desk
		)
		const settled = await second.ask('What was I doing in the other shell?', { id: 'q' })

		expect(settled).toMatchObject({ text: 'You were repotting the fern on the laptop.' })
		const [search, show] = toolResults(second)
		expect(search?.text).toBe(
			[
				'Times in Pacific/Auckland.',
				'transcripts/laptop/2026-10-20.jsonl (shell laptop):',
				'#1 2026-10-20 01:00 user: How do I repot the fern?'
			].join('\n')
		)
		expect(show?.text).toBe(
			[
				'transcripts/laptop/2026-10-20.jsonl, shell laptop, entries 2-2 of 2, times in Pacific/Auckland.',
				'#2 2026-10-20 01:00 assistant: Pot it in peat-free compost.'
			].join('\n')
		)
		expect(found).toContain('Pot it in peat-free compost.')
	})

	describe('in a home', () => {
		const shells = {
			laptop: { id: 'laptop', name: 'Laptop', kind: 'mac' },
			desk: { id: 'desk', name: 'Desk', kind: 'mac' }
		}

		async function openHome(
			path: string,
			home: Volume,
			{ shell = shells.laptop, maxBytes }: { shell?: typeof shells.laptop; maxBytes?: number } = {}
		) {
			const deps = {
				...depsOn(await openNodeSqliteState(path), volume(memStore()), [long], {}, shell),
				home: { volume: home, agent: 'main', task: 'work' }
			}
			const ghost = await (maxBytes === undefined ? openGhost(deps) : openRotating(deps, maxBytes))
			open.push(ghost)
			return ghost
		}

		/** Each session file of `shell`, by name, as its entries. */
		async function sessions(home: Volume, shell = 'laptop') {
			const files = await sessionsOf(home, 'main', shell)
			return Object.fromEntries(
				Object.entries(files).map(([name, text]) => [name, parseLines(text)])
			)
		}

		it('keeps a session in one file across places and restarts, and a reset starts the next', async () => {
			const home = volume(memStore())
			const path = stateFile()
			faux.setResponses([
				...calls(['long', {}]),
				fauxAssistantMessage('Here.'),
				fauxAssistantMessage('There.'),
				fauxAssistantMessage('Again.'),
				fauxAssistantMessage('- Asked three times.'),
				fauxAssistantMessage('Fresh.')
			])
			const first = await openHome(path, home)
			await first.ask('Look here.', {
				id: 'a',
				origin: { cwd: '/ken' },
				context: 'From Emacs: /ken/build.log'
			})
			vi.setSystemTime(new Date(NOW.getTime() + 60_000))
			await first.ask('And there?', { id: 'b', origin: { cwd: '/justfiles' } })
			await first.close()
			const second = await openHome(path, home)
			await second.ask('Once more.', { id: 'c' })
			vi.setSystemTime(new Date(NOW.getTime() + 300_000))
			await second.newSession('Carry on with the build.')
			await second.ask('Where were we?', { id: 'd' })
			await second.close()

			const files = await sessions(home)
			expect(Object.keys(files).sort()).toEqual([
				'2026-10-19T120000.jsonl',
				'2026-10-19T120500.jsonl'
			])
			expect(files['2026-10-19T120000.jsonl']).toMatchObject([
				{ kind: 'user', text: 'Look here.', context: 'From Emacs: /ken/build.log' },
				{ kind: 'assistant', toolCalls: [{ name: 'long', input: '{}' }] },
				{ kind: 'assistant', text: 'Here.' },
				{ kind: 'user', text: 'And there?' },
				{ kind: 'assistant', text: 'There.' },
				{ kind: 'user', text: 'Once more.' },
				{ kind: 'assistant', text: 'Again.' }
			])
			expect(files['2026-10-19T120500.jsonl']).toMatchObject([
				{ kind: 'reset', handoff: 'Carry on with the build.' },
				{ kind: 'user', text: 'Where were we?' },
				{ kind: 'assistant', text: 'Fresh.' }
			])
			const text = JSON.stringify(files)
			expect(text).not.toMatch(/askId|cwd|xxxxxxxxxx|\/justfiles/)
			expect(await home.exists('/agents/main/transcripts')).toBe(false)
		})

		it('keeps its place through storage rotation', async () => {
			const home = volume(memStore())
			const path = stateFile()
			faux.setResponses([
				fauxAssistantMessage('one'),
				fauxAssistantMessage('- Asked once.'),
				fauxAssistantMessage('two'),
				fauxAssistantMessage('three')
			])
			const first = await openHome(path, home, { maxBytes: 0 })
			await first.ask('first', { id: '1' })
			await first.newSession()
			await first.close()
			const state = await openNodeSqliteState(path)
			// The old generation is gone; the binding is not.
			expect((await tables(state)).sort()).toEqual([
				'ghost_requests',
				'ghost_state',
				'ghost_transcript'
			])
			await state.close()

			vi.setSystemTime(new Date(NOW.getTime() + 60_000))
			const second = await openHome(path, home)
			await second.ask('second', { id: '2' })
			await second.close()
			vi.setSystemTime(new Date(NOW.getTime() + 120_000))
			const third = await openHome(path, home)
			await third.ask('third', { id: '3' })
			await third.close()

			const files = await sessions(home)
			expect(files).toMatchObject({
				'2026-10-19T120000.jsonl': [{ text: 'first' }, { text: 'one' }],
				'2026-10-19T120100.jsonl': [
					{ text: 'second' },
					{ text: 'two' },
					{ text: 'third' },
					{ text: 'three' }
				]
			})
			const ids = Object.values(files).flatMap((lines) => lines.map((line) => line.id))
			expect(ids).toEqual([...new Set(ids)].sort((a, b) => a - b))
		})

		it('searches a session that runs past midnight from the day given', async () => {
			const home = volume(memStore())
			const lines = [
				{ at: '2026-12-20T23:59:00.000Z', id: 1, kind: 'user', text: 'Late fern.' },
				{ at: '2026-12-21T00:01:00.000Z', id: 2, kind: 'user', text: 'Early fern.' }
			]
			await put(
				home,
				'/agents/main/shells/laptop/2026-12-20T235900.jsonl',
				lines.map((line) => `${JSON.stringify(line)}\n`).join('')
			)
			const tool = transcriptTool(home, layout({ agent: 'main', task: 'work' }), 'UTC')
			const signal = new AbortController().signal

			const found = await tool.execute(
				{ action: 'search', query: 'fern', since: '2026-12-21' },
				{ signal, cwd: '/', origin: { cwd: '/' } }
			)

			expect(found.text).toBe(
				[
					'Times in UTC.',
					'shells/laptop/2026-12-20T235900.jsonl (shell laptop):',
					'#2 2026-12-21 00:01 user: Early fern.'
				].join('\n')
			)
		})

		it("finds and shows another shell's session", async () => {
			const home = volume(memStore())
			faux.setResponses([fauxAssistantMessage('Pot it in peat-free compost.')])
			const laptop = await openHome(stateFile('laptop.sqlite'), home)
			await laptop.ask('How do I repot the fern?', { id: '1' })
			await laptop.close()

			faux.setResponses([
				...calls(
					['transcript', { action: 'search', query: 'fern' }],
					['transcript', { action: 'show', file: 'shells/laptop/2026-10-19T120000.jsonl' }]
				),
				fauxAssistantMessage('done')
			])
			const desk = await openHome(stateFile('desk.sqlite'), home, { shell: shells.desk })
			await desk.ask('What was I doing?', { id: 'q' })

			const [search, show] = toolResults(desk)
			expect(search?.text).toBe(
				[
					'Times in UTC.',
					'shells/laptop/2026-10-19T120000.jsonl (shell laptop):',
					'#1 2026-10-19 12:00 user: How do I repot the fern?'
				].join('\n')
			)
			expect(show?.text).toBe(
				[
					'shells/laptop/2026-10-19T120000.jsonl, shell laptop, entries 1-2 of 2, times in UTC.',
					'#1 2026-10-19 12:00 user: How do I repot the fern?',
					'#2 2026-10-19 12:00 assistant: Pot it in peat-free compost.'
				].join('\n')
			)
		})
	})
})
