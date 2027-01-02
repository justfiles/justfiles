import { View } from '@justfiles/app/react'
import type { Surface } from '@justfiles/app/view'
import { FileTree as PierreFileTree, useFileTree } from '@pierre/trees/react'
import {
	type CSSProperties,
	type ReactNode,
	type PointerEvent as ReactPointerEvent,
	useEffect,
	useRef
} from 'react'
import type { Editor } from './editor'
import { ICON_PLACEHOLDER } from './gui-util'
import { type EditorMessage, type EditorView, editorScreen, sourceMessage } from './view'

export type EditorScreenProps = {
	view: EditorView
	send: (message: EditorMessage) => void
	code: Editor
	iconUrl: string | null
	// How much of the width the source takes beside a preview.
	split: number
	// The settings screen. The editor stays mounted behind it, and its preview running.
	settings: ReactNode
	onStart: () => void
	onSelectPath: (path: string) => void
	onDrag: (event: ReactPointerEvent<HTMLDivElement>) => void
	onIconFile: (file: File) => void
}

// The editor's tree with its five surfaces, and the file chooser its icon button opens.
export function EditorScreen(props: EditorScreenProps) {
	const { view, send, settings } = props
	const iconInput = useRef<HTMLInputElement>(null)
	useEffect(() => props.onStart(), [props.onStart])

	const surface = ({ name, id }: Surface) => {
		switch (name) {
			case 'icon':
				return <img alt="" src={props.iconUrl ?? ICON_PLACEHOLDER} />
			case 'files':
				return (
					<SourceFileTree
						files={view.app.files}
						selectedPath={view.app.selectedPath}
						hidden={!view.filesOpen}
						onSelect={props.onSelectPath}
					/>
				)
			case 'code':
				return <CodeMirrorHost editor={props.code} ready={!sourceMessage(view)} />
			case 'split':
				return <div className="app-code-handle" onPointerDown={props.onDrag} />
			case 'preview':
				return (
					<div className="app-code-preview-pane">
						<iframe className="app-code-preview-frame" title="Live preview" src={id} />
					</div>
				)
		}
	}

	return (
		<>
			<div
				className="app-code-shell"
				hidden={!!settings}
				style={{ '--app-code-split': `${props.split * 100}%` } as CSSProperties}
			>
				<View
					node={editorScreen(view)}
					send={(message) =>
						message.type === 'chooseIcon' ? iconInput.current?.click() : send(message)
					}
					surface={surface}
				/>
				<input
					ref={iconInput}
					type="file"
					accept="image/*"
					className="app-code-hidden-input"
					onChange={(event) => {
						const input = event.currentTarget
						const file = input.files?.[0]
						input.value = ''
						if (file) props.onIconFile(file)
					}}
				/>
			</div>
			{settings}
		</>
	)
}

function CodeMirrorHost({ editor, ready }: { editor: Editor; ready: boolean }) {
	const ref = useRef<HTMLDivElement>(null)
	useEffect(() => {
		const host = ref.current
		if (!host) return
		host.append(editor.dom)
		return () => {
			if (editor.dom.parentElement === host) host.removeChild(editor.dom)
		}
	}, [editor])
	return <div ref={ref} className="app-code-editor-host" hidden={!ready} />
}

function SourceFileTree(props: {
	files: string[]
	selectedPath: string | null
	hidden: boolean
	onSelect: (path: string) => void
}) {
	const latest = useRef(props)
	latest.current = props
	const { model } = useFileTree({
		paths: props.files,
		flattenEmptyDirectories: true,
		initialExpansion: 'open',
		initialSelectedPaths: props.selectedPath ? [props.selectedPath] : [],
		itemHeight: 24,
		density: 0.85,
		onSelectionChange: (paths) => {
			const { files, onSelect } = latest.current
			const path = paths.find((candidate) => files.includes(candidate))
			if (path) onSelect(path)
		}
	})

	useEffect(() => {
		model.resetPaths(props.files)
	}, [model, props.files])

	useEffect(() => {
		if (!props.selectedPath) return
		const item = model.getItem(props.selectedPath)
		if (!item) return
		const selected = model.getSelectedPaths()
		if (selected.length !== 1 || selected[0] !== props.selectedPath) {
			for (const path of selected) model.getItem(path)?.deselect()
			item.select()
		}
		model.scrollToPath(props.selectedPath, { focus: false })
	}, [model, props.selectedPath])

	return (
		<div className="app-code-file-tree-wrap" hidden={props.hidden}>
			<PierreFileTree model={model} className="app-code-file-tree" />
		</div>
	)
}
