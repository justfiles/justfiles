import * as esbuild from 'esbuild'
import * as ts from 'typescript'
import * as v from 'valibot'
import { expect, test } from 'vitest'
import { tsconfigFor } from './capabilities/devkit/devkit.ts'
import { esbuildCompile } from './capabilities/devkit/toolchain.esbuild.ts'
import { typescriptToolchain } from './capabilities/devkit/toolchain.typescript.ts'
import { volume } from './capabilities/volume/index.ts'
import { createLocal, defineApp, lift, type Part, type PartStep, toEdge } from './index.ts'

// A confirmation knows only that it was answered; its owner knows about what.
type Confirm = { open: boolean }
type ConfirmMessage = 'open' | 'cancel' | 'confirm'
const confirm: Part<Confirm, ConfirmMessage, 'focus', 'confirmed'> = {
	init: { open: false },
	update(state, message) {
		if (message === 'open') return { state: { open: true }, effect: 'focus' }
		if (!state.open) return { state }
		return { state: { open: false }, output: message === 'confirm' ? 'confirmed' : undefined }
	}
}

type Panel = { target: string; confirm: Confirm; removed: string[] }
type PanelEffect = { type: 'focus' } | { type: 'remove'; id: string }
const panel: Part<Panel, ConfirmMessage, PanelEffect> = {
	init: { target: 'a', confirm: confirm.init, removed: [] },
	update: (state, message) =>
		lift(confirm.update(state.confirm, message), {
			state: (child) => ({ ...state, confirm: child }),
			effect: () => ({ type: 'focus' as const }),
			output: (step) => ({
				// The child's closed state is already in place here.
				state: { ...step.state, removed: step.state.confirm.open ? [] : [step.state.target] },
				effect: { type: 'remove' as const, id: step.state.target }
			})
		})
}

test('a parent installs the child state, then handles its output', () => {
	const opened = panel.update(panel.init, 'open')
	expect(opened).toEqual({
		state: { target: 'a', confirm: { open: true }, removed: [] },
		effect: { type: 'focus' }
	})
	const confirmed = panel.update(opened.state, 'confirm')
	expect(confirmed).toEqual({
		state: { target: 'a', confirm: { open: false }, removed: ['a'] },
		effect: { type: 'remove', id: 'a' }
	})
	// A repeated confirmation finds the dialog closed.
	expect(panel.update(confirmed.state, 'confirm').effect).toBeUndefined()
	expect(panel.update(opened.state, 'cancel').effect).toBeUndefined()
})

test('an output handler receives the lifted effect and can output again', () => {
	const child: PartStep<number, string, 0> = { state: 1, effect: 'load', output: 0 }
	const step = lift(child, {
		state: (count) => ({ count }),
		effect: (effect) => [effect],
		output: (step, output) => ({
			...step,
			effect: [...(step.effect ?? []), 'save'],
			output: `got ${output}`
		})
	})
	expect(step).toEqual({ state: { count: 1 }, effect: ['load', 'save'], output: 'got 0' })
})

// The same part, as an app's durable state and as a window's private state.
type NamesMessage = { type: 'add'; name: string } | { type: 'store' }
const names: Part<string[], NamesMessage, { save: string[] }> = {
	init: [],
	update: (state, message) =>
		message.type === 'add'
			? { state: [...state, message.name] }
			: { state, effect: { save: state } }
}

