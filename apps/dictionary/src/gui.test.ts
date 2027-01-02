// The GUI's wiring, on a stub of the React root: what it draws and when, the client calls it
// starts, and unmounting. The window's rules are tested in `window.test.ts`, and what each
// state looks like in `view.test.ts`.
import type { ViewProps } from '@justfiles/app/react'
import { find } from '@justfiles/app/view'
import type { ReactElement } from 'react'
import { expect, test, vi } from 'vitest'
import { type DictionaryState, initialState } from './app.ts'
import { gui } from './gui.ts'
import type { WindowMessage } from './window.ts'

type Props = ViewProps<WindowMessage>

// React draws later on its own, and `flushSync` draws at once.
const react = vi.hoisted(() => ({ roots: new Map<unknown, unknown[]>(), flushed: false }))

vi.mock('react-dom/client', () => ({
	createRoot: (element: unknown) => {
		const renders: unknown[] = []
		react.roots.set(element, renders)
		return {
			render(next: unknown) {
				react.flushed = false
				renders.push(next)
			},
			unmount: () => renders.push(null)
		}
	}
}))
vi.mock('react-dom', () => ({
	flushSync(work: () => void) {
		work()
		react.flushed = true
	}
}))

function mount(state: DictionaryState | null = null) {
	const calls: { message: unknown; reply: (error?: Error) => Promise<unknown> }[] = []
	let push!: (state: DictionaryState) => void
	// A disabled field cannot take focus.
	const focus = vi.fn(() => expect([react.flushed, w.field.disabled]).toEqual([true, false]))
	const element = { querySelector: () => ({ focus }) }
	const { unmount } = gui.mount(element as unknown as HTMLElement, state, {
		transport: {
			invoke(message) {
				let settle!: (error?: Error) => void
				const call = new Promise<void>((resolve, reject) => {
					settle = (error) => (error ? reject(error) : resolve())
				})
				// The GUI awaits the call first, so it has handled the reply when this resolves.
				const reply = (error?: Error) => {
					settle(error)
					return Promise.allSettled([call])
				}
				calls.push({ message, reply })
				return call
			},
			subscribe(listener) {
				push = listener
				return () => {}
			}
		},
		dialog: { request: async () => undefined }
	})
	const renders = react.roots.get(element) as (ReactElement<Props> | null)[]
	const props = () => renders.at(-1)?.props as Props
	const w = {
		calls,
		focus,
		renders,
		push,
		unmount,
		enter: (value: string) => props().send({ type: 'edit', value }),
		submit: () => props().send({ type: 'submit' }),
		get field() {
			const field = find(props().node, { name: 'word' })
			if (field?.type !== 'field') throw new Error('No field')
			return { value: field.change.value, disabled: field.disabled }
		},
		get result() {
			return JSON.stringify(find(props().node, { name: 'result' }))
		}
	}
	return w
}

const answered = (word: string): DictionaryState => ({
	...initialState,
	query: word,
	status: 'ready',
	entry: { word, meanings: [{ partOfSpeech: 'noun', senses: [{ definition: 'bold' }] }] }
})
const lookup = (word: string) => ({ type: 'lookup', params: { word } })

test('a draft is drawn before its edit returns and outlasts a push, which redraws the entry', () => {
	const w = mount(answered('word'))
	const { result } = w
	expect(w.field.value).toBe('word')
	w.enter('a')
	w.enter('ab')
	expect([w.field.value, w.result]).toEqual(['ab', result])
	w.push(answered('agent'))
	expect(w.field.value).toBe('ab')
	expect(w.result).toContain('agent')
})

test('a call holds the field until it ends, then reports a rejection or the answer', async () => {
	const w = mount()
	w.enter(' word ')
	w.submit()
	expect(w.field).toEqual({ value: 'word', disabled: true })
	await w.calls[0]?.reply(new Error('disconnected'))
	expect(w.result).toContain('disconnected')
	expect(w.field).toEqual({ value: 'word', disabled: false })

	w.submit()
	w.push(answered('word'))
	expect(w.result).toContain('skeleton')
	await w.calls[1]?.reply()
	expect(w.result).toContain('bold')
	expect(w.calls.map((call) => call.message)).toEqual([lookup('word'), lookup('word')])
	expect(w.focus).toHaveBeenCalledTimes(2)
})

test('unmounting mid-lookup drops its focus and late reply, and leaves another mount alone', async () => {
	const one = mount()
	const two = mount()
	for (const w of [one, two]) {
		w.enter('word')
		w.submit()
	}
	await one.unmount()
	const drawn = one.renders.length
	expect(one.renders.at(-1)).toBeNull()
	await one.calls[0]?.reply(new Error('too late'))
	expect(one.renders).toHaveLength(drawn)
	expect(one.focus).not.toHaveBeenCalled()

	two.push(answered('word'))
	await two.calls[0]?.reply()
	expect(two.result).toContain('bold')
})
