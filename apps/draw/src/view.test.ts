// The whole screen as data: each control is found in the tree, and its message fed back to a
// window. Commands, which the canvas carries out, are recorded instead.
import { createLocal } from '@justfiles/app'
import { find, type ViewNode } from '@justfiles/app/view'
import { expect, test } from 'vitest'
import type { DrawState } from './app.ts'
import { type DrawMessage, screen } from './view.ts'
import { drawWindow, type WindowMessage } from './window.ts'

const COMMANDS = ['new', 'browse', 'startPresenting', 'save', 'submitName', 'open']
const drawings = [
	{ path: '/a.excalidraw', title: 'a' },
	{ path: '/b.excalidraw', title: 'b' }
]

function open(state: Partial<DrawState> = {}) {
	const local = createLocal(drawWindow)
	const commands: DrawMessage[] = []
	let app: DrawState = { openPath: null, error: null, ...state }
	const tree = () => screen(app, local.state)
	const get = (name: string, key?: string) => {
		const found = find(tree(), key === undefined ? { name } : { name, key })
		if (!found) throw new Error(`Nothing is ${name}`)
		return found
	}
	const send = (message: DrawMessage) => {
		if (COMMANDS.includes(message.type)) commands.push(message)
		else local.send(message as WindowMessage)
	}
	return {
		local,
		commands,
		tree,
		get,
		has: (name: string) => find(tree(), { name }) !== null,
		push: (next: Partial<DrawState>) => {
			app = { ...app, ...next }
		},
		press(name: string, key?: string) {
			const found = get(name, key)
			if (found.type !== 'button') throw new Error(`${name} is a ${found.type}`)
			expect(found.disabled).toBeFalsy()
			send(found.press)
		},
		get field() {
			const found = get('name')
			if (found.type !== 'field') throw new Error('No name field')
			return found
		},
		type(value: string) {
			send({ ...this.field.change, value } as DrawMessage)
		}
	}
}

function words(node: ViewNode<DrawMessage>): string[] {
	if (node.type === 'text') return [node.value]
	return 'children' in node ? node.children.flatMap((child) => (child ? words(child) : [])) : []
}

test('every screen is plain data', () => {
	const { local, tree } = open({ error: 'disk full' })
	const plain = () => expect(JSON.parse(JSON.stringify(tree()))).toEqual(tree())
	plain()
	local.send({ type: 'name', value: 'x' })
	plain()
	local.send({ type: 'present', slides: 2 })
	plain()
	local.send({ type: 'gallery', drawings })
	plain()
})

test('the bar names the open drawing and tells the canvas what to do', () => {
	const { get, press, push, commands } = open()
	expect(get('title')).toMatchObject({ value: 'Untitled draft', tone: 'muted' })
	for (const name of ['new', 'gallery', 'present', 'save']) press(name)
	expect(commands.map(({ type }) => type)).toEqual(['new', 'browse', 'startPresenting', 'save'])
	push({ openPath: '/floor_plan.excalidraw', error: 'disk full' })
	expect(words(get('bar'))).toEqual([
		...['floor_plan', 'disk full'],
		...['New', 'Gallery', 'Present', 'Save']
	])
	expect(get('title')).toMatchObject({ strong: true })
})

test('a name is typed, submitted or dropped, and asked for afresh', () => {
	const w = open()
	w.local.send({ type: 'name', value: '' })
	expect(w.field).toMatchObject({ autofocus: true, change: { value: '' } })
	w.type('My plan')
	expect(w.field.change).toMatchObject({ value: 'My plan' })
	w.press('submit-name')
	expect(w.commands).toEqual([w.field.submit])
	w.local.send(w.field.keys?.Escape as WindowMessage)
	expect(w.has('name')).toBe(false)
	expect(w.has('title')).toBe(true)

	w.local.send({ type: 'name', value: '' })
	expect(w.field.change).toMatchObject({ value: '' })
	w.press('cancel-name')
	expect(w.has('name')).toBe(false)
})

