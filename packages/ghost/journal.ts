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

/**
 * The journal as `recall` shows it: the shells at `/`, a shell's days at `/<shell>`, and a
 * day's notes at `/<shell>/YYYY-MM-DD.md`. Shell records, transcripts and receipts stay out.
 */
export async function journalEntry(volume: Volume, paths: Layout, path: string): Promise<string> {
	const [shell, day, ...rest] = path.split('/').filter(Boolean)
	if (shell === undefined) return (await shells(volume, paths)).join('\n')
	if (rest.length === 0 && !shell.endsWith('.json')) {
		if (day === undefined) {
			const days = (await names(volume, `${paths.shellsDir}/${shell}`)).filter((name) =>
				JOURNAL_DAY.test(name)
			)
			if (days.length > 0) return days.join('\n')
		} else if (JOURNAL_DAY.test(day)) {
			const text = await readText(volume, paths.daily(day.slice(0, -'.md'.length), shell))
			if (text !== undefined) return text
		}
	}
	throw new Error('No such entry')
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
