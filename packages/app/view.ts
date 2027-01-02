// A view is plain data: a tree of controls whose events are messages. Nothing here
// draws, so a tree survives JSON and any renderer can take one. The React renderer is
// `View` in `@justfiles/app/react`.
import type { Client } from './sdk.ts'

export type ViewNode<M> =
	| Stack<M>
	| Text
	| Button<M>
	| Field<M>
	| Color<M>
	| Toggle<M>
	| Choice<M>
	| Surface

// What a constructor takes as a child. A string is a text node; a falsy child stays in
// the tree as `null`, so showing it later does not shift its siblings.
export type ViewChild<M> = ViewNode<M> | string | false | null | undefined

interface NodeProps {
	// Identity among siblings. Key list rows by their data, never by their position.
	key?: string
	// What the node is for, which its siblings may share. Styles and tests find it by this.
	name?: string
	// Window-scoped identifier for controls and descriptions referenced by other nodes.
	anchor?: string
	tone?: 'muted' | 'accent' | 'danger'
	// Take the free space of the surrounding stack.
	grow?: boolean
}

// A message for each key pressed without a modifier, in the control or anywhere inside the
// stack. The innermost one that names the key takes it. A stack gets only Escape from a
// control that edits or from a surface, since the other keys already act there.
export type Keys<M> = { [K in 'Escape' | 'ArrowUp' | 'ArrowDown' | 'Delete']?: M }

export interface StackProps extends NodeProps {
	// A column unless set. A row wraps when it runs out of width.
	axis?: 'row' | 'column'
	gap?: 'small' | 'medium' | 'large'
	align?: 'start' | 'center' | 'end' | 'baseline' | 'stretch'
	justify?: 'start' | 'center' | 'end'
	role?:
		| 'article'
		| 'group'
		| 'list'
		| 'listitem'
		| 'menu'
		| 'dialog'
		| 'alertdialog'
		| 'alert'
		| 'status'
	// The accessible name of a stack with a role.
	label?: string
	// A dialog that blocks the rest of the window.
	modal?: boolean
}

export interface Stack<M> extends StackProps {
	type: 'stack'
	keys?: Keys<M>
	children: (ViewNode<M> | null)[]
}

export interface TextProps extends NodeProps {
	size?: 'small' | 'large'
	strong?: boolean
	// The heading level. `true` is level 2.
	heading?: boolean | 1 | 2 | 3
	// Keep to one line and cut what does not fit.
	truncate?: boolean
}

export interface Text extends TextProps {
	type: 'text'
	value: string
}

export interface ButtonProps<M> extends NodeProps {
	press: M
	// The accessible name, when the content does not say it.
	label?: string
	// Shown on hover.
	hint?: string
	// `plain` has no button chrome: a list row, a tab, a tile.
	kind?: 'primary' | 'danger' | 'ghost' | 'plain'
	role?: 'menuitem'
	disabled?: boolean
	// The selected one of a set.
	current?: boolean
	// A toggle that is on.
	pressed?: boolean
	// Whether what it opens is showing.
	expanded?: boolean
	controls?: string
	// A CSS color to fill it with.
	swatch?: string
	// An absolute http(s) address, which makes it a link. A page of its own follows the link
	// and sends nothing. In a host's frame it sends `press` instead, to ask the host. Any
	// other address disables it.
	href?: string
}

export interface Button<M> extends ButtonProps<M> {
	type: 'button'
	// Its content, which holds no controls of its own.
	children: (ViewNode<never> | null)[]
}

// What every control with a value shares. Its `change` holds the value shown, and an edit
// sends that message with the new value in its place.
interface ControlProps extends NodeProps {
	label: string
	// Show the label beside the control. Without this only assistive technology reads it.
	showLabel?: boolean
	// Shown on hover.
	hint?: string
	disabled?: boolean
}

export interface FieldProps extends ControlProps {
	placeholder?: string
	multiline?: boolean
	readOnly?: boolean
	// Take the focus when it first appears.
	autofocus?: boolean
	spellcheck?: boolean
	autocapitalize?: 'none' | 'sentences' | 'words' | 'characters'
	describedBy?: string
	invalid?: boolean
}

export interface Field<M> extends FieldProps {
	type: 'field'
	change: M & { value: string }
	// Sent on Return. In a multiline field Shift-Return still starts a new line.
	submit?: M
	// Sent when the field gains and loses the focus.
	focus?: M
	blur?: M
	keys?: Keys<M>
}

// Its value is `#rrggbb`.
export interface Color<M> extends ControlProps {
	type: 'color'
	change: M & { value: string }
}

export interface Toggle<M> extends ControlProps {
	type: 'toggle'
	change: M & { value: boolean }
}

