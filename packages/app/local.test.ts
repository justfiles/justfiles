import { expect, test } from 'vitest'
import { createLocal, type Part } from './index.ts'

// A lookup form: a draft the window owns, over a query the app owns.
type State = { query: string | null; draft: string | null; request: number; notice: string }
type Message =
	| { type: 'app'; state: { query: string } | null }
	| { type: 'edit'; draft: string }
	| { type: 'submit' }
	| { type: 'settled'; request: number; error?: string }
type Effect = { type: 'lookup'; word: string; request: number }

const form: Part<State, Message, Effect> = {
	init: { query: null, draft: null, request: 0, notice: '' },
	update(state, message) {
		switch (message.type) {
			case 'app': {
				const query = message.state?.query ?? null
				return { state: query === state.query ? state : { ...state, query } }
			}
			case 'edit':
				return { state: { ...state, draft: message.draft } }
			case 'submit': {
				if (state.draft === null) throw new Error('nothing to look up')
				const request = state.request + 1
				return {
					state: { ...state, draft: null, request, notice: 'pending' },
					effect: { type: 'lookup', word: state.draft, request }
				}
			}
			case 'settled':
				if (message.request !== state.request) return { state }
				return { state: { ...state, notice: message.error ?? '' } }
		}
	}
}

const idle = () => {}

test('snapshots and input share one state, and a draft survives a push', () => {
	const local = createLocal(form, idle)
	const seen: State[] = []
	local.subscribe((state) => seen.push(state))
	local.send({ type: 'app', state: null })
	expect(seen).toEqual([])
	local.send({ type: 'edit', draft: 'dra' })
	local.send({ type: 'app', state: { query: 'agent' } })
	local.send({ type: 'app', state: { query: 'agent' } })
	expect(local.state).toMatchObject({ query: 'agent', draft: 'dra' })
	expect(seen).toHaveLength(2)
	expect(seen[1]).toBe(local.state)
})

test('windows of one part are independent', () => {
	const one = createLocal(form, idle)
	const two = createLocal(form, idle)
	one.send({ type: 'edit', draft: 'one' })
	one.dispose()
	two.send({ type: 'edit', draft: 'two' })
	expect([one.state.draft, two.state.draft]).toEqual(['one', 'two'])
	expect(form.init.draft).toBeNull()
})

test('an effect runs after its state is published; success and failure reply as input', async () => {
	const order: string[] = []
	const local = createLocal(form, async ({ word, request }, send) => {
		order.push(`run ${word} ${local.state.notice}`)
		try {
			await (word === 'bad' ? Promise.reject(new Error('offline')) : Promise.resolve())
			send({ type: 'settled', request })
		} catch (error) {
			send({ type: 'settled', request, error: (error as Error).message })
		}
	})
	local.subscribe((state) => order.push(`state ${state.notice}`))
	local.send({ type: 'edit', draft: 'bad' })
	local.send({ type: 'submit' })
	expect(order).toEqual(['state ', 'state pending', 'run bad pending'])
	await expect.poll(() => local.state.notice).toBe('offline')
	local.send({ type: 'edit', draft: 'good' })
	local.send({ type: 'submit' })
	await expect.poll(() => local.state.notice).toBe('')
})

test('input sent by a listener or an effect waits for the message in progress', () => {
	const log: string[] = []
	const part: Part<string[], string, string> = {
		init: [],
		update: (state, message) => ({ state: [...state, message], effect: message })
	}
	const local = createLocal(part, (effect, send) => {
		log.push(`run ${effect}`)
		if (effect === 'a') {
			send('c')
			expect(local.state).toEqual(['a'])
		}
	})
	local.subscribe((state) => {
		log.push(`state ${state.join('')}`)
		if (state.length === 1) local.send('b')
	})
	local.send('a')
	expect(log).toEqual(['state a', 'run a', 'state ab', 'run b', 'state abc', 'run c'])
})

test('a stale reply is ignored and a disposed window drops the rest', () => {
	const replies: Array<() => void> = []
	const local = createLocal(form, ({ request }, send) => {
		replies.push(() => send({ type: 'settled', request, error: `failed ${request}` }))
	})
	for (const draft of ['one', 'two']) {
		local.send({ type: 'edit', draft })
		local.send({ type: 'submit' })
	}
	replies[0]!()
	expect(local.state.notice).toBe('pending')
	let renders = 0
	local.subscribe(() => renders++)
	local.dispose()
	replies[1]!()
	local.send({ type: 'edit', draft: 'late' })
	expect(local.state).toMatchObject({ notice: 'pending', draft: null })
	expect(renders).toBe(0)
})

test('disposing from a listener stops the effect and anything queued', () => {
	const ran: string[] = []
	const part: Part<number, string, string> = {
		init: 0,
		update: (state, effect) => ({ state: state + 1, effect })
	}
	const local = createLocal(part, (effect) => ran.push(effect))
	local.subscribe(() => {
		local.send('queued')
		local.dispose()
	})
	local.send('first')
	expect(local.state).toBe(1)
	expect(ran).toEqual([])
})

test('an unsubscribed listener hears nothing more', () => {
	const local = createLocal(form, idle)
	let calls = 0
	const stop = local.subscribe(() => calls++)
	local.send({ type: 'edit', draft: 'a' })
	stop()
	local.send({ type: 'edit', draft: 'b' })
	expect(calls).toBe(1)
})

test('each change reaches the listeners it started with, less any removed', () => {
	const local = createLocal(form, idle)
	const calls: string[] = []
	const again = () => {
		calls.push('again')
		stopAgain()
		stopAgain = local.subscribe(again)
		stopLast()
		local.subscribe(added)
	}
	const added = () => calls.push('added')
	let stopAgain = local.subscribe(again)
	const stopLast = local.subscribe(() => calls.push('last'))
	local.send({ type: 'edit', draft: 'a' })
	expect(calls).toEqual(['again'])
	local.send({ type: 'edit', draft: 'b' })
	expect(calls.slice(1).sort()).toEqual(['added', 'again'])
})

test('disposing from a listener silences the ones after it', () => {
	const local = createLocal(form, idle)
	let calls = 0
	local.subscribe(() => local.dispose())
	local.subscribe(() => calls++)
	local.send({ type: 'edit', draft: 'a' })
	expect(calls).toBe(0)
})

test('a failure reaches the sender without costing siblings their turn', () => {
	const ran: string[] = []
	const local = createLocal(form, ({ word }) => {
		ran.push(word)
		throw new Error('effect')
	})
	expect(() => local.send({ type: 'submit' })).toThrow('nothing to look up')
	expect(local.state).toBe(form.init)

	local.send({ type: 'edit', draft: 'word' })
	const heard: string[] = []
	local.subscribe(() => {
		throw new Error('listener')
	})
	local.subscribe((state) => {
		heard.push(state.notice)
		if (state.notice === 'pending' && state.draft === null)
			local.send({ type: 'edit', draft: 'next' })
	})
	let failure: unknown
	try {
		local.send({ type: 'submit' })
	} catch (error) {
		failure = error
	}
	expect((failure as AggregateError).errors.map((error) => error.message)).toEqual([
		'listener',
		'effect',
		'listener'
	])
	expect(ran).toEqual(['word'])
	expect(heard).toEqual(['pending', 'pending'])
	expect(local.state.draft).toBe('next')
	local.send({ type: 'app', state: null })
})
