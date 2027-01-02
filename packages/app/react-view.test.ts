// The renderer without a DOM: markup comes from the static renderer, and events go to the
// handlers React was given, recorded as the elements are created.
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, expect, test, vi } from 'vitest'
import { View } from './react.ts'
import fixture from './view.fixture.json' with { type: 'json' }
import { button, field, stack, text, type ViewNode } from './view.ts'

type Handler = (event: unknown) => void
type Props = Record<string, unknown> & Record<'onClick' | 'onChange' | 'onKeyDown', Handler>

const controls = vi.hoisted(() => new Map<unknown, unknown>())

vi.mock('react', async (original) => {
	const react = await original<typeof import('react')>()
	return {
		...react,
		createElement: (type: string, props: Record<string, unknown>, ...children: never[]) => {
			if (typeof type === 'string' && props['data-key']) controls.set(props['data-key'], props)
			return react.createElement(type, props, ...children)
		}
	}
})

beforeEach(() => controls.clear())

const render = <M>(node: ViewNode<M>, send: (message: M) => void = () => {}) =>
	renderToStaticMarkup(createElement(View<M>, { node, send }))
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
})
