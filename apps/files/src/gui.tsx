import type { Client } from '@justfiles/app'
import { defineGUI } from '@justfiles/app/browser'
import { View } from '@justfiles/app/react'
import type { Surface } from '@justfiles/app/view'
import type { ContextMenuItem, FileTreeBatchOperation } from '@pierre/trees'
import { FileTree as PierreFileTree, useFileTree } from '@pierre/trees/react'
import {
	type CSSProperties,
	type KeyboardEvent,
	StrictMode,
	useCallback,
	useEffect,
	useReducer,
	useRef,
	useState
} from 'react'
import { createRoot } from 'react-dom/client'
import {
	type DirectoryResult,
	type FilesApp,
	type FilesState,
	initialState,
	isUserFacing
} from './app.ts'
import { diffChildren, expandedDirectories, isDirectory, type TreeEntry } from './tree.ts'
import { basename, itemMenu, screen, type Tree } from './view.ts'
import {
	errorText,
	openPreview,
	type Preview,
	type RemovalMessage,
	removal,
	type Sidebar,
	type SidebarMessage,
	sidebar,
	visiblePath
} from './window.ts'
// Plain side-effect CSS import. `vite dev` injects it; the production build folds
// it into gui.js as a runtime <style> (see the kernel-host-css plugin in
// packages/app/vite.ts), so the bundle stays self-contained in every host.
import './gui.css'

const stateOrInitial = (value: unknown): FilesState => {
	if (!value || typeof value !== 'object') return initialState
	const state = value as Partial<FilesState>
	return {
		currentViewing: typeof state.currentViewing === 'string' ? state.currentViewing : null,
		revision: typeof state.revision === 'number' ? state.revision : 0,
		treeRevision: typeof state.treeRevision === 'number' ? state.treeRevision : 0,
		showHidden: state.showHidden === true
	}
}

export const gui = defineGUI<FilesApp>({
	mount(element, initial, { client }) {
		const root = createRoot(element)
		const preview = openPreview(client)
		let state = initialState
		const render = () =>
			root.render(
				<StrictMode>
					<Files state={state} preview={preview.state} client={client} />
				</StrictMode>
			)
		const update = (next: unknown) => {
			state = stateOrInitial(next)
			preview.send({ type: 'show', path: visiblePath(state), revision: state.revision })
			render()
		}
		preview.subscribe(render)
		update(initial)
		return {
			update,
			unmount() {
				preview.dispose()
				root.unmount()
			}
		}
	}
})

function Files({
	state,
	preview,
	client
}: {
	state: FilesState
	preview: Preview
	client: Client<FilesApp>
}) {
	const { showHidden } = state
	const { path, page } = preview
	const { model, tree } = useTree(client, state.treeRevision, showHidden, path)
	const [side, resize] = useReducer(
		(current: Sidebar, message: SidebarMessage) => sidebar.update(current, message).state,
		sidebar.init
	)

	// ⌘⇧. (Ctrl⇧. off-mac) toggles "show all files", exactly like macOS Finder's
	// hidden-files shortcut. Scoped to the app root (not `window`) so it never
	// clobbers another focused window's keys in a shared-document host, and so it
	// only fires while Files has focus. Shift rewrites '.' to '>' on most layouts,
	// so match the physical key via `code` and tolerate both `key` values.
	const onRootKey = (e: KeyboardEvent) => {
		if (e.defaultPrevented) return
		if (
			(e.metaKey || e.ctrlKey) &&
			e.shiftKey &&
			(e.code === 'Period' || e.key === '.' || e.key === '>')
		) {
			e.preventDefault()
			void client.toggleHidden({})
		}
	}

	const surface = ({ name }: Surface) => {
		if (name === 'tree')
			return (
				<PierreFileTree
					model={model}
					className="files-tree"
					renderContextMenu={(item, context) => (
						// Another item starts unconfirmed, and so does this one once its menu has closed.
						<ItemMenu
							key={item.path}
							item={item}
							remove={(path) => {
								void client.remove({ path })
								context.close()
							}}
						/>
					)}
				/>
			)
		if (name === 'resizer') return <Resizer dragging={side.drag !== null} send={resize} />
		if (name === 'image' && path && page && 'dataUrl' in page && page.dataUrl)
			return <img className="files-image" src={page.dataUrl} alt={basename(path)} />
	}

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: the root only relays the app's ⌘⇧. shortcut from its focusable children; tabIndex -1 keeps it out of the tab order.
		<div
			className="files"
			style={{ '--sidebar-width': `${side.width}px` } as CSSProperties}
			onKeyDown={onRootKey}
			tabIndex={-1}
		>
			<View node={screen(preview, tree, showHidden)} send={() => {}} surface={surface} />
		</div>
	)
}

