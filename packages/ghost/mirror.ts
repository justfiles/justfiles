import type { EntryRecord } from '@earendil-works/pi-durable'
import type { Layout } from './paths.ts'
import { TRANSCRIPT_BINDING } from './rotation.ts'
import { names, readText } from './sections.ts'
import { dayInTz, formatInTimezone } from './timezone.ts'
import { step } from './transcript.ts'
import type {
	ShellRecord,
	StateDatabase,
	TranscriptEntry,
	MemoryVolume as Volume
} from './types.ts'

/**
 * One line of a mirrored transcript: an entry and when it was said, as an ISO time. The
 * transcript is what syncs to every shell, so it is digest-grade: a tool call is kept as its
 * name and the head of its input, and a tool result not at all. Tool results are the bulk of
 * a conversation and where secrets pass through; the asks, the answers and the tool names
 * recall it as well.
 */
export type MirroredEntry = (
	| Exclude<TranscriptEntry, { kind: 'assistant' | 'tool' }>
	| {
			id: number
			kind: 'assistant'
			text: string
			toolCalls: { id: string; name: string; input: string }[]
			error?: string
	  }
) & { at: string }

/** Of a tool call's input, as JSON, what the mirror keeps. */
const INPUT_LIMIT = 120

interface MirrorDeps {
	volume: Volume
	paths: Layout
	shellId: string
	timeZone: string
	/** The conversation's entries after `id`, or all of them, oldest first. */
	scan(after: number | undefined): AsyncIterable<EntryRecord>
	/** Whether the entries after `id` answer an observation; false for none. */
	observingAfter(id: number | undefined): Promise<boolean>
	/**
	 * Where each session's file is bound to it. With it, a session has a file of its own under
	 * the shell's directory; without it, as in a single Volume, the shell has a file per day.
	 */
	state?: StateDatabase
}

/** The files a mirror writes to, and what it has written so far. */
interface Files {
	/** The id of the entry to carry on after, and the files that end mid-line. */
	load(): Promise<{ mark?: number; torn: string[] }>
	/** Whether the file keeps `entry`, which people see. */
	keeps(entry: Exclude<TranscriptEntry, { kind: 'tool' }>): boolean
	/** `record` follows `mark`, the last entry handled. */
	enter(record: EntryRecord, mark: number | undefined): Promise<void>
	/** The file for entry `id`, said `at` and following `mark`; undefined when it holds it already. */
	path(at: Date, mark: number | undefined, id: number): Promise<string | undefined>
	/** Every entry through `mark` is handled. */
	reached(mark: number | undefined): Promise<void>
}

/**
 * This shell's conversation on the Volume, each entry appended once and in order. `sync`
 * runs one pass at a time; calls during a pass share the one queued after it. Of an
 * observation it keeps only a remark, as the transcript does.
 */
export function createMirror(deps: MirrorDeps) {
	const { volume, scan, observingAfter } = deps
	const files = deps.state ? sessionFiles(deps, deps.state) : dailyFiles(deps)
	// Read from the files by the first pass; passes run one at a time.
	let loaded = false
	let mark: number | undefined
	let torn = new Set<string>()
	// Whether the entries after the mark answer an observation, whose work it leaves out.
	let observing = false
	let chain = Promise.resolve(true)
	let queued = false
	let stopped = false
	return { sync, stop }

	/** No pass starts after this; resolves when the running one ends. */
	function stop() {
		stopped = true
		return chain
	}

	function sync() {
		if (!queued && !stopped) {
			queued = true
			chain = chain.then(async () => {
				queued = false
				if (stopped) return false
				try {
					await pass()
					return true
				} catch {
					// A failed write may have left part of a line, or all of it: read the files again.
					loaded = false
					return false
				}
			})
		}
		return chain
	}

	async function pass(): Promise<void> {
		if (!loaded) {
			const loading = await files.load()
			mark = loading.mark
			torn = new Set(loading.torn)
			observing = await observingAfter(mark)
			loaded = true
		}
		for await (const record of scan(mark)) {
			await files.enter(record, mark)
			// Stepping a record twice, after a failed pass, gives the same state.
			const shown = step(record, observing)
			observing = shown.observing
			const entry = shown.entry
			if (entry !== undefined && entry.kind !== 'tool' && files.keeps(entry)) {
				const at = new Date(entry.at ?? Date.now())
				const path = await files.path(at, mark, record.id)
				if (path !== undefined) {
					await volume.mkdir(path.slice(0, path.lastIndexOf('/')), { recursive: true })
					// A line a dying process left half written ends before this one starts.
					const separator = torn.has(path) ? '\n' : ''
					await volume.appendFile(
						path,
						encode(`${separator}${JSON.stringify(mirrored(entry, at))}\n`)
					)
					torn.delete(path)
				}
			}
			mark = record.id
		}
		await files.reached(mark)
	}
}

