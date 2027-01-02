// Pixel's whole screen as data. gui.tsx draws its one surface, the canvas, and carries out
// what the controls send.
import { button, choice, color, stack, surface, text, type ViewNode } from '@justfiles/app/view'
import type { PixelState, Tool } from './app.ts'
import { MAX_COLORS, SIZES } from './doc.ts'
import type { PixelWindow, WindowMessage } from './window.ts'

export type PixelMessage =
	| WindowMessage
	| { type: 'undo' | 'redo' | 'clear' | 'addColor' }
	| { type: 'resize'; value: string }
	| { type: 'tool'; tool: Tool }
	| { type: 'color'; i: number }
	| { type: 'recolor'; i: number; value: string }

type Region = ViewNode<PixelMessage>

// Which way the undo timeline can move now: neither, while a step is settling.
export type History = { undo: boolean; redo: boolean }

const TOOLS: { id: Tool; label: string }[] = [
	{ id: 'pencil', label: 'Pencil' },
	{ id: 'eraser', label: 'Eraser' },
	{ id: 'fill', label: 'Fill' },
	{ id: 'eyedropper', label: 'Pick' },
	{ id: 'line', label: 'Line' },
	{ id: 'rect', label: 'Rect' }
]

// Phase-1 state persisted `{ doc }` only, so the phase-2 selection defaults here.
export const selection = ({ tool = 'pencil', colorIndex = 1 }: PixelState) => ({ tool, colorIndex })

export function screen(state: PixelState, window: PixelWindow, history: History): Region {
	return stack(
		{ name: 'pixel' },
		bar(state, window, history),
		stack(
			{ name: 'body', axis: 'row', align: 'stretch', grow: true },
			tools(state),
			surface({ name: 'canvas', grow: true })
		),
		colors(state)
	)
}

function bar({ doc }: PixelState, { zoom, grid }: PixelWindow, { undo, redo }: History): Region {
	return stack(
		{ name: 'bar', axis: 'row', gap: 'medium' },
		text('Pixel', { name: 'title', strong: true }),
		button({ name: 'zoom-out', label: 'Zoom out', press: { type: 'zoom', by: -1 } }, '−'),
		text(`${zoom}×`, { name: 'zoom' }),
		button({ name: 'zoom-in', label: 'Zoom in', press: { type: 'zoom', by: 1 } }, '+'),
		button({ name: 'grid', pressed: grid, press: { type: 'grid' } }, `Grid ${grid ? 'on' : 'off'}`),
		button({ name: 'undo', disabled: !undo, press: { type: 'undo' } }, 'Undo'),
		button({ name: 'redo', disabled: !redo, press: { type: 'redo' } }, 'Redo'),
		button({ name: 'clear', press: { type: 'clear' } }, 'Clear'),
		sizes(doc)
	)
}

// The agent can make a canvas of any size, which is then listed above the presets.
function sizes({ width, height }: PixelState['doc']): Region {
	const presets = SIZES.map((size) => ({ value: String(size), label: `${size}×${size}` }))
	const label = `${width}×${height}`
	const preset = presets.find((option) => option.label === label)
	const current = preset ?? { value: label, label }
	return choice({
		name: 'size',
		label: 'Canvas size',
		options: preset ? presets : [current, ...presets],
		change: { type: 'resize', value: current.value }
	})
}

function tools(state: PixelState): Region {
	const { tool } = selection(state)
	return stack(
		{ name: 'tools', role: 'group', label: 'Tools', gap: 'small' },
		...TOOLS.map(({ id, label }) =>
			button(
				{
					key: id,
					name: 'tool',
					kind: 'plain',
					pressed: tool === id,
					press: { type: 'tool', tool: id }
				},
				label
			)
		)
	)
}

function colors(state: PixelState): Region {
	const { width, height, palette } = state.doc
	const { colorIndex } = selection(state)
	return stack(
		{ name: 'colors', axis: 'row' },
		stack(
			{ name: 'swatches', role: 'group', label: 'Colours', axis: 'row', gap: 'small' },
			swatch(0, 'Transparent (erase)', colorIndex),
			...palette.map((value, k) => swatch(k + 1, `${k + 1}: ${value}`, colorIndex, value)),
			button(
				{
					name: 'add-color',
					kind: 'plain',
					label: 'Add colour',
					hint: 'Add colour',
					disabled: palette.length >= MAX_COLORS,
					press: { type: 'addColor' }
				},
				'+'
			)
		),
		text(colorIndex === 0 ? 'transparent' : `#${colorIndex}`, { name: 'active', tone: 'muted' }),
		color({
			name: 'recolor',
			label: 'Edit active colour',
			hint: 'Edit active colour',
			disabled: colorIndex === 0,
			change: { type: 'recolor', i: colorIndex, value: palette[colorIndex - 1] ?? '#000000' }
		}),
		text(`${width}×${height}`, { name: 'dimensions', tone: 'muted' })
	)
}

// Keyed by its palette index, which is what a pixel refers to and stays when it is recoloured.
function swatch(i: number, label: string, active: number, value?: string): Region {
	return button({
		key: String(i),
		name: 'swatch',
		kind: 'plain',
		label,
		hint: label,
		pressed: active === i,
		swatch: value,
		press: { type: 'color', i }
	})
}
