// A window driven by its messages: what its views send, and what the app pushes.
import type { Client } from '@justfiles/app'
import { expect, test, vi } from 'vitest'
import type { Item, ReadApp, ReadState } from './app.ts'
import { openWindow } from './window.ts'

const item = (slug: string, over: Partial<Item> = {}): Item => ({
	slug,
	title: slug,
	doc: 'content.md',
	source: null,
	savedAt: 1,
	read: false,
	words: 0,
	...over
})

const library = (over: Partial<ReadState> = {}): ReadState => ({
	items: [item('a'), item('b')],
	current: 'a',
	showRead: false,
	selection: null,
	pending: [],
	failed: [],
	revision: 0,
	...over
})

// Every action waits until the test settles it.
function open(state: ReadState | null = library()) {
	const calls: { type: string; params: unknown; ok(): void; fail(message: string): void }[] = []
	const client = new Proxy({} as Client<ReadApp>, {
		get: (_target, type: string) => (params: unknown) =>
			new Promise<void>((resolve, reject) => {
				const fail = (message: string) => reject(new Error(message))
				calls.push({ type, params, ok: resolve, fail })
			})
	})
	const focusDraft = vi.fn()
	const local = openWindow(client, focusDraft)
	local.send({ type: 'state', state })
	const push = (over: Partial<ReadState>) => local.send({ type: 'state', state: library(over) })
	const ask = (slug: string) => {
		local.send({ type: 'remove', slug })
		return local.state.removal.question
	}
	const answer = (question: number, yes: boolean) => local.send({ type: 'answer', question, yes })
	const sent = () => calls.map(({ type, params }) => [type, params])
	return { local, calls, sent, push, ask, answer, focusDraft }
}

const settle = () => new Promise((resolve) => setTimeout(resolve))

test('a window opens before the app has state, and fills gaps in an older one', () => {
	const { local } = open(null)
	expect(local.state.model.items).toEqual([])
	const { failed: _failed, pending: _pending, ...older } = library()
	local.send({ type: 'state', state: older as ReadState })
	expect(local.state.model).toMatchObject({ current: 'a', failed: [], pending: [] })
})

test('a draft survives pushes and is saved once', async () => {
	const { local, calls, sent, push } = open()
	local.send({ type: 'submit' })
	local.send({ type: 'draft', value: ' # Note\nline two ' })
	push({ current: 'b', revision: 1 })
	expect(local.state.draft).toBe(' # Note\nline two ')
	local.send({ type: 'submit' })
	expect(local.state).toMatchObject({ draft: '', saving: 1 })
	local.send({ type: 'draft', value: 'next' })
	local.send({ type: 'submit' })
	expect(sent()).toEqual([['save', { input: '# Note\nline two' }]])
	calls[0]!.ok()
	await settle()
	expect(local.state).toMatchObject({ draft: 'next', saving: 0, notice: null })
})

test('a draft that could not be saved comes back to an empty field', async () => {
	const { local, calls } = open()
	local.send({ type: 'draft', value: 'first\n' })
	local.send({ type: 'submit' })
	calls[0]!.fail('offline')
	await settle()
	expect(local.state).toMatchObject({
		draft: 'first\n',
		unsent: [],
		saving: 0,
		notice: 'offline'
	})
	local.send({ type: 'dismiss' })
	expect(local.state).toMatchObject({ draft: 'first\n', notice: null })
})

test.each([
	'https://example.com/second',
	' # Second\n\nText ',
	' \n'
])('a failed URL leaves the newer draft %j as it is', async (newer) => {
	const { local, calls, sent } = open()
	const first = 'https://example.com/first'
	local.send({ type: 'draft', value: first })
	local.send({ type: 'submit' })
	local.send({ type: 'draft', value: newer })
	calls[0]!.fail('offline')
	await settle()
	expect(local.state).toMatchObject({ draft: newer, unsent: [first], notice: 'offline' })
	local.send({ type: 'submit' })
	expect(sent().slice(1)).toEqual(newer.trim() ? [['save', { input: newer.trim() }]] : [])
	expect(local.state.unsent).toEqual([first])
})

