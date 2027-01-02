// `bakeTypes` is what lets a no-node_modules host (the Mac daemon's shipped bun exe, the
// browser) still type-check a draft: it collects the SDK `.d.ts` into a
// `TypesBundle` the in-memory checker overlays. These tests lock in that the bundle is
// COMPLETE enough to type the starter project cleanly — and still catches real errors —
// so a new SDK type dependency (a missing csstype-style transitive) regresses loudly.

import * as ts from 'typescript'
import { expect, test } from 'vitest'
import { bakeTypes } from './devkit-runtime.ts'
import type { ProjectInput } from './toolchain.ts'
import { typescriptToolchain } from './toolchain.typescript.ts'

// The exact app-code starter (projects.ts): defineApp + valibot, and a plain-DOM GUI
// typed off the app through `defineGUI` — exercises the SDK and valibot type chain.
const APP = `import { defineApp } from '@justfiles/app'
import * as v from 'valibot'
export type CounterState = { count: number }
export const app = defineApp({
	init: { count: 0 } as CounterState,
	update: (t) => ({
		increment: t.on(
			v.object({ amount: v.number() }),
			(state, { amount }) => ({ ...state, count: state.count + amount })
		)
	})
})`
const GUI = `import { defineGUI } from '@justfiles/app/browser'
import type { app } from './app'
export const gui = defineGUI<typeof app>({
	mount(root, state, { client }) {
		const button = document.createElement('button')
		button.onclick = () => void client.increment({ amount: 1 })
		root.append(button)
		const render = (next: { count: number } | null) => {
			button.textContent = String(next?.count ?? 0)
		}
		render(state)
		return { update: render, unmount: () => button.remove() }
	}
})`

const tsconfig: ProjectInput['tsconfig'] = {
	compilerOptions: {
		target: 'es2022',
		lib: ['es2022', 'dom', 'dom.iterable'],
		module: 'esnext',
		moduleResolution: 'bundler',
		strict: true,
		esModuleInterop: true,
		skipLibCheck: true,
		noEmit: true,
		types: []
	},
	include: ['src/app.ts', 'src/gui.ts']
}

const project = (files: Record<string, string>, entries: Record<string, string>): ProjectInput => ({
	files,
	entries,
	tsconfig
})

const baked = await bakeTypes()
const errors = (input: ProjectInput) =>
	typescriptToolchain({
		compile: async () => ({ outputs: [], diagnostics: [] }),
		ts,
		types: baked.files,
		paths: baked.paths
	}).typecheck!(input).then((r) => r.diagnostics.filter((d) => d.severity === 'error'))

test('bakes the SDK type surface (incl. transitive deps)', () => {
	const keys = Object.keys(baked.files)
	// our SDK headers are tsdown rollups (no /dist/ tree), resolved via paths.
	expect(keys).toContain('node_modules/@justfiles/app/index.d.ts')
	expect(keys).toContain('node_modules/@justfiles/app/browser.d.ts')
	expect(keys).toContain('node_modules/@justfiles/app/react.d.ts')
	expect(keys.some((k) => k.startsWith('node_modules/valibot/'))).toBe(true)
	// tagged-tag is a transitive dep of type-fest — only present if the BFS walked deps.
	expect(keys.some((k) => k.startsWith('node_modules/tagged-tag/'))).toBe(true)
	// No UI framework reaches a draft's type surface either.
	expect(keys.filter((k) => k.startsWith('node_modules/@types/react'))).toEqual([])
	// our SDK resolves through the paths import-map, not a synthesized package.json.
	expect(baked.paths['@justfiles/app/browser']).toEqual([
		'node_modules/@justfiles/app/browser.d.ts'
	])
	expect(baked.paths['@justfiles/app/react']).toEqual(['node_modules/@justfiles/app/react.d.ts'])
})

test('type-checks the starter project cleanly from the baked bundle', async () => {
	const found = await errors(
		project({ 'src/app.ts': APP, 'src/gui.ts': GUI }, { app: 'src/app.ts', gui: 'src/gui.ts' })
	)
	expect(found.map((d) => `${d.code} ${d.message}`)).toEqual([])
})

