import { BACKGROUND_CONTEXT, type Context, withCancel } from '@earendil-works/chord/context'
import {
	CompactionTask,
	ConversationBusy,
	type ConversationId,
	type Cursor,
	createRegistry,
	defineExtension,
	defineTool,
	type EntryId,
	Harness,
	hook,
	InboxDoc,
	LiveDoc,
	type Submission,
	type SubmissionRecord,
	type ToolRegistration,
	ToolTask,
	type Tx
} from '@earendil-works/pi-durable'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import { SqliteStorage } from '@earendil-works/pi-durable/storage/sqlite'
import {
	createBashTool,
	createEditTool,
	createReadTool,
	createWriteTool
} from '@earendil-works/pi-durable/tools'
import { tokenCount } from './budget.ts'
import {
	armConsolidation,
	type ConsolidationState,
	consolidationFrom,
	consolidationTask
} from './consolidation.ts'
import { volumeEnv } from './env.ts'
import { classifyFailure } from './failure.ts'
import { memoryTools } from './memory-tools.ts'
import { createMirror, writeShellRecord } from './mirror.ts'
import { createNotes } from './notes.ts'
import {
	observation,
	observationPolicy,
	observedOf,
	READ_SOURCE,
	readSource,
	STAY_SILENT,
	silentRound,
	staySilent
} from './observe.ts'
import { layout } from './paths.ts'
import {
	type Carried,
	currentGeneration,
	dropOtherGenerations,
	liveBytes,
	prefixOf,
	type Request,
	recalledRequest,
	rememberRequests,
	useGeneration
} from './rotation.ts'
import { ghostSections } from './sections.ts'
import { DEFAULT_TIMEZONE, sessionDay } from './timezone.ts'
import { ASK, createTranscript, type Loaded, OBSERVE, text } from './transcript.ts'
import { transcriptTool } from './transcript-tool.ts'
import type {
	Ghost,
	GhostDeps,
	GhostSettings,
	GhostStatus,
	Observed,
	Settled,
	StateDatabase,
	Tool,
	TranscriptEvent
} from './types.ts'

const context = BACKGROUND_CONTEXT

/** The memo of a compaction's note, so a compaction rerun after a crash appends the same one. */
const NOTE_MEMO = 'ghost.note'
/** The entry kind that marks a reset's note as taken; the model never sees it. */
const NOTED = 'ghost.noted'
/** The hour a day starts at when the settings name none. */
const DAY_BOUNDARY = 4

/**
 * State above this many bytes moves to a fresh generation at the next check: at open, after
 * each ask and after each night's consolidation. A measured ask with two tool rounds stores
 * about 10 KB.
 */
const ROTATE_BYTES = 64 * 1024 * 1024

/** Open the ghost on `deps.state`, resuming whatever the last process left unfinished. */
export function openGhost(deps: GhostDeps): Promise<Ghost> {
	return openRotating(deps, ROTATE_BYTES)
}

/**
 * The ghost over generations of its state, rotating to a fresh one once the state holds more
 * than `maxBytes`. A rotation takes the old generation's notes, then starts afresh in a new
 * one, as a new session would; calls made meanwhile wait for it, and watchers get the new
 * generation's snapshot.
 */
