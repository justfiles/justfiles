// The whole screen as data: each control is found in the tree, and its message fed back to a
// window. Commands, which the canvas carries out, are recorded instead.
import { createLocal } from '@justfiles/app'
import { find, type ViewNode } from '@justfiles/app/view'
import { expect, test } from 'vitest'
import type { IconState } from './app.ts'
import { type IconMessage, screen } from './view.ts'
import { iconWindow, type WindowMessage } from './window.ts'

const COMMANDS = ['new', 'browse', 'fit', 'save', 'submitName', 'export', 'open']
const projects = [
	{ path: '/a.excalidraw', title: 'a' },
	{ path: '/b.excalidraw', title: 'b' }
]

function open(state: Partial<IconState> = {}) {
	const local = createLocal(iconWindow)
	const commands: IconMessage[] = []
	const app: IconState = { openPath: null, error: null, ...state }
	const tree = () => screen(app, local.state)
	const get = (name: string, key?: string) => {
		const found = find(tree(), key === undefined ? { name } : { name, key })
		if (!found) throw new Error(`Nothing is ${name}`)
		return found
	}
	const send = (message: IconMessage) => {
		if (COMMANDS.includes(message.type)) commands.push(message)
		else local.send(message as WindowMessage)
	}
	return {
		local,
		commands,
		tree,
		get,
		has: (name: string) => find(tree(), { name }) !== null,
		press(name: string, key?: string) {
			const found = get(name, key)
			if (found.type !== 'button') throw new Error(`${name} is a ${found.type}`)
			expect(found.disabled).toBeFalsy()
			send(found.press)
		},
		edit(name: string, value: string | boolean) {
			const found = get(name)
			if (!('change' in found)) throw new Error(`${name} is a ${found.type}`)
			send({ ...found.change, value } as IconMessage)
		}
	}
}

function words(node: ViewNode<IconMessage>): string[] {
	if (node.type === 'text') return [node.value]
	return 'children' in node ? node.children.flatMap((child) => (child ? words(child) : [])) : []
}

test('every screen is plain data', () => {
	const { local, tree } = open({ error: 'disk full' })
	const plain = () => expect(JSON.parse(JSON.stringify(tree()))).toEqual(tree())
	local.send({ type: 'previewed', problem: 'no' })
	plain()
	local.send({ type: 'name', value: 'x' })
	plain()
	local.send({ type: 'gallery', projects })
	plain()
})

test('the bar names the open project and tells the canvas what to do', () => {
	const { get, press, commands } = open({ openPath: '/app_icon.excalidraw', error: 'disk full' })
	expect(words(get('bar'))).toEqual([
		...['app_icon', 'disk full'],
		...['New', 'Projects', 'Fit artwork', 'Grid', 'PNG', 'SVG', 'Save']
	])
	for (const name of ['new', 'gallery', 'fit', 'png', 'svg', 'save']) press(name)
	expect(commands).toEqual([
		{ type: 'new' },
		{ type: 'browse' },
		{ type: 'fit' },
		{ type: 'export', format: 'png' },
		{ type: 'export', format: 'svg' },
		{ type: 'save' }
	])
	expect(open().get('title')).toMatchObject({ value: 'Untitled icon', tone: 'muted' })
})

test('a name is typed, submitted or dropped, and the previews stay beside it', () => {
	const { local, get, has, press, edit, commands } = open()
	local.send({ type: 'name', value: '' })
	edit('name', 'My icon')
	const prompt = get('name')
	if (prompt.type !== 'field') throw new Error('No name field')
	expect(prompt).toMatchObject({ autofocus: true, change: { value: 'My icon' } })
	expect([has('title'), has('canvas'), has('previews')]).toEqual([false, true, true])
	press('submit-name')
	expect(commands).toEqual([prompt.submit])
	local.send(prompt.keys?.Escape as WindowMessage)
	expect([has('name'), has('title')]).toEqual([false, true])
	local.send({ type: 'name', value: '' })
	expect(get('name')).toMatchObject({ change: { value: '' } })
	press('cancel-name')
	expect(has('name')).toBe(false)
})

test('nothing can change the prompt or the icon while the draft is saved', () => {
	const { local, get, press } = open()
	const controls = ['submit-name', 'cancel-name', 'export-background', 'swatch', 'custom-color']
	const disabled = () => controls.map((name) => (get(name) as { disabled?: boolean }).disabled)
	local.send({ type: 'name', value: 'plan' })
	expect(disabled()).toEqual(controls.map(() => false))
	local.send({ type: 'saving', value: true })
	expect(disabled()).toEqual(controls.map(() => true))
	expect(get('name')).toMatchObject({ readOnly: true, keys: undefined, change: { value: 'plan' } })
	local.send({ type: 'saving', value: false })
	press('submit-name')
	// A document that opens meanwhile closes the prompt for good.
	local.send({ type: 'saving', value: true })
	local.send({ type: 'cancelName' })
	expect(local.state).toMatchObject({ naming: null, saving: false })
})

