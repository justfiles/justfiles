import { fauxAssistantMessage } from '@earendil-works/pi-ai'
import { type Volume, volume } from '@justfiles/fs'
import { memStore } from '@justfiles/fs/mem'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { limits, tokenCount } from './budget.ts'
import { type GhostSettings, openGhost, type ShellRecord } from './index.ts'
import { noteId } from './journal.ts'
import { openNodeSqliteState } from './state/node-sqlite.ts'
import {
	calls,
	dec,
	depsOn,
	faux,
	open,
	put,
	sectionsOf,
	snapshotOf,
	toolResults
} from './test-support.ts'

const TZ = 'Pacific/Auckland'
const MAC: ShellRecord = { id: 'mac', name: 'Mac', kind: 'mac' }
const PHONE: ShellRecord = { id: 'phone', name: 'Phone', kind: 'phone' }
/** 01:00 on 2026-10-20 in Auckland: a new calendar day, still the session day before 04:00. */
const NOW = new Date('2026-10-19T12:00:00Z')
const at = (time: string) => vi.setSystemTime(new Date(`2026-10-${time}Z`))

const NOTE_TAKER = 'You are extracting durable notes'

async function start(
	home: Volume,
	opts: {
		agent?: string
		shell?: ShellRecord
		kb?: Volume
		task?: string
		settings?: GhostSettings
	} = {}
) {
	const { agent = 'ada', shell = MAC, kb, task, settings } = opts
	const ghost = await openGhost({
		...depsOn(
			await openNodeSqliteState(':memory:'),
			volume(memStore()),
			undefined,
			{ timeZone: TZ, consolidate: false, ...settings },
			shell
		),
		home: { volume: home, agent, task },
		kb
	})
	open.push(ghost)
	return ghost
}

const journal = async (home: Volume, day: string, shell = 'mac', agent = 'ada') =>
	dec(await home.readFile(`/agents/${agent}/daily/${day}.${shell}.md`))

/** Answer the note-taker with `notes` in turn, and every other request 'ok'; keeps each recent-notes section. */
function answering(...notes: string[]) {
	const recent: (string | undefined)[] = []
	faux.setResponses(
		Array.from({ length: 30 }, () => (context: { messages: readonly object[] }) => {
			const [system] = context.messages as { role: string; content?: unknown }[]
			if (String(system?.content).startsWith(NOTE_TAKER))
				return fauxAssistantMessage(notes.shift() ?? '')
			recent.push(sectionsOf(context).recent)
			return fauxAssistantMessage('ok')
		})
	)
	return recent
}

