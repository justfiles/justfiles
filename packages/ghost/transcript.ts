import type {
	ConversationView,
	EntryId,
	EntryRecord,
	InboxState,
	LiveState,
	UsageState
} from '@earendil-works/pi-durable'
import type { GhostStatus, TranscriptEntry, TranscriptEvent } from './types.ts'

/**
 * The entry kind of an ask: a user message whose data holds its id, its origin and its context
 * when it has them, and whether it steered. With an origin, the message is the line that says
 * where it was asked from, the words, then the context; without, the words and the context.
 * Asks from before origins hold the asking client's cwd instead.
 */
export const ASK = 'ghost.ask'

/**
 * The entry kind of an observation: a user message holding the batch, whose data holds the
 * observing client's id and origin, or its cwd from before origins. People never see it, nor the work that answers it but a remark.
 */
export const OBSERVE = 'ghost.observe'

type Content = readonly { type: string; text?: string }[] | string

/**
 * Entries in id order, whether the entries before the first answer an observation, and the
 * workspace of the input they answer: the context can begin after the input it still answers.
 */
export interface Loaded {
	records: readonly EntryRecord[]
	reset?: number
	observing: boolean
	place?: string
}

/**
 * Whether the entries from `record` on answer an observation, given whether those before it
 * did, and what people see of `record`. An observation starts one; an ask, which may steer
 * into it, or a reset ends it. Meanwhile people see only a remark: an answer with words and
 * no tool call.
 */
export function step(
	record: EntryRecord,
	observing: boolean
): { observing: boolean; entry: TranscriptEntry | undefined } {
	if (record.kind === OBSERVE) return { observing: true, entry: undefined }
	if (record.kind === ASK || record.kind === 'pi.user' || record.kind === 'pi.reset')
		observing = false
	const entry = toEntry(record)
	if (!observing || entry === undefined) return { observing, entry }
	return { observing, entry: isRemark(record) || entry.kind === 'compaction' ? entry : undefined }
}

export function isRemark(record: EntryRecord) {
	const message = record.model?.[0]
	return (
		message?.role === 'assistant' &&
		(message.stopReason === 'stop' || message.stopReason === 'toolUse') &&
		!message.content.some((block) => block.type === 'toolCall') &&
		text(message.content).trim() !== ''
	)
}

/**
 * The workspace of the input the entries from `record` on answer, given `place`, that of those
 * before it: an ask's or observation's origin names it, and other input or a reset none.
 */
export function placeOf(record: EntryRecord, place: string | undefined) {
	if (record.kind === ASK || record.kind === OBSERVE) {
		const origin = (record.data as { origin?: { workspace?: unknown } } | undefined)?.origin
		return typeof origin?.workspace === 'string' ? origin.workspace : undefined
	}
	return record.kind === 'pi.user' || record.kind === 'pi.reset' ? undefined : place
}

interface Seed {
	observing: boolean
	place: string | undefined
}

function placed(entry: TranscriptEntry, place: string | undefined): TranscriptEntry {
	return place === undefined ? entry : { ...entry, workspace: place }
}

/**
 * What people see of `records`, whether the newest answers an observation, and the workspace
 * of the input it answers, given both for the entries before the first.
 */
function fold(records: readonly EntryRecord[], seed: Seed) {
	const entries: TranscriptEntry[] = []
	let { observing, place } = seed
	for (const record of records) {
		const next = step(record, observing)
		observing = next.observing
		place = placeOf(record, place)
		if (next.entry !== undefined) entries.push(placed(next.entry, place))
	}
	return { entries, observing, place }
}

