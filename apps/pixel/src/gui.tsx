import type { Client } from '@justfiles/app'
import { type DialogClient, injectStyle } from '@justfiles/app/browser'
import { defineReactGUI, View } from '@justfiles/app/react'
import { StrictMode, useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react'
import { initialState, type PixelApp, type PixelState } from './app.ts'
import { drawLine, drawRect, gridDiff, setPixels } from './bitmap.ts'
import { charToIndex, getPixel, MAX_COLORS, type PixelDoc, TRANSPARENT } from './doc.ts'
import { type PixelMessage, screen, selection } from './view.ts'
import {
	createResize,
	fitZoom,
	gridEqual,
	type PixelWindow,
	pixelWindow,
	type WindowMessage
} from './window.ts'

const CHECKER_A = '#bfbfbf'
const CHECKER_B = '#8f8f8f'

// Layout only — chrome colours read platform tokens (`--surface`, `--rule`,
// `--text`, `--window-bg`, `--focus`) so the app matches native chrome and gets
// dark mode for free. The transparency checker uses neutral greys on purpose:
// like every pixel editor it is a document indicator, not a theme surface.
// Tools and swatches start from the browser's own button, not the host's keycap.
injectStyle(
	`
[data-name='pixel'] { height: 100%; width: 100%; background: var(--window-bg); color: var(--text); }
.view-plain { all: revert; }
[data-name='bar'] { flex: none; padding: 6px 10px; background: var(--surface); border-bottom: 1px solid var(--rule); font-size: 12px; }
[data-name='title'] { font-weight: 600; }
[data-name='bar'] :is(button, select) { padding: 1px 8px; font-size: 12px; }
[data-name='zoom'] { min-width: 3.5em; text-align: center; font-variant-numeric: tabular-nums; }
[data-name='size'] { margin-left: auto; }
[data-name='body'] { flex-wrap: nowrap; min-height: 0; }
[data-name='tools'] { flex: none; width: 76px; padding: 10px 8px; background: var(--surface); border-right: 1px solid var(--rule); }
[data-name='tool'] { padding: 5px 0; font-size: 12px; text-align: center; }
[data-name='tool'][aria-pressed='true'] { background: var(--focus); color: var(--on-focus); border-color: var(--focus); }
[data-name='canvas'] { min-height: 0; overflow: auto; display: grid; place-items: center; padding: 24px; background: color-mix(in srgb, var(--text) 12%, var(--window-bg)); }
[data-name='canvas'] canvas { display: block; image-rendering: pixelated; box-shadow: 0 1px 8px rgba(0, 0, 0, 0.35); touch-action: none; cursor: crosshair; }
[data-name='colors'] { flex: none; gap: 6px; padding: 8px 12px; background: var(--surface); border-top: 1px solid var(--rule); font-size: 12px; }
:is([data-name='swatch'], [data-name='add-color']) { width: 18px; height: 18px; padding: 0; border: 1px solid var(--rule); border-radius: 3px; }
[data-name='swatch'][data-key='0'] { background: repeating-conic-gradient(${CHECKER_A} 0% 25%, ${CHECKER_B} 0% 50%) 0 0 / 8px 8px; }
[data-name='swatch'][aria-pressed='true'] { border: 2px solid var(--focus); }
[data-name='active'] { min-width: 4.5em; font-variant-numeric: tabular-nums; }
[data-name='recolor'] { width: 26px; height: 26px; padding: 0; border: 1px solid var(--rule); background: transparent; }
[data-name='dimensions'] { margin-left: auto; }
`,
	'app-pixel'
)

const GRID_LINE = 'rgba(128, 128, 128, 0.4)'

// Pure render of grid + palette onto a pixelated canvas at integer zoom, on a
// checkerboard mat (index 0 = transparent), with an optional grid-line overlay.
function paint(
	canvas: HTMLCanvasElement,
	doc: PixelDoc,
	grid: string[],
	zoom: number,
	showGrid: boolean
): void {
	const { width, height, palette } = doc
	const w = width * zoom
	const h = height * zoom
	canvas.width = w
	canvas.height = h
	const ctx = canvas.getContext('2d')
	if (!ctx) return
	ctx.imageSmoothingEnabled = false

	const tile = Math.max(4, Math.floor(zoom / 2))
	for (let y = 0; y < h; y += tile) {
		for (let x = 0; x < w; x += tile) {
			ctx.fillStyle =
				(Math.floor(x / tile) + Math.floor(y / tile)) % 2 === 0 ? CHECKER_A : CHECKER_B
			ctx.fillRect(x, y, tile, tile)
		}
	}

	for (let y = 0; y < height; y++) {
		const row = grid[y] ?? ''
		for (let x = 0; x < width; x++) {
			const ch = row[x] ?? TRANSPARENT
			if (ch === TRANSPARENT) continue
			const color = palette[charToIndex(ch) - 1]
			if (!color) continue
			ctx.fillStyle = color
			ctx.fillRect(x * zoom, y * zoom, zoom, zoom)
		}
	}

	if (showGrid && zoom >= 4) {
		ctx.fillStyle = GRID_LINE
		for (let x = 0; x <= width; x++) ctx.fillRect(x * zoom, 0, 1, h)
		for (let y = 0; y <= height; y++) ctx.fillRect(0, y * zoom, w, 1)
	}
}

// An in-progress drag. A stroke accumulates onto a working grid (previewed live);
// a shape re-derives its preview from the committed grid each move.
type Drag =
	| { kind: 'stroke'; i: number; base: string[]; grid: string[]; x: number; y: number }
	| { kind: 'line' | 'rect'; x0: number; y0: number; x1: number; y1: number }

const step = (state: PixelWindow, message: WindowMessage) =>
	pixelWindow.update(state, message).state

interface PixelProps {
	state: PixelState
	actions: Client<PixelApp>
	dialog: DialogClient
}

function Pixel({ state, actions, dialog }: PixelProps) {
	const { doc } = state
	const { tool, colorIndex } = selection(state)
	const canvasRef = useRef<HTMLCanvasElement>(null)
	const dragRef = useRef<Drag | null>(null)
	const [view, updateView] = useReducer(step, doc, (doc) => ({
		...pixelWindow.init,
		zoom: fitZoom(doc)
	}))
	const { zoom, grid: showGrid } = view
	const [, bump] = useReducer((n: number) => n + 1, 0)

	// GUI-local undo/redo: a snapshot per observed committed grid revision. Every
	// commit — human stroke or agent edit — lands here, so both share one timeline.
	// A restore replays a diff back through `setPixels`; `restoring` marks that
	// resulting revision so it isn't re-pushed. A resize (dimension change) can't
	// be diffed, so it rebases the timeline onto the new grid.
	const history = useRef<{ stack: string[][]; index: number }>({ stack: [doc.grid], index: 0 })
	const lastGrid = useRef(doc.grid)
	const dims = useRef({ w: doc.width, h: doc.height })
	const restoring = useRef(false)

	const render = (grid: string[]) => {
		if (canvasRef.current) paint(canvasRef.current, doc, grid, zoom, showGrid)
	}

	// The canvas is a pure function of the committed grid; repaint on any change
	// (stroke commit, agent edit, undo/redo, zoom, grid toggle).
	useEffect(() => {
		if (canvasRef.current) paint(canvasRef.current, doc, doc.grid, zoom, showGrid)
	}, [doc, zoom, showGrid])

	useEffect(() => {
		const resized = doc.width !== dims.current.w || doc.height !== dims.current.h
		// Palette/tool/colour commits leave the pixels untouched (but still arrive as a
		// fresh cloned grid), so compare contents and skip them — only real pixel
		// changes belong on the undo timeline.
		if (!resized && gridEqual(doc.grid, lastGrid.current)) return
		if (resized) {
			dims.current = { w: doc.width, h: doc.height }
			history.current = { stack: [doc.grid], index: 0 }
			restoring.current = false
		} else if (restoring.current) {
			restoring.current = false
		} else {
			const { stack, index } = history.current
			const next = stack.slice(0, index + 1)
			next.push(doc.grid)
			history.current = { stack: next, index: next.length - 1 }
		}
		lastGrid.current = doc.grid
		bump()
	}, [doc.grid, doc.width, doc.height])

	const toCell = (e: { clientX: number; clientY: number }) => {
		const canvas = canvasRef.current
		if (!canvas) return { x: 0, y: 0 }
		const rect = canvas.getBoundingClientRect()
		// Clamp to the canvas: pointer capture lets a drag wander off the element, and
		// the action schemas only accept in-bounds coordinates.
		const clamp = (n: number, max: number) => Math.max(0, Math.min(max, n))
		return {
			x: clamp(Math.floor(((e.clientX - rect.left) / rect.width) * doc.width), doc.width - 1),
			y: clamp(Math.floor(((e.clientY - rect.top) / rect.height) * doc.height), doc.height - 1)
		}
	}

	const shapePreview = (d: Extract<Drag, { kind: 'line' | 'rect' }>): string[] =>
		d.kind === 'line'
			? drawLine(doc.grid, d.x0, d.y0, d.x1, d.y1, colorIndex)
			: drawRect(doc.grid, ...rectArgs(d), colorIndex)

	const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
		const { x, y } = toCell(e)
		if (tool === 'eyedropper') {
			void actions.setColorIndex({ i: getPixel(doc.grid, x, y) })
			return
		}
		if (tool === 'fill') {
			void actions.floodFill({ x, y, i: colorIndex })
			return
		}
		canvasRef.current?.setPointerCapture(e.pointerId)
		if (tool === 'pencil' || tool === 'eraser') {
			const i = tool === 'eraser' ? 0 : colorIndex
			const base = doc.grid
			const grid = setPixels(base, [{ x, y, i }])
			dragRef.current = { kind: 'stroke', i, base, grid, x, y }
			render(grid)
			return
		}
		dragRef.current = { kind: tool, x0: x, y0: y, x1: x, y1: y }
	}

	const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
		const d = dragRef.current
		if (!d) return
		if (d.kind === 'stroke') {
			const events = e.nativeEvent.getCoalescedEvents?.() ?? []
			const pts = events.length > 0 ? events : [e.nativeEvent]
			for (const ev of pts) {
				const { x, y } = toCell(ev)
				d.grid = drawLine(d.grid, d.x, d.y, x, y, d.i)
				d.x = x
				d.y = y
			}
			render(d.grid)
			return
		}
		const { x, y } = toCell(e)
		d.x1 = x
		d.y1 = y
		render(shapePreview(d))
	}

	const onPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
		const canvas = canvasRef.current
		if (canvas?.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId)
		const d = dragRef.current
		dragRef.current = null
		if (!d) return
		if (d.kind === 'stroke') {
			// Diff against the stroke's own pointer-down snapshot, not the latest grid, so
			// a concurrent commit (e.g. an agent edit mid-drag) to other cells survives.
			const pixels = gridDiff(d.base, d.grid)
			if (pixels.length > 0) void actions.setPixels({ pixels })
			else render(doc.grid)
		} else if (d.kind === 'line') {
			void actions.drawLine({ x0: d.x0, y0: d.y0, x1: d.x1, y1: d.y1, i: colorIndex })
		} else {
			const [x, y, w, h] = rectArgs(d)
			void actions.drawRect({ x, y, w, h, i: colorIndex })
		}
	}

	const restore = (target: string[]) => {
		const pixels = gridDiff(doc.grid, target)
		if (pixels.length === 0) return
		restoring.current = true
		void actions.setPixels({ pixels })
	}
	const undo = () => {
		if (restoring.current) return // one restore in flight at a time
		const { stack, index } = history.current
		if (index <= 0) return
		history.current = { stack, index: index - 1 }
		restore(stack[index - 1] ?? doc.grid)
		bump()
	}
	const redo = () => {
		if (restoring.current) return
		const { stack, index } = history.current
		if (index >= stack.length - 1) return
		history.current = { stack, index: index + 1 }
		restore(stack[index + 1] ?? doc.grid)
		bump()
	}

	const addColor = () => {
		const i = doc.palette.length + 1
		if (i > MAX_COLORS) return
		void actions.setPaletteColor({ i, color: '#000000' }).then(() => actions.setColorIndex({ i }))
	}

	// What a confirmed resize is checked against: the canvas on screen, null after unmount.
	const shown = useRef<PixelDoc | null>(null)
	useLayoutEffect(() => {
		shown.current = doc
		return () => {
			shown.current = null
		}
	}, [doc])
	const [resize] = useState(() =>
		createResize({
			current: () => shown.current,
			confirm: (size) =>
				dialog.confirm({
					title: `Resize to ${size}×${size}?`,
					body: 'Pixels outside the new bounds are cropped.',
					confirmLabel: 'Resize',
					destructive: true
				}),
			resize: (size) => actions.resize({ width: size, height: size })
		})
	)

	const send = (message: PixelMessage) => {
		switch (message.type) {
			case 'zoom':
			case 'grid':
				return updateView(message)
			case 'undo':
				return undo()
			case 'redo':
				return redo()
			case 'clear':
				return void actions.clear({})
			case 'addColor':
				return addColor()
			case 'resize':
				return void resize(message.value)
			case 'tool':
				return void actions.setTool({ tool: message.tool })
			case 'color':
				return void actions.setColorIndex({ i: message.i })
			case 'recolor':
				return void actions.setPaletteColor({ i: message.i, color: message.value })
		}
	}

	const { index, stack } = history.current
	const settled = !restoring.current // a restore is settling — freeze the timeline controls

	return (
		<View
			node={screen(state, view, {
				undo: settled && index > 0,
				redo: settled && index < stack.length - 1
			})}
			send={send}
			surface={() => (
				<canvas
					ref={canvasRef}
					onPointerDown={onPointerDown}
					onPointerMove={onPointerMove}
					onPointerUp={onPointerUp}
					onPointerCancel={onPointerUp}
				/>
			)}
		/>
	)
}

// Normalise a rect drag to top-left + positive extent for `drawRect`.
function rectArgs(d: {
	x0: number
	y0: number
	x1: number
	y1: number
}): [number, number, number, number] {
	return [
		Math.min(d.x0, d.x1),
		Math.min(d.y0, d.y1),
		Math.abs(d.x1 - d.x0) + 1,
		Math.abs(d.y1 - d.y0) + 1
	]
}

export const gui = defineReactGUI<PixelApp>(({ state, client, dialog }) => (
	<StrictMode>
		<Pixel state={state ?? initialState} actions={client} dialog={dialog} />
	</StrictMode>
))
