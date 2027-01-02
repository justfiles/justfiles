// The screens as data, and the two forms' rules: each control is found in the tree and its
// message fed back to the form.
import { createLocal, type Part } from '@justfiles/app'
import { find, type ViewNode } from '@justfiles/app/view'
import { expect, test } from 'vitest'
import { initialState } from './app.ts'
import { newProjectForm, settingsForm } from './forms.ts'
import type { ProjectMeta } from './projects.ts'
import {
	type EditorView,
	editorScreen,
	galleryScreen,
	newProjectScreen,
	settingsScreen
} from './view.ts'

type By = Parameters<typeof find>[1]
type Tagged = { type: string }

// A screen must be all there is to it: JSON carries it whole.
const plain = (node: ViewNode<Tagged>) => expect(JSON.parse(JSON.stringify(node))).toEqual(node)

function get<T extends ViewNode<unknown>['type']>(node: ViewNode<unknown>, type: T, by: By) {
	const found = find(node, by)
	if (found?.type !== type) throw new Error(`${JSON.stringify(by)} is ${found?.type}`)
	return found as Extract<ViewNode<Tagged>, { type: T }>
}

const press = (node: ViewNode<unknown>, by: By) => get(node, 'button', by).press

function words(node: ViewNode<unknown> | null): string[] {
	if (node?.type === 'text') return [node.value]
	return node && 'children' in node ? node.children.flatMap(words) : []
}

// A form and its screen, driven only by what the screen's controls send.
function drive<S, M extends Tagged, E extends Tagged>(
	part: Part<S, M, E>,
	draw: (state: S) => ViewNode<M>
) {
	const effects: E[] = []
	const local = createLocal(part, (effect) => effects.push(effect))
	const tree = () => {
		const node = draw(local.state)
		plain(node)
		return node
	}
	return {
		effects,
		send: local.send,
		tree,
		button: (name: string) => get(tree(), 'button', { name }),
		value: (name: string) => get(tree(), 'field', { name }).change.value,
		error: () => words(find(tree(), { name: 'form-error' })).join(),
		press(name: string) {
			const found = get(tree(), 'button', { name })
			expect(found.disabled).toBeFalsy()
			local.send(found.press as M)
		},
		type: (name: string, value: string) =>
			local.send({ ...get(tree(), 'field', { name }).change, value } as unknown as M),
		// Return in a field.
		submit: (name: string) => local.send(get(tree(), 'field', { name }).submit as M)
	}
}

const newProject = () => drive(newProjectForm('alice'), newProjectScreen)
const meta: ProjectMeta = {
	id: 'alice.boat',
	name: 'Boat',
	app: 'src/app.ts',
	imports: { react: 'https://esm.sh/react@19.1.1' }
}
const settings = () =>
	drive(settingsForm(meta), (state) => settingsScreen(state, meta, 'alice.boat'))

test('the gallery opens a project by its identifier and shows it where names repeat', () => {
	const tree = galleryScreen([
		{ slug: 'a.boat', name: 'Boat' },
		{ slug: 'b.boat', name: 'Boat' },
		{ slug: 'a.notes', name: 'Notes' }
	])
	plain(tree)
	expect(press(tree, { name: 'new-project' })).toEqual({ type: 'new' })
	expect(press(tree, { name: 'project', key: 'b.boat' })).toEqual({ type: 'open', slug: 'b.boat' })
	expect(words(find(tree, { name: 'projects' }))).toEqual([
		'Boat',
		'a.boat',
		'›',
		'Boat',
		'b.boat',
		'›',
		'Notes',
		'›'
	])
})

test('an empty gallery offers the first project', () => {
	const tree = galleryScreen([])
	plain(tree)
	const empty = find(tree, { name: 'empty' }) as ViewNode<unknown>
	expect(words(empty)).toContain('No projects yet')
	expect(press(empty, { name: 'new-project' })).toEqual({ type: 'new' })
})

test('the identifier follows the name until it is typed, even to nothing', () => {
	const form = newProject()
	expect(form.value('id')).toBe('alice.app')
	form.type('name', 'Paper Boat!')
	expect(form.value('id')).toBe('alice.paper-boat')
	form.type('name', '')
	expect(form.value('id')).toBe('alice.app')
	form.type('id', '')
	form.type('name', 'Other')
	expect(form.value('id')).toBe('')
})

