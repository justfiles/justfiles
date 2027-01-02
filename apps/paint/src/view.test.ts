// The whole screen as data: each control is found in the tree and its message fed back to
// the rules it drives, the save and the operation log.
import { find, type ViewNode } from '@justfiles/app/view'
import { expect, test } from 'vitest'
import { initialState, type PaintState } from './app.ts'
import { createSaving, type SaveMessage, type Saving, saving } from './save.ts'
import { createPaintStore, makePersistEffect, type PaintAction } from './store.ts'
import { type History, type PaintMessage, screen } from './view.ts'

type Node = ViewNode<PaintMessage>
type By = Parameters<typeof find>[1]

const show = (
	state: Partial<PaintState> = {},
	save: Saving = saving.init,
	history: History = { undo: false, redo: false }
) => screen({ ...initialState, ...state }, save, history)

function button(tree: Node, by: By) {
	const found = find(tree, by)
	if (found?.type !== 'button') throw new Error(`No button ${JSON.stringify(by)}`)
	return found
}
function status(tree: Node) {
	const found = find(tree, { name: 'status' })
	const line = found?.type === 'stack' ? found.children[0] : null
	return line?.type === 'text' ? [line.tone, line.value] : null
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

// A window saving through a write the test settles.
function openSave() {
	const writes: { resolve: () => void; reject: (error: Error) => void }[] = []
	const local = createSaving(
		() => new Promise<void>((resolve, reject) => writes.push({ resolve, reject }))
	)
	const tree = (state?: Partial<PaintState>) => show(state, local.state)
	const save = () => local.send(button(tree(), { name: 'save' }).press as SaveMessage)
	return { local, writes, tree, save }
}
const settle = () => new Promise((resolve) => setTimeout(resolve))

test('the tree is plain JSON', () => {
	const tree = show({ lastSavedPath: '/Paint/a.png' })
	expect(JSON.parse(JSON.stringify(tree))).toEqual(tree)
})

test('one save runs at a time and then shows where the picture went', async () => {
	const { writes, tree, save } = openSave()
	save()
	save()
	expect(writes).toHaveLength(1)
	expect(button(tree(), { name: 'save' }).disabled).toBe(true)
	expect(status(tree({ lastError: 'before' }))).toEqual(['muted', 'Saving…'])

	writes[0]?.resolve()
	await settle()
	expect(button(tree(), { name: 'save' }).disabled).toBe(false)
	expect(status(tree({ lastSavedPath: '/Paint/a.png' }))).toEqual(['muted', 'Saved /Paint/a.png'])
})

test('a save that never reaches the app says why and can be tried again', async () => {
	const { writes, tree, save } = openSave()
	save()
	writes[0]?.reject(new Error('offline'))
	await settle()
	expect(status(tree({ lastSavedPath: '/Paint/old.png' }))).toEqual(['danger', 'offline'])
	expect(button(tree(), { name: 'save' }).disabled).toBe(false)

	save()
	expect(writes).toHaveLength(2)
	writes[1]?.resolve()
	await settle()
	expect(status(tree())).toBeNull()
})

test('a closed window ignores the end of its save', async () => {
	const { local, writes, save } = openSave()
	save()
	local.dispose()
	writes[0]?.resolve()
	await settle()
	expect(local.state.busy).toBe(true)
})

test('a failed write, reported by the app, replaces the saved path', () => {
	expect(status(show())).toBeNull()
	expect(status(show({ lastError: 'disk full' }))).toEqual(['danger', 'disk full'])
})

test('undo and redo move the operation log while there is something to move', () => {
	const store = createPaintStore(makePersistEffect(() => {}))
	const tree = () => {
		const { doc, redo } = store.getState()
		return show({}, undefined, { undo: doc.ops.length > 0, redo: redo.length > 0 })
	}
	const disabled = () => ['undo', 'redo'].map((name) => button(tree(), { name }).disabled)
	const press = (name: string) => store.dispatch(button(tree(), { name }).press as PaintAction)

	expect(disabled()).toEqual([true, true])
	store.dispatch({ type: 'commit', op: { id: 'a', kind: 'clear', color: '#ffffff' } })
	expect(disabled()).toEqual([false, true])
	press('undo')
	expect(disabled()).toEqual([true, false])
	press('redo')
	expect(disabled()).toEqual([false, true])
})

test('one tool and one size are pressed, and each names itself', () => {
	const tree = show({ tool: 'line', size: 3 })
	expect(pressed(tree, 'tool')).toEqual(['line'])
	expect(pressed(tree, 'size')).toEqual(['3'])
	expect(button(tree, { name: 'tool', key: 'ellipse' }).press).toEqual({
		type: 'tool',
		tool: 'ellipse'
	})
	expect(button(tree, { name: 'size', key: '5' })).toMatchObject({
		label: 'Size 5',
		press: { type: 'size', size: 5 }
	})
})

test('swatches and the custom colour send the same message', () => {
	const tree = show({ color: '#E64545' })
	expect(pressed(tree, 'swatch')).toEqual(['#e64545'])
	expect(button(tree, { name: 'swatch', key: '#3b78e6' }).press).toEqual({
		type: 'color',
		value: '#3b78e6'
	})
	expect(find(tree, { name: 'custom' })).toMatchObject({
		showLabel: true,
		change: { type: 'color', value: '#E64545' }
	})
	expect(pressed(show({ color: '#123456' }), 'swatch')).toEqual([])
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
		{ tool: 'fill', size: 5, color: '#123456', lastError: 'disk full' },
		{ busy: true, error: null },
		{ undo: true, redo: true }
	)
	expect(place(other)).toEqual(before)
})
