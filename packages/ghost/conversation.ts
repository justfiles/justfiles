import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import {
	ConversationBusy,
	type ConversationId,
	type Cursor,
	InboxDoc,
	type InboxState,
	type InputSubmissionDraft,
	LiveDoc,
	type Storage,
	type SubmissionRecord,
	type Tx
} from '@earendil-works/pi-durable'
import { classifyFailure } from './failure.ts'
import type { Session } from './ghost.ts'
import { observation, observedOf } from './observe.ts'
import {
	describeOrigin,
	invalidOrigin,
	locationHeader,
	sameBinding,
	steerElsewhere,
	steerRefusal,
	submittedOrigin
} from './origin.ts'
import { REQUESTS_KEPT, type Request, recalledRequest } from './rotation.ts'
import { ASK, OBSERVE, text } from './transcript.ts'
import type { Ghost, GhostDeps, Observed, Origin, Settled, TranscriptEvent } from './types.ts'

type Listener = (event: TranscriptEvent) => void
type Input<K = typeof ASK | typeof OBSERVE> = InputSubmissionDraft & {
	requestId: string
	entry: { kind: K }
}
type Outcome = Observed | Settled

export function hasReset(inbox?: InboxState) {
	return (
		inbox?.items.some((item) => item.mode === 'write' && item.entry.kind === 'pi.reset') ?? false
	)
}

