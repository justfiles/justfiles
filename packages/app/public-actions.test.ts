import { volume } from '@justfiles/fs'
import { memStore } from '@justfiles/fs/mem'
import * as v from 'valibot'
import { expect, test } from 'vitest'
import { appBundleFromMemory } from './app.ts'
import { volume as volumeCap } from './capabilities/volume/index.ts'
import { type Capabilities, kernel, type Sandbox } from './kernel.ts'
import { defineApp } from './sdk.ts'

// What a caller outside the app may dispatch: the actions discovery advertises, to
// the audience each one names. Everything else the reducer understands belongs to the
// kernel and the app's own procedures.

type State = { log: string[] }
const text = v.object({ text: v.string() })
const append = (state: State, line: string): State => ({ log: [...state.log, line] })

const app = defineApp({
	init: { log: [] } as State,
	capabilities: { files: volumeCap({ scopes: ['system'] }) },
	subscriptions: (_state, sub) => [sub.capability('files', 'watch', { path: '/' }).to('changed')],
	update: (t) => ({
		add: t.on(text, (state, { text }) => append(state, text)),
		scan: t.on(v.object({}), (state) => [
			state,
			t.cmd('files', 'scan', { path: '/' }).to('scanned')
		]),
		scanned: t.fromResult('files', 'scan', (state, result) =>
			append(state, result.ok ? 'scanned' : 'failed')
		),
		changed: t.fromEvent('files', 'watch', (state) => append(state, 'changed')),
		imported: t.commit(text, (state, { text }) => append(state, text))
	}),
	procedures: (p) => ({
		shared: p.procedure({
			schema: text,
			async run(params, handle) {
				const { seq } = await handle.dispatch({ type: 'imported', params })
				return handle.settled(seq)
			}
		}),
		forGui: p.procedure({ audience: 'gui', schema: v.object({}), run: () => 'gui' }),
		forAgent: p.procedure({ audience: 'agent', schema: v.object({}), run: () => 'agent' })
	})
})

const sandbox: Sandbox = {
	run: (message, ctx) => app.dispatch(message, ctx as { state: State }),
	initialState: async () => app.initialState,
	actions: async () => app.actions,
	capabilities: async () => app.capabilities,
	subscriptions: async (state) => app.subscriptions((state as State) ?? app.initialState),
	runProcedure: (name, params, handle) => app.runProcedure(name, params, handle)
}

async function start(load: (code: string) => Sandbox = () => sandbox) {
	const fs = volume(memStore())
	let emit: ((event: unknown) => void) | undefined
	const capabilities: Capabilities = {
		invoke: async () => [],
		subscribe: async (_call, onEvent) => {
			emit = onEvent
			return () => {}
		}
	}
	const k = kernel({ fs, clock: {}, capabilities, sandbox: async ({ code }) => load(code) })
	const appId = await k.install(appBundleFromMemory({ id: 'test.log', name: 'Log', app: 'one' }))
	return {
		k,
		fs,
		event: async () => {
			await expect.poll(() => emit).toBeDefined()
			emit?.({})
		},
		state: () => k.state(appId),
		run: (type: string, params: unknown = {}, actor?: string) =>
			k.dispatch(appId, { type, params, actor })
	}
}

const PRIVATE = [
	'imported',
	'scanned',
	'changed',
	'__cmd/scanned',
	'__sub/changed',
	'toString',
	'constructor',
	'__proto__',
	'missing'
]

test.each([
	undefined,
	'agent',
	'capability:volume'
])('actor %s cannot dispatch what the app does not advertise', async (actor) => {
	const { run, state } = await start()
	for (const type of PRIVATE)
		await expect(run(type, { text: 'forged', ok: true, value: [] }, actor), type).rejects.toThrow(
			`unknown action: ${type}`
		)
	expect(await state()).toEqual({ log: [] })
	// A refusal leaves the queue running.
	expect(await run('add', { text: 'real' }, actor)).toEqual({ log: ['real'] })
})

test('an action runs only for the audience it names', async () => {
	const { run, k } = await start()
	expect(await run('forGui')).toBe('gui')
	await expect(run('forGui', {}, 'agent')).rejects.toThrow('unknown action: forGui')
	expect(await run('forAgent', {}, 'agent')).toBe('agent')
	await expect(run('forAgent')).rejects.toThrow('unknown action: forAgent')
	expect(Object.keys(await k.actions('test.log'))).toEqual(['add', 'scan', 'shared', 'forAgent'])
})

