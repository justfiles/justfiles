// The renderer without a DOM: markup comes from the static renderer, and events go to the
// handlers React was given, recorded as the elements are created.
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { View, type ViewProps } from './react.ts'
import fixture from './view.fixture.json' with { type: 'json' }
import {
	button,
	choice,
	color,
	field,
	stack,
	surface,
	text,
	toggle,
	type ViewNode
} from './view.ts'

type Handler = (event: unknown) => void
type Props = Record<string, unknown> &
	Record<'onClick' | 'onChange' | 'onKeyDown' | 'onFocus' | 'onBlur', Handler>

const controls = vi.hoisted(() => new Map<unknown, unknown>())

vi.mock('react', async (original) => {
	const react = await original<typeof import('react')>()
	return {
		...react,
		createElement: (type: string, props: Record<string, unknown> | null, ...children: never[]) => {
			if (typeof type === 'string' && props?.['data-key']) controls.set(props['data-key'], props)
			return react.createElement(type, props, ...children)
		}
	}
})

beforeEach(() => controls.clear())
afterEach(() => vi.unstubAllGlobals())

const render = <M>(
	node: ViewNode<M>,
	send: (message: M) => void = () => {},
	surface?: ViewProps<M>['surface']
) => renderToStaticMarkup(createElement(View<M>, { node, send, surface }))
const control = (key: string) => controls.get(key) as Props

const edit = (value: string) => ({ currentTarget: { value }, nativeEvent: {} })
const press = (key: string, over: Record<string, unknown> = {}) => ({
	key,
	shiftKey: false,
	keyCode: 13,
	nativeEvent: { isComposing: false },
	preventDefault: vi.fn(),
	...over
})

test('the decoded fixture renders, and each control sends its message', () => {
	const view = fixture.view as ViewNode<unknown>
	const send = vi.fn()
	render(view, send)
	for (const step of fixture.steps) {
		expect(control(step.key).disabled).toBeFalsy()
		if (step.edit !== undefined) control(step.key).onChange(edit(step.edit))
		else if (step.return) control(step.key).onKeyDown(press('Enter'))
		else control(step.key).onClick({})
		expect(send).toHaveBeenLastCalledWith(step.message)
	}
	expect(send).toHaveBeenCalledTimes(fixture.steps.length)
})

test('rendering sends nothing', () => {
	const send = vi.fn()
	render(fixture.view as ViewNode<unknown>, send)
	expect(send).not.toHaveBeenCalled()
})

test('text stays text and a button holds only inline elements', () => {
	const html = render(
		button(
			{ press: { type: 'go' }, kind: 'plain' },
			stack({}, text('<b>A & B</b>', { heading: true }))
		)
	)
	expect(html).toContain('&lt;b&gt;A &amp; B&lt;/b&gt;')
	expect(html).not.toMatch(/<(b|div|h2)[ >]/)
	expect(render(text('Delete?', { heading: true }))).toMatch(/^<h2 /)
})

test('a button exposes its state, and only a plain one opts out of the platform look', () => {
	const html = render(
		button(
			{ press: { type: 'go' }, label: 'Close', current: true, pressed: false, disabled: true },
			'×'
		)
	)
	expect(html).toContain('type="button"')
	expect(html).toContain('aria-label="Close"')
	expect(html).toContain('aria-current="true"')
	expect(html).toContain('aria-pressed="false"')
	expect(html).toContain('disabled=""')
	expect(html).not.toContain('class=')
	expect(render(button({ press: { type: 'go' } }, 'Go'))).not.toContain('aria-')
	expect(render(button({ press: { type: 'go' }, kind: 'danger' }, 'Go'))).toContain(
		'data-danger="true"'
	)
	expect(render(button({ press: { type: 'go' }, kind: 'plain' }, 'Go'))).toContain(
		'class="view-plain"'
	)
})