export async function openRotating(deps: GhostDeps, maxBytes: number): Promise<Ghost> {
	const db = deps.state
	let generation = 0
	// What the last rotation carried over: the next night's start day, and recent asks.
	let carried: Carried = {}
	let current!: Generation
	let opened = false
	const listeners = new Set<(event: TranscriptEvent) => void>()
	let unwatch = () => {}
	// Calls running on the current generation, which a rotation waits for.
	const calls = new Set<Promise<unknown>>()
	let rotating: Promise<void> | undefined
	// Whether the state outgrew its bound, so the pending rotation waits for the calls running now.
	let due: Promise<boolean> | undefined
	// Between closing the old generation and opening the new one.
	let switching = false
	// Why there is no generation to call: a rotation failed after closing the old one.
	let broken: unknown
	let closed = false
	const openGeneration = () =>
		openOn(deps, {
			state: unclosable(db),
			prefix: prefixOf(generation),
			from: carried.from,
			idsBefore: carried.idsBefore ?? 0,
			afterRun: check
		})
	try {
		const named = new Set<string>()
		for (const { name } of deps.tools ?? []) {
			if (named.has(name)) throw new Error(`two shell tools are named \`${name}\``)
			if (name === STAY_SILENT || name === READ_SOURCE)
				throw new Error(`\`${name}\` is the ghost's own; no shell tool replaces it`)
			named.add(name)
		}
		const boundary = deps.settings?.dayBoundary
		if (
			typeof boundary === 'number' &&
			!(Number.isInteger(boundary) && boundary >= 0 && boundary < 24)
		)
			throw new Error(`dayBoundary is an hour from 0 to 23, or false, not ${boundary}`)
		const stored = await currentGeneration(db)
		generation = stored.generation
		carried = stored.carried
		// What a rotation the process died in left of the old generation.
		await dropOtherGenerations(db, generation)
		current = await openGeneration()
	} catch (error) {
		await db.close()
		throw error
	}
	const forward = (event: TranscriptEvent) => {
		for (const listener of listeners) {
			try {
				listener(event)
			} catch {
				listeners.delete(listener)
			}
		}
	}
	unwatch = current.watch(forward)
	opened = true
	check()

	/** Rotate when the state has grown past `maxBytes`; a failure before the switch leaves it for the next check. */
	function check(): void {
		// A night that ends while the first generation opens is checked once it is open.
		if (!opened || rotating !== undefined || closed) return
		const over = liveBytes(db).then((bytes) => bytes > maxBytes)
		due = over.catch(() => false)
		rotating = over
			.then((over) => (over ? rotate() : undefined))
			.catch(() => {})
			.finally(() => {
				rotating = undefined
				due = undefined
			})
	}

	async function rotate(): Promise<void> {
		await Promise.allSettled(calls)
		if (closed) return
		// A note that fails keeps this generation, so its context is there for the next try.
		const { requests, ...next } = await current.retire()
		if (closed) return
		// The outcomes go to the ledger first, so a retry during the switch, and every one after,
		// finds its own; a close waits for both.
		await switchTo(next, requests)
	}

	async function switchTo(next: Carried, requests: readonly Request[]): Promise<void> {
		switching = true
		try {
			// A ledger that fails keeps this generation, and the rotation for the next check.
			await rememberRequests(db, requests, REQUESTS_KEPT)
		} catch (error) {
			switching = false
			throw error
		}
		unwatch()
		try {
			await current.close()
			generation += 1
			carried = next
			await useGeneration(db, generation, carried)
			current = await openGeneration()
			unwatch = current.watch(forward)
		} catch (error) {
			broken = error
		} finally {
			switching = false
		}
	}

	async function call<T>(run: (ghost: Generation) => Promise<T>): Promise<T> {
		while (rotating !== undefined) await rotating
		if (broken !== undefined) throw broken
		const running = run(current)
		calls.add(running)
		try {
			return await running
		} finally {
			calls.delete(running)
		}
	}

	/**
	 * How the request `id`, an input of `kind`, settled in a retired generation, whose state is
	 * gone; undefined when it was never there. Rejects when it was another kind of input.
	 */
	async function recalled<T>(id: string, kind: string): Promise<T | undefined> {
		const request = await recalledRequest(db, id)
		if (request === undefined) return undefined
		if (request.kind !== kind) throw named(id, kind)
		return request.outcome as T
	}

	/**
	 * Whether `id` names an input of this or a retired generation. Read again past a switch, which
	 * moves the inputs from the one store to the other.
	 */
	async function known(id: string): Promise<boolean> {
		for (;;) {
			const at = generation
			if ((await recalledRequest(db, id)) !== undefined) return true
			if (switching) {
				await rotating
				continue
			}
			const knows = await current.knows(id).catch(() => false)
			if (knows) return true
			if (generation === at && !switching) return false
		}
	}

	// The asks and observations under way, by request id, so a retry joins its own.
	const underWay = new Map<string, { kind: string; outcome: Promise<unknown> }>()

	/**
	 * The outcome of `run`, the input of `kind` with request `id`; while it is under way, a retry
	 * gets the same one. Rejects when `id` is under way as another kind of input.
	 */
	function once<T>(id: string, kind: string, run: () => Promise<T>): Promise<T> {
		const running = underWay.get(id)
		if (running !== undefined)
			return running.kind === kind
				? (running.outcome as Promise<T>)
				: Promise.reject(named(id, kind))
		const outcome = Promise.resolve()
			.then(run)
			.finally(() => {
				underWay.delete(id)
			})
		underWay.set(id, { kind, outcome })
		return outcome
	}

	return {
		// Checked after every ask too, so a shell that never consolidates stays bounded.
		async ask(text, opts) {
			return once(opts.id, ASK, () =>
				call(
					async (ghost) => (await recalled<Settled>(opts.id, ASK)) ?? ghost.ask(text, opts)
				).finally(() => {
					check()
				})
			)
		},
		async observe(batch, opts) {
			return once(opts.id, OBSERVE, async () => {
				// A rotation waits for the turn running now: a new observation is turned away, not
				// held for it, while a retry waits for its own.
				if ((await due) && !(await known(opts.id))) return { id: opts.id, status: 'busy' }
				const observed = await call(
					async (ghost) =>
						(await recalled<Observed>(opts.id, OBSERVE)) ?? ghost.observe(batch, opts)
				)
				// Turned away, it added nothing; a rotation now would hold up the very turn it waited on.
				if (observed.status !== 'busy') check()
				return observed
			})
		},
		// Not held back by a rotation, which waits for the very calls an abort ends.
		abort: () => current.abort(),
		newSession: (handoff) => call((ghost) => ghost.newSession(handoff)),
		watch(listener) {
			current.watch(listener)()
			listeners.add(listener)
			return () => listeners.delete(listener)
		},
		async close() {
			closed = true
			// A rotation still waiting stops here; one switching generations closes the new one.
			if (switching) await rotating
			listeners.clear()
			unwatch()
			if (broken === undefined) await current.close()
			await db.close()
		}
	}
}

