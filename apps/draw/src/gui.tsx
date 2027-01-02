import {
	Excalidraw,
	exportToSvg,
	hashElementsVersion,
	restore,
	serializeAsJSON
} from '@excalidraw/excalidraw'
import '@excalidraw/excalidraw/index.css'
import type { Client } from '@justfiles/app'
import { defineReactGUI, type GUIProps, View } from '@justfiles/app/react'
import type { Surface } from '@justfiles/app/view'
import { createDraft } from '@justfiles/drawing'
import {
	StrictMode,
	useCallback,
	useEffect,
	useLayoutEffect,
	useReducer,
	useRef,
	useState
} from 'react'
import { flushSync } from 'react-dom'
import { DRAFT_PATH, type DrawApp, type DrawState } from './app.ts'
import './gui.css'
import { orderFrames, type PresentAPI, Presentation } from './present.tsx'
import { type DrawMessage, screen, titleOf } from './view.ts'
import { type DrawWindow, drawWindow, type WindowMessage } from './window.ts'

const AUTOSAVE_MS = 800

// A blank scene, written to the draft on "New" so an empty draft survives reload.
const EMPTY_SCENE = JSON.stringify({
	type: 'excalidraw',
	version: 2,
	source: 'justfiles-draw',
	elements: [],
	appState: {},
	files: {}
})

// A cheap fingerprint of the persisted scene. serializeAsJSON writes elements,
// the canvas background, and embedded files — so the dirty check must react to
// all three, not elements alone. Ephemeral appState (scroll/zoom/selection) is
// deliberately excluded so panning or zooming never marks the canvas dirty.
function sceneSig(
	elements: readonly unknown[],
	appState: Record<string, unknown> | undefined,
	files: Record<string, unknown> | undefined
): string {
	const bg = typeof appState?.viewBackgroundColor === 'string' ? appState.viewBackgroundColor : ''
	return `${hashElementsVersion(elements as never)}:${bg}:${Object.keys(files ?? {}).length}`
}

// The minimal slice of Excalidraw's imperative API we touch. `refresh()` re-reads
// the container's DOM rect (offsetLeft/offsetTop) — Excalidraw derives
// pointer→scene coords from those, so they must be refreshed after any resize.
interface ExcalidrawAPI extends PresentAPI {
	getFiles: () => Record<string, unknown>
}

type SceneData = {
	elements?: unknown[]
	appState?: Record<string, unknown>
	files?: unknown
} | null

function parseScene(json: string): SceneData {
	if (!json) return null
	try {
		const data = JSON.parse(json) as SceneData
		return data && typeof data === 'object' ? data : null
	} catch {
		return null
	}
}

// One gallery tile's preview: render the scene to an SVG (headless — no editor
// instance) and drop it into the host element. Naive by design: every tile exports
// on mount, no caching.
function Thumbnail({ json }: { json: string }) {
	const hostRef = useRef<HTMLSpanElement>(null)
	useEffect(() => {
		let alive = true
		void (async () => {
			const data = parseScene(json) ?? { elements: [], appState: {}, files: {} }
			const scene = restore(data as never, null, null)
			const svg = await exportToSvg({
				elements: scene.elements,
				appState: scene.appState,
				files: scene.files,
				maxWidthOrHeight: 320,
				exportPadding: 6,
				skipInliningFonts: true
			})
			if (!alive || !hostRef.current) return
			svg.removeAttribute('width')
			svg.removeAttribute('height')
			hostRef.current.replaceChildren(svg)
		})()
		return () => {
			alive = false
		}
	}, [json])
	return <span className="draw-thumb" ref={hostRef} />
}

const reduce = (state: DrawWindow, message: WindowMessage) =>
	drawWindow.update(state, message).state

interface DrawProps {
	state: DrawState
	actions: Client<DrawApp>
	dialog: GUIProps<DrawApp>['dialog']
}