test('a project needs a name and is created once, until that fails', () => {
	const form = newProject()
	form.type('name', '  ')
	form.press('create')
	expect(form.error()).toBe('Name is required.')
	expect(form.effects).toEqual([])

	form.type('name', ' Paper Boat ')
	form.type('id', ' bob.boat ')
	const { change } = get(form.tree(), 'choice', { name: 'template' })
	form.send({ ...change, value: 'react' } as never)
	form.submit('name')
	form.submit('id')
	const create = {
		type: 'create',
		params: { name: 'Paper Boat', id: 'bob.boat', template: 'react' }
	}
	expect(form.effects).toEqual([create])
	expect([form.button('create').disabled, form.error()]).toEqual([true, ''])

	form.send({ type: 'failed', error: 'project id already exists' })
	expect(form.error()).toBe('project id already exists')
	expect([form.value('name'), form.value('id')]).toEqual([' Paper Boat ', ' bob.boat '])
	form.press('create')
	expect(form.effects).toEqual([create, create])
	form.press('cancel')
	expect(form.effects.at(-1)).toEqual({ type: 'cancel' })
})

test('settings save what is typed, trimmed, and only a valid import map', () => {
	const form = settings()
	expect(get(form.tree(), 'field', { name: 'id' })).toMatchObject({
		readOnly: true,
		change: { value: 'alice.boat' }
	})
	// Return starts a new line in these two.
	expect(get(form.tree(), 'field', { name: 'description' }).submit).toBeUndefined()
	expect(get(form.tree(), 'field', { name: 'imports' }).submit).toBeUndefined()

	for (const [imports, error] of [
		['{', /JSON/],
		['[]', /must be a JSON object/],
		['{"react":1}', /must map a name to a URL/]
	] as const) {
		form.type('imports', imports)
		form.press('save')
		expect(form.error()).toMatch(error)
	}
	form.type('name', ' ')
	form.submit('version')
	expect(form.error()).toBe('Name is required.')
	expect(form.effects).toEqual([])

	form.type('name', ' Ship ')
	form.type('version', ' ')
	form.type('description', ' Floats ')
	form.type('imports', '{"a":"https://esm.sh/a@1"}')
	form.submit('name')
	form.submit('id')
	expect(form.effects).toEqual([
		{
			type: 'saveMeta',
			params: {
				name: 'Ship',
				version: undefined,
				description: 'Floats',
				imports: { a: 'https://esm.sh/a@1' }
			}
		}
	])
	expect([form.button('save').disabled, form.error()]).toEqual([true, ''])
	form.send({ type: 'saveFailed', error: 'disk full' })
	expect([form.button('save').disabled, form.error()]).toEqual([false, 'disk full'])
})

test('an export runs once at a time and reports its failure', () => {
	const form = settings()
	const { press } = form.button('export')
	form.press('export')
	form.send(press as never)
	expect(form.effects).toEqual([{ type: 'export' }])
	expect(form.button('export')).toMatchObject({
		disabled: true,
		children: [{ value: 'Exporting…' }]
	})
	form.send({ type: 'exported', error: 'no build' })
	expect([form.button('export').disabled, form.error()]).toEqual([false, 'no build'])
	form.press('export')
	form.send({ type: 'exported' })
	expect([form.effects.length, form.error()]).toEqual([2, ''])
})

test('a project is deleted only after a second, separate answer', () => {
	const form = settings()
	form.press('ask-delete')
	const { press } = form.button('delete')
	form.press('keep')
	form.send(press as never)
	expect(form.effects).toEqual([])
	form.press('ask-delete')
	form.press('delete')
	expect(form.effects).toEqual([{ type: 'delete' }])
})

const editing: EditorView = {
	app: { ...initialState, slug: 'a.boat', name: 'Boat', files: ['app.ts'], selectedPath: 'app.ts' },
	source: { path: 'app.ts', content: '', error: null },
	status: 'idle',
	dirty: false,
	filesOpen: true,
	launched: false,
	installing: false,
	installLabel: 'Install',
	problems: [],
	previewSrc: null
}
const editor = (over: Partial<EditorView> = {}) => {
	const tree = editorScreen({ ...editing, ...over })
	plain(tree)
	return tree
}