/**
 * A file per day, as a single Volume keeps it. An entry goes to the day it was said, or to
 * the newest file's day when that is later (an entry without a time, a changed time zone), so
 * the newest file always holds the newest entry, and a reopened mirror carries on from it.
 */
function dailyFiles({ volume, paths, shellId, timeZone }: MirrorDeps): Files {
	let day: string | undefined
	return {
		async load() {
			const newest = await newestDay(volume, paths.shellTranscripts(shellId))
			day = newest.day
			return { mark: newest.mark, torn: newest.torn ? [newest.torn] : [] }
		},
		keeps: () => true,
		enter: async () => {},
		async path(at) {
			const said = dayInTz(at, timeZone)
			if (day === undefined || said > day) day = said
			return paths.transcript(shellId, day)
		},
		reached: async () => {}
	}
}

/**
 * A file per session, named by when its first entry was said. The state database binds the
 * session to its file, so a restart, a changed clock or a newer file from elsewhere never moves
 * it to another. While a file is bound, the row keeps the entry it follows and the file says how
 * far it got: the two stores can come back from a crash at different points, and only the file
 * knows which lines reached it. Between sessions the row keeps how far the export got. A reset
 * closes the file; the next session reserves its own with its first entry, a handoff when it
 * has one. The row also keeps the previous session's file and its last entry, and each open
 * finishes that file before going on with the next, which skips the lines it has.
 */
function sessionFiles({ volume, paths, shellId, timeZone }: MirrorDeps, db: StateDatabase): Files {
	const dir = paths.shellSessions(shellId)
	// The file being written; the entry it follows, and the last entry it holds.
	let file: string | undefined
	let start: number | undefined
	let through: number | undefined
	// The previous session, and while an open finishes it, the bound file that comes next.
	let previous: Previous | undefined
	let finishing = false
	let next: { file: string; start?: number; through?: number } | undefined
	let saved: string | undefined
	return {
		async load() {
			await db.exec(
				`CREATE TABLE IF NOT EXISTS ${TRANSCRIPT_BINDING} (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), file TEXT, mark INTEGER, previous TEXT)`
			)
			const row = await db.get<{
				file: string | null
				mark: number | null
				previous: string | null
			}>(`SELECT file, mark, previous FROM ${TRANSCRIPT_BINDING}`)
			if (row === undefined) {
				// The first open since this conversation was mirrored by day: carry on after it.
				const { mark } = await newestDay(volume, paths.shellTranscripts(shellId))
				await save(mark)
				return { mark, torn: [] }
			}
			const torn: string[] = []
			/** How far `name` got past `start`, noting it when it ends mid-line. */
			const written = async (name: string, start: number | undefined) => {
				const text = (await readText(volume, `${dir}/${name}`)) ?? ''
				if (text !== '' && !text.endsWith('\n')) torn.push(`${dir}/${name}`)
				return parseLines(text).at(-1)?.id ?? start
			}
			file = row.file ?? undefined
			start = row.mark ?? undefined
			through = file === undefined ? undefined : await written(file, start)
			previous = row.previous === null ? undefined : JSON.parse(row.previous)
			saved = key(row.mark ?? undefined)
			if (previous === undefined) return { mark: file === undefined ? start : through, torn }
			next = file === undefined ? undefined : { file, start, through }
			file = previous.file
			start = previous.start
			through = await written(file, start)
			finishing = true
			return { mark: through, torn }
		},
		keeps: (entry) => entry.kind !== 'reset' || !!entry.handoff,
		async enter(record, mark) {
			if (finishing) {
				// Past the previous session's last entry, which a rotation may have dropped.
				if (previous !== undefined && record.id <= previous.end) return
				finishing = false
				file = undefined
				return
			}
			// A file bound right before a reset opens with its handoff: this is that reset again.
			if (record.kind !== 'pi.reset' || file === undefined || mark === start) return
			previous = { file, start, end: mark ?? 0 }
			file = undefined
			await save(mark)
		},
		async path(at, mark, id) {
			if (file === undefined && next !== undefined) {
				;({ file, start, through } = next)
				next = undefined
			}
			if (file === undefined) {
				const name = await reserve(at)
				file = name
				start = through = mark
				try {
					await save(mark)
				} catch (error) {
					file = undefined
					await volume.rm(`${dir}/${name}`, { force: true }).catch(() => {})
					throw error
				}
			}
			return id <= (through ?? 0) ? undefined : `${dir}/${file}`
		},
		async reached(mark) {
			if (file === undefined && next === undefined && !finishing) await save(mark)
		}
	}

	/** Save the binding; `mark` is how far the export got when no file is bound. */
	async function save(mark: number | undefined) {
		const row = key(file === undefined ? mark : start)
		if (row === saved) return
		const [bound, from, before] = JSON.parse(row)
		await db.run(
			`INSERT INTO ${TRANSCRIPT_BINDING} (singleton, file, mark, previous) VALUES (1, ?, ?, ?) ON CONFLICT (singleton) DO UPDATE SET file = excluded.file, mark = excluded.mark, previous = excluded.previous`,
			bound,
			from,
			before
		)
		saved = row
	}

	/** The row for the binding as it stands, with `mark`, as JSON. */
	function key(mark: number | undefined) {
		return JSON.stringify([
			file ?? null,
			mark ?? null,
			previous === undefined ? null : JSON.stringify(previous)
		])
	}

	/** Create the file for a session begun `at`, numbered past any name already taken. */
	async function reserve(at: Date): Promise<string> {
		await volume.mkdir(dir, { recursive: true })
		const start = formatInTimezone(at, timeZone).slice(0, 19).replaceAll(':', '')
		for (let n = 0; ; n++) {
			const name = `${start}${n === 0 ? '' : `-${n}`}.jsonl`
			try {
				await volume.writeFile(`${dir}/${name}`, new Uint8Array(), { exclusive: true })
				return name
			} catch (error) {
				if (!(error instanceof Error && error.message.startsWith('EEXIST'))) throw error
			}
		}
	}
}