/** `db` for one generation's storage, which closes it when the database outlives it. */
function unclosable(db: StateDatabase): StateDatabase {
	return {
		exec: (sql) => db.exec(sql),
		runCounted: (sql, ...params) => db.runCounted(sql, ...params),
		run: (sql, ...params) => db.run(sql, ...params),
		get: (sql, ...params) => db.get(sql, ...params),
		all: (sql, ...params) => db.all(sql, ...params),
		transaction: (fn) => db.transaction(fn),
		close: async () => {}
	}
}

/** The ghost on one generation, and the last word on it before a rotation drops it. */
interface Generation extends Ghost {
	/**
	 * Take the notes this generation still owes the daily file: a reset's note left untaken,
	 * and the active context's. Waits for idle; rejects when a note fails. Returns what the
	 * next generation needs of it, and how its latest inputs settled.
	 */
	retire(): Promise<Carried & { requests: Request[] }>
	/** Whether `id` names an input of this generation. */
	knows(id: string): Promise<boolean>
}

interface GenerationOptions {
	state: StateDatabase
	prefix: string | undefined
	/** The day a consolidation task this generation creates starts at. */
	from: string | undefined
	/** Entry ids the generations before this one used, which the mirror's ids go on from. */
	idsBefore: number
	afterRun(): void
}

/** The ghost on one generation of its state. */
async function openOn(deps: GhostDeps, opts: GenerationOptions): Promise<Generation> {
	// A watch, status or memory-only conversation must not scan a checkout or
	// create a filesystem index. Open the workspace on its first file tool.
	let workspace: ReturnType<typeof volumeEnv> | undefined
	const opened = () => {
		workspace ??= volumeEnv(deps.volume, deps.deny)
		return workspace
	}
	const env: ReturnType<typeof volumeEnv> = {
		at: (cwd) => opened().at(cwd),
		read: (path, maxBytes) => opened().read(path, maxBytes),
		async close() {
			await workspace?.close()
		}
	}
	return open(deps, env, opts).catch(async (error) => {
		await env.close()
		throw error
	})
}