test('one part runs under validated app edges and in a window, with array state', async () => {
	const app = defineApp({
		init: names.init,
		capabilities: { volume: volume({ scopes: [] }) },
		update: (t) => {
			const update = (state: string[], message: NamesMessage) =>
				toEdge(
					lift(names.update(state, message), {
						state: (next) => next,
						effect: ({ save }) =>
							t
								.cmd('volume', 'writeFile', '/names', new TextEncoder().encode(save.join()))
								.to('stored')
					})
				)
			return {
				add: t.on(v.object({ name: v.string() }), (state, { name }) =>
					update(state, { type: 'add', name })
				),
				store: t.commit(v.object({}), (state) => update(state, { type: 'store' })),
				stored: t.fromResult('volume', 'writeFile', (state) => toEdge({ state }))
			}
		}
	})

	const added = await app.dispatch(
		{ type: 'add', params: { name: 'Ada' } },
		{ state: ['Bo', 'Cy'] }
	)
	expect(added.state).toEqual(['Bo', 'Cy', 'Ada'])
	expect(added.command).toBeUndefined()
	const stored = await app.dispatch({ type: 'store', params: {} }, { state: ['Ada', 'Bo'] })
	expect(stored.state).toEqual(['Ada', 'Bo'])
	expect(stored.command).toMatchObject({ kind: 'capability', method: 'writeFile', to: 'stored' })
	await expect(app.dispatch({ type: 'add', params: { name: 1 } }, { state: [] })).rejects.toThrow(
		/invalid params for add/
	)
	expect(Object.keys(app.actions)).toEqual(['add'])

	const saved: string[][] = []
	const local = createLocal(names, ({ save }) => saved.push(save))
	local.send({ type: 'add', name: 'Ada' })
	local.send({ type: 'store' })
	expect(local.state).toEqual(['Ada'])
	expect(saved).toEqual([['Ada']])
	expect(names.init).toEqual([])
})

// Keyed rows in a plain record. The parent owns creation, removal and generations.
type Row = { generation: number; status: 'idle' | 'loading' | 'ready' | 'failed' }
type RowMessage = { type: 'load' } | { type: 'settled'; ok: boolean }
type RowsMessage =
	| { type: 'create'; key: string }
	| { type: 'remove'; key: string }
	| { type: 'reorder'; order: string[] }
	| { type: 'row'; key: string; generation: number; message: RowMessage }
type Rows = { order: string[]; rows: Record<string, Row>; generation: number }
type RowsEffect = { key: string; generation: number }

const row: Part<Row, RowMessage, 'load'> = {
	init: { generation: 0, status: 'idle' },
	update: (state, message) =>
		message.type === 'load'
			? { state: { ...state, status: 'loading' }, effect: 'load' }
			: { state: { ...state, status: message.ok ? 'ready' : 'failed' } }
}

const rows: Part<Rows, RowsMessage, RowsEffect> = {
	init: { order: [], rows: {}, generation: 0 },
	update(state, message) {
		if (message.type === 'reorder') return { state: { ...state, order: message.order } }
		const { key } = message
		const current = Object.hasOwn(state.rows, key) ? state.rows[key] : undefined
		if (message.type === 'create') {
			if (current) return { state }
			const generation = state.generation + 1
			const created = [...Object.entries(state.rows), [key, { ...row.init, generation }]]
			return {
				state: { order: [...state.order, key], rows: Object.fromEntries(created), generation }
			}
		}
		if (!current) return { state }
		if (message.type === 'remove') {
			const kept = Object.entries(state.rows).filter(([name]) => name !== key)
			const order = state.order.filter((name) => name !== key)
			return { state: { ...state, order, rows: Object.fromEntries(kept) } }
		}
		const { generation } = message
		if (current.generation !== generation) return { state }
		return lift(row.update(current, message.message), {
			state: (child) => ({
				...state,
				rows: Object.fromEntries(
					Object.entries(state.rows).map(([name, old]) => [name, name === key ? child : old])
				)
			}),
			effect: () => ({ key, generation })
		})
	}
}

const rowsWindow = () => {
	const replies: Record<string, (ok: boolean) => void> = {}
	const local = createLocal(rows, ({ key, generation }, send) => {
		replies[`${key}:${generation}`] = (ok) =>
			send({ type: 'row', key, generation, message: { type: 'settled', ok } })
	})
	const load = (key: string, generation: number) =>
		local.send({ type: 'row', key, generation, message: { type: 'load' } })
	return { local, load, replies }
}

test('keyed rows settle independently and keep their state when reordered', () => {
	const { local, load, replies } = rowsWindow()
	local.send({ type: 'create', key: 'a' })
	local.send({ type: 'create', key: 'b' })
	load('a', 1)
	load('b', 2)
	local.send({ type: 'reorder', order: ['b', 'a'] })
	replies['a:1']!(false)
	expect(local.state.rows.b).toEqual({ generation: 2, status: 'loading' })
	replies['b:2']!(true)
	expect(local.state.order.map((key) => local.state.rows[key]!.status)).toEqual(['ready', 'failed'])
})

