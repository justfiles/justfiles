// The window without a browser: each control is found in the tree, its message goes to the
// window's own rules, and what the window asks the app for is recorded.
import { createLocal } from '@justfiles/app'
import { find, type ViewNode } from '@justfiles/app/view'
import { expect, test } from 'vitest'
import type { Entry } from './app.ts'
import { matchNotes } from './notes.ts'
import { hover, type Shown, screen } from './view.ts'
import { notesWindow, type WindowEffect, type WindowMessage } from './window.ts'

type Node = ViewNode<WindowMessage>
type By = Parameters<typeof find>[1]

const now = Date.UTC(2026, 0, 10)
const entry = (path: string, type: Entry['type'] = 'file'): Entry => ({
	path,
	type,
	title: path,
	mtime: (now - 3 * 60_000) * 1e6
})
const listing = [
	entry('/Trips', 'dir'),
	entry('/Ideas', 'dir'),
	entry('/Trips/Kyoto trip.md'),
	entry('/Ideas/Kyoto trip.md'),
	entry('/Boat.md')
]

function open(over: Partial<Omit<Shown, 'window' | 'matches'>> = {}) {
	const asked: WindowEffect[] = []
	const local = createLocal(notesWindow, (effect) => asked.push(effect))
	let rest = {
		openPath: null,
		name: null,
		path: null,
		conflict: false,
		scratch: { text: 'first line\nmore', ready: true },
		entries: listing,
		status: null,
		mac: true,
		now,
		...over
	} as Omit<Shown, 'window' | 'matches'>
	const shown = (): Shown => ({
		...rest,
		window: local.state,
		matches: matchNotes(
			rest.entries.filter((item) => item.type === 'file'),
			local.state.query.trim()
		)
	})
	const tree = () => screen(shown())
	const get = (by: By): Node => {
		const found = find(tree(), by)
		if (!found) throw new Error(`Nothing is ${JSON.stringify(by)}`)
		return found
	}
	const field = (name: string) => {
		const found = get({ name })
		if (found.type !== 'field') throw new Error(`${name} is a ${found.type}`)
		return found
	}
	const button = (by: By) => {
		const found = get(by)
		if (found.type !== 'button') throw new Error(`${JSON.stringify(by)} is a ${found.type}`)
		return found
	}
	const give = (message: WindowMessage | undefined) => {
		if (message) local.send(message)
	}
	return {
		local,
		asked,
		shown,
		tree,
		get,
		field,
		button,
		has: (by: By) => find(tree(), by) !== null,
		push: (next: Partial<typeof rest>) => {
			rest = { ...rest, ...next }
		},
		press(by: By) {
			const found = button(by)
			expect(found.disabled).toBeFalsy()
			local.send(found.press)
		},
		type: (name: string, value: string) =>
			give({ ...field(name).change, value } as unknown as WindowMessage),
		enter: (name: string) => give(field(name).submit),
		key: (name: string, key: 'ArrowDown' | 'ArrowUp' | 'Delete' | 'Escape') =>
			give(field(name).keys?.[key]),
		focus: (name: string) => give(field(name).focus),
		blur: (name: string) => give(field(name).blur),
		// What the highlighted row says.
		get lit() {
			return words(tree(), true).join(' ')
		}
	}
}

function words(node: Node, lit = false): string[] {
	if (node.type === 'text') return lit ? [] : [node.value]
	if (!('children' in node)) return []
	const within = lit && !(node.type === 'button' && node.tone === 'accent')
	return node.children.flatMap((child) => (child ? words(child, within) : []))
}

const note = { openPath: '/Trips/Kyoto trip.md', path: '/Trips/Kyoto trip.md', name: 'Kyoto trip' }

test('every screen is plain data', () => {
	const w = open({ status: 'Saved', conflict: true })
	const plain = () => expect(JSON.parse(JSON.stringify(w.tree()))).toEqual(w.tree())
	plain()
	w.focus('search')
	w.type('search', 'Kyoto')
	plain()
	w.type('search', 'a/b')
	plain()
	w.press({ name: 'toggle-list' })
	plain()
	w.press({ name: 'save-as' })
	plain()
	w.push(note)
	w.press({ name: 'move-button' })
	plain()
})

