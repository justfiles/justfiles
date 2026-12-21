import { FileType } from '@justfiles/fs/types'
import { names, readText } from './files.ts'
import { isId, type Layout, layout } from './paths.ts'
import { chronological, type Section, sections } from './timeline.ts'
import type { MemoryVolume as Volume } from './types.ts'

export type Note = Pick<Section, 'day' | 'shell' | 'text' | 'time'>

/** A section for display, with the original time and offset only when recorded. */
export interface JournalEntry extends Omit<Section, 'instant'> {
	name: string
}

/** A file of notes: a shell's journal day, or a task's daily file read in place. */
interface Source {
	day: string
	shell: string
	path: string
	/** Task folder, if any. Its bare note IDs hide only this task's lines. */
	task?: string
}

const JOURNAL_DAY = /^\d{4}-\d{2}-\d{2}\.md$/

function validDay(day: string) {
	return (
		/^\d{4}-\d{2}-\d{2}$/.test(day) &&
		Number.isFinite(Date.parse(day)) &&
		new Date(day).toISOString().slice(0, 10) === day
	)
}

/** Read an inclusive range of calendar days. History includes notes promoted out of memory. */
export async function readJournal(
	volume: Volume,
	agent: string,
	from: string,
	to = from
): Promise<JournalEntry[]> {
	for (const day of [from, to])
		if (!validDay(day)) throw new Error(`Invalid journal date: ${day} (expected YYYY-MM-DD)`)
	if (from > to) throw new Error('Journal dates must be in chronological order')
	const paths = layout({ agent })
	const files = (await sources(volume, paths, from === to ? [from] : undefined)).filter(
		({ day }) => day >= from && day <= to && validDay(day)
	)
	const labels = new Map<string, string>()
	const entries: JournalEntry[] = []
	for (const { instant, ...part } of await timeline(volume, paths, files)) {
		const { shell } = part
		const name = labels.get(shell) ?? (await displayName(volume, paths, shell))
		labels.set(shell, name)
		const body = part.time ? part.text.replace(/^[^\n]*\n?/, '') : part.text
		const text = body.replace(/^\n+|\n+$/g, '')
		entries.push({ ...part, name, text })
	}
	return entries
}

async function displayName(volume: Volume, paths: Layout, shell: string) {
	const record =
		(await readText(volume, paths.shellFile(shell))) ??
		(await readText(volume, `${paths.shellsDir}/${shell}.json`))
	if (record) {
		try {
			const name = JSON.parse(record)?.name
			if (typeof name === 'string' && name.trim() && !/[\r\n]/.test(name)) return name.trim()
		} catch {
			// A shell record may be incomplete while syncing.
		}
	}
	return shell
}

/** Read sections in one order for display, recall and active memory. */
async function timeline(
	volume: Volume,
	paths: Layout,
	files: Source[],
	active = false
): Promise<Section[]> {
	const receipts =
		active && paths.journal ? await journalReceipts(volume, paths) : new Set<string>()
	const tasks = new Map<string, Set<string>>()
	const notes: Section[] = []
	for (const { day, shell, path, task } of files) {
		const text = await readText(volume, path)
		if (!text?.trim()) continue
		const source = sourceId(paths, path)
		const parts: Section[] = paths.journal
			? sections(day, shell, source, text)
			: [{ day, shell, source, line: 1, text }]
		if (active && task && !tasks.has(task))
			tasks.set(task, new Set((await readText(volume, `${task}/promoted`))?.split('\n')))
		const hidden = task ? tasks.get(task) : undefined
		for (const part of parts) {
			if (receipts.size || hidden?.size) {
				const kept: string[] = []
				const lines = part.text.split('\n')
				for (const line of lines) {
					const id = await noteId(line)
					if (!hidden?.has(id) && !receipts.has(`${id} ${source}`)) kept.push(line)
				}
				if (kept.length < lines.length) part.text = withoutEmptyHeadings(kept).join('\n')
			}
			if (active) part.text = part.text.trim()
			if (part.text) notes.push(part)
		}
	}
	return notes.sort(chronological)
}

/** Recent context and consolidation omit promoted lines. */
export async function dailyNotes(
	volume: Volume,
	paths: Layout,
	days: readonly string[]
): Promise<Note[]> {
	return timeline(volume, paths, await sources(volume, paths, days), true)
}

/**
 * The agent's flat contributions, older shell days and task folders. A task or a single
 * Volume sees just its own daily directory. Only discovered files can be opened by recall.
 */
