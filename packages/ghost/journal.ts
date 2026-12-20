import { names, readText } from './files.ts'
import type { Layout } from './paths.ts'
import type { MemoryVolume as Volume } from './types.ts'

/** One shell's notes of one day, promoted lines left out. */
export interface Note {
	day: string
	shell: string
	text: string
}

/** A file of notes: a shell's journal day, or a task's daily file read in place. */
interface Source {
	day: string
	shell: string
	path: string
	/** A task's own receipts: bare note ids, which hide only that task's lines. */
	taskReceipts?: Set<string>
}

const JOURNAL_DAY = /^\d{4}-\d{2}-\d{2}\.md$/

/**
 * Every shell's notes for `days`, oldest first, lines promoted to a KB and empty files left
 * out. A journal also reads every task's daily notes of those days, in place, with their own
 * receipts; a shell's notes of one day from several places come as one.
 */
export async function dailyNotes(
	volume: Volume,
	paths: Layout,
	days: readonly string[]
): Promise<Note[]> {
	const receipts = paths.journal ? await journalReceipts(volume, paths) : new Set<string>()
	const notes: Note[] = []
	for (const source of await sources(volume, paths, days)) {
		const text = (await readText(volume, source.path))?.trim()
		if (!text) continue
		let active = text
		const hidden = source.taskReceipts ?? new Set()
		if (receipts.size > 0 || hidden.size > 0) {
			const from = sourceId(paths, source.path)
			const kept: string[] = []
			for (const line of text.split('\n')) {
				const id = await noteId(line)
				if (!hidden.has(id) && !receipts.has(`${id} ${from}`)) kept.push(line)
			}
			active = withoutEmptyHeadings(kept).join('\n').trim()
		}
		if (!active) continue
		const same = notes.find((note) => note.day === source.day && note.shell === source.shell)
		if (same) same.text = `${same.text}\n\n${active}`
		else notes.push({ day: source.day, shell: source.shell, text: active })
	}
	return notes.sort((a, b) => a.day.localeCompare(b.day) || a.shell.localeCompare(b.shell))
}

/**
 * The files of notes for `days`: in a journal each shell's day and each task's daily files;
 * otherwise this task's, or the single Volume's, daily files with their receipts.
 */
export async function sources(
	volume: Volume,
	paths: Layout,
	days: readonly string[]
): Promise<Source[]> {
	const found: Source[] = []
	if (paths.journal) {
		for (const shell of await shells(volume, paths))
			for (const day of days) found.push({ day, shell, path: paths.daily(day, shell) })
	}
	const dirs = paths.legacyDaily
		? (await names(volume, paths.legacyDaily)).map((task) => `${paths.legacyDaily}/${task}`)
		: [paths.dailyDir]
	for (const dir of dirs) {
		const files = await names(volume, dir)
		if (files.length === 0) continue
		// A single Volume's notes have no promotions to hide.
		const taskReceipts = paths.userMemory
			? new Set((await readText(volume, `${dir}/promoted`))?.split('\n').filter(Boolean))
			: undefined
		for (const name of files) {
			const day = days.find((day) => name.startsWith(`${day}.`) && name.endsWith('.md'))
			if (day === undefined) continue
			const shell = name.slice(day.length + 1, -'.md'.length)
			found.push({ day, shell, path: `${dir}/${name}`, taskReceipts })
		}
	}
	return found
}

/** The shells with a directory in the journal: every entry but a shell record of the task layout. */
async function shells(volume: Volume, paths: Layout): Promise<string[]> {
	return (await names(volume, paths.shellsDir)).filter((name) => !name.endsWith('.json'))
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

/** A day of notes as `recall` reads it: where it shows it, its day, and the file on the Volume. */
interface DayFile {
	shell: string
	day: string
	path: string
	/** The task-scoped notes this day was read from in place, as a receipt names them. */
	legacy?: string
}

/**
 * Every day of notes `recall` reads: in a journal each shell's days and, in place, every task's
 * daily files, under the shell that wrote them; otherwise this task's daily files.
 */
async function dayFiles(volume: Volume, paths: Layout): Promise<DayFile[]> {
	const found: DayFile[] = []
	if (paths.journal)
		for (const shell of await shells(volume, paths))
			for (const name of await names(volume, `${paths.shellsDir}/${shell}`))
				if (JOURNAL_DAY.test(name))
					found.push({ shell, day: name.slice(0, 10), path: `${paths.shellsDir}/${shell}/${name}` })
	const dirs = paths.legacyDaily
		? (await names(volume, paths.legacyDaily)).map((task) => `${paths.legacyDaily}/${task}`)
		: [paths.dailyDir]
	for (const dir of dirs)
		for (const name of await names(volume, dir)) {
			const match = name.match(/^(\d{4}-\d{2}-\d{2})\.(.+)\.md$/)
			if (!match) continue
			const path = `${dir}/${name}`
			found.push({
				shell: match[2] as string,
				day: match[1] as string,
				path,
				...(paths.journal ? { legacy: sourceId(paths, path) } : {})
			})
		}
	return found
}

/**
 * The journal as `recall` shows it: the shells at `/`, a shell's days at `/<shell>`, and a
 * day's notes at `/<shell>/YYYY-MM-DD.md`, with each task's notes of that day after its own.
 * Shell records, transcripts and receipts stay out.
 */
export async function journalEntry(volume: Volume, paths: Layout, path: string): Promise<string> {
	const [shell, day, ...rest] = path.split('/').filter(Boolean)
	const files = await dayFiles(volume, paths)
	if (shell === undefined) return [...new Set(files.map((file) => file.shell))].sort().join('\n')
	const own = files.filter((file) => file.shell === shell)
	if (rest.length === 0 && own.length > 0) {
		if (day === undefined)
			return [...new Set(own.map((file) => `${file.day}.md`))].sort().join('\n')
		const parts: string[] = []
		for (const file of own.filter((file) => `${file.day}.md` === day)) {
			const text = (await readText(volume, file.path)) ?? ''
			parts.push(file.legacy ? `From the task notes ${file.legacy}:\n${text}` : text)
		}
		if (parts.length > 0) return parts.join('\n\n')
	}
	throw new Error('No such entry')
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
	const files = (await dayFiles(volume, paths)).sort(
		(a, b) => a.day.localeCompare(b.day) || a.path.localeCompare(b.path)
	)
	for (const file of files) {
		const at = paths.journal
			? `/${file.shell}/${file.day}.md`
			: file.path.slice(paths.dailyDir.length)
		const from = file.legacy ? ` (from ${file.legacy})` : ''
		for (const line of ((await readText(volume, file.path)) ?? '').split('\n')) {
			const flat = line.replace(/\s+/g, ' ').trim()
			if (flat && terms.every((term) => flat.toLowerCase().includes(term)))
				hits.push(`${at}${from}: ${flat.length > 300 ? `${flat.slice(0, 300)}…` : flat}`)
		}
	}
	if (hits.length === 0) return 'No matches.'
	const older = hits.length - limit
	return [
		...(older > 0 ? [`${older} older matches not shown; use more words.`] : []),
		...hits.slice(-limit)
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