test('a field is a labelled input, or a textarea when multiline', () => {
	const change = { type: 'draft', value: 'a\nb' } as const
	expect(render(field({ label: 'Add', change }))).toMatch(/^<input .*type="text"/)
	const html = render(field({ label: 'Add', multiline: true, disabled: true, change }))
	expect(html).toMatch(/^<textarea .*aria-label="Add".*disabled="".*>a\nb<\/textarea>$/s)
})

test('Return submits unless it is a new line, composes text, or has nothing to submit', () => {
	const send = vi.fn()
	const change = { type: 'draft', value: '' } as const
	render(
		stack(
			{},
			field({ key: 'note', label: 'Note', multiline: true, change, submit: { type: 'submit' } }),
			field({ key: 'word', label: 'Word', change, submit: { type: 'lookup' } }),
			field({ key: 'bare', label: 'Bare', multiline: true, change })
		),
		send
	)
	const ignored = [
		press('a'),
		press('Enter', { shiftKey: true }),
		press('Enter', { nativeEvent: { isComposing: true } }),
		press('Enter', { keyCode: 229 })
	]
	for (const event of ignored) {
		control('note').onKeyDown(event)
		expect(event.preventDefault).not.toHaveBeenCalled()
	}
	const bare = press('Enter')
	control('bare').onKeyDown(bare)
	expect(bare.preventDefault).not.toHaveBeenCalled()
	expect(send).not.toHaveBeenCalled()

	const submit = press('Enter')
	control('note').onKeyDown(submit)
	expect(submit.preventDefault).toHaveBeenCalledOnce()
	expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'submit' })

	const lookup = press('Enter', { shiftKey: true })
	control('word').onKeyDown(lookup)
	expect(lookup.preventDefault).toHaveBeenCalledOnce()
	expect(send).toHaveBeenLastCalledWith({ type: 'lookup' })
})

test('each heading level has its element, and true is the second', () => {
	const tag = (heading: boolean | 1 | 2 | 3) => render(text('x', { heading })).slice(1, 5)
	expect(([1, 2, 3, true, false] as const).map((level) => tag(level))).toEqual([
		'h1 d',
		'h2 d',
		'h3 d',
		'h2 d',
		'span'
	])
})

test('a stack and a button expose their name, role and state', () => {
	const html = render(
		stack(
			{ name: 'menu', role: 'dialog', label: 'Move', modal: true },
			button(
				{
					name: 'item',
					role: 'menuitem',
					press: { type: 'go' },
					hint: 'Red',
					swatch: '#ff0000',
					expanded: false
				},
				'Go'
			)
		)
	)
	expect(html).toMatch(
		/^<div data-view="stack" data-name="menu" role="dialog" aria-label="Move" aria-modal="true">/
	)
	expect(html).toContain('data-name="item"')
	expect(html).toContain('role="menuitem" title="Red" aria-expanded="false"')
	expect(html).toContain('style="background-color:#ff0000"')
})

test('only an enabled absolute http(s) address becomes a link', () => {
	const link = (href: string, disabled = false) =>
		render(button({ press: { type: 'open' }, href, disabled }, 'Original'))
	for (const href of ['https://example.com/a', 'HTTP://example.com'])
		expect(link(href)).toMatch(
			/^<a [^>]*href="[^"]+" target="_blank" rel="noreferrer" class="ds-button">/
		)
	for (const html of [
		link('https://example.com', true),
		...[
			'javascript:alert(1)',
			' javascript:x',
			'/a',
			'//example.com',
			'https://',
			'https://bad host',
			'data:,x',
			''
		].map((href) => link(href))
	]) {
		expect(html).toMatch(/^<button .*disabled=""/)
		expect(html).not.toContain('href')
	}
})

test('a link is followed by a page of its own, and sent once by a frame', () => {
	const send = vi.fn()
	render(button({ key: 'link', press: { type: 'open' }, href: 'https://example.com' }, 'x'), send)
	const click = () => {
		const event = { preventDefault: vi.fn() }
		control('link').onClick(event)
		return event.preventDefault
	}
	const page: { parent?: unknown } = {}
	page.parent = page
	vi.stubGlobal('window', page)
	expect(click()).not.toHaveBeenCalled()
	expect(send).not.toHaveBeenCalled()

	vi.stubGlobal('window', { parent: page })
	expect(click()).toHaveBeenCalledOnce()
	expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'open' })
})

