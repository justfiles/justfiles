import { createLocal } from '@justfiles/app'
import { expect, test } from 'vitest'
import { type DictionaryState, initialState } from './app.ts'
import { dictionaryWindow, fieldValue, shown } from './window.ts'

const answered = (query: string): DictionaryState => ({
	...initialState,
	query,
	status: 'ready',
	entry: { word: query, meanings: [{ partOfSpeech: 'noun', senses: [{ definition: query }] }] }
})
const failed: DictionaryState = {
	...initialState,
	query: 'word',
	status: 'error',
	error: 'offline'
}

// A window whose app calls are recorded and answered by hand.
function open(state: DictionaryState | null = null) {
	const ran: string[] = []
	const local = createLocal(dictionaryWindow, (effect) =>
		ran.push(effect.type === 'lookup' ? effect.word : effect.type)
	)
	const push = (next: DictionaryState | null) => local.send({ type: 'app', state: next })
	push(state)
	return {
		local,
		ran,
		push,
		edit: (value: string) => local.send({ type: 'edit', value }),
		submit: () => local.send({ type: 'submit' }),
		retry: () => local.send({ type: 'retry' }),
		settle: (error?: string) => local.send({ type: 'settled', error }),
		get field() {
			return fieldValue(local.state)
		},
		get shown() {
			return shown(local.state)
		}
	}
}

test('a missing snapshot is the initial state, and a stored one fills the field', () => {
	expect(open().shown).toBe(initialState)
	const stored = answered('word')
	const w = open(stored)
	expect([w.field, w.shown]).toEqual(['word', stored])
	w.push(null)
	expect([w.field, w.shown]).toEqual(['', initialState])
})

test('a lookup sends the normalized word, and only one runs at a time', () => {
	const w = open()
	w.edit('  ice   cream ')
	w.submit()
	expect([w.field, w.shown, w.ran]).toEqual(['ice cream', null, ['ice cream']])
	w.submit()
	w.retry()
	expect(w.ran).toEqual(['ice cream'])
})

test('pushes during a lookup stay behind it until it settles', () => {
	const w = open(answered('old'))
	w.edit('word')
	w.submit()
	w.push({ ...initialState, query: 'word', activeRequest: 'r1' })
	const answer = answered('word')
	w.push(answer)
	expect([w.field, w.shown]).toEqual(['word', null])
	w.settle()
	expect([w.field, w.shown, w.ran]).toEqual(['word', answer, ['word', 'focus']])
})

test('a lookup overtaken by the agent leaves the field on the word being shown', () => {
	const w = open()
	w.edit('mine')
	w.submit()
	w.push(answered('agent'))
	expect(w.field).toBe('mine')
	w.settle()
	expect([w.field, w.shown]).toEqual(['agent', w.local.state.app])
})

test('the field follows an agent lookup unless the reader has a draft, even an empty one', () => {
	const w = open(answered('old'))
	w.push(answered('agent'))
	expect(w.field).toBe('agent')
	for (const draft of ['dra', '']) {
		w.edit(draft)
		const next = answered(`agent ${draft}`)
		w.push(next)
		expect([w.field, w.shown]).toEqual([draft, next])
	}
})

test('typing does not change what the result region shows', () => {
	const w = open(answered('word'))
	const before = w.shown
	w.edit('a')
	w.edit('ab')
	expect(w.shown).toBe(before)
})

test('a non-term is explained without a call, and keeps the text and the last answer', () => {
	const w = open(answered('word'))
	w.edit('what does ephemeral mean?')
	w.submit()
	expect(w.shown).toContain('not a sentence')
	expect([w.field, w.ran]).toEqual(['what does ephemeral mean?', []])
	expect(w.local.state.app).toEqual(answered('word'))
})

test('a rejected lookup says why, and its word outlasts a newer answer to submit again', () => {
	const w = open(answered('old'))
	w.edit('word')
	w.submit()
	w.settle('disconnected')
	expect([w.field, w.shown]).toEqual(['word', 'disconnected'])
	w.push({ ...initialState, query: 'agent', activeRequest: 'r1' })
	expect(w.shown).toBe('disconnected')
	const answer = answered('agent')
	w.push(answer)
	expect([w.field, w.shown]).toEqual(['word', answer])
	w.submit()
	expect([w.shown, w.ran]).toEqual([null, ['word', 'focus', 'word']])
})

test('any settled answer clears a validation notice and keeps the draft', () => {
	const missing: DictionaryState = { ...initialState, query: 'agent', status: 'not-found' }
	for (const answer of [answered('agent'), missing, failed]) {
		const w = open()
		w.edit('why?')
		w.submit()
		expect(w.shown).toContain('not a sentence')
		w.push(answer)
		expect([w.field, w.shown]).toEqual(['why?', answer])
	}
})

test('a settled message with no lookup pending changes nothing', () => {
	const w = open(answered('word'))
	w.edit('draft')
	const before = w.local.state
	w.settle('stray')
	w.settle()
	expect(w.local.state).toBe(before)
	expect(w.ran).toEqual([])
})

test('retry repeats the failed word, not a draft', () => {
	const w = open(failed)
	w.edit('other')
	w.retry()
	expect([w.field, w.shown, w.ran]).toEqual(['word', null, ['word']])
	w.push(failed)
	w.settle()
	expect(w.shown).toBe(failed)
})

test('windows are independent', () => {
	const one = open()
	const two = open()
	one.edit('one')
	one.submit()
	expect([two.field, two.shown, two.ran]).toEqual(['', initialState, []])
})
