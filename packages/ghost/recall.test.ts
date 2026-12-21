import { fauxAssistantMessage } from '@earendil-works/pi-ai'
import { type Volume, volume } from '@justfiles/fs'
import { memStore } from '@justfiles/fs/mem'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type GhostDeps, openGhost, type ShellRecord } from './index.ts'
import { memoryTools } from './memory-tools.ts'
import { layout } from './paths.ts'
import { openNodeSqliteState } from './state/node-sqlite.ts'
import { calls, depsOn, faux, open, put, sessionsOf, toolResults } from './test-support.ts'
import { transcriptTool } from './transcript-tool.ts'

const MAC: ShellRecord = { id: 'mac', name: 'Mac', kind: 'mac' }
const NOW = new Date('2026-12-20T09:00:00Z')
const signal = new AbortController().signal
const call = { signal, cwd: '/', origin: { cwd: '/' } }

/** A transcript file's text: one line per entry, `[at, kind, text]`, numbered from 1. */
function lines(
	...entries: readonly (readonly [at: string, kind: 'user' | 'assistant', text: string])[]
) {
	return entries
		.map(([at, kind, text], i) =>
			JSON.stringify(
				kind === 'user'
					? { at: `${at}:00.000Z`, id: i + 1, kind, text }
					: { at: `${at}:00.000Z`, id: i + 1, kind, text, toolCalls: [] }
			)
		)
		.join('\n')
}

/**
 * One agent's history in a home not yet switched to the journal: sessions of two shells, two
 * sessions begun the same second, and two tasks' day files of the same shell and day, all of
 * whose entry numbers start at 1. Another agent's says the same words.
 */
async function history() {
	const home = volume(memStore())
	await put(
		home,
		'/agents/ada/shells/mac/2026-12-19T091500.jsonl',
		lines(
			['2026-12-19T09:15', 'user', 'Repot the fern?'],
			['2026-12-19T09:16', 'assistant', 'Use peat-free compost.']
		)
	)
	await put(
		home,
		'/agents/ada/shells/mac/2026-12-19T091500-1.jsonl',
		lines(['2026-12-19T09:15', 'user', 'Water the fern?'])
	)
	await put(
		home,
		'/agents/ada/shells/phone/2026-12-20T080000.jsonl',
		lines(['2026-12-20T08:00', 'user', 'The fern looks better.'])
	)
	await put(
		home,
		'/agents/ada/transcripts/abc123/mac/2026-12-18.jsonl',
		lines(
			['2026-12-18T10:00', 'user', 'Buy a fern?'],
			['2026-12-18T10:01', 'assistant', 'A Boston fern.']
		)
	)
	await put(
		home,
		'/agents/ada/transcripts/def456/mac/2026-12-18.jsonl',
		lines(['2026-12-18T11:00', 'user', 'Which pot for the fern?'])
	)
	await put(
		home,
		'/agents/bob/shells/mac/2026-12-19T091500.jsonl',
		lines(['2026-12-19T09:15', 'user', "Bob's secret fern."])
	)
	return home
}