// Pointer capture keeps the drag alive even when the cursor outruns the thin handle. Losing
// it ends the drag, whether the button came up or the browser took the pointer away.
function Resizer({
	dragging,
	send
}: {
	dragging: boolean
	send: (message: SidebarMessage) => void
}) {
	return (
		<button
			type="button"
			className={dragging ? 'files-resizer dragging' : 'files-resizer'}
			aria-label="Resize sidebar"
			onPointerDown={(e) => {
				send({ type: 'grab', x: e.clientX })
				e.currentTarget.setPointerCapture(e.pointerId)
			}}
			onPointerMove={(e) => {
				if (e.currentTarget.hasPointerCapture(e.pointerId)) send({ type: 'drag', x: e.clientX })
			}}
			onLostPointerCapture={() => send({ type: 'drop' })}
			onKeyDown={(e) => {
				if (e.key === 'ArrowLeft') send({ type: 'nudge', by: -16 })
				else if (e.key === 'ArrowRight') send({ type: 'nudge', by: 16 })
			}}
		/>
	)
}

// `@pierre/trees` slots the menu into a cursor-anchored, fixed-position element, so the box
// floats out from that origin. `ds-menu` is the menu box of the platform sheet.
function ItemMenu({ item, remove }: { item: ContextMenuItem; remove: (path: string) => void }) {
	const [armed, setArmed] = useState(removal.init)
	const send = (message: RemovalMessage) => {
		const step = removal.update(armed, message)
		setArmed(step.state)
		if (step.output !== undefined) remove(step.output)
	}
	return (
		<div className="ds-menu" style={{ position: 'absolute', top: 0, left: 0 }}>
			<View node={itemMenu({ path: volumePath(item.path), kind: item.kind }, armed)} send={send} />
		</div>
	)
}

// The volume reports absolute paths (`/src/app.ts`); `@pierre/trees` treats a
// leading slash as an empty first segment, so feed it slash-stripped paths and
// re-add the slash when a selection comes back.
const stripSlash = (path: string) => path.replace(/^\/+/, '')

type FileTreeModel = ReturnType<typeof useFileTree>['model']

function volumePath(path: string): string {
	return `/${path}`.replace(/\/+$/, '') || '/'
}

function parentDirectory(path: string): string {
	const cut = path.lastIndexOf('/')
	return cut <= 0 ? '/' : path.slice(0, cut)
}

function shownEntries(
	parent: string,
	entries: readonly TreeEntry[],
	showHidden: boolean
): TreeEntry[] {
	return entries.filter((entry) => {
		if (entry.type === 2) return false
		if (parent !== '/' || showHidden) return true
		return isUserFacing(`/${entry.name}`)
	})
}

