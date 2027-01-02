import {
	type ChangeEvent,
	type CompositionEvent,
	createElement,
	type KeyboardEvent,
	type ReactElement,
	type ReactNode,
	useInsertionEffect,
	useState
} from 'react'
import { createRoot } from 'react-dom/client'
import type { App } from './app.ts'
import { defineGUI, type GUIContext, injectStyle } from './browser.ts'
import type { Field, ViewNode } from './view.ts'

type GUIState<A> = A extends App<infer State, infer _C, infer _P, infer _E> ? State : never

export interface GUIProps<A> extends GUIContext<A> {
	readonly state: GUIState<A> | null
}

export function defineReactGUI<A>(Component: (props: GUIProps<A>) => ReactNode) {
	return defineGUI<A>({
		mount(element, state, { client, dialog }) {
			const root = createRoot(element)
			const render = (next: GUIState<A> | null) =>
				root.render(createElement(Component, { state: next, client, dialog }))
			render(state)
			return { update: render, unmount: () => root.unmount() }
		}
	})
}

export interface ViewProps<M> {
	readonly node: ViewNode<M>
	// Receives every message. An edit must reach `node` before `send` returns, as with any
	// controlled React input, or the caret jumps: keep drafts in window state.
	readonly send: (message: M) => void
}

// Draws a portable view. Each control carries `data-view`, `data-key` and its style tokens
// as attributes, and the sheet below has no specificity, so the CSS of the app around it
// wins and can find a control to focus.
export function View<M>({ node, send }: ViewProps<M>): ReactNode {
	useInsertionEffect(() => injectStyle(VIEW_CSS), [])
	return draw(node, send)
}

// `inline` is set inside a button, where HTML allows no block elements.
function draw<M>(node: ViewNode<M>, send: (message: M) => void, inline = false): ReactElement {
	const shared = {
		key: node.key,
		'data-view': node.type,
		'data-key': node.key,
		'data-tone': node.tone,
		'data-grow': node.grow || undefined
	}
	switch (node.type) {
		case 'stack':
			return createElement(
				inline ? 'span' : 'div',
				{
					...shared,
					'data-axis': node.axis,
					'data-gap': node.gap,
					'data-align': node.align,
					'data-justify': node.justify
				},
				...node.children.map((child) => child && draw(child, send, inline))
			)
		case 'text':
			return createElement(
				node.heading && !inline ? 'h2' : node.strong || node.heading ? 'strong' : 'span',
				{
					...shared,
					'data-size': node.size,
					'data-truncate': node.truncate || undefined,
					title: node.truncate ? node.value : undefined
				},
				node.value
			)
		case 'button':
			return createElement(
				'button',
				{
					...shared,
					type: 'button',
					// The platform sheet styles a button that has no class.
					className: node.kind === 'plain' ? 'view-plain' : undefined,
					'data-primary': node.kind === 'primary' || undefined,
					'data-danger': node.kind === 'danger' || undefined,
					'data-ghost': node.kind === 'ghost' || undefined,
					'aria-label': node.label,
					'aria-current': node.current,
					'aria-pressed': node.pressed,
					disabled: node.disabled,
					onClick: () => send(node.press)
				},
				...node.children.map((child) => child && draw(child, send, true))
			)
		case 'field':
			return createElement(FieldView<M>, { key: node.key, node, send, shared })
	}
}

type TextControl = HTMLInputElement | HTMLTextAreaElement

function FieldView<M>({
	node,
	send,
	shared: { key: _key, ...shared }
}: {
	node: Field<M>
	send: (message: M) => void
	shared: Record<string, unknown>
}): ReactNode {
	// While an input method composes, the text belongs to the control: writing another
	// value into it would cancel the composition.
	const [composing, setComposing] = useState<string | null>(null)
	const edit = (value: string) => send({ ...node.change, value })
	return createElement(node.multiline ? 'textarea' : 'input', {
		...shared,
		...(node.multiline ? { rows: 1 } : { type: 'text' }),
		'aria-label': node.label,
		placeholder: node.placeholder,
		disabled: node.disabled,
		value: composing ?? node.change.value,
		onChange: (event: ChangeEvent<TextControl>) => {
			const { value } = event.currentTarget
			setComposing((event.nativeEvent as InputEvent).isComposing ? value : null)
			edit(value)
		},
		onCompositionEnd: (event: CompositionEvent<TextControl>) => {
			const { value } = event.currentTarget
			setComposing(null)
			if (value !== node.change.value) edit(value)
		},
		onKeyDown: (event: KeyboardEvent<TextControl>) => {
			if (node.submit === undefined || event.key !== 'Enter' || event.shiftKey) return
			// The Return that accepts a composition. Safari sends it after the composition
			// has ended, marked only by key code 229.
			if (event.nativeEvent.isComposing || event.keyCode === 229) return
			event.preventDefault()
			send(node.submit)
		}
	})
}

const VIEW_CSS = `
:where([data-view='stack']) { display: flex; flex-direction: column; min-width: 0; }
:where([data-view='stack'][data-axis='row']) { flex-flow: row wrap; align-items: center; }
:where([data-view='stack'][data-gap='small']) { gap: 4px; }
:where([data-view='stack'][data-gap='medium']) { gap: 8px; }
:where([data-view='stack'][data-gap='large']) { gap: 16px; }
:where([data-view='stack'][data-align='start']) { align-items: flex-start; }
:where([data-view='stack'][data-align='center']) { align-items: center; }
:where([data-view='stack'][data-align='end']) { align-items: flex-end; }
:where([data-view='stack'][data-align='baseline']) { align-items: baseline; }
:where([data-view='stack'][data-align='stretch']) { align-items: stretch; }
:where([data-view='stack'][data-justify='center']) { justify-content: center; }
:where([data-view='stack'][data-justify='end']) { justify-content: flex-end; }
:where(button.view-plain) { padding: 0; border: 0; background: none; color: inherit; font: inherit; text-align: inherit; }
:where([data-view][data-grow]) { flex: 1; min-width: 0; }
:where([data-view][data-tone='muted']) { color: color-mix(in srgb, currentColor 62%, transparent); }
:where([data-view][data-tone='accent']) { color: var(--accent); }
:where([data-view][data-tone='danger']) { color: var(--danger); }
:where(h2[data-view='text']) { margin: 0; font-size: 18px; }
:where([data-view='text'][data-size='small']) { font-size: 11px; }
:where([data-view='text'][data-size='large']) { font-size: 15px; }
:where([data-view='text'][data-truncate]) { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
`