test('a reply for a removed or recreated row changes nothing', () => {
	const { local, load, replies } = rowsWindow()
	local.send({ type: 'create', key: 'a' })
	load('a', 1)
	local.send({ type: 'remove', key: 'a' })
	const removed = local.state
	replies['a:1']!(true)
	expect(local.state).toBe(removed)
	local.send({ type: 'create', key: 'a' })
	const recreated = local.state
	replies['a:1']!(true)
	expect(local.state).toBe(recreated)
	expect(local.state.rows.a).toEqual({ generation: 2, status: 'idle' })
})

test.each([
	'__proto__',
	'constructor',
	'toString',
	'hasOwnProperty'
])('%s is an ordinary key', (key) => {
	const { local, load, replies } = rowsWindow()
	const empty = local.state
	load(key, 1)
	local.send({ type: 'remove', key })
	expect(local.state).toBe(empty)
	local.send({ type: 'create', key })
	load(key, 1)
	replies[`${key}:1`]!(true)
	expect(Object.entries(local.state.rows)).toEqual([[key, { generation: 1, status: 'ready' }]])
	expect(({} as Record<string, unknown>).status).toBeUndefined()
})

test('the types require every child effect and output to be handled', async () => {
	const src = `import { createLocal, defineApp, lift, type Part, type PartStep, toEdge } from '@justfiles/app'
import * as v from 'valibot'
declare const plain: PartStep<number>
declare const loud: PartStep<number, 'focus', 'done'>
const state = (count: number) => ({ count })
export const lifted: PartStep<{ count: number }> = lift(plain, { state })
export const mapped: PartStep<{ count: number }, { focus: string }, string> = lift(loud, {
	state,
	effect: (effect) => ({ focus: effect }),
	output: (step, output) => ({ ...step, output: output.toUpperCase() })
})
// @ts-expect-error The child's effect is not handled.
lift(loud, { state, output: (step) => step })
// @ts-expect-error The child's output is not handled.
lift(loud, { state, effect: (effect) => effect })
// @ts-expect-error Undefined does not handle an effect.
lift(loud, { state, effect: undefined, output: (step) => step })
// @ts-expect-error Undefined does not handle an output.
lift(loud, { state, effect: (effect) => effect, output: undefined })
// @ts-expect-error This child has no output.
lift(plain, { state, output: () => ({ state: { count: 0 } }) })
// @ts-expect-error A step always names its state.
export const missing: PartStep<number, 'focus'> = { effect: 'focus' }

declare const child: Part<number, 'go', 'focus', 'done'>
declare const list: Part<string[], string>
// @ts-expect-error A root has no owner to take an output.
toEdge(child.update(0, 'go'))
// @ts-expect-error A window has no owner to take an output.
createLocal(child, () => {})
declare const effectful: Part<number, 'go', 'focus'>
// @ts-expect-error Something must run the effects.
createLocal(effectful)
createLocal(effectful, (effect: 'focus', send) => {
	send('go')
	// @ts-expect-error Replies are messages of the part.
	send('stop')
})
// @ts-expect-error Input is a message of the part.
createLocal(effectful, () => {}).send('stop')

export const app = defineApp({
	init: list.init,
	update: (t) => ({
		add: t.on(v.string(), (names, name) => toEdge(list.update(names, name))),
		clear: t.commit(v.object({}), () => toEdge({ state: [] as string[] })),
		// @ts-expect-error An app edge's effect is a command.
		focus: t.on(v.object({}), (names) => toEdge({ state: names, effect: 'focus' as const }))
	})
})
`
	const toolchain = typescriptToolchain({
		compile: (input) => esbuildCompile(input, esbuild.build, {}),
		ts
	})
	const { diagnostics } = await toolchain.typecheck({
		files: { 'app.ts': src },
		entries: { app: 'app.ts' },
		tsconfig: tsconfigFor({ id: 'demo', name: 'Demo', app: 'app.ts' })
	})
	expect(diagnostics.filter((d) => d.severity === 'error')).toEqual([])
}, 30_000)