function Draw({ state, actions, dialog }: DrawProps) {
	const { openPath } = state

	// Excalidraw reads `initialData` once per mount, so switching documents bumps
	// `docKey` to force a clean remount with the new scene.
	const [initialData, setInitialData] = useState<SceneData>(null)
	const [docKey, setDocKey] = useState<string | null>(null)

	const [view, dispatch] = useReducer(reduce, drawWindow.init)
	const { naming, saving, gallery, deck } = view
	// The scene of each drawing in the gallery by path, for its thumbnail.
	const [scenes, setScenes] = useState<ReadonlyMap<string, string>>(new Map())

	const apiRef = useRef<ExcalidrawAPI | null>(null)
	const canvasHostRef = useRef<HTMLDivElement | null>(null)
	const openPathRef = useRef(openPath) // the document asked for, which may still be loading
	const pathRef = useRef<string>(DRAFT_PATH) // file the canvas autosaves to
	const dirtyRef = useRef(false)
	// Signature of the last loaded/saved scene, or null right after a (re)load — the
	// fresh mount's first onChange re-establishes the baseline instead of dirtying.
	const sigRef = useRef<string | null>(null)
	const loadTokenRef = useRef(0)
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

	const sceneJson = useCallback((): string => {
		const api = apiRef.current
		if (!api) return EMPTY_SCENE
		return serializeAsJSON(
			api.getSceneElements() as never,
			api.getAppState() as never,
			api.getFiles() as never,
			'local'
		)
	}, [])

	// Persist the dirty canvas to its file. Correctness comes from flush-if-dirty
	// on every transition (switch, New, hide); the debounce is only a perf win.
	const flush = useCallback(async () => {
		if (!dirtyRef.current || !apiRef.current) return
		dirtyRef.current = false
		await actions.save({ path: pathRef.current, json: sceneJson() })
	}, [actions, sceneJson])

	// Put a document on the canvas (a fresh remount), after saving what the last one
	// still holds. It is drawn at once, so pathRef always names the scene on the canvas.
	const show = useCallback(
		(target: string, json: string) => {
			if (pathRef.current !== target) void flush()
			const token = ++loadTokenRef.current
			pathRef.current = target
			dirtyRef.current = false
			// Drop the baseline; the fresh mount's first onChange re-establishes it, so
			// that mount-time change (same scene) doesn't immediately mark it dirty.
			sigRef.current = null
			flushSync(() => {
				// The name asked for was for the last document.
				dispatch({ type: 'cancelName' })
				setInitialData(parseScene(json))
				setDocKey(`${target}#${token}`)
			})
		},
		[flush]
	)

	// Load a document's scene into the canvas. A token drops stale reads if the
	// user switches documents mid-flight.
	const loadDoc = useCallback(
		async (path: string | null) => {
			openPathRef.current = path
			const target = path ?? DRAFT_PATH
			// A (re)load remounts Excalidraw, so a running presentation would be left
			// holding a dead API handle and the old document's slides — leave it first.
			dispatch({ type: 'exit' })
			const token = ++loadTokenRef.current
			const { json } = await actions.readScene({ path: target })
			if (loadTokenRef.current === token) show(target, json)
		},
		[actions, show]
	)

	// The single load driver: launch and agent/GUI open/newDraft (openPath changes).
	// The draft is durable: it autosaves like app-notes' body and is NOT wiped on
	// boot, so an unsaved sketch survives a reload or an iframe remount (frieren
	// recreates app frames on reload/detach). New is the only thing that clears it.
	useEffect(() => {
		void loadDoc(openPath)
	}, [openPath, loadDoc])

	// Closing drops a pending load or answer. Excalidraw empties its scene as it
	// unmounts, so the last edits are saved before that, in a layout effect.
	useLayoutEffect(
		() => () => {
			loadTokenRef.current++
			void flush()
		},
		[flush]
	)

	// Excalidraw fires onChange constantly (selection, scroll, zoom). Gate autosave
	// on a real change to the persisted scene (elements, background, or files),
	// then debounce.
	const handleChange = useCallback(
		(
			elements: readonly unknown[],
			appState: Record<string, unknown> | undefined,
			files: Record<string, unknown> | undefined
		) => {
			const sig = sceneSig(elements, appState, files)
			// First onChange after a (re)load establishes the baseline silently.
			if (sigRef.current === null) {
				sigRef.current = sig
				return
			}
			if (sig === sigRef.current) return
			sigRef.current = sig
			dirtyRef.current = true
			if (timerRef.current) clearTimeout(timerRef.current)
			timerRef.current = setTimeout(() => void flush(), AUTOSAVE_MS)
		},
		[flush]
	)

	// New and the name prompt, which work on the draft in several steps.
	const [draft] = useState(() => {
		const scene = () =>
			apiRef.current && openPathRef.current === null && pathRef.current === DRAFT_PATH
				? sceneJson()
				: null
		return createDraft({ path: DRAFT_PATH, empty: EMPTY_SCENE }, actions, {
			load: () => loadTokenRef.current,
			flush,
			scene,
			confirm: () =>
				dialog
					.confirm({
						title: 'Discard the unsaved draft?',
						body: 'A new drawing replaces it. Save the draft under a name to keep it.',
						confirmLabel: 'Discard',
						destructive: true
					})
					.catch(() => false),
			clear(shown) {
				dispatch({ type: 'gallery', drawings: null })
				if (shown) show(DRAFT_PATH, EMPTY_SCENE)
			},
			saving: (value) => dispatch({ type: 'saving', value }),
			saved: () => dispatch({ type: 'cancelName' })
		})
	})

	// Frames are the slides, so a scene without frames has nothing to present.
	const onPresent = useCallback(async () => {
		await flush()
		const api = apiRef.current
		if (!api) return
		const slides = orderFrames(api.getSceneElements()).length
		if (slides === 0) {
			void dialog
				.alert({ title: 'Frame each slide first', body: 'Use the Frame tool (F).' })
				.catch(() => {})
			return
		}
		dispatch({ type: 'present', slides })
	}, [flush, dialog])

	const onSave = useCallback(async () => {
		await flush()
		// Save only prompts for a draft; a named drawing autosaves continuously.
		if (openPathRef.current === null) dispatch({ type: 'name', value: '' })
	}, [flush])

	// Opening the gallery flushes the canvas, lists every saved drawing and reads
	// each scene up front so its thumbnail can render.
	const browse = useCallback(async () => {
		await flush()
		const drawings = await actions.list({})
		const read = await Promise.all(drawings.map(({ path }) => actions.readScene({ path })))
		setScenes(new Map(read.map(({ path, json }) => [path, json])))
		dispatch({ type: 'gallery', drawings })
	}, [flush, actions])

	// Open a drawing picked from the gallery: leave the gallery and let the openPath
	// change drive the load. The one already open is still on the canvas.
	const openDrawing = useCallback(
		async (path: string) => {
			dispatch({ type: 'gallery', drawings: null })
			await actions.open({ path })
		},
		[actions]
	)

	// Best-effort flush as the window hides (a webview can tear down mid-debounce).
	useEffect(() => {
		const onHide = () => void flush()
		window.addEventListener('pagehide', onHide)
		document.addEventListener('visibilitychange', onHide)
		return () => {
			window.removeEventListener('pagehide', onHide)
			document.removeEventListener('visibilitychange', onHide)
		}
	}, [flush])

	// Realign Excalidraw's coordinate mapping with the viewport.
	//
	// Two independent fixes, both needed because the host mounts every app into a
	// `contain: paint` box (apps/frieren host), which (a) makes Excalidraw read
	// stale DOM offsets after a resize/move and (b) turns that box into the
	// containing block for `position: fixed` — so Excalidraw's `.SVGLayer` (the
	// laser trail + eraser cursor), which is `fixed` and draws in *viewport*
	// coordinates, gets anchored to the window's top-left instead of the viewport.
	//
	//  1. refresh(): re-reads offsetLeft/offsetTop so pointer→scene (pencil, hit
	//     testing) is correct.
	//  2. Counter-translate `.SVGLayer` so its origin sits back at the true viewport
	//     origin, cancelling the containing block's on-screen offset. `contain`
	//     still clips the layer to the window, so trails stay confined.
	const alignCanvas = useCallback(() => {
		apiRef.current?.refresh()
		const layer = canvasHostRef.current?.querySelector<HTMLElement>('.SVGLayer')
		if (!layer) return
		layer.style.transform = 'none'
		const { left, top } = layer.getBoundingClientRect()
		if (left || top) layer.style.transform = `translate(${-left}px, ${-top}px)`
	}, [])

	// Drive alignment on the events that move/resize the canvas: a resize (via
	// ResizeObserver, one frame later so layout has settled) and pointer entry
	// (covers a window drag — which fires no resize event — since a stroke always
	// starts by moving the cursor into the canvas).
	useEffect(() => {
		const host = canvasHostRef.current
		if (!host) return
		let raf = 0
		const schedule = () => {
			cancelAnimationFrame(raf)
			raf = requestAnimationFrame(alignCanvas)
		}
		const ro = new ResizeObserver(schedule)
		ro.observe(host)
		window.addEventListener('resize', schedule)
		return () => {
			cancelAnimationFrame(raf)
			ro.disconnect()
			window.removeEventListener('resize', schedule)
		}
	}, [alignCanvas])

	useEffect(() => {
		document.title = openPath ? titleOf(openPath) : 'Untitled — Draw'
	}, [openPath])

	const draftError = (error: unknown) =>
		dialog
			.alert({
				title: 'Could not update the draft',
				body: error instanceof Error ? error.message : String(error)
			})
			.catch(() => {})

	const send = (message: DrawMessage) => {
		switch (message.type) {
			case 'new':
				return void draft.discard().catch(draftError)
			case 'browse':
				return void browse()
			case 'open':
				return void openDrawing(message.path)
			case 'startPresenting':
				return void onPresent()
			case 'save':
				return void onSave()
			case 'submitName':
				return void draft.promote(naming ?? '').catch(draftError)
			default:
				dispatch(message)
		}
	}

	const surface = ({ name, id = '' }: Surface) => {
		if (name === 'thumbnail') return <Thumbnail json={scenes.get(id) ?? ''} />
		if (name !== 'canvas') return
		return (
			<div
				className="draw-canvas"
				ref={canvasHostRef}
				inert={saving || gallery !== null}
				onPointerEnter={alignCanvas}
			>
				{docKey ? (
					<Excalidraw
						key={docKey}
						excalidrawAPI={(api: unknown) => {
							apiRef.current = api as ExcalidrawAPI
						}}
						initialData={initialData as never}
						onChange={(elements: readonly unknown[], appState: unknown, files: unknown) =>
							handleChange(
								elements,
								appState as Record<string, unknown>,
								files as Record<string, unknown>
							)
						}
					/>
				) : null}
				{deck && apiRef.current ? (
					<Presentation
						api={apiRef.current}
						host={canvasHostRef.current}
						slide={deck.slide}
						send={dispatch}
					/>
				) : null}
			</div>
		)
	}

	return <View node={screen(state, view)} send={send} surface={surface} />
}

const INITIAL: DrawState = { openPath: null, error: null }

export const gui = defineReactGUI<DrawApp>(({ state, client, dialog }) => (
	<StrictMode>
		<Draw state={state ?? INITIAL} actions={client} dialog={dialog} />
	</StrictMode>
))
