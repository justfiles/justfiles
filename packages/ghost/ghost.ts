import { BACKGROUND_CONTEXT, type Context, withCancel } from '@earendil-works/chord/context'
import {
	CompactionTask,
	type Cursor,
	createRegistry,
	defineDoc,
	defineExtension,
	defineTool,
	type EntryId,
	type EntryRecord,
	Harness,
	hook,
	InboxDoc,
	type InboxState,
	LiveDoc,
	type LiveState,
	type SubmissionId,
	type ToolExecutionApi,
	type ToolRegistration,
	ToolTask
} from '@earendil-works/pi-durable'
import { SqliteStorage } from '@earendil-works/pi-durable/storage/sqlite'
import {
	createBashTool,
	createEditTool,
	createReadTool,
	createWriteTool
} from '@earendil-works/pi-durable/tools'
import { type Bound, turnBindings } from './bindings.ts'
import { tokenCount } from './budget.ts'
import {
	armConsolidation,
	type ConsolidationState,
	consolidationFrom,
	consolidationTask
} from './consolidation.ts'
import { conversation, hasReset, settledRequests } from './conversation.ts'
import { type KbTool, memoryTools } from './memory-tools.ts'
import { createMirror, writeShellRecord } from './mirror.ts'
import { createNotes } from './notes.ts'
import {
	observationPolicy,
	READ_SOURCE,
	readSource,
	STAY_SILENT,
	silentRound,
	staySilent
} from './observe.ts'
import { runOrigin, turnOf } from './origin.ts'
import { isId, layout } from './paths.ts'
import {
	currentGeneration,
	dropOtherGenerations,
	liveBytes,
	prefixOf,
	useGeneration
} from './rotation.ts'
import { ghostSections } from './sections.ts'
import { DEFAULT_TIMEZONE, sessionDay } from './timezone.ts'
import { ASK, createTranscript, type Loaded, OBSERVE, placeOf } from './transcript.ts'
import { transcriptTool } from './transcript-tool.ts'
import type {
	Ghost,
	GhostDeps,
	GhostSettings,
	GhostStatus,
	MemoryVolume,
	Origin,
	StateDatabase,
	Tool,
	TranscriptEvent
} from './types.ts'

/** The entry kinds after which entries answer something else: an input, or a reset that ends a run. */
const BOUNDARIES = [ASK, OBSERVE, 'pi.user', 'pi.reset']
const RESUME = 'ghost.resume'

const context = BACKGROUND_CONTEXT

/** The memo of a compaction's note, so a compaction rerun after a crash appends the same one. */
const NOTE_MEMO = 'ghost.note'
const NoteProgress = defineDoc({
	kind: 'ghost.notes',
	version: 1,
	scope: 'conversation',
	history: 'latest',
	fork: 'initial',
	initial: () => ({ through: -1 }),
	checkpointWhen: () => true
})
/** The hour a day starts at when the settings name none. */
const DAY_BOUNDARY = 4

export function openGhost(deps: GhostDeps): Promise<Ghost> {
	return openRotating(deps, 64 * 1024 * 1024)
}

