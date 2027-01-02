// The GUI's wiring, on a stub of the few DOM calls it makes: what it redraws, the client
// calls it starts, and unmounting. The window's rules are tested in `window.test.ts`.
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { type DictionaryState, initialState } from './app.ts'
import { gui } from './gui.ts'

type Kid = StubNode | string

class StubNode {
	kids: Kid[] = []
	dataset = {}
	className = ''
	disabled = false
	classList = { add() {}, remove() {} }
	focus = vi.fn()
	on: Record<string, (event: unknown) => void> = {}
	// Counted, since writing a real field moves its caret.
	writes = 0
	#value = ''
	readonly tag: string

	constructor(tag: string) {
		this.tag = tag
	}
	get value() {
		return this.#value
	}
	set value(value: string) {
		this.writes++
		this.#value = value
	}
	setAttribute() {}
	append(kid: Kid) {
		this.kids.push(kid)
	}
	replaceChildren(...kids: Kid[]) {
		this.kids = kids
	}
	addEventListener(type: string, listener: (event: unknown) => void) {
		this.on[type] = listener
	}
	fire(type: string) {
		this.on[type]?.({ preventDefault() {} })
	}
	enter(value: string) {
		this.#value = value
		this.fire('input')
	}
	all(): StubNode[] {
		return [this, ...this.kids.flatMap((kid) => (typeof kid === 'string' ? [] : kid.all()))]
	}
	get text(): string {
		return this.kids.map((kid) => (typeof kid === 'string' ? kid : kid.text)).join('')
	}
}

const cancelFrame = vi.fn()

beforeEach(() => {
	vi.stubGlobal('document', { createElement: (tag: string) => new StubNode(tag) })
	vi.stubGlobal('requestAnimationFrame', () => 7)
	vi.stubGlobal('cancelAnimationFrame', cancelFrame)
})
afterEach(() => {
	vi.unstubAllGlobals()
	cancelFrame.mockClear()
})

function mount(state: DictionaryState | null = null) {
	const root = new StubNode('div')
	const calls: { message: unknown; reply: (error?: Error) => Promise<unknown> }[] = []
	let push!: (state: DictionaryState) => void
	const { unmount } = gui.mount(root as unknown as HTMLElement, state, {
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
	const [form, result] = root.kids as [StubNode, StubNode]
	return { root, form, result, input: form.kids[0] as StubNode, calls, push, unmount }
}

const answered = (word: string): DictionaryState => ({
	...initialState,
	query: word,
	status: 'ready',
	entry: { word, meanings: [{ partOfSpeech: 'noun', senses: [{ definition: '<b>bold</b>' }] }] }
})
const lookup = (word: string) => ({ type: 'lookup', params: { word } })

test('typing neither rebuilds the entry nor writes the field, and model text stays text', () => {
	const w = mount(answered('word'))
	const [entry] = w.result.kids
	const { writes } = w.input
	w.input.enter('a')
	w.input.enter('ab')
	expect(w.result.kids[0]).toBe(entry)
	w.push(answered('agent'))
	expect(w.result.text).toContain('agent')
	expect([w.input.value, w.input.writes]).toEqual(['ab', writes])
	expect(w.result.all().find((node) => node.kids.includes('<b>bold</b>'))?.tag).toBe('p')
})

test('a call holds the field until it ends, then reports a rejection or the answer', async () => {
	const w = mount()
	// A disabled field cannot take focus.
	w.input.focus.mockImplementation(() => expect(w.input.disabled).toBe(false))
	w.input.enter(' word ')
	w.form.fire('submit')
	expect([w.input.value, w.input.disabled]).toEqual(['word', true])
	await w.calls[0]?.reply(new Error('disconnected'))
	expect([w.result.text, w.input.disabled]).toEqual(['disconnected', false])

	w.form.fire('submit')
	w.push(answered('word'))
	expect(w.result.text).toBe('')
	await w.calls[1]?.reply()
	expect(w.result.text).toContain('bold')
	expect(w.calls.map((call) => call.message)).toEqual([lookup('word'), lookup('word')])
	expect(w.input.focus).toHaveBeenCalledTimes(2)
})

test('the retry button looks the failed word up again', () => {
	const w = mount({ ...initialState, query: 'word', status: 'error', error: 'offline' })
	const retry = w.result.all().find((node) => node.tag === 'button')
	retry?.fire('click')
	expect(w.calls.map((call) => call.message)).toEqual([lookup('word')])
})

test('unmounting mid-lookup drops its focus and late reply, and leaves another mount alone', async () => {
	const one = mount()
	const two = mount()
	for (const w of [one, two]) {
		w.input.enter('word')
		w.form.fire('submit')
	}
	const [skeleton] = one.result.kids
	await one.unmount()
	expect(cancelFrame.mock.calls).toEqual([[7]])
	await one.calls[0]?.reply(new Error('too late'))
	expect(one.root.kids).toEqual([])
	expect(one.result.kids[0]).toBe(skeleton)
	expect(one.input.focus).not.toHaveBeenCalled()

	two.push(answered('word'))
	await two.calls[0]?.reply()
	expect(two.result.text).toContain('word')
})
