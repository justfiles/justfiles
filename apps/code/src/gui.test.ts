// The GUI's wiring, on a stub of the React root and of CodeMirror: which screen it draws, the
// client calls each message starts, and what outlives what. The forms' rules and what each
// screen looks like are tested in `view.test.ts`.
import type { ViewProps } from '@justfiles/app/react'
import { find, type ViewNode } from '@justfiles/app/view'
import type { ReactElement } from 'react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { type CodeState, initialState } from './app.ts'
import type { EditorScreenProps } from './editor-screen.tsx'
import { gui } from './gui.tsx'
import { editorScreen } from './view.ts'

const stub = vi.hoisted(() => ({
	drawn: [] as unknown[],
	editors: [] as { destroy: () => void }[]
}))

vi.mock('react-dom/client', () => ({
	createRoot: () => ({
		render: (next: unknown) => stub.drawn.push(next),
		unmount: () => stub.drawn.push(null)
	})
}))
vi.mock('./editor', () => ({
	createEditor() {
		const editor = { setDoc: vi.fn(), setDiagnostics: vi.fn(), destroy: vi.fn() }
		stub.editors.push(editor)
		return editor
	}
}))
vi.mock('./editor-screen', () => ({ EditorScreen: 'editor-screen' }))

beforeEach(() => {
	stub.drawn.length = 0
	stub.editors.length = 0
	const saved = new Map([['app-code.org', 'alice']])
	vi.stubGlobal('localStorage', {
		getItem: (key: string) => saved.get(key) ?? null,
		setItem: (key: string, value: string) => saved.set(key, value)
	})
	vi.stubGlobal('document', {
		createElement: () => ({ remove() {} }),
		head: { append() {} }
	})
})
afterEach(() => vi.unstubAllGlobals())

const settle = () => new Promise((resolve) => setTimeout(resolve))

type Message = { type: string }
type Screen = { node: ViewNode<Message>; send: (message: Message) => void }

async function mount() {
	const calls: string[] = []
	const dialogs: unknown[] = []
	const held = new Map<string, { resolve(): void; reject(error: Error): void }>()
	const waiting = new Map<string, Promise<void>>()
	let state: CodeState = initialState
	let push!: (next: CodeState) => void
	const opened = (slug: string): CodeState => ({
		...initialState,
		slug,
		name: slug,
		files: ['app.ts'],
		selectedPath: 'app.ts'
	})
	const replies: Record<string, (params: { slug: string; id: string }) => unknown> = {
		listProjects: () => [{ slug: 'a.boat', name: 'Boat' }],
		create: ({ id }) => ({ slug: id }),
		open: ({ slug }) => {
			state = opened(slug)
			return state
		},
		readFile: () => 'code',
		readIcon: () => null,
		readMeta: () => ({ id: 'a.boat', name: 'Boat' }),
		typecheck: () => ({ diagnostics: [] }),
		run: () => ({ state, preview: { kind: 'url', src: '/preview' } })
	}
	const { unmount } = gui.mount({} as HTMLElement, null, {
		transport: {
			async invoke({ type, params }) {
				calls.push(type)
				await waiting.get(type)
				return replies[type]?.(params as never)
			},
			subscribe(listener) {
				push = listener
				return () => {}
			}
		},
		dialog: { request: async (request) => void dialogs.push(request) }
	})
	await settle()
	const root = () => (stub.drawn.at(-1) as ReactElement<{ children: ReactElement }>).props.children
	const editor = () => {
		expect(root().type).toBe('editor-screen')
		return root().props as EditorScreenProps
	}
	// The screen in front: the settings are drawn over the editor.
	const screen = (): Screen => {
		if (root().type !== 'editor-screen') return root().props as Screen
		const { view, send, settings } = editor()
		if (settings) return (settings as ReactElement<ViewProps<Message>>).props
		return { node: editorScreen(view), send: send as Screen['send'] }
	}
	const w = {
		calls,
		dialogs,
		editor,
		screen,
		push: (next: Partial<CodeState>) => push({ ...state, ...next }),
		unmount,
		has: (name: string) => find(screen().node, { name }) !== null,
		async press(name: string) {
			const { node, send } = screen()
			const found = find(node, { name })
			if (found?.type !== 'button') throw new Error(`No button ${name}`)
			send(found.press)
			await settle()
		},
		type(name: string, value: string) {
			const { node, send } = screen()
			const found = find(node, { name })
			if (found?.type !== 'field') throw new Error(`No field ${name}`)
			send({ ...found.change, value } as Message)
		},
		// Keeps the next calls of this type waiting for `reply`.
		hold(type: string) {
			waiting.set(type, new Promise((resolve, reject) => held.set(type, { resolve, reject })))
		},
		async reply(type: string, error?: Error) {
			waiting.delete(type)
			if (error) held.get(type)?.reject(error)
			else held.get(type)?.resolve()
			await settle()
		}
	}
	return w
}