// Pi publishes a sliding window of entries and the current state of the run.
// Keep the active transcript across window shifts, emitting only changes to clients.
export function createTranscript(
	initial: Loaded,
	view: ConversationView,
	loadAt: (at: EntryId) => Promise<Loaded>,
	{ generation = 0, session: initialSession }: { generation?: number; session?: string } = {}
) {
	let reset = initial.reset ?? 0
	let records = [...initial.records]
	// Whether the entries before the first record answer an observation, and in which
	// workspace; and the same of the newest.
	let seed: Seed = { observing: initial.observing, place: initial.place }
	let { observing, place } = fold(records, seed)
	let newest = view.entries.at(-1)?.id ?? view.before ?? 0
	let live = view.docs['pi.live'] as LiveState | undefined
	let partial = observing ? undefined : streamingText(live)
	let status: GhostStatus = observed({ ...activity(view, live), ...lastInput(records) })

	/** `next` saying whether the input it is busy with is an observation. */
	function observed(next: GhostStatus): GhostStatus {
		const { observing: _, ...rest } = next
		return next.busy && observing ? { ...rest, observing: true } : rest
	}

	function measured(next: NonNullable<GhostStatus['context']>): TranscriptEvent[] {
		if (JSON.stringify(next) === JSON.stringify(status.context)) return []
		status = { ...status, context: next }
		return [{ type: 'status', status }]
	}

	function sessionId(reset: number) {
		return !reset && initialSession ? initialSession : `${generation}/${reset}`
	}

	function current(): Extract<TranscriptEvent, { type: 'snapshot' }> {
		const { entries } = fold(records, seed)
		const session = sessionId(reset)
		return {
			type: 'snapshot',
			transcript: partial === undefined ? { session, entries } : { session, entries, partial },
			status
		}
	}

	async function apply(next: ConversationView): Promise<TranscriptEvent[]> {
		// A folded watch update can skip past a reset or compaction. Recover the active
		// context at this revision so a later commit cannot appear twice.
		if (next.before !== undefined && next.before > newest) {
			const at = next.entries.at(-1)?.id ?? next.before
			const loaded = await loadAt(at)
			reset = loaded.reset ?? 0
			records = [...loaded.records]
			seed = { observing: loaded.observing, place: loaded.place }
			;({ observing, place } = fold(records, seed))
			newest = at
			live = next.docs['pi.live'] as LiveState | undefined
			partial = observing ? undefined : streamingText(live)
			status = observed({ ...status, ...activity(next, live), ...lastInput(records) })
			return [current()]
		}
		const out: TranscriptEvent[] = []
		const before = JSON.stringify(status)
		let snapshot = false
		function flush(text: string) {
			const sent = partial ?? ''
			if (!text.startsWith(sent)) snapshot = true
			else if (text.length > sent.length) out.push({ type: 'text', delta: text.slice(sent.length) })
		}
		for (const record of next.entries) {
			if (record.id <= newest) continue
			newest = record.id
			if (record.kind === 'pi.reset') reset = record.id
			const shown = step(record, observing)
			observing = shown.observing
			place = placeOf(record, place)
			if (record.head !== undefined) {
				const head = record.head
				// What the entries the new context keeps answer, from those it drops.
				const { observing: dropped, place: from } = fold(
					records.filter((r) => r.head === undefined && r.id < head),
					seed
				)
				seed = { observing: dropped, place: from }
				records = [record, ...records.filter((r) => r.head === undefined && r.id >= head)]
				status = { ...status, ...lastInput(records) }
				snapshot = true
				continue
			}
			records.push(record)
			const entry = shown.entry
			if (record.kind === 'pi.assistant') {
				if (entry?.kind === 'assistant') flush(entry.text)
				partial = undefined
				status = { ...status, ...lastInput([record]) }
			}
			if (entry) out.push({ type: 'entry', entry: placed(entry, place) })
		}
		const previous = live
		live = next.docs['pi.live'] as LiveState | undefined
		// An observation's words show only once they are a remark.
		const text = observing ? undefined : streamingText(live)
		if (text !== undefined) flush(text)
		partial = text
		for (const slot of observing ? [] : (live?.tools ?? [])) {
			if (
				slot.status !== 'running' ||
				previous?.tools?.some((t) => t.callId === slot.callId && t.status === 'running')
			)
				continue
			const answer = records.findLast((r) => r.kind === 'pi.assistant')
			const entry = answer && toEntry(answer)
			const call = entry?.kind === 'assistant' && entry.toolCalls.find((c) => c.id === slot.callId)
			if (call) out.push({ type: 'tool', callId: call.id, name: call.name, args: call.args })
		}
		status = observed({ ...status, ...activity(next, live) })
		if (snapshot) return [current()]
		if (JSON.stringify(status) !== before) out.push({ type: 'status', status })
		return out
	}

	/** Set the consolidation's state, which pi's events do not carry; returns what listeners see of it. */
	function consolidating(next: GhostStatus['consolidation']): TranscriptEvent[] {
		const { consolidation } = status
		if (next?.from === consolidation?.from && next?.running === consolidation?.running) return []

		status = { ...status, consolidation: next }
		return [{ type: 'status', status }]
	}

	return { current, apply, consolidating, measured, sessionId }
}