test('a kept draft outlives other work, and is retried once or discarded', async () => {
	const { local, calls, sent, push } = open()
	const fail = async (draft: string, newer: string) => {
		local.send({ type: 'draft', value: draft })
		local.send({ type: 'submit' })
		local.send({ type: 'draft', value: newer })
		calls.at(-1)!.fail('offline')
		await settle()
	}
	await fail('one', 'two')
	await fail('two', 'three')
	push({ revision: 1 })
	local.send({ type: 'dismiss' })
	expect(local.state).toMatchObject({ draft: 'three', unsent: ['one', 'two'], notice: null })

	local.send({ type: 'retry', draft: 'one' })
	local.send({ type: 'retry', draft: 'one' })
	local.send({ type: 'retry', draft: 'two' })
	expect(sent().slice(2)).toEqual([['save', { input: 'one' }]])
	expect(local.state).toMatchObject({ draft: 'three', unsent: ['two'], saving: 1 })
	calls.at(-1)!.fail('offline')
	await settle()
	expect(local.state).toMatchObject({ draft: 'three', unsent: ['two', 'one'] })

	local.send({ type: 'discard', draft: 'two' })
	local.send({ type: 'discard', draft: 'two' })
	local.send({ type: 'retry', draft: 'one' })
	calls.at(-1)!.ok()
	await settle()
	expect(local.state).toMatchObject({ draft: 'three', unsent: [], saving: 0, notice: null })
})

test('pastes overlap, and leave the draft alone when they fail', async () => {
	const { local, calls, sent } = open()
	local.send({ type: 'draft', value: 'mine' })
	local.send({
		type: 'paste',
		action: { type: 'save', params: { input: 'https://example.com' } }
	})
	local.send({
		type: 'paste',
		action: { type: 'savePdf', params: { name: 'a.pdf', data: 'JVBERg==' } }
	})
	expect(sent()).toEqual([
		['save', { input: 'https://example.com' }],
		['savePdf', { name: 'a.pdf', data: 'JVBERg==' }]
	])
	calls[0]!.ok()
	await settle()
	expect(local.state.saving).toBe(1)
	calls[1]!.fail('unreadable')
	await settle()
	expect(local.state).toMatchObject({ draft: 'mine', saving: 0, notice: 'unreadable' })
})

test('pasting instead of fetching empties the field and focuses it', () => {
	const { local, focusDraft, sent } = open()
	local.send({ type: 'draft', value: 'https://example.com' })
	local.send({ type: 'pasteInstead' })
	expect(local.state.draft).toBe('')
	expect(focusDraft).toHaveBeenCalledOnce()
	expect(sent()).toEqual([])
})

test('opening an item leaves the list, but an agent opening one does not', async () => {
	const { local, calls, sent, push } = open()
	local.send({ type: 'back' })
	push({ current: 'b' })
	expect(local.state.showList).toBe(true)
	local.send({ type: 'call', action: { type: 'setShowRead', params: { showRead: true } } })
	expect(local.state.showList).toBe(true)
	local.send({ type: 'call', action: { type: 'open', params: { slug: 'a' } } })
	expect(local.state.showList).toBe(false)
	expect(sent()).toEqual([
		['setShowRead', { showRead: true }],
		['open', { slug: 'a' }]
	])
	calls[1]!.fail('no kernel')
	await settle()
	expect(local.state.notice).toBe('no kernel')
})

test('a deletion is asked about once and sent once', () => {
	const { local, sent, ask, answer } = open()
	const cancelled = ask('a')
	answer(cancelled, false)
	answer(cancelled, true)
	expect(sent()).toEqual([])
	const question = ask('a')
	answer(question, true)
	answer(question, true)
	expect(local.state.removal.about).toBeNull()
	expect(sent()).toEqual([['remove', { slug: 'a' }]])
	ask('missing')
	expect(local.state.removal.about).toBeNull()
})

test('a question outlives unrelated pushes', () => {
	const { local, sent, push, ask, answer } = open()
	const question = ask('a')
	const { about } = local.state.removal
	push({ current: 'b', items: [item('b'), item('a', { read: true, key: 'f'.repeat(64) })] })
	expect(local.state.removal.about).toBe(about)
	answer(question, true)
	expect(sent()).toEqual([['remove', { slug: 'a' }]])
})

test.each([
	['is gone', [item('b')]],
	['gave its name to a later item', [item('a', { savedAt: 2, key: '0'.repeat(64) }), item('b')]],
	['has other content', [item('a', { key: '1'.repeat(64) }), item('b')]]
])('a question is withdrawn when its item %s', (_case, items) => {
	const { local, sent, push, ask, answer } = open(
		library({ items: [item('a', { key: '0'.repeat(64) }), item('b')] })
	)
	const question = ask('a')
	push({ items })
	expect(local.state.removal.about).toBeNull()
	answer(question, true)
	ask('b')
	answer(question, true)
	expect(local.state.removal.about?.slug).toBe('b')
	expect(sent()).toEqual([])
})

test('a closed window ignores what it was waiting for', async () => {
	const { local, calls } = open()
	local.send({ type: 'draft', value: 'note' })
	local.send({ type: 'submit' })
	local.dispose()
	const last = local.state
	calls[0]!.fail('late')
	await settle()
	expect(local.state).toBe(last)
})