test('color, toggle and choice show their value and send the new one in its place', () => {
	const send = vi.fn()
	const html = render(
		stack(
			{},
			color({ key: 'ink', label: 'Ink', change: { type: 'ink', value: '#112233' } }),
			toggle({ key: 'grid', label: 'Grid', hint: 'Lines', change: { type: 'grid', value: true } }),
			choice({
				key: 'size',
				label: 'Size',
				disabled: true,
				options: [
					{ value: '16', label: 'Small' },
					{ value: '32', label: 'Large' }
				],
				change: { type: 'size', value: '32' }
			})
		),
		send
	)
	expect(html).toMatch(/<input [^>]*aria-label="Ink" type="color" value="#112233"/)
	expect(html).toMatch(/<input [^>]*aria-label="Grid" title="Lines" type="checkbox" checked=""/)
	expect(html).toMatch(/<select [^>]*aria-label="Size" disabled="">/)
	expect(html).toContain('<option value="32" selected="">Large</option>')

	control('ink').onChange(edit('#445566'))
	expect(send).toHaveBeenLastCalledWith({ type: 'ink', value: '#445566' })
	control('grid').onChange({ currentTarget: { checked: false } })
	expect(send).toHaveBeenLastCalledWith({ type: 'grid', value: false })
	control('size').onChange(edit('16'))
	expect(send).toHaveBeenLastCalledWith({ type: 'size', value: '16' })
})

test('a shown label wraps its control, which keeps the key and name', () => {
	const change = { type: 'x', value: '' } as const
	const shown = { key: 'k', name: 'n', showLabel: true } as const
	expect(render(field({ ...shown, label: 'Name', change }))).toMatch(
		/^<label data-view="label"><span>Name<\/span><input data-view="field" data-key="k" data-name="n" type="text"/
	)
	expect(render(toggle({ ...shown, label: 'Grid', change: { type: 'x', value: false } }))).toMatch(
		/^<label data-view="label" data-axis="row"><input .*<span>Grid<\/span><\/label>$/
	)
	expect(render(field({ ...shown, label: 'Name', change }))).not.toContain('aria-label')
})

test('a field carries its editing state and sends its focus and blur', () => {
	const send = vi.fn()
	const html = render(
		field({
			key: 'name',
			label: 'Name',
			hint: 'Short',
			readOnly: true,
			autofocus: true,
			spellcheck: false,
			invalid: true,
			change: { type: 'name', value: 'a' },
			focus: { type: 'enter' },
			blur: { type: 'commit' }
		}),
		send
	)
	for (const part of ['title="Short"', 'readOnly=""', 'autofocus=""', 'spellCheck="false"'])
		expect(html).toContain(part)
	expect(html).toContain('aria-invalid="true"')
	control('name').onFocus({})
	control('name').onBlur({})
	expect(send.mock.calls).toEqual([[{ type: 'enter' }], [{ type: 'commit' }]])
})

// A keydown at `target`, which lies in the surrounding stack. `editor` is the editing
// control or surface around the target, if any.
const keydown = (key: string, over: Record<string, unknown> = {}, editor: unknown = null) => ({
	...press(key, { keyCode: 0, ...over }),
	stopPropagation: vi.fn(),
	target: { closest: () => editor },
	currentTarget: { contains: () => true }
})

