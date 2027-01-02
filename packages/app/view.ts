// A view is plain data: a tree of controls whose events are messages. Nothing here
// draws, so a tree survives JSON and any renderer can take one. The React renderer is
// `View` in `@justfiles/app/react`.
import type { Client } from './sdk.ts'

export type ViewNode<M> = Stack<M> | Text | Button<M> | Field<M>

// What a constructor takes as a child. A string is a text node; a falsy child stays in
// the tree as `null`, so showing it later does not shift its siblings.
export type ViewChild<M> = ViewNode<M> | string | false | null | undefined

interface NodeProps {
	// Identity among siblings. Key list rows by their data, never by their position.
	key?: string
	tone?: 'muted' | 'accent' | 'danger'
	// Take the free space of the surrounding stack.
	grow?: boolean
}

export interface StackProps extends NodeProps {
	// A column unless set. A row wraps when it runs out of width.
	axis?: 'row' | 'column'
	gap?: 'small' | 'medium' | 'large'
	align?: 'start' | 'center' | 'end' | 'baseline' | 'stretch'
	justify?: 'start' | 'center' | 'end'
}

export interface Stack<M> extends StackProps {
	type: 'stack'
	children: (ViewNode<M> | null)[]
}

export interface TextProps extends NodeProps {
	size?: 'small' | 'large'
	strong?: boolean
	heading?: boolean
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
	// `plain` has no button chrome: a list row, a tab, a tile.
	kind?: 'primary' | 'danger' | 'ghost' | 'plain'
	disabled?: boolean
	// The selected one of a set.
	current?: boolean
	// A toggle that is on.
	pressed?: boolean
}

export interface Button<M> extends ButtonProps<M> {
	type: 'button'
	// Its content, which holds no controls of its own.
	children: (ViewNode<never> | null)[]
}

interface FieldProps extends NodeProps {
	label: string
	placeholder?: string
	multiline?: boolean
	disabled?: boolean
}

export interface Field<M> extends FieldProps {
	type: 'field'
	// `value` is the text shown. An edit sends this message with the new text in its place.
	change: M & { value: string }
	// Sent on Return. In a multiline field Shift-Return still starts a new line.
	submit?: M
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

// The message an edit sends: `change` with any text, not only the text it was built with.
type Edited<C> = C extends unknown ? Omit<C, 'value'> & { value: string } : never

// The messages a list of children can send. Inferring them per child lets siblings differ.
type MessageOf<C> = C extends Stack<infer M> | Button<infer M> | Field<infer M> ? M : never

export function stack<C extends ViewChild<unknown>[]>(
	props: StackProps,
	...children: C
): ViewNode<MessageOf<C[number]>>
export function stack(props: StackProps, ...children: ViewChild<unknown>[]): ViewNode<unknown> {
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

export function field<const C extends Tagged & { value: string }, const S extends Tagged = never>(
	props: FieldProps & { change: C; submit?: S }
): ViewNode<Edited<C> | S>
export function field(
	props: FieldProps & { change: { value: string }; submit?: unknown }
): ViewNode<unknown> {
	return { ...props, type: 'field' }
}

function childNode<M>(child: ViewChild<M>): ViewNode<M> | null {
	return typeof child === 'string' ? text(child) : child || null
}
