import { type Client, createLocal } from '@justfiles/app'
import { defineReactGUI, View } from '@justfiles/app/react'
import type { Surface } from '@justfiles/app/view'
import type { AsyncFlateStreamHandler, UnzipDecoder, UnzipDecoderConstructor } from 'fflate'
import { Unzip, UnzipInflate, UnzipPassThrough } from 'fflate'
import {
	type CSSProperties,
	StrictMode,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore
} from 'react'
import { type Entry, initialState, type NotesApp, type NotesState } from './app.ts'
import type { Buffer, BufferIO, BufferState, Unsettled } from './buffer.ts'
import { createBuffer } from './buffer.ts'
import {
	admit,
	createScreen,
	type ImportEntry,
	type ImportPlan,
	MAX_BYTES,
	planImport,
	type Screen,
	screenEntry,
	zipEntryName
} from './import.ts'
import {
	cutKept,
	displayPath,
	failedWith,
	illegalName,
	isUnder,
	joinPath,
	localDateStamp,
	localTimeStamp,
	matchNotes,
	NOTE_EXT,
	noteTitle,
	parentDir,
	renameTarget,
	SCRATCH_FILE,
	sanitizeName,
	splitSelection
} from './notes.ts'
import { NotesTree } from './tree.tsx'
import { found, hover, type Shown, screen } from './view.ts'
import {
	type Caret,
	type Destination,
	notesWindow,
	ON_SCRATCH,
	type WindowEffect
} from './window.ts'
import './style.css'

const AUTOSAVE_MS = 800
// A bulk writer bumps `treeRevision` per file; wait for the burst to end before
// re-scanning. Short enough that a single agent write still feels immediate.
const REFRESH_MS = 250
// One import call per batch of notes: big enough to keep the round trips down,
// small enough that the status line moves and one message stays modest.
// How a buffer that would not land is explained. The machine decides WHAT happened
// (`buffer.ts`); this is the only place that decides how to say it.
// The folder a note was aimed at is not there — as opposed to being unwritable for the
// moment. ENOTDIR: something that is not a folder holds the name.
const missingFolder = (failure: unknown) => failedWith(failure, 'ENOENT', 'ENOTDIR')

const explain = (outcome: Unsettled) =>
	outcome.because === 'gone'
		? 'The note you were editing was moved or deleted — your changes are kept here'
		: outcome.because === 'stale'
			? // Said when something ELSE wanted the buffer — flushing before an open, a move, a
				// delete. The prompt below is where the answer is given, so this only explains why
				// that did not happen; it never announces the conflict on its own.
				`${displayPath(outcome.path)} changed on disk — answer that first`
			: `Could not save ${outcome.path ? displayPath(outcome.path) : 'this note'} — ${outcome.error.message}`

// The scratch's own wording. Its failures are a shorter list than a note's — it cannot be
// renamed or deleted, so "gone" is not a thing that happens to it (and if the volume ever
// says so, the next write re-creates it: see `scratchIO.create`).
const explainScratch = (outcome: Unsettled) =>
	outcome.because === 'stale'
		? // Not reachable: the scratch writes with no precondition (see `scratchIO.save`), so it
			// is never refused. Answered rather than asserted — the machine's type covers both of
			// its instances, and a caller's fact is not a thing to prove with a throw.
			'The scratch changed elsewhere — reopen the window to see it'
		: `Could not save the scratch — ${outcome.error.message}`

// Said when the kept words could not be taken out of the scratch, because they were edited
// while the write was in flight (see `promoteScratch`). The user has them twice, which is
// recoverable — and being told is what makes it so.
const COPY_STAYED = '— the scratch changed while it saved, so a copy is still in it'

const IMPORT_CHUNK = 50
// How much of an archive is handed to the unzipper at once (see `readZip`).
const PUSH_SLICE = 65_536
const STATUS_MS = 8000
const LIST_PREF_KEY = 'app-notes:list-open'
const WIDTH_PREF_KEY = 'app-notes:list-width'
const WIDTH_DEFAULT = 220
const WIDTH_MIN = 150
const WIDTH_MAX = 480

const isMac = /Mac|iP(hone|ad|od)/.test(navigator.platform)

// The host may sandbox the app iframe without `allow-same-origin`, where even
// touching localStorage throws — degrade to a per-session preference.
const readPref = (key: string) => {
	try {
		return localStorage.getItem(key)
	} catch {
		return null
	}
}
const writePref = (key: string, value: string) => {
	try {
		localStorage.setItem(key, value)
	} catch {
		// sandboxed — the control still works, it just resets next launch
	}
}
const readListPref = () => readPref(LIST_PREF_KEY) === '1'
const readWidthPref = () => clampWidth(Number(readPref(WIDTH_PREF_KEY)) || WIDTH_DEFAULT)

function clampWidth(px: number): number {
	return Math.min(WIDTH_MAX, Math.max(WIDTH_MIN, Math.round(px)))
}

// Read the archive as a STREAM. Two reasons, both about memory the tab does not
// have: an entry we don't want is judged from its header and never inflated, and
// the archive itself is never held — `arrayBuffer()` on a 2 GB vault of photos
// would kill the tab before a single limit was consulted. That vault now costs us
// the few MB of notes inside it.
async function readZip(file: File, screen: Screen): Promise<ImportEntry[]> {
	const kept: ImportEntry[] = []
	let failure: Error | null = null

	// The per-entry cap has to live in the DECODER, because an entry cannot be
	// aborted from outside: `UnzipInflate` has no `terminate`, and the stream keeps
	// feeding whichever decoder is active. Enforced downstream of the header, so a
	// bomb that declares nothing (or lies) is inflated only up to the cap — past it
	// this stops pushing, and the compressed remainder is walked, not expanded.
	const bounded = (Inner: UnzipDecoderConstructor): UnzipDecoderConstructor =>
		class Bounded implements UnzipDecoder {
			static compression = Inner.compression
			ondata!: AsyncFlateStreamHandler
			private readonly inner: UnzipDecoder
			private out = 0
			private dead = false
			constructor(name: string, size?: number, originalSize?: number) {
				this.inner = new Inner(name, size, originalSize)
				this.inner.ondata = (error, chunk, final) => {
					if (this.dead) return
					this.out += chunk.length
					if (this.out > MAX_BYTES) {
						// Never completed, so the entry is never admitted; reported here
						// because this is the only place that knows it outgrew its header.
						this.dead = true
						screen.skip(zipEntryName(name), 'attachment')
						return
					}
					this.ondata(error, chunk, final)
				}
			}
			push(chunk: Uint8Array, final: boolean) {
				if (!this.dead) this.inner.push(chunk, final)
			}
		}

	const unzipper = new Unzip((entry) => {
		// The archive's own spelling of the name, which it may have got wrong — every use
		// of it downstream goes through this, and fflate's raw `entry.name` through none.
		const name = zipEntryName(entry.name)
		// Not content, but still a member: it counts as work, or an archive of nothing
		// but directories never reaches the ceiling meant to stop it.
		if (name.endsWith('/')) {
			screen.ignore(name)
			return
		}
		// A cheap pre-check, from the local header: skip what we can already tell we
		// don't want, so it is never inflated. The header's size is a CLAIM though —
		// a streamed archive may declare 0 — so nothing is charged to the budget here.
		const declared = screenEntry(name, entry.originalSize ?? 0)
		if (declared) {
			screen.skip(name, declared)
			return
		}
		let parts: Uint8Array[] = []
		let size = 0
		entry.ondata = (error, chunk, final) => {
			if (error) {
				failure ??= error
				return
			}
			size += chunk.length
			parts.push(chunk)
			// Charged with the bytes that actually exist, at the moment they exist. An
			// entry the decoder gave up on never reaches `final`, so it never lands here.
			if (final) {
				const entered = admit({ path: name, bytes: concat(parts, size) }, screen)
				parts = []
				if (entered) kept.push(entered)
			}
		}
		entry.start()
	})
	unzipper.register(bounded(UnzipInflate))
	unzipper.register(bounded(UnzipPassThrough))
	const reader = file.stream().getReader()
	for (;;) {
		const { done, value } = await reader.read()
		if (done) {
			unzipper.push(new Uint8Array(0), true)
			break
		}
		// Handed over in SLICES, not whole. fflate's `Unzip.push` recurses once per
		// entry header it finds in the buffer it is given, so one chunk carrying tens of
		// thousands of tiny entries overflows the stack — before a single one of our
		// budgets is consulted. Slicing bounds the recursion by the slice, not by the
		// archive; the parser keeps its own leftovers across calls.
		for (let at = 0; at < value.length; at += PUSH_SLICE) {
			unzipper.push(value.subarray(at, at + PUSH_SLICE))
			if (failure || screen.stopped) break
		}
		if (failure) break
		// The budget is spent, so every later entry would be refused anyway — stop
		// reading rather than streaming the remaining gigabytes in order to reject them.
		if (screen.stopped) {
			await reader.cancel()
			break
		}
	}
	if (failure) throw failure
	return kept
}