async function open(
	deps: GhostDeps,
	env: ReturnType<typeof volumeEnv>,
	opts: GenerationOptions
): Promise<Generation> {
	const model = deps.settings?.model
	const timeZone = deps.settings?.timeZone ?? DEFAULT_TIMEZONE
	const dayBoundary = deps.settings?.dayBoundary ?? DAY_BOUNDARY
	const paths = layout(deps.home)
	const volume = deps.home?.volume ?? deps.volume
	const notes = createNotes({
		volume,
		paths,
		models: deps.models,
		model,
		shellId: deps.shell.id,
		timeZone
	})
	// Set once the transcript exists; the task cannot run before the harness resumes.
	let consolidating: (state: ConsolidationState) => void = () => {}
	// Consolidation waiting for the conversation to go idle after an ask.
	const idleWaiters = new Set<() => void>()
	const consolidation = consolidationTask({
		withMemoryLock: deps.withMemoryLock,
		volume,
		paths,
		models: deps.models,
		model,
		timeZone,
		idle: (signal) =>
			new Promise((resolve, reject) => {
				const stop = () => {
					idleWaiters.delete(done)
					reject(signal.reason)
				}
				const done = () => {
					signal.removeEventListener('abort', stop)
					resolve()
				}
				if (signal.aborted) return reject(signal.reason)
				idleWaiters.add(done)
				signal.addEventListener('abort', stop, { once: true })
			}),
		onState: (state) => consolidating(state),
		afterRun: opts.afterRun
	})
	const registry = createRegistry()
	// The built-ins are defaults: a shell tool with one's name takes its place.
	const shellTools = deps.tools ?? []
	const builtIn = <T extends { name: string }>(tools: T[]) =>
		tools.filter((tool) => !shellTools.some(({ name }) => name === tool.name))
	const volumeTools = builtIn([
		createReadTool(),
		createWriteTool(),
		createEditTool(),
		createBashTool()
	])
	const ownTools = builtIn([
		transcriptTool(volume, paths, timeZone),
		...memoryTools(deps, paths, notes.append)
	])
	const capabilities = [...volumeTools, ...ownTools, ...shellTools].map((tool) => tool.name)
	const tools = [
		...volumeTools.map((tool) => inAskedCwd(tool, env.at)),
		...[...ownTools, ...shellTools].map(toPiTool),
		staySilent,
		// Its own reader, so a shell tool in place of `read` is no part of an observation.
		readSource(env.read, askedCwd)
	]
	// Providers serialize tools differently. Count just the declarations, including
	// shell overrides, without tokenizing their implementations or any results.
	const toolTokens = tokenCount(
		JSON.stringify(
			tools.map(({ name, description, parameters }) => ({ name, description, parameters }))
		)
	)
	const windowTokens = model && deps.models.getModel(model.provider, model.modelId)?.contextWindow
	let report: (usage: NonNullable<GhostStatus['context']>) => void = () => {}
	const prompt = ghostSections(
		{
			kb: !!deps.kb,
			volume,
			paths,
			shell: deps.shell,
			builtIns: [...volumeTools, ...ownTools].map((tool) => tool.name),
			machineTools: shellTools.map((tool) => tool.name),
			daily: dayBoundary !== false,
			timeZone
		},
		(sections) => {
			const injectedTokens = Object.values(sections).reduce((a, b) => a + b, toolTokens)
			report({
				model: model?.modelId,
				effort: deps.settings?.effort,
				sections,
				toolTokens,
				injectedTokens,
				...(windowTokens && windowTokens > 0
					? { windowTokens, percent: (100 * injectedTokens) / windowTokens }
					: {})
			})
		}
	)
	registry.install(
		defineExtension({
			name: 'ghost',
			tools,
			sections: prompt.sections,
			hooks: [
				// Every call, the shell's and nested ones too, passes the observation policy first.
				hook(ToolTask, { beforeTool: observationPolicy, afterTool: silentRound }),
				hook(CompactionTask, {
					// Notes on the entries about to be summarized, then pi's own summary goes ahead.
					async beforeCompact({ messages }, api, context) {
						try {
							const note =
								(await api.memo<string>(NOTE_MEMO, context)) ??
								(await api.memo(
									NOTE_MEMO,
									await notes.take(messages, context.abortSignal),
									context
								))
							await notes.append(note)
						} catch {
							// A lost note must not fail the compaction, and with it the turn waiting on it.
						}
						return undefined
					}
				})
			],
			tasks: [consolidation]
		})
	)
	const harness = await Harness.open(
		await SqliteStorage.open(opts.state, opts.prefix === undefined ? {} : { prefix: opts.prefix }),
		{
			models: deps.models,
			registry,
			settings: {
				compaction: compactionPolicy(deps.settings?.compaction),
				// Inputs queued behind a failed run go on, as after an answer, rather than wait for
				// another input that a rotation waiting on them would hold up.
				afterFailedRun: 'continue'
			}
		},
		context
	)
	const root = await harness.root(context)
	if (model !== undefined)
		await root.configure({ model, thinkingLevel: deps.settings?.effort ?? 'off' }, context)

	/** Whether the entries after `id` answer an observation: the newest input up to it is one. */
	async function observingThrough(id: EntryId): Promise<boolean> {
		if (id < 1) return false
		let cursor: Cursor | undefined
		do {
			const query = { maxEntryId: id, order: 'descending' as const }
			const page = await root.entries(query, 50, cursor, context)
			for (const entry of page.items)
				if (BOUNDARIES.includes(entry.kind)) return entry.kind === OBSERVE
			cursor = page.next
		} while (cursor !== undefined)
		return false
	}

	// The mirror reads pi's entries, not the stream, so it also has those a reset or compaction
	// hides; the stream only says when to look.
	const mirror = createMirror({
		volume,
		paths,
		shellId: deps.shell.id,
		timeZone,
		async *scan(after) {
			// The mirror's ids run on across generations; pi's start again in each.
			const { idsBefore } = opts
			const own = after === undefined || after < idsBefore ? undefined : after - idsBefore
			let cursor: Cursor | undefined
			do {
				const query = { minEntryId: own as EntryId | undefined, order: 'ascending' as const }
				const page = await root.entries(query, 50, cursor, context)
				for (const entry of page.items)
					if (own === undefined || entry.id > own)
						yield { ...entry, id: (entry.id + idsBefore) as EntryId }
				cursor = page.next
			} while (cursor !== undefined)
		},
		// An earlier generation's entries end where its run did.
		observingAfter: (after) =>
			after === undefined || after <= opts.idsBefore
				? Promise.resolve(false)
				: observingThrough((after - opts.idsBefore) as EntryId)
	})
	// The shell record is written at open and at each turn's start and end, one write at a time.
	let recording = Promise.resolve()
	const record = () => {
		recording = recording
			.then(() => writeShellRecord(volume, paths, deps.shell, capabilities))
			.catch(() => {})
		return recording
	}
	await record()

	// One pi stream feeds every watcher; each starts from the transcript's current snapshot.
	// Before resume, seed the whole active context. The watch only holds a recent window.
	const stream = await root.watch(context)
	const loadAt = async (at?: EntryId): Promise<Loaded> => {
		const records = (await root.context(context, { at })).entries
		const first = records.find((record) => record.head === undefined)?.id
		const observing = first !== undefined && (await observingThrough((first - 1) as EntryId))
		return { records, observing }
	}
	const transcript = createTranscript(await loadAt(), stream.value, loadAt)
	const listeners = new Set<(event: TranscriptEvent) => void>()
	let busy = transcript.current().status.busy
	const emit = (events: TranscriptEvent[]) => {
		for (const event of events)
			for (const listener of listeners) {
				// A throw from pi's listener would end the stream for every watcher; drop just this one.
				try {
					listener(event)
				} catch {
					listeners.delete(listener)
				}
			}
	}
	report = (usage) => emit(transcript.measured(usage))
	await prompt.preview()
	stream.start(async (call) => {
		if (call.kind !== 'value') return
		const changes = await transcript.apply(call.value)
		for (const event of changes) {
			if (event.type === 'entry' || event.type === 'snapshot') void mirror.sync()
			const status = event.type === 'status' || event.type === 'snapshot' ? event.status : undefined
			if (status !== undefined && status.busy !== busy) {
				busy = status.busy
				void record()
			}
		}
		emit(changes)
	})
	transcript.consolidating(
		await armConsolidation(
			harness,
			root,
			consolidation,
			{ on: deps.settings?.consolidate !== false, timeZone, from: opts.from },
			context
		)
	)
	consolidating = (state) => emit(transcript.consolidating(state))
	harness.resume()
	void mirror.sync()

	// Note work runs one at a time under the ghost's lifetime; `close` cancels and awaits it.
	// It starts with a reset whose note a process that died first left untaken.
	const alive = withCancel(context)
	let noting = noteNewestReset(alive.context).catch(() => {})
	// Admissions run one at a time, so two asks that open a day start one session, not two.
	let admitting: Promise<unknown> = Promise.resolve()
	// The request ids of the admissions waiting or under way.
	const admissions: string[] = []

	/** Start a new context, with `handoff` as its first message when given, and note the old one. */
	async function renew(handoff?: string): Promise<void> {
		await noting
		await root.reset(handoff, context)
		// Best effort, as before a compaction: the new session is already open, and a note
		// that failed is taken again at the next open.
		noting = noting.then(() => noteNewestReset(alive.context).catch(() => {}))
		await noting
		await prompt.preview()
	}

	/** Start a new session when the context began on an earlier day than the one now. */
	async function renewDay(): Promise<void> {
		if (dayBoundary === false) return
		const { messages } = await root.context(context)
		// The oldest message, not the first: pi leads with the system message, which a
		// compaction writes anew, later than the history it keeps.
		const began = Math.min(...messages.map((message) => message.timestamp))
		if (began === Number.POSITIVE_INFINITY) return
		const day = (at: Date) => sessionDay(at, timeZone, dayBoundary)
		if (day(new Date(began)) < day(new Date())) await renew()
	}

	/**
	 * Run `admission` once those before it are done. Every input is admitted this way, from its
	 * retry check through a new day's reset to pi's admission, so no input slips between an
	 * observation finding the ghost idle and its reset: that would end the turn it started.
	 */
	function exclusive<T>(id: string, admission: () => Promise<T>): Promise<T> {
		admissions.push(id)
		const next = admitting.then(admission).finally(() => {
			admissions.splice(admissions.indexOf(id), 1)
		})
		admitting = next.catch(() => {})
		return next
	}

	/**
	 * The request `id` names an input already, of `kind`; else whether the ghost is busy: a turn
	 * running or queued, or another request's input on its way in. One of its own is a retry.
	 */
	async function standing(id: string): Promise<{ known?: string; busy: boolean }> {
		const read = await root.commit(
			async (tx) => ({ known: await requested(tx, root.id, id), busy: await occupied(tx) }),
			context
		)
		return { ...read, busy: read.busy || admissions.some((other) => other !== id) }
	}

	/**
	 * Note the context the newest reset hid, unless a marker after it says that is done. Waits
	 * for idle first, since a reset waits for the running turn and is placed after it.
	 */
	async function noteNewestReset(context: Context): Promise<void> {
		await root.waitForIdle(context)
		let reset: EntryId | undefined
		let last: EntryId | undefined
		let cursor: Cursor | undefined
		do {
			const page = await root.entries({}, 50, cursor, context)
			for (const entry of page.items) {
				if (reset !== undefined) {
					last = entry.id
					break
				}
				if (entry.kind === NOTED) return
				if (entry.kind === 'pi.reset') reset = entry.id
			}
			cursor = last === undefined ? page.next : undefined
		} while (cursor !== undefined)
		if (reset === undefined) return
		if (last !== undefined) {
			const { messages } = await root.context(context, { at: last })
			await notes.append(await notes.take(messages, context.abortSignal))
		}
		await root.submit({ type: 'write', entry: { kind: NOTED, data: { reset } } }, context)
	}

	/**
	 * Admit `draft`, an input of entry kind `kind`, in one commit with the checks it needs: a
	 * request id naming another kind of input is refused, so two racing requests cannot share
	 * one submission, and a new observation is turned away (undefined) unless the conversation
	 * is idle with nothing queued, since pi queues behind inputs a failed run left.
	 */
	async function admit(
		draft: Parameters<typeof root.admit>[1] & { requestId: string },
		kind: string
	): Promise<Submission | undefined> {
		const admitted = await root.commit(async (tx) => {
			const known = await requested(tx, root.id, draft.requestId)
			if (known !== undefined && known !== kind) throw named(draft.requestId, kind)
			if (known === undefined && kind === OBSERVE && (await occupied(tx))) return undefined
			try {
				return await root.admit(tx, draft)
			} catch (error) {
				if (error instanceof ConversationBusy) return undefined
				throw error
			}
		}, context)
		return admitted === undefined ? undefined : harness.submission(admitted, context)
	}

	/** Whether a run is going or inputs wait in the inbox, as a failed run leaves them. */
	async function occupied(tx: Tx): Promise<boolean> {
		const live = await tx.doc(LiveDoc, root.id)
		const inbox = await tx.doc(InboxDoc, root.id)
		return live.run !== undefined || inbox.items.length > 0
	}

	/** Once nothing more is queued, consolidation may run without holding up an answer. */
	function answered(): void {
		void root.waitForIdle(alive.context).then(
			() => {
				for (const done of idleWaiters) done()
				idleWaiters.clear()
			},
			() => {}
		)
	}

	return {
		async ask(input, { id, whenBusy = 'queue', cwd, context: about }) {
			const submission = await exclusive(id, async () => {
				// A retry answers from its record, and a steer belongs to the run it interrupts;
				// a new queued ask may open the day first.
				const known = await root.commit((tx) => requested(tx, root.id, id), context)
				if (known !== undefined && known !== ASK) throw named(id, ASK)
				if (known === undefined && whenBusy !== 'steer') await renewDay()
				return admit(
					{
						type: 'input',
						// The context is a block of its own, so the transcript tells it from the words.
						content:
							about === undefined
								? input
								: [
										{ type: 'text', text: input },
										{ type: 'text', text: about }
									],
						// The input carries its own cwd, so overlapping asks never see each other's.
						entry: {
							kind: ASK,
							data: {
								id,
								...(cwd === undefined ? {} : { cwd }),
								...(about === undefined ? {} : { context: about })
							}
						},
						requestId: id,
						whenBusy: whenBusy === 'steer' ? 'steer' : 'followUp'
					},
					ASK
				)
			})
			if (submission === undefined) throw new Error(`ask ${id} was not admitted`)
			const record = await submission.wait(context)
			answered()
			return root.commit((tx) => settledOf(tx, id, record), context)
		},
		async observe(batch, { id, cwd }) {
			if (batch.trim() === '') throw new Error('an observation needs something observed')
			// Turned away at once, not after the admissions ahead of it: a new day's reset and its
			// notes can take as long as a turn.
			const first = await standing(id)
			if (first.known !== undefined && first.known !== OBSERVE) throw named(id, OBSERVE)
			if (first.known === undefined && first.busy) return { id, status: 'busy' }
			const submission = await exclusive(id, async () => {
				// Read together, so a retry of one already admitted is never mistaken for busy.
				const { known, busy } = await root.commit(
					async (tx) => ({ known: await requested(tx, root.id, id), busy: await occupied(tx) }),
					context
				)
				if (known !== undefined && known !== OBSERVE) throw named(id, OBSERVE)
				if (known === undefined) {
					// A busy ghost turns it away anyway; a new day's reset must not cut the running turn.
					if (busy) return undefined
					await renewDay()
				}
				return admit(
					{
						type: 'input',
						content: observation(batch),
						entry: { kind: OBSERVE, data: { id, ...(cwd === undefined ? {} : { cwd }) } },
						requestId: id,
						whenBusy: 'reject'
					},
					OBSERVE
				)
			})
			if (submission === undefined) return { id, status: 'busy' }
			const record = await submission.wait(context)
			answered()
			return root.commit((tx) => observedOf(tx, id, record), context)
		},
		async knows(id) {
			return (await root.commit((tx) => requested(tx, root.id, id), context)) !== undefined
		},
		abort: () => root.abort(context),
		newSession: renew,
		watch(listener) {
			listener(transcript.current())
			listeners.add(listener)
			return () => listeners.delete(listener)
		},
		async retire() {
			await noting
			await noteNewestReset(alive.context)
			await root.waitForIdle(context)
			const { messages } = await root.context(context)
			await notes.append(await notes.take(messages, alive.context.abortSignal))
			const from = await consolidationFrom(root, context)
			const requests = await root.commit(
				(tx) => settledRequests(tx, root.id, opts.idsBefore),
				context
			)
			// The mirror takes every entry before the generation goes; the next one's ids follow.
			await mirror.sync()
			const newest = (await root.entries({}, 1, undefined, context)).items[0]?.id ?? 0
			const idsBefore = opts.idsBefore + newest
			return from === undefined ? { requests, idsBefore } : { from, requests, idsBefore }
		},
		async close() {
			alive.cancel()
			await noting
			listeners.clear()
			await stream.stop()
			// An idle ghost leaves its mirror whole. A running turn is cut off where it is instead
			// of waiting for the mirror, which catches up at the next open.
			if (!busy) await mirror.sync()
			await harness.close(context)
			await mirror.stop()
			await recording
			await env.close()
		}
	}
}