test('a new project is created, remembered and opened, and a failure keeps the form', async () => {
	const w = await mount()
	await w.press('new-project')
	w.type('name', 'Paper Boat')
	w.type('id', 'bob.boat')
	w.hold('create')
	await w.press('create')
	await w.reply('create', new Error('taken'))
	expect(JSON.stringify(w.screen().node)).toContain('taken')
	await w.press('create')
	expect(w.editor().view.app.slug).toBe('bob.boat')
	expect(localStorage.getItem('app-code.org')).toBe('bob')
	expect(w.calls.filter((type) => type === 'create')).toHaveLength(2)
})

test('a late failure of an abandoned form draws nothing', async () => {
	const w = await mount()
	await w.press('new-project')
	w.type('name', 'Paper Boat')
	w.hold('create')
	await w.press('create')
	await w.press('cancel')
	expect(w.has('projects')).toBe(true)
	const drawn = stub.drawn.length
	await w.reply('create', new Error('taken'))
	expect(stub.drawn).toHaveLength(drawn)
})

test('a late success of a canceled form opens nothing, and the gallery lists it', async () => {
	const w = await mount()
	await w.press('new-project')
	w.type('name', 'Paper Boat')
	w.type('id', 'bob.boat')
	w.hold('create')
	await w.press('create')
	// It comes while the gallery still waits for its own list.
	w.hold('listProjects')
	await w.press('cancel')
	w.calls.length = 0
	await w.reply('create')
	await w.reply('listProjects')
	expect(w.calls).toEqual(['listProjects'])
	expect(w.has('projects')).toBe(true)
	expect(localStorage.getItem('app-code.org')).toBe('alice')
})

test('a late success leaves the editor opened since alone', async () => {
	const w = await mount()
	await w.press('new-project')
	w.type('name', 'Paper Boat')
	w.hold('create')
	await w.press('create')
	await w.press('cancel')
	await w.press('project')
	w.calls.length = 0
	await w.reply('create')
	expect(w.calls).toEqual([])
	expect(w.editor().view.app.slug).toBe('a.boat')
	expect(stub.editors).toHaveLength(1)
})

test('a late success after unmounting does nothing', async () => {
	const w = await mount()
	await w.press('new-project')
	w.type('name', 'Paper Boat')
	w.type('id', 'bob.boat')
	w.hold('create')
	await w.press('create')
	await w.unmount()
	w.calls.length = 0
	await w.reply('create')
	expect(w.calls).toEqual([])
	expect(localStorage.getItem('app-code.org')).toBe('alice')
	expect(stub.drawn.at(-1)).toBeNull()
})

test('a late list does not replace the screen chosen since', async () => {
	const w = await mount()
	// A project created behind a canceled form has the drawn gallery list again.
	await w.press('new-project')
	w.type('name', 'Paper Boat')
	w.hold('create')
	await w.press('create')
	await w.press('cancel')
	w.hold('listProjects')
	await w.reply('create')
	await w.press('new-project')
	w.type('name', 'Draft')
	await w.reply('listProjects')
	expect(find(w.screen().node, { name: 'name' })).toMatchObject({ change: { value: 'Draft' } })
})

test('a form being canceled takes no more', async () => {
	const w = await mount()
	await w.press('new-project')
	w.type('name', 'Paper Boat')
	w.hold('listProjects')
	await w.press('cancel')
	await w.press('create')
	await w.press('cancel')
	expect(w.calls).not.toContain('create')
	expect(w.calls.filter((type) => type === 'listProjects')).toHaveLength(2)
	await w.reply('listProjects')
	expect(w.has('projects')).toBe(true)
})

test('nothing navigates while a project opens', async () => {
	const w = await mount()
	w.hold('open')
	await w.press('project')
	await w.press('new-project')
	expect(w.has('projects')).toBe(true)
	await w.reply('open')
	expect(w.editor().view.app.slug).toBe('a.boat')

	await w.press('back')
	await w.press('new-project')
	w.type('name', 'Paper Boat')
	w.type('id', 'bob.boat')
	w.hold('open')
	await w.press('create')
	await w.press('cancel')
	expect(w.has('create')).toBe(true)
	await w.reply('open')
	expect(w.editor().view.app.slug).toBe('bob.boat')
})

test('opening and leaving do not overlap', async () => {
	const w = await mount()
	w.hold('open')
	await w.press('project')
	await w.press('project')
	await w.reply('open')
	expect(w.calls.filter((type) => type === 'open')).toHaveLength(1)
	expect(stub.editors).toHaveLength(1)

	w.hold('stop')
	await w.press('back')
	await w.press('back')
	w.calls.length = 0
	await w.reply('stop')
	expect(w.calls).toEqual(['close', 'listProjects'])
	expect(w.has('projects')).toBe(true)
	expect(stub.editors[0]?.destroy).toHaveBeenCalledTimes(1)
})

