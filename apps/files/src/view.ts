// Files' whole screen as data, and the menu of a tree item. gui.tsx draws the three surfaces:
// the file tree, the handle that resizes the sidebar, and an image.
import { button, stack, surface, text, type ViewNode } from '@justfiles/app/view'
import type { Preview, RemovalMessage } from './window.ts'

export type Tree = {
	// How many items the top folder shows, or null until it has been listed.
	count: number | null
	error: string | null
}

// The screen sends nothing: its only controls are inside the surfaces.
type Region = ViewNode<never>

export function screen(preview: Preview, tree: Tree, showHidden: boolean): Region {
	return stack(
		{ name: 'panes', axis: 'row', align: 'stretch' },
		stack(
			{ name: 'sidebar' },
			stack(
				{ name: 'head', axis: 'row', gap: 'medium' },
				text('Files', { name: 'title' }),
				showHidden && text('All files', { name: 'mode' })
			),
			tree.error !== null && text(tree.error, { name: 'tree-error', tone: 'danger' }),
			stack({ name: 'tree-pane', grow: true }, items(tree.count, showHidden))
		),
		surface({ name: 'resizer' }),
		preview.path === null
			? stack(
					{ name: 'main', grow: true, align: 'center', justify: 'center' },
					text('Select a file to preview', { name: 'empty', tone: 'muted' })
				)
			: stack({ name: 'main', grow: true }, heading(preview.path, preview), body(preview))
	)
}

function items(count: number | null, showHidden: boolean): Region {
	if (count) return surface({ name: 'tree' })
	const none = showHidden ? 'No files yet' : 'No files yet — ⌘⇧. shows all'
	return text(count === null ? 'Loading…' : none, { name: 'hint', tone: 'muted' })
}

function heading(path: string, { page }: Preview): Region {
	return stack(
		{ name: 'main-head', axis: 'row', gap: 'large', align: 'baseline' },
		text(basename(path), { name: 'main-name', truncate: true }),
		stack(
			{ name: 'meta', axis: 'row', gap: 'medium', align: 'baseline', tone: 'muted' },
			text(path, { name: 'path', size: 'small', truncate: true }),
			page && 'size' in page && text(formatSize(page.size), { name: 'size', size: 'small' })
		)
	)
}

function body({ page }: Preview): Region {
	return stack({ name: 'preview', grow: true }, ...content(page))
}

function content(page: Preview['page']): Region[] {
	if (!page) return [note('Loading…')]
	if ('error' in page) return [text(page.error, { name: 'read-error', tone: 'danger' })]
	if (page.kind === 'image')
		return [
			page.dataUrl ? surface({ name: 'image', id: page.path }) : note('Image too large to preview')
		]
	const shown = text(page.content, { name: 'content' })
	return page.truncated
		? [shown, text('… preview truncated', { name: 'truncated', tone: 'muted' })]
		: [shown]
}

function note(value: string): Region {
	return text(value, { name: 'note', tone: 'muted' })
}

// `armed` is the item whose Delete was clicked once.
export function itemMenu(
	{ path, kind }: { path: string; kind: 'file' | 'directory' },
	armed: string | null
): ViewNode<RemovalMessage> {
	return stack(
		{ name: 'item-menu', role: 'menu' },
		button(
			{ name: 'delete', role: 'menuitem', kind: 'plain', press: { type: 'remove', path } },
			armed === path
				? 'Click again to confirm'
				: `Delete ${kind === 'directory' ? 'folder' : 'file'}`
		)
	)
}

export function basename(path: string): string {
	return path.split('/').filter(Boolean).at(-1) ?? path
}

const SIZE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB']
function formatSize(bytes: number): string {
	let size = bytes
	let unit = 0
	while (size >= 1024 && unit < SIZE_UNITS.length - 1) {
		size /= 1024
		unit++
	}
	// Whole bytes; one decimal under 10 of a larger unit (2.5 KB), else rounded.
	const value = unit === 0 || size >= 10 ? Math.round(size) : Math.round(size * 10) / 10
	return `${value} ${SIZE_UNITS[unit]}`
}
