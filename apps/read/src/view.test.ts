// The whole screen as data: each control is found in the tree and its message fed back to a
// window.
import type { Client } from '@justfiles/app'
import { find, type ViewNode } from '@justfiles/app/view'
import { expect, test } from 'vitest'
import type { Item, ReadApp, ReadState } from './app.ts'
import { type Page, screen } from './view.ts'
import { openWindow, type ReadMessage } from './window.ts'

type Node = ViewNode<ReadMessage>
type By = Parameters<typeof find>[1]

const now = Date.UTC(2026, 0, 10)
const item = (slug: string, over: Partial<Item> = {}): Item => ({
	slug,
	title: slug.toUpperCase(),
	doc: 'content.md',
	source: null,
	savedAt: now,
	read: false,
	words: 0,
	...over
})

function open(over: Partial<ReadState> = {}, fails = false) {
	const sent: unknown[] = []
	const client = new Proxy({} as Client<ReadApp>, {
		get: (_target, type: string) => async (params: unknown) => {
			sent.push([type, params])
			if (fails) throw new Error('offline')
		}
	})
	const local = openWindow(client, () => sent.push('focus'))
	const push = (next: Partial<ReadState>) =>
		local.send({ type: 'state', state: { ...local.state.model, ...next } })
	push({ items: [item('a', { words: 1200 }), item('b', { read: true, doc: 'b.PDF' })], ...over })
	let page: Page = 'markdown'
	const tree = () => screen(local.state, page, now)
	const get = (by: By, within: Node = tree()) => {
		const found = find(within, by)
		if (!found) throw new Error(`Nothing is ${JSON.stringify(by)}`)
		return found
	}
	const button = (by: By, within?: Node) => {
		const found = get(by, within)
		if (found.type !== 'button') throw new Error(`${JSON.stringify(by)} is a ${found.type}`)
		return found
	}
	return {
		local,
		sent,
		push,
		tree,
		get,
		button,
		show: (next: Page) => {
			page = next
		},
		has: (by: By) => find(tree(), by) !== null,
		press(by: By, within?: Node) {
			const found = button(by, within)
			expect(found.disabled).toBeFalsy()
			local.send(found.press)
		},
		type(value: string) {
			const draft = get({ name: 'draft' })
			if (draft.type !== 'field') throw new Error('No draft field')
			local.send({ ...draft.change, value } as ReadMessage)
		}
	}
}

const settle = () => new Promise((resolve) => setTimeout(resolve))

function words(node: Node): string[] {
	if (node.type === 'text') return [node.value]
	return 'children' in node ? node.children.flatMap((child) => (child ? words(child) : [])) : []
}

const url = 'https://www.example.com/post'

test('every screen is plain data', () => {
	const { local, tree, show, press, push } = open({
		current: 'a',
		pending: [{ url, startedAt: 1 }],
		failed: [{ url, error: 'no' }]
	})
	const plain = () => expect(JSON.parse(JSON.stringify(tree()))).toEqual(tree())
	local.send({ type: 'failed', error: 'no' })
	press({ name: 'delete' })
	for (const page of ['loading', 'markdown', 'pdf', { error: 'gone' }] as const) {
		show(page)
		plain()
	}
	push({ current: null })
	plain()
})

test('the add field and its button send the same draft', () => {
	const { sent, get, button, press, type } = open()
	expect(button({ name: 'save' }).disabled).toBe(true)
	expect(get({ name: 'draft' })).toMatchObject({ multiline: true, label: 'URL or markdown' })
	type('one\ntwo')
	expect(get({ name: 'draft' })).toMatchObject({
		change: { value: 'one\ntwo' },
		submit: button({ name: 'save' }).press
	})
	press({ name: 'save' })
	expect(sent).toEqual([['save', { input: 'one\ntwo' }]])
	expect(button({ name: 'save' })).toMatchObject({
		disabled: true,
		children: [{ value: 'Saving' }]
	})
})

test('drafts that failed behind another one are retried one by one', async () => {
	const { sent, tree, get, press, type, has } = open({}, true)
	for (const draft of ['# Older\n\nText', 'two']) {
		type(draft)
		press({ name: 'save' })
		type('newer')
		await settle()
	}
	expect(words(get({ name: 'notice' }))).toEqual([
		...['offline', 'Dismiss'],
		...['Not saved: # Older', 'Retry', 'Discard'],
		...['Not saved: two', 'Retry', 'Discard']
	])
	expect(get({ name: 'notice' })).toMatchObject({ role: 'alert' })
	press({ name: 'discard' }, get({ name: 'unsent', key: '# Older\n\nText' }))
	expect(has({ key: '# Older\n\nText' })).toBe(false)
	press({ name: 'retry' }, get({ name: 'unsent', key: 'two' }))
	expect(sent.at(-1)).toEqual(['save', { input: 'two' }])
	expect(has({ name: 'notice' })).toBe(false)
	expect(get({ name: 'draft' })).toMatchObject({ change: { value: 'newer' } })
	expect(words(tree())).not.toContain('offline')
})

test('the list follows the shared read filter and marks the open item', () => {
	const { sent, push, get, button, press } = open({ current: 'a' })
	expect(words(get({ name: 'list-title' }))).toEqual(['Read', '1 unread', '1 read'])
	expect(words(get({ name: 'items' }))).toEqual(['A', `today · ${(1200).toLocaleString()} words`])
	expect(button({ key: 'a' }).current).toBe(true)
	press({ name: 'show-read' })
	expect(sent).toEqual([['setShowRead', { showRead: true }]])

	push({ showRead: true })
	expect(button({ name: 'show-read' }).pressed).toBe(true)
	expect(words(get({ name: 'items' })).slice(2)).toEqual(['B', 'today', 'pdf'])
	press({ key: 'b' })
	expect(sent.at(-1)).toEqual(['open', { slug: 'b' }])
})