function streamingText(live?: LiveState) {
	const message = live?.generation?.message
	return message && text(message.content)
}

function activity(view: ConversationView, live?: LiveState) {
	const inbox = view.docs['pi.inbox'] as InboxState | undefined
	const usage = view.docs['pi.usage'] as UsageState | undefined
	return {
		busy: live?.run !== undefined,
		queued: inbox?.items.length ?? 0,
		usage: total(usage ?? { models: {}, tools: {} })
	}
}

/** Our record of one pi entry; undefined for bookkeeping the transcript does not show. */
export function toEntry(record: EntryRecord): TranscriptEntry | undefined {
	const entry = untimed(record)
	const timestamp = record.model?.[0]?.timestamp
	if (entry === undefined || timestamp === undefined) return entry
	return { ...entry, at: new Date(timestamp).toISOString() }
}

function untimed(record: EntryRecord): TranscriptEntry | undefined {
	const message = record.model?.[0]
	const id = record.id
	switch (record.kind) {
		case ASK: {
			if (message?.role !== 'user') return undefined
			const data = record.data as { id?: string; context?: string; origin?: object } | undefined
			// With an origin the words follow the line that says where they were asked from.
			if (data?.context === undefined && data?.origin === undefined)
				return { id, kind: 'user', text: text(message.content), askId: data?.id }
			const words = texts(message.content)[data?.origin === undefined ? 0 : 1] ?? ''
			return {
				id,
				kind: 'user',
				text: words,
				askId: data?.id,
				...(data?.context === undefined ? {} : { context: data.context })
			}
		}
		case 'pi.assistant': {
			if (message?.role !== 'assistant') return undefined
			const toolCalls = message.content.flatMap((block) =>
				block.type === 'toolCall' ? [{ id: block.id, name: block.name, args: block.arguments }] : []
			)
			const failed = message.stopReason === 'error' || message.stopReason === 'aborted'
			return {
				id,
				kind: 'assistant',
				text: text(message.content),
				toolCalls,
				...(failed ? { error: message.errorMessage ?? message.stopReason } : {})
			}
		}
		case 'pi.tool-result':
			return message?.role === 'toolResult'
				? {
						id,
						kind: 'tool',
						callId: message.toolCallId,
						name: message.toolName,
						text: text(message.content),
						isError: message.isError
					}
				: undefined
		case 'pi.reset':
			return message?.role === 'user'
				? { id, kind: 'reset', handoff: text(message.content) }
				: { id, kind: 'reset' }
		case 'pi.compaction':
			return message?.role === 'user'
				? { id, kind: 'compaction', summary: text(message.content) }
				: undefined
	}
	return undefined
}

function texts(content: Content): string[] {
	if (typeof content === 'string') return [content]
	return content.map((block) => (block.type === 'text' ? (block.text ?? '') : ''))
}

export function text(content: Content): string {
	return texts(content).join('')
}

function total(state: UsageState): GhostStatus['usage'] {
	const sum = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }
	for (const usage of [...Object.values(state.models), ...Object.values(state.tools)]) {
		sum.input += usage.input
		sum.output += usage.output
		sum.cacheRead += usage.cacheRead
		sum.cacheWrite += usage.cacheWrite
		sum.cost += usage.cost.total
	}
	return sum
}

/** Only the latest request. The session-wide usage counter adds every tool round. */
function lastInput(records: readonly EntryRecord[]) {
	const message = records.findLast((r) => r.kind === 'pi.assistant')?.model?.[0]
	const usage = message?.role === 'assistant' ? message.usage : undefined
	const input = usage && usage.input + usage.cacheRead + usage.cacheWrite
	return { lastInputTokens: input || undefined }
}