describe('transcript across shells, sessions and task-scoped mirrors', () => {
	const run = async (params: Parameters<ReturnType<typeof transcriptTool>['execute']>[0]) =>
		(await transcriptTool(await history(), layout({ agent: 'ada' }), 'UTC').execute(params, call))
			.text

	it('finds every file of the agent, each hit under its own file, and none of another agent', async () => {
		expect(await run({ action: 'search', query: 'FERN' })).toBe(
			[
				'Times in UTC.',
				'transcripts/abc123/mac/2026-12-18.jsonl (shell mac):',
				'#1 2026-12-18 10:00 user: Buy a fern?',
				'#2 2026-12-18 10:01 assistant: A Boston fern.',
				'transcripts/def456/mac/2026-12-18.jsonl (shell mac):',
				'#1 2026-12-18 11:00 user: Which pot for the fern?',
				// Said the same minute, in sessions begun the same second: told apart by file.
				'shells/mac/2026-12-19T091500-1.jsonl (shell mac):',
				'#1 2026-12-19 09:15 user: Water the fern?',
				'shells/mac/2026-12-19T091500.jsonl (shell mac):',
				'#1 2026-12-19 09:15 user: Repot the fern?',
				'shells/phone/2026-12-20T080000.jsonl (shell phone):',
				'#1 2026-12-20 08:00 user: The fern looks better.'
			].join('\n')
		)
	})

	it('shows each of two files with the same shell, day and entry numbers as its own', async () => {
		expect(await run({ action: 'show', file: 'transcripts/abc123/mac/2026-12-18.jsonl' })).toBe(
			[
				'transcripts/abc123/mac/2026-12-18.jsonl, shell mac, entries 1-2 of 2, times in UTC.',
				'#1 2026-12-18 10:00 user: Buy a fern?',
				'#2 2026-12-18 10:01 assistant: A Boston fern.'
			].join('\n')
		)
		expect(
			await run({ action: 'show', file: 'transcripts/def456/mac/2026-12-18.jsonl', range: '1' })
		).toBe(
			[
				'transcripts/def456/mac/2026-12-18.jsonl, shell mac, entries 1-1 of 1, times in UTC.',
				'#1 2026-12-18 11:00 user: Which pot for the fern?'
			].join('\n')
		)
	})

	it('narrows by words, date, since and shell', async () => {
		const hits = async (params: object) =>
			(await run({ action: 'search', query: 'fern', ...params }))
				.split('\n')
				.filter((line) => line.startsWith('#'))
		expect(await hits({ date: '2026-12-19' })).toEqual([
			'#1 2026-12-19 09:15 user: Water the fern?',
			'#1 2026-12-19 09:15 user: Repot the fern?'
		])
		expect(await hits({ since: '2026-12-20' })).toEqual([
			'#1 2026-12-20 08:00 user: The fern looks better.'
		])
		expect(await hits({ shell: 'mac', date: '2026-12-18', query: 'boston' })).toEqual([
			'#2 2026-12-18 10:01 assistant: A Boston fern.'
		])
		expect(await run({ action: 'search', query: 'fern', date: '2026-12-17' })).toBe('No matches.')
		await expect(run({ action: 'search', date: '19 December' })).rejects.toThrow(
			'date is not YYYY-MM-DD'
		)
	})

	it('refuses a range that is not one, and keeps a passage bounded', async () => {
		const show = (range: string) =>
			run({ action: 'show', file: 'shells/mac/2026-12-19T091500.jsonl', range })
		for (const range of ['2-1', '0', '0-1', 'two', '1-2-3'])
			await expect(show(range)).rejects.toThrow('range is not')
		await expect(show('3')).rejects.toThrow('has 2 entries, none from 3')
		expect((await show('2-99')).split('\n')[0]).toBe(
			'shells/mac/2026-12-19T091500.jsonl, shell mac, entries 2-2 of 2, times in UTC.'
		)

		const home = volume(memStore())
		const many = Array.from(
			{ length: 50 },
			(_, i) => ['2026-12-19T10:00', 'user', `Note ${i + 1}.`] as const
		)
		await put(home, '/agents/ada/shells/mac/2026-12-19T100000.jsonl', lines(...many))
		const long = Array.from(
			{ length: 5 },
			() => ['2026-12-19T11:00', 'user', 'x'.repeat(3000)] as const
		)
		await put(home, '/agents/ada/shells/mac/2026-12-19T110000.jsonl', lines(...long))
		const big = transcriptTool(home, layout({ agent: 'ada' }), 'UTC')
		const first = await big.execute(
			{ action: 'show', file: 'shells/mac/2026-12-19T100000.jsonl' },
			call
		)
		const shown = first.text.split('\n')
		expect(shown[0]).toBe(
			'shells/mac/2026-12-19T100000.jsonl, shell mac, entries 1-40 of 50, times in UTC.'
		)
		expect(shown.at(-1)).toBe('More: range 41-50.')
		const wide = await big.execute(
			{ action: 'show', file: 'shells/mac/2026-12-19T110000.jsonl', range: '2-5' },
			call
		)
		expect(wide.text.split('\n')[0]).toBe(
			'shells/mac/2026-12-19T110000.jsonl, shell mac, entries 2-3 of 5, times in UTC.'
		)
		expect(wide.text.split('\n').at(-1)).toBe('More: range 4-5.')
	})

	it('filters by when an entry was said, not by a file name dated in another zone', async () => {
		const home = volume(memStore())
		// Begun at 00:30 on 20 December in Auckland, 11:30 on 19 December in UTC.
		await put(
			home,
			'/agents/ada/shells/phone/2026-12-20T003000.jsonl',
			lines(['2026-12-19T11:30', 'user', 'Late fern.'])
		)
		// Mirrored by day in Honolulu on 18 December; said on 19 December in UTC.
		await put(
			home,
			'/agents/ada/transcripts/abc123/phone/2026-12-18.jsonl',
			lines(['2026-12-19T05:00', 'user', 'Evening fern.'])
		)
		const tool = transcriptTool(home, layout({ agent: 'ada' }), 'UTC')
		const hits = async (params: object) =>
			(await tool.execute({ action: 'search', query: 'fern', ...params }, call)).text
				.split('\n')
				.filter((line) => line.startsWith('#'))

		const both = ['#1 2026-12-19 05:00 user: Evening fern.', '#1 2026-12-19 11:30 user: Late fern.']
		expect(await hits({ date: '2026-12-19' })).toEqual(both)
		expect(await hits({ since: '2026-12-19' })).toEqual(both)
	})

	it('shows an entry too long for one passage in parts, the words near its end too', async () => {
		const home = volume(memStore())
		const long = `${'x'.repeat(19_000)} the needle`
		await put(
			home,
			'/agents/ada/shells/mac/2026-12-19T100000.jsonl',
			lines(['2026-12-19T10:00', 'user', long], ['2026-12-19T10:01', 'assistant', 'Short.'])
		)
		const tool = transcriptTool(home, layout({ agent: 'ada' }), 'UTC')
		const file = 'shells/mac/2026-12-19T100000.jsonl'
		const show = async (part?: number) =>
			(await tool.execute({ action: 'show', file, range: '1-2', part }, call)).text.split('\n')

		expect(
			(await tool.execute({ action: 'search', query: 'needle' }, call)).text.split('\n')[1]
		).toBe(`${file} (shell mac):`)
		const one = await show()
		expect(one[0]).toBe(`${file}, shell mac, entries 1-1 of 2, part 1 of 3, times in UTC.`)
		expect(one.at(-1)).toBe('More: range 1, part 2.')
		expect((await show(2)).at(-1)).toBe('More: range 1, part 3.')
		const three = await show(3)
		expect(three[0]).toBe(`${file}, shell mac, entries 1-2 of 2, part 3 of 3, times in UTC.`)
		expect(three[1]).toMatch(/x the needle$/)
		expect(three[2]).toBe('#2 2026-12-19 10:01 assistant: Short.')
		await expect(show(4)).rejects.toThrow('#1 has 3 parts, none from 4.')
		await expect(show(0)).rejects.toThrow('part is not a whole number from 1')
	})

	it("refuses a path outside the agent's transcripts, and says when one is missing", async () => {
		for (const file of [
			'../bob/shells/mac/2026-12-19T091500.jsonl',
			'/agents/bob/shells/mac/2026-12-19T091500.jsonl',
			'shells/mac/../../../bob/shells/mac/2026-12-19T091500.jsonl'
		])
			await expect(run({ action: 'show', file })).rejects.toThrow('Not a transcript file')
		for (const file of ['shells/mac/2026-12-19.md', 'shells/mac/2026-12-18T000000.jsonl'])
			await expect(run({ action: 'show', file })).rejects.toThrow(
				`No transcript ${file}: the original exchange is unavailable.`
			)
		await expect(run({ action: 'show' })).rejects.toThrow('show needs a file')
		await expect(run({ action: 'search', query: 'fern', shell: '../bob' })).rejects.toThrow(
			'Not a shell id'
		)
	})
})