test('an empty list says why, unless a save is still to be settled', () => {
	const empties = (over: Partial<ReadState>) => words(open(over).get({ name: 'items' }))[0]
	expect(words(open({ items: [] }).get({ name: 'list-title' }))).toEqual(['Read', '0 unread'])
	expect(empties({ items: [item('b', { read: true })] })).toBe('All caught up')
	expect(empties({ items: [], showRead: true })).toBe('Nothing saved yet')
	expect(empties({ items: [], pending: [{ url, startedAt: 1 }] })).toBeUndefined()
})

test('a URL being fetched is listed, and one that failed offers each way on', () => {
	const { sent, push, get, button, press } = open({ pending: [{ url, startedAt: 1 }] })
	expect(words(get({ name: 'pending' }))).toEqual(['example.com', 'fetching'])
	const items = get({ name: 'items' }).key
	push({ pending: [], failed: [{ url, error: 'HTTP 404' }] })
	expect(get({ name: 'items' }).key).toBe(items)
	const row = get({ name: 'failed', key: url })
	expect(words(row).slice(0, 2)).toEqual(['example.com', 'HTTP 404'])
	expect(button({ name: 'original' }, row).href).toBe(url)
	for (const name of ['retry', 'original', 'dismiss', 'paste-instead']) press({ name }, row)
	expect(sent).toEqual([
		['save', { input: url }],
		['openUrl', { url }],
		['dismissFailed', { url }],
		'focus'
	])
})

test('the list and article use the same time for relative dates', () => {
	const { get } = open({ current: 'a', items: [item('a', { savedAt: now - 86_400_000 })] })
	expect(words(get({ name: 'item' }))).toContain('yesterday')
	expect(words(get({ name: 'kicker' }))).toEqual(['pasted · yesterday'])
})

test('a narrow window shows the open item until Back', () => {
	const { sent, tree, push, press } = open()
	expect(tree().name).toBe('browsing')
	push({ current: 'a' })
	expect(tree().name).toBe('reading')
	press({ name: 'back' })
	expect(tree().name).toBe('browsing')
	press({ key: 'a' })
	expect(tree().name).toBe('reading')
	expect(sent).toEqual([['open', { slug: 'a' }]])
})

test('the document pane follows its item and what has loaded', () => {
	const { push, show, get, has } = open()
	const pane = () => words(get({ name: 'doc-pane' }))
	expect(pane()[0]).toBe('A quiet reading list')
	push({ current: 'a' })
	expect(get({ name: 'reader' })).toMatchObject({ key: 'a', role: 'article' })
	expect(get({ name: 'markdown' })).toMatchObject({ type: 'surface', id: 'a', key: 'a' })
	expect(words(get({ name: 'reader' }))).toEqual([
		`pasted · today · ${(1200).toLocaleString()} words`,
		'A'
	])
	show('loading')
	expect(pane()).toContain('Opening document')
	show({ error: 'gone' })
	expect(pane().slice(-2)).toEqual(['Could not open this item', 'gone'])
	show('pdf')
	push({ current: 'b' })
	expect(get({ name: 'pdf' })).toMatchObject({ type: 'surface', id: 'b' })
	expect(has({ name: 'reader' })).toBe(false)
	expect(pane()).toContain('hidden from list')
	push({ showRead: true })
	expect(pane()).not.toContain('hidden from list')
})

test('the original opens at its address, or is disabled without one', () => {
	const { sent, push, button, press, get } = open({ items: [item('a', { source: url })] })
	push({ current: 'a' })
	expect(words(get({ name: 'source' }))).toEqual(['example.com'])
	expect(button({ name: 'open-original' }).href).toBe(url)
	press({ name: 'open-original' })
	expect(sent).toEqual([['openUrl', { url }]])
	push({ items: [item('a')] })
	expect(button({ name: 'open-original' }).disabled).toBe(true)
})

test('Delete asks, and only the dialog deletes', () => {
	const { sent, get, button, press, has } = open({ current: 'a' })
	press({ name: 'set-read' })
	press({ name: 'delete' })
	expect(sent).toEqual([['setRead', { slug: 'a', read: true }]])
	expect(get({ name: 'confirm' })).toMatchObject({
		role: 'alertdialog',
		modal: true,
		label: 'Delete "A"?'
	})
	const twice = button({ name: 'confirm-delete' }).press
	press({ name: 'confirm-delete' })
	expect(has({ name: 'confirm' })).toBe(false)
	press({ name: 'delete' })
	expect(sent.slice(1)).toEqual([['remove', { slug: 'a' }]])
	// The button of an answered question does nothing to the next one.
	expect(twice).not.toEqual(button({ name: 'confirm-delete' }).press)
})

test('Escape cancels, and a replaced item takes its question with it', () => {
	const { local, sent, push, get, press, has } = open({ current: 'a' })
	const ask = () => {
		press({ name: 'delete' })
		const dialog = get({ name: 'confirm' })
		if (dialog.type !== 'stack') throw new Error('No dialog')
		return dialog
	}
	const { keys } = ask()
	expect(keys?.Escape).toMatchObject({ type: 'answer', yes: false })
	local.send(keys!.Escape!)
	expect(has({ name: 'confirm' })).toBe(false)

	const stale = ask()
	push({ items: [item('a', { savedAt: 2 })] })
	expect(has({ name: 'confirm' })).toBe(false)
	press({ name: 'delete' })
	press({ name: 'confirm-delete' }, stale)
	expect(has({ name: 'confirm' })).toBe(true)
	expect(sent).toEqual([])
})
