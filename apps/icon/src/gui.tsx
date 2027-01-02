import {
	CaptureUpdateAction,
	Excalidraw,
	exportToBlob,
	exportToSvg,
	hashElementsVersion,
	restore,
	serializeAsJSON,
	viewportCoordsToSceneCoords
} from '@excalidraw/excalidraw'
import '@excalidraw/excalidraw/index.css'
import type { OrderedExcalidrawElement } from '@excalidraw/excalidraw/element/types'
import type {
	AppState,
	BinaryFiles,
	ExcalidrawImperativeAPI,
	ExcalidrawInitialDataState,
	ExcalidrawProps
} from '@excalidraw/excalidraw/types'
import { type Client, createLocal } from '@justfiles/app'
import { defineReactGUI, type GUIProps, View } from '@justfiles/app/react'
import type { Surface } from '@justfiles/app/view'
import { createDraft } from '@justfiles/drawing'
import {
	Fragment,
	StrictMode,
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
	useSyncExternalStore
} from 'react'
import { flushSync } from 'react-dom'
import { DRAFT_PATH, type IconApp, type IconState } from './app.ts'
import {
	DEFAULT_ICON_CAMERA,
	DEFAULT_ICON_SETTINGS,
	ICON_SIZE,
	type IconCamera,
	type IconSettings,
	iconExportScale,
	iconSettingsOf,
	withIconSettings
} from './icon-document.ts'
import { fitIcon, focusIconCamera, iconFrame } from './icon-frame.ts'
import { iconFitViewportFactor, iconWindowLayout, resizeIconViewport } from './icon-viewport.ts'
import {
	IOS_GRID_CENTER,
	IOS_GRID_OFFSETS,
	IOS_GRID_RADII,
	IOS_GRID_SIZE,
	IOS_GRID_SQUIRCLE_PATH
} from './ios-grid.ts'
import { serializeIconSvg } from './svg-export.ts'
import { type IconMessage, screen, titleOf } from './view.ts'
import { DEFAULT_CANVAS_COLOR, iconWindow } from './window.ts'
import './gui.css'

const AUTOSAVE_MS = 800
const PREVIEW_MS = 140

const UI_OPTIONS: ExcalidrawProps['UIOptions'] = {
	canvasActions: {
		export: false,
		loadScene: false,
		saveToActiveFile: false
	}
}

const EMPTY_SCENE = JSON.stringify({
	type: 'excalidraw',
	version: 2,
	source: 'justfiles-icon',
	elements: [],
	appState: {},
	files: {},
	icon: DEFAULT_ICON_SETTINGS
})

type IconSceneData = ExcalidrawInitialDataState & { icon?: IconSettings }
type LiveScene = {
	elements: readonly OrderedExcalidrawElement[]
	appState: AppState
	files: BinaryFiles
	camera: IconCamera
}

function parseScene(json: string): IconSceneData | null {
	if (!json) return null
	try {
		const data = JSON.parse(json) as unknown
		return data && typeof data === 'object' ? (data as IconSceneData) : null
	} catch {
		return null
	}
}

function canvasColorOf(data: IconSceneData | null): string {
	const color = data?.appState?.viewBackgroundColor
	return typeof color === 'string' ? color : DEFAULT_CANVAS_COLOR
}

function sceneSig(
	elements: readonly OrderedExcalidrawElement[],
	appState: AppState,
	files: BinaryFiles
): string {
	return `${hashElementsVersion(elements)}:${appState.viewBackgroundColor}:${Object.keys(files).length}:${appState.scrollX}:${appState.scrollY}:${appState.zoom.value}`
}

function downloadBlob(blob: Blob, filename: string) {
	const url = URL.createObjectURL(blob)
	const anchor = document.createElement('a')
	anchor.href = url
	anchor.download = filename
	anchor.hidden = true
	document.body.appendChild(anchor)
	anchor.click()
	anchor.remove()
	setTimeout(() => URL.revokeObjectURL(url), 0)
}

