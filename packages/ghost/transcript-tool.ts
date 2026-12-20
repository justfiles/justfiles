import { type MirroredEntry, parseLines } from './mirror.ts'
import type { Layout } from './paths.ts'
import { names, readText } from './sections.ts'
import { dayInTz, formatInTimezone } from './timezone.ts'
import type { Tool, MemoryVolume as Volume } from './types.ts'

/** Of the matches, the newest this many are shown. */
const SEARCH_LIMIT = 30
/** A collapsed line keeps this many characters. */
const LINE_LIMIT = 200
/** A shown passage holds at most this many entries, */
const SHOW_ENTRIES = 40
/** and this many characters. */
const SHOW_CHARS = 8000

interface Params {
	action: 'search' | 'show'
	query?: string
	shell?: string
	since?: string
	date?: string
	file?: string
	range?: string
	part?: number
}

/** A transcript file: its shell, and where it is relative to the agent's directory, as cited. */
interface File {
	shell: string
	ref: string
	path: string
}

const DAY = /^\d{4}-\d{2}-\d{2}$/
/** A session transcript's name: when it began, numbered when another began the same second. */
const SESSION = /^\d{4}-\d{2}-\d{2}T\d{6}(-\d+)?$/

/**
 * Every shell's mirrored transcript, searched and shown as text with times in `timeZone`. A
 * passage is cited by its file, relative to the agent's directory, and its entry numbers.
 */