export async function openRotating(deps: GhostDeps, maxBytes: number): Promise<Ghost> {
	try {
		const named = new Set<string>()
		for (const { name } of deps.tools ?? []) {
			if (named.has(name)) throw new Error(`two shell tools are named \`${name}\``)
			if (name === STAY_SILENT || name === READ_SOURCE)
				throw new Error(`\`${name}\` is the ghost's own; no shell tool replaces it`)
			named.add(name)
		}
		if (!deps.volume && !deps.bind) throw new Error('a ghost needs a volume or a way to bind one')
		if (!deps.volume && !deps.home) throw new Error('a ghost without a home keeps it in its volume')
		const boundary = deps.settings?.dayBoundary
		if (
			typeof boundary === 'number' &&
			!(Number.isInteger(boundary) && boundary >= 0 && boundary < 24)
		)
			throw new Error(`dayBoundary is an hour from 0 to 23, or false, not ${boundary}`)
		// A journal names its directory after the shell.
		if (deps.home && deps.home.task === undefined && !isId(deps.shell.id))
			throw new Error(`shell id \`${deps.shell.id}\` cannot name a journal directory`)
		return await conversation(deps, (emit) => openOn(deps, maxBytes, emit))
	} catch (error) {
		await deps.state.close()
		throw error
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

async function openOn(
	deps: GhostDeps,
	maxBytes: number,
	publish: (event: TranscriptEvent) => void
) {
	const { generation, carried } = await currentGeneration(deps.state)
	const { idsBefore = 0, from } = carried
	await dropOtherGenerations(deps.state, generation).catch(() => {})
	const bindings = turnBindings(deps)
	const model = deps.settings?.model
	const timeZone = deps.settings?.timeZone ?? DEFAULT_TIMEZONE
	const dayBoundary = deps.settings?.dayBoundary ?? DAY_BOUNDARY
	const paths = layout(deps.home)
	const volume = (deps.home?.volume ?? deps.volume) as MemoryVolume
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
		onState: (state) => consolidating(state)
	})
	const registry = createRegistry()
	// The built-ins are defaults: a shell tool with one's name takes its place.
	const shellTools = deps.tools ?? []
	const builtIn = <T extends { name: string }>(tools: T[]) =>
		tools.filter((tool) => !shellTools.some(({ name }) => name === tool.name))
	/** Run `fn` with where the running turn acts and what its tools reach there. */
	const inTurn: InTurn = async (api, context, fn) => {
		const { run, origin } = await api.commit((tx) => turnOf(tx, api.conversationId), context)
		return bindings.use(run, origin, (bound) => fn(origin, bound))
	}
	const bashScope = deps.bind ? deps.bind.bash : deps.bash?.scope
	const volumeTools = builtIn([
		createReadTool(),
		createWriteTool(),
		createEditTool(),
		...(bashScope ? [bashTool(bashScope)] : [])
	])
	const kbTools = builtIn(memoryTools(deps, paths, (text) => notes.append(text, 'remember')))
	const ownTools = builtIn([transcriptTool(volume, paths, timeZone)])
	const machineTools = shellTools.map((t) => t.name)
	if (bashScope === 'device' && !machineTools.includes('bash')) machineTools.push('bash')
	const capabilities = [...volumeTools, ...kbTools, ...ownTools, ...shellTools].map(
		(tool) => tool.name
	)
	const tools = [
		...volumeTools.map((tool) => inTurnEnv(tool, inTurn)),
		...kbTools.map((tool) => toPiTool(tool, inTurn)),
		...[...ownTools, ...shellTools].map((tool) => toPiTool(tool)),
		staySilent,
		// Its own reader, so a shell tool in place of `read` is no part of an observation.
		readSource((api, context, excerpt) =>
			withTargets(inTurn, api, context, (origin, { env }) => excerpt(env.read, origin.cwd))
		)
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
			// Resolve both from the input being answered, even after a queue or restart.
			async turnSources(inputs, context) {
				const read = {
					submission: (id: SubmissionId) => storage.submission(id, context),
					entry: async (id: EntryId) => (await storage.entry(id, context))?.entry
				}
				const origin = await runOrigin(read, inputs)
				if (deps.bind && origin.workspace !== undefined)
					return { kb: !!origin.kb, project: deps.bind.skillFiles?.(origin.workspace) }
				return { kb: !!deps.kb, project: bindings.skillFiles }
			},
			volume,
			paths,
			shell: deps.shell,
			builtIns: [...volumeTools, ...kbTools, ...ownTools]
				.map((tool) => tool.name)
				.filter((name) => !machineTools.includes(name)),
			machineTools,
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
							await notes.append(note, 'compaction')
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
	const storage = await SqliteStorage.open(unclosable(deps.state), {
		prefix: prefixOf(generation)
	})
	const harness = await Harness.open(
		storage,
		{
			models: deps.models,
			registry,
			settings: {
				compaction: compactionPolicy(deps.settings?.compaction),
				afterFailedRun: 'continue'
			}
		},
		context
	)
	const root = await harness.root(context)
	if (model !== undefined)
		await root.configure({ model, thinkingLevel: deps.settings?.effort ?? 'off' }, context)

	async function* history(ctx: Context, maxEntryId?: EntryId) {
		if (maxEntryId !== undefined && maxEntryId < 1) return
		let cursor: Cursor | undefined
		do {
			const page = await root.entries({ maxEntryId }, 50, cursor, ctx)
			yield* page.items
			cursor = page.next
		} while (cursor)
	}

	/** The newest input or reset through `id`, which the entries after it answer. */
	async function inputThrough(id: EntryId) {
		for await (const entry of history(context, id))
			if (BOUNDARIES.includes(entry.kind)) return entry
		return undefined
	}

	async function observingThrough(id: EntryId) {
		return (await inputThrough(id))?.kind === OBSERVE
	}

	async function* resets(head: EntryRecord | undefined, ctx: Context, through = 0) {
		while (head && head.id > through) {
			if (head.kind === 'pi.reset') yield head.id
			head = await storage.findLatestHeadMarker(root.id, (head.id - 1) as EntryId, ctx)
		}
	}

	// The mirror reads pi's entries, not the stream, so it also has those a reset or compaction
	// hides; the stream only says when to look.
	const mirror = createMirror({
		volume,
		paths,
		shellId: deps.shell.id,
		timeZone,
		// A home keeps a transcript per session; a single Volume, its files by day.
		state: deps.home ? deps.state : undefined,
		async *scan(after) {
			// The mirror's ids run on across generations; pi's start again in each.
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
			after === undefined || after <= idsBefore
				? Promise.resolve(false)
				: observingThrough((after - idsBefore) as EntryId)
	})
	// The shell record is written at open and at each turn's start and end, one write at a time.
	const publishShell = () => writeShellRecord(volume, paths, deps.shell, capabilities)
	let recording = publishShell()
	// An installation must own its history before the mirror or a turn can write it.
	if (!deps.shell.uuid || !paths.journal) recording = recording.catch(() => {})
	await recording

	// One pi stream feeds every watcher; each starts from the transcript's current snapshot.
	// Before resume, seed the whole active context. The watch only holds a recent window.
	const stream = await root.watch(context)
	const loadAt = async (at?: EntryId): Promise<Loaded> => {
		const { entries: records, head } = await root.context(context, { at })
		const first = records.find((record) => record.head === undefined)?.id
		const input = first === undefined ? undefined : await inputThrough((first - 1) as EntryId)
		const before = {
			observing: input?.kind === OBSERVE,
			place: input && placeOf(input, undefined)
		}
		for await (const reset of resets(head, context)) return { records, ...before, reset }
		return { records, ...before }
	}
	const initial = await loadAt()
	const transcript = createTranscript(initial, stream.value, loadAt, {
		generation,
		session: carried.session
	})
	let busy = transcript.current().status.busy
	const emit = (events: TranscriptEvent[]) => events.forEach(publish)
	report = (usage) => emit(transcript.measured(usage))
	await prompt.preview()
	stream.start(async (call) => {
		if (call.kind !== 'value') return
		// A turn's targets go once it ends, whether answered, failed or aborted.
		const live = call.value.docs['pi.live'] as LiveState | undefined
		const running = live?.run?.inputs[0]
		bindings.end(running === undefined ? undefined : String(running))
		const changes = await transcript.apply(call.value)
		for (const event of changes) {
			if (event.type === 'entry' || event.type === 'snapshot') void mirror.sync()
			const status = event.type === 'status' || event.type === 'snapshot' ? event.status : undefined
			if (status !== undefined && status.busy !== busy) {
				busy = status.busy
				recording = recording.then(publishShell).catch(() => {})
			}
		}
		emit(changes)
	})
	transcript.consolidating(
		await armConsolidation(
			harness,
			root,
			consolidation,
			{ on: deps.settings?.consolidate !== false, timeZone, from },
			context
		)
	)
	consolidating = (state) => emit(transcript.consolidating(state))
	harness.resume()
	void mirror.sync()

	const alive = withCancel(context)
	const initialReset = initial.reset
	const queuedReset = hasReset(stream.value.docs['pi.inbox'] as InboxState | undefined)
	let noting = queuedReset || initialReset ? recoverNotes(queuedReset) : Promise.resolve(undefined)

	function recoverNotes(waitForReset: boolean) {
		return notePendingResets(alive.context, waitForReset).catch(() => undefined)
	}

	async function reset(handoff?: string) {
		await root.reset(handoff, context)
		noting = noting.then(() => recoverNotes(true)).then(() => prompt.preview())
		return { finished: noting }
	}

	/** Start a new session when the context began on an earlier day than the one now. */
	async function newDay(): Promise<boolean> {
		if (dayBoundary === false) return false
		const { messages } = await root.context(context)
		// The oldest message, not the first: pi leads with the system message, which a
		// compaction writes anew, later than the history it keeps.
		const began = Math.min(...messages.map((message) => message.timestamp))
		if (began === Number.POSITIVE_INFINITY) return false
		const day = (at: Date) => sessionDay(at, timeZone, dayBoundary)
		return day(new Date(began)) < day(new Date())
	}

	async function markNoted(reset: number, context: Context) {
		await root.commit(async (tx) => {
			const progress = await tx.doc(NoteProgress, root.id)
			progress.through = reset
		}, context)
	}

	async function legacyProgress(context: Context) {
		if (!initialReset) return 0
		const query = { minEntryId: (initialReset + 1) as EntryId, order: 'ascending' as const }
		const [after] = (await root.entries(query, 1, undefined, context)).items
		if (after?.kind === 'ghost.noted' && (after.data as { reset: number }).reset === initialReset)
			return initialReset
		for await (const entry of history(context))
			if (entry.kind === 'ghost.noted') return (entry.data as { reset: number }).reset
		return 0
	}

	async function finishReset(context: Context) {
		await root.waitForIdle(context)
		const pending = await root.commit(
			async (tx) => hasReset(await tx.doc(InboxDoc, root.id)),
			context
		)
		if (!pending) return
		await root.submit({ type: 'write', entry: { kind: RESUME } }, context)
		await root.waitForIdle(context)
	}

	async function notePendingResets(context: Context, waitForReset: boolean) {
		if (waitForReset) await finishReset(context)
		const { head, through } = await root.commit(
			async (tx) => ({
				head: await tx.latestHeadMarker(root.id),
				through: (await tx.doc(NoteProgress, root.id)).through
			}),
			context
		)
		if (!head || head.id <= through) return
		const noted = through < 0 ? await legacyProgress(context) : through
		if (through < 0) await markNoted(noted, context)

		const pending: EntryId[] = []
		for await (const reset of resets(head, context, noted)) pending.push(reset)
		for (const reset of pending.reverse()) {
			const query = { maxEntryId: (reset - 1) as EntryId }
			const [previous] = (await root.entries(query, 1, undefined, context)).items
			if (previous) {
				const { messages } = await root.context(context, { at: previous.id })
				await notes.append(await notes.take(messages, context.abortSignal), 'reset')
			}
			await markNoted(reset, context)
		}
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

	async function prepareRotation() {
		if (
			transcript.current().status.consolidation?.running ||
			(await liveBytes(deps.state)) <= maxBytes
		)
			return
		const nextDay = await consolidationFrom(root, context)
		return root.commit(async (tx) => {
			const live = await tx.doc(LiveDoc, root.id)
			if (live.run || live.compactions?.length || (await tx.doc(InboxDoc, root.id)).items.length)
				return
			const [latest, previous] = (await tx.scanEntries({ conversationId: root.id }, 2)).items
			if (!latest) return
			const reset = latest.kind === RESUME ? previous : latest
			if (reset?.kind !== 'pi.reset' || reset.model?.length) return
			if ((await tx.doc(NoteProgress, root.id)).through !== reset.id) return
			const session = transcript.sessionId(reset.id)
			const requests = await settledRequests(tx, storage, root.id, idsBefore)
			return { carried: { from: nextDay, idsBefore: idsBefore + latest.id, session }, requests }
		}, context)
	}

	return {
		root,
		harness,
		reset,
		newDay,
		answered,
		snapshot: transcript.current,
		cancel: alive.cancel,
		async close() {
			await noting
			await stream.stop()
			const saved =
				!busy && (await mirror.sync()) ? await prepareRotation().catch(() => undefined) : undefined
			await harness.close(context)
			await mirror.stop()
			await recording
			await bindings.close()
			if (saved)
				await useGeneration(deps.state, generation + 1, saved.carried, saved.requests)
					.then(() => dropOtherGenerations(deps.state, generation + 1))
					.catch(() => {})
		}
	}
}

function bashTool(scope: 'device' | 'volume'): ReturnType<typeof createBashTool> {
	const tool = createBashTool()
	const description =
		'Run Bash in the current directory. Returns the tail of combined stdout and stderr.'
	if (scope === 'volume') return { ...tool, description }
	const timeout = 120
	return {
		...tool,
		description,
		parameters: {
			...tool.parameters,
			properties: {
				...(tool.parameters.properties as object),
				timeout: { type: 'number', description: `Timeout in seconds (default ${timeout})` }
			}
		},
		execute: (args, api, context) => tool.execute({ timeout, ...args }, api, context)
	}
}

function compactionPolicy(setting: GhostSettings['compaction']) {
	if (setting === false) return { enabled: false }
	return typeof setting === 'object' ? setting : {}
}

/** Runs a function with the running turn's origin and targets, as `openOn`'s `inTurn` does. */
type InTurn = <T>(
	api: Pick<ToolExecutionApi, 'commit' | 'conversationId'>,
	context: Context,
	fn: (origin: Origin, bound: Bound) => Promise<T>
) => Promise<T>

/**
 * `fn` with the running turn's origin and targets, through `inTurn`; a target that cannot be
 * opened, such as a workspace that is gone, is the call's error result.
 */
async function withTargets<T>(
	inTurn: InTurn,
	api: Parameters<InTurn>[0],
	context: Context,
	fn: (origin: Origin, bound: Bound) => Promise<T>
): Promise<T | { output: { type: 'text'; text: string }[]; isError: true }> {
	let opened = false
	try {
		return await inTurn(api, context, (origin, bound) => {
			opened = true
			return fn(origin, bound)
		})
	} catch (error) {
		if (opened) throw error
		const text = error instanceof Error ? error.message : String(error)
		return { output: [{ type: 'text', text }], isError: true }
	}
}

/** A pi tool given its turn's workspace as its environment, at the turn's cwd. */
function inTurnEnv<T extends ToolRegistration>(tool: T, inTurn: InTurn): T {
	return {
		...tool,
		execute: (args, api, context) =>
			withTargets(inTurn, api, context, (origin, { env }) =>
				tool.execute(args, { ...api, env: env.at(origin.cwd) }, context)
			)
	}
}

/**
 * A ghost `Tool` as a pi tool; with `inTurn`, given its turn's KB. Not replay-safe: a call cut
 * off by a restart reports so.
 */
function toPiTool(tool: Tool | KbTool, inTurn?: InTurn) {
	return defineTool({
		name: tool.name,
		description: tool.description,
		parameters: tool.parameters,
		async execute(params, api, context) {
			const signal = context.abortSignal ?? new AbortController().signal
			const call = async (origin: Origin, kb?: MemoryVolume) => {
				const result = await tool.execute(params, { signal, cwd: origin.cwd, origin, kb })
				const output = [{ type: 'text' as const, text: result.text }]
				return { output, isError: result.isError ?? false }
			}
			if (inTurn) return withTargets(inTurn, api, context, (origin, { kb }) => call(origin, kb))
			const { origin } = await api.commit((tx) => turnOf(tx, api.conversationId), context)
			return call(origin)
		}
	})
}

export type Session = Awaited<ReturnType<typeof openOn>>
