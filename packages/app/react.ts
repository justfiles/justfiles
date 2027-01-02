import {
	type ChangeEvent,
	type CompositionEvent,
	createElement,
	type KeyboardEvent,
	type MouseEvent,
	type ReactElement,
	type ReactNode,
	useInsertionEffect,
	useState
} from 'react'
import { createRoot } from 'react-dom/client'
import type { App } from './app.ts'
import { defineGUI, type GUIContext, injectStyle } from './browser.ts'
import type { Choice, Color, Field, Keys, Surface, Toggle, ViewNode } from './view.ts'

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
	// Draws each `surface` leaf. `null` draws an empty one; `undefined` means this host has
	// none by that name, and throws.
	readonly surface?: (leaf: Surface) => ReactNode
}

type Host<M> = Omit<ViewProps<M>, 'node'>

// Draws a portable view. Each control carries `data-view`, `data-key`, `data-name` and its
// style tokens as attributes, and the sheet below has no specificity, so the CSS of the app
// around it wins and can find a control to focus.
export function View<M>({ node, ...host }: ViewProps<M>): ReactNode {
	useInsertionEffect(() => injectStyle(VIEW_CSS), [])
	return draw(node, host)
}

// `inline` is set inside a button, where HTML allows no block elements.
function draw<M>(node: ViewNode<M>, host: Host<M>, inline = false): ReactElement {
	const { send } = host
	const shared = {
		key: node.key,
		'data-view': node.type,
		'data-key': node.key,
		'data-name': node.name,
		id: node.anchor,
		'data-tone': node.tone,
		'data-grow': node.grow || undefined
	}
	switch (node.type) {
		case 'stack': {
			const { keys } = node
			return createElement(
				inline ? 'span' : 'div',
				{
					...shared,
					'data-axis': node.axis,
					'data-gap': node.gap,
					'data-align': node.align,
					'data-justify': node.justify,
					role: node.role,
					'aria-label': node.label,
					'aria-modal': node.modal,
					onKeyDown:
						keys &&
						((event: KeyboardEvent<HTMLElement>) => {
							if (reachesStack(event)) sendKey(event, keys, send)
						})
				},
				...node.children.map((child) => child && draw(child, host, inline))
			)
		}
		case 'text':
			return createElement(
				node.heading && !inline
					? `h${node.heading === true ? 2 : node.heading}`
					: node.strong || node.heading
						? 'strong'
						: 'span',
				{
					...shared,
					'data-size': node.size,
					'data-truncate': node.truncate || undefined,
					title: node.truncate ? node.value : undefined
				},
				node.value
			)
		case 'button': {
			const link =
				!node.disabled &&
				node.href !== undefined &&
				/^https?:\/\//i.test(node.href) &&
				URL.canParse(node.href)
			return createElement(
				link ? 'a' : 'button',
				{
					...shared,
					...(link
						? { href: node.href, target: '_blank', rel: 'noreferrer' }
						: { type: 'button', disabled: node.disabled || node.href !== undefined }),
					// The platform sheet styles a button that has no class, and a link that has this.
					className: node.kind === 'plain' ? 'view-plain' : link ? 'ds-button' : undefined,
					'data-primary': node.kind === 'primary' || undefined,
					'data-danger': node.kind === 'danger' || undefined,
					'data-ghost': node.kind === 'ghost' || undefined,
					role: node.role,
					title: node.hint,
					'aria-label': node.label,
					'aria-current': node.current,
					'aria-pressed': node.pressed,
					'aria-expanded': node.expanded,
					'aria-controls': node.controls,
					style: node.swatch === undefined ? undefined : { backgroundColor: node.swatch },
					onClick: (event: MouseEvent) => {
						if (link) {
							if (window.parent === window) return
							event.preventDefault()
						}
						send(node.press)
					}
				},
				...node.children.map((child) => child && draw(child, host, true))
			)
		}
		case 'field':
			return createElement(FieldView<M>, { key: node.key, node, send, shared })
		case 'color':
			return labelled(
				node,
				createElement('input', {
					...shared,
					...controlProps(node),
					type: 'color',
					value: node.change.value,
					onChange: (event: ChangeEvent<HTMLInputElement>) =>
						send({ ...node.change, value: event.currentTarget.value })
				})
			)
		case 'toggle':
			return labelled(
				node,
				createElement('input', {
					...shared,
					...controlProps(node),
					type: 'checkbox',
					checked: node.change.value,
					onChange: (event: ChangeEvent<HTMLInputElement>) =>
						send({ ...node.change, value: event.currentTarget.checked })
				})
			)
		case 'choice':
			return labelled(
				node,
				createElement(
					'select',
					{
						...shared,
						...controlProps(node),
						value: node.change.value,
						onChange: (event: ChangeEvent<HTMLSelectElement>) =>
							send({ ...node.change, value: event.currentTarget.value })
					},
					...node.options.map(({ value, label }) =>
						createElement('option', { key: value, value }, label)
					)
				)
			)
		case 'surface': {
			const content = host.surface?.(node)
			if (content === undefined)
				throw new Error(`View has no surface "${node.name}": its \`surface\` prop must draw it`)
			return createElement(inline ? 'span' : 'div', shared, content)
		}
	}
}

