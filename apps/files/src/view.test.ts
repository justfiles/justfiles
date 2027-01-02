// The whole screen as data, drawn from a real preview, and the item menu with its messages
// fed back to the rule behind them.
import { find, type ViewNode } from '@justfiles/app/view'
import { expect, test } from 'vitest'
import { itemMenu, screen, type Tree } from './view.ts'
import { type Preview, preview, removal } from './window.ts'

type Page = Exclude<Preview['page'], null>
type Node = ViewNode<unknown>

const tree: Tree = { count: 1, error: null }
const closed = preview.init
const text: Page = {
	path: '/notes/trips/kyoto.md',
	kind: 'text',
	content: '# Kyoto\n\n<b>temples</b>',
	truncated: false,
	size: 2560
}
const image: Page = {
	path: '/pictures/cat.png',
	kind: 'image',
	dataUrl: 'data:image/png;base64,AAAA',
	truncated: false,
	size: 900
}

// The window after selecting `path` and, unless it still loads, reading it.
function opened(path: string, page?: Page): Preview {
	const { state } = preview.update(closed, { type: 'show', path, revision: 0 })
	return page ? preview.update(state, { type: 'read', request: state.request, page }).state : state
}

function words(node: Node | null): string[] {
	if (!node) return []
	if (node.type === 'text') return [node.value]
	if (node.type === 'surface') return [`<${[node.name, node.id].filter(Boolean).join(' ')}>`]
	return 'children' in node ? node.children.flatMap(words) : []
}

const part = (node: Node, name: string) => words(find(node, { name }))

test('every screen is plain data, without the bytes of an image', () => {
	const screens = [
		screen(closed, { count: null, error: null }, false),
		screen(closed, { count: 0, error: 'EIO' }, true),
		screen(opened('/a'), tree, false),
		screen(opened('/a', { error: 'ENOENT' }), tree, false),
		screen(opened(text.path, { ...text, truncated: true }), tree, false),
		screen(opened(image.path, image), tree, false)
	]
	for (const node of [...screens, itemMenu({ path: '/a', kind: 'file' }, null)])
		expect(JSON.parse(JSON.stringify(node))).toEqual(node)
	expect(JSON.stringify(screens)).not.toContain('base64')
})

test('the sidebar names the mode and shows the tree once it has something to show', () => {
	const sidebar = (tree: Tree, showHidden = false) =>
		part(screen(closed, tree, showHidden), 'sidebar')
	expect(sidebar({ count: null, error: null })).toEqual(['Files', 'Loading…'])
	expect(sidebar({ count: 0, error: null })).toEqual(['Files', 'No files yet — ⌘⇧. shows all'])
	expect(sidebar({ count: 0, error: null }, true)).toEqual(['Files', 'All files', 'No files yet'])
	expect(sidebar(tree)).toEqual(['Files', '<tree>'])
	expect(sidebar({ count: 0, error: 'EIO' })).toEqual([
		'Files',
		'EIO',
		'No files yet — ⌘⇧. shows all'
	])
	const failed = screen(closed, { count: 2, error: 'EIO' }, false)
	expect(part(failed, 'sidebar')).toEqual(['Files', 'EIO', '<tree>'])
	// Pierre covers this pane completely. Errors must be outside it.
	expect(part(failed, 'tree-pane')).toEqual(['<tree>'])
})

test('the preview follows its file from loading to text, an image or an error', () => {
	const main = (state: Preview) => part(screen(state, tree, false), 'main')
	expect(main(closed)).toEqual(['Select a file to preview'])
	expect(main(opened(text.path))).toEqual(['kyoto.md', text.path, 'Loading…'])
	expect(main(opened(text.path, text))).toEqual(['kyoto.md', text.path, '2.5 KB', text.content])
	expect(main(opened(text.path, { ...text, truncated: true })).at(-1)).toBe('… preview truncated')
	expect(main(opened(text.path, { error: 'ENOENT' }))).toEqual(['kyoto.md', text.path, 'ENOENT'])
	expect(main(opened(image.path, image))).toEqual([
		...['cat.png', image.path, '900 B'],
		`<image ${image.path}>`
	])
	expect(main(opened(image.path, { ...image, dataUrl: null, size: 9 << 20 }))).toEqual([
		...['cat.png', image.path, '9 MB'],
		'Image too large to preview'
	])
	expect(main(opened('/empty', { ...text, path: '/empty', content: '', size: 0 }))).toEqual([
		...['empty', '/empty', '0 B'],
		''
	])
})

test('a selection reaches the preview without moving the tree or the resize handle', () => {
	const before = screen(closed, tree, false)
	const after = screen(opened(text.path, text), tree, true)
	for (const name of ['tree', 'resizer'])
		expect(find(after, { name })).toEqual(find(before, { name }))
	const places = (node: Node) => 'children' in node && node.children.map((child) => child?.name)
	expect(places(after)).toEqual(places(before))
})

test('the menu deletes an item on its second click, and starts over on another', () => {
	const a = { path: '/notes/a.md', kind: 'file' } as const
	const b = { path: '/notes/trips', kind: 'directory' } as const
	let armed = removal.init
	const press = (item: typeof a | typeof b) => {
		const found = find(itemMenu(item, armed), { name: 'delete' })
		if (found?.type !== 'button') throw new Error('No Delete')
		const step = removal.update(armed, found.press)
		armed = step.state
		return step.output
	}
	const label = (item: typeof a | typeof b) => words(itemMenu(item, armed))

	expect(itemMenu(a, armed)).toMatchObject({ role: 'menu', children: [{ role: 'menuitem' }] })
	expect(label(a)).toEqual(['Delete file'])
	expect(press(a)).toBeUndefined()
	expect(label(a)).toEqual(['Click again to confirm'])
	expect(label(b)).toEqual(['Delete folder'])
	expect(press(b)).toBeUndefined()
	expect(label(a)).toEqual(['Delete file'])
	expect(press(b)).toBe('/notes/trips')
	expect(label(b)).toEqual(['Delete folder'])
})