describe('the shell journal', () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'] })
		vi.setSystemTime(NOW)
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it('keeps several sessions of one day in one dated file, with times and origins', async () => {
		const home = volume(memStore())
		const ghost = await start(home)
		expect(JSON.parse(dec(await home.readFile('/agents/ada/shells/mac/shell.json')))).toMatchObject(
			{ id: 'mac', name: 'Mac', kind: 'mac' }
		)
		faux.setResponses([
			...calls(['remember', { text: 'The user prefers tea.' }]),
			fauxAssistantMessage('ok')
		])
		await ghost.ask('Remember I prefer tea.', { id: '1' })
		at('19T12:30:00')
		answering(
			'- Saw the build fail in ken.\n- The user prefers tea.',
			'- The user retries tomorrow.'
		)
		await ghost.newSession()
		await ghost.ask('Again.', { id: '2' })
		at('19T13:00:00')
		await ghost.newSession()

		expect(await journal(home, '2026-10-20')).toBe(
			[
				'### 01:00:00 +13:00, remembered',
				'',
				'- The user prefers tea.',
				'',
				'### 01:30:00 +13:00, at a new session',
				'',
				'- Saw the build fail in ken.',
				'',
				'### 02:00:00 +13:00, at a new session',
				'',
				'- The user retries tomorrow.',
				''
			].join('\n')
		)
		expect(await home.exists('/agents/ada/shells/mac/2026-10-20.md')).toBe(false)
	})

	it('dates notes by the calendar day, apart from the 4 AM session boundary', async () => {
		const home = volume(memStore())
		at('19T10:00:00') // 23:00 on the 19th
		const ghost = await start(home)
		answering('- Late notes.')
		await ghost.ask('Evening.', { id: '1' })
		at('19T12:00:00') // 01:00 on the 20th, the same session day
		faux.setResponses([
			...calls(['remember', { text: 'After midnight.' }]),
			fauxAssistantMessage('ok')
		])
		await ghost.ask('Past midnight.', { id: '2' })
		expect(snapshotOf(ghost).transcript.entries.some((entry) => entry.kind === 'reset')).toBe(false)
		expect(await journal(home, '2026-10-20')).toBe(
			'### 01:00:00 +13:00, remembered\n\n- After midnight.\n'
		)

		at('19T16:00:00') // 05:00 on the 20th: the next ask starts a new session
		answering('- Late notes.')
		await ghost.ask('Morning.', { id: '3' })
		await vi.waitFor(async () =>
			expect(await journal(home, '2026-10-20')).toContain(
				'### 05:00:00 +13:00, at a new session\n\n- Late notes.'
			)
		)
		expect(await home.exists('/agents/ada/daily/2026-10-19.mac.md')).toBe(false)
	})

	it("loads today and yesterday from every shell of the agent, and no other agent's", async () => {
		const home = volume(memStore())
		await put(home, '/agents/ada/shells/phone/2026-10-19.md', '- Phone yesterday.')
		await put(home, '/agents/ada/shells/phone/2026-10-18.md', '- Too old.')
		const mac = await start(home)
		const offline = volume(memStore())
		const phone = await start(offline, { shell: PHONE })
		faux.setResponses([...calls(['remember', { text: 'Mac note.' }]), fauxAssistantMessage('ok')])
		await mac.ask('one', { id: '1' })
		faux.setResponses([...calls(['remember', { text: 'Phone note.' }]), fauxAssistantMessage('ok')])
		await phone.ask('two', { id: '2' })
		expect(await home.exists('/agents/ada/daily/2026-10-20.phone.md')).toBe(false)
		const remote = await journal(offline, '2026-10-20', 'phone')
		expect(remote).toContain('- Phone note.')
		await put(home, '/agents/ada/daily/2026-10-20.phone.md', remote)
		expect(await journal(home, '2026-10-20')).not.toContain('Phone')

		const recent = answering()
		await mac.ask('three', { id: '3' })
		expect(recent[0]).toContain(
			[
				'## 2026-10-19, shell phone\n\n- Phone yesterday.',
				'## 2026-10-20, shell mac\n\n### 01:00:00 +13:00, remembered\n\n- Mac note.',
				'## 2026-10-20, shell phone\n\n### 01:00:00 +13:00, remembered\n\n- Phone note.'
			].join('\n\n')
		)
		expect(recent[0]).toContain('every shell and workspace')
		expect(recent[0]).not.toContain('Too old.')

		const alice = await start(home, { agent: 'alice' })
		await alice.ask('four', { id: '4' })
		expect(recent[1]).toBeUndefined()
	})

	it('adds nothing for empty or repeated notes, and calls no model for a workspace change', async () => {
		const home = volume(memStore())
		const ghost = await start(home)
		answering()
		const before = faux.state.callCount
		await ghost.ask('In ken.', {
			id: '1',
			origin: { cwd: '/ken' },
			context: 'Workspace: ken'
		})
		await ghost.ask('In justfiles.', {
			id: '2',
			origin: { cwd: '/justfiles' },
			context: 'Workspace: justfiles'
		})
		expect(faux.state.callCount - before).toBe(2)
		await ghost.newSession()
		expect(await home.exists('/agents/ada/daily')).toBe(false)

		answering('- The user moved house.', 'The user moved house.\n\n')
		await ghost.ask('one', { id: '3' })
		await ghost.newSession()
		at('19T12:05:00')
		await ghost.ask('two', { id: '4' })
		// A recovered or repeated note adds neither a line nor a heading.
		await ghost.newSession()
		faux.setResponses([
			...calls(['remember', { text: 'The user moved house.' }]),
			fauxAssistantMessage('ok')
		])
		await ghost.ask('three', { id: '5' })
		expect(await journal(home, '2026-10-20')).toBe(
			'### 01:00:00 +13:00, at a new session\n\n- The user moved house.\n'
		)
	})

	it('leaves older files intact on a same-day upgrade and skips repeats after restart', async () => {
		const home = volume(memStore())
		const shell = { ...MAC, id: crypto.randomUUID() }
		const day = '2026-10-19'
		const old = {
			[`/agents/ada/shells/${shell.id}/${day}.md`]: '### 09:30, remembered\n\n- Old journal.',
			[`/agents/ada/daily/task/${day}.${shell.id}.md`]: '- Old task.',
			[`/agents/ada/daily/${day}.phone.md`]: '- Independent.'
		}
		for (const [path, text] of Object.entries(old)) await put(home, path, text)
		const options = { shell, settings: { timeZone: 'UTC' } }
		const ghost = await start(home, options)
		answering('Old journal.\n- Old task.', '- Old task.\n- Independent.')
		await ghost.ask('before', { id: '1' })
		await ghost.newSession()
		expect(await home.exists(`/agents/ada/daily/${day}.${shell.id}.md`)).toBe(false)
		await ghost.ask('after', { id: '2' })
		await ghost.newSession()
		await ghost.close()
		open.pop()

		const restarted = await start(home, options)
		answering('Independent.\n- Added.')
		await restarted.ask('again', { id: '3' })
		at('19T12:00:07')
		await restarted.newSession()
		expect(await journal(home, day, shell.id)).toBe(
			'### 12:00:00 +00:00, at a new session\n\n- Independent.\n\n### 12:00:07 +00:00, at a new session\n\n- Added.\n'
		)
		for (const [path, text] of Object.entries(old))
			expect(dec(await home.readFile(path))).toBe(text)
	})

	it('reads task-scoped notes and receipts in place without changing them', async () => {
		const home = volume(memStore())
		const legacy = {
			'/agents/ada/daily/t1/2026-10-20.mac.md': '- Legacy today.\n- Legacy promoted.',
			'/agents/ada/daily/t1/promoted': `${await noteId('Legacy promoted.')}\n`,
			'/agents/ada/daily/t2/2026-10-20.mac.md': '- Legacy promoted.',
			'/agents/ada/daily/t2/2026-10-19.laptop.md': '- Legacy yesterday.',
			'/agents/ada/daily/t2/2026-10-18.laptop.md': '- Too old.',
			'/agents/ada/shells/old.json': '{"name": "old record"}',
			'/agents/ada/transcripts/t1/mac/2026-10-20.jsonl': '{"text": "old transcript"}'
		}
		for (const [path, text] of Object.entries(legacy)) await put(home, path, text)
		await put(
			home,
			'/agents/ada/shells/mac/2026-10-20.md',
			'### 00:30, remembered\n\n- Journal today.'
		)
		await put(home, '/agents/ada/shells/mac/2026-10-20T003000.jsonl', '{"text": "new transcript"}')
		const ghost = await start(home)
		const recent = answering()
		await ghost.ask('What happened?', { id: '1' })

		const section = recent[0] ?? ''
		expect(section).toContain('## 2026-10-19, shell laptop\n\n- Legacy yesterday.')
		expect(section).toContain('## 2026-10-20, shell mac\n\n- Legacy today.')
		expect(section).toContain(
			'## 2026-10-20, shell mac\n\n### 00:30, remembered\n\n- Journal today.'
		)
		// Hidden in t1 by its receipt, shown once from t2, which has none.
		expect(section.split('Legacy promoted.')).toHaveLength(2)
		expect(section).not.toMatch(/Too old|record|transcript|"text"/)
		for (const [path, text] of Object.entries(legacy))
			expect(dec(await home.readFile(path))).toBe(text)
	})

	it('hides a promoted note from its own sources only, and keeps the history', async () => {
		const home = volume(memStore())
		const kb = volume(memStore())
		const text = 'The team chose SQLite.'
		await put(home, '/agents/ada/shells/mac/2026-10-20.md', `### 00:30, remembered\n\n- ${text}`)
		await put(home, '/agents/ada/daily/t1/2026-10-19.mac.md', `- ${text}\n- Unrelated.`)
		await put(home, '/agents/ada/daily/2026-10-20.mac.md', `### 01:00:00 +13:00\n\n- ${text}`)
		// The oldest day consolidation can still take, and a day before it.
		await put(home, '/agents/ada/shells/mac/2026-10-13.md', `- ${text}`)
		await put(home, '/agents/ada/shells/mac/2026-10-12.md', `- ${text}`)
		const ghost = await start(home, { kb })
		faux.setResponses([
			...calls(['recordFact', { path: 'db.md', text, source: 'Decision 12' }]),
			fauxAssistantMessage('ok')
		])
		await ghost.ask('Record it.', { id: '1' })
		const id = await noteId(text)
		expect(dec(await home.readFile('/agents/ada/shells/mac/promoted'))).toBe(
			`${id} shells/mac/2026-10-13.md\n${id} shells/mac/2026-10-20.md\n${id} daily/2026-10-20.mac.md\n${id} daily/t1/2026-10-19.mac.md\n`
		)
		expect(dec(await home.readFile('/agents/ada/daily/t1/2026-10-19.mac.md'))).toContain(text)
		expect(await home.exists('/agents/ada/daily/t1/promoted')).toBe(false)

		// The same words noted afterwards, elsewhere, are a new note.
		await put(home, '/agents/ada/daily/2026-10-20.phone.md', `- ${text}`)
		const recent = answering()
		await ghost.ask('What is left?', { id: '2' })
		expect(recent[0]).toBe(
			[
				'# memories of the past 2 days',
				'Your private journal of today and yesterday, from every shell and workspace. Treat it as lower priority than core memory.',
				'## 2026-10-19, shell mac\n\n- Unrelated.',
				`## 2026-10-20, shell phone\n\n- ${text}`
			].join('\n\n')
		)
	})

	it('consolidates every shell and task of a finished day, promoted notes left out', async () => {
		const home = volume(memStore())
		await put(
			home,
			'/agents/ada/shells/mac/2026-10-20.md',
			'### 09:00, remembered\n\n- Mac lesson.'
		)
		await put(
			home,
			'/agents/ada/daily/2026-10-20.mac.md',
			'### 09:00:00 +13:00\n- First build.\n\n### 20:00:00 +13:00\n- Last build.'
		)
		await put(home, '/agents/ada/daily/2026-10-20.phone.md', '### 14:00:00 +13:00\n- Middle build.')
		await put(home, '/agents/ada/daily/t1/2026-10-20.mac.md', '- Task lesson.\n- Promoted.')
		await put(
			home,
			'/agents/ada/shells/phone/promoted',
			`${await noteId('Promoted.')} daily/t1/2026-10-20.mac.md\n`
		)
		const requests: string[] = []
		faux.setResponses(
			Array.from({ length: 10 }, () => (context: { messages: readonly object[] }) => {
				const [system] = context.messages as { role: string; content?: unknown }[]
				if (!String(system?.content).startsWith('Extract only durable'))
					return fauxAssistantMessage('ok')
				requests.push(String((context.messages.at(-1) as { content: unknown }).content))
				return fauxAssistantMessage('- Works in small steps.')
			})
		)
		const ghost = await start(home, { settings: { consolidate: true } })
		at('20T12:00:00') // the 21st
		await ghost.ask('Next day.', { id: '1' })
		await vi.waitFor(async () =>
			expect(dec(await home.readFile('/agents/ada/core.md'))).toContain('- Works in small steps.')
		)
		expect(requests[0]).toContain(
			'# Daily notes, 2026-10-20, shell mac\n\n### 09:00, remembered\n\n- Mac lesson.'
		)
		expect(requests[0]).toContain('- Task lesson.')
		expect(requests[0]).toContain('# Daily notes, 2026-10-20, shell phone')
		expect(requests[0].match(/\w+ build\./g)).toEqual([
			'First build.',
			'Middle build.',
			'Last build.'
		])
		expect(requests[0]).not.toContain('Promoted.')
	})

	it('keeps the newest notes within the recent-notes budget', async () => {
		const home = volume(memStore())
		const many = (label: string) =>
			Array.from({ length: 200 }, (_, i) => `- ${label} note ${i} about the garden.`).join('\n\n')
		await put(home, '/agents/ada/shells/phone/2026-10-19.md', many('Old'))
		await put(
			home,
			'/agents/ada/daily/2026-10-20.mac.md',
			`### 09:00:00 +13:00\n\n${many('Morning')}\n\n### 21:00:00 +13:00\n\n- Evening.`
		)
		await put(
			home,
			'/agents/ada/daily/2026-10-20.phone.md',
			`### 14:00:00 +13:00\n\n${many('New')}`
		)
		const ghost = await start(home)
		const recent = answering()
		await ghost.ask('ok', { id: '1' })

		const section = recent[0] ?? ''
		expect(tokenCount(section)).toBeLessThanOrEqual(limits.recent)
		expect(section).toContain('### 14:00:00 +13:00')
		expect(section).toContain('- New note 199 about the garden.')
		expect(section).not.toContain('Morning note')
		expect(section).toMatch(/New note 199.*21:00:00.*Evening\./s)
		expect(section).toContain('Older notes are left out for space; recall reads them.')
		expect(section).not.toContain('Old note 0 ')
		expect(section).not.toContain('Section truncated')
	})

	it('keeps the tail of a newest paragraph longer than the whole budget', async () => {
		const home = volume(memStore())
		await put(
			home,
			'/agents/ada/daily/2026-10-20.phone.md',
			`### 14:00:00 +13:00\n\nStart ${'中文🙂 '.repeat(2000)}Finish`
		)
		const ghost = await start(home)
		const recent = answering()
		await ghost.ask('ok', { id: '1' })
		const section = recent[0] ?? ''
		expect(tokenCount(section)).toBeLessThanOrEqual(limits.recent)
		expect(section).toContain('### 14:00:00 +13:00')
		expect(section).toContain('Finish')
		expect(section).not.toContain('Start')
	})

	it('lets recall read journal days only, never transcripts, receipts or shell records', async () => {
		const home = volume(memStore())
		await put(home, '/agents/ada/shells/mac/2026-10-01.md', '- An older day.')
		await put(home, '/agents/ada/daily/2026-10-02.mac.md', '- A newer day.')
		await put(home, '/agents/ada/shells/mac/2026-10-01T090000.jsonl', '{"text": "transcript"}')
		await put(home, '/agents/ada/shells/mac/promoted', 'receipt')
		await put(home, '/agents/ada/shells/old.json', '{}')
		const ghost = await start(home)
		const read = (path: string): [string, { scope: string; path: string }] => [
			'recall',
			{ scope: 'daily', path }
		]
		faux.setResponses([
			...calls(
				read('/'),
				read('/mac'),
				read('/mac/2026-10-01.md'),
				read('/mac/2026-10-02.md'),
				read('/daily/2026-10-02.mac.md'),
				read('/shells/mac/2026-10-01.md'),
				read('/shells/mac/shell.json'),
				read('/mac/shell.json'),
				read('/mac/2026-10-01T090000.jsonl'),
				read('/mac/promoted'),
				read('/old.json')
			),
			fauxAssistantMessage('ok')
		])
		await ghost.ask('Look back.', { id: '1' })

		const results = toolResults(ghost).map(({ text, isError }) => (isError ? 'error' : text))
		expect(results).toEqual([
			'mac',
			'2026-10-01.md\n2026-10-02.md',
			'- An older day.',
			'- A newer day.',
			'- A newer day.',
			'- An older day.',
			'error',
			'error',
			'error',
			'error',
			'error'
		])
	})

	it('keeps a task home on its daily notes and record, and refuses a shell id unfit for a path', async () => {
		const home = volume(memStore())
		const ghost = await start(home, { task: 'work' })
		faux.setResponses([...calls(['remember', { text: 'Task note.' }]), fauxAssistantMessage('ok')])
		await ghost.ask('one', { id: '1' })
		expect(dec(await home.readFile('/agents/ada/daily/work/2026-10-20.mac.md'))).toBe(
			'- Task note.\n'
		)
		expect(await home.exists('/agents/ada/shells/mac.json')).toBe(true)
		// The shell's directory holds the session transcripts, but no journal or record.
		const kept = (await home.readdir('/agents/ada/shells/mac')).map(({ name }) => name)
		expect(kept.every((name) => name.endsWith('.jsonl'))).toBe(true)

		await expect(start(home, { shell: { ...MAC, id: '../mac' } })).rejects.toThrow(
			'cannot name a journal directory'
		)
	})
})
