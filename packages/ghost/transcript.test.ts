import type { ConversationId, EntryId, EntryRecord } from '@earendil-works/pi-durable'
import { expect, it, vi } from 'vitest'
import { ASK, createTranscript } from './transcript.ts'

const conversation = { id: 1 as ConversationId }
const ask = (id: number): EntryRecord => ({
	id: id as EntryId,
	conversationId: conversation.id,
	kind: ASK,
	model: [{ role: 'user', content: String(id), timestamp: 0 }]
})

it('replaces the transcript after a watch gap, including a reset outside the window', async () => {
	const first = ask(1)
	const reset: EntryRecord = {
		id: 3 as EntryId,
		conversationId: conversation.id,
		kind: 'pi.reset',
		head: 3 as EntryId
	}
	const missed = ask(4)
	const visible = ask(7)
	const view = { conversation, entries: [first], docs: {} }
	const load = vi.fn(async () => [reset, missed, visible])
	const transcript = createTranscript([first], view, load)
	const changes = await transcript.apply({ ...view, before: missed.id, entries: [visible] })
	expect(changes).toMatchObject([
		{
			type: 'snapshot',
			transcript: { entries: [{ kind: 'reset', id: 3 }, { id: 4 }, { id: 7 }] }
		}
	])
	expect(load).toHaveBeenCalledWith(visible.id)
	const next = ask(9)
	expect(await transcript.apply({ ...view, before: visible.id, entries: [next] })).toMatchObject([
		{ type: 'entry', entry: { id: 9 } }
	])
	expect(load).toHaveBeenCalledTimes(1)
	expect(transcript.current().transcript.entries.map((entry) => entry.id)).toEqual([3, 4, 7, 9])
})
