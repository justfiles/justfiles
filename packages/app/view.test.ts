// A view is data, so these tests need no renderer: a small Read view, written with the
// constructors, equals the JSON fixture another reader would decode. The type contract is
// in `capabilities/devkit/devkit-types.test.ts`, checked as a draft sees it.
import { expect, test } from 'vitest'
import fixture from './view.fixture.json' with { type: 'json' }
import { button, field, stack, text, type ViewNode } from './view.ts'

type Message =
	| { type: 'draft'; value: string }
	| { type: 'submit' }
	| {
			type: 'app'
			action:
				| { type: 'open'; params: { slug: string } }
				| { type: 'setShowRead'; params: { showRead: boolean } }
	  }

type State = { draft: string; showRead: boolean; current: string | null }

const readView = ({ draft, showRead, current }: State): ViewNode<Message> =>
	stack(
		{ gap: 'medium' },
		stack(
			{ axis: 'row', gap: 'small', align: 'baseline' },
			text('Read', { strong: true, grow: true }),
			text('1 unread', { size: 'small', tone: 'muted' }),
			button(
				{
					key: 'show-read',
					kind: 'plain',
					pressed: showRead,
					press: { type: 'app', action: { type: 'setShowRead', params: { showRead: !showRead } } }
				},
				'2 read'
			)
		),
		stack(
			{ axis: 'row', gap: 'small' },
			field({
				key: 'draft',
				label: 'URL or markdown',
				placeholder: 'URL, or paste markdown',
				multiline: true,
				grow: true,
				change: { type: 'draft', value: draft },
				submit: { type: 'submit' }
			}),
			button(
				{ key: 'save', kind: 'primary', disabled: !draft.trim(), press: { type: 'submit' } },
				'Save'
			)
		),
		current !== null && text('Opening'),
		button(
			{
				key: 'attention',
				kind: 'plain',
				current: current === 'attention',
				press: { type: 'app', action: { type: 'open', params: { slug: 'attention' } } }
			},
			stack(
				{},
				text('Attention & <tabs>', { strong: true, truncate: true }),
				text('300 words', { size: 'small', tone: 'muted' })
			)
		)
	)

test('the constructors build the JSON fixture, and it round-trips', () => {
	const view = readView(fixture.state)
	expect(view).toStrictEqual(fixture.view)
	expect(JSON.parse(JSON.stringify(view))).toStrictEqual(view)
})

test('a hidden child keeps its place, so its siblings keep theirs', () => {
	const shown = (hint: boolean) => stack({}, hint && text('hint'), text('always'))
	expect(shown(false)).toEqual({
		type: 'stack',
		children: [null, { type: 'text', value: 'always' }]
	})
	expect(shown(true)).toMatchObject({ children: [{ value: 'hint' }, { value: 'always' }] })
})
