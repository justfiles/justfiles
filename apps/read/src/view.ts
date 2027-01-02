// Read's controls as data. Each function is one region; the shell in gui.tsx places them
// and adds what only a browser can do: links, the document and the clipboard.
import { button, field, stack, text, type ViewNode } from '@justfiles/app/view'
import type { Item, ReadState } from './app.ts'
import type { ReadMessage, ReadWindow } from './window.ts'

type Region = ViewNode<ReadMessage>

export function title({ model }: ReadWindow): Region {
	const read = model.items.filter((item) => item.read).length
	const { showRead } = model
	return stack(
		{ axis: 'row', gap: 'small', align: 'baseline' },
		text('Read', { strong: true, grow: true }),
		text(`${model.items.length - read} unread`, { size: 'small', tone: 'muted' }),
		read > 0 &&
			button(
				{
					key: 'show-read',
					kind: 'plain',
					pressed: showRead,
					press: { type: 'call', action: { type: 'setShowRead', params: { showRead: !showRead } } }
				},
				text(`${read} read`, { size: 'small' })
			)
	)
}

export function adder({ draft, saving }: ReadWindow): Region {
	return stack(
		{ axis: 'row', gap: 'small', align: 'stretch' },
		field({
			key: 'draft',
			label: 'URL or markdown',
			placeholder: 'URL, or paste markdown',
			multiline: true,
			grow: true,
			change: { type: 'draft', value: draft },
			submit: { type: 'submit' }
		}),
		button(
			{
				key: 'save',
				kind: 'primary',
				disabled: !draft.trim() || saving > 0,
				press: { type: 'submit' }
			},
			saving > 0 ? 'Saving' : 'Save'
		)
	)
}

export function items({ model }: ReadWindow): Region {
	const listed = model.showRead ? model.items : model.items.filter((item) => !item.read)
	const idle = !listed.length && !model.pending.length && !model.failed.length
	return stack(
		{},
		...listed.map((item) => row(item, item.slug === model.current)),
		idle &&
			stack(
				{ key: 'empty', gap: 'small', align: 'center' },
				text(model.showRead ? 'Nothing saved yet' : 'All caught up', { strong: true }),
				text('Save a URL, paste Markdown, or add a document in Files.', { size: 'small' })
			)
	)
}

// A muted title is one already read.
function row(item: Item, current: boolean): Region {
	const words = item.words > 0 ? ` · ${item.words.toLocaleString()} words` : ''
	return button(
		{
			key: item.slug,
			kind: 'plain',
			current,
			press: { type: 'call', action: { type: 'open', params: { slug: item.slug } } }
		},
		stack(
			{},
			text(item.title, { strong: true, truncate: true, tone: item.read ? 'muted' : undefined }),
			stack(
				{ axis: 'row', gap: 'small' },
				text(age(item.savedAt) + words, { size: 'small', tone: 'muted' }),
				item.doc.toLowerCase().endsWith('.pdf') && text('pdf', { key: 'pdf', tone: 'accent' })
			)
		)
	)
}

// The two sides of a failed URL's link to the original page.
export function recoverFailed({ url }: ReadState['failed'][number]): Region {
	return stack(
		{ axis: 'row', gap: 'small' },
		button({ press: { type: 'call', action: { type: 'save', params: { input: url } } } }, 'Retry'),
		button({ press: { type: 'pasteInstead' } }, 'Paste instead')
	)
}

export function dismissFailed({ url }: ReadState['failed'][number]): Region {
	return button(
		{ press: { type: 'call', action: { type: 'dismissFailed', params: { url } } } },
		'Dismiss'
	)
}

export function back(): Region {
	return button({ key: 'back', kind: 'plain', press: { type: 'back' } }, '‹ Read')
}

export function itemActions({ slug, read }: Item): Region {
	return stack(
		{ axis: 'row', gap: 'small' },
		button(
			{
				key: 'set-read',
				kind: 'primary',
				press: { type: 'call', action: { type: 'setRead', params: { slug, read: !read } } }
			},
			read ? 'Mark unread' : 'Mark read'
		),
		button({ key: 'delete', kind: 'danger', press: { type: 'remove', slug } }, 'Delete')
	)
}

export function removal(question: number, { title }: Item): Region {
	return stack(
		{},
		text(`Delete "${title}"?`, { heading: true }),
		text("This removes the item and its saved document. This can't be undone.", { tone: 'muted' }),
		stack(
			{ axis: 'row', gap: 'medium', justify: 'end' },
			button({ key: 'cancel', press: { type: 'answer', question, yes: false } }, 'Cancel'),
			button(
				{ key: 'confirm', kind: 'danger', press: { type: 'answer', question, yes: true } },
				'Delete'
			)
		)
	)
}

// The last failure, and each draft still waiting to be saved again.
export function notice({ notice, unsent, saving }: ReadWindow): Region | null {
	if (notice === null && !unsent.length) return null
	return stack(
		{ gap: 'small' },
		notice !== null &&
			stack(
				{ axis: 'row', gap: 'medium' },
				text(notice, { tone: 'danger', grow: true }),
				button({ kind: 'ghost', press: { type: 'dismiss' } }, 'Dismiss')
			),
		...unsent.map((draft) =>
			stack(
				{ axis: 'row', gap: 'medium' },
				text(`Not saved: ${draft.trim().split('\n', 1)[0]}`, { grow: true, truncate: true }),
				button({ disabled: saving > 0, press: { type: 'retry', draft } }, 'Retry'),
				button({ kind: 'ghost', press: { type: 'discard', draft } }, 'Discard')
			)
		)
	)
}

export function host(url: string): string {
	try {
		return new URL(url).hostname.replace(/^www\./, '')
	} catch {
		return url
	}
}

export function age(time: number): string {
	const days = Math.floor((Date.now() - time) / 86_400_000)
	if (days <= 0) return 'today'
	if (days === 1) return 'yesterday'
	if (days < 7) return `${days}d ago`
	return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(time)
}
