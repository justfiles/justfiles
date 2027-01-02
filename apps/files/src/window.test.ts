import { expect, test } from 'vitest'
import { initialState } from './app.ts'
import {
	openPreview,
	removal,
	type Sidebar,
	type SidebarMessage,
	sidebar,
	visiblePath
} from './window.ts'

const file = (path: string, content = path) => ({
	path,
	kind: 'text' as const,
	content,
	truncated: false,
	size: content.length
})

type File = ReturnType<typeof file>

// A window whose reads are answered by hand, in any order.
function open() {
	const reads: {
		path: string
		resolve: (file: File) => void
		reject: (error: unknown) => void
	}[] = []
	const local = openPreview({
		readFile: ({ path }) =>
			new Promise<File>((resolve, reject) => reads.push({ path, resolve, reject }))
	})
	return {
		local,
		reads,
		show: (path: string | null, revision = 0) => local.send({ type: 'show', path, revision }),
		async reply(index: number, content?: string) {
			const { path, resolve } = reads[index]!
			resolve(file(path, content))
			await settle()
		},
		async fail(index: number, error: unknown) {
			reads[index]!.reject(error)
			await settle()
		}
	}
}

const settle = () => new Promise((resolve) => setTimeout(resolve))

test('the current mode decides whether the selection is shown', () => {
	const at = (currentViewing: string | null, showHidden = false) =>
		visiblePath({ ...initialState, currentViewing, showHidden })
	expect(at(null, true)).toBeNull()
	expect(at('/system/a.json')).toBeNull()
	expect(at('/system/a.json', true)).toBe('/system/a.json')
	expect(at('/Pictures/a.png')).toBe('/Pictures/a.png')
})

test('a reply for an earlier selection is ignored, whenever it comes', async () => {
	const { local, reads, show, reply, fail } = open()
	show('/a')
	show('/b')
	show('/a')
	expect(reads.map((read) => read.path)).toEqual(['/a', '/b', '/a'])
	await reply(0, 'old')
	await fail(1, new Error('gone'))
	expect(local.state).toMatchObject({ path: '/a', page: null })
	await reply(2, 'new')
	expect(local.state.page).toEqual(file('/a', 'new'))
})

test('a push that leaves the file alone reads nothing, and a change keeps it on screen', async () => {
	const { local, reads, show, reply, fail } = open()
	show('/a', 1)
	await reply(0, 'one')
	show('/a', 1)
	expect(reads).toHaveLength(1)

	show('/a', 2)
	show('/a', 3)
	expect(local.state.page).toEqual(file('/a', 'one'))
	await reply(2, 'three')
	await reply(1, 'two')
	expect(local.state.page).toEqual(file('/a', 'three'))

	show('/a', 4)
	await fail(3, new Error('ENOENT'))
	expect(local.state.page).toEqual({ error: 'ENOENT' })
	show('/a', 5)
	expect(local.state.page).toBeNull()
})

test('a closed file and a closed window take no reply', async () => {
	const { local, reads, show, reply } = open()
	show('/a')
	show(null)
	expect(reads).toHaveLength(1)
	await reply(0)
	expect(local.state).toMatchObject({ path: null, page: null })

	show('/b')
	local.dispose()
	await reply(1)
	expect(local.state.page).toBeNull()
})

const resize = (...messages: SidebarMessage[]): Sidebar =>
	messages.reduce((state, message) => sidebar.update(state, message).state, sidebar.init)

test('a drag resizes from where it began and stays within bounds', () => {
	const grab = { type: 'grab', x: 224 } as const
	expect(resize({ type: 'drag', x: 400 })).toBe(sidebar.init)
	expect(resize(grab, { type: 'drag', x: 300 }, { type: 'drag', x: 250 }).width).toBe(250)
	expect(resize(grab, { type: 'drag', x: 9999 }).width).toBe(560)
	expect(resize(grab, { type: 'drag', x: -50 }, { type: 'drag', x: 230 }).width).toBe(230)
	expect(resize(grab, { type: 'drag', x: 0 }, { type: 'drop' }, { type: 'drag', x: 500 })).toEqual({
		width: 160,
		drag: null
	})
})

test('the keyboard resizes in steps within the same bounds', () => {
	const nudge = (by: number, times: number) =>
		resize(...Array.from({ length: times }, () => ({ type: 'nudge' as const, by }))).width
	expect(nudge(16, 1)).toBe(240)
	expect(nudge(-16, 1)).toBe(208)
	expect(nudge(16, 50)).toBe(560)
	expect(nudge(-16, 50)).toBe(160)
})

test('deleting takes two clicks on one item, and another item starts over', () => {
	const click = (armed: string | null, path: string) =>
		removal.update(armed, { type: 'remove', path })
	expect(click(removal.init, '/a')).toEqual({ state: '/a' })
	expect(click('/a', '/b')).toEqual({ state: '/b' })
	expect(click('/b', '/b')).toEqual({ state: null, output: '/b' })
	expect(click(null, '/b')).toEqual({ state: '/b' })
})
