// Dictionary's whole window as data: the search row, and under it the one thing the result
// region shows. Model text goes in as text nodes, so it can never be parsed as markup.
import { button, field, stack, text, type ViewNode } from '@justfiles/app/view'
import { type Entry, READER_LANGUAGE, type Sense } from './lookup.ts'
import { fieldValue, type Shown, shown, type WindowMessage, type WindowState } from './window.ts'

type Node = ViewNode<WindowMessage>

export function dictionary(state: WindowState): Node {
	const disabled = state.pending !== null
	return stack(
		{ name: 'dictionary' },
		stack(
			{ name: 'search', axis: 'row' },
			field({
				name: 'word',
				label: 'Word or short term',
				placeholder: 'Look up a word',
				autofocus: true,
				spellcheck: false,
				autocapitalize: 'none',
				grow: true,
				disabled,
				change: { type: 'edit', value: fieldValue(state) },
				submit: { type: 'submit' }
			}),
			button({ name: 'submit', kind: 'primary', disabled, press: { type: 'submit' } }, 'Look up')
		),
		stack({ name: 'result', grow: true }, result(shown(state)))
	)
}

function result(content: Shown): Node {
	if (content === null)
		return stack(
			{ name: 'skeleton', role: 'status', label: 'Looking up' },
			stack({}),
			stack({}),
			stack({})
		)
	if (typeof content === 'string') return note(content)
	if (content.status === 'ready' && content.entry) return entryCard(content.entry)
	if (content.status === 'not-found')
		return stack(
			{},
			note(`No entry found for “${content.query}”.`),
			note('This looks up words and short terms. For a question, ask the assistant.')
		)
	if (content.status === 'error')
		return stack(
			{ gap: 'medium', align: 'start' },
			text(content.error ?? 'The lookup failed.', { name: 'error', tone: 'danger' }),
			button({ name: 'retry', press: { type: 'retry' } }, 'Try again')
		)
	return note('Type a word to look it up.')
}

const note = (value: string) => text(value, { name: 'note' })

// Headword, IPA, then one section per part of speech with numbered senses.
function entryCard({ word, phonetic, meanings }: Entry): Node {
	return stack(
		{ name: 'entry', role: 'article' },
		stack(
			{ name: 'head', axis: 'row', gap: 'medium', align: 'baseline' },
			text(word, { heading: 1 }),
			phonetic ? text(`/${phonetic}/`, { name: 'phonetic' }) : null
		),
		...meanings.map(({ partOfSpeech, senses }) =>
			stack(
				{},
				text(partOfSpeech, { heading: 2 }),
				stack({ name: 'senses', role: 'list' }, ...senses.map(senseItem))
			)
		)
	)
}

// An example belongs to its sense. It is in the headword's language, so it is followed by
// its gloss when that is not the reader's.
function senseItem(sense: Sense, index: number): Node {
	const { definition, example, exampleTranslation, synonyms } = sense
	return stack(
		{ name: 'sense', role: 'listitem', axis: 'row', align: 'baseline' },
		text(`${index + 1}.`, { name: 'number' }),
		stack(
			{ grow: true },
			text(definition),
			example ? text(`“${example}”`, { name: 'example' }) : null,
			exampleTranslation
				? text(`${READER_LANGUAGE}: ${exampleTranslation}`, { name: 'gloss' })
				: null,
			synonyms?.length
				? stack(
						{ name: 'synonyms', role: 'list', label: 'Synonyms', axis: 'row', gap: 'small' },
						...synonyms.map((synonym) => stack({ role: 'listitem' }, synonym))
					)
				: null
		)
	)
}