test('one export runs at a time, and a failed one says why until the next', () => {
	const { local, get, has, press } = open()
	const disabled = () =>
		['png', 'svg'].map((name) => (get(name) as { disabled?: boolean }).disabled)
	local.send({ type: 'exporting' })
	expect(disabled()).toEqual([true, true])
	local.send({ type: 'exported', problem: 'Canvas too large' })
	expect(disabled()).toEqual([false, false])
	expect(get('problem')).toMatchObject({ value: 'Canvas too large', tone: 'danger' })
	press('png')
	local.send({ type: 'exporting' })
	expect(has('problem')).toBe(false)
	// A preview that fails during an export is not hidden by the export's success.
	local.send({ type: 'previewed', problem: 'No fonts' })
	local.send({ type: 'exported' })
	expect(get('problem')).toMatchObject({ value: 'No fonts' })
	local.send({ type: 'previewed', problem: null })
	expect(has('problem')).toBe(false)
})

test('a project brings its own options, and each control changes one', () => {
	const { local, get, press, edit } = open()
	expect([get('grid'), get('export-background')]).toMatchObject([
		{ pressed: true },
		{ label: 'Show canvas background', showLabel: true, change: { value: false } }
	])
	local.send({
		type: 'loaded',
		options: { grid: false, exportBackground: true, canvasColor: '#1677FF' }
	})
	expect([get('grid'), get('export-background')]).toMatchObject([
		{ pressed: false },
		{ change: { value: true } }
	])
	expect(get('swatch', '#1677ff')).toMatchObject({ pressed: true })
	press('grid')
	edit('export-background', false)
	expect(local.state).toMatchObject({
		grid: true,
		exportBackground: false,
		canvasColor: '#1677FF'
	})
})

test('the canvas color is a swatch or a custom one, never both', () => {
	const { local, tree, get, press, edit } = open()
	const pressed = () => JSON.stringify(tree()).split('"pressed":true').length - 1
	// The grid is the other button that is on.
	expect([pressed(), get('custom').tone]).toEqual([2, undefined])
	press('swatch', '#ef4444')
	expect(get('swatch', '#ef4444')).toMatchObject({
		pressed: true,
		label: 'Red canvas background',
		hint: 'Red',
		swatch: '#ef4444'
	})
	expect([pressed(), get('custom').tone]).toEqual([2, undefined])
	edit('custom-color', '#123456')
	expect([pressed(), get('custom').tone]).toEqual([1, 'accent'])
	expect(get('custom-color')).toMatchObject({ change: { value: '#123456' } })
	// The canvas can hold a color the control cannot show.
	local.send({ type: 'canvasColor', value: 'transparent' })
	expect(get('custom-color')).toMatchObject({ change: { value: '#ffffff' } })
	const { state } = local
	local.send({ type: 'canvasColor', value: 'transparent' })
	expect(local.state).toBe(state)
})

test('the gallery covers the canvas with one keyed tile for each project', () => {
	const { local, tree, get, has, press, commands } = open()
	local.send({ type: 'gallery', projects: [] })
	expect(words(get('tiles'))).toEqual(['No saved icon projects yet'])
	local.send({ type: 'gallery', projects })
	expect([tree().name, has('canvas')]).toEqual(['browsing', true])
	expect(words(get('bar'))).toEqual(['Icon projects', 'New', 'Close'])
	expect(words(get('tiles'))).toEqual(['a', 'b'])
	expect(get('thumbnail', '/b.excalidraw')).toEqual({
		type: 'surface',
		name: 'thumbnail',
		id: '/b.excalidraw',
		key: '/b.excalidraw'
	})
	press('tile', '/b.excalidraw')
	expect(commands).toEqual([{ type: 'open', path: '/b.excalidraw' }])
	press('gallery')
	expect([tree().name, has('tiles'), has('canvas')]).toEqual(['icon', false, true])
})

test('each preview is a graphic with its size below', () => {
	const { get } = open()
	expect(words(get('preview-list'))).toEqual([
		...['256 × 256', '128 × 128', '64 × 64', '32 × 32', '16 × 16']
	])
	expect(get('preview-graphic', '64')).toMatchObject({ type: 'surface', id: '64' })
})

// Excalidraw holds the only copy of the newest edits, and drops its scene when it unmounts.
test('the canvas keeps its key and its place, in the gallery too', () => {
	const { local, tree } = open()
	// The keys and positions on the way down to the canvas, which are its identity in React.
	const place = (node: ViewNode<IconMessage>): unknown[] | null => {
		if (node.name === 'canvas') return [node]
		if (!('children' in node)) return null
		for (const [index, child] of node.children.entries()) {
			const below = child && place(child as ViewNode<IconMessage>)
			if (below) return [index, node.key, ...below]
		}
		return null
	}
	const before = place(tree())
	expect(before).not.toBeNull()
	const messages: WindowMessage[] = [
		{ type: 'name', value: 'x' },
		{ type: 'cancelName' },
		{ type: 'grid', value: false },
		{ type: 'canvasColor', value: '#123456' },
		{ type: 'exporting' },
		{ type: 'exported', problem: 'no' },
		{ type: 'gallery', projects },
		{ type: 'gallery', projects: null }
	]
	for (const message of messages) {
		local.send(message)
		expect(place(tree())).toEqual(before)
	}
})