export interface ChoiceProps extends ControlProps {
	options: readonly { value: string; label: string }[]
}

export interface Choice<M> extends ChoiceProps {
	type: 'choice'
	change: M & { value: string }
}

export interface SurfaceProps extends NodeProps {
	name: string
	// Which one of its kind: a path, a slug.
	id?: string
}

// A place for what only the platform can draw: an editor, a canvas, a document. In a button
// it is a graphic.
export interface Surface extends SurfaceProps {
	type: 'surface'
}

// A call to one of the app's public actions, as data: `{ type: 'open', params: { slug } }`.
export type Action<A> = {
	[K in keyof Client<A> & string]: Client<A>[K] extends (params: infer P) => unknown
		? { type: K; params: P }
		: never
}[keyof Client<A> & string]

// What the constructors accept as a message. The tag is what rules out a callback.
interface Tagged {
	type: string
}

// The message an edit sends: `change` with any value, not only the one it was built with.
type Edited<C, V> = C extends unknown ? Omit<C, 'value'> & { value: V } : never

// The messages a list of children can send. Inferring them per child lets siblings differ.
type MessageOf<C> = C extends
	| Stack<infer M>
	| Button<infer M>
	| Field<infer M>
	| Color<infer M>
	| Toggle<infer M>
	| Choice<infer M>
	? M
	: never

// The messages of a key map, which is inferred whole so that keys can differ. That skips
// the check for unknown properties, so `KnownKeys` makes it.
type KeyMessage<K> = K extends unknown ? NonNullable<K[keyof K]> : never
type KnownKeys<K> = K & { [P in Exclude<keyof K, keyof Keys<unknown>>]: never }

export function stack<C extends ViewChild<unknown>[], const K extends Keys<Tagged> = never>(
	props: StackProps & { keys?: KnownKeys<K> },
	...children: C
): ViewNode<MessageOf<C[number]> | KeyMessage<K>>
export function stack(
	props: StackProps & { keys?: Keys<unknown> },
	...children: ViewChild<unknown>[]
): ViewNode<unknown> {
	return { ...props, type: 'stack', children: children.map(childNode) }
}

export function text(value: string, props?: TextProps): Text {
	return { ...props, type: 'text', value }
}

export function button<const M extends Tagged>(
	props: ButtonProps<M>,
	...children: ViewChild<never>[]
): ViewNode<M> {
	return { ...props, type: 'button', children: children.map(childNode) }
}

export function field<
	const C extends Tagged & { value: string },
	const S extends Tagged = never,
	const F extends Tagged = never,
	const B extends Tagged = never,
	const K extends Keys<Tagged> = never
>(
	props: FieldProps & { change: C; submit?: S; focus?: F; blur?: B; keys?: KnownKeys<K> }
): ViewNode<Edited<C, string> | S | F | B | KeyMessage<K>>
export function field(props: Omit<Field<unknown>, 'type'>): ViewNode<unknown> {
	return { ...props, type: 'field' }
}

export function color<const C extends Tagged & { value: string }>(
	props: ControlProps & { change: C }
): ViewNode<Edited<C, string>>
export function color(props: Omit<Color<unknown>, 'type'>): ViewNode<unknown> {
	return { ...props, type: 'color' }
}

export function toggle<const C extends Tagged & { value: boolean }>(
	props: ControlProps & { change: C }
): ViewNode<Edited<C, boolean>>
export function toggle(props: Omit<Toggle<unknown>, 'type'>): ViewNode<unknown> {
	return { ...props, type: 'toggle' }
}

export function choice<const C extends Tagged & { value: string }>(
	props: ChoiceProps & { change: C }
): ViewNode<Edited<C, string>>
export function choice(props: Omit<Choice<unknown>, 'type'>): ViewNode<unknown> {
	return { ...props, type: 'choice' }
}

// Its key is its `id` unless set, so another document gets a surface of its own.
export function surface(props: SurfaceProps): Surface {
	const { id, key = id } = props
	return { ...props, ...(key !== undefined && { key }), type: 'surface' }
}

// The first node with this name and key, for tests to read a view by.
export function find<M>(
	node: ViewNode<M> | null,
	by: { name?: string; key?: string }
): ViewNode<M> | null {
	if (!node) return null
	const { name = node.name, key = node.key } = by
	if (node.name === name && node.key === key) return node
	if (!('children' in node)) return null
	for (const child of node.children) {
		const found = find<M>(child, by)
		if (found) return found
	}
	return null
}

function childNode<M>(child: ViewChild<M>): ViewNode<M> | null {
	return typeof child === 'string' ? text(child) : child || null
}
