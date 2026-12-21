import type { Message, Models } from '@earendil-works/pi-ai'
import { readText } from './files.ts'
import { sources } from './journal.ts'
import { OBSERVATION_HEADER } from './observe.ts'
import type { Layout } from './paths.ts'
import { NOTE_TAKING_PROMPT } from './prompts.ts'
import { formatInTimezone } from './timezone.ts'
import { text } from './transcript.ts'
import type { MemoryVolume as Volume } from './types.ts'

interface NoteDeps {
	volume: Volume
	paths: Layout
	models: Models
	model: { provider: string; modelId: string } | undefined
	shellId: string
	timeZone: string
}

/** Why notes were taken: the journal heads them with it and the time. */
export type NoteOrigin = 'reset' | 'compaction' | 'remember'

const HEADINGS: Record<NoteOrigin, string> = {
	reset: 'at a new session',
	compaction: 'before compaction',
	remember: 'remembered'
}

/** Notes taken before entries leave the model's context, kept in this shell's daily file. */
export function createNotes({ volume, paths, models, model, shellId, timeZone }: NoteDeps) {
	let appending: Promise<void> = Promise.resolve()
	return { take, append }

	/** The note-taking prompt over `messages`: the notes, '' when there are none. Throws on a model error. */
	async function take(messages: readonly Message[], signal?: AbortSignal): Promise<string> {
		const conversation = serialize(messages)
		const resolved = model && models.getModel(model.provider, model.modelId)
		if (conversation === '' || !resolved) return ''
		const answer = await models.complete(
			resolved,
			{
				systemPrompt: paths.userMemory
					? NOTE_TAKING_PROMPT +
						'\nKeep private notes self-contained. Omit KB links, paths, and facts already recorded in the KB.' +
						(paths.journal ? JOURNAL_NOTES : '')
					: NOTE_TAKING_PROMPT,
				messages: [{ role: 'user', content: conversation, timestamp: Date.now() }]
			},
			{ signal }
		)
		if (answer.stopReason === 'error' || answer.stopReason === 'aborted')
			throw new Error(answer.errorMessage ?? `Note-taking stopped: ${answer.stopReason}`)
		return text(answer.content).trim()
	}

	/**
	 * Append `notes` to today's daily file, dropping what it already holds, one at a time. A
	 * journal drops lines and heads the rest with the time and `origin`; a task's daily file
	 * drops paragraphs.
	 */
	function append(notes: string, origin: NoteOrigin): Promise<void> {
		const next = appending.then(() => appendNew(notes, origin))
		appending = next.catch(() => {})
		return next
	}

	async function appendNew(notes: string, origin: NoteOrigin): Promise<void> {
		if (!notes.trim()) return
		const now = formatInTimezone(new Date(), timeZone).replace(/Z$/, '+00:00')
		const day = now.slice(0, 10)
		const path = paths.daily(day, shellId)
		const existing = (await readText(volume, path)) ?? ''
		let entry: string | undefined
		if (paths.journal) {
			// A retry on the day of an upgrade may already be in an older file.
			const prior = []
			for (const file of await sources(volume, paths, [day]))
				if (file.shell === shellId && file.path !== path)
					prior.push(await readText(volume, file.path))
			const heading = `### ${now.slice(11, 19)} ${now.slice(19)}, ${HEADINGS[origin]}`
			entry = journalEntry(existing, notes, heading, prior.join('\n'))
		} else entry = freshParagraphs(existing, notes)
		if (entry === undefined) return
		await volume.mkdir(path.slice(0, path.lastIndexOf('/')), { recursive: true })
		const separator = existing === '' ? '' : existing.endsWith('\n') ? '\n' : '\n\n'
		await volume.appendFile(path, new TextEncoder().encode(`${separator}${entry}\n`))
	}
}

/** Told to the note-taker for a journal, which keeps every workspace's notes together. */
const JOURNAL_NOTES = `
Write what the user said as theirs ("The user prefers…") and what was only observed as seen ("Saw…"). Name the project briefly when it matters.`

/** The paragraphs of `notes` that `existing` does not hold yet; undefined when none. */
function freshParagraphs(existing: string, notes: string): string | undefined {
	const seen = new Set(paragraphs(existing))
	const fresh = paragraphs(notes).filter((paragraph) => {
		if (seen.has(paragraph)) return false
		seen.add(paragraph)
		return true
	})
	return fresh.length === 0 ? undefined : fresh.join('\n\n')
}

/**
 * The lines of `notes` that `existing` does not hold yet, under `heading` unless the journal's
 * last heading is the same; undefined when no note is left. Blank runs become one blank line.
 */
function journalEntry(
	existing: string,
	notes: string,
	heading: string,
	prior: string
): string | undefined {
	// A note is its words, with or without a bullet, as a promotion receipt names it.
	const words = (line: string) => line.trim().replace(/^- /, '')
	const seen = new Set(`${prior}\n${existing}`.split('\n').map(words))
	const lines: string[] = []
	for (const line of notes.split('\n')) {
		const said = words(line)
		if (said === '') {
			if (lines.length > 0 && lines.at(-1) !== '') lines.push('')
			continue
		}
		if (seen.has(said) && !isHeading(said)) continue
		seen.add(said)
		lines.push(line.trimEnd())
	}
	while (lines.at(-1) === '') lines.pop()
	if (!lines.some((line) => line !== '' && !isHeading(line))) return undefined
	const last = existing.split('\n').findLast((line) => isHeading(line.trim()))
	return (last?.trim() === heading ? lines : [heading, '', ...lines]).join('\n')
}

const isHeading = (line: string) => /^#{1,6} /.test(line)

function paragraphs(text: string): string[] {
	return text
		.split(/\n\s*\n/)
		.map((paragraph) => paragraph.trim())
		.filter((paragraph) => paragraph !== '')
}

/** What was said, as plain text, so the note-taker reads a transcript instead of continuing it. */
function serialize(messages: readonly Message[]): string {
	const parts: string[] = []
	for (const message of messages) {
		if (message.role !== 'user' && message.role !== 'assistant') continue
		const said = text(message.content).trim()
		if (said === '') continue
		// What Ghost saw the user do is evidence, not something they said.
		const who =
			message.role === 'assistant'
				? 'Assistant'
				: said.startsWith(OBSERVATION_HEADER)
					? 'Observed activity'
					: 'User'
		parts.push(`[${who}]: ${said}`)
	}
	return parts.join('\n\n')
}