export async function sources(
	volume: Volume,
	paths: Layout,
	days?: readonly string[]
): Promise<Source[]> {
	const found: Source[] = []
	if (paths.journal)
		for (const shell of await shells(volume, paths)) {
			const dir = paths.shellSessions(shell)
			// For recent memory, look up known dates without listing every transcript.
			const files = days
				? days.map((day) => `${day}.md`)
				: await names(volume, dir, FileType.Regular)
			for (const name of files)
				if (JOURNAL_DAY.test(name))
					found.push({ shell, day: name.slice(0, 10), path: `${dir}/${name}` })
		}

	async function daily(dir: string, task?: string) {
		for (const name of await names(volume, dir, FileType.Regular)) {
			const match = name.match(/^(\d{4}-\d{2}-\d{2})\.(.+)\.md$/)
			if (!match) continue
			const [, day, shell] = match
			if ((!days || days.includes(day)) && (!paths.journal || isId(shell)))
				found.push({ day, shell, path: `${dir}/${name}`, task })
		}
	}
	await daily(paths.dailyDir, !paths.journal && paths.userMemory ? paths.dailyDir : undefined)
	if (paths.journal)
		for (const task of await names(volume, paths.dailyDir, FileType.Directory)) {
			const dir = `${paths.dailyDir}/${task}`
			await daily(dir, dir)
		}
	return found
}

function shells(volume: Volume, paths: Layout): Promise<string[]> {
	return names(volume, paths.shellsDir, FileType.Directory)
}

/** Every shell's receipts, each `<note id> <source>`: a line promoted from that file only. */
async function journalReceipts(volume: Volume, paths: Layout): Promise<Set<string>> {
	const receipts = new Set<string>()
	for (const shell of await shells(volume, paths))
		for (const line of (await readText(volume, paths.receipts(shell)))?.split('\n') ?? [])
			if (line !== '') receipts.add(line)
	return receipts
}

/** How a receipt names a file of notes: its path in the agent's directory. */
export function sourceId(paths: Layout, path: string): string {
	return path.startsWith(`${paths.dir}/`) ? path.slice(paths.dir.length + 1) : path
}

/**
 * A merged /YYYY-MM-DD.md, the original /<shell>/YYYY-MM-DD.md or an exact citation.
 * Only names discovered as journal files are eligible.
 */
export async function journalEntry(volume: Volume, paths: Layout, path: string): Promise<string> {
	const [shell, day, ...rest] = path.split('/').filter(Boolean)
	const files = await sources(volume, paths)
	const direct = files.find((file) => `/${sourceId(paths, file.path)}` === path)
	if (direct) return (await readText(volume, direct.path)) ?? ''
	if (shell === undefined) return [...new Set(files.map((file) => file.shell))].sort().join('\n')
	const own = files.filter((file) => file.shell === shell)
	if (day === undefined && own.length > 0)
		return [...new Set(own.map((file) => `${file.day}.md`))].sort().join('\n')
	const selected = (day ? own : files).filter((file) => `${file.day}.md` === (day ?? shell))
	if (rest.length || !selected.length) throw new Error('No such entry')
	const parts = await timeline(volume, paths, selected)
	return parts
		.map(({ source, text }) => {
			if (day === undefined || selected.length > 1) return `From ${source}:\n${text}`
			return selected[0].task ? `From the task notes ${source}:\n${text}` : text
		})
		.join('\n\n')
}

/**
 * The newest `limit` lines of notes holding every word of `query`, any case, oldest first,
 * each after the path `recall` reads its day at.
 */
export async function searchNotes(
	volume: Volume,
	paths: Layout,
	query: string,
	limit: number
): Promise<string> {
	const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
	if (terms.length === 0) throw new Error('Give words to search for')
	const hits: string[] = []
	let older = 0
	// Merge one day at a time so searching never holds the entire diary in memory.
	const days = new Map<string, Source[]>()
	for (const file of await sources(volume, paths)) {
		const files = days.get(file.day) ?? []
		files.push(file)
		days.set(file.day, files)
	}
	for (const [day, files] of [...days].sort(([a], [b]) => a.localeCompare(b))) {
		const entries = await timeline(volume, paths, files)
		for (const { shell, text, source, line } of entries) {
			const at = paths.journal ? `/${shell}/${day}.md` : `/${day}.${shell}.md`
			for (const [i, value] of text.split('\n').entries()) {
				const flat = value.replace(/\s+/g, ' ').trim()
				if (!flat || !terms.every((term) => flat.toLowerCase().includes(term))) continue
				const from = paths.journal ? ` (from ${source}, line ${line + i})` : ''
				hits.push(`${at}${from}: ${flat.length > 300 ? `${flat.slice(0, 300)}…` : flat}`)
				if (hits.length > limit) {
					hits.shift()
					older++
				}
			}
		}
	}
	if (hits.length === 0) return 'No matches.'
	return [
		...(older > 0 ? [`${older} older matches not shown; use more words.`] : []),
		...hits
	].join('\n')
}

/** `lines` without a heading that no longer heads anything. */
function withoutEmptyHeadings(lines: readonly string[]): string[] {
	const kept: string[] = []
	for (const line of [...lines].reverse()) {
		const heading = /^#{1,6} /.test(line)
		const next = kept.findLast((later) => later.trim() !== '')
		if (heading && (next === undefined || /^#{1,6} /.test(next))) continue
		kept.push(line)
	}
	return kept.reverse()
}

/** A note line's identity in a receipt: the hash of its words, without the bullet. */
export async function noteId(line: string) {
	const text = line.trim().replace(/^- /, '')
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}