test('the editor keeps its place while everything around it changes', () => {
	const w = open()
	const places = new Set<string>()
	const place = () => {
		const path: string[] = []
		const walk = (node: Node, at: string) => {
			if (node.name === 'editor') path.push(`${at}:${node.key}`)
			if ('children' in node)
				for (const [i, child] of node.children.entries())
					if (child) walk(child as Node, `${at}/${child.key ?? i}`)
		}
		walk(w.tree(), '')
		places.add(path.join())
	}
	place()
	w.focus('search')
	place()
	w.press({ name: 'toggle-list' })
	place()
	w.press({ name: 'save-as' })
	place()
	w.push({ ...note, status: 'Saved', conflict: true })
	place()
	w.type('title', 'a/b')
	w.enter('title')
	place()
	w.local.send({ type: 'named', ok: false, problem: 'no', refocus: true })
	place()
	expect([...places]).toHaveLength(1)
})

test('Return sends what a click on the highlighted row sends', () => {
	const w = open()
	w.focus('search')
	expect(w.asked).toEqual([{ type: 'refresh' }])
	w.type('search', 'kyoto')
	expect(w.lit).toBe('Trips/Kyoto trip 3m')
	w.key('search', 'ArrowDown')
	expect(w.field('search').submit).toEqual(
		w.button({ name: 'result', key: '/Ideas/Kyoto trip.md' }).press
	)
	w.key('search', 'ArrowDown')
	w.key('search', 'ArrowDown')
	expect(w.lit).toBe('Create “kyoto” Return')
	expect(w.field('search').submit).toEqual(w.button({ name: 'result', key: 'create' }).press)
	w.enter('search')
	w.key('search', 'ArrowUp')
	w.enter('search')
	expect(w.asked.slice(1)).toEqual([
		{ type: 'create', title: 'kyoto' },
		{ type: 'open', path: '/Ideas/Kyoto trip.md' }
	])
	// Typing starts again from the best match, and leaving the field drops the highlight.
	w.type('search', 'kyo')
	expect(w.lit).toBe('Trips/Kyoto trip 3m')
	w.blur('search')
	expect(w.lit).toBe('')
})

test('a listing that shrinks keeps the highlight on a row, and never turns it into a create', () => {
	const w = open()
	w.focus('search')
	w.key('search', 'ArrowDown')
	w.key('search', 'ArrowDown')
	expect(w.lit).toBe('Boat 3m')
	w.push({ entries: listing.slice(0, 3) })
	expect(w.lit).toBe('Trips/Kyoto trip 3m')
	w.enter('search')
	expect(w.asked.at(-1)).toEqual({ type: 'open', path: '/Trips/Kyoto trip.md' })
	w.push({ entries: [] })
	expect(w.field('search').submit).toBeUndefined()
	w.key('search', 'ArrowDown')
	w.push({ entries: listing })
	expect(w.lit).toBe('Trips/Kyoto trip 3m')
})

test('Delete removes the highlighted note and nothing else', () => {
	const w = open()
	w.focus('search')
	w.type('search', 'boat')
	w.key('search', 'Delete')
	expect(w.asked.at(-1)).toEqual({ type: 'remove', path: '/Boat.md' })
	w.key('search', 'ArrowDown')
	const before = [w.asked.length, w.local.state] as const
	w.key('search', 'Delete')
	expect([w.asked.length, w.local.state]).toEqual(before)
})

test('the pointer highlights the row the host names', () => {
	const w = open()
	w.focus('search')
	w.type('search', 'kyoto')
	const enter = (name?: string, key?: string) => {
		const message = hover(w.shown(), name, key)
		if (message) w.local.send(message)
		return w.lit
	}
	expect(enter('result', 'create')).toBe('Create “kyoto” Return')
	expect(enter('result', '/Ideas/Kyoto trip.md')).toBe('Ideas/Kyoto trip 3m')
	// The scratch, a control and a row already gone leave it alone.
	for (const [name, key] of [['scratch', 'scratch'], ['toggle-list'], ['result', '/Gone.md']])
		expect(enter(name, key)).toBe('Ideas/Kyoto trip 3m')
})

test('a name that cannot be used is explained where it was typed, never offered', () => {
	const w = open()
	w.focus('search')
	w.type('search', 'x/y')
	expect(w.has({ key: 'create' })).toBe(false)
	expect(w.get({ name: 'empty' })).toMatchObject({
		tone: 'danger',
		value: expect.stringMatching(/^Cannot create “x\/y” — a name cannot contain/)
	})
	expect(w.field('search').submit).toBeUndefined()
})