test('still flags a real type error (the overlay is not a silent pass)', async () => {
	const bad = `import * as v from 'valibot'
const n: number = 'nope'
v.nonexistentFn()`
	const found = await errors(project({ 'src/app.ts': bad }, { app: 'src/app.ts' }))
	expect(found.length).toBeGreaterThan(0)
})

const VIEW_APP = `import { defineApp } from '@justfiles/app'
import * as v from 'valibot'
export const app = defineApp({
	init: { current: null as string | null },
	update: (t) => ({
		open: t.on(v.object({ slug: v.string() }), (state, { slug }) => ({ ...state, current: slug }))
	}),
	procedures: (p) => ({
		save: p.procedure({ schema: v.object({ input: v.string() }), run: async () => 1 })
	})
})`

const VIEW = `import { defineApp } from '@justfiles/app'
import * as v from 'valibot'
import { type Action, button, field, stack, text, type ViewNode } from '@justfiles/app/view'
import type { app } from './app'
interface Submit { type: 'submit' }
type Message =
	| { type: 'draft'; value: string }
	| Submit
	| { type: 'app'; action: Action<typeof app> }
const call = (action: Action<typeof app>): Message => ({ type: 'app', action })
const row = (slug: string): ViewNode<Message> =>
	button({ key: slug, press: call({ type: 'open', params: { slug } }) }, slug)
export const view = (draft: string, slugs: string[]): ViewNode<Message> =>
	stack(
		{ gap: 'small' },
		stack(
			{ axis: 'row' },
			field({ label: 'Add', change: { type: 'draft', value: draft }, submit: { type: 'submit' } }),
			button({ press: call({ type: 'save', params: { input: draft } }), disabled: !draft }, 'Save')
		),
		slugs.length === 0 && text('Nothing saved'),
		...slugs.map(row)
	)
const minimal = defineApp({
	init: 0,
	update: t => ({
		increment: t.on(v.number(), (n, by) => n + by),
		saved: t.commit(v.number(), (_, n) => n),
		'__cmd/private': t.on(v.number(), (_, n) => n)
	})
})
export const valid: Action<typeof minimal> = { type: 'increment', params: 1 }
// @ts-expect-error Reserved result address.
export const reserved: Action<typeof minimal> = { type: '__cmd/private', params: 1 }
// @ts-expect-error Private commit.
export const hidden: Action<typeof minimal> = { type: 'saved', params: 1 }
// @ts-expect-error Not an action of the app.
call({ type: 'remove', params: { slug: 'a' } })
// @ts-expect-error The params belong to the action.
call({ type: 'open', params: { input: 'a' } })
// @ts-expect-error Not a message of this view.
export const unknown: ViewNode<Message> = stack({}, button({ press: { type: 'typo' } }, 'x'))
// @ts-expect-error An edit needs a place for its text.
field({ label: 'Add', change: { type: 'submit' } })
// @ts-expect-error An edit can carry any text.
export const narrow: ViewNode<{ type: 'draft'; value: '' }> = field({ label: 'Add', change: { type: 'draft', value: '' } })
// @ts-expect-error A message is data, not a callback.
button({ press: () => {} }, 'Go')
// @ts-expect-error A message is data, not a callback.
field({ label: 'Add', change: { type: 'draft', value: '' }, submit: () => {} })
// @ts-expect-error Spacing is a token.
stack({ gap: 12 })`

