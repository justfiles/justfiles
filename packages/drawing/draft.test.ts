import { expect, test } from 'vitest'
import { createDraft } from './draft.ts'

const scene = (...elements: object[]) => JSON.stringify({ elements })
const EMPTY = scene()
const sketch = scene({ id: 'a', version: 1 })
const edited = scene({ id: 'a', version: 2 })

// A window on the draft, or on a named file with the draft on disk. The test settles every step
// by name, in any order it likes.
function open({ json = sketch, named = false } = {}) {
	const waiting: { step: string; resolve: (value: never) => void; reject: () => void }[] = []
	// Each answer advances the operation to its next request or to completion.
	let advance: () => void = () => {}
	const step = <T>(name: string) =>
		new Promise<T>((resolve, reject) => {
			waiting.push({ step: name, resolve, reject: () => reject(new Error(name)) })
			advance()
		})
	const w = {
		json,
		named,
		load: 1,
		done: [] as string[],
		held: false,
		steps: () => waiting.map(({ step }) => step),
		async settle(name: string, value?: unknown, fails = false) {
			const index = waiting.findIndex(({ step }) => step === name)
			if (index < 0) throw new Error(`Nothing waits for ${name}: ${w.steps()}`)
			const [found] = waiting.splice(index, 1)
			const next = new Promise<void>((resolve) => {
				advance = resolve
			})
			if (fails) found.reject()
			else found.resolve(value as never)
			await next
		}
	}
	const draft = createDraft(
		{ path: '/draft', empty: EMPTY },
		{
			readScene: () => step('read'),
			save: ({ path, json }) => {
				w.done.push(`save ${path} ${json === EMPTY ? 'empty' : json}`)
				return step('save')
			},
			newDraft: async () => w.done.push('newDraft'),
			promote: ({ name, json }) => {
				w.done.push(`promote ${name} ${json}`)
				return step('promote')
			},
			open: ({ path }) => {
				w.done.push(`open ${path}`)
				return step('open')
			}
		},
		{
			load: () => w.load,
			flush: () => step('flush'),
			scene: () => (w.named ? null : w.json),
			confirm: () => step('confirm'),
			clear: () => {
				w.done.push('clear')
				// Showing another scene is a load of its own.
				if (!w.named) w.load++
			},
			saving: (on) => {
				w.held = on
			},
			saved: () => w.done.push('saved')
		}
	)
	const track = (action: Promise<void>) => {
		const finish = () => advance()
		action.then(finish, finish)
		return action
	}
	return Object.assign(w, {
		discard: () => track(draft.discard()),
		promote: (name: string) => track(draft.promote(name))
	})
}

test('a draft on the canvas is emptied only after a yes, one question at a time', async () => {
	const w = open()
	void w.discard()
	await w.settle('flush')
	await w.discard()
	expect(w.steps()).toEqual(['confirm'])
	await w.settle('confirm', false)
	expect(w.done).toEqual([])

	void w.discard()
	await w.settle('flush')
	await w.settle('confirm', true)
	await w.settle('save')
	// The window is on the draft already.
	expect(w.done).toEqual(['clear', 'save /draft empty'])
})

test('a stored draft is asked about before a named file makes way for an empty one', async () => {
	const w = open({ named: true })
	void w.discard()
	await w.settle('flush')
	await w.settle('read', { json: sketch })
	await w.settle('confirm', true)
	await w.settle('read', { json: sketch })
	expect(w.done).toEqual(['clear', 'save /draft empty'])
	await w.settle('save')
	expect(w.done).toEqual(['clear', 'save /draft empty', 'newDraft'])
})

// A switch, a reload and closing the window all change the load.
test.each([
	['flush', []],
	['read', ['flush']],
	['confirm', ['flush', 'read']],
	['second read', ['flush', 'read', 'confirm']]
])('a window that moves on during the %s keeps its draft', async (_step, before) => {
	for (const json of before.includes('read') ? [sketch] : ['', EMPTY, sketch]) {
		const w = open({ named: true })
		const answers: Record<string, unknown> = { read: { json }, confirm: true }
		void w.discard()
		for (const step of before) await w.settle(step, answers[step])
		const [pending = ''] = w.steps()
		w.load++
		await w.settle(pending, answers[pending])
		expect([w.done, w.steps()]).toEqual([[], []])
	}
})

