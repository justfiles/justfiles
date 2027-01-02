// The regions as data: each control is found by key and its message fed back to a window.
import type { Client } from '@justfiles/app'
import type { ViewNode } from '@justfiles/app/view'
import { expect, test } from 'vitest'
import type { Item, ReadApp, ReadState } from './app.ts'
import { adder, itemActions, items, notice, recoverFailed, removal, title } from './view.ts'
import { openWindow, type ReadMessage } from './window.ts'

type Node = ViewNode<ReadMessage>

const item = (slug: string, over: Partial<Item> = {}): Item => ({
	slug,
	title: slug.toUpperCase(),
	doc: 'content.md',
	source: null,
	savedAt: Date.now(),
	read: false,
	words: 0,
	...over
})

function open(over: Partial<ReadState> = {}) {
	const sent: unknown[] = []
	const client = new Proxy({} as Client<ReadApp>, {
		get: (_target, type: string) => async (params: unknown) => {
			sent.push([type, params])
		}
	})
	const local = openWindow(client, () => {})
	local.send({
		type: 'state',
		state: {
			items: [item('a', { words: 1200 }), item('b', { read: true, doc: 'b.PDF' })],
			current: 'a',
			showRead: false,
			selection: null,
			pending: [],
			failed: [],
			revision: 0,
			...over
		}
	})
	return { local, sent }
}

function nodes(node: Node): Node[] {
	const children = 'children' in node ? node.children : []
	return [node, ...children.flatMap((child) => (child ? nodes(child) : []))]
}
const words = (node: Node) =>
	nodes(node).flatMap((each) => (each.type === 'text' ? each.value : []))
function button(node: Node, key: string) {
	const found = nodes(node).find((each) => each.key === key)
	if (found?.type !== 'button') throw new Error(`No button ${key}`)
	return found
}

test('every region is plain data', () => {
	const { local } = open()
	const { state } = local
	const failed = { url: 'https://example.com', error: 'no' }
	for (const region of [
		title(state),
		adder(state),
		items(state),
		itemActions(item('a')),
		recoverFailed(failed),
		removal(1, item('a')),
		notice({ ...state, notice: 'no', unsent: ['one\ntwo'] })
	])
		expect(JSON.parse(JSON.stringify(region))).toEqual(region)
})

test('the add field and its button send the same draft', () => {
	const { local, sent } = open()
	expect(button(adder(local.state), 'save').disabled).toBe(true)
	const draft = () => {
		const found = nodes(adder(local.state)).find((node) => node.key === 'draft')
		if (found?.type !== 'field') throw new Error('No draft field')
		return found
	}
	expect(draft()).toMatchObject({ multiline: true, label: 'URL or markdown' })
	local.send({ ...draft().change, value: 'one\ntwo' } as ReadMessage)
	expect(draft().change.value).toBe('one\ntwo')
	const save = button(adder(local.state), 'save')
	expect(save.disabled).toBe(false)
	expect(save.press).toEqual(draft().submit)
	local.send(save.press)
	expect(sent).toEqual([['save', { input: 'one\ntwo' }]])
	expect(button(adder(local.state), 'save')).toMatchObject({
		disabled: true,
		children: [{ value: 'Saving' }]
	})
})

test('a draft that failed behind another one offers its own retry', () => {
	const { local, sent } = open()
	expect(notice(local.state)).toBeNull()
	const region = notice({ ...local.state, notice: 'offline', unsent: ['# Older\n\nText'] })!
	expect(words(region)).toEqual(['offline', 'Dismiss', 'Not saved: # Older', 'Retry', 'Discard'])
	const retry = nodes(region).find((node) => node.type === 'button' && node.press.type === 'retry')
	expect(retry).toMatchObject({ press: { draft: '# Older\n\nText' }, disabled: false })
	expect(sent).toEqual([])
})

test('the list follows the shared read filter and marks the open item', () => {
	const { local, sent } = open()
	expect(words(title(local.state))).toEqual(['Read', '1 unread', '1 read'])
	expect(words(items(local.state))).toEqual(['A', `today · ${(1200).toLocaleString()} words`])
	expect(button(items(local.state), 'a').current).toBe(true)
	local.send(button(title(local.state), 'show-read').press)
	expect(sent).toEqual([['setShowRead', { showRead: true }]])

	local.send({ type: 'state', state: { ...local.state.model, showRead: true } })
	expect(button(title(local.state), 'show-read').pressed).toBe(true)
	expect(words(items(local.state)).slice(2)).toEqual(['B', 'today', 'pdf'])
	local.send(button(items(local.state), 'b').press)
	expect(sent.at(-1)).toEqual(['open', { slug: 'b' }])
})

test('an empty list says why, unless a save is still to be settled', () => {
	expect(words(title(open({ items: [] }).local.state))).toEqual(['Read', '0 unread'])
	expect(words(items(open({ items: [item('b', { read: true })] }).local.state))[0]).toBe(
		'All caught up'
	)
	expect(words(items(open({ items: [], showRead: true }).local.state))[0]).toBe('Nothing saved yet')
	const pending = [{ url: 'https://example.com', startedAt: 1 }]
	expect(words(items(open({ items: [], pending }).local.state))).toEqual([])
})

test('Delete asks, and only the dialog deletes', () => {
	const { local, sent } = open()
	const actions = itemActions(item('a'))
	local.send(button(actions, 'set-read').press)
	local.send(button(actions, 'delete').press)
	expect(sent).toEqual([['setRead', { slug: 'a', read: true }]])
	const { question, about } = local.state.removal
	const dialog = removal(question, about!)
	expect(words(dialog)[0]).toBe('Delete "A"?')
	local.send(button(dialog, 'confirm').press)
	local.send(button(dialog, 'confirm').press)
	expect(sent.slice(1)).toEqual([['remove', { slug: 'a' }]])
})