test('a project that does not open says so and returns to the gallery', async () => {
	const w = await mount()
	w.hold('open')
	await w.press('project')
	await w.reply('open', new Error('gone'))
	expect(w.dialogs).toEqual([{ kind: 'alert', title: 'Could not open the project', body: 'gone' }])
	expect(w.has('projects')).toBe(true)
})

test('the editor and its preview outlive the settings, whose draft outlives a push', async () => {
	const w = await mount()
	await w.press('project')
	await w.press('run')
	const { code, view } = w.editor()
	expect(view.previewSrc).toContain('/preview')
	await w.press('settings')
	w.type('name', 'Draft')
	w.push({ name: 'Elsewhere' })
	expect(find(w.screen().node, { name: 'name' })).toMatchObject({ change: { value: 'Draft' } })
	expect(w.editor().code).toBe(code)
	expect(w.editor().view.previewSrc).toBe(view.previewSrc)

	await w.press('cancel')
	expect(w.editor()).toMatchObject({ settings: null, code })
	expect(w.calls).not.toContain('saveMeta')
	expect(stub.editors).toHaveLength(1)
	await w.press('settings')
	expect(find(w.screen().node, { name: 'name' })).toMatchObject({ change: { value: 'Boat' } })
})

test('a save closes the settings it came from, and not ones opened since', async () => {
	const w = await mount()
	await w.press('project')
	await w.press('settings')
	w.hold('saveMeta')
	await w.press('save')
	await w.press('cancel')
	await w.press('settings')
	await w.reply('saveMeta')
	expect(w.editor().settings).not.toBeNull()
	await w.press('save')
	expect(w.editor().settings).toBeNull()
})

test('stop ends a run in flight, whose preview never shows', async () => {
	const w = await mount()
	await w.press('project')
	w.hold('run')
	await w.press('run')
	await w.press('stop')
	expect(w.calls).not.toContain('stop')
	await w.reply('run')
	expect(w.calls).toContain('stop')
	expect(w.has('run')).toBe(true)
	expect(w.editor().view.previewSrc).toBeNull()
})

test('a confirmed delete tears the editor down before it removes the project', async () => {
	const w = await mount()
	await w.press('project')
	await w.press('settings')
	await w.press('ask-delete')
	w.calls.length = 0
	await w.press('delete')
	expect(w.calls).toEqual(['stop', 'close', 'remove', 'listProjects'])
	expect(w.has('projects')).toBe(true)
})

test('a delete that fails says so, and still disposes of the editor once', async () => {
	const w = await mount()
	await w.press('project')
	await w.press('settings')
	await w.press('ask-delete')
	w.hold('remove')
	await w.press('delete')
	expect(stub.editors[0]?.destroy).not.toHaveBeenCalled()
	await w.reply('remove', new Error('disk full'))
	expect(w.dialogs).toEqual([
		{ kind: 'alert', title: 'Could not delete the project', body: 'disk full' }
	])
	expect(w.has('projects')).toBe(true)
	await w.unmount()
	expect(stub.editors[0]?.destroy).toHaveBeenCalledTimes(1)
})

test('a failed run, stop and install are told by the host', async () => {
	const w = await mount()
	await w.press('project')
	for (const [type, name] of [
		['install', 'install'],
		['run', 'run'],
		['readMeta', 'settings']
	] as const) {
		w.hold(type)
		await w.press(name)
		await w.reply(type, new Error(type))
	}
	await w.press('run')
	w.hold('stop')
	await w.press('stop')
	await w.reply('stop', new Error('stop'))
	expect(w.dialogs).toMatchObject(
		['install', 'run', 'readMeta', 'stop'].map((body) => ({ kind: 'alert', body }))
	)
	expect(w.has('run')).toBe(true)
})

test('unmounting drops what is still on its way', async () => {
	const w = await mount()
	await w.press('project')
	await w.press('settings')
	w.hold('saveMeta')
	await w.press('save')
	await w.unmount()
	const drawn = stub.drawn.length
	expect(stub.drawn.at(-1)).toBeNull()
	await w.reply('saveMeta')
	expect(stub.drawn).toHaveLength(drawn)
})

test('a delayed icon read cannot write into the next project', async () => {
	let finish!: () => void
	vi.stubGlobal(
		'FileReader',
		class {
			result = 'data:image/png;base64,AAAA'
			onload!: () => void
			readAsDataURL() {
				finish = this.onload
			}
		}
	)
	const w = await mount()
	await w.press('project')
	w.editor().onIconFile(new File([], 'icon.png'))
	await w.press('back')
	await w.press('project')
	finish()
	expect(w.calls).not.toContain('writeIcon')
})