test('a bound key sends its own message, and only when pressed bare and unhandled', () => {
	const send = vi.fn()
	render(
		field({
			key: 'search',
			label: 'Search',
			change: { type: 'query', value: '' },
			submit: { type: 'open' },
			keys: {
				Escape: { type: 'close' },
				ArrowUp: { type: 'move', by: -1 },
				ArrowDown: { type: 'move', by: 1 }
			}
		}),
		send
	)
	const ignored = [
		keydown('Delete'),
		keydown('constructor'),
		keydown('Enter', { defaultPrevented: true }),
		keydown('ArrowDown', { shiftKey: true }),
		keydown('ArrowDown', { metaKey: true }),
		keydown('ArrowDown', { altKey: true }),
		keydown('ArrowDown', { ctrlKey: true }),
		keydown('Escape', { nativeEvent: { isComposing: true } }),
		keydown('Escape', { keyCode: 229 }),
		keydown('Escape', { defaultPrevented: true })
	]
	for (const event of ignored) {
		control('search').onKeyDown(event)
		expect(event.preventDefault).not.toHaveBeenCalled()
		expect(event.stopPropagation).not.toHaveBeenCalled()
	}
	expect(send).not.toHaveBeenCalled()

	for (const key of ['ArrowDown', 'ArrowUp', 'Escape', 'Enter']) {
		const event = keydown(key)
		control('search').onKeyDown(event)
		expect(event.preventDefault).toHaveBeenCalledOnce()
	}
	expect(send.mock.calls.flat()).toEqual([
		{ type: 'move', by: 1 },
		{ type: 'move', by: -1 },
		{ type: 'close' },
		{ type: 'open' }
	])
})

test('a stack takes only Escape from a control that edits', () => {
	const send = vi.fn()
	render(
		stack({ key: 'list', keys: { Escape: { type: 'close' }, Delete: { type: 'remove' } } }),
		send
	)
	const { onKeyDown } = control('list')
	onKeyDown(keydown('Delete', {}, {}))
	expect(send).not.toHaveBeenCalled()
	onKeyDown(keydown('Escape', {}, {}))
	onKeyDown(keydown('Delete'))
	expect(send.mock.calls).toEqual([[{ type: 'close' }], [{ type: 'remove' }]])

	// The editor is around the stack, or the event comes out of a portal.
	send.mockClear()
	const target = { closest: () => 'outside' }
	onKeyDown({
		...keydown('Delete'),
		target,
		currentTarget: { contains: (at: unknown) => at === target }
	})
	expect(send).toHaveBeenCalledOnce()
	onKeyDown({ ...keydown('Escape'), currentTarget: { contains: () => false } })
	expect(send).toHaveBeenCalledOnce()
})

test('a surface is drawn by the host, inline in a button, and a missing one throws', () => {
	const view = stack(
		{},
		button({ press: { type: 'open' } }, surface({ name: 'thumb', id: 'a' })),
		surface({ name: 'editor', grow: true })
	)
	const drawn = vi.fn(({ name, id }: { name: string; id?: string }) => `${name}:${id}`)
	const html = render(view, undefined, drawn)
	expect(html).toContain(
		'<span data-view="surface" data-key="a" data-name="thumb">thumb:a</span></button>'
	)
	expect(html).toContain(
		'<div data-view="surface" data-name="editor" data-grow="true">editor:undefined</div>'
	)
	expect(render(surface({ name: 'editor' }), undefined, () => null)).toContain('></div>')
	expect(() => render(view)).toThrow('View has no surface "thumb"')
	expect(() => render(view, undefined, () => undefined)).toThrow('View has no surface "thumb"')
})

test('relationships point to the named description and popup', () => {
	const html = render(
		stack(
			{},
			field({
				label: 'Word',
				autocapitalize: 'none',
				describedBy: 'problem',
				change: { type: 'edit', value: '' }
			}),
			text('Invalid', { anchor: 'problem' }),
			button({ controls: 'picker', press: { type: 'move' } }, 'Move'),
			stack({ anchor: 'picker', role: 'dialog', label: 'Choose folder' })
		)
	)
	for (const part of [
		'autocapitalize="none"',
		'aria-describedby="problem"',
		'id="problem"',
		'aria-controls="picker"',
		'id="picker"'
	])
		expect(html.toLowerCase()).toContain(part)
})
