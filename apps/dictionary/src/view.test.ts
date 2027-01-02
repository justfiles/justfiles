// The window as data: what each state shows, and that its controls drive the window's rules.
import { find, type ViewNode } from '@justfiles/app/view'
import { expect, test } from 'vitest'
import { type DictionaryState, initialState } from './app.ts'
import { dictionary } from './view.ts'
import { dictionaryWindow, type WindowMessage, type WindowState } from './window.ts'

type Node = ViewNode<WindowMessage>

const answer: DictionaryState = {
	...initialState,
	query: 'chats',
	status: 'ready',
	entry: {
		word: 'chat',
		phonetic: 'ʃa',
		meanings: [
			{
				partOfSpeech: 'noun',
				senses: [
					{
						definition: 'A <b>cat</b>.',
						example: 'Le chat dort.',
						exampleTranslation: 'The cat sleeps.',
						synonyms: ['matou', 'minou']
					},
					{ definition: 'A tag game.' }
				]
			},
			{ partOfSpeech: 'verb', senses: [{ definition: 'To talk.' }] }
		]
	}
}
const failed: DictionaryState = {
	...initialState,
	query: 'word',
	status: 'error',
	error: 'offline'
}

const after = (...messages: WindowMessage[]): WindowState =>
	messages.reduce(
		(state, next) => dictionaryWindow.update(state, next).state,
		dictionaryWindow.init
	)
const showing = (state: DictionaryState) => dictionary(after({ type: 'app', state }))
const searching = () => after({ type: 'edit', value: 'word' }, { type: 'submit' })

function part(node: Node, name: string): Node {
	const found = find(node, { name })
	if (!found) throw new Error(`No ${name}`)
	return found
}
const words = (node: Node | null): string[] =>
	node?.type === 'text'
		? [node.value]
		: node && 'children' in node
			? node.children.flatMap(words)
			: []
function pressing(node: Node, name: string) {
	const found = part(node, name)
	if (found.type !== 'button') throw new Error(`${name} is not a button`)
	return found
}
function word(node: Node) {
	const found = part(node, 'word')
	if (found.type !== 'field') throw new Error('word is not a field')
	return found
}

test('every state is plain data', () => {
	const notFound: DictionaryState = { ...initialState, query: 'zzz', status: 'not-found' }
	const views = [initialState, answer, failed, notFound].map(showing)
	for (const view of [...views, dictionary(searching())])
		expect(JSON.parse(JSON.stringify(view))).toEqual(view)
})

test('the field and both ways to submit drive a lookup, which disables them', () => {
	const open = dictionary(dictionaryWindow.init)
	const { change, submit, autofocus, spellcheck, autocapitalize } = word(open)
	expect([autofocus, spellcheck, autocapitalize]).toEqual([true, false, 'none'])
	expect(submit).toEqual(pressing(open, 'submit').press)

	const typed = after({ ...change, value: ' ice  cream ' } as WindowMessage)
	const step = dictionaryWindow.update(typed, pressing(dictionary(typed), 'submit').press)
	expect(step.effect).toEqual({ type: 'lookup', word: 'ice cream' })
	const busy = dictionary(step.state)
	expect(word(busy)).toMatchObject({ disabled: true, change: { value: 'ice cream' } })
	expect(pressing(busy, 'submit').disabled).toBe(true)
	expect(part(busy, 'skeleton')).toMatchObject({ role: 'status', label: 'Looking up' })
})

test('an entry numbers its senses within each part of speech, with what belongs to each', () => {
	const view = showing(answer)
	expect(words(part(view, 'result'))).toEqual([
		...['chat', '/ʃa/', 'noun'],
		...['1.', 'A <b>cat</b>.', '“Le chat dort.”', 'English: The cat sleeps.', 'matou', 'minou'],
		...['2.', 'A tag game.'],
		...['verb', '1.', 'To talk.']
	])
	for (const name of ['senses', 'synonyms']) {
		const list = part(view, name)
		expect(list).toMatchObject({
			role: 'list',
			children: [{ role: 'listitem' }, { role: 'listitem' }]
		})
	}
})

test('the headword and definitions are literal text in the article', () => {
	const word = '<img src=x>'
	if (!answer.entry) throw new Error('Missing fixture entry')
	const view = showing({ ...answer, entry: { ...answer.entry, word } })
	expect(part(view, 'entry')).toMatchObject({ role: 'article' })
	expect(part(view, 'head')).toMatchObject({
		children: [
			{ type: 'text', heading: 1, value: word },
			{ type: 'text', value: '/ʃa/' }
		]
	})
	expect(words(part(view, 'sense'))).toContain('A <b>cat</b>.')
})

test('an empty, missing or failed lookup explains itself, and a failure can be retried', () => {
	expect(words(part(showing(initialState), 'result'))).toEqual(['Type a word to look it up.'])
	const missing = showing({ ...initialState, query: 'zzz', status: 'not-found' })
	expect(words(part(missing, 'result'))[0]).toBe('No entry found for “zzz”.')

	const view = showing(failed)
	expect(words(part(view, 'error'))).toEqual(['offline'])
	expect(words(part(showing({ ...failed, error: null }), 'error'))).toEqual(['The lookup failed.'])
	const { effect } = dictionaryWindow.update(
		after({ type: 'app', state: failed }, { type: 'edit', value: 'other' }),
		pressing(view, 'retry').press
	)
	expect(effect).toEqual({ type: 'lookup', word: 'word' })
})
