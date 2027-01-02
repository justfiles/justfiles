// Read's whole screen as data. gui.tsx draws its two surfaces, a Markdown or a PDF
// document, and adds what only a browser can do: focus, text selection and the clipboard.
import { button, field, stack, surface, text, type ViewNode } from '@justfiles/app/view'
import type { Item, ReadDocument, ReadState } from './app.ts'
import { currentItem, type ReadMessage, type ReadWindow } from './window.ts'

type Region = ViewNode<ReadMessage>

// How far the document of the open item has come.
export type Page = 'loading' | ReadDocument['kind'] | { error: string }

export function screen(state: ReadWindow, page: Page, now: number): Region {
	const current = currentItem(state)
	return stack(
		// A narrow window shows one pane: the list while browsing, the item while reading.
		{ name: current && !state.showList ? 'reading' : 'browsing' },
		stack(
			{ name: 'panes', axis: 'row', align: 'stretch' },
			stack(
				{ name: 'list-pane' },
				stack({ name: 'list-head', gap: 'medium' }, title(state), adder(state)),
				list(state, now)
			),
			stack(
				{ name: 'doc-pane', grow: true },
				current && bar(state, current),
				current
					? document(current, page, now)
					: empty('A quiet reading list', 'Choose an item, or save something worth keeping.')
			)
		),
		notice(state),
		removal(state)
	)
}

function title({ model }: ReadWindow): Region {
	const read = model.items.filter((item) => item.read).length
	const { showRead } = model
	return stack(
		{ name: 'list-title', axis: 'row', gap: 'small', align: 'baseline' },
		text('Read', { strong: true, grow: true }),
		text(`${model.items.length - read} unread`, { size: 'small', tone: 'muted' }),
		read > 0 &&
			button(
				{
					name: 'show-read',
					kind: 'plain',
					pressed: showRead,
					press: { type: 'call', action: { type: 'setShowRead', params: { showRead: !showRead } } }
				},
				text(`${read} read`, { size: 'small' })
			)
	)
}

function adder({ draft, saving }: ReadWindow): Region {
	return stack(
		{ name: 'add-row', axis: 'row', gap: 'small', align: 'stretch' },
		field({
			name: 'draft',
			label: 'URL or markdown',
			placeholder: 'URL, or paste markdown',
			multiline: true,
			grow: true,
			change: { type: 'draft', value: draft },
			submit: { type: 'submit' }
		}),
		button(
			{
				name: 'save',
				kind: 'primary',
				disabled: !draft.trim() || saving > 0,
				press: { type: 'submit' }
			},
			saving > 0 ? 'Saving' : 'Save'
		)
	)
}

function list({ model }: ReadWindow, now: number): Region {
	const listed = model.showRead ? model.items : model.items.filter((item) => !item.read)
	const idle = !listed.length && !model.pending.length && !model.failed.length
	return stack(
		{ name: 'list' },
		...model.pending.map(pending),
		...model.failed.map(failed),
		stack(
			// Saves come and go above, which must not rebuild the rows.
			{ key: 'items', name: 'items' },
			...listed.map((item) => row(item, item.slug === model.current, now)),
			idle &&
				empty(
					model.showRead ? 'Nothing saved yet' : 'All caught up',
					'Save a URL, paste Markdown, or add a document in Files.'
				)
		)
	)
}

function pending({ url, startedAt }: ReadState['pending'][number]): Region {
	return stack(
		{ key: String(startedAt), name: 'pending' },
		stack(
			{},
			text(host(url), { strong: true }),
			text('fetching', { name: 'fetching', size: 'small', tone: 'accent' })
		)
	)
}

function failed({ url, error }: ReadState['failed'][number]): Region {
	return stack(
		{ key: url, name: 'failed' },
		stack(
			{},
			text(host(url), { strong: true }),
			text(error, { name: 'error', size: 'small', tone: 'danger', truncate: true }),
			stack(
				{ name: 'fail-actions', axis: 'row', gap: 'small', align: 'stretch' },
				button(
					{
						name: 'retry',
						press: { type: 'call', action: { type: 'save', params: { input: url } } }
					},
					'Retry'
				),
				button({ name: 'paste-instead', press: { type: 'pasteInstead' } }, 'Paste instead'),
				button({ name: 'original', kind: 'plain', ...link(url) }, 'Original'),
				button(
					{
						name: 'dismiss',
						press: { type: 'call', action: { type: 'dismissFailed', params: { url } } }
					},
					'Dismiss'
				)
			)
		)
	)
}

// A muted title is one already read.
function row(item: Item, current: boolean, now: number): Region {
	const words = item.words > 0 ? ` · ${item.words.toLocaleString()} words` : ''
	return button(
		{
			key: item.slug,
			name: 'item',
			kind: 'plain',
			current,
			press: { type: 'call', action: { type: 'open', params: { slug: item.slug } } }
		},
		stack(
			{},
			text(item.title, { strong: true, truncate: true, tone: item.read ? 'muted' : undefined }),
			stack(
				{ axis: 'row', gap: 'small' },
				text(age(item.savedAt, now) + words, { size: 'small', tone: 'muted' }),
				item.doc.toLowerCase().endsWith('.pdf') && text('pdf', { name: 'pdf-mark', tone: 'accent' })
			)
		)
	)
}

