import { volume } from '@justfiles/fs'
import { memStore } from '@justfiles/fs/mem'
import { expect, it } from 'vitest'
import { readJournal } from './index.ts'
import { dailyNotes, journalEntry, noteId, searchNotes } from './journal.ts'
import { layout } from './paths.ts'
import { dec, put } from './test-support.ts'

const paths = layout({ agent: 'ada' })

it('interleaves Markdown by instant, day first, with a stable source and line', async () => {
	const home = volume(memStore())
	const day = '2026-10-31'
	const mac = `daily/${day}.mac.md`
	const markdown = 'Mac morning.  \n  - item\n\n```md\n### 20:30:00 +00:00\n```'
	const original = `### 09:15:00 +13:00, at a new session\n\n${markdown}\n\n### 21:30:00 +13:00\n\nMac evening.\n`
	await put(home, `/agents/ada/${mac}`, original)
	await put(home, '/agents/ada/daily/2026-10-31.linux.md', '### 14:35:00 +13:00\n\nLinux build.')
	await put(home, '/agents/ada/shells/mac/shell.json', '{"name":"Work MacBook Pro"}')
	await put(home, '/agents/ada/shells/linux/shell.json', 'partial')
	await put(home, '/agents/ada/daily/2026-11-01.mac.md', 'November.')
	await put(home, '/agents/bob/daily/2026-10-31.mac.md', 'Private.')
	expect(await readJournal(home, 'ada', '2026-10-30')).toEqual([])
	const read = () => readJournal(home, 'ada', day, '2026-11-01')
	const entries = await read()
	expect(entries.map((e) => [e.day, e.name, e.text])).toEqual([
		[day, 'Work MacBook Pro', markdown],
		[day, 'linux', 'Linux build.'],
		[day, 'Work MacBook Pro', 'Mac evening.'],
		['2026-11-01', 'Work MacBook Pro', 'November.']
	])
	expect(entries[0]).toMatchObject({
		shell: 'mac',
		line: 1,
		source: mac,
		time: '09:15:00 +13:00',
		origin: 'at a new session'
	})
	expect(entries[2].line).toBe(10)
	expect(entries[3].time).toBeUndefined()
	await put(home, '/agents/ada/shells/mac/shell.json', '{"name":"Renamed"}')
	expect((await read())[0]).toEqual({ ...entries[0], name: 'Renamed' })
	expect(dec(await home.readFile(`/agents/ada/${mac}`))).toBe(original)
})

it('uses offsets for repeated hours, then path and position for tied instants', async () => {
	const home = volume(memStore())
	const day = '2026-11-01'
	await put(
		home,
		'/agents/ada/daily/2026-11-01.a.md',
		['### 01:05:00 -05:00', 'Result B', '### 01:05:00 -05:00', 'Result C'].join('\n')
	)
	await put(
		home,
		'/agents/ada/daily/2026-11-01.b.md',
		['### 01:45:00 -04:00', 'Result A', '### 06:05:00 +00:00', 'Result D'].join('\n')
	)
	const entries = await readJournal(home, 'ada', day)
	expect(entries.map((e) => e.text)).toEqual(['Result A', 'Result B', 'Result C', 'Result D'])
	const hits = await searchNotes(home, paths, 'result', 3)
	expect(hits.match(/Result ./g)).toEqual(['Result B', 'Result C', 'Result D'])
	expect(hits).toContain('daily/2026-11-01.a.md')
	const merged = await journalEntry(home, paths, `/${day}.md`)
	expect(merged.match(/Result ./g)).toEqual(entries.map((e) => e.text))
})

it('keeps untimed material and old headings intact, with receipts limited to their sources', async () => {
	const home = volume(memStore())
	const day = '2026-01-01'
	const old = '### 11:45, remembered\n\n- Old.'
	const mac = `daily/${day}.mac.md`
	await put(home, `/agents/ada/${mac}`, 'Preface.\n\n### 09:00:00 +00:00\n\n- Same.')
	await put(home, `/agents/ada/shells/mac/${day}.md`, old)
	await put(home, `/agents/ada/daily/t/${day}.old.md`, '- Same.')
	await put(home, '/agents/ada/shells/old.json', '{"name":"Old computer"}')
	await put(home, '/agents/ada/shells/remote/promoted', `${await noteId('Same.')} ${mac}\n`)
	const entries = await readJournal(home, 'ada', day)
	expect(entries.map((e) => e.text)).toEqual(['Preface.', '- Same.', old, '- Same.'])
	expect(entries[1].name).toBe('Old computer')
	expect(entries[2].time).toBeUndefined()
	const active = await dailyNotes(home, paths, [day])
	expect(active.map((e) => e.text)).toEqual(['Preface.', '- Same.', old])
})

it('refuses invalid or reversed ranges', async () => {
	const home = volume(memStore())
	for (const day of ['2026-1-1', '2026-02-29', '2026-13-01', ''])
		await expect(readJournal(home, 'ada', day)).rejects.toThrow('Invalid journal date')
	await expect(readJournal(home, 'ada', '2026-02-01', '2026-01-31')).rejects.toThrow(
		'chronological order'
	)
})