test('docking the list moves the search into the pane and puts the dropdown away', () => {
	const w = open()
	w.focus('search')
	expect(w.has({ name: 'results' })).toBe(true)
	w.key('search', 'Escape')
	expect(w.has({ name: 'results' })).toBe(false)
	expect(w.asked.at(-1)).toEqual({ type: 'edit' })

	w.press({ name: 'toggle-list' })
	expect(w.asked.at(-1)).toEqual({ type: 'listToggled', open: true })
	expect([w.has({ name: 'bar' }), w.has({ name: 'tree' })]).toEqual([false, true])
	// The tree shows the matches, so only the offer has a row here.
	w.focus('search')
	w.type('search', 'boat')
	expect(w.has({ key: '/Boat.md' })).toBe(false)
	expect(w.has({ name: 'result', key: 'create' })).toBe(true)
	w.press({ name: 'toggle-list' })
	expect(w.has({ name: 'results' })).toBe(false)
	expect(w.field('search').change).toMatchObject({ value: 'boat' })
})

test('the scratch row says what waits there and marks where the window is', () => {
	const w = open()
	w.focus('search')
	expect(words(w.get({ name: 'scratch' }))).toEqual(['Scratch', 'first line', '⌘J'])
	expect(w.button({ name: 'scratch' }).current).toBe(true)
	w.push({ ...note, scratch: { text: ' \n', ready: true }, mac: false })
	expect(words(w.get({ name: 'scratch' }))).toEqual(['Scratch', 'empty', 'Ctrl+J'])
	expect(w.button({ name: 'scratch' }).current).toBeUndefined()
	expect(w.button({ key: '/Trips/Kyoto trip.md' }).current).toBe(true)
	w.press({ name: 'scratch' })
	expect(w.asked.at(-1)).toEqual({ type: 'scratch' })
})

const landed = { type: 'named', ok: true, refocus: true } as const

test('a name is sent once, however often it is submitted while it is on its way', () => {
	const w = open(note)
	w.type('title', 'Nara')
	w.enter('title')
	expect(w.field('title')).toMatchObject({ readOnly: true, change: { value: 'Nara' } })
	w.enter('title')
	w.blur('title')
	w.local.send({ type: 'keep' })
	// Not even an edit the lock let through makes another draft.
	w.type('title', 'Osaka')
	expect(w.asked).toEqual([{ type: 'name', name: 'Nara', keep: true }])
	expect(w.local.state.draft?.value).toBe('Nara')

	w.local.send(landed)
	w.blur('title')
	expect(w.asked.slice(1)).toEqual([{ type: 'edit', caret: 'start' }])
	expect(w.field('title')).toMatchObject({ readOnly: false, change: { value: 'Kyoto trip' } })

	// Leaving the field sends it as well, and leaves the focus where it went.
	w.type('title', 'Osaka')
	w.blur('title')
	w.blur('title')
	w.local.send({ ...landed, refocus: false })
	expect(w.asked.slice(2)).toEqual([{ type: 'name', name: 'Osaka', keep: false }])
})

test('a name that did not land stays, and can be sent again', () => {
	const w = open(note)
	w.type('title', 'Nara')
	w.enter('title')
	w.blur('title')
	w.local.send({ type: 'named', ok: false, refocus: false })
	expect(w.has({ name: 'problem' })).toBe(false)
	expect(w.field('title')).toMatchObject({ readOnly: false, change: { value: 'Nara' } })
	w.enter('title')
	expect(w.asked).toEqual(Array(2).fill({ type: 'name', name: 'Nara', keep: true }))
})

test('the answer to a name that was given up changes nothing', () => {
	const late = { ...landed, refocus: false }
	for (const answer of [late, { ...late, ok: false, problem: 'taken' }]) {
		for (const give of ['cancel', 'open'] as const) {
			const w = open(note)
			w.type('title', 'Nara')
			w.enter('title')
			if (give === 'cancel') w.key('title', 'Escape')
			else {
				w.local.send({ type: 'shown' })
				w.push({ path: '/Boat.md', name: 'Boat' })
				w.local.send({ type: 'held', path: '/Boat.md' })
				w.focus('search')
				w.type('search', 'kyo')
			}
			const name = give === 'cancel' ? 'Kyoto trip' : 'Boat'
			expect(w.field('title').change).toMatchObject({ value: name })
			const before = [w.asked.length, { ...w.local.state, naming: false }]
			w.local.send(answer)
			expect([w.asked.length, w.local.state]).toEqual(before)
			// The next name is free to go.
			w.type('title', 'Osaka')
			w.enter('title')
			expect(w.asked.at(-1)).toEqual({ type: 'name', name: 'Osaka', keep: true })
		}
	}
})

