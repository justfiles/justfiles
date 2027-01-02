import type { Client } from '@justfiles/app'
import { defineGUI } from '@justfiles/app/browser'
import { View } from '@justfiles/app/react'
import { type MouseEvent, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { Item, ReadApp, ReadDocument } from './app.ts'
import './gui.css'
import {
	adder,
	age,
	back,
	dismissFailed,
	host,
	itemActions,
	items,
	notice,
	recoverFailed,
	removal,
	title
} from './view.ts'
import { currentItem, errorText, openWindow } from './window.ts'

const PASTE_TEXT_MIN = 200

function Read({
	local,
	client,
	focus
}: {
	local: ReturnType<typeof openWindow>
	client: Client<ReadApp>
	focus: (selector: string) => void
}) {
	const state = useSyncExternalStore(local.subscribe, () => local.state)
	const { send } = local
	const { model } = state
	const [document, setDocument] = useState<ReadDocument | null>(null)
	const [loadError, setLoadError] = useState('')
	const readerRef = useRef<HTMLElement>(null)
	const current = currentItem(state)
	const hidden = current?.read && !model.showRead
	const { question, about: removing } = state.removal
	const problem = notice(state)

	// A watch event changes revision and requires another scan.
	// biome-ignore lint/correctness/useExhaustiveDependencies: revision is the scan trigger
	useEffect(() => {
		void client.refresh({})
	}, [client, model.revision])

	// The dialog covers the button that opened it, and gives the focus back to it.
	useEffect(() => {
		if (!removing) return
		focus('.confirm [data-key="cancel"]')
		return () => focus('.doc-actions [data-key="delete"]')
	}, [removing, focus])

	useEffect(() => {
		let live = true
		setDocument(null)
		setLoadError('')
		if (!current) return () => undefined
		void client
			.load({ slug: current.slug })
			.then((next) => {
				if (live) setDocument(next)
			})
			.catch((error: unknown) => {
				if (live) setLoadError(errorText(error))
			})
		return () => {
			live = false
		}
	}, [client, current])

	const pdfUrl = useMemo(() => {
		if (document?.kind !== 'pdf') return null
		const bytes = new Uint8Array(document.bytes)
		return URL.createObjectURL(new Blob([bytes.buffer], { type: 'application/pdf' }))
	}, [document])

	useEffect(
		() => () => {
			if (pdfUrl) URL.revokeObjectURL(pdfUrl)
		},
		[pdfUrl]
	)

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

	const selectText = () => {
		if (!current || !readerRef.current) return
		const selection = window.getSelection()
		const node = selection?.anchorNode
		const text = node && readerRef.current.contains(node) ? (selection?.toString() ?? '') : ''
		if (text.trim() !== (model.selection?.text ?? ''))
			void client.select({ slug: current.slug, text })
	}

	const open = (event: MouseEvent<HTMLAnchorElement>, url: string) => {
		if (window.parent === window) return
		event.preventDefault()
		send({ type: 'call', action: { type: 'openUrl', params: { url } } })
	}

	return (
		<>
			<main
				className={`read-app ${current ? 'has-current' : ''} ${!current || state.showList ? 'show-list' : ''}`}
			>
				<aside className="list-pane">
					<header className="list-head">
						<div className="list-title">
							<View node={title(state)} send={send} />
						</div>
						<div className="add-row">
							<View node={adder(state)} send={send} />
						</div>
					</header>

					<div className="item-list">
						{model.pending.map((entry) => (
							<div className="transient" key={entry.startedAt}>
								<span className="dot pulse" />
								<div>
									<strong>{host(entry.url)}</strong>
									<span className="status fetching">fetching</span>
								</div>
							</div>
						))}
						{model.failed.map((entry) => (
							<div className="transient failed" key={entry.url}>
								<span className="dot" />
								<div>
									<strong>{host(entry.url)}</strong>
									<p title={entry.error}>{entry.error}</p>
									<div className="fail-actions">
										<View node={recoverFailed(entry)} send={send} />
										<a href={entry.url} onClick={(event) => open(event, entry.url)}>
											Original
										</a>
										<View node={dismissFailed(entry)} send={send} />
									</div>
								</div>
							</div>
						))}
						<div className="items">
							<View node={items(state)} send={send} />
						</div>
					</div>
				</aside>

				<section className="doc-pane">
					{current ? (
						<>
							<header className="doc-bar">
								<View node={back()} send={send} />
								{current.source ? <span className="source">{host(current.source)}</span> : <span />}
								{hidden && <span className="hidden-note">hidden from list</span>}
								<div className="doc-actions">
									{current.source ? (
										<a
											className="ds-button"
											href={current.source}
											target="_blank"
											rel="noreferrer"
											onClick={(event) => current.source && open(event, current.source)}
										>
											Open original ↗
										</a>
									) : (
										<button type="button" disabled>
											Open original ↗
										</button>
									)}
									<View node={itemActions(current)} send={send} />
								</div>
							</header>
							{loadError ? (
								<Empty title="Could not open this item" detail={loadError} />
							) : document?.kind === 'pdf' && pdfUrl ? (
								<iframe className="pdf" src={pdfUrl} title={current.title} />
							) : document?.kind === 'markdown' ? (
								<article ref={readerRef} className="reader" onMouseUp={selectText}>
									<div className="reader-inner">
										<header className="reader-head">
											<p className="kicker">{meta(current)}</p>
											<h1>{current.title}</h1>
										</header>
										<div className="prose">
											<ReactMarkdown
												remarkPlugins={[remarkGfm]}
												skipHtml
												components={{
													img: () => null,
													a: ({ children, href }) => {
														const url = linkUrl(href, current.source)
														return url ? (
															<a
																href={url}
																target="_blank"
																rel="noreferrer"
																onClick={(event) => open(event, url)}
															>
																{children}
															</a>
														) : (
															children
														)
													}
												}}
											>
												{bodyMarkdown(document.text, current.title)}
											</ReactMarkdown>
										</div>
									</div>
								</article>
							) : (
								<Empty title="Opening document" detail="Reading from the shared folder…" />
							)}
						</>
					) : (
						<Empty
							title="A quiet reading list"
							detail="Choose an item, or save something worth keeping."
						/>
					)}
				</section>
			</main>
			{problem && (
				<div className="notice" role="alert">
					<View node={problem} send={send} />
				</div>
			)}
			{removing && (
				<div className="confirm-layer">
					<section
						className="confirm"
						role="alertdialog"
						aria-modal="true"
						aria-label={`Delete "${removing.title}"?`}
						onKeyDown={(event) => {
							if (event.key === 'Escape') send({ type: 'answer', question, yes: false })
						}}
					>
						<View node={removal(question, removing)} send={send} />
					</section>
				</div>
			)}
		</>
	)
}

function Empty({ title, detail }: { title: string; detail: string }) {
	return (
		<div className="empty">
			<strong>{title}</strong>
			<span>{detail}</span>
		</div>
	)
}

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

function meta(item: Item): string {
	const parts = [item.source ? host(item.source) : 'pasted', age(item.savedAt)]
	if (item.words) parts.push(`${item.words.toLocaleString()} words`)
	return parts.join(' · ')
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
		const focus = (selector: string) => element.querySelector<HTMLElement>(selector)?.focus()
		const local = openWindow(client, () => focus('.add-row textarea'))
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