describe('recall across journal days and task notes', () => {
	async function recall(home: Volume) {
		const deps = { home: { volume: home, agent: 'ada' }, shell: MAC } as unknown as GhostDeps
		const tool = memoryTools(deps, layout({ agent: 'ada' }), async () => {}).find(
			(t) => t.name === 'recall'
		)
		if (!tool) throw new Error('no recall')
		return async (params: { scope: string; path?: string; query?: string }) => {
			const result = await tool.execute(params, call)
			return result.isError ? `error: ${result.text}` : result.text
		}
	}

	async function notes() {
		const home = volume(memStore())
		await put(home, '/agents/ada/shells/mac/2026-12-19.md', '- Repotted the fern.\n')
		await put(home, '/agents/ada/shells/phone/2026-12-20.md', '- The fern looks better.\n')
		await put(home, '/agents/ada/daily/abc123/2026-12-18.mac.md', '- Bought a fern.\n')
		await put(home, '/agents/ada/daily/abc123/2026-12-19.mac.md', '- The fern pot is blue.\n')
		await put(home, '/agents/ada/daily/abc123/2026-12-17.old.md', '- An old shell watered it.\n')
		await put(home, '/agents/ada/daily/abc123/promoted', 'fern receipt\n')
		await put(home, '/agents/bob/shells/mac/2026-12-19.md', "- Bob's secret fern.\n")
		await put(home, '/skills/garden/SKILL.md', 'Ferns like shade.')
		return home
	}

	it('lists and reads days across shells, with task notes of the day under their shell', async () => {
		const read = await recall(await notes())
		expect(await read({ scope: 'daily' })).toBe('mac\nold\nphone')
		expect(await read({ scope: 'daily', path: '/mac' })).toBe('2026-12-18.md\n2026-12-19.md')
		expect(await read({ scope: 'daily', path: '/mac/2026-12-19.md' })).toBe(
			[
				'From daily/abc123/2026-12-19.mac.md:',
				'- The fern pot is blue.',
				'',
				'',
				'From shells/mac/2026-12-19.md:',
				'- Repotted the fern.',
				''
			].join('\n')
		)
		expect(await read({ scope: 'daily', path: '/old/2026-12-17.md' })).toBe(
			'From the task notes daily/abc123/2026-12-17.old.md:\n- An old shell watered it.\n'
		)
		expect(await read({ scope: 'daily', path: '/mac/2026-12-17.md' })).toBe(
			'error: Error: No such entry'
		)
	})

	it('searches every journal day, apart from skills, receipts and other agents', async () => {
		const read = await recall(await notes())
		expect(await read({ scope: 'daily', query: 'FERN' })).toBe(
			[
				'/mac/2026-12-18.md (from daily/abc123/2026-12-18.mac.md, line 1): - Bought a fern.',
				'/mac/2026-12-19.md (from daily/abc123/2026-12-19.mac.md, line 1): - The fern pot is blue.',
				'/mac/2026-12-19.md (from shells/mac/2026-12-19.md, line 1): - Repotted the fern.',
				'/phone/2026-12-20.md (from shells/phone/2026-12-20.md, line 1): - The fern looks better.'
			].join('\n')
		)
		expect(await read({ scope: 'daily', query: 'shade' })).toBe('No matches.')
		expect(await read({ scope: 'skill', query: 'fern' })).toBe(
			'error: Error: Use a listed skill path'
		)
		expect(await read({ scope: 'skill', path: '/skills/garden/SKILL.md', query: 'fern' })).toBe(
			'error: Error: query searches daily notes only'
		)
		expect(await read({ scope: 'daily', query: ' ' })).toBe(
			'error: Error: Give words to search for'
		)
	})
})