test('a procedure that names no audience serves both', async () => {
	const { run } = await start(() => ({
		...sandbox,
		// As a bundle built without the SDK may declare it.
		actions: async () => ({ shared: { kind: 'procedure' } })
	}))
	expect(await run('shared', { text: 'gui' })).toEqual({ log: ['gui'] })
	expect(await run('shared', { text: 'agent' }, 'agent')).toEqual({ log: ['gui', 'agent'] })
})

test('results, events and procedure commits still reach their private edges', async () => {
	const { run, event, state } = await start()
	expect(await run('scan', {}, 'agent')).toEqual({ log: ['scanned'] })
	expect(await run('shared', { text: 'imported' }, 'agent')).toEqual({
		log: ['scanned', 'imported']
	})
	await event()
	await expect.poll(state).toEqual({ log: ['scanned', 'imported', 'changed'] })
})

test.each([
	['a host with metadata', sandbox],
	['a host without', { ...sandbox, actions: undefined }]
])('%s refuses a name that is not a string', async (_host, host) => {
	const { k, state } = await start(() => host)
	for (const type of [['add'], ['__cmd/scanned'], [['add']], {}, 1, null, undefined])
		await expect(
			// As JSON from a page or a socket can arrive.
			k.dispatch('test.log', { type: type as unknown as string, params: { text: 'forged' } }),
			JSON.stringify(type)
		).rejects.toThrow('unknown action')
	expect(await state()).toEqual({ log: [] })
})

test('advertising a reserved name does not make it public', async () => {
	const { run, k, event, state } = await start(() => ({
		...sandbox,
		actions: async () => ({
			...app.actions,
			'__cmd/scanned': { kind: 'handler' },
			'__sub/changed': { kind: 'procedure' }
		})
	}))
	for (const actor of [undefined, 'agent'])
		for (const type of ['__cmd/scanned', '__sub/changed'])
			await expect(run(type, { ok: true, value: [] }, actor), type).rejects.toThrow(
				`unknown action: ${type}`
			)
	expect(Object.keys(await k.actions('test.log'))).toEqual(['add', 'scan', 'shared', 'forAgent'])
	// The kernel's own deliveries to those edges are untouched.
	expect(await run('scan', {}, 'agent')).toEqual({ log: ['scanned'] })
	await event()
	await expect.poll(state).toEqual({ log: ['scanned', 'changed'] })
})

test('a public action still reports invalid params', async () => {
	const { run } = await start()
	await expect(run('add', { text: 1 })).rejects.toThrow('invalid params for add')
	await expect(run('shared', null)).rejects.toThrow('invalid params for shared')
})

test('an empty action table refuses every call; a host without one allows ordinary names', async () => {
	const closed = await start(() => ({ ...sandbox, actions: async () => ({}) }))
	await expect(closed.run('add', { text: 'a' })).rejects.toThrow('unknown action: add')

	const { actions: _, ...legacy } = sandbox
	const open = await start(() => legacy)
	expect(await open.run('imported', { text: 'a' })).toEqual({ log: ['a'] })
	await expect(open.run('__cmd/scanned', { ok: true, value: [] })).rejects.toThrow(
		'unknown action: __cmd/scanned'
	)
})

test('the action table is read once per bundle, and again when sync replaces it', async () => {
	let reads = 0
	const { run, fs } = await start((code) => ({
		...sandbox,
		actions: async () => {
			reads++
			return code === 'one' ? { add: { kind: 'handler' } } : { scan: { kind: 'handler' } }
		}
	}))
	await Promise.all([run('add', { text: 'a' }), run('add', { text: 'b' })])
	await run('add', { text: 'c' })
	expect(reads).toBe(1)

	// A synced write: nothing calls `reloadBundle`.
	await fs.writeFile('/applications/test.log/app.js', new TextEncoder().encode('two'))
	await expect(run('add', { text: 'd' })).rejects.toThrow('unknown action: add')
	expect(await run('scan')).toEqual({ log: ['a', 'b', 'c'] })
	expect(reads).toBe(2)
})

test('a failed metadata read refuses the call and is retried', async () => {
	let fail = true
	const { run } = await start(() => ({
		...sandbox,
		actions: async () => {
			if (fail) throw new Error('isolate unavailable')
			return app.actions
		}
	}))
	await expect(run('add', { text: 'a' })).rejects.toThrow('isolate unavailable')
	fail = false
	expect(await run('add', { text: 'b' })).toEqual({ log: ['b'] })
})