test('the toolbar says what the app is doing and offers what comes next', () => {
	const idle = editor()
	for (const [name, type] of [
		['back', 'back'],
		['settings', 'settings'],
		['choose-icon', 'chooseIcon'],
		['run', 'run'],
		['install', 'install'],
		['toggle-files', 'toggleFiles'],
		['rescan', 'rescan']
	] as const)
		expect(press(idle, { name })).toEqual({ type })
	expect(words(find(idle, { name: 'status' }))).toEqual(['● Idle'])
	expect(words(find(idle, { name: 'path' }))).toEqual(['app.ts'])

	const running = editor({
		launched: true,
		status: 'needs-fixes',
		dirty: true,
		filesOpen: false,
		installing: true,
		installLabel: 'Installing…'
	})
	expect(find(running, { name: 'run' })).toBeNull()
	expect(press(running, { name: 'stop' })).toEqual({ type: 'stop' })
	expect(words(find(running, { name: 'status' }))).toEqual(['● Needs fixes'])
	expect(words(find(running, { name: 'path' }))).toEqual(['●', 'app.ts'])
	expect(get(running, 'button', { name: 'install' }).disabled).toBe(true)
	expect(get(running, 'button', { name: 'toggle-files' })).toMatchObject({
		pressed: false,
		hint: 'Show file tree'
	})
})

test('the code keeps its place whatever is drawn around it', () => {
	const place = (node: ViewNode<unknown>, at: unknown[] = []): unknown[] | null => {
		if (node.type === 'surface') return node.name === 'code' ? [...at, node.key] : null
		if (!('children' in node)) return null
		for (const [index, child] of node.children.entries()) {
			const found = child && place(child, [...at, child.key ?? index])
			if (found) return found
		}
		return null
	}
	const at = place(editor())
	expect(at).not.toBeNull()
	const app = { ...editing.app, selectedPath: 'b.ts' }
	for (const over of [
		{ previewSrc: '/preview?v=1' },
		{ app, dirty: true, filesOpen: false },
		{ source: { path: 'app.ts', content: null, error: 'gone' } }
	])
		expect(place(editor(over))).toEqual(at)
})

test('each run of the draft gets a preview of its own, beside the source', () => {
	expect(find(editor(), { name: 'preview' })).toBeNull()
	const tree = editor({ previewSrc: '/preview?v=2' })
	expect(find(tree, { name: 'preview' })).toMatchObject({ id: '/preview?v=2', key: '/preview?v=2' })
	expect(find(tree, { name: 'split' })).not.toBeNull()
})

test('a message stands in for code that is not here', () => {
	const message = (over: Partial<EditorView>) => find(editor(over), { name: 'source-message' })
	const loading = { path: 'app.ts', content: null, error: null }
	expect(message({})).toBeNull()
	expect(message({ app: initialState })).toMatchObject({ value: 'Empty project.' })
	expect(message({ app: { ...editing.app, selectedPath: null } })).toMatchObject({
		value: 'Select a file to edit.'
	})
	expect(message({ source: loading })).toMatchObject({ value: 'Loading…', tone: 'muted' })
	expect(message({ source: { ...loading, error: 'ENOENT' } })).toMatchObject({
		value: 'ENOENT',
		tone: 'danger'
	})
	// The file before is not the selected one.
	expect(message({ source: { path: 'b.ts', content: 'b', error: null } })).not.toBeNull()
})

test('the build reports its result, and found problems replace its own', () => {
	expect(find(editor(), { name: 'feedback' })).toBeNull()
	const build = { hash: '', result: 'ok', diagnostics: [], message: 'Built', at: 0 } as const
	const feedback = (
		result: 'ok' | 'failed',
		diagnostics: string[],
		problems: EditorView['problems']
	) => editor({ app: { ...editing.app, build: { ...build, result, diagnostics } }, problems })
	const ok = feedback('ok', [], [])
	expect(get(ok, 'text', { name: 'build' }).tone).toBeUndefined()
	expect(find(ok, { name: 'diagnostics' })).toBeNull()
	const failed = feedback('failed', ['one', 'two'], [])
	expect(get(failed, 'text', { name: 'build' }).tone).toBe('danger')
	expect(get(failed, 'text', { name: 'diagnostics' }).value).toBe('one\ntwo')

	const start = { line: 1, character: 2 }
	const problem = { range: { start, end: start }, severity: 'error', source: 'ts' } as const
	const problems = [
		{ ...problem, file: 'src/app.ts', code: 'TS1', message: 'Nope' },
		{ ...problem, file: '', message: 'Offline' }
	]
	expect(get(feedback('failed', ['one'], problems), 'text', { name: 'diagnostics' }).value).toBe(
		'src/app.ts:2:3 [error ts TS1] Nope\n[error ts] Offline'
	)
})
