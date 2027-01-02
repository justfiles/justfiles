import type { Client } from '@justfiles/app'
import { defineGUI, injectStyle } from '@justfiles/app/browser'
import { View } from '@justfiles/app/react'
import type { Surface } from '@justfiles/app/view'
import { StrictMode, useEffect, useRef, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { initialState, type PaintApp, type PaintState } from './app.ts'
import { canvasToPngBase64, restore, snapshot, stampLine, stampPoint } from './bitmap.ts'
import { BACKGROUND, CANVAS_H, CANVAS_W, drawOp, newDoc, newId, type Op, replay } from './doc.ts'
import { createSaving } from './save.ts'
import type { Store } from './state.ts'
import {
	createPaintStore,
	makePersistEffect,
	type PaintAction,
	type PaintStoreState,
	type PersistController
} from './store.ts'
import { type PaintMessage, screen } from './view.ts'

// Layout only — every colour reads a platform token (`--surface`, `--rule`,
// `--focus`, `--window-bg`), so the app matches the native chrome and gets dark
// mode for free. The previous version leaned on Tailwind utility classes + a few
// hardcoded greys; Tailwind isn't served outside the standalone dev server, so in
// the OS shell those classes were dead and the layout collapsed. `--paint-paper`
// is the white drawing sheet (the exported PNG background, a document fact, not a
// theme colour); `--paint-mat` is the shaded workspace behind it. Buttons are the
// browser's own, not the host's keycap.
injectStyle(
	`
[data-name='paint'] { height: 100%; width: 100%; background: var(--window-bg); color: var(--text); --paint-paper: #ffffff; --paint-mat: color-mix(in srgb, var(--text) 12%, var(--window-bg)); }
.view-plain { all: revert; }

[data-name='bar'] { flex: none; flex-wrap: nowrap; gap: 6px; padding: 6px 10px; background: var(--surface); border-bottom: 1px solid var(--rule); }
[data-name='bar'] > button { flex: none; padding: 1px 10px; font-size: 12px; }
[data-name='status'] { margin-left: auto; }

[data-name='body'] { flex-wrap: nowrap; min-height: 0; }

[data-name='tools'] { flex: none; width: 72px; padding: 10px 0; background: var(--surface); border-right: 1px solid var(--rule); }
[data-name='tool'] { width: 56px; padding: 4px 0; font-size: 11px; text-align: center; }
[data-name='sizes']::before { content: ''; height: 1px; width: 43px; background: var(--rule); margin: 2px 0 6px; }
[data-name='size'] { display: inline-flex; align-items: center; justify-content: center; width: 32px; height: 22px; padding: 0; }
:is([data-name='tool'], [data-name='size'])[aria-pressed='true'] { background: var(--focus); color: var(--on-focus); border-color: var(--focus); }
.paint-dot { display: block; border-radius: 50%; background: var(--text); }
[aria-pressed='true'] .paint-dot { background: var(--on-focus); }

[data-name='canvas'] { min-height: 0; overflow: auto; padding: 16px; background: var(--paint-mat); }
[data-name='canvas'] canvas { display: block; background: var(--paint-paper); box-shadow: 0 1px 6px rgba(0, 0, 0, 0.25); image-rendering: pixelated; touch-action: none; cursor: crosshair; }

[data-name='colors'] { flex: none; flex-wrap: nowrap; gap: 10px; padding: 8px 12px; background: var(--surface); border-top: 1px solid var(--rule); }
.paint-current { width: 28px; height: 28px; border: 1px solid var(--rule); border-radius: 4px; }
[data-name='swatch'] { width: 18px; height: 18px; padding: 0; border: 1px solid var(--rule); border-radius: 3px; }
[data-name='swatch'][aria-pressed='true'] { border: 2px solid var(--focus); }
[data-name='colors'] label { flex-direction: row; align-items: center; gap: 6px; margin-left: 4px; font-size: 11px; opacity: 0.75; }
[data-name='custom'] { width: 24px; height: 24px; padding: 0; border: none; background: transparent; }
`,
	'app-paint'
)

const stateOrInitial = (value: unknown): PaintState =>
	value && typeof value === 'object' && 'tool' in value ? (value as PaintState) : initialState

export const gui = defineGUI<PaintApp>({
	mount(element, state, { client }) {
		const root = createRoot(element)
		const saving = createSaving(async () => {
			const canvas = element.querySelector('canvas')
			if (!canvas) throw new Error('There is no canvas to save')
			await client.save({ pngBase64: await canvasToPngBase64(canvas) })
		})
		const update = (next: unknown) =>
			root.render(
				<StrictMode>
					<Paint state={stateOrInitial(next)} client={client} saving={saving} />
				</StrictMode>
			)
		update(state)
		return {
			update,
			unmount() {
				saving.dispose()
				root.unmount()
			}
		}
	}
})

// An in-progress op being dragged out; committed to the doc on pointer-up.
// `base` is the committed canvas for shape preview (restored each move).
interface Drag {
	op: Op
	base: ImageData | null
}

interface PaintProps {
	state: PaintState
	client: Client<PaintApp>
	saving: ReturnType<typeof createSaving>
}

function Paint({ state, client, saving }: PaintProps) {
	const canvasRef = useRef<HTMLCanvasElement>(null)
	const dragRef = useRef<Drag | null>(null)
	const clientRef = useRef(client)
	clientRef.current = client
	const docIdRef = useRef<string | null>(state.currentDocId)

	// The store (committed op-log) and its debounced autosave are created once
	// per mount. Persist writes the doc to the app data volume via the typed
	// client — a query, so the drawing never touches kernel /state.
	const setup = useRef<{
		store: Store<PaintStoreState, PaintAction>
		persist: PersistController
	} | null>(null)
	if (!setup.current) {
		const persist = makePersistEffect((doc) => {
			const docId = docIdRef.current
			if (docId) void clientRef.current.saveDraft({ docId, doc })
		})
		setup.current = { store: createPaintStore(persist), persist }
	}
	const { store } = setup.current

	// React 19's native store subscription — avoids the use-sync-external-store
	// CJS shim, whose `require('react')` breaks the react-external app bundle.
	const canUndo = useSyncExternalStore(store.subscribe, () => store.getState().doc.ops.length > 0)
	const canRedo = useSyncExternalStore(store.subscribe, () => store.getState().redo.length > 0)
	const save = useSyncExternalStore(saving.subscribe, () => saving.state)

	const { tool, size, color } = state

	const getCtx = () => canvasRef.current?.getContext('2d', { willReadFrequently: true }) ?? null

	// The canvas is a pure replay of the store's doc; redraw on every change
	// (commit / undo / redo / hydrate). Live drawing paints imperatively between
	// commits; the commit's replay then redraws the identical pixels.
	useEffect(() => {
		const ctx = canvasRef.current?.getContext('2d', { willReadFrequently: true })
		if (!ctx) return
		ctx.imageSmoothingEnabled = false
		const render = () => replay(ctx, store.getState().doc)
		render()
		return store.subscribe(render)
	}, [store])

	// Resolve the draft id through a handler (its result is the authoritative
	// persisted state, so this doesn't race the async state push that arrives on
	// reload), then hydrate the store from the autosaved draft.
	useEffect(() => {
		let cancelled = false
		void (async () => {
			const next = await clientRef.current.ensureDoc({ candidate: newId() })
			const docId = next.currentDocId
			if (cancelled || !docId) return
			docIdRef.current = docId
			const loaded = await clientRef.current.loadDraft({ docId })
			if (!cancelled) store.dispatch({ type: 'loaded', doc: loaded ?? newDoc() })
		})()
		return () => {
			cancelled = true
		}
	}, [store])

	// Flush any pending autosave on unmount / page hide.
	useEffect(() => {
		const onHide = () => setup.current?.persist.flush()
		window.addEventListener('pagehide', onHide)
		return () => {
			window.removeEventListener('pagehide', onHide)
			onHide()
		}
	}, [])

	const pos = (e: { clientX: number; clientY: number }) => {
		const canvas = canvasRef.current
		if (!canvas) return { x: 0, y: 0 }
		const rect = canvas.getBoundingClientRect()
		const sx = canvas.width / rect.width
		const sy = canvas.height / rect.height
		return { x: (e.clientX - rect.left) * sx, y: (e.clientY - rect.top) * sy }
	}

	const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
		const canvas = canvasRef.current
		const ctx = getCtx()
		if (!canvas || !ctx) return
		canvas.setPointerCapture(e.pointerId)
		const p = pos(e)
		const x = Math.round(p.x)
		const y = Math.round(p.y)

		// Fill is order-dependent on prior pixels — let the commit's replay run it.
		if (tool === 'fill') {
			store.dispatch({ type: 'commit', op: { id: newId(), kind: 'fill', color, x, y } })
			return
		}
		if (tool === 'pencil' || tool === 'eraser') {
			const strokeColor = tool === 'eraser' ? BACKGROUND : color
			stampPoint(ctx, x, y, size, strokeColor)
			dragRef.current = {
				op: { id: newId(), kind: 'stroke', tool, size, color: strokeColor, points: [x, y] },
				base: null
			}
			return
		}
		// line | rect | ellipse — preview restores from the committed canvas.
		dragRef.current = {
			op: { id: newId(), kind: tool, size, color, x0: x, y0: y, x1: x, y1: y } as Op,
			base: snapshot(ctx)
		}
	}

	const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
		const drag = dragRef.current
		const ctx = getCtx()
		if (!drag || !ctx) return
		const op = drag.op

		if (op.kind === 'stroke') {
			const coalesced = e.nativeEvent.getCoalescedEvents?.() ?? []
			const points = coalesced.length > 0 ? coalesced : [e.nativeEvent]
			for (const ev of points) {
				const p = pos(ev)
				const px = op.points[op.points.length - 2] ?? 0
				const py = op.points[op.points.length - 1] ?? 0
				const nx = Math.round(p.x)
				const ny = Math.round(p.y)
				stampLine(ctx, px, py, nx, ny, op.size, op.color)
				op.points.push(nx, ny)
			}
			return
		}
		if (op.kind === 'line' || op.kind === 'rect' || op.kind === 'ellipse') {
			const p = pos(e)
			if (drag.base) restore(ctx, drag.base)
			op.x1 = Math.round(p.x)
			op.y1 = Math.round(p.y)
			drawOp(ctx, op)
		}
	}

	const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
		const canvas = canvasRef.current
		if (canvas?.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId)
		const drag = dragRef.current
		dragRef.current = null
		if (drag) store.dispatch({ type: 'commit', op: drag.op })
	}

	const send = (message: PaintMessage) => {
		switch (message.type) {
			case 'new':
				return store.dispatch({
					type: 'commit',
					op: { id: newId(), kind: 'clear', color: BACKGROUND }
				})
			case 'undo':
			case 'redo':
				return store.dispatch({ type: message.type })
			case 'save':
				return saving.send({ type: 'save' })
			case 'tool':
				return void client.setTool({ tool: message.tool })
			case 'size':
				return void client.setSize({ size: message.size })
			case 'color':
				return void client.setColor({ color: message.value })
		}
	}

	const surface = ({ name, id }: Surface) => {
		switch (name) {
			case 'canvas':
				return (
					<canvas
						ref={canvasRef}
						width={CANVAS_W}
						height={CANVAS_H}
						onPointerDown={handlePointerDown}
						onPointerMove={handlePointerMove}
						onPointerUp={handlePointerUp}
						onPointerCancel={handlePointerUp}
					/>
				)
			case 'current': {
				const label = `Current color ${color}`
				return (
					<div
						className="paint-current"
						role="img"
						aria-label={label}
						title={label}
						style={{ background: color }}
					/>
				)
			}
			case 'dot': {
				const diameter = Number(id) * 2 + 2
				return <span className="paint-dot" style={{ width: diameter, height: diameter }} />
			}
		}
	}

	return (
		<View
			node={screen(state, save, { undo: canUndo, redo: canRedo })}
			send={send}
			surface={surface}
		/>
	)
}
