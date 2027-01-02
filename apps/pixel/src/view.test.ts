// The whole screen as data: each control is found in the tree, and the zoom and grid ones
// drive the window's rules.
import { find, type ViewNode } from '@justfiles/app/view'
import { expect, test } from 'vitest'
import { initialState, type PixelState } from './app.ts'
import { MAX_COLORS, newDoc, type PixelDoc } from './doc.ts'
import { type History, type PixelMessage, screen } from './view.ts'
import {
	createResize,
	fitZoom,
	type PixelWindow,
	pixelWindow,
	type WindowMessage
} from './window.ts'

type Node = ViewNode<PixelMessage>
type By = Parameters<typeof find>[1]

const idle: History = { undo: false, redo: false }
const show = (state: Partial<PixelState> = {}, window = pixelWindow.init, history = idle) =>
	screen({ ...initialState, ...state }, window, history)

function button(tree: Node, by: By) {
	const found = find(tree, by)
	if (found?.type !== 'button') throw new Error(`No button ${JSON.stringify(by)}`)
	return found
}
const press = (window: PixelWindow, name: string) =>
	pixelWindow.update(window, button(show({}, window), { name }).press as WindowMessage).state
const label = (tree: Node, name: string) => {
	const found = find(tree, { name })
	return found?.type === 'text' ? found.value : null
}
const pressed = (tree: Node, name: string) => {
	const keys: unknown[] = []
	const visit = (node: Node) => {
		if (node.type === 'button' && node.name === name && node.pressed) keys.push(node.key)
		if ('children' in node) for (const child of node.children) if (child) visit(child)
	}
	visit(tree)
	return keys
}

test('the tree is plain JSON', () => {
	const tree = show()
	expect(JSON.parse(JSON.stringify(tree))).toEqual(tree)
})

test('zoom steps within its limits, and the grid flips', () => {
	expect(label(show({}, { zoom: 8, grid: true }), 'zoom')).toBe('8×')
	expect(press({ zoom: 8, grid: true }, 'zoom-in')).toEqual({ zoom: 9, grid: true })
	expect(press({ zoom: 8, grid: true }, 'zoom-out')).toEqual({ zoom: 7, grid: true })
	const largest = { zoom: 32, grid: true }
	const smallest = { zoom: 1, grid: true }
	expect(press(largest, 'zoom-in')).toBe(largest)
	expect(press(smallest, 'zoom-out')).toBe(smallest)

	const off = press({ zoom: 8, grid: true }, 'grid')
	expect(off).toEqual({ zoom: 8, grid: false })
	expect(button(show({}, off), { name: 'grid' })).toMatchObject({
		pressed: false,
		children: [{ value: 'Grid off' }]
	})
	expect(press(off, 'grid').grid).toBe(true)
})

test('a window opens with the canvas fitted', () => {
	expect([16, 32, 64].map((n) => fitZoom({ width: n, height: n }))).toEqual([32, 16, 8])
	expect(fitZoom({ width: 1, height: 20 })).toBe(25)
	expect(fitZoom({ width: 8, height: 8 })).toBe(32)
	expect(fitZoom({ width: 1000, height: 1 })).toBe(1)
})

test('one tool is pressed, and each names itself', () => {
	const tree = show({ tool: 'eyedropper' })
	expect(pressed(tree, 'tool')).toEqual(['eyedropper'])
	expect(button(tree, { name: 'tool', key: 'rect' }).press).toEqual({ type: 'tool', tool: 'rect' })
})

test('one swatch is pressed, and recolouring names the colour it shows', () => {
	const tree = show({ colorIndex: 7 })
	expect(pressed(tree, 'swatch')).toEqual(['7'])
	expect(button(tree, { name: 'swatch', key: '2' })).toMatchObject({
		swatch: '#442434',
		label: '2: #442434',
		press: { type: 'color', i: 2 }
	})
	expect(label(tree, 'active')).toBe('#7')
	expect(find(tree, { name: 'recolor' })).toMatchObject({
		disabled: false,
		change: { type: 'recolor', i: 7, value: '#d04648' }
	})
})

test('transparent is a choice that cannot be recoloured', () => {
	const tree = show({ colorIndex: 0 })
	expect(pressed(tree, 'swatch')).toEqual(['0'])
	expect(button(tree, { name: 'swatch', key: '0' }).press).toEqual({ type: 'color', i: 0 })
	expect(label(tree, 'active')).toBe('transparent')
	expect(find(tree, { name: 'recolor' })).toMatchObject({ disabled: true })
})