export async function conversation(
	{ state: db, bash, userHome }: GhostDeps,
	start: (emit: Listener) => Promise<Session>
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

	const session = await start(emit)
	const { root } = session
	let closed = false
	let admissions = Promise.resolve()
	let pending = 0
	const running = new Map<
		string,
		{ kind: string; origin: Origin | undefined; outcome: Promise<Outcome> }
	>()

	function exclusive<T>(admit: () => Promise<T>) {
		pending++
		const next = admissions
			.then(() => {
				if (closed) throw new Error('Ghost closed')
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

	async function activity(tx: Tx) {
		const inbox = await tx.doc(InboxDoc, root.id)
		const busy = inbox.items.length > 0 || (await tx.doc(LiveDoc, root.id)).run !== undefined
		return { busy, resetting: hasReset(inbox) }
	}

	async function recalled(id: string, kind: string, origin: Origin | undefined) {
		const retired = await recalledRequest(db, id)
		if (retired && retired.kind !== kind) throw named(id, kind)
		if (retired?.origin && !sameBinding(retired.origin, origin)) throw moved(id, retired.origin)
		return retired?.outcome
	}

	async function admit(draft: Input, origin: Origin | undefined) {
		const {
			requestId: id,
			entry: { kind }
		} = draft
		const retired = await recalled(id, kind, origin)
		if (retired) return { outcome: Promise.resolve(retired) }
		const { known, from, busy, resetting } = await root.commit(async (tx) => {
			const record = await tx.submissionByRequest(root.id, id)
			const known = await submissionKind(tx, record)
			const from = record && (await submittedOrigin(tx, root.id, record))
			return { known, from, ...(!known && (await activity(tx))) }
		}, context)
		if (busy && kind === OBSERVE) return
		if (known !== undefined && known !== kind) throw named(id, kind)
		// An input withdrawn from the queue leaves no origin to hold a retry to; it waits for nothing new.
		if (known !== undefined && from !== undefined && !sameBinding(from, origin))
			throw moved(id, from)
		if (!known && kind === ASK && draft.whenBusy !== 'steer') {
			const withdrawn = await afterSteersElsewhere(origin)
			if (withdrawn) return { outcome: Promise.resolve<Outcome>({ id, ...withdrawn }) }
		}
		if (!known && !resetting && draft.whenBusy !== 'steer' && (await session.newDay())) {
			const { finished } = await session.reset()
			if (!busy) await finished
		}
		const submitted = await root.commit(async (tx) => {
			if (!known && kind === OBSERVE && (await activity(tx)).busy) return
			if (!known && draft.whenBusy === 'steer') {
				// Checked where it is admitted, so no turn can start or end in between.
				const refusal = await steerRefusal(tx, root.id, origin)
				if (refusal !== undefined) throw new Error(refusal)
			}
			try {
				return await root.admit(tx, draft)
			} catch (error) {
				if (kind === OBSERVE && error instanceof ConversationBusy) return
				throw error
			}
		}, context)
		if (submitted === undefined) return
		const submission = await session.harness.submission(submitted, context)
		if (!submission) throw new Error(`Missing submission ${id}`)
		const outcome = submission.wait(context).then((record) => {
			session.answered()
			return root.commit<Outcome>(
				(tx) => (kind === ASK ? settledOf(tx, id, record) : observedOf(tx, id, record)),
				context
			)
		})
		return { outcome }
	}

	/**
	 * Wait until no steer from elsewhere is queued, so a follow-up from `origin` never shares a
	 * turn with one. Returns the failure of an abort that withdrew such a steer, which withdraws
	 * this follow-up as well, as it would had it been queued.
	 */
	async function afterSteersElsewhere(origin: Origin | undefined) {
		for (;;) {
			const steer = await root.commit((tx) => steerElsewhere(tx, root.id, origin), context)
			if (steer === undefined) return undefined
			const submission = await session.harness.submission(steer, session.alive)
			const record = await submission?.wait(session.alive)
			if (record?.status === 'unanswered' && record.reason === 'aborted')
				return { status: 'failed' as const, failure: classifyFailure(record.reason, record.detail) }
		}
	}

	function submit(draft: Input<typeof ASK>, origin?: Origin): Promise<Settled>
	function submit(draft: Input<typeof OBSERVE>, origin?: Origin): Promise<Observed>
	async function submit(draft: Input, origin?: Origin): Promise<Outcome> {
		const {
			requestId: id,
			entry: { kind }
		} = draft
		const joined = running.get(id)
		if (joined) {
			if (joined.kind !== kind) throw named(id, kind)
			if (!sameBinding(joined.origin, origin)) throw moved(id, joined.origin)
			return joined.outcome
		}
		if (pending && kind === OBSERVE) {
			if (!(await root.commit((tx) => tx.submissionByRequest(root.id, id), context)))
				return (await recalled(id, kind, origin)) ?? { id, status: 'busy' }
		}
		const outcome = exclusive(() => admit(draft, origin)).then(
			(result) => result?.outcome ?? { id, status: 'busy' as const }
		)
		running.set(id, { kind, origin, outcome })
		try {
			return await outcome
		} finally {
			running.delete(id)
		}
	}

	/** The line above an input that says where it is from, on a line of its own. */
	const header = (origin: Origin) => `${locationHeader(origin, userHome)}\n`

	return {
		async ask(input, { id, origin: given, context: about, whenBusy }) {
			const origin = checked(given)
			const steer = whenBusy === 'steer'
			const content = [
				...(origin === undefined ? [] : [{ type: 'text', text: header(origin) } as const]),
				{ type: 'text', text: input } as const,
				...(about === undefined ? [] : [{ type: 'text', text: about } as const])
			]
			return submit(
				{
					type: 'input',
					requestId: id,
					content: content.length === 1 ? input : content,
					entry: {
						kind: ASK,
						data: {
							id,
							...(origin && { origin }),
							...(about === undefined ? {} : { context: about }),
							...(steer && { steer })
						}
					},
					whenBusy: steer ? 'steer' : 'followUp'
				},
				origin
			)
		},
		async observe(batch, { id, origin: given }) {
			if (!batch.trim()) throw new Error('an observation needs something observed')
			const origin = checked(given)
			return submit(
				{
					type: 'input',
					requestId: id,
					content: observation(batch, origin && header(origin)),
					entry: { kind: OBSERVE, data: { id, ...(origin && { origin }) } },
					whenBusy: 'reject'
				},
				origin
			)
		},
		abort: () => root.abort(context),
		newSession: (handoff) =>
			exclusive(() => session.reset(handoff)).then(({ finished }) => finished),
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

/** `origin` as JSON keeps it, or undefined without one; refused before admission when invalid. */
function checked(origin: Origin | undefined): Origin | undefined {
	if (origin === undefined) return undefined
	const invalid = invalidOrigin(origin)
	if (invalid !== undefined) throw new Error(`Not admitted: ${invalid}`)
	return JSON.parse(JSON.stringify(origin))
}

/** Why `id` cannot be retried from another place: it was sent from `from`. */
function moved(id: string, from: Origin | undefined): Error {
	return new Error(
		`request ${id} was sent from ${describeOrigin(from)}; a retry keeps its origin, so send it from there or under a new id`
	)
}

async function submissionKind(tx: Tx, record?: SubmissionRecord) {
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

/**
 * How the newest asks and observations on `conversationId` settled, and where from, newest first, up to
 * `REQUESTS_KEPT` of each kind; those still waiting left out. Submission ids count on from `idsBefore`.
 */
export async function settledRequests(
	tx: Tx,
	storage: Storage,
	conversationId: ConversationId,
	idsBefore: number
): Promise<Request[]> {
	const requests: Request[] = []
	// Each kind its own budget, so a run of observations never pushes out an ask.
	const seen = { [ASK]: 0, [OBSERVE]: 0 }
	let cursor: Cursor | undefined
	do {
		const page = await storage.scanSubmissions(
			{ conversationId, order: 'descending' },
			50,
			cursor,
			context
		)
		for (const record of page.items) {
			const id = record.requestId
			if (id === undefined || (record.status !== 'done' && record.status !== 'unanswered')) continue
			const kind = await submissionKind(tx, record)
			if ((kind !== ASK && kind !== OBSERVE) || seen[kind]++ >= REQUESTS_KEPT) continue
			const outcome =
				kind === ASK ? await settledOf(tx, id, record) : await observedOf(tx, id, record)
			const origin = await submittedOrigin(tx, conversationId, record)
			requests.push({ id, kind, outcome, ...(origin && { origin }), seq: idsBefore + record.id })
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