function concat(parts: readonly Uint8Array[], size: number): Uint8Array {
	if (parts.length === 1) return parts[0] as Uint8Array
	const out = new Uint8Array(size)
	let at = 0
	for (const part of parts) {
		out.set(part, at)
		at += part.length
	}
	return out
}

const isZip = (file: File) => file.name.toLowerCase().endsWith('.zip')

// Dropped files → one plan. A zip is a vault export (its own folder name wins);
// loose files are imported under their own name. Both merge into the KB root.
async function planDrop(files: File[]): Promise<ImportPlan> {
	const screen = createScreen()
	const zips = files.filter(isZip)
	// An archive is a whole vault, and its root folder is stripped on the way in — a
	// rule that only makes sense for ONE archive. Rather than import the first and
	// quietly drop the rest of the drop, refuse the lot and say so.
	if (zips.length > 0 && files.length > 1) {
		throw new Error(
			`drop one archive on its own — that drop had ${zips.length} archive${zips.length === 1 ? '' : 's'} and ${files.length - zips.length} other file${files.length - zips.length === 1 ? '' : 's'}`
		)
	}
	const zip = zips[0]
	if (zip) return planImport(await readZip(zip, screen), zip.name, screen)
	// A LIST, not a map keyed by name: two files dropped from different folders share
	// a basename, and a map would keep only the last — reported as a clean success
	// while losing a note. Duplicates ride through and the write-side claim numbers
	// the second one.
	const entries: ImportEntry[] = []
	for (const file of files) {
		// The ledger is spent: stop READING, exactly as the archive stream is abandoned.
		// Judging each remaining file individually would still pull gigabytes into the tab
		// after the importer has already decided to keep none of it.
		if (screen.stopped) break
		// Screened from `File.size` FIRST: reading a 2 GB body into the tab only to
		// classify it as an attachment is the same mistake as inflating a zip entry.
		const reason = screenEntry(file.name, file.size)
		if (reason) {
			screen.skip(file.name, reason)
			continue
		}
		const entered = admit(
			{ path: file.name, bytes: new Uint8Array(await file.arrayBuffer()) },
			screen
		)
		if (entered) entries.push(entered)
	}
	return planImport(entries, 'Imported', screen)
}

interface NotesProps {
	state: NotesState
	actions: Client<NotesApp>
}