test('Escape and an empty name give the note its own name back', () => {
	const w = open(note)
	for (const leave of [() => w.key('title', 'Escape'), () => w.enter('title')]) {
		w.type('title', '')
		leave()
		w.blur('title')
		expect(w.asked.splice(0)).toEqual([{ type: 'edit', caret: 'start' }])
		expect(w.field('title').change).toMatchObject({ value: 'Kyoto trip' })
	}
})

test('a refused name stays in its field with the reason until it is edited', () => {
	const w = open(note)
	w.type('title', 'a/b')
	w.enter('title')
	w.local.send({ type: 'named', ok: false, problem: 'no slashes', refocus: true })
	expect(w.asked).toHaveLength(1)
	const problem = w.get({ name: 'problem' })
	expect(problem).toMatchObject({ value: 'no slashes' })
	expect(w.field('title')).toMatchObject({
		invalid: true,
		describedBy: problem.anchor,
		change: { value: 'a/b' }
	})
	w.type('title', 'ab')
	expect(w.has({ name: 'problem' })).toBe(false)
})

test('a name follows its words to a new address, and not to another note', () => {
	const w = open(note)
	const draft = () => w.local.state.draft?.value
	w.type('title', 'Nara')
	// The agent renamed it.
	w.local.send({ type: 'followed', from: '/Trips/Kyoto trip.md', to: '/Kyoto.md' })
	w.push({ path: '/Kyoto.md', name: 'Kyoto' })
	w.local.send({ type: 'held', path: '/Kyoto.md' })
	expect(draft()).toBe('Nara')
	// It was deleted under the words, which then landed somewhere.
	w.local.send({ type: 'held', path: null })
	w.local.send({ type: 'followed', from: null, to: '/Kyoto 2.md' })
	w.local.send({ type: 'held', path: '/Kyoto 2.md' })
	expect(draft()).toBe('Nara')
	// Typing more does not change whose name it is.
	w.push({ path: '/Boat.md', name: 'Boat' })
	w.type('title', 'Nara!')
	w.local.send({ type: 'held', path: '/Boat.md' })
	expect(draft()).toBeUndefined()
})

test('a draft left by a deleted note cannot rename the next note opened by the agent', () => {
	const w = open(note)
	w.type('title', 'Nara')
	w.local.send({ type: 'held', path: null })
	w.push({ path: '/Boat.md', name: 'Boat' })
	w.local.send({ type: 'held', path: '/Boat.md' })
	expect(w.field('title').change.value).toBe('Boat')
	w.blur('title')
	expect(w.asked).toEqual([])
})

test('keeping the scratch asks for a name, which waits when the field is left', () => {
	const w = open()
	expect(w.has({ name: 'title' })).toBe(false)
	w.press({ name: 'save-as' })
	expect(w.asked).toEqual([{ type: 'focus', name: 'new-name' }])
	expect(w.field('new-name').blur).toBeUndefined()
	w.type('new-name', 'Nara')
	// The button, Return and the shortcut send the same, and one submission is enough.
	const { press } = w.button({ name: 'save' })
	for (const send of [press, w.field('new-name').submit, { type: 'keep' }] as WindowMessage[]) {
		w.asked.length = 0
		w.local.send(send)
		expect(w.button({ name: 'save' }).disabled).toBe(true)
		for (const again of [press, { type: 'keep' }] as WindowMessage[]) w.local.send(again)
		expect(w.asked).toEqual([{ type: 'name', name: 'Nara', keep: true }])
		w.local.send({ type: 'named', ok: false, refocus: true })
	}

	w.type('new-name', ' ')
	w.local.send({ type: 'keep' })
	expect(w.asked.at(-1)).toEqual({ type: 'focus', name: 'new-name' })
	w.enter('new-name')
	expect(w.asked.at(-1)).toEqual({ type: 'edit', caret: 'end' })
	expect(w.has({ name: 'new-name' })).toBe(false)
	w.press({ name: 'journal' })
	expect(w.asked.at(-1)).toEqual({ type: 'journal' })
})