type Control<M> = Field<M> | Color<M> | Toggle<M> | Choice<M>

function controlProps<M>(node: Control<M>) {
	return {
		'aria-label': node.showLabel ? undefined : node.label,
		title: node.hint,
		disabled: node.disabled
	}
}

// The control keeps its key and name, so a shown label does not change how to find it.
function labelled<M>(node: Control<M>, control: ReactElement): ReactElement {
	if (!node.showLabel) return control
	const text = createElement('span', null, node.label)
	const box = node.type === 'toggle'
	return createElement(
		'label',
		{
			key: node.key,
			'data-view': 'label',
			'data-axis': box ? 'row' : undefined,
			'data-grow': node.grow || undefined
		},
		...(box ? [control, text] : [text, control])
	)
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
	const sends = (message: M | undefined) =>
		message === undefined ? undefined : () => send(message)
	return labelled(
		node,
		createElement(node.multiline ? 'textarea' : 'input', {
			...shared,
			...controlProps(node),
			...(node.multiline ? { rows: 1 } : { type: 'text' }),
			placeholder: node.placeholder,
			readOnly: node.readOnly,
			autoFocus: node.autofocus,
			spellCheck: node.spellcheck,
			autoCapitalize: node.autocapitalize,
			'aria-describedby': node.describedBy,
			'aria-invalid': node.invalid,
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
			onFocus: sends(node.focus),
			onBlur: sends(node.blur),
			onKeyDown: (event: KeyboardEvent<TextControl>) => {
				if (node.keys) sendKey(event, node.keys, send)
				if (
					node.submit === undefined ||
					event.key !== 'Enter' ||
					(node.multiline && event.shiftKey) ||
					event.defaultPrevented
				)
					return
				if (composes(event)) return
				event.preventDefault()
				send(node.submit)
			}
		})
	)
}

// A key that belongs to an input method. Safari sends the one that accepts a composition
// after the composition has ended, marked only by key code 229.
function composes(event: KeyboardEvent): boolean {
	return event.nativeEvent.isComposing || event.keyCode === 229
}

// Stopping the event keeps an ancestor, here or in the app around it, from acting on it too.
function sendKey<M>(event: KeyboardEvent, keys: Keys<M>, send: (message: M) => void): void {
	if (!Object.hasOwn(keys, event.key)) return
	const message = keys[event.key as keyof Keys<M>]
	if (message === undefined || event.defaultPrevented || composes(event)) return
	if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return
	event.preventDefault()
	event.stopPropagation()
	send(message)
}

// Arrows and Delete stay with a control that edits, and with a surface. React also bubbles
// events out of a portal, whose elements are not in the stack at all.
const EDITORS = "input:not([type='checkbox']), textarea, select, [data-view='surface']"

function reachesStack({ key, target, currentTarget }: KeyboardEvent<HTMLElement>): boolean {
	if (!currentTarget.contains(target as Element)) return false
	const editor = key === 'Escape' ? null : (target as Element).closest(EDITORS)
	return !editor || !currentTarget.contains(editor)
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
:where([data-view='label']) { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
:where([data-view='label'][data-axis='row']) { flex-direction: row; align-items: center; }
:where(.view-plain) { padding: 0; border: 0; background: none; color: inherit; font: inherit; text-align: inherit; }
:where([data-view][data-grow]) { flex: 1; min-width: 0; }
:where([data-view='label'] > [data-view='toggle']) { flex: none; }
:where([data-view][data-tone='muted']) { color: color-mix(in srgb, currentColor 62%, transparent); }
:where([data-view][data-tone='accent']) { color: var(--accent); }
:where([data-view][data-tone='danger']) { color: var(--danger); }
:where(h1[data-view='text'], h2[data-view='text'], h3[data-view='text']) { margin: 0; font-size: 18px; }
:where(h1[data-view='text']) { font-size: 22px; }
:where(h3[data-view='text']) { font-size: 15px; }
:where([data-view='text'][data-size='small']) { font-size: 11px; }
:where([data-view='text'][data-size='large']) { font-size: 15px; }
:where([data-view='text'][data-truncate]) { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
`