// Controls that each send another message, in one stack with leaves that send none.
const CONTROLS = `import {
	button, choice, color, field, find, type Keys, stack, surface, text, toggle, type ViewNode
} from '@justfiles/app/view'
interface Close { type: 'close' }
type Message =
	| Close
	| { type: 'move'; by: number }
	| { type: 'remove'; path: string }
	| { type: 'query' | 'ink' | 'size'; value: string }
	| { type: 'grid'; value: boolean }
	| { type: 'open' | 'enter' | 'leave' }
const close: Close = { type: 'close' }
export const view = (query: string, paths: string[]): ViewNode<Message> =>
	stack(
		{ name: 'picker', role: 'dialog', modal: true, keys: { Escape: close, Delete: { type: 'remove', path: query } } },
		surface({ name: 'editor', id: query }),
		field({
			label: 'Search', change: { type: 'query', value: query }, submit: { type: 'open' },
			focus: { type: 'enter' }, blur: { type: 'leave' },
			keys: { Escape: close, ArrowUp: { type: 'move', by: -1 }, ArrowDown: { type: 'move', by: 1 } }
		}),
		color({ label: 'Ink', change: { type: 'ink', value: '#000000' } }),
		toggle({ label: 'Grid', change: { type: 'grid', value: true } }),
		choice({ label: 'Size', options: [{ value: '16', label: '16' }], change: { type: 'size', value: '16' } }),
		...paths.map((path) =>
			button({ key: path, name: 'row', press: { type: 'remove', path } }, surface({ name: 'thumb', id: path }), path)
		),
		paths.length > 0 && stack({ role: 'status' }, text('Found'))
	)
const shared: Keys<Message> = { Escape: close }
export const reused: ViewNode<Message> = stack({ keys: shared }, field({ label: 'x', change: { type: 'query', value: '' }, keys: shared }))
export const optional = (open: boolean): ViewNode<Message> => stack({ keys: open ? { Escape: close } : undefined })
export const silent: ViewNode<never> = stack({ gap: 'small' }, surface({ name: 'icon' }), 'Text')
export const row: ViewNode<Message> | null = find(view('', []), { name: 'row', key: 'a' })
// @ts-expect-error A key sends a message of this view.
export const stackKey: ViewNode<Message> = stack({ keys: { Escape: { type: 'typo' } } }, surface({ name: 'x' }))
// @ts-expect-error So does a key of a field.
export const fieldKey: ViewNode<Message> = field({ label: 'x', change: { type: 'query', value: '' }, keys: { Escape: { type: 'typo' } } })
// @ts-expect-error Each message keeps its own payload.
export const mixed: ViewNode<Message> = stack({ keys: { Escape: close, ArrowUp: { type: 'move', path: 'a' } } })
// @ts-expect-error A blur sends a message of this view.
export const blur: ViewNode<Message> = field({ label: 'x', change: { type: 'query', value: '' }, blur: { type: 'typo' } })
// @ts-expect-error Return is the submit of a field.
stack({ keys: { Escape: close, Enter: close } })
// @ts-expect-error Not a key.
field({ label: 'x', change: { type: 'query', value: '' }, keys: { Esc: close } })
// @ts-expect-error A message is data, not a callback.
stack({ keys: { Escape: () => {} } })
// @ts-expect-error A toggle holds a boolean.
toggle({ label: 'Grid', change: { type: 'grid', value: 'on' } })
// @ts-expect-error A toggle can send either value.
export const stuck: ViewNode<{ type: 'grid'; value: true }> = toggle({ label: 'Grid', change: { type: 'grid', value: true } })
// @ts-expect-error A choice has options.
choice({ label: 'Size', change: { type: 'size', value: '16' } })
// @ts-expect-error A button holds no controls.
button({ press: close }, toggle({ label: 'Grid', change: { type: 'grid', value: true } }))
// @ts-expect-error Nor a stack that answers keys.
button({ press: close }, stack({ keys: { Escape: close } }))
// @ts-expect-error A surface is named.
surface({ id: 'a' })
// @ts-expect-error There are three levels.
text('x', { heading: 4 })`

test('the controls of a view keep their own messages apart', async () => {
	const found = await errors(
		project(
			{ 'src/app.ts': VIEW_APP, 'src/gui.ts': CONTROLS },
			{ app: 'src/app.ts', gui: 'src/gui.ts' }
		)
	)
	expect(found.map((d) => `${d.code} ${d.message}`)).toEqual([])
})

test('a portable view accepts its own messages and public actions, and nothing else', async () => {
	const found = await errors(
		project(
			{ 'src/app.ts': VIEW_APP, 'src/gui.ts': VIEW },
			{ app: 'src/app.ts', gui: 'src/gui.ts' }
		)
	)
	expect(found.map((d) => `${d.code} ${d.message}`)).toEqual([])
})
