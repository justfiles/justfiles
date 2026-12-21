import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { dayInTz } from '@justfiles/ghost'
import { afterEach, beforeEach, expect, it } from 'vitest'

let dir: string
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), 'ghost-journal-'))
})
afterEach(async () => {
	await rm(dir, { recursive: true, force: true })
})

async function journal(...args: string[]) {
	const { stdout } = await promisify(execFile)(
		process.execPath,
		[join(import.meta.dirname, 'bin.ts'), 'journal', ...args],
		{
			cwd: dir,
			env: { GHOST_HOME: dir, GHOST_SHELL_DIR: join(dir, 'local'), TZ: 'Pacific/Honolulu' }
		}
	)
	return stdout
}

it('reads the selected diary by day and inclusive range without creating state or merging files', async () => {
	const timeZone = 'Pacific/Kiritimati'
	const today = dayInTz(new Date(), timeZone)
	const markdown = '- First.  \n  Still here.\n\n### A decision\n\n**Yes.**'
	const files = {
		'settings.json': JSON.stringify({ agent: 'ada', timeZone }),
		'agents/ada/shells/mbp/shell.json': '{"name":"Work MacBook"}',
		'agents/ada/daily/2026-01-31.mbp.md': `### 09:00:00 +13:00, at a new session\n\n${markdown}\n\n### 20:00:00 +13:00\n\nEvening.\n`,
		'agents/ada/daily/2026-01-31.linux.md': '### 14:00:00 +13:00\n\nBuild.\n',
		'agents/ada/daily/2026-02-01.linux.md': 'Untimed.\n',
		[`agents/bo/daily/${today}.mbp.md`]: 'Private.\n'
	}
	for (const [file, text] of Object.entries(files)) {
		await mkdir(join(dir, dirname(file)), { recursive: true })
		await writeFile(join(dir, file), text)
	}
	const before = await readdir(dir, { recursive: true })
	const day = await journal('2026-01-31')
	expect(day).toBe(
		`## 2026-01-31\n\n### 09:00:00 +13:00 · Work MacBook · at a new session\n\n${markdown}\n\n` +
			'### 14:00:00 +13:00 · linux\n\nBuild.\n\n### 20:00:00 +13:00 · Work MacBook\n\nEvening.\n'
	)
	expect(await journal('2026-01-31', '2026-02-01')).toBe(
		`${day}\n## 2026-02-01\n\n### linux\n\nUntimed.\n`
	)
	expect(await journal('--agent', 'bo')).toBe(`## ${today}\n\n### mbp\n\nPrivate.\n`)
	expect(await journal('2026-02-02')).toBe('No journal entries.\n')
	expect(await readdir(dir, { recursive: true })).toEqual(before)
	for (const [file, text] of Object.entries(files))
		expect(await readFile(join(dir, file), 'utf8')).toBe(text)
}, 20_000)

it('rejects impossible dates, reversed ranges and extra arguments', async () => {
	await expect(journal('2026-02-29')).rejects.toThrow('Invalid journal date')
	await expect(journal('2026-02-01', '2026-01-31')).rejects.toThrow('chronological order')
	await expect(journal('2026-01-31', '2026-02-01', 'more')).rejects.toThrow('Usage')
	expect(await readdir(dir)).toEqual([])
}, 20_000)
