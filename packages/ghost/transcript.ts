import type {
	ConversationView,
	EntryId,
	EntryRecord,
	InboxState,
	LiveState,
	UsageState
} from '@earendil-works/pi-durable'
import type { GhostStatus, Transcript, TranscriptEntry, TranscriptEvent } from './types.ts'

/**
 * The entry kind of an ask: a user message whose data holds the asking client's cwd, and its
 * context when it has one. With context, the message is two text blocks: the words, then it.
 */
export const ASK = 'ghost.ask'

type Content = readonly { type: string; text?: string }[] | string

// Pi publishes a sliding window of entries and the current state of the run.
// Keep the active transcript across window shifts, emitting only changes to clients.
export function createTranscript(
	initial: readonly EntryRecord[],
	view: ConversationView,
	loadAt: (at: EntryId) => Promise<readonly EntryRecord[]>
) {
	let records = [...initial]
	let newest = view.entries.at(-1)?.id ?? view.before ?? 0
	let live = view.docs['pi.live'] as LiveState | undefined
	let partial = streamingText(live)
	let status: GhostStatus = { ...activity(view, live), ...lastInput(records) }

	function measured(next: NonNullable<GhostStatus['context']>): TranscriptEvent[] {
		if (JSON.stringify(next) === JSON.stringify(status.context)) return []
		status = { ...status, context: next }
		return [{ type: 'status', status }]
	}

	function current(): Extract<TranscriptEvent, { type: 'snapshot' }> {
		const entries = records.map(toEntry).filter((entry) => entry !== undefined)
		const transcript: Transcript = partial === undefined ? { entries } : { entries, partial }
		return { type: 'snapshot', transcript, status }
	}

	async function apply(next: ConversationView): Promise<TranscriptEvent[]> {
		// A folded watch update can skip past a reset or compaction. Recover the active
		// context at this revision so a later commit cannot appear twice.
		if (next.before !== undefined && next.before > newest) {
			const at = next.entries.at(-1)?.id ?? next.before
			records = [...(await loadAt(at))]
			newest = at
			live = next.docs['pi.live'] as LiveState | undefined
			partial = streamingText(live)
			status = { ...status, ...activity(next, live), ...lastInput(records) }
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
			if (record.head !== undefined) {
				const head = record.head
				records = [record, ...records.filter((r) => r.head === undefined && r.id >= head)]
				status = { ...status, ...lastInput(records) }
				snapshot = true
				continue
			}
			records.push(record)
			const entry = toEntry(record)
			if (entry?.kind === 'assistant') {
				flush(entry.text)
				partial = undefined
				status = { ...status, ...lastInput([record]) }
			}
			if (entry) out.push({ type: 'entry', entry })
		}
		const previous = live
		live = next.docs['pi.live'] as LiveState | undefined
		const text = streamingText(live)
		if (text !== undefined) flush(text)
		partial = text
		for (const slot of live?.tools ?? []) {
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
		status = { ...status, ...activity(next, live) }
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

	return { current, apply, consolidating, measured }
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
			const data = record.data as { id?: string; context?: string } | undefined
			if (data?.context === undefined)
				return { id, kind: 'user', text: text(message.content), askId: data?.id }
			const words = texts(message.content)[0] ?? ''
			return { id, kind: 'user', text: words, askId: data.id, context: data.context }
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