// Apple's keyline grid, drawn over the output window at the size the window
// happens to be. It is a sibling of the canvas rather than a scene element, so
// it cannot be selected, moved, or exported, and `pointer-events: none` keeps
// every pointer event flowing through to Excalidraw underneath.
function IconGridOverlay() {
	return (
		<svg
			className="icon-grid-overlay"
			viewBox={`0 0 ${IOS_GRID_SIZE} ${IOS_GRID_SIZE}`}
			aria-hidden="true"
			focusable="false"
		>
			<g>
				{IOS_GRID_OFFSETS.map((offset) => (
					<Fragment key={offset}>
						<line x1={offset} y1={0} x2={offset} y2={IOS_GRID_SIZE} />
						<line x1={0} y1={offset} x2={IOS_GRID_SIZE} y2={offset} />
					</Fragment>
				))}
				<line x1={0} y1={0} x2={IOS_GRID_SIZE} y2={IOS_GRID_SIZE} />
				<line x1={0} y1={IOS_GRID_SIZE} x2={IOS_GRID_SIZE} y2={0} />
				{IOS_GRID_RADII.map((radius) => (
					<circle key={radius} cx={IOS_GRID_CENTER} cy={IOS_GRID_CENTER} r={radius} />
				))}
				<path className="icon-grid-squircle" d={IOS_GRID_SQUIRCLE_PATH} />
			</g>
		</svg>
	)
}

function SvgGraphic({ svg, label }: { svg: SVGSVGElement | null; label: string }) {
	const hostRef = useRef<HTMLDivElement>(null)
	useEffect(() => {
		const host = hostRef.current
		if (!host) return
		host.replaceChildren(svg ? svg.cloneNode(true) : document.createElement('span'))
	}, [svg])
	return <div className="icon-preview-graphic" ref={hostRef} role="img" aria-label={label} />
}

function PreviewGraphic({ svg, size }: { svg: SVGSVGElement | null; size: number }) {
	const displaySize = Math.min(size, 148)
	return (
		<div className="icon-preview-stage" style={{ width: displaySize, height: displaySize }}>
			<SvgGraphic svg={svg} label={`${size} pixel icon preview`} />
		</div>
	)
}

