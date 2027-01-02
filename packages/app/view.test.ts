// A view is data, so these tests need no renderer: a small Read view, written with the
// constructors, equals the JSON fixture another reader would decode. The type contract is
// in `capabilities/devkit/devkit-types.test.ts`, checked as a draft sees it.
import { expect, test } from 'vitest'
import fixture from './view.fixture.json' with { type: 'json' }
import {
	button,
	choice,
	color,
	field,
	find,
	stack,
	surface,
	text,
	toggle,
	type ViewNode
} from './view.ts'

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

test('every control, key map and surface survives JSON', () => {
	const view = stack(
		{ role: 'dialog', label: 'Settings', modal: true, keys: { Escape: { type: 'close' } } },
		text('Settings', { heading: 1 }),
		field({
			label: 'Name',
			showLabel: true,
			invalid: true,
			change: { type: 'name', value: '' },
			blur: { type: 'rename' },
			keys: { ArrowDown: { type: 'move', by: 1 } }
		}),
		color({ label: 'Ink', change: { type: 'ink', value: '#000000' } }),
		toggle({ label: 'Grid', change: { type: 'grid', value: false } }),
		choice({
			label: 'Size',
			options: [{ value: '16', label: '16×16' }],
			change: { type: 'size', value: '16' }
		}),
		button({ press: { type: 'open' }, href: 'https://example.com' }, surface({ name: 'icon' })),
		surface({ name: 'editor', id: '/a.md' })
	)
	expect(JSON.parse(JSON.stringify(view))).toStrictEqual(view)
})

test('a surface is keyed by its id, unless it has a key', () => {
	expect(surface({ name: 'editor', id: 'a' })).toStrictEqual({
		type: 'surface',
		name: 'editor',
		id: 'a',
		key: 'a'
	})
	expect(surface({ name: 'editor', id: 'a', key: 'main' }).key).toBe('main')
	expect(surface({ name: 'editor' })).toStrictEqual({ type: 'surface', name: 'editor' })
})

test('find reads the first node that matches the name and the key it is given', () => {
	const tile = (key: string) =>
		button({ key, name: 'tile', press: { type: 'open', key } }, surface({ name: 'thumb', id: key }))
	const view = stack({ name: 'gallery' }, false, tile('a'), stack({}, tile('b')))
	expect(find(view, { name: 'gallery' })).toBe(view)
	expect(find(view, { name: 'tile' })).toMatchObject({ key: 'a' })
	expect(find(view, { name: 'tile', key: 'b' })).toMatchObject({
		press: { type: 'open', key: 'b' }
	})
	expect(find(view, { key: 'b', name: 'thumb' })).toMatchObject({ type: 'surface', id: 'b' })
	expect(find(view, { name: 'gallery', key: 'a' })).toBeNull()
	expect(find(null, { name: 'tile' })).toBeNull()
})
