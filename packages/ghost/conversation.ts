import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import {
	ConversationBusy,
	type ConversationId,
	type Cursor,
	InboxDoc,
	type InputSubmissionDraft,
	LiveDoc,
	type SubmissionRecord,
	type Tx
} from '@earendil-works/pi-durable'
import { classifyFailure } from './failure.ts'
import type { Session } from './ghost.ts'
import { observation, observedOf } from './observe.ts'
import {
	type Carried,
	currentGeneration,
	dropOtherGenerations,
	liveBytes,
	type Request,
	recalledRequest,
	rememberRequests,
	useGeneration
} from './rotation.ts'
import { ASK, OBSERVE, text } from './transcript.ts'
import type { Ghost, GhostDeps, Observed, Settled, TranscriptEvent } from './types.ts'

type Listener = (event: TranscriptEvent) => void
type Input<K = typeof ASK | typeof OBSERVE> = InputSubmissionDraft & {
	requestId: string
	entry: { kind: K }
}
type Outcome = Observed | Settled

export async function conversation(
	{ state: db, bash }: GhostDeps,
	maxBytes: number,
	start: (generation: number, carried: Carried, emit: Listener) => Promise<Session>
): Promise<Ghost> {
	const listeners = new Set<Listener>()
	function emit(event: TranscriptEvent) {
		for (const listener of listeners) {
			try {
				listener(event)
			} catch {
				listeners.delete(listener)
			}
		}
	}

	let { generation, carried } = await currentGeneration(db)
	await dropOtherGenerations(db, generation)
	let session = await start(generation, carried, emit)
	let closed = false
	let failed: unknown
	let admissions = Promise.resolve()
	let pending = 0
	const settling = new Set<Promise<Outcome>>()
	const running = new Map<string, { kind: string; outcome: Promise<Outcome> }>()

	function exclusive<T>(admit: () => Promise<T>) {
		pending++
		const next = admissions
			.then(() => {
				if (closed) throw new Error('Ghost closed')
				if (failed) throw failed
				return admit()
			})
			.finally(() => {
				pending--
			})
		admissions = next.then(
			() => {},
			() => {}
		)
		return next
	}

	async function occupied(tx: Tx) {
		return (
			(await tx.doc(LiveDoc, session.root.id)).run !== undefined ||
			(await tx.doc(InboxDoc, session.root.id)).items.length > 0
		)
	}

	async function overLimit() {
		return (await liveBytes(db).catch(() => 0)) > maxBytes
	}

	async function rotate() {
		if (
			session.snapshot().status.consolidation?.running ||
			(await session.root.commit(occupied, context))
		)
			return false
		const retired = await session.retire().catch(() => undefined)
		if (!retired || closed) return false
		const { requests, ...next } = retired
		await rememberRequests(db, requests, REQUESTS_KEPT)
		try {
			await session.close()
			await useGeneration(db, ++generation, next)
			session = await start(generation, next, emit)
		} catch (error) {
			failed = error
			throw error
		}
		emit(session.snapshot())
		return true
	}

	if ((await overLimit()) && (await session.root.entries({}, 1, undefined, context)).items.length)
		void exclusive(rotate).catch(() => {})

	async function renew(handoff?: string) {
		await session.waitForIdle()
		await Promise.allSettled(settling)
		if ((await overLimit()) && (await rotate()) && handoff === undefined) return
		await session.renew(handoff)
	}

	async function admit(draft: Input) {
		const {
			requestId: id,
			entry: { kind }
		} = draft
		const retired = await recalledRequest(db, id)
		if (retired) {
			if (retired.kind !== kind) throw named(id, kind)
			return { outcome: Promise.resolve(retired.outcome) }
		}
		const root = session.root
		const known = await root.commit((tx) => requested(tx, root.id, id), context)
		if (known !== undefined && known !== kind) throw named(id, kind)
		if (!known && draft.whenBusy !== 'steer' && (await session.newDay())) {
			if (kind === OBSERVE && (await root.commit(occupied, context))) return
			await renew()
		}
		const current = session
		const submitted = await current.root.commit(async (tx) => {
			if (!known && kind === OBSERVE && (await occupied(tx))) return
			try {
				return await current.root.admit(tx, draft)
			} catch (error) {
				if (kind === OBSERVE && error instanceof ConversationBusy) return
				throw error
			}
		}, context)
		if (submitted === undefined) return
		const submission = await current.harness.submission(submitted, context)
		if (!submission) throw new Error(`Missing submission ${id}`)
		const outcome = submission
			.wait(context)
			.then((record) => {
				current.answered()
				return current.root.commit<Outcome>(
					(tx) => (kind === ASK ? settledOf(tx, id, record) : observedOf(tx, id, record)),
					context
				)
			})
			.finally(() => {
				settling.delete(outcome)
			})
		settling.add(outcome)
		return { outcome }
	}

	function submit(draft: Input<typeof ASK>): Promise<Settled>
	function submit(draft: Input<typeof OBSERVE>): Promise<Observed>
	async function submit(draft: Input): Promise<Outcome> {
		const {
			requestId: id,
			entry: { kind }
		} = draft
		const joined = running.get(id)
		if (joined) {
			if (joined.kind !== kind) throw named(id, kind)
			return joined.outcome
		}
		if (pending && kind === OBSERVE) {
			const { root } = session
			const known = await root
				.commit((tx) => requested(tx, root.id, id), context)
				.catch(() => undefined)
			if (!known && !(await recalledRequest(db, id))) return { id, status: 'busy' }
		}
		const outcome = exclusive(() => admit(draft)).then(
			(result) => result?.outcome ?? { id, status: 'busy' as const }
		)
		running.set(id, { kind, outcome })
		try {
			return await outcome
		} finally {
			running.delete(id)
		}
	}

	return {
		ask(input, { id, cwd, context: about, whenBusy }) {
			return submit({
				type: 'input',
				requestId: id,
				content:
					about === undefined
						? input
						: [
								{ type: 'text', text: input },
								{ type: 'text', text: about }
							],
				entry: {
					kind: ASK,
					data: { id, ...(cwd && { cwd }), ...(about === undefined ? {} : { context: about }) }
				},
				whenBusy: whenBusy === 'steer' ? 'steer' : 'followUp'
			})
		},
		async observe(batch, { id, cwd }) {
			if (!batch.trim()) throw new Error('an observation needs something observed')
			return submit({
				type: 'input',
				requestId: id,
				content: observation(batch),
				entry: { kind: OBSERVE, data: { id, ...(cwd && { cwd }) } },
				whenBusy: 'reject'
			})
		},
		abort: () => session.root.abort(context),
		newSession: (handoff) => exclusive(() => renew(handoff)),
		watch(listener) {
			listener(session.snapshot())
			listeners.add(listener)
			return () => listeners.delete(listener)
		},
		async close() {
			if (closed) return
			closed = true
			listeners.clear()
			session.cancel()
			await admissions
			try {
				await session.close()
			} finally {
				await Promise.all([db.close(), bash?.cleanup(context)])
			}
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

/** How many of the latest asks, and apart from them observations, the request ledger keeps. */
const REQUESTS_KEPT = 50

/**
 * How the newest asks and observations on `conversationId` settled, newest first, up to
 * `REQUESTS_KEPT` of each kind; those still waiting left out. Entry ids count on from `idsBefore`.
 */
export async function settledRequests(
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