/** A session's file, the entry it follows and its last entry. */
interface Previous {
	file: string
	start?: number
	end: number
}

/**
 * Of a shell's day files, the id of the newest mirrored entry, from the newest file that holds
 * one; the newest file's day; and that file when it ends mid-line.
 */
async function newestDay(volume: Volume, dir: string) {
	const days = (await names(volume, dir)).filter((name) => DAY_FILE.test(name))
	const last = days.at(-1)
	let mark: number | undefined
	let torn: string | undefined
	for (const day of [...days].reverse()) {
		const path = `${dir}/${day}`
		const text = (await readText(volume, path)) ?? ''
		if (day === last && text !== '' && !text.endsWith('\n')) torn = path
		mark = parseLines(text).at(-1)?.id
		if (mark !== undefined) break
	}
	return { mark, day: last?.slice(0, -'.jsonl'.length), torn }
}

const DAY_FILE = /^\d{4}-\d{2}-\d{2}\.jsonl$/

/**
 * The entries of one transcript file; a line that does not parse is skipped. A file mirrored
 * before the digest format holds tool results and whole inputs, and is read as the digest.
 */
export function parseLines(text: string): MirroredEntry[] {
	const entries: MirroredEntry[] = []
	for (const line of text.split('\n')) {
		if (line.trim() === '') continue
		try {
			const entry = JSON.parse(line)
			if (typeof entry?.id !== 'number' || typeof entry.at !== 'string' || entry.kind === 'tool')
				continue
			entries.push(
				entry.kind === 'assistant'
					? { ...entry, toolCalls: (entry.toolCalls ?? []).map(digest) }
					: entry
			)
		} catch {}
	}
	return entries
}

/** An entry as the mirror keeps it; an ask's request id only routes its answer. */
function mirrored(entry: Exclude<TranscriptEntry, { kind: 'tool' }>, at: Date): MirroredEntry {
	if (entry.kind === 'user') {
		const { askId: _, ...said } = entry
		return { at: at.toISOString(), ...said }
	}
	if (entry.kind !== 'assistant') return { at: at.toISOString(), ...entry }
	return { at: at.toISOString(), ...entry, toolCalls: entry.toolCalls.map(digest) }
}

/** A tool call as the mirror keeps it: its name and the head of its input as JSON. */
function digest({
	id,
	name,
	args,
	input
}: {
	id: string
	name: string
	args?: unknown
	input?: string
}): { id: string; name: string; input: string } {
	const whole = input ?? JSON.stringify(args) ?? ''
	return { id, name, input: whole.length > INPUT_LIMIT ? `${whole.slice(0, INPUT_LIMIT)}…` : whole }
}

/** Write this shell's record: who it is, the tools it has, and now as when it was last seen. */
export async function writeShellRecord(
	volume: Volume,
	paths: Layout,
	shell: ShellRecord,
	capabilities: readonly string[]
): Promise<void> {
	const file = paths.shellFile(shell.id)
	await volume.mkdir(file.slice(0, file.lastIndexOf('/')), { recursive: true })
	const record = { ...shell, capabilities, lastSeen: new Date().toISOString() }
	await volume.writeFile(file, encode(`${JSON.stringify(record, null, '\t')}\n`))
}

const encode = (text: string) => new TextEncoder().encode(text)
