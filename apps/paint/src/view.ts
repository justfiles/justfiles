// Paint's whole screen as data. gui.tsx draws its surfaces, the canvas and two graphics, and
// carries out what the controls send.
import { button, color, stack, surface, text, type ViewNode } from '@justfiles/app/view'
import type { PaintState, Size, Tool } from './app.ts'
import type { Saving } from './save.ts'

export type PaintMessage =
	| { type: 'new' | 'save' | 'undo' | 'redo' }
	| { type: 'tool'; tool: Tool }
	| { type: 'size'; size: Size }
	| { type: 'color'; value: string }

type Region = ViewNode<PaintMessage>

// Which way the operation log can move.
export type History = { undo: boolean; redo: boolean }

const TOOLS: { id: Tool; label: string }[] = [
	{ id: 'pencil', label: 'Pencil' },
	{ id: 'eraser', label: 'Eraser' },
	{ id: 'fill', label: 'Fill' },
	{ id: 'line', label: 'Line' },
	{ id: 'rect', label: 'Rect' },
	{ id: 'ellipse', label: 'Ellipse' }
]

const SIZES: Size[] = [1, 3, 5]

const PALETTE = [
	'#000000',
	'#ffffff',
	'#e64545',
	'#f5b400',
	'#3aa84a',
	'#3b78e6',
	'#7e3bd4',
	'#8c5a2c'
]

export function screen(state: PaintState, saving: Saving, history: History): Region {
	return stack(
		{ name: 'paint' },
		bar(state, saving, history),
		stack(
			{ name: 'body', axis: 'row', align: 'stretch', grow: true },
			stack({ name: 'tools', align: 'center', gap: 'medium' }, tools(state), sizes(state)),
			surface({ name: 'canvas', grow: true })
		),
		colors(state)
	)
}

function bar(state: PaintState, saving: Saving, { undo, redo }: History): Region {
	return stack(
		{ name: 'bar', axis: 'row' },
		button({ name: 'new', kind: 'plain', press: { type: 'new' } }, 'New'),
		button({ name: 'save', kind: 'plain', disabled: saving.busy, press: { type: 'save' } }, 'Save'),
		button({ name: 'undo', kind: 'plain', disabled: !undo, press: { type: 'undo' } }, 'Undo'),
		button({ name: 'redo', kind: 'plain', disabled: !redo, press: { type: 'redo' } }, 'Redo'),
		stack({ name: 'status', role: 'status' }, status(state, saving))
	)
}

function status({ lastError, lastSavedPath }: PaintState, { busy, error }: Saving): Region | null {
	const line = { size: 'small', truncate: true } as const
	if (busy) return text('Saving…', { ...line, tone: 'muted' })
	const failure = error ?? lastError
	if (failure) return text(failure, { ...line, tone: 'danger' })
	return lastSavedPath ? text(`Saved ${lastSavedPath}`, { ...line, tone: 'muted' }) : null
}

function tools({ tool }: PaintState): Region {
	return stack(
		{ role: 'group', label: 'Tools', gap: 'small' },
		...TOOLS.map(({ id, label }) =>
			button(
				{
					key: id,
					name: 'tool',
					kind: 'plain',
					hint: label,
					pressed: tool === id,
					press: { type: 'tool', tool: id }
				},
				label
			)
		)
	)
}

function sizes({ size }: PaintState): Region {
	return stack(
		{ name: 'sizes', role: 'group', label: 'Sizes', align: 'center', gap: 'small' },
		...SIZES.map((value) =>
			button(
				{
					key: String(value),
					name: 'size',
					kind: 'plain',
					label: `Size ${value}`,
					hint: `Size ${value}`,
					pressed: size === value,
					press: { type: 'size', size: value }
				},
				surface({ name: 'dot', id: String(value) })
			)
		)
	)
}

function colors({ color: current }: PaintState): Region {
	return stack(
		{ name: 'colors', axis: 'row' },
		surface({ name: 'current' }),
		stack(
			{ role: 'group', label: 'Colors', axis: 'row', gap: 'small' },
			...PALETTE.map((value) =>
				button({
					key: value,
					name: 'swatch',
					kind: 'plain',
					label: value,
					hint: value,
					pressed: current.toLowerCase() === value,
					swatch: value,
					press: { type: 'color', value }
				})
			)
		),
		color({
			name: 'custom',
			label: 'Custom',
			showLabel: true,
			change: { type: 'color', value: current }
		})
	)
}