/**
 * The entry kind of the input `id` already names on `conversationId`, undefined when none.
 * Only an ask is ever queued before its entry is placed.
 */
async function requested(
	tx: Tx,
	conversationId: ConversationId,
	id: string
): Promise<string | undefined> {
	const record = await tx.submissionByRequest(conversationId, id)
	if (record === undefined) return undefined
	if (record.type !== 'input') return record.type
	return record.entry === undefined ? ASK : (await tx.entry(record.entry))?.kind
}

/** Why `id` cannot be retried as an input of `kind`: it already names another. */
function named(id: string, kind: string): Error {
	return new Error(
		`request ${id} already names another input than ${kind === ASK ? 'an ask' : 'an observation'}`
	)
}

/** The entry kinds after which entries answer something else: an input, or a reset that ends a run. */
const BOUNDARIES = [ASK, OBSERVE, 'pi.user', 'pi.reset']

/** How many of the latest asks, and apart from them observations, the request ledger keeps. */
const REQUESTS_KEPT = 50

/**
 * How the newest asks and observations on `conversationId` settled, newest first, up to
 * `REQUESTS_KEPT` of each kind; those still waiting left out. Entry ids count on from `idsBefore`.
 */
async function settledRequests(
	tx: Tx,
	conversationId: ConversationId,
	idsBefore: number
): Promise<Request[]> {
	const requests: Request[] = []
	// Each kind its own budget, so a run of observations never pushes out an ask.
	const seen = { [ASK]: 0, [OBSERVE]: 0 }
	let cursor: Cursor | undefined
	do {
		const page = await tx.scanEntries({ conversationId }, 50, cursor)
		for (const entry of page.items) {
			if (entry.kind !== ASK && entry.kind !== OBSERVE) continue
			const id = (entry.data as { id?: string }).id
			if (id === undefined || seen[entry.kind]++ >= REQUESTS_KEPT) continue
			const record = await tx.submissionByRequest(conversationId, id)
			if (record?.status !== 'done' && record?.status !== 'unanswered') continue
			const outcome =
				entry.kind === ASK ? await settledOf(tx, id, record) : await observedOf(tx, id, record)
			requests.push({ id, kind: entry.kind, outcome, seq: idsBefore + entry.id })
		}
		cursor = seen[ASK] < REQUESTS_KEPT || seen[OBSERVE] < REQUESTS_KEPT ? page.next : undefined
	} while (cursor !== undefined)
	return requests
}