test('a scratch name follows its words into their note, and never another one', () => {
	const w = open()
	const name = () => {
		w.local.send({ type: 'keep' })
		w.type('new-name', 'Nara')
	}
	name()
	w.enter('new-name')
	w.local.send({ type: 'followed', from: 'scratch', to: '/Nara.md' })
	w.local.send({ type: 'held', path: '/Nara.md' })
	w.push({ path: '/Nara.md', name: 'Nara' })
	w.local.send(landed)
	expect(w.asked.at(-1)).toEqual({ type: 'edit', caret: 'start' })
	expect(w.local.state.draft).toBeNull()

	// The note can show up before the answer does, which takes the field and its focus away.
	w.push({ path: null, name: null })
	w.local.send({ type: 'held', path: null })
	name()
	w.enter('new-name')
	w.local.send({ type: 'held', path: '/Nara.md' })
	w.push({ path: '/Nara.md', name: 'Nara' })
	const asked = w.asked.length
	w.local.send(landed)
	expect(w.asked.slice(asked)).toEqual([{ type: 'edit', caret: 'start' }])

	w.push({ path: null, name: null })
	w.local.send({ type: 'held', path: null })
	name()
	w.local.send({ type: 'held', path: null })
	expect(w.local.state.draft?.value).toBe('Nara')
	// The agent opens another note over the prompt.
	w.local.send({ type: 'held', path: '/Boat.md' })
	w.push({ path: '/Boat.md', name: 'Boat' })
	w.blur('title')
	expect(w.field('title').change).toMatchObject({ value: 'Boat' })
	expect(w.asked.at(-1)).not.toMatchObject({ type: 'name' })
})

test('there is nothing to keep in a scratch that is empty or not read yet', () => {
	for (const scratch of [
		{ text: ' \n', ready: true },
		{ text: 'words', ready: false }
	]) {
		const w = open({ scratch })
		expect(w.button({ name: 'save-as' }).disabled).toBe(true)
		expect(w.button({ name: 'journal' }).disabled).toBe(true)
	}
})

test('opening a note drops the search and a name; a failed create gives its title back', () => {
	const w = open()
	w.focus('search')
	w.type('search', 'Nara')
	w.press({ name: 'save-as' })
	w.local.send({ type: 'shown' })
	expect(w.local.state).toMatchObject({ query: '', dropOpen: false, draft: null })
	w.local.send({ type: 'notCreated', title: 'Nara' })
	expect(w.field('search').change).toMatchObject({ value: 'Nara' })
	expect(w.has({ name: 'results' })).toBe(false)
	// A search typed meanwhile is not replaced.
	w.type('search', 'boat')
	w.local.send({ type: 'notCreated', title: 'Nara' })
	expect(w.field('search').change).toMatchObject({ value: 'boat' })
})

test('a conflict waits for one of its two answers', () => {
	const w = open({ ...note, conflict: true })
	expect(w.get({ name: 'conflict' })).toMatchObject({ role: 'alert' })
	expect(words(w.get({ name: 'conflict' }))[0]).toBe(
		'Trips/Kyoto trip changed on disk while you were editing it.'
	)
	w.press({ name: 'keep-mine' })
	w.press({ name: 'use-file' })
	expect(w.asked).toEqual([{ type: 'keepMine' }, { type: 'useFile' }])
	expect(w.has({ name: 'conflict' })).toBe(true)
})

test('a chosen folder is where the note goes, one move at a time', () => {
	const w = open(note)
	w.press({ name: 'move-button' })
	expect(w.asked).toEqual([{ type: 'refresh' }])
	expect(w.button({ name: 'move-button' })).toMatchObject({
		expanded: true,
		controls: w.get({ name: 'move-picker' }).anchor
	})
	const hint = () => words(w.get({ name: 'move-picker' })).at(-3)
	expect(w.button({ name: 'move-submit' }).disabled).toBe(true)
	w.press({ key: 'folder:/Trips' })
	expect(hint()).toBe('Already in this folder')
	expect(w.button({ name: 'move-submit' }).disabled).toBe(true)
	w.press({ key: 'folder:/Ideas' })
	expect(hint()).toBe('A note with this name exists — a number will be added')
	w.press({ key: 'folder:/' })
	expect(hint()).toBe('/Kyoto trip.md')

	const move = w.button({ name: 'move-submit' }).press
	w.press({ name: 'move-submit' })
	expect(w.asked.at(-1)).toEqual({
		type: 'move',
		path: '/Trips/Kyoto trip.md',
		to: { path: '/', create: false }
	})
	expect(w.button({ name: 'move-submit' }).disabled).toBe(true)
	w.local.send(move)
	expect(w.asked).toHaveLength(2)
	// A failed move leaves the picker as it was, to try again.
	w.local.send({ type: 'moved', ok: false })
	expect(w.button({ key: 'folder:/' }).pressed).toBe(true)
	w.press({ name: 'move-submit' })
	w.local.send({ type: 'moved', ok: true })
	expect(w.has({ name: 'move-picker' })).toBe(false)
	expect(w.asked.at(-1)).toEqual({ type: 'focus', name: 'move-button' })
})