describe('a journal home finds what was said, after a new session too', () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'] })
		vi.setSystemTime(NOW)
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it('finds a remark exactly once, never its observation, and cites the earlier session', async () => {
		const home = volume(memStore())
		const ghost = await openGhost({
			...depsOn(
				await openNodeSqliteState(':memory:'),
				volume(memStore()),
				undefined,
				{ timeZone: 'UTC', consolidate: false },
				MAC
			),
			home: { volume: home, agent: 'ada' }
		})
		open.push(ghost)
		faux.setResponses([
			fauxAssistantMessage('Use peat-free compost.'),
			fauxAssistantMessage('Water the fern weekly.'),
			fauxAssistantMessage('- Talked about the fern.'),
			...calls(
				['transcript', { action: 'search', query: 'water weekly' }],
				['transcript', { action: 'search', query: 'saved' }],
				['transcript', { action: 'show', file: 'shells/mac/2026-12-20T090000.jsonl', range: '3' }]
			),
			fauxAssistantMessage('You said to water it weekly.')
		])
		await ghost.ask('How do I repot the fern?', { id: 'a' })
		expect(await ghost.observe('saved fern-care.md', { id: 'o' })).toMatchObject({
			status: 'remark'
		})
		await vi.waitFor(async () => {
			const files = await sessionsOf(home, 'ada', 'mac')
			expect(files['2026-12-20T090000.jsonl']).toContain('Water the fern weekly.')
		})
		vi.setSystemTime(new Date(NOW.getTime() + 60_000))
		await ghost.newSession('Carry on with the fern.')
		await ghost.ask('What did you say about watering?', { id: 'b' })

		const [watering, observed, show] = toolResults(ghost)
		expect(watering?.text).toBe(
			[
				'Times in UTC.',
				'shells/mac/2026-12-20T090000.jsonl (shell mac):',
				'#3 2026-12-20 09:00 assistant: Water the fern weekly.'
			].join('\n')
		)
		expect(observed?.text).toBe('No matches.')
		expect(show?.text).toBe(
			[
				'shells/mac/2026-12-20T090000.jsonl, shell mac, entries 3-3 of 3, times in UTC.',
				'#3 2026-12-20 09:00 assistant: Water the fern weekly.'
			].join('\n')
		)
		await ghost.close()

		// The follow-up went to the next session's file, and search finds it there.
		const files = transcriptTool(home, layout({ agent: 'ada' }), 'UTC')
		const found = await files.execute({ action: 'search', query: 'watering' }, call)
		expect(found.text).toBe(
			[
				'Times in UTC.',
				'shells/mac/2026-12-20T090100.jsonl (shell mac):',
				'#2 2026-12-20 09:01 user: What did you say about watering?'
			].join('\n')
		)
	})
})
