import type { ConversationId, EntryId, EntryRecord } from '@earendil-works/pi-durable'
import { expect, it, vi } from 'vitest'
import { ASK, createTranscript, OBSERVE } from './transcript.ts'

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
	const load = vi.fn(async () => ({
		records: [reset, missed, visible],
		reset: reset.id,
		observing: false
	}))
	const transcript = createTranscript({ records: [first], observing: false }, view, load)
	const changes = await transcript.apply({ ...view, before: missed.id, entries: [visible] })
	expect(changes).toMatchObject([
		{
			type: 'snapshot',
			transcript: { session: '0/3', entries: [{ kind: 'reset', id: 3 }, { id: 4 }, { id: 7 }] }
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

const observe = (id: number): EntryRecord => ({
	id: id as EntryId,
	conversationId: conversation.id,
	kind: OBSERVE,
	data: { id: `o${id}` },
	model: [{ role: 'user', content: 'batch', timestamp: 0 }]
})

const answer = (id: number, text: string, call?: string): EntryRecord => ({
	id: id as EntryId,
	conversationId: conversation.id,
	kind: 'pi.assistant',
	model: [
		{
			role: 'assistant',
			content: [
				{ type: 'text', text },
				...(call ? [{ type: 'toolCall' as const, id: call, name: 'bash', arguments: {} }] : [])
			],
			api: 'faux',
			provider: 'faux',
			model: 'faux-1',
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
			},
			stopReason: call ? 'toolUse' : 'stop',
			timestamp: 0
		}
	]
})

const running = (partial?: string, call?: string) => ({
	'pi.live': {
		run: { taskId: 1, inputs: [], turns: 0 },
		...(partial === undefined
			? {}
			: {
					generation: {
						attempt: 0,
						message: { role: 'assistant', content: [{ type: 'text', text: partial }] }
					}
				}),
		...(call === undefined ? {} : { tools: [{ callId: call, name: 'bash', status: 'running' }] })
	}
})

it('shows nothing of an observation live but its remark, and says it is observing', async () => {
	const view = { conversation, entries: [ask(1), answer(2, 'hi')], docs: {} }
	const transcript = createTranscript({ records: view.entries, observing: false }, view, vi.fn())

	const started = await transcript.apply({ ...view, entries: [observe(3)], docs: running('Hmm') })
	const working = await transcript.apply({
		...view,
		entries: [answer(4, 'Let me look.', 'c1')],
		docs: running(undefined, 'c1')
	})
	const typing = await transcript.apply({ ...view, entries: [], docs: running('Try x') })

	expect([...started, ...working, ...typing]).toEqual([
		{ type: 'status', status: expect.objectContaining({ busy: true, observing: true }) }
	])
	expect(transcript.current().transcript).toMatchObject({
		entries: [expect.objectContaining({ id: 1 }), expect.objectContaining({ id: 2 })]
	})
	const said = await transcript.apply({ ...view, entries: [answer(6, 'Try x.')], docs: {} })
	expect(said).toEqual([
		{ type: 'text', delta: 'Try x.' },
		{ type: 'entry', entry: expect.objectContaining({ id: 6, kind: 'assistant', text: 'Try x.' }) },
		{ type: 'status', status: expect.not.objectContaining({ observing: true }) }
	])
	expect(transcript.current().transcript.entries.map((entry) => entry.id)).toEqual([1, 2, 6])
})

it('keeps hiding the observation a watch gap or compaction cut the context into', async () => {
	const compaction: EntryRecord = {
		id: 9 as EntryId,
		conversationId: conversation.id,
		kind: 'pi.compaction',
		head: 5 as EntryId,
		model: [{ role: 'user', content: 'summary', timestamp: 0 }]
	}
	const view = { conversation, entries: [ask(1)], docs: {} }
	// The observation at 3 was summarized; 5 and 7 still answer it.
	const load = vi.fn(async () => ({
		records: [compaction, answer(5, 'Checking.', 'c1'), answer(7, 'Try x.')],
		observing: true
	}))
	const transcript = createTranscript({ records: view.entries, observing: false }, view, load)

	await transcript.apply({ ...view, before: 8 as EntryId, entries: [compaction] })

	expect(transcript.current().transcript.entries.map((entry) => entry.id)).toEqual([9, 7])
	expect(await transcript.apply({ ...view, entries: [ask(10)] })).toMatchObject([
		{ type: 'entry', entry: { id: 10, kind: 'user' } }
	])
})

it('places each entry in the workspace of the input it answers, live and in a snapshot', async () => {
	const from = (record: EntryRecord, workspace: string): EntryRecord => ({
		...record,
		data: { id: `x${record.id}`, origin: { workspace, cwd: '/', kb: null } }
	})
	const view = { conversation, entries: [answer(1, 'before'), from(ask(2), '/ken')], docs: {} }
	const transcript = createTranscript({ records: view.entries, observing: false }, view, vi.fn())
	const live = await transcript.apply({
		...view,
		entries: [answer(3, 'See /a.c.'), from(observe(4), '/jf'), answer(5, 'Try /b.c.'), ask(6)],
		docs: {}
	})
	const places = (entries: { id: number; workspace?: string }[]) =>
		entries.map(({ id, workspace }) => [id, workspace])
	const expected = [
		[3, '/ken'],
		[5, '/jf'],
		[6, undefined]
	]
	expect(places(live.flatMap((event) => (event.type === 'entry' ? [event.entry] : [])))).toEqual(
		expected
	)
	expect(places(transcript.current().transcript.entries)).toEqual([
		[1, undefined],
		[2, '/ken'],
		...expected
	])
})

it('keeps the workspace of an answer whose input a compaction or watch gap cut off', async () => {
	const from = (record: EntryRecord, workspace: string): EntryRecord => ({
		...record,
		data: { id: `x${record.id}`, origin: { workspace, cwd: '/', kb: null } }
	})
	const compaction = (id: number, head: number): EntryRecord => ({
		id: id as EntryId,
		conversationId: conversation.id,
		kind: 'pi.compaction',
		head: head as EntryId,
		model: [{ role: 'user', content: 'summary', timestamp: 0 }]
	})
	const places = (entries: readonly { id: number; workspace?: string }[]) =>
		entries.map(({ id, workspace }) => [id, workspace])
	const view = { conversation, entries: [from(ask(1), '/ken'), answer(2, 'See /a.c.')], docs: {} }
	// The ask at 1 is summarized; the answer at 2 is kept.
	const transcript = createTranscript(
		{ records: view.entries, observing: false },
		view,
		vi.fn(async () => ({
			records: [compaction(9, 2), answer(2, 'See /a.c.')],
			observing: false,
			place: '/jf'
		}))
	)
	await transcript.apply({ ...view, entries: [compaction(3, 2)] })
	expect(places(transcript.current().transcript.entries)).toEqual([
		[3, '/ken'],
		[2, '/ken']
	])
	// A watch gap recovers the context with the workspace of the input before it.
	await transcript.apply({ ...view, before: 8 as EntryId, entries: [compaction(9, 2)] })
	expect(places(transcript.current().transcript.entries)).toEqual([
		[9, '/jf'],
		[2, '/jf']
	])
})