test('the folder field walks the folders, and its own one is no destination', () => {
	const w = open(note)
	w.press({ name: 'move-button' })
	expect(w.lit).toBe('Top level')
	w.key('move-search', 'ArrowDown')
	w.key('move-search', 'ArrowDown')
	w.key('move-search', 'ArrowDown')
	expect(w.lit).toBe('Trips Current')
	expect(w.field('move-search').submit).toBeUndefined()
	const message = hover(w.shown(), 'folder', 'folder:/Ideas')
	if (message) w.local.send(message)
	expect(w.lit).toBe('Ideas')

	w.press({ key: 'folder:/Ideas' })
	w.type('move-search', 'Trips/2026')
	expect(w.lit).toBe('Create “Trips/2026”')
	// Typing takes the choice back.
	expect(w.button({ name: 'move-submit' }).disabled).toBe(true)
	w.enter('move-search')
	expect(w.asked.at(-1)).toEqual({
		type: 'move',
		path: '/Trips/Kyoto trip.md',
		to: { path: '/Trips/2026', create: true }
	})
})

test('the picker closes by key, by button, by a click elsewhere and with its note', () => {
	const w = open(note)
	const reopen = () => {
		w.press({ name: 'move-button' })
		w.asked.length = 0
	}
	reopen()
	const picker = w.get({ name: 'move-picker' })
	expect(picker.type === 'stack' && picker.keys?.Escape).toEqual(w.button({ name: 'cancel' }).press)
	w.press({ name: 'cancel' })
	expect(w.asked).toEqual([{ type: 'focus', name: 'move-button' }])
	reopen()
	w.local.send({ type: 'closePicker', refocus: false })
	expect([w.has({ name: 'move-picker' }), w.asked]).toEqual([false, []])
	reopen()
	w.local.send({ type: 'held', path: null })
	expect(w.local.state.picker).toBeNull()
})

test('the picker follows its note and never turns to another one', () => {
	const w = open(note)
	w.press({ name: 'move-button' })
	w.press({ key: 'folder:/Ideas' })
	// The agent renamed it.
	w.local.send({ type: 'followed', from: '/Trips/Kyoto trip.md', to: '/Trips/Nara.md' })
	w.local.send({ type: 'held', path: '/Trips/Nara.md' })
	w.push({ path: '/Trips/Nara.md', name: 'Nara' })
	expect(w.button({ key: 'folder:/Ideas' }).pressed).toBe(true)
	// The agent opened another one. It is shown closed even before the window hears of it.
	w.push({ path: '/Boat.md', name: 'Boat' })
	expect(w.has({ name: 'move-picker' })).toBe(false)
	expect(w.button({ name: 'move-button' }).expanded).toBe(false)
	w.local.send({ type: 'held', path: '/Boat.md' })
	w.asked.length = 0
	w.local.send({ type: 'move', to: { path: '/Ideas', create: false } })
	expect(w.asked).toEqual([])
	w.press({ name: 'move-button' })
	expect(w.button({ name: 'move-submit' }).disabled).toBe(true)
})

test('an old move leaves a newer picker alone, whatever its answer', () => {
	for (const ok of [true, false])
		for (const renew of ['reopened', 'another note', 'another choice']) {
			const w = open(note)
			w.press({ name: 'move-button' })
			w.press({ key: 'folder:/Ideas' })
			w.press({ name: 'move-submit' })
			if (renew === 'reopened') {
				w.press({ name: 'cancel' })
				w.press({ name: 'move-button' })
			} else if (renew === 'another note') {
				w.push({ path: '/Boat.md', name: 'Boat' })
				w.local.send({ type: 'held', path: '/Boat.md' })
				w.press({ name: 'move-button' })
			}
			w.press({ key: 'folder:/' })
			// One at a time, so the new one waits.
			w.enter('move-search')
			const before = [w.asked.length, { ...w.local.state, moving: false }]
			w.local.send({ type: 'moved', ok })
			expect([w.asked.length, w.local.state]).toEqual(before)
			expect(w.button({ key: 'folder:/' }).pressed).toBe(true)
		}
})