function Notes({ state, actions }: NotesProps) {
	// Both counters are optional in persisted state (added after the first release,
	// and `init` is never re-merged) — default them at the door.
	const { openPath, revision = 0, treeRevision = 0, movedFrom } = state

	// The editor buffer is transient GUI-local state; the body bytes never enter the
	// reducer (DESIGN.md §3). It is a MACHINE, not a set of flags — `src/buffer.ts` owns
	// the rules ("nothing replaces an unsettled buffer", "a failed write stays unsaved",
	// "gone and busy call for opposite recoveries", "writes do not overlap", "a stale read
	// is discarded"), and this component only drives it and renders its state.
	const [buffer, setBuffer] = useState<BufferState>({
		text: '',
		dirty: false,
		path: null,
		conflict: false
	})
	// The SCRATCH buffer (DESIGN.md §6): the same machine, a second instance. It holds the
	// words the user has not decided anything about, and it is what the editor shows whenever
	// no note is open — the app has no inert surface any more.
	const [scratch, setScratch] = useState<BufferState>({
		text: '',
		dirty: false,
		path: null,
		conflict: false
	})
	// Its text comes from disk a round trip after mount, and the editor stays read-only until
	// it arrives: keystrokes typed over an unfinished read would be saved on top of the words
	// being read. `failed` is the same surface with a reason and a way back (window focus).
	const [scratchState, setScratchState] = useState<'loading' | 'ready' | 'failed'>('loading')

	// Everything else this window keeps to itself: the search, the name being typed and the
	// folder picker (window.ts). `local.state` is current as soon as a message is sent, which
	// Return and Escape in the name field rely on: both blur it, and by then the draft must be
	// gone. What a message asks for runs through the ref, so it is this render's answer.
	const run = useRef<(effect: WindowEffect) => void>(() => {})
	const [local] = useState(() =>
		createLocal(
			{ ...notesWindow, init: { ...notesWindow.init, listOpen: readListPref() } },
			(effect) => run.current(effect)
		)
	)
	const view = useSyncExternalStore(local.subscribe, () => local.state)
	const { listOpen, dropOpen, query } = view
	const [listWidth, setListWidth] = useState(readWidthPref)
	const [entries, setEntries] = useState<Entry[]>([])
	const [dragging, setDragging] = useState(false)
	// Import feedback (transient, GUI-local): "Importing… 120/400", then the report.
	const [status, setStatus] = useState<string | null>(null)
	const [fileDrop, setFileDrop] = useState(false)
	// The folder last clicked in the tree — a *hint*, not a maintained pointer. Where
	// a new note goes is decided at creation time (`createDir` below) and the hint is
	// dropped if that folder is no longer on disk, so deleting or moving a folder
	// needs no bookkeeping here.
	const selectedDirRef = useRef<string | null>(null)

	// `dir` is where a new note would go, recomputed every render (see `createDir`) and
	// read at write time — never remembered, because folders are deleted underneath it.
	const dirRef = useRef('/')
	const editorRef = useRef<HTMLTextAreaElement>(null)
	const rootRef = useRef<HTMLDivElement>(null)

	// A view's controls have no refs, so they are found by name within this window.
	const control = useCallback(
		(name: string) => rootRef.current?.querySelector<HTMLInputElement>(`[data-name="${name}"]`),
		[]
	)

	// The search field is the way in — ⌘O, ⌘N, Esc from the body, and every dead end (a
	// deleted note, a fresh launch) all land here, because naming is how a note begins.
	const focusSearch = useCallback(() => {
		control('search')?.focus()
		control('search')?.select()
	}, [control])

	// `start` is the top of a note, where naming it leads: that is what makes two fields read
	// as one document. `end` is the scratch's, which is appended to, not overwritten.
	const focusEditor = useCallback((caret?: Caret) => {
		const el = editorRef.current
		el?.focus()
		if (!caret) return
		const at = caret === 'start' ? 0 : (el?.value.length ?? 0)
		el?.setSelectionRange(at, at)
	}, [])

	// Read through a ref, so the machine — built once — always calls the current actions.
	const actionsRef = useRef(actions)
	actionsRef.current = actions

	// Every create in the app goes through here. Aimed at `dir`, but only "that folder is not
	// there" is grounds for putting the note somewhere else: an EACCES or an EIO on the folder
	// is a passing problem with the RIGHT place, and relocating on it would file the note in
	// the wrong folder while blaming a deletion that never happened — so those are rethrown.
	const createIn = useCallback(async (title: string, text: string, dir: string) => {
		try {
			return (await actionsRef.current.create({ title, text, dir })).path
		} catch (failure) {
			if (dir === '/' || !missingFolder(failure)) throw failure
			setStatus('That folder is gone — saved at the top level instead')
			return (await actionsRef.current.create({ title, text, dir: '/' })).path
		}
	}, [])

	// The name the buffer's own create must use. It has exactly one caller — the note the
	// buffer was holding got deleted or moved out from under it, and the words typed since
	// have to land somewhere — so the right name is the one that note had. Nothing derives a
	// name from a body any more (DESIGN.md §4), which is why the name has to be remembered.
	const nameRef = useRef('Untitled')

	// The volume, as the three functions the buffer needs. Everything app-specific stays
	// out here: where a note lands, what it is called, and the fact that `save`/`readNote`
	// are procedures that throw.
	const io = useRef<BufferIO>({
		// `base` travels as the precondition on the write (see `save` in app.ts). Absent when the
		// buffer has no claim on what is there — a conflict the user has answered.
		save: async (path, text, base) =>
			await actionsRef.current.save(base === null ? { path, text } : { path, text, base }),
		create: async (text) => {
			const to = await createIn(nameRef.current, text, dirRef.current)
			local.send({ type: 'followed', from: null, to })
			return to
		},
		read: async (path) => (await actionsRef.current.readNote({ path })).text
	})

	// One machine for the lifetime of the component. Its state is mirrored into React
	// state so the editor re-renders; the machine, not the component, is the truth.
	const bufferRef = useRef<Buffer | null>(null)
	if (bufferRef.current === null) bufferRef.current = createBuffer(io.current, setBuffer)
	const buf = bufferRef.current

	// The scratch as the SAME machine, a second instance (DESIGN.md §6). Every rule the
	// buffer keeps — writes never overlap, a failed write stays dirty, a stale read is
	// discarded, nothing replaces an unsettled buffer — is a rule the scratch needs too, and
	// threading a third kind of home through `buffer.ts` would have been a new mode in the one
	// place this app cannot afford one (DESIGN.md §1a‴). IO is injected, so a second instance
	// is all it takes.
	const scratchIO = useRef<BufferIO>({
		// The path is IGNORED: the scratch lives at `SCRATCH_FILE` in the app's own volume, and
		// the procedure knows where that is. So the machine's sentinel path can never leak into
		// the knowledge base.
		// No precondition, so no `base`: the scratch has one writer with one window on it, and
		// `saveScratch` re-creates it rather than refusing (see there). A conflict is a question
		// about a note two people kept words in; the scratch is nobody else's.
		save: async (_path, text) => {
			await actionsRef.current.saveScratch({ text })
			return { wrote: true }
		},
		// "These words have no address" means the scratch IS their address — so this both writes
		// and re-attaches. Reached only if a write ever failed with a gone-class code; a note's
		// version of this creates a new note instead (see `io` above).
		create: async (text) => {
			await actionsRef.current.saveScratch({ text })
			return SCRATCH_FILE
		},
		read: async () => (await actionsRef.current.readScratch({})).text
	})
	const scratchBufRef = useRef<Buffer | null>(null)
	if (scratchBufRef.current === null)
		scratchBufRef.current = createBuffer(scratchIO.current, setScratch)
	const scratchBuf = scratchBufRef.current

	// `settle` returns whether the buffer is landed, and every caller that is about to
	// change what the editor shows has to obey it (DESIGN.md §1a‴). Reporting is the
	// GUI's half: the machine decides what happened, this decides how to say it.
	const settle = useCallback(async (): Promise<boolean> => {
		const outcome = await buf.settle()
		if (outcome.settled) return true
		setStatus(explain(outcome))
		return false
	}, [buf])

	// The two answers to a conflict, which is the one question this app asks that only the user
	// can settle: the note changed on disk under words that are still unsaved, and neither copy
	// can be kept without losing the other. Everything else the buffer meets it decides itself
	// (DESIGN.md §1a‴) — this is the exception, so it is a prompt and not a status line.
	const overwrite = useCallback(async () => {
		const outcome = await buf.overwrite()
		if (!outcome.settled) setStatus(explain(outcome))
	}, [buf])

	const revert = useCallback(async () => {
		const outcome = await buf.revert()
		if (outcome.opened || outcome.because === 'unsettled') return
		setStatus(`Cannot read ${displayPath(outcome.path)} — ${outcome.error.message}`)
	}, [buf])

	// The scratch's half of the same rule. Called before anything that takes the editor away
	// from it, and by its own debounce.
	const settleScratch = useCallback(async (): Promise<boolean> => {
		const outcome = await scratchBuf.settle()
		if (outcome.settled) return true
		setStatus(explainScratch(outcome))
		return false
	}, [scratchBuf])

	// Read the scratch from disk — at mount, and again whenever the window comes back. ONE
	// function, because a read that fails means the same thing either way: we cannot prove the
	// buffer matches what is on disk, so the editor must not let it be typed over.
	//
	// That rule was first written for the mount read only, which left the more dangerous case
	// open: a scratch that loaded once, then failed a re-read after ANOTHER window wrote newer
	// text, kept a stale buffer editable — and the next autosave would put the stale text back
	// over the newer one. A read we did not get is not evidence that nothing changed.
	//
	// `open` versus `reload` is about what the buffer is holding, not about the failure: after a
	// mount that failed there is nothing attached, so `reload` (which only ever replaces a
	// CLEAN, attached buffer) would no-op forever.
	const loadScratch = useCallback(
		async (how: 'open' | 'reload') => {
			const outcome =
				how === 'open' ? await scratchBuf.open(SCRATCH_FILE) : await scratchBuf.reload(SCRATCH_FILE)
			if (outcome.opened) {
				setScratchState('ready')
				return
			}
			setScratchState('failed')
			setStatus(
				outcome.because === 'unsettled'
					? explainScratch(outcome.outcome)
					: `Could not read the scratch — ${outcome.error.message}. It stays read-only until that succeeds.`
			)
		},
		[scratchBuf]
	)

	useEffect(() => {
		void loadScratch('open')
	}, [loadScratch])

	// A second window — or the desktop app beside the browser — writes the same file, and
	// there is no watch on it: the scratch is app-private, so a capability stream just so one
	// client can hear another is more machinery than the case is worth. Re-read when the
	// window comes back instead. `reload` only ever replaces a CLEAN buffer, so it cannot land
	// on top of words that have not been saved yet — and a dirty buffer is newer than the disk
	// anyway, so it stays `ready` and keeps being editable.
	useEffect(() => {
		const onFocus = () => void loadScratch(scratchState === 'failed' ? 'open' : 'reload')
		window.addEventListener('focus', onFocus)
		return () => window.removeEventListener('focus', onFocus)
	}, [scratchState, loadScratch])

	// The buffer follows a note to a new address — its own rename, or a folder's — and so does
	// the name field's draft: same words, same draft, new place. ONE function because they are
	// one fact, and two call sites (the agent's rename, and ours) that must not drift: the
	// window compares addresses to decide whether a path change means "a different note", and
	// a stale one there would answer that question wrong.
	const followMove = useCallback(
		(from: string, to: string) => {
			const was = buf.snapshot().path
			buf.moved(from, to)
			const now = buf.snapshot().path
			if (was !== null && now !== null) local.send({ type: 'followed', from: was, to: now })
		},
		[buf, local]
	)

	// Debounced autosave: `text` is the reset trigger — each keystroke restarts the
	// timer, so the write fires once the user pauses, not after the first key. A failure
	// leaves the buffer dirty, so this effect simply comes round again.
	//
	// A conflict is the exception: the machine would refuse every one of these anyway (see
	// `settleNow`), and each refusal would replace the status line with a second way of saying
	// what the prompt already says. It resumes by itself, since answering makes the buffer
	// change.
	// biome-ignore lint/correctness/useExhaustiveDependencies: `buffer.text` is the debounce RESET — each keystroke must restart the timer, even though the body does not read it.
	useEffect(() => {
		if (!buffer.dirty || buffer.conflict) return
		const id = setTimeout(() => void settle(), AUTOSAVE_MS)
		return () => clearTimeout(id)
	}, [buffer.text, buffer.dirty, buffer.conflict, settle])

	// The scratch autosaves on the same terms as a note. It keeps typing itself to disk even
	// while a note is on screen (its machine is not the editor's), so nothing is lost by
	// switching away mid-word.
	// biome-ignore lint/correctness/useExhaustiveDependencies: `scratch.text` is the debounce RESET, exactly as above.
	useEffect(() => {
		if (!scratch.dirty) return
		const id = setTimeout(() => void settleScratch(), AUTOSAVE_MS)
		return () => clearTimeout(id)
	}, [scratch.text, scratch.dirty, settleScratch])

	// The buffer follows `openPath`, which is the reducer's (and the agent's) idea of what
	// the user is looking at. Two triggers, one call: a different note (`openPath`), and
	// the open note changing on disk (`revision` — `reload` ignores it while dirty, since
	// the buffer is then newer than the disk). A path we cannot read is not one to stay
	// pointed at, so the buffer detaches and this says why.
	//
	// A conflict stops the transition rather than cancelling it: the buffer may not be replaced
	// while the question is up, but `openPath` has already moved on — the tree shows the note the
	// user asked for while the editor still holds the previous one. So `conflict` is a RETRY
	// trigger: answering it (either way) makes the buffer settleable, and this comes round and
	// finishes the open that was refused.
	// biome-ignore lint/correctness/useExhaustiveDependencies: `revision` is a cache-busting trigger — a bump means the open file changed on disk — and `buffer.conflict` is the RETRY trigger for a transition a conflict refused.
	useEffect(() => {
		if (openPath === null) return
		// A MOVE is not an open. `openPath` cannot say why it changed, so the reducer says:
		// the buffer follows the note to its new address, keeping unsaved edits, instead of
		// trying to save them to a path that no longer exists (which would fail ENOENT,
		// detach, and leave a duplicate). The GUI's own moves call `moved` directly; this is
		// the same thing for a rename the agent did.
		// Wherever the buffer's address sits on the trail, the note is at `openPath` now.
		const held = buf.snapshot().path
		if (held !== null && held !== openPath && movedFrom?.includes(held)) {
			followMove(held, openPath)
			return
		}
		// The selection can move on while a read is in flight. This effect re-runs when it
		// does, so the older run must not report on, or act for, a note nobody is looking at
		// any more — its `newNote` would overwrite the newer selection.
		let current = true
		void (async () => {
			const outcome =
				openPath === buf.snapshot().path ? await buf.reload(openPath) : await buf.open(openPath)
			if (outcome.opened || !current) return
			if (outcome.because === 'unsettled') {
				setStatus(explain(outcome.outcome))
				return
			}
			// Only a note that is GONE loses the editor's selection: a transient read failure
			// leaves the buffer attached (see `buffer.ts`), so `openPath` must stay too, or the
			// next save would go through `create` and leave a duplicate.
			setStatus(`Cannot open ${displayPath(outcome.path)} — ${outcome.error.message}`)
			if (outcome.gone) await actions.newNote({})
		})()
		return () => {
			current = false
		}
	}, [openPath, revision, movedFrom, buffer.conflict, buf, followMove, actions])

	// The reducer says nothing is open (the user pressed New, or the agent dispatched it)
	// while the buffer still holds a note. Letting go means SETTLING first, so unsaved
	// edits are written rather than dropped — and if that write cannot land, this comes
	// round again when the buffer changes, instead of leaving the editor attached to a note
	// the rest of the app considers closed.
	// biome-ignore lint/correctness/useExhaustiveDependencies: `buffer.dirty` is the RETRY trigger — a write that lands makes the buffer clean, which is when letting go can succeed.
	useEffect(() => {
		if (openPath !== null || buffer.path === null) return
		void (async () => {
			const outcome = await buf.clear()
			if (!outcome.settled) setStatus(explain(outcome))
		})()
	}, [openPath, buffer.path, buffer.dirty, buf])

	// Launch = the SCRATCH, and the caret in it (DESIGN.md §6). Reopen is still always
	// unfiled — capture-first — but "unfiled" is now a live surface rather than a placeholder,
	// so the way in is simply typing; the search field is one key away (⌘O).
	const mounted = useRef(false)
	useEffect(() => {
		if (mounted.current) return
		mounted.current = true
		if (openPath !== null) void actions.newNote({})
	}, [openPath, actions])

	// Focus follows READINESS, not mount: the scratch's text is a round trip away and the
	// editor is inert until it lands. If it cannot be read at all, the field is the fallback —
	// the same dead end every other failure lands on.
	const focusedOnce = useRef(false)
	useEffect(() => {
		if (focusedOnce.current || openPath !== null || scratchState === 'loading') return
		focusedOnce.current = true
		if (scratchState === 'failed') {
			focusSearch()
			return
		}
		focusEditor('end')
	}, [openPath, scratchState, focusSearch, focusEditor])

	// The name to re-create under, kept level with the buffer's address: while it holds a
	// note, that note's name is the one its words belong to.
	//
	// And the name field's draft, which follows the WORDS and not the address — `draftSurvives`
	// in notes.ts is that rule, with every case it has been got wrong. A move is already
	// accounted for by then (`followMove` re-points as the buffer follows), so an address change
	// that reaches this is unexplained: the buffer holds a different note, and a draft for the
	// old one would rename this one.
	//
	// Here rather than at each call site: the GUI clears the draft on its own transitions, but
	// only the buffer knows when something else moved it.
	useLayoutEffect(() => {
		if (buffer.path !== null) nameRef.current = noteTitle(buffer.path)
		local.send({ type: 'held', path: buffer.path })
	}, [buffer.path, local])

	// Reflect the open note's filename as the document title — hosts with a native
	// title bar (e.g. desktop) show it there; on Mac the centered header below is
	// the visible title (the native title is hidden behind a transparent titlebar).
	useEffect(() => {
		document.title = openPath ? displayPath(openPath) : 'Notes'
	}, [openPath])

	// The list is never cached in reducer state (DESIGN.md §3) — re-scan /notes
	// whenever a surface that shows it appears (search focus, docked pane), and
	// whenever anything on disk moved it: a create/remove/rename (`treeRevision`) or a
	// write to the open note (`revision`, which reorders a newest-first list).
	const refreshTokenRef = useRef(0)
	const changeSeenRef = useRef('')
	const refresh = useCallback(async () => {
		// Scans overlap (a bump can land mid-scan), so only the newest result may win
		// — an older, smaller listing must not overwrite it.
		const token = ++refreshTokenRef.current
		const listed = await actions.list({})
		if (refreshTokenRef.current === token) setEntries(listed)
	}, [actions])

	// The dropdown and the search ranking only care about notes; the tree also
	// needs the folders, so the raw listing is what's held.
	const notes = useMemo(() => entries.filter((entry) => entry.type === 'file'), [entries])

	// A folder is a target only while the LISTING still has it — and the listing is
	// derived from disk, so a folder the agent deleted or renamed simply stops being
	// one. `null` means "gone", so callers can fall through to the next candidate; `/`
	// is the volume root and always exists. This is the only check of its kind: every
	// "create in here" goes through it, because `writeFile` auto-creates parents and
	// would otherwise resurrect a deleted folder from a stale pointer.
	const liveDir = useCallback(
		(dir: string | null): string | null =>
			dir === '/'
				? '/'
				: dir && entries.some((e) => e.type === 'dir' && e.path === dir)
					? dir
					: null,
		[entries]
	)

	// Where a new note goes: the folder selected in the tree, else beside the open note
	// (Obsidian's "same folder as the current file"), else the root — each candidate
	// only while it is still live. Derived at the moment of use, never stored: a
	// remembered folder is a second pointer to a location, and the location can go.
	const createDir = useCallback(
		() => liveDir(selectedDirRef.current) ?? liveDir(parentDir(openPath ?? '/')) ?? '/',
		[liveDir, openPath]
	)
	dirRef.current = createDir()

	// Either surface can be showing the listing: the docked pane, or the dropdown
	// palette over the editor. Both go stale the same way, so both keep it live.
	const listing = listOpen || dropOpen

	useEffect(() => {
		if (!listing) return
		// TWO signals, one refresh. `treeRevision` is a create/remove/rename anywhere
		// in `/notes`; `revision` is a write to the OPEN note, which changes its mtime
		// and therefore its place in a newest-first list and its "3m" label. A bulk
		// writer (an import, or the agent) emits thousands, and one growing full-tree
		// scan per note would swamp the app — so each bump resets the timer and the
		// scan runs once the writes stop. Opening a surface is not a bump, so it still
		// lists immediately.
		const seen = `${treeRevision}:${revision}`
		if (changeSeenRef.current === seen) {
			void refresh()
			return
		}
		changeSeenRef.current = seen
		const id = setTimeout(() => void refresh(), REFRESH_MS)
		return () => clearTimeout(id)
	}, [listing, treeRevision, revision, refresh])

	const openNote = useCallback(
		async (path: string) => {
			// Nothing may replace the buffer until it is settled; `settle` says whether it is.
			if (!(await settle())) return
			// The scratch is about to leave the screen, so its words go to disk now rather than
			// waiting out a debounce the user cannot see.
			if (!(await settleScratch())) return
			local.send({ type: 'shown' })
			// Opening a note supersedes a folder click as the "where am I" hint.
			selectedDirRef.current = null
			await actions.open({ path })
			editorRef.current?.focus()
			if (listing) void refresh() // the flushed note's mtime may reorder the list
		},
		[settle, settleScratch, local, actions, listing, refresh]
	)

	// One submission, however many times it is submitted. Enter REPEATS while held, and the
	// Create row stays clickable until the buffer has cleared and the surface is dismissed —
	// several frames later, because that clear is a write. Each continuation would then mint
	// its own name through `claimPath`, so one intended note becomes `Kyoto` AND `Kyoto 2`
	// (reproduced: two Enters in one tick made both). Dropped rather than queued: the second
	// press is the same submission, not another note.
	const creatingRef = useRef(false)

	// Create a note called `title` in `dir`, and open it. Three callers: the search field's
	// Create row, the tree's "New note", and the name field. The note is created EMPTY — its
	// name is not repeated in its body (DESIGN.md §4), which is what makes our notes the same
	// shape as an imported vault's.
	const createOnce = useCallback(
		async (title: string, dir: string) => {
			// Judged, not repaired — the same rule the name field keeps (DESIGN.md §4). Both
			// surfaces that reach here take a name from a person who can see it, and `create`'s
			// silent repair would offer “Trips/Kyoto” and open `Trips Kyoto.md`. The search field
			// says so on the row itself; the tree's menu has closed by now, so it says so here.
			const illegal = illegalName(title)
			if (illegal) {
				setStatus(`Cannot create “${title}” — ${illegal}`)
				return
			}
			// Land whatever was in the buffer first: a write still aimed at the last note must
			// not arrive after this one is open.
			if (!(await buf.clear()).settled) {
				await settle()
				return
			}
			if (!(await settleScratch())) return
			local.send({ type: 'shown' })
			// Aim at the folder through the HINT, not by writing `dirRef` directly: every
			// render recomputes that from the hint (`createDir`), so a render between here and
			// the write — and typing causes one — would otherwise put the note back at the root.
			selectedDirRef.current = dir
			try {
				const path = await createIn(title, '', liveDir(dir) ?? '/')
				nameRef.current = noteTitle(path)
				await actions.open({ path })
			} catch (failure) {
				setStatus(
					`Could not create “${title}” — ${failure instanceof Error ? failure.message : String(failure)}`
				)
				local.send({ type: 'notCreated', title })
				return
			}
			// Focus once the buffer has rendered, cursor at the top of the empty body.
			requestAnimationFrame(() => focusEditor('start'))
			if (listing) void refresh()
		},
		[buf, settle, settleScratch, local, createIn, liveDir, actions, focusEditor, listing, refresh]
	)

	const createNote = useCallback(
		async (title: string, dir: string) => {
			if (creatingRef.current) return
			creatingRef.current = true
			try {
				await createOnce(title, dir)
			} finally {
				creatingRef.current = false
			}
		},
		[createOnce]
	)

	// A move can land somewhere other than asked (the name was taken) or be refused
	// outright (a folder into itself) — either way the user has to be told, and the
	// tree, which moved the row optimistically, has to be put back.
	//
	// Answers WHERE the note ended up, or `null` if it did not move. Not a boolean: its two
	// callers ask different questions of that one fact, and a DEDUPED move answers them
	// oppositely. The tree needs "is it at `to`" — its optimistic row is wrong if it is not —
	// while the name field needs "did it move at all", because a note that landed at
	// `Kyoto 2` has still been renamed, and the field reads its name from the buffer, so it
	// shows wherever it went. A single boolean could only have lied to one of them.
	const moveNote = useCallback(
		async (from: string, to: string): Promise<string | null> => {
			// The buffer lands at the OLD path first: a pending write afterwards would
			// recreate what we just moved. If it cannot land, the move waits — the words
			// matter more than the rename.
			const held = buf.snapshot().path
			if (held !== null && isUnder(held, from)) {
				if (!(await settle())) return null
			}
			let landed: string | null = null
			try {
				const { path } = await actions.rename({ from, to })
				// The bytes did not change, only their address — so the buffer follows, and no
				// re-read is needed when `openPath` catches up.
				followMove(from, path)
				if (path !== to) setStatus(`A note was already there — moved as “${displayPath(path)}”`)
				landed = path
			} catch (error) {
				setStatus(error instanceof Error ? error.message : String(error))
			}
			void refresh()
			return landed
		},
		[actions, buf, followMove, settle, refresh]
	)

	// What the name field shows, and whether there is anything to name. There is no such
	// thing as an unnamed note, so a note is never nameless — but the SCRATCH is, and that is
	// what the editor shows when the note buffer holds nothing at all. The one other case it
	// can hold nothing but words is a note deleted under it: those words keep the screen (they
	// are the user's, and `nameRef` still knows what they were called) until they land as a
	// note of their own, so they are not shouldered aside by the scratch.
	const onScratch = buffer.path === null && buffer.text === ''
	// Read-only only while the scratch's text is still coming (or never came). Everything else
	// — a note, or words orphaned by a delete — is always editable.
	const editable = !onScratch || scratchState === 'ready'
	// The name field belongs to a NOTE and is not rendered on the scratch at all (§6): a
	// scratch has no filename to show, so showing an empty one invites the user to name a thing
	// that does not exist yet, and "nameless" is the whole point of the surface. Naming happens
	// once, at the moment of keeping (`scratchFoot` in view.ts).
	const noteName = buffer.path !== null ? noteTitle(buffer.path) : onScratch ? '' : nameRef.current

	// Keep the scratch: the words go somewhere permanent and LEAVE the scratch — a move, not
	// a copy, exactly as Emacs's `C-x C-s` in `*scratch*`, JetBrains' "move to project" and
	// Heynote's move-block-to-buffer all have it. `keep` is the destination (a named note, or
	// the day's journal) and answers where the words landed.
	//
	// THE ORDER IS THE WHOLE RULE: the create lands first, and only then is anything cut, so a
	// failure costs the gesture and nothing else. The cut itself goes through the buffer
	// machine, so a write that does not land leaves the remainder dirty and on screen rather
	// than lost (buffer.ts rule 2).
	// One keeping, however many times it is asked for. Enter REPEATS while held and the
	// journal button stays clickable across the round trip, so two calls can read the same
	// text before either has cut it — which files it twice (two numbered notes, or the same
	// entry appended twice). The same rule `createOnce` learned, at the other gesture that
	// creates: the second press is the same submission, not another note.
	const keepingRef = useRef(false)
	const promoteScratch = useCallback(
		async (
			keep: (text: string) => Promise<string>
		): Promise<{ path: string; removed: boolean } | null> => {
			if (keepingRef.current) return null
			keepingRef.current = true
			try {
				const el = editorRef.current
				const before = scratchBuf.snapshot().text
				const from = el?.selectionStart ?? 0
				const to = el?.selectionEnd ?? 0
				// A selection is the unit when there is one: a scratch accumulates several unrelated
				// things, and filing one of them must not file the other three.
				const { promoted } = splitSelection(before, from, to)
				if (promoted.trim() === '') {
					setStatus('Nothing to keep — the scratch is empty')
					return null
				}
				let path: string
				try {
					path = await keep(promoted)
				} catch (failure) {
					setStatus(
						`Could not keep this — ${failure instanceof Error ? failure.message : String(failure)}`
					)
					return null
				}
				// THE CUT IS AGAINST THE LATEST TEXT, not the snapshot the offsets came from. Filing is
				// a round trip — `create` even awaits a queue drain — and the user can type all the way
				// through it: focus stays in the body when ⌘S is pressed from there, which is the case
				// the name-waits-in-the-field rule invites. Applying the stale remainder then deletes
				// those keystrokes, and they are in NEITHER the note nor the scratch. `cutKept` maps the
				// offsets through whatever was typed and verifies them, so the words that go are the
				// ones the user selected — not the first copy of them.
				//
				// Read and write with no `await` between them, so nothing can be typed inside the
				// read-modify-write itself.
				const next = cutKept(before, scratchBuf.snapshot().text, from, to)
				if (next !== null) {
					scratchBuf.type(next)
					void settleScratch()
				}
				// `null` = the kept words cannot be identified in what the buffer holds now, because the
				// user edited them while they were in flight (or left two copies of them). The buffer is
				// left exactly as they last typed it and the caller says a copy stayed: two copies are
				// recoverable, the wrong cut is not.
				return { path, removed: next !== null }
			} finally {
				keepingRef.current = false
			}
		},
		[scratchBuf, settleScratch]
	)

	// The other half of keeping something: no name, but not lost either. One note per day,
	// appended to — the answer for words that are worth keeping and not worth naming, which is
	// most of what a scratch collects (DESIGN.md §6).
	const keepInJournal = useCallback(async () => {
		const now = new Date()
		const kept = await promoteScratch(async (text) => {
			// The clock is the GUI's: a procedure runs in the worker, where the date is UTC.
			const entry = `## ${localTimeStamp(now)}\n\n${text.trim()}`
			return (await actions.journal({ date: localDateStamp(now), text: entry })).path
		})
		if (kept === null) return
		setStatus(`Kept in ${displayPath(kept.path)}${kept.removed ? '' : ` ${COPY_STAYED}`}`)
		void refresh()
	}, [promoteScratch, actions, refresh])

	// ⌘S on a note means what it means everywhere else — land it now — and never anything
	// destructive, so the reflex is safe wherever it is pressed. (Autosave has usually done it
	// already; being told so is the point.)
	const saveNow = useCallback(async () => {
		if (await settle()) setStatus('Saved')
	}, [settle])

	// Back to the scratch. `newNote` is what makes the reducer — and the agent — say the user
	// is on it; the note buffer settles on the way out. A navigation, so it dismisses the
	// palette and drops the half-typed name with it, exactly as opening a note does.
	const showScratch = useCallback(async () => {
		if (openPath !== null) {
			if (!(await settle())) return
			await actions.newNote({})
		}
		local.send({ type: 'shown' })
		// Deferred a frame, because the textarea is still showing the note it held.
		requestAnimationFrame(() => focusEditor('end'))
	}, [openPath, settle, actions, local, focusEditor])

	// Where the name field lands, and whether it landed. Three answers, not two, because a
	// name can fail in two unrelated ways:
	//
	//   • REFUSED — the name itself is unusable (illegal, or taken). Nothing was attempted, so
	//     the draft is a mistake to fix: Enter keeps it in the field with the reason under it,
	//     while a blur reverts (fighting a click for focus is worse than dropping a name that
	//     was never applied) and says so in the status line.
	//   • DID NOT LAND — the name is fine and the volume would not cooperate (a pending body
	//     save that will not settle, a rename that threw). The draft is then the only record of
	//     what the user wanted, so it STAYS — the same rule the buffer machine keeps for bytes:
	//     a write that did not land leaves what it was carrying exactly where it was. The
	//     status line carries the volume's own words; the field is not marked invalid, because
	//     nothing is wrong with the name.
	//
	// So the draft is cleared only once the rename (or the recreation) is really on disk.
	const commitTitle = useCallback(
		async (raw: string, keep: boolean): Promise<{ ok: boolean; problem?: string }> => {
			const held = buf.snapshot().path
			const name = raw.trim()
			// A name that cannot be used. Enter keeps the draft in the field with the reason under
			// it — that is where the user is, and it is what they are about to fix; a blur reverts
			// and says so in the status line, because fighting a click for focus is worse than
			// dropping a name that was never applied.
			const refuse = (why: string) => {
				if (keep) return { ok: false, problem: why }
				setStatus(why)
				return { ok: true }
			}
			// Cleared, or unchanged: the field goes back to showing what is on disk. Neither is
			// an error — emptying the field is not a request for a nameless note, there is no
			// such thing.
			if (name === '' || name === noteName) return { ok: true }
			// Judged before anything is derived from it: a name with a `/` in it that happens to
			// sanitize back to the note's current one must still be refused, not quietly accepted
			// as a no-op.
			const illegal = illegalName(name)
			if (illegal) return refuse(illegal)
			const clean = sanitizeName(name)
			// The destination the reducer would compute, so the questions below are asked about the
			// path the write will actually take — including the extension a `.txt` note keeps.
			const target =
				held !== null
					? renameTarget(held, joinPath(parentDir(held), clean), true)
					: joinPath(dirRef.current, `${clean}${NOTE_EXT}`)
			// A tidy that lands where the note already is: `Kyoto  trip` collapses to `Kyoto trip`,
			// which is neither a rename nor a clash with itself. Asked of the TARGET, because the
			// collapse is exactly what makes it differ from the typed name checked above.
			if (target === held) return { ok: true }
			// Advisory, and knowingly so: it reads a listing, which is a snapshot, so `claimPath`
			// in the reducer stays the authority and still numbers rather than overwrites. What
			// this buys is the common case — telling someone the name is taken while they are
			// still in the field, instead of moving their note to “Kyoto 2” behind their back. A
			// name taken in the instant between here and the write is reported by `moveNote`.
			if (entries.some((entry) => entry.path === target))
				return refuse(`“${clean}” already exists here`)
			// A note that exists is RENAMED — through the same `rename` the tree and the agent
			// use, so the extension rule and the no-overwrite rule cannot disagree. With no note,
			// there are two ways to be nameless and they are opposites: the SCRATCH is words nobody
			// has filed, so naming it FILES them (a create, and the words leave the scratch); a
			// buffer whose note was deleted under it is words that were already filed, so naming
			// them only says where they should land again and the settle is what lands them.
			// `nameRef` is set BEFORE that settle (it is where the create reads the name) and stays
			// set if it fails, so the retry uses the name the user chose.
			// `moveNote` answers with the path, which is more than this needs: a note deduped to
			// `Kyoto 2` HAS been renamed, and the field will show that name because it reads it
			// from the buffer. Only "it did not move at all" keeps the draft.
			if (held !== null) return { ok: (await moveNote(held, target)) !== null }
			if (onScratch) {
				const kept = await promoteScratch((text) => createIn(clean, text, dirRef.current))
				if (kept !== null) {
					// Two things can be worth saying, and the copy is the actionable one. The advisory
					// above reads a listing that may be empty (nothing has asked for one yet) or stale,
					// and `claimPath` numbers rather than overwrites — so the name chosen at the moment of
					// filing can still be taken. Say where the words actually went; the same thing
					// `moveNote` says about a deduped rename.
					if (!kept.removed) setStatus(`Kept as “${displayPath(kept.path)}” ${COPY_STAYED}`)
					else if (noteTitle(kept.path) !== clean)
						setStatus(
							`A note called “${clean}” already existed — kept as “${displayPath(kept.path)}”`
						)
					// `create` opens the note too, so if the editor has moved on already, leave it.
					if (buf.snapshot().path === null) {
						local.send({ type: 'followed', from: ON_SCRATCH, to: kept.path })
						await actions.open({ path: kept.path })
					}
					if (listing) void refresh()
				}
				return { ok: kept !== null }
			}
			nameRef.current = clean
			return { ok: await settle() }
		},
		[
			buf,
			noteName,
			entries,
			local,
			moveNote,
			settle,
			onScratch,
			promoteScratch,
			createIn,
			actions,
			listing,
			refresh
		]
	)

	// The menu is already closed by the time this runs, so a failure has nowhere to appear
	// but the status line — and "the name is taken by a note" is a thing users do.
	const createFolder = useCallback(
		async (path: string): Promise<boolean> => {
			try {
				await actions.mkdir({ path })
				return true
			} catch (failure) {
				setStatus(
					`Could not create ${displayPath(path)} — ${failure instanceof Error ? failure.message : String(failure)}`
				)
				return false
			}
		},
		[actions]
	)

	const moveToFolder = useCallback(
		async (from: string, { path: dir, create }: Destination): Promise<boolean> => {
			if (create && !(await createFolder(dir))) return false
			const filename = from.slice(from.lastIndexOf('/') + 1)
			return (await moveNote(from, joinPath(dir, filename))) !== null
		},
		[createFolder, moveNote]
	)

	const removeNote = useCallback(
		async (path: string) => {
			// Deleting the open note DISCARDS its buffer — settling it would write the note
			// straight back, and the machine also cancels a read in flight for it. Discarded
			// BEFORE the delete for that reason, and put back if the delete does not happen:
			// a failed remove must not cost the user the note *and* their unsaved edits. The
			// machine hands back the way in, so deleting a DIFFERENT note cannot restore over
			// the one being edited.
			const undiscard = buf.discard(path)
			try {
				await actions.remove({ path })
			} catch (failure) {
				undiscard?.()
				setStatus(
					`Could not delete ${displayPath(path)} — ${failure instanceof Error ? failure.message : String(failure)}`
				)
				return
			}
			local.send({ type: 'row', row: 0 })
			// The editor just went inert (the note it held is gone), so put the user where a note
			// begins rather than in a field that cannot be typed into.
			if (undiscard) focusSearch()
			void refresh()
		},
		[actions, buf, local, focusSearch, refresh]
	)

	// Import a drop: unzip + plan in the GUI, write in chunks through the reducer
	// (DESIGN.md §10). The vault's contents MERGE into the knowledge base root — no
	// wrapper folder — and a name that is already taken lands beside it as `… 2`.
	const importDrop = useCallback(
		async (files: File[]) => {
			if (files.length === 0) return
			// Progress lives OUTSIDE the try: an import writes as it goes, so a failure
			// half way through is a partial import, not a failed one, and saying "failed"
			// hides notes that are already on disk (and that a retry would number as
			// duplicates, since an import never overwrites).
			let written = 0
			let renamed = 0
			let failed = 0
			let total = 0
			try {
				setStatus('Reading…')
				const plan = await planDrop(files)
				if (plan.skipped > 0) console.info('[notes] import skipped', plan.skipped, plan.examples)
				if (plan.files.length === 0) {
					// `stopped` with nothing kept means we gave up walking, not that the drop
					// held no notes — say which, or the user retries the same archive forever.
					setStatus(
						plan.stopped
							? `Nothing imported — gave up after ${plan.members} entries, none of them notes`
							: `Nothing to import — no .md or .txt files (${plan.skipped} skipped)`
					)
					return
				}
				total = plan.files.length
				for (let at = 0; at < total; at += IMPORT_CHUNK) {
					const result = await actions.importNotes({
						files: plan.files.slice(at, at + IMPORT_CHUNK)
					})
					written += result.written
					renamed += result.renamed
					failed += result.failed
					setStatus(`Importing… ${written}/${total}`)
				}
				const extra = [
					`${plan.folders} folder${plan.folders === 1 ? '' : 's'}`,
					...(plan.skipped > 0 ? [`${plan.skipped} skipped`] : []),
					...(renamed > 0 ? [`${renamed} renamed to avoid a clash`] : []),
					...(failed > 0 ? [`${failed} could not be written`] : [])
				]
				setStatus(
					`${plan.stopped ? 'Partly imported' : 'Imported'} ${written} note${written === 1 ? '' : 's'} from ${plan.name} (${extra.join(', ')}${plan.stopped ? ' — too large, the rest was left out' : ''})`
				)
				local.send({ type: 'showList' })
				void refresh()
			} catch (error) {
				const why = error instanceof Error ? error.message : String(error)
				setStatus(
					written > 0
						? `Imported ${written} of ${total} notes, then stopped: ${why}`
						: `Import failed: ${why}`
				)
				if (written > 0) void refresh()
			}
		},
		[actions, local, refresh]
	)

	// The report is a notice, not state — it clears itself.
	useEffect(() => {
		if (status === null || status.startsWith('Importing') || status === 'Reading…') return
		const id = setTimeout(() => setStatus(null), STATUS_MS)
		return () => clearTimeout(id)
	}, [status])

	// The splitter: drag (or arrow-key) the pane's width. Pointer capture keeps the
	// drag alive over the editor and the tree's shadow root; the width is a
	// GUI-local preference, like the pane toggle itself.
	const onSplitterDown = (e: React.PointerEvent<HTMLDivElement>) => {
		e.preventDefault()
		e.currentTarget.setPointerCapture(e.pointerId)
		setDragging(true)
	}
	const onSplitterMove = (e: React.PointerEvent<HTMLDivElement>) => {
		if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
		const left = rootRef.current?.getBoundingClientRect().left ?? 0
		setListWidth(clampWidth(e.clientX - left))
	}
	const onSplitterUp = (e: React.PointerEvent<HTMLDivElement>) => {
		e.currentTarget.releasePointerCapture(e.pointerId)
		setDragging(false)
		writePref(WIDTH_PREF_KEY, String(listWidth))
	}
	const onSplitterKey = (e: React.KeyboardEvent) => {
		const step = e.key === 'ArrowLeft' ? -16 : e.key === 'ArrowRight' ? 16 : 0
		if (step === 0) return
		e.preventDefault()
		const next = clampWidth(listWidth + step)
		setListWidth(next)
		writePref(WIDTH_PREF_KEY, String(next))
	}

	// Webview flush gotcha (DESIGN.md §4): the window can tear down before a save
	// lands. Best-effort flush as the page hides; the host's windowShouldClose path
	// awaits the real final flush.
	// Both listeners come off again: an anonymous one cannot, so it outlived every remount
	// inside the shared shell document and a later page hide would settle a buffer from a
	// dead instance over what the live one had written.
	useEffect(() => {
		const onHide = () => {
			void settle()
			void settleScratch()
		}
		// A tab switch is not a teardown, so that one flushes only when actually hidden.
		const onVisibility = () => {
			if (document.visibilityState === 'hidden') onHide()
		}
		window.addEventListener('pagehide', onHide)
		document.addEventListener('visibilitychange', onVisibility)
		return () => {
			window.removeEventListener('pagehide', onHide)
			document.removeEventListener('visibilitychange', onVisibility)
		}
	}, [settle, settleScratch])

	const matches = useMemo(() => matchNotes(notes, query.trim()), [notes, query])
	const shown: Shown = {
		window: view,
		openPath,
		name: onScratch ? null : noteName,
		path: buffer.path,
		conflict: buffer.conflict,
		scratch: { text: scratch.text, ready: scratchState === 'ready' },
		entries,
		matches,
		status,
		mac: isMac,
		now: Date.now()
	}

	// The highlight is the only thing that says where Return will go, so arrowing past the
	// bottom of the dropdown brings the list with it. Owed only when the highlight lands on
	// another row, and `nearest` scrolls only if that row is out of sight.
	const { active } = found(shown)
	const landed = view.searching ? (matches[active]?.path ?? 'create') : null
	// biome-ignore lint/correctness/useExhaustiveDependencies: a list that opens again has the same highlight on a new row.
	useLayoutEffect(() => {
		if (landed === null) return
		rootRef.current
			?.querySelector('[data-name="result"][data-tone="accent"]')
			?.scrollIntoView({ block: 'nearest' })
	}, [landed, listOpen, dropOpen])

	// Anywhere else the pointer goes down closes the folder picker.
	const picking = view.picker !== null
	useEffect(() => {
		if (!picking) return
		const outside = (event: PointerEvent) => {
			if (!control('move')?.contains(event.target as Node))
				local.send({ type: 'closePicker', refocus: false })
		}
		document.addEventListener('pointerdown', outside)
		return () => document.removeEventListener('pointerdown', outside)
	}, [picking, control, local])

	// The pointer enters a row once, however many of its parts it crosses.
	const onPointer = (e: React.MouseEvent) => {
		const row = (e.target as Element).closest<HTMLElement>('[data-view="button"]')
		if (!row || (e.relatedTarget instanceof Node && row.contains(e.relatedTarget))) return
		const message = hover(shown, row.dataset.name, row.dataset.key)
		if (message) local.send(message)
	}

	const nameIt = async (name: string, keep: boolean) => {
		const from = document.activeElement
		let answer: { ok: boolean; problem?: string } = { ok: false }
		try {
			answer = await commitTitle(name, keep)
		} finally {
			// A field that is gone leaves the focus on the body, which is no place to be. One that
			// is still there may by now belong to another note, and then it has no draft.
			const now = document.activeElement
			const waiting = now === from && local.state.draft !== null
			const refocus = keep && (waiting || now === document.body)
			local.send({ type: 'named', ...answer, refocus })
		}
	}
	const moveIt = async (path: string, to: Destination) => {
		let ok = false
		try {
			ok = await moveToFolder(path, to)
		} finally {
			local.send({ type: 'moved', ok })
		}
	}

	run.current = (effect) => {
		switch (effect.type) {
			case 'open':
				return void openNote(effect.path)
			case 'create':
				return void createNote(effect.title, effect.dir ?? createDir())
			case 'mkdir':
				return void createFolder(effect.path)
			case 'rename':
				return void moveNote(effect.from, effect.to)
			case 'remove':
				return void removeNote(effect.path)
			case 'scratch':
				return void showScratch()
			case 'journal':
				return void keepInJournal()
			case 'keepMine':
				return void overwrite()
			case 'useFile':
				return void revert()
			case 'refresh':
				return void refresh()
			case 'listToggled':
				writePref(LIST_PREF_KEY, effect.open ? '1' : '0')
				// The search field remounts across the bar/pane move, dropping focus —
				// land it on the editor so root-scoped shortcuts keep working.
				return focusEditor()
			case 'edit':
				return focusEditor(effect.caret)
			case 'focus':
				// It may only appear with the next render.
				return void requestAnimationFrame(() => control(effect.name)?.focus())
			case 'name':
				return void nameIt(effect.name, effect.keep)
			case 'move':
				return void moveIt(effect.path, effect.to)
		}
	}

	// Shortcuts are scoped to the app root, not `window` — app windows share the
	// shell's document (no iframe), so a window listener would fire even when
	// another window has focus, and ⌘K must stay the shell omnibar's (DESIGN.md
	// §5). ⌘O and ⌘N are the SAME shortcut now: both mean "go to the field where a
	// note is found or named". ⌘O is the one that works everywhere — browsers reserve
	// ⌘N for a new window and never deliver it — and ⌘N costs two characters to keep
	// for the hosts that do (desktop webview).
	//
	// ⌘S is "keep this", and ⌘J is "jot" — back to the scratch. Both are DELIVERED to the
	// page and cancellable, unlike ⌘N: ⌘S's browser default (save the page) is suppressed by
	// `preventDefault`, and the desktop shell binds only ⌘W/⌘Q natively, so nothing upstream
	// swallows either. Digits were the obvious choice for "go to the scratch" and are
	// unusable: ⌘1–9 switches browser tabs and cannot be prevented.
	const onRootKey = (e: React.KeyboardEvent) => {
		if (e.defaultPrevented || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
		if ((e.metaKey || e.ctrlKey) && (e.key === 'o' || e.key === 'n')) {
			e.preventDefault()
			focusSearch()
		} else if ((e.metaKey || e.ctrlKey) && e.key === 's') {
			e.preventDefault()
			if (!onScratch) void saveNow()
			// A name already typed can be taken even while the scratch cannot be edited.
			else if (editable || local.state.draft) local.send({ type: 'keep' })
		} else if ((e.metaKey || e.ctrlKey) && e.key === 'j') {
			e.preventDefault()
			void showScratch()
		} else if (e.key === 'Escape' && e.target === editorRef.current) {
			// The nvAlt loop: Esc hops editor → search; Esc in the field hops back.
			e.preventDefault()
			focusSearch()
		}
	}

	const surface = ({ name }: Surface) => {
		switch (name) {
			case 'editor':
				return (
					<textarea
						ref={editorRef}
						className="notes-editor"
						// Inert only while the scratch's text is still on its way from disk (or never
						// arrived): keystrokes typed over an unfinished read would be saved on top of the
						// words being read. A note, and words orphaned by a delete, are always editable.
						readOnly={!editable}
						placeholder={
							onScratch
								? `Scratch — type anything. ${isMac ? '⌘S' : 'Ctrl+S'} to keep it as a note.`
								: 'Start typing…'
						}
						// One textarea, whichever buffer is live: they are never both on screen, and the
						// focus/selection the promote gesture reads is the same element's either way.
						value={onScratch ? scratch.text : buffer.text}
						onChange={(e) => (onScratch ? scratchBuf : buf).type(e.target.value)}
						onBlur={() => void (onScratch ? settleScratch() : settle())}
						// Clicking into the editor dismisses an open dropdown (there's no backdrop).
						onMouseDown={() => {
							if (dropOpen) local.send({ type: 'closeDrop' })
						}}
					/>
				)
			case 'tree':
				return (
					<NotesTree
						entries={entries}
						openPath={openPath}
						query={query}
						onOpen={(path) => void openNote(path)}
						onSelectDir={(dir) => {
							selectedDirRef.current = dir
						}}
						onRename={moveNote}
						onCommand={(command) => local.send({ type: 'call', command })}
					/>
				)
			case 'splitter':
				// An <hr> IS the separator element; focusable + arrow keys make it a splitter widget.
				return (
					<hr
						className="notes-splitter"
						aria-orientation="vertical"
						aria-label="Resize the note list"
						aria-valuenow={listWidth}
						aria-valuemin={WIDTH_MIN}
						aria-valuemax={WIDTH_MAX}
						tabIndex={0}
						onPointerDown={onSplitterDown}
						onPointerMove={onSplitterMove}
						onPointerUp={onSplitterUp}
						onKeyDown={onSplitterKey}
						onDoubleClick={() => {
							setListWidth(WIDTH_DEFAULT)
							writePref(WIDTH_PREF_KEY, String(WIDTH_DEFAULT))
						}}
					/>
				)
			case 'move-icon':
				return <MoveIcon />
		}
	}

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: the root relays app shortcuts (⌘O/⌘N/⌘S/⌘J/Esc) and hover from its children and accepts dropped files; tabIndex -1 keeps it out of the tab order.
		// biome-ignore lint/a11y/useKeyWithMouseEvents: hover only moves the highlight, which the search field's arrow keys do too.
		<div
			className="notes"
			ref={rootRef}
			style={{ '--list-width': `${listWidth}px` } as CSSProperties}
			onKeyDown={onRootKey}
			onMouseOver={onPointer}
			tabIndex={-1}
			data-dragging={dragging || undefined}
			data-file-drop={fileDrop || undefined}
			// A dropped file is an import, accepted wherever it lands — pane, editor or
			// bar. Internal row drags carry `text/plain`, not `Files`, so the tree's own
			// move-drop never reaches here (DESIGN.md §10).
			onDragOver={(e) => {
				if (!Array.from(e.dataTransfer.types).includes('Files')) return
				e.preventDefault()
				e.dataTransfer.dropEffect = 'copy'
				setFileDrop(true)
			}}
			onDragLeave={(e) => {
				if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)))
					setFileDrop(false)
			}}
			onDrop={(e) => {
				if (!Array.from(e.dataTransfer.types).includes('Files')) return
				e.preventDefault()
				setFileDrop(false)
				void importDrop(Array.from(e.dataTransfer.files))
			}}
		>
			<View node={screen(shown)} send={local.send} surface={surface} />
		</div>
	)
}

function MoveIcon() {
	return (
		<svg viewBox="0 0 20 20" width="16" height="16" fill="none" aria-hidden="true">
			<path
				d="M2.75 5.5A1.75 1.75 0 0 1 4.5 3.75h3l1.5 1.5h6.5a1.75 1.75 0 0 1 1.75 1.75v7.5a1.75 1.75 0 0 1-1.75 1.75h-11a1.75 1.75 0 0 1-1.75-1.75z"
				stroke="currentColor"
				strokeWidth="1.4"
				strokeLinejoin="round"
			/>
			<path
				d="m9.25 9.25 2 2m0 0-2 2m2-2H6.75"
				stroke="currentColor"
				strokeWidth="1.4"
				strokeLinecap="round"
				strokeLinejoin="round"
			/>
		</svg>
	)
}

export const gui = defineReactGUI<NotesApp>(({ state, client }) => (
	<StrictMode>
		<Notes state={state ?? initialState} actions={client} />
	</StrictMode>
))
