import type { Client } from '@justfiles/app'
import { defineGUI } from '@justfiles/app/browser'
import { View } from '@justfiles/app/react'
import type { Surface } from '@justfiles/app/view'
import { type MouseEvent, memo, useEffect, useState, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { Item, ReadApp } from './app.ts'
import './gui.css'
import { type Page, screen } from './view.ts'
import { currentItem, errorText, openWindow, type ReadMessage } from './window.ts'

const PASTE_TEXT_MIN = 200

type Send = (message: ReadMessage) => void

function Read({
	local,
	client,
	focus
}: {
	local: ReturnType<typeof openWindow>
	client: Client<ReadApp>
	focus: (name: string) => void
}) {
	const state = useSyncExternalStore(local.subscribe, () => local.state)
	const { send } = local
	const { model } = state
	const current = currentItem(state)
	const loaded = useDocument(client, current)
	const removing = state.removal.about

	// A watch event changes revision and requires another scan.
	// biome-ignore lint/correctness/useExhaustiveDependencies: revision is the scan trigger
	useEffect(() => {
		void client.refresh({})
	}, [client, model.revision])

	// The dialog covers the button that opened it, and gives the focus back to it.
	useEffect(() => {
		if (!removing) return
		focus('cancel')
		return () => focus('delete')
	}, [removing, focus])

	useEffect(() => {
		const paste = (event: ClipboardEvent) => {
			const data = event.clipboardData
			if (!data) return
			if (data.files.length) {
				const pdf = [...data.files].find(
					(file) => file.type === 'application/pdf' || /\.pdf$/i.test(file.name)
				)
				if (!pdf) return
				event.preventDefault()
				void pdf.arrayBuffer().then(
					(bytes) => {
						const params = { name: pdf.name, data: base64(new Uint8Array(bytes)) }
						send({ type: 'paste', action: { type: 'savePdf', params } })
					},
					(error) => send({ type: 'failed', error: errorText(error) })
				)
				return
			}

			const text = data.getData('text/plain').trim()
			if (!isUrl(text) && text.length < PASTE_TEXT_MIN) return
			event.preventDefault()
			send({ type: 'paste', action: { type: 'save', params: { input: text } } })
		}
		window.addEventListener('paste', paste)
		return () => window.removeEventListener('paste', paste)
	}, [send])

	const selectText = (event: MouseEvent<HTMLElement>) => {
		const reader = (event.target as Element).closest('[data-name="reader"]')
		if (!current || !reader) return
		const selection = window.getSelection()
		const node = selection?.anchorNode
		const text = node && reader.contains(node) ? (selection?.toString() ?? '') : ''
		if (text.trim() !== (model.selection?.text ?? ''))
			void client.select({ slug: current.slug, text })
	}

	const surface = ({ name }: Surface) => {
		if (!current || !loaded) return null
		const { title, source } = current
		if (name === 'pdf') return <iframe className="pdf" src={loaded.content} title={title} />
		if (name === 'markdown')
			return <Prose markdown={loaded.content} title={title} source={source} send={send} />
	}

	return (
		<main onMouseUp={selectText}>
			<View
				node={screen(state, loaded?.page ?? 'loading', Date.now())}
				send={send}
				surface={surface}
			/>
		</main>
	)
}

// `content` is the Markdown itself, or the object URL of a PDF.
type Loaded = { item: Item; page: Page; content: string }

// The document of `item` once it is here, never that of the item before.
function useDocument(client: Client<ReadApp>, item: Item | null): Loaded | null {
	const [loaded, setLoaded] = useState<Loaded | null>(null)
	useEffect(() => {
		if (!item) return
		let live = true
		let url = ''
		void client
			.load({ slug: item.slug })
			.then((next) => {
				if (!live) return
				if (next.kind === 'pdf')
					url = URL.createObjectURL(
						new Blob([new Uint8Array(next.bytes)], { type: 'application/pdf' })
					)
				setLoaded({ item, page: next.kind, content: next.kind === 'pdf' ? url : next.text })
			})
			.catch((error: unknown) => {
				if (live) setLoaded({ item, page: { error: errorText(error) }, content: '' })
			})
		return () => {
			live = false
			setLoaded(null)
			if (url) URL.revokeObjectURL(url)
		}
	}, [client, item])
	return loaded?.item === item ? loaded : null
}

// Drawn again only for another document, so typing a draft keeps its links and selection.
const Prose = memo(function Prose({
	markdown,
	title,
	source,
	send
}: {
	markdown: string
	title: string
	source: string | null
	send: Send
}) {
	const open = (event: MouseEvent, url: string) => {
		if (window.parent === window) return
		event.preventDefault()
		send({ type: 'call', action: { type: 'openUrl', params: { url } } })
	}
	return (
		<div className="prose">
			<ReactMarkdown
				remarkPlugins={[remarkGfm]}
				skipHtml
				components={{
					img: () => null,
					a: ({ children, href }) => {
						const url = linkUrl(href, source)
						return url ? (
							<a href={url} target="_blank" rel="noreferrer" onClick={(event) => open(event, url)}>
								{children}
							</a>
						) : (
							children
						)
					}
				}}
			>
				{bodyMarkdown(markdown, title)}
			</ReactMarkdown>
		</div>
	)
})

function isUrl(value: string): boolean {
	try {
		const url = new URL(value)
		return url.protocol === 'http:' || url.protocol === 'https:'
	} catch {
		return false
	}
}

function linkUrl(href: string | undefined, base: string | null): string | null {
	if (!href) return null
	try {
		const url = new URL(href, base ?? undefined)
		return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null
	} catch {
		return null
	}
}

function base64(bytes: Uint8Array): string {
	let binary = ''
	for (let offset = 0; offset < bytes.length; offset += 0x8000)
		binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
	return btoa(binary)
}

function bodyMarkdown(markdown: string, title: string): string {
	const heading = markdown.match(/^#\s+(.+)\n+/)
	if (!heading?.[1]) return markdown
	const plain = heading[1].replace(/[*_`[\]]/g, '').trim()
	return plain === title ? markdown.slice(heading[0].length) : markdown
}

export const gui = defineGUI<ReadApp>({
	mount(element, state, { client }) {
		// A view's controls have no refs, and another window may share the document.
		const focus = (name: string) =>
			element.querySelector<HTMLElement>(`[data-name="${name}"]`)?.focus()
		const local = openWindow(client, () => focus('draft'))
		local.send({ type: 'state', state })
		const root = createRoot(element)
		root.render(<Read local={local} client={client} focus={focus} />)
		return {
			update: (next) => local.send({ type: 'state', state: next }),
			unmount() {
				local.dispose()
				root.unmount()
			}
		}
	}
})