function Thumbnail({ json }: { json: string }) {
	const hostRef = useRef<HTMLSpanElement>(null)
	useEffect(() => {
		let alive = true
		void (async () => {
			const data = parseScene(json) ?? { elements: [], appState: {}, files: {} }
			const settings = iconSettingsOf(data)
			const scene = restore(data, null, null)
			const svg = await exportToSvg({
				elements: scene.elements,
				appState: {
					...scene.appState,
					exportBackground: settings.exportBackground,
					exportScale: iconExportScale(settings.camera)
				},
				files: scene.files,
				exportingFrame: iconFrame(settings.camera),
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
	return <span className="icon-thumb" ref={hostRef} />
}

interface IconCreatorProps {
	state: IconState
	actions: Client<IconApp>
	dialog: GUIProps<IconApp>['dialog']
}

function IconCreator({ state, actions, dialog }: IconCreatorProps) {
	const { openPath } = state
	const [initialData, setInitialData] = useState<IconSceneData | null>(null)
	const [docKey, setDocKey] = useState<string | null>(null)
	// A store rather than a reducer: saves and previews read the options in a later callback,
	// which must see a change made before the next render. It has no effects to clean up.
	const [local] = useState(() => createLocal(iconWindow))
	const view = useSyncExternalStore(local.subscribe, () => local.state)
	const { naming, saving, gallery } = view
	// The scene of each project in the gallery by path, for its thumbnail.
	const [scenes, setScenes] = useState<ReadonlyMap<string, string>>(new Map())
	const [previewSvg, setPreviewSvg] = useState<SVGSVGElement | null>(null)

	const apiRef = useRef<ExcalidrawImperativeAPI | null>(null)
	const editorHostRef = useRef<HTMLDivElement | null>(null)
	const outputFrameRef = useRef<HTMLDivElement | null>(null)
	const openPathRef = useRef(openPath) // the document asked for, which may still be loading
	const pathRef = useRef<string>(DRAFT_PATH)
	const dirtyRef = useRef(false)
	const sigRef = useRef<string | null>(null)
	const loadTokenRef = useRef(0)
	const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
	const previewTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
	const previewTokenRef = useRef(0)
	const latestSceneRef = useRef<LiveScene | null>(null)
	const cameraRef = useRef<IconCamera>(DEFAULT_ICON_CAMERA)
	const cameraReadyRef = useRef(false)

	const sceneJson = useCallback((): string => {
		const api = apiRef.current
		if (!api) return EMPTY_SCENE
		const { exportBackground, grid } = local.state
		return withIconSettings(
			serializeAsJSON(api.getSceneElements(), api.getAppState(), api.getFiles(), 'local'),
			{ exportBackground, grid, camera: cameraRef.current }
		)
	}, [local])

	const flush = useCallback(async () => {
		if (!dirtyRef.current || !apiRef.current) return
		dirtyRef.current = false
		await actions.save({ path: pathRef.current, json: sceneJson() })
	}, [actions, sceneJson])

	const scheduleSave = useCallback(() => {
		dirtyRef.current = true
		if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
		saveTimerRef.current = setTimeout(() => void flush(), AUTOSAVE_MS)
	}, [flush])

	const renderPreview = useCallback(async () => {
		const scene = latestSceneRef.current
		if (!scene) return
		const token = ++previewTokenRef.current
		try {
			const svg = await exportToSvg({
				elements: scene.elements,
				appState: {
					...scene.appState,
					exportBackground: local.state.exportBackground,
					exportEmbedScene: false,
					exportScale: iconExportScale(scene.camera)
				},
				files: scene.files,
				exportingFrame: iconFrame(scene.camera),
				skipInliningFonts: true
			})
			if (token !== previewTokenRef.current) return
			svg.removeAttribute('width')
			svg.removeAttribute('height')
			setPreviewSvg(svg)
			local.send({ type: 'previewed', problem: null })
		} catch (cause) {
			if (token !== previewTokenRef.current) return
			local.send({
				type: 'previewed',
				problem: cause instanceof Error ? cause.message : 'Preview failed'
			})
		}
	}, [local])

	const schedulePreview = useCallback(() => {
		if (previewTimerRef.current) clearTimeout(previewTimerRef.current)
		previewTimerRef.current = setTimeout(() => void renderPreview(), PREVIEW_MS)
	}, [renderPreview])

	const layoutOutputFrame = useCallback(() => {
		const host = editorHostRef.current
		const frame = outputFrameRef.current
		if (!host || !frame) return
		const layout = iconWindowLayout(host.clientWidth, host.clientHeight)
		frame.style.left = `${layout.left}px`
		frame.style.top = `${layout.top}px`
		frame.style.width = `${layout.size}px`
		frame.style.height = `${layout.size}px`
		frame.style.visibility = 'visible'
	}, [])

	const viewportFactor = useCallback((appState: AppState): number => {
		const frame = outputFrameRef.current
		if (!frame || appState.width < 1 || appState.height < 1) return 0.82
		const rect = frame.getBoundingClientRect()
		return Math.min(1, Math.max(0.05, rect.width / Math.min(appState.width, appState.height)))
	}, [])

	const cameraFromView = useCallback((appState: AppState): IconCamera => {
		const frame = outputFrameRef.current
		if (!frame) return cameraRef.current
		const rect = frame.getBoundingClientRect()
		if (rect.width < 1 || rect.height < 1) return cameraRef.current
		const topLeft = viewportCoordsToSceneCoords({ clientX: rect.left, clientY: rect.top }, appState)
		return {
			x: topLeft.x,
			y: topLeft.y,
			size: rect.width / appState.zoom.value
		}
	}, [])

	// Put a document on the canvas (a fresh remount), after saving what the last one still
	// holds. It is drawn at once, so pathRef always names the scene on the canvas.
	const show = useCallback(
		(target: string, json: string) => {
			if (pathRef.current !== target) void flush()
			const token = ++loadTokenRef.current
			const data = parseScene(json)
			const settings = iconSettingsOf(data)
			pathRef.current = target
			dirtyRef.current = false
			sigRef.current = null
			latestSceneRef.current = null
			cameraReadyRef.current = false
			cameraRef.current = settings.camera
			const { exportBackground, grid } = settings
			flushSync(() => {
				// The name asked for was for the last document.
				local.send({ type: 'cancelName' })
				local.send({
					type: 'loaded',
					options: { exportBackground, grid, canvasColor: canvasColorOf(data) }
				})
				setPreviewSvg(null)
				setInitialData(data)
				setDocKey(`${target}#${token}`)
			})
		},
		[flush, local]
	)

	const loadDoc = useCallback(
		async (path: string | null) => {
			openPathRef.current = path
			const target = path ?? DRAFT_PATH
			const token = ++loadTokenRef.current
			const { json } = await actions.readScene({ path: target })
			if (loadTokenRef.current === token) show(target, json)
		},
		[actions, show]
	)

	useEffect(() => {
		void loadDoc(openPath)
	}, [openPath, loadDoc])

	// Closing drops a pending load or answer. Excalidraw empties its scene as it unmounts, so
	// the last edits are saved before that, in a layout effect.
	useLayoutEffect(
		() => () => {
			loadTokenRef.current++
			void flush()
		},
		[flush]
	)

	const handleChange = useCallback(
		(elements: readonly OrderedExcalidrawElement[], appState: AppState, files: BinaryFiles) => {
			local.send({ type: 'canvasColor', value: appState.viewBackgroundColor })
			const camera = cameraReadyRef.current ? cameraFromView(appState) : cameraRef.current
			cameraRef.current = camera
			latestSceneRef.current = { elements, appState, files, camera }
			const sig = sceneSig(elements, appState, files)
			if (sigRef.current === null) {
				sigRef.current = sig
				schedulePreview()
				return
			}
			if (sig === sigRef.current) return
			sigRef.current = sig
			scheduleSave()
			schedulePreview()
		},
		[cameraFromView, local, schedulePreview, scheduleSave]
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
						body: 'A new icon replaces it. Save the draft under a name to keep it.',
						confirmLabel: 'Discard',
						destructive: true
					})
					.catch(() => false),
			clear(shown) {
				local.send({ type: 'gallery', projects: null })
				if (shown) show(DRAFT_PATH, EMPTY_SCENE)
			},
			saving: (value) => local.send({ type: 'saving', value }),
			saved: () => local.send({ type: 'cancelName' })
		})
	})

	const onSave = useCallback(async () => {
		await flush()
		if (openPathRef.current === null) local.send({ type: 'name', value: '' })
	}, [flush, local])

	const browse = useCallback(async () => {
		await flush()
		const projects = await actions.list({})
		const read = await Promise.all(projects.map(({ path }) => actions.readScene({ path })))
		setScenes(new Map(read.map(({ path, json }) => [path, json])))
		local.send({ type: 'gallery', projects })
	}, [flush, actions, local])

	const openIcon = useCallback(
		async (path: string) => {
			local.send({ type: 'gallery', projects: null })
			await actions.open({ path })
		},
		[actions, local]
	)

	const exportIcon = useCallback(
		async (format: 'png' | 'svg') => {
			const api = apiRef.current
			if (!api || local.state.exporting) return
			local.send({ type: 'exporting' })
			let problem: string | undefined
			try {
				cameraRef.current = cameraFromView(api.getAppState())
				await flush()
				const elements = api.getSceneElements()
				const files = api.getFiles()
				const camera = cameraRef.current
				const appState = {
					...api.getAppState(),
					exportBackground: local.state.exportBackground,
					exportEmbedScene: false,
					exportScale: iconExportScale(camera)
				}
				const basename = pathRef.current === DRAFT_PATH ? 'untitled_icon' : titleOf(pathRef.current)
				const exportTitle =
					pathRef.current === DRAFT_PATH ? 'Untitled icon' : titleOf(pathRef.current)
				if (format === 'png') {
					const blob = await exportToBlob({
						elements,
						appState,
						files,
						exportingFrame: iconFrame(camera),
						getDimensions: () => ({
							width: ICON_SIZE,
							height: ICON_SIZE,
							scale: iconExportScale(camera)
						}),
						mimeType: 'image/png'
					})
					downloadBlob(blob, `${basename}.png`)
				} else {
					const svg = await exportToSvg({
						elements,
						appState,
						files,
						exportingFrame: iconFrame(camera)
					})
					downloadBlob(
						new Blob([serializeIconSvg(svg.outerHTML, exportTitle)], {
							type: 'image/svg+xml'
						}),
						`${basename}.svg`
					)
				}
			} catch (cause) {
				problem = cause instanceof Error ? cause.message : 'Export failed'
			}
			local.send({ type: 'exported', problem })
		},
		[cameraFromView, flush, local]
	)

	useEffect(() => {
		const onHide = () => void flush()
		window.addEventListener('pagehide', onHide)
		document.addEventListener('visibilitychange', onHide)
		return () => {
			window.removeEventListener('pagehide', onHide)
			document.removeEventListener('visibilitychange', onHide)
		}
	}, [flush])

	const alignCanvas = useCallback(() => {
		const api = apiRef.current
		api?.refresh()
		const layer = editorHostRef.current?.querySelector<HTMLElement>('.SVGLayer')
		if (layer) {
			layer.style.transform = 'none'
			const { left, top } = layer.getBoundingClientRect()
			if (left || top) layer.style.transform = `translate(${-left}px, ${-top}px)`
		}
		layoutOutputFrame()
	}, [layoutOutputFrame])

	useEffect(() => {
		const host = editorHostRef.current
		if (!host) return
		let raf = 0
		const schedule = () => {
			cancelAnimationFrame(raf)
			raf = requestAnimationFrame(() => {
				alignCanvas()
				const api = apiRef.current
				if (api && cameraReadyRef.current) {
					const appState = api.getAppState()
					const hostRect = host.getBoundingClientRect()
					const resized = resizeIconViewport({
						width: host.clientWidth,
						height: host.clientHeight,
						hostLeft: hostRect.left,
						hostTop: hostRect.top,
						offsetLeft: appState.offsetLeft,
						offsetTop: appState.offsetTop,
						scrollX: appState.scrollX,
						scrollY: appState.scrollY,
						zoom: appState.zoom.value
					})
					cameraRef.current = resized.camera
					latestSceneRef.current = {
						elements: api.getSceneElements(),
						appState,
						files: api.getFiles(),
						camera: resized.camera
					}
					scheduleSave()
					schedulePreview()
				}
			})
		}
		const ro = new ResizeObserver(schedule)
		ro.observe(host)
		window.addEventListener('resize', schedule)
		return () => {
			cancelAnimationFrame(raf)
			ro.disconnect()
			window.removeEventListener('resize', schedule)
		}
	}, [alignCanvas, schedulePreview, scheduleSave])

	useEffect(
		() => () => {
			if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
			if (previewTimerRef.current) clearTimeout(previewTimerRef.current)
			previewTokenRef.current++
		},
		[]
	)

	useEffect(() => {
		document.title = openPath ? `${titleOf(openPath)} — Icon` : 'Untitled — Icon'
	}, [openPath])

	const initializeApi = useCallback(
		(api: ExcalidrawImperativeAPI) => {
			apiRef.current = api
			requestAnimationFrame(() => {
				alignCanvas()
				focusIconCamera(api, cameraRef.current, viewportFactor(api.getAppState()))
				requestAnimationFrame(() => {
					cameraReadyRef.current = true
					const appState = api.getAppState()
					const camera = cameraFromView(appState)
					cameraRef.current = camera
					latestSceneRef.current = {
						elements: api.getSceneElements(),
						appState,
						files: api.getFiles(),
						camera
					}
					sigRef.current = sceneSig(
						latestSceneRef.current.elements,
						appState,
						latestSceneRef.current.files
					)
					schedulePreview()
				})
			})
		},
		[alignCanvas, cameraFromView, schedulePreview, viewportFactor]
	)

	const draftError = (error: unknown) =>
		dialog
			.alert({
				title: 'Could not update the draft',
				body: error instanceof Error ? error.message : String(error)
			})
			.catch(() => {})

	const send = (message: IconMessage) => {
		switch (message.type) {
			case 'new':
				return void draft.discard().catch(draftError)
			case 'browse':
				return void browse()
			case 'open':
				return void openIcon(message.path)
			case 'save':
				return void onSave()
			case 'submitName':
				return void draft.promote(naming ?? '').catch(draftError)
			case 'export':
				return void exportIcon(message.format)
			case 'fit': {
				const api = apiRef.current
				if (api) fitIcon(api, iconFitViewportFactor(viewportFactor(api.getAppState())))
				return
			}
			case 'canvasColor': {
				const api = apiRef.current
				if (!api) return
				local.send(message)
				api.updateScene({
					appState: { viewBackgroundColor: message.value },
					captureUpdate: CaptureUpdateAction.IMMEDIATELY
				})
				return
			}
			// The grid never reaches the export, so it only needs saving.
			case 'grid':
			case 'exportBackground':
				local.send(message)
				scheduleSave()
				if (message.type === 'exportBackground') schedulePreview()
				return
			default:
				local.send(message)
		}
	}

	const surface = ({ name, id = '' }: Surface) => {
		if (name === 'thumbnail') return <Thumbnail json={scenes.get(id) ?? ''} />
		if (name === 'preview-graphic') return <PreviewGraphic svg={previewSvg} size={Number(id)} />
		if (name !== 'canvas') return
		return (
			<div
				className="icon-editor"
				ref={editorHostRef}
				inert={saving || gallery !== null}
				onPointerEnter={alignCanvas}
			>
				{docKey ? (
					<Excalidraw
						key={docKey}
						excalidrawAPI={initializeApi}
						initialData={initialData}
						onChange={handleChange}
						UIOptions={UI_OPTIONS}
					/>
				) : null}
				<div className="icon-output-frame" ref={outputFrameRef} aria-hidden="true">
					{view.grid ? <IconGridOverlay /> : null}
					<span>
						{ICON_SIZE} × {ICON_SIZE}
					</span>
				</div>
			</div>
		)
	}

	return <View node={screen(state, view)} send={send} surface={surface} />
}

const INITIAL: IconState = { openPath: null, error: null }

export const gui = defineReactGUI<IconApp>(({ state, client, dialog }) => (
	<StrictMode>
		<IconCreator state={state ?? INITIAL} actions={client} dialog={dialog} />
	</StrictMode>
))