export function transcriptTool(volume: Volume, paths: Layout, timeZone: string): Tool<Params> {
	return {
		name: 'transcript',
		description: `Read the conversations of every shell, this one included, from their mirrored transcripts: a file per session, or per day for older ones. Entries are numbered within their file.
- search: the newest ${SEARCH_LIMIT} entries holding every word of \`query\`, oldest first, under their file, optionally only from \`shell\`, from \`since\` on, or said on \`date\` (YYYY-MM-DD).
- show: a passage of one \`file\` as search prints it, optionally a \`range\` of its entry numbers, "12" or "12-30"; at most ${SHOW_ENTRIES} entries at a time, and an entry too long to show at once in parts, by \`part\`.
Cite an exchange by its file and entry numbers. Each tool call is one line, its name and the start of its input; what a tool returned is not kept, and neither is work done unseen. A missing file means the original exchange is unavailable.`,
		parameters: {
			type: 'object',
			properties: {
				action: { type: 'string', enum: ['search', 'show'] },
				query: { type: 'string', description: 'search: words that must all appear, any case.' },
				shell: {
					type: 'string',
					description: 'search: a shell id, as its directory is named.'
				},
				since: { type: 'string', description: 'search: the oldest day to look in, YYYY-MM-DD.' },
				date: { type: 'string', description: 'search: the one day to look in, YYYY-MM-DD.' },
				file: { type: 'string', description: 'show: the transcript file as search prints it.' },
				range: { type: 'string', description: 'show: entry numbers, "12" or "12-30".' },
				part: {
					type: 'integer',
					description: 'show: which part, from 1, of a first entry too long to show at once.'
				}
			},
			required: ['action']
		},
		async execute(params) {
			const { shell } = params
			if (shell !== undefined && (shell.includes('/') || shell === '.' || shell === '..'))
				throw new Error(`Not a shell id: ${shell}`)
			return { text: params.action === 'show' ? await show(params) : await search(params) }
		}
	}

	async function search({ query = '', shell, since, date }: Params): Promise<string> {
		for (const [name, day] of Object.entries({ since, date }))
			if (day !== undefined && !DAY.test(day)) throw new Error(`${name} is not YYYY-MM-DD: ${day}`)
		const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
		const matches: { file: File; n: number; entry: MirroredEntry }[] = []
		// Every file is read: its name is dated in the zone of the shell that wrote it.
		for (const file of await files(shell)) {
			const entries = parseLines((await readText(volume, file.path)) ?? '')
			entries.forEach((entry, i) => {
				const day = dayInTz(new Date(entry.at), timeZone)
				if ((since !== undefined && day < since) || (date !== undefined && day !== date)) return
				const haystack = said(entry).toLowerCase()
				if (terms.every((term) => haystack.includes(term))) matches.push({ file, n: i + 1, entry })
			})
		}
		if (matches.length === 0) return 'No matches.'
		matches.sort(
			(a, b) =>
				a.entry.at.localeCompare(b.entry.at) || a.file.ref.localeCompare(b.file.ref) || a.n - b.n
		)
		const shown = matches.slice(-SEARCH_LIMIT)
		const lines = [`Times in ${timeZone}.`]
		const older = matches.length - shown.length
		if (older > 0) lines.push(`${older} older matches not shown; narrow with shell, since or date.`)
		let previous: File | undefined
		for (const { file, n, entry } of shown) {
			if (file !== previous) lines.push(`${file.ref} (shell ${file.shell}):`)
			previous = file
			lines.push(...render(entry, n).map(collapse))
		}
		return lines.join('\n')
	}

	async function show({ file: ref, range, part = 1 }: Params): Promise<string> {
		if (ref === undefined) throw new Error('show needs a file as search prints it.')
		if (ref.startsWith('/') || ref.includes('\\') || ref.split('/').includes('..'))
			throw new Error(`Not a transcript file: ${ref}`)
		const file = (await files()).find((candidate) => candidate.ref === ref)
		const text = file && (await readText(volume, file.path))
		if (file === undefined || text === undefined)
			throw new Error(`No transcript ${ref}: the original exchange is unavailable.`)
		const entries = parseLines(text)
		const total = entries.length
		const [from, until] = bounds(range)
		if (from > total) throw new Error(`${ref} has ${total} entries, none from ${from}.`)
		if (!Number.isInteger(part) || part < 1)
			throw new Error(`part is not a whole number from 1: ${part}`)
		const to = Math.min(until, total, from + SHOW_ENTRIES - 1)
		// The first entry comes in parts when it is too long to show at once.
		const first = render(entries[from - 1] as MirroredEntry, from).join('\n')
		const parts = Math.ceil(first.length / SHOW_CHARS)
		if (part > parts) throw new Error(`#${from} has ${parts} parts, none from ${part}.`)
		const lines = [first.slice((part - 1) * SHOW_CHARS, part * SHOW_CHARS)]
		let size = lines[0]?.length ?? 0
		let last = from
		for (let n = from + 1; part === parts && n <= to; n++) {
			const text = render(entries[n - 1] as MirroredEntry, n).join('\n')
			if (size + text.length > SHOW_CHARS) break
			lines.push(text)
			size += text.length
			last = n
		}
		const of = parts > 1 ? `, part ${part} of ${parts}` : ''
		const more = Math.min(until, total)
		return [
			`${ref}, shell ${file.shell}, entries ${from}-${last} of ${total}${of}, times in ${timeZone}.`,
			...lines,
			...(part < parts
				? [`More: range ${from}, part ${part + 1}.`]
				: last < more
					? [`More: range ${last + 1}-${more}.`]
					: [])
		].join('\n')
	}

	/**
	 * Every transcript file, or `shell`'s: each session's, named by when it began, under the
	 * shell's directory, and the day files a conversation was mirrored to before it had a file
	 * per session. A journal reads every task's day files in place; a task home its own.
	 */
	async function files(shell?: string): Promise<File[]> {
		const found: File[] = []
		const add = async (dir: string, id: string, kind: RegExp) => {
			for (const file of await names(volume, `${dir}/${id}`)) {
				if (!file.endsWith('.jsonl') || !kind.test(file.slice(0, -'.jsonl'.length))) continue
				const path = `${dir}/${id}/${file}`
				found.push({ shell: id, ref: path.slice(paths.dir.length + 1), path })
			}
		}
		const legacy = paths.journal
			? (await names(volume, paths.transcriptsDir)).map((task) => `${paths.transcriptsDir}/${task}`)
			: [paths.transcriptsDir]
		for (const dir of legacy)
			for (const id of shell === undefined ? await names(volume, dir) : [shell])
				await add(dir, id, DAY)
		for (const id of shell === undefined ? await names(volume, paths.shellsDir) : [shell])
			await add(paths.shellsDir, id, SESSION)
		return found
	}

	/** An entry as text: its first line numbered and timed, each tool call on a line of its own. */
	function render(entry: MirroredEntry, n: number): string[] {
		const head = `#${n} ${formatInTimezone(new Date(entry.at), timeZone).slice(0, 16).replace('T', ' ')}`
		switch (entry.kind) {
			case 'user':
				return [`${head} user: ${entry.text}`]
			case 'assistant':
				return [
					...(entry.text === '' && entry.toolCalls.length > 0
						? []
						: [`${head} assistant: ${entry.text}`]),
					...entry.toolCalls.map((call) => collapse(`${head} → ${call.name} ${call.input}`)),
					...(entry.error === undefined ? [] : [`${head} (failed: ${entry.error})`])
				]
			case 'reset':
				return [`${head} new session${entry.handoff ? `: ${entry.handoff}` : ''}`]
			case 'compaction':
				return [collapse(`${head} compacted: ${entry.summary}`)]
		}
	}
}

/** Everything an entry says, to search in. */
function said(entry: MirroredEntry): string {
	switch (entry.kind) {
		case 'user':
			return entry.text
		case 'assistant':
			return [entry.text, ...entry.toolCalls.map((call) => `${call.name} ${call.input}`)].join('\n')
		case 'reset':
			return entry.handoff ?? ''
		case 'compaction':
			return entry.summary
	}
}

/** `range` as inclusive entry numbers; all of them without one. */
function bounds(range: string | undefined): [number, number] {
	if (range === undefined) return [1, Number.POSITIVE_INFINITY]
	const match = range.trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/)
	if (!match) throw new Error(`range is not "N" or "N-M": ${range}`)
	const from = Number(match[1])
	const to = match[2] === undefined ? from : Number(match[2])
	if (from < 1 || to < from) throw new Error(`range is not N-M with 1 <= N <= M: ${range}`)
	return [from, to]
}

function collapse(line: string): string {
	const flat = line.replace(/\s+/g, ' ').trim()
	return flat.length > LINE_LIMIT ? `${flat.slice(0, LINE_LIMIT)}…` : flat
}