function bar({ model }: ReadWindow, { slug, source, read }: Item): Region {
	return stack(
		{ name: 'doc-bar', axis: 'row', gap: 'small' },
		button({ name: 'back', kind: 'plain', press: { type: 'back' } }, '‹ Read'),
		source ? text(host(source), { name: 'source', size: 'small', tone: 'muted' }) : '',
		read && !model.showRead && text('hidden from list', { name: 'hidden-note', size: 'small' }),
		stack(
			{ name: 'doc-actions', axis: 'row', gap: 'small', align: 'stretch' },
			// Without an address it stays in place, disabled.
			button(
				{ name: 'open-original', disabled: !source, ...link(source ?? '') },
				'Open original ↗'
			),
			button(
				{
					name: 'set-read',
					kind: 'primary',
					press: { type: 'call', action: { type: 'setRead', params: { slug, read: !read } } }
				},
				read ? 'Mark unread' : 'Mark read'
			),
			button({ name: 'delete', kind: 'danger', press: { type: 'remove', slug } }, 'Delete')
		)
	)
}

function document(item: Item, page: Page, now: number): Region {
	if (page === 'loading') return empty('Opening document', 'Reading from the shared folder…')
	if (page === 'pdf') return surface({ name: 'pdf', id: item.slug })
	if (page !== 'markdown') return empty('Could not open this item', page.error)
	return stack(
		// Another item starts at its own top.
		{ key: item.slug, name: 'reader', role: 'article' },
		stack(
			{ name: 'reader-inner' },
			stack(
				{ name: 'reader-head', align: 'center' },
				text(meta(item, now), { name: 'kicker', size: 'small' }),
				text(item.title, { heading: 1 })
			),
			surface({ name: 'markdown', id: item.slug })
		)
	)
}

function empty(title: string, detail: string): Region {
	return stack(
		{ name: 'empty', gap: 'small', align: 'center', justify: 'center' },
		text(title, { strong: true }),
		text(detail, { size: 'small' })
	)
}

// The last failure, and each draft still waiting to be saved again.
function notice({ notice, unsent, saving }: ReadWindow): Region | null {
	if (notice === null && !unsent.length) return null
	return stack(
		{ name: 'notice', role: 'alert', gap: 'small' },
		notice !== null &&
			stack(
				{ axis: 'row', gap: 'medium' },
				text(notice, { tone: 'danger', grow: true }),
				button({ name: 'dismiss', kind: 'ghost', press: { type: 'dismiss' } }, 'Dismiss')
			),
		...unsent.map((draft) =>
			stack(
				{ key: draft, name: 'unsent', axis: 'row', gap: 'medium' },
				text(`Not saved: ${draft.trim().split('\n', 1)[0]}`, { grow: true, truncate: true }),
				button({ name: 'retry', disabled: saving > 0, press: { type: 'retry', draft } }, 'Retry'),
				button({ name: 'discard', kind: 'ghost', press: { type: 'discard', draft } }, 'Discard')
			)
		)
	)
}

function removal({ removal: { question, about } }: ReadWindow): Region | null {
	if (!about) return null
	const title = `Delete "${about.title}"?`
	const cancel = { type: 'answer', question, yes: false } as const
	return stack(
		{ name: 'confirm-layer', align: 'center', justify: 'center' },
		stack(
			{
				name: 'confirm',
				role: 'alertdialog',
				modal: true,
				label: title,
				keys: { Escape: cancel }
			},
			text(title, { heading: true }),
			text("This removes the item and its saved document. This can't be undone.", {
				tone: 'muted'
			}),
			stack(
				{ axis: 'row', gap: 'medium', justify: 'end' },
				button({ name: 'cancel', press: cancel }, 'Cancel'),
				button(
					{ name: 'confirm-delete', kind: 'danger', press: { ...cancel, yes: true } },
					'Delete'
				)
			)
		)
	)
}

// An address and how to ask the host for it, which a page inside a frame has to do.
function link(url: string) {
	return {
		href: url,
		press: { type: 'call', action: { type: 'openUrl', params: { url } } }
	} as const
}

function meta(item: Item, now: number): string {
	const parts = [item.source ? host(item.source) : 'pasted', age(item.savedAt, now)]
	if (item.words) parts.push(`${item.words.toLocaleString()} words`)
	return parts.join(' · ')
}

function host(url: string): string {
	try {
		return new URL(url).hostname.replace(/^www\./, '')
	} catch {
		return url
	}
}

function age(time: number, now: number): string {
	const days = Math.floor((now - time) / 86_400_000)
	if (days <= 0) return 'today'
	if (days === 1) return 'yesterday'
	if (days < 7) return `${days}d ago`
	return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(time)
}
