// Each window owns its zoom, grid lines and pending resize. The app shares the artwork,
// tool and colour with the agent.
import type { Part } from '@justfiles/app'
import { type PixelDoc, SIZES, type Size } from './doc.ts'

const MAX_ZOOM = 32

export type PixelWindow = { zoom: number; grid: boolean }

export type WindowMessage = { type: 'zoom'; by: 1 | -1 } | { type: 'grid' }

export const pixelWindow: Part<PixelWindow, WindowMessage> = {
	init: { zoom: 16, grid: true },
	update(state, message) {
		if (message.type === 'grid') return { state: { ...state, grid: !state.grid } }
		const zoom = Math.max(1, Math.min(MAX_ZOOM, state.zoom + message.by))
		return { state: zoom === state.zoom ? state : { ...state, zoom } }
	}
}

// A window opens at the largest zoom that keeps the canvas within 512 pixels.
export const fitZoom = (size: { width: number; height: number }): number =>
	Math.max(1, Math.min(MAX_ZOOM, Math.floor(512 / Math.max(size.width, size.height))))

// A pushed grid may be a fresh clone. Both history and resize compare its rows.
export const gridEqual = (a: string[], b: string[]): boolean =>
	a.length === b.length && a.every((row, y) => row === b[y])

// Ask one question at a time. Drop the answer if the window has since seen new pixels.
export function createResize(host: {
	// The canvas now, or null once the window is closed.
	current: () => PixelDoc | null
	confirm: (size: Size) => Promise<boolean>
	resize: (size: Size) => Promise<unknown>
}): (value: string) => Promise<void> {
	let busy = false
	return async (value) => {
		const size = SIZES.find((size) => String(size) === value)
		const asked = host.current()
		if (busy || !size || !asked || (asked.width === size && asked.height === size)) return
		busy = true
		try {
			if (!(await host.confirm(size))) return
			const now = host.current()
			if (now && sameCanvas(asked, now)) await host.resize(size)
		} finally {
			busy = false
		}
	}
}

// A palette edit leaves the pixels in place.
const sameCanvas = (a: PixelDoc, b: PixelDoc): boolean =>
	a.width === b.width && a.height === b.height && gridEqual(a.grid, b.grid)