/** What an ask that `record` settled resolves with. */
async function settledOf(
	tx: Tx,
	id: string,
	record: SubmissionRecord & { status: 'done' | 'unanswered' }
): Promise<Settled> {
	if (record.status === 'unanswered')
		return { id, status: 'failed', failure: classifyFailure(record.reason, record.detail) }
	const entry = record.type === 'input' ? await tx.entry(record.answer) : undefined
	const message = entry?.model?.[0]
	return { id, status: 'done', text: message?.role === 'assistant' ? text(message.content) : '' }
}

function compactionPolicy(setting: GhostSettings['compaction']) {
	if (setting === false) return { enabled: false }
	return typeof setting === 'object' ? setting : {}
}

/**
 * The cwd of the input being answered: the newest ask or observation, since a follow-up is
 * placed only once the run before it ends and a steer only between tool rounds.
 */
async function askedCwd(tx: Tx, conversationId: ConversationId): Promise<string> {
	let cursor: Cursor | undefined
	do {
		const page = await tx.scanEntries({ conversationId }, 50, cursor)
		const ask = page.items.find((entry) => entry.kind === ASK || entry.kind === OBSERVE)
		if (ask !== undefined) return (ask.data as { cwd?: string }).cwd ?? '/'
		cursor = page.next
	} while (cursor !== undefined)
	return '/'
}

/** A pi tool given the Volume as its environment, at the cwd of the ask it answers. */
function inAskedCwd<T extends ToolRegistration>(tool: T, env: (cwd: string) => ExecutionEnv): T {
	return {
		...tool,
		async execute(args, api, context) {
			const cwd = await api.commit((tx) => askedCwd(tx, api.conversationId), context)
			return tool.execute(args, { ...api, env: env(cwd) }, context)
		}
	}
}

/** A ghost `Tool` as a pi tool. Not replay-safe: a call cut off by a restart reports so. */
function toPiTool(tool: Tool) {
	return defineTool({
		name: tool.name,
		description: tool.description,
		parameters: tool.parameters,
		async execute(params, api, context) {
			const signal = context.abortSignal ?? new AbortController().signal
			const cwd = await api.commit((tx) => askedCwd(tx, api.conversationId), context)
			const result = await tool.execute(params, { signal, cwd })
			return { output: [{ type: 'text', text: result.text }], isError: result.isError ?? false }
		}
	})
}