test('a window that moves on while the draft is emptied stays where it went', async () => {
	const w = open({ named: true })
	void w.discard()
	await w.settle('flush')
	await w.settle('read', { json: '' })
	w.load++
	await w.settle('save')
	expect(w.done).toEqual(['clear', 'save /draft empty'])
})

test('a yes does not cover an edit made since, on the canvas or in the file', async () => {
	const canvas = open()
	void canvas.discard()
	await canvas.settle('flush')
	canvas.json = edited
	await canvas.settle('confirm', true)
	expect(canvas.done).toEqual([])

	const file = open({ named: true })
	void file.discard()
	await file.settle('flush')
	await file.settle('read', { json: sketch })
	await file.settle('confirm', true)
	await file.settle('read', { json: edited })
	expect(file.done).toEqual([])
})

test('only a draft known to hold nothing goes without a question', async () => {
	const asks = async (json: string) => {
		const w = open({ named: true })
		void w.discard()
		await w.settle('flush')
		await w.settle('read', { json })
		return w.steps()[0] === 'confirm'
	}
	for (const json of ['', '\n', EMPTY, scene({ id: 'a', isDeleted: true })])
		expect(await asks(json)).toBe(false)
	for (const json of [sketch, '{"elements":[', 'null', '{}', '{"elements":{}}', '[1]'])
		expect(await asks(json)).toBe(true)
})

test('a draft that cannot be read is left alone, and can be tried again', async () => {
	const w = open({ named: true })
	const failed = expect(w.discard()).rejects.toThrow('read')
	await w.settle('flush')
	await w.settle('read', undefined, true)
	await failed
	expect(w.done).toEqual([])
	void w.discard()
	expect(w.steps()).toEqual(['flush'])
})

test('a name saves the draft once, with the canvas held until its file is open', async () => {
	const w = open()
	await w.promote('  ')
	expect([w.held, w.steps()]).toEqual([false, []])
	void w.promote(' plan ')
	await w.promote('plan')
	await w.discard()
	expect([w.held, w.steps()]).toEqual([true, ['flush']])
	await w.settle('flush')
	await w.promote('plan')
	expect([w.held, w.done]).toEqual([true, [`promote plan ${sketch}`]])
	await w.settle('promote', { path: '/plan' })
	await w.settle('open')
	expect([w.held, w.done.slice(1)]).toEqual([false, ['open /plan', 'saved']])
})

test('a late save neither opens over another document nor closes its prompt', async () => {
	const w = open()
	void w.promote('plan')
	await w.settle('flush')
	w.load++
	await w.settle('promote', { path: '/plan' })
	expect([w.held, w.done]).toEqual([false, [`promote plan ${sketch}`]])

	const early = open()
	void early.promote('plan')
	early.load++
	await early.settle('flush')
	expect([early.held, early.done]).toEqual([false, []])
})

test('an open reply cannot close the next document’s name prompt', async () => {
	const w = open()
	const saved = w.promote('plan')
	await w.settle('flush')
	await w.settle('promote', { path: '/plan' })
	w.load++
	await w.settle('open')
	await saved
	expect(w.done).toEqual([`promote plan ${sketch}`, 'open /plan'])
	expect(w.held).toBe(false)
})

test('a failed save frees the canvas and keeps the prompt to try again', async () => {
	const w = open()
	const failed = expect(w.promote('plan')).rejects.toThrow('promote')
	await w.settle('flush')
	await w.settle('promote', undefined, true)
	await failed
	expect([w.held, w.done.includes('saved')]).toEqual([false, false])
	void w.promote('plan')
	expect([w.held, w.steps()]).toEqual([true, ['flush']])
})