// Keeps Pierre's tree in step with the folders it shows, reading one layer at a time.
function useTree(
	client: Client<FilesApp>,
	revision: number,
	showHidden: boolean,
	selectedPath: string | null
): { model: FileTreeModel; tree: Tree } {
	const latest = useRef({ showHidden, selectedPath })
	latest.current = { showHidden, selectedPath }
	const modelRef = useRef<FileTreeModel | null>(null)

	const { model } = useFileTree({
		paths: [],
		flattenEmptyDirectories: true,
		initialExpansion: 'closed',
		itemHeight: 24,
		density: 0.85,
		onSelectionChange: (selected) => {
			const path = selected.find(
				(candidate) => modelRef.current?.getItem(candidate)?.isDirectory() === false
			)
			if (path) void client.setView({ path: volumePath(path) })
		}
	})
	modelRef.current = model

	const snapshots = useRef(new Map<string, TreeEntry[]>())
	const shown = useRef(new Map<string, TreeEntry[]>())
	const expanded = useRef(new Set<string>())
	const tokens = useRef(new Map<string, number>())
	const alive = useRef(true)
	const load = useRef<(paths: string[]) => Promise<void>>(async () => {})
	const [count, setCount] = useState<number | null>(null)
	const [error, setError] = useState<string | null>(null)

	const selectCurrent = useCallback(() => {
		const path = latest.current.selectedPath
		if (!path) return
		const item = model.getItem(stripSlash(path))
		if (!item || item.isDirectory()) return
		const selected = model.getSelectedPaths()
		if (selected.length === 1 && selected[0] === item.getPath()) return
		for (const selectedPath of selected) model.getItem(selectedPath)?.deselect()
		item.select()
	}, [model])

	load.current = async (requested) => {
		const paths = [...new Set(requested)]
		const requestTokens = new Map<string, number>()
		for (const path of paths) {
			const token = (tokens.current.get(path) ?? 0) + 1
			tokens.current.set(path, token)
			requestTokens.set(path, token)
		}

		let results: DirectoryResult[]
		try {
			results = await client.listDirectories({ paths })
		} catch (error) {
			if (alive.current) setError(errorText(error))
			return
		}
		if (!alive.current) return

		const operations: FileTreeBatchOperation[] = []
		const removedDirectories: string[] = []
		const errors: string[] = []
		results.sort((left, right) => left.path.split('/').length - right.path.split('/').length)

		for (const result of results) {
			if (tokens.current.get(result.path) !== requestTokens.get(result.path)) continue
			const directoryPath = result.path === '/' ? '' : `${stripSlash(result.path)}/`
			if (removedDirectories.some((path) => directoryPath.startsWith(path))) continue

			if (!('entries' in result)) {
				errors.push(result.error)
				if (
					result.error.includes('ENOENT') &&
					latest.current.selectedPath &&
					(latest.current.selectedPath === result.path ||
						latest.current.selectedPath.startsWith(`${result.path}/`))
				)
					void client.clear({})
				if (result.path === '/') setCount((current) => current ?? 0)
				continue
			}

			const entries = result.entries.filter((entry) => entry.type !== 2)
			const next = shownEntries(result.path, entries, latest.current.showHidden)
			const changes = diffChildren(result.path, shown.current.get(result.path) ?? [], next)
			for (const change of changes) {
				operations.push(change)
				if (change.type === 'remove' && change.recursive) removedDirectories.push(change.path)
			}
			snapshots.current.set(result.path, entries)
			shown.current.set(result.path, next)

			const selected = latest.current.selectedPath
			const moved = changes.find(
				(change) => change.type === 'move' && volumePath(change.from) === selected
			)
			if (moved?.type === 'move') void client.setView({ path: volumePath(moved.to) })
			else if (
				selected &&
				changes.some(
					(change) =>
						change.type === 'remove' &&
						change.recursive &&
						selected.startsWith(`${volumePath(change.path)}/`)
				)
			)
				void client.clear({})
			else if (
				selected &&
				parentDirectory(selected) === result.path &&
				!entries.some((entry) => entry.name === basename(selected))
			)
				void client.clear({})

			if (result.path === '/') setCount(next.length)
		}

		for (const path of removedDirectories) {
			const directory = volumePath(path)
			for (const loadedPath of shown.current.keys())
				if (loadedPath === directory || loadedPath.startsWith(`${directory}/`))
					shown.current.delete(loadedPath)
		}
		if (operations.length > 0) model.batch(operations)
		selectCurrent()
		setError(errors[0] ?? null)
	}

	useEffect(() => {
		alive.current = true
		return () => {
			alive.current = false
		}
	}, [])

	useEffect(
		() =>
			model.subscribe(() => {
				const next = expandedDirectories(model)
				const opened = [...next].filter((path) => !expanded.current.has(path))
				expanded.current = next
				const roots = opened.filter(
					(path) => !opened.some((parent) => parent !== path && path.startsWith(parent))
				)
				if (roots.length === 0) return
				queueMicrotask(() => {
					if (!alive.current) return
					const stillOpen = roots.filter((path) => {
						const item = model.getItem(path)
						return isDirectory(item) && item.isExpanded()
					})
					const operations: FileTreeBatchOperation[] = []
					for (const path of stillOpen) {
						const directory = volumePath(path)
						operations.push(...diffChildren(directory, shown.current.get(directory) ?? [], []))
						for (const loadedPath of shown.current.keys())
							if (loadedPath === directory || loadedPath.startsWith(`${directory}/`))
								shown.current.delete(loadedPath)
					}
					if (operations.length > 0) model.batch(operations)
					if (stillOpen.length > 0) void load.current(stillOpen.map(volumePath))
				})
			}),
		[model]
	)

	useEffect(() => {
		void revision
		// Do not seed the tree from the persisted selection. Pierre fills in missing
		// ancestors for a deep path, which would make that one path look loaded.
		const paths = ['/', ...[...expanded.current].map(volumePath)]
		void load.current(paths)
	}, [revision])

	useEffect(() => {
		const entries = snapshots.current.get('/')
		if (!entries) return
		const next = shownEntries('/', entries, showHidden)
		const operations = diffChildren('/', shown.current.get('/') ?? [], next)
		shown.current.set('/', next)
		for (const operation of operations) {
			if (operation.type !== 'remove' || !operation.recursive) continue
			const directory = volumePath(operation.path)
			for (const path of shown.current.keys())
				if (path === directory || path.startsWith(`${directory}/`)) shown.current.delete(path)
		}
		setCount(next.length)
		if (operations.length > 0) model.batch(operations)
		selectCurrent()
	}, [model, showHidden, selectCurrent])

	useEffect(() => {
		selectCurrent()
		const path = selectedPath && stripSlash(selectedPath)
		if (path && model.getItem(path)) model.scrollToPath(path, { focus: false })
	}, [model, selectedPath, selectCurrent])

	return { model, tree: { count, error } }
}