test('nothing can change the prompt while the draft is saved', () => {
	const w = open()
	w.local.send({ type: 'name', value: 'plan' })
	w.local.send({ type: 'saving', value: true })
	expect(w.field).toMatchObject({ readOnly: true, change: { value: 'plan' } })
	expect(w.field.keys).toBeUndefined()
	expect([w.get('submit-name'), w.get('cancel-name')]).toMatchObject([
		{ disabled: true },
		{ disabled: true }
	])
	w.local.send({ type: 'saving', value: false })
	w.press('submit-name')
	// A document that opens meanwhile closes the prompt for good.
	w.local.send({ type: 'saving', value: true })
	w.local.send({ type: 'cancelName' })
	expect(w.local.state).toMatchObject({ naming: null, saving: false })
})

test('the gallery covers the canvas with one keyed tile for each drawing', () => {
	const { local, tree, get, has, press, commands } = open()
	local.send({ type: 'gallery', drawings: [] })
	expect(words(get('tiles'))).toEqual(['No saved drawings yet'])
	local.send({ type: 'gallery', drawings })
	expect([tree().name, has('canvas')]).toEqual(['browsing', true])
	expect([has('present'), has('save')]).toEqual([false, false])
	expect(words(tree())).toEqual(['Gallery', 'New', 'Close', 'a', 'b'])
	expect(get('thumbnail', '/b.excalidraw')).toEqual({
		type: 'surface',
		name: 'thumbnail',
		id: '/b.excalidraw',
		key: '/b.excalidraw'
	})
	press('tile', '/b.excalidraw')
	expect(commands).toEqual([{ type: 'open', path: '/b.excalidraw' }])
	press('gallery')
	expect([tree().name, has('tiles'), has('canvas')]).toEqual(['draw', false, true])
})

test('slides stop at both ends, and leaving brings the bar back', () => {
	const { local, tree, get, has, press } = open()
	local.send({ type: 'present', slides: 0 })
	expect(has('slides')).toBe(false)
	local.send({ type: 'present', slides: 3 })
	expect([tree().name, has('bar')]).toEqual(['presenting', false])
	expect([get('count'), get('previous'), get('next')]).toMatchObject([
		{ value: '1 / 3' },
		{ disabled: true },
		{ disabled: false }
	])
	press('next')
	press('next')
	expect([get('count'), get('next')]).toMatchObject([{ value: '3 / 3' }, { disabled: true }])
	// A key reaches the same rule without the button that would be disabled.
	const { state } = local
	local.send({ type: 'step', by: 1 })
	expect(local.state).toBe(state)
	press('previous')
	expect(get('count')).toMatchObject({ value: '2 / 3' })
	press('exit')
	expect([tree().name, has('bar'), has('slides')]).toEqual(['draw', true, false])
	local.send({ type: 'step', by: 1 })
	expect(has('slides')).toBe(false)
})

test('a gallery that arrives late ends the presentation, and no slides start under it', () => {
	const { local, tree, has } = open()
	local.send({ type: 'present', slides: 2 })
	local.send({ type: 'gallery', drawings })
	expect([tree().name, has('slides'), has('bar')]).toEqual(['browsing', false, true])
	local.send({ type: 'present', slides: 2 })
	expect(has('slides')).toBe(false)
})

// Excalidraw holds the only copy of the newest edits, and drops its scene when it unmounts.
test('the canvas keeps its key and its place, in the gallery too', () => {
	const { local, tree, push } = open()
	// The keys and positions on the way down to the canvas, which are its identity in React.
	const place = (node: ViewNode<DrawMessage>): unknown[] | null => {
		if (node.name === 'canvas') return [node]
		if (!('children' in node)) return null
		for (const [index, child] of node.children.entries()) {
			const below = child && place(child as ViewNode<DrawMessage>)
			if (below) return [index, node.key, ...below]
		}
		return null
	}
	const before = place(tree())
	expect(before).not.toBeNull()
	const messages: WindowMessage[] = [
		{ type: 'name', value: 'x' },
		{ type: 'cancelName' },
		{ type: 'present', slides: 2 },
		{ type: 'step', by: 1 },
		{ type: 'gallery', drawings },
		{ type: 'gallery', drawings: null }
	]
	for (const message of messages) {
		local.send(message)
		expect(place(tree())).toEqual(before)
	}
	push({ openPath: '/a.excalidraw', error: 'disk full' })
	expect(place(tree())).toEqual(before)
})