test('equal colours keep separate swatches, and a full palette takes no more', () => {
	const withColors = (count: number) =>
		show({ doc: { ...newDoc(), palette: Array(count).fill('#000000') }, colorIndex: 2 })
	expect(pressed(withColors(3), 'swatch')).toEqual(['2'])
	expect(button(withColors(MAX_COLORS - 1), { name: 'add-color' })).toMatchObject({
		disabled: false,
		press: { type: 'addColor' }
	})
	expect(button(withColors(MAX_COLORS), { name: 'add-color' }).disabled).toBe(true)
})

test('undo and redo follow the timeline', () => {
	const disabled = (history: History) =>
		['undo', 'redo'].map((name) => button(show({}, undefined, history), { name }).disabled)
	expect(disabled(idle)).toEqual([true, true])
	expect(disabled({ undo: true, redo: false })).toEqual([false, true])
	expect(disabled({ undo: false, redo: true })).toEqual([true, false])
})

test('the size choice shows the canvas and asks for another', () => {
	const tree = show({ doc: newDoc(32) })
	expect(find(tree, { name: 'size' })).toMatchObject({
		change: { type: 'resize', value: '32' },
		options: [{ value: '16' }, { value: '32', label: '32×32' }, { value: '64' }]
	})
	expect(label(tree, 'dimensions')).toBe('32×32')
})

test.each([
	[16, 32],
	[20, 10],
	[20, 20]
])('a %i×%i canvas is listed as it is, above the presets', (width, height) => {
	const current = `${width}×${height}`
	expect(find(show({ doc: { ...newDoc(), width, height } }), { name: 'size' })).toMatchObject({
		change: { type: 'resize', value: current },
		options: [{ value: current, label: current }, { value: '16' }, { value: '32' }, { value: '64' }]
	})
})

// A window asking to resize, whose question the test answers.
function openResize(doc: PixelDoc = newDoc(32)) {
	const window = {
		doc: doc as PixelDoc | null,
		answers: [] as ((yes: boolean) => void)[],
		resized: [] as number[]
	}
	const ask = createResize({
		current: () => window.doc,
		confirm: () => new Promise((resolve) => window.answers.push(resolve)),
		resize: async (size) => window.resized.push(size)
	})
	return Object.assign(window, { ask })
}

test('a confirmed resize applies once, and a declined one can be asked again', async () => {
	const w = openResize()
	const first = w.ask('16')
	await w.ask('64')
	expect(w.answers).toHaveLength(1)
	w.answers[0]?.(false)
	await first
	expect(w.resized).toEqual([])

	const second = w.ask('64')
	w.answers[1]?.(true)
	await second
	expect(w.resized).toEqual([64])
})

const edited = { ...newDoc(32), grid: ['0'.padEnd(32, '.'), ...newDoc(32).grid.slice(1)] }
test.each<[string, PixelDoc | null, number[]]>([
	['a closed window', null, []],
	['newer pixels', edited, []],
	['another size', newDoc(64), []],
	['an equal clone, as after a tool change', structuredClone(newDoc(32)), [16]],
	['a recoloured palette', { ...newDoc(32), palette: ['#ffffff'] }, [16]]
])('a late yes meets %s', async (_case, now, resized) => {
	const w = openResize()
	const asked = w.ask('16')
	w.doc = now
	w.answers[0]?.(true)
	await asked
	expect(w.resized).toEqual(resized)
})

test('only another preset is worth asking about', async () => {
	const w = openResize()
	for (const value of ['32', '20×10', '0', '']) await w.ask(value)
	expect(w.answers).toHaveLength(0)
	// Half of a 16×32 canvas is a real change.
	const tall = openResize({ ...newDoc(16), height: 32 })
	const pending = tall.ask('16')
	expect(tall.answers).toHaveLength(1)
	tall.answers[0]?.(true)
	await pending
	expect(tall.resized).toEqual([16])
})

test('a phase-1 state without a selection draws with the first colour', () => {
	const old: PixelState = { doc: newDoc(), lastSavedPath: null, lastError: null }
	const tree = screen(old, pixelWindow.init, idle)
	expect(pressed(tree, 'tool')).toEqual(['pencil'])
	expect(pressed(tree, 'swatch')).toEqual(['1'])
})

test('the canvas keeps its place and identity whatever changes around it', () => {
	const place = (tree: Node) => {
		const body = find(tree, { name: 'body' })
		if (tree.type !== 'stack' || body?.type !== 'stack') throw new Error('No body')
		return [tree.children.indexOf(body), body.key, body.children.length, body.children[1]]
	}
	const before = place(show())
	expect(before).toEqual([1, undefined, 2, { type: 'surface', name: 'canvas', grow: true }])
	const other = show(
		{ doc: { ...newDoc(64), palette: ['#ffffff'] }, tool: 'fill', colorIndex: 0 },
		{ zoom: 1, grid: false },
		{ undo: true, redo: true }
	)
	expect(place(other)).toEqual(before)
})
