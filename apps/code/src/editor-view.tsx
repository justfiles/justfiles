import { type Client, createLocal, type Local } from '@justfiles/app'
import type { DevkitPreview, Diagnostic } from '@justfiles/app/capabilities/devkit'
import { View } from '@justfiles/app/react'
import type { ReactNode, PointerEvent as ReactPointerEvent } from 'react'
import { type CodeApp, type CodeState, statusOf } from './app'
import { createEditor } from './editor'
import { createProblemChecks } from './editor-check'
import { EditorScreen } from './editor-screen'
import { type Settings, type SettingsMessage, settingsForm } from './forms'
import { createWriter, downloadZip, messageOf, type SourceView } from './gui-util'
import type { ProjectMeta } from './projects'
import { type EditorMessage, settingsScreen } from './view'

export type EditorController = {
	start(): void
	render(): void
	update(next: CodeState): void
	slug(): string | null
	leave(): Promise<void>
	destroy(): void
}

// The editor session: an imperative bridge between the kernel client and a single
// `EditorScreen` render. It owns the screen's mutable view state and re-renders
// via `patch()`. `nav.onLeave`/`onDelete` hand control back to the gui shell's
// gallery router, and `onError` has it tell the user what failed.
export function createEditorView(
	client: Client<CodeApp>,
	render: (node: ReactNode) => void,
	nav: {
		onLeave: () => void
		onDelete: () => void
		onError: (title: string, error: unknown) => void
	},
	initial: CodeState
): EditorController {
	let live = true
	let started = false
	let view = initial
	let source: SourceView = { path: null, content: null, error: null }
	let readToken = 0
	// The run loop: at most one compile in flight. A request mid-run sets `rerun`;
	// `blocked` halts new runs while the editor tears down.
	const run = { active: null as Promise<void> | null, running: false, rerun: false, blocked: false }
	let editorPath: string | null = null
	let localDirty = false
	let split = 0.5
	let fileTreeOpen = true
	let previewSrc: string | null = null
	let previewSeq = 0
	// Run mode rebuilds on save. A failed rebuild keeps the last good mount, but a
	// failed first build returns the button to Run.
	let launched = false
	let mounted = false
	// Build and type diagnostics share one panel. File diagnostics also appear in
	// the editor.
	let problems: Diagnostic[] = []
	let installing = false
	let installLabel = 'Install'
	let iconUrl: string | null = null
	// Settings is a mode of the open editor, not a sibling screen — the
	// preview slot stays mounted so the live App keeps running underneath.
	let settings: { meta: ProjectMeta; form: Local<Settings, SettingsMessage> } | null = null

	const writer = createWriter(async (path, content) => {
		localDirty = false
		try {
			await client.write({ path, content })
			if (launched) await runBuild()
			else problemChecks.run()
		} catch {}
	}, 1000)
	const code = createEditor((content) => {
		if (!editorPath) return
		problemChecks.change()
		if (!localDirty) {
			localDirty = true
			patch()
		}
		writer.push(editorPath, content)
	})

	const refreshIcon = () => {
		void client
			.readIcon({})
			.then((url) => {
				if (!live) return
				iconUrl = typeof url === 'string' ? url : null
				patch()
			})
			.catch(() => {})
	}

	// Feed the editor the diagnostics for the file it currently shows. The engine
	// reports project-wide, keyed relative to the project ROOT (`src/app.ts`), while
	// the editor's `selectedPath` is relative to the `src/` dir (`app.ts`) — so match
	// the `src/`-prefixed form (and the bare form, in case a host keys it that way).
	const pushDiagnostics = () => {
		code.setDiagnostics(
			editorPath
				? problems.filter((p) => p.file === `src/${editorPath}` || p.file === editorPath)
				: []
		)
	}

	// Typecheck uses the same fetch and lock path as compile. Run already compiles,
	// so the background check only asks TypeScript and does not build twice.
	const problemChecks = createProblemChecks(
		async () => {
			try {
				return (await client.typecheck({})).diagnostics
			} catch (error) {
				return messageOf(error).includes('CAPABILITY_UNAVAILABLE')
					? []
					: [failedDiagnostic('typecheck', error)]
			}
		},
		(diagnostics) => {
			problems = diagnostics
			pushDiagnostics()
			patch()
		}
	)

	const install = () => {
		if (installing) return
		installing = true
		installLabel = 'Installing…'
		patch()
		void (async () => {
			try {
				await writer.drain()
				await client.install({})
				installLabel = 'Installed ✓'
				setTimeout(() => {
					if (!live) return
					installLabel = 'Install'
					patch()
				}, 1500)
			} catch (err) {
				installLabel = 'Install'
				nav.onError('Could not install the app', err)
			} finally {
				installing = false
				patch()
			}
		})()
	}

	// Export (Pack): drain pending writes, compile fresh, hand back the .zip.
	// The filename is the slug — display names collide and carry awkward
	// filename chars. The settings form owns the busy state, so this is just
	// the work; it throws on failure for the caller to surface.
	const exportZip = async () => {
		await writer.drain()
		const { zip } = await client.pack({})
		downloadZip(`${view.slug}.zip`, zip)
	}

	const startDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
		event.preventDefault()
		const handle = event.currentTarget
		const shell = handle.closest<HTMLElement>('.app-code-shell')
		if (!shell) return
		const rect = shell.getBoundingClientRect()
		const pointerId = event.pointerId
		const onMove = (move: PointerEvent) => {
			if (move.pointerId !== pointerId) return
			split = Math.min(0.85, Math.max(0.15, (move.clientX - rect.left) / rect.width))
			shell.style.setProperty('--app-code-split', `${split * 100}%`)
		}
		const stop = () => {
			handle.removeEventListener('pointermove', onMove)
			handle.removeEventListener('pointerup', stop)
			handle.removeEventListener('pointercancel', stop)
			handle.removeEventListener('lostpointercapture', stop)
		}
		handle.addEventListener('pointermove', onMove)
		handle.addEventListener('pointerup', stop)
		handle.addEventListener('pointercancel', stop)
		handle.addEventListener('lostpointercapture', stop)
		handle.setPointerCapture(pointerId)
	}

	const selectPath = (path: string) => {
		if (path === view.selectedPath) return
		writer.flush()
		void client.select({ path }).catch(() => {})
	}

	const runBuild = (): Promise<void> => {
		if (run.blocked) return run.active ?? Promise.resolve()
		if (run.running) {
			run.rerun = true
			return run.active ?? Promise.resolve()
		}
		run.running = true
		patch()
		run.active = (async () => {
			try {
				const result = await client.run({})
				if (launched && result.preview) mounted = true
				// A late run that resolves after Stop must not resurrect the preview.
				if (launched && result.preview?.kind === 'url') {
					const version = `${result.state.build?.hash ?? 'run'}-${++previewSeq}`
					previewSrc = versionedPreviewSrc(result.preview, version)
					patch()
				}
				if (!mounted) launched = false
				// `kind: 'window'` needs nothing here — the host opened the preview in its
				// own window, so app-code stays a plain editor.
			} catch (error) {
				if (!mounted) launched = false
				nav.onError('Could not run the app', error)
			} finally {
				run.running = false
				if (run.rerun && !run.blocked) {
					run.rerun = false
					await runBuild()
				} else {
					patch()
					problemChecks.run()
				}
			}
		})()
		return run.active
	}

	// Run/Stop. Run launches the live preview (compile + mount: a separate OS
	// window on frieren, an embedded url pane on Mac). Stop tears it down. Stop
	// waits out any in-flight run so the mount can't re-open behind the teardown.
	const runPreview = () => {
		if (launched) return
		launched = true
		patch()
		void runBuild()
	}
	const stopPreview = () => {
		if (!launched) return
		launched = false
		mounted = false
		previewSrc = null
		run.rerun = false
		patch()
		void (async () => {
			if (run.active) await run.active.catch(() => {})
			await client.stop({}).catch((error) => nav.onError('Could not stop the app', error))
		})()
	}

	const syncSource = () => {
		const path = view.selectedPath
		if (!path) {
			if (source.path !== null) readToken++
			source = { path: null, content: null, error: null }
			editorPath = null
			pushDiagnostics()
			return
		}
		if (source.path === path) return
		const token = ++readToken
		source = { path, content: null, error: null }
		void client
			.readFile({ path })
			.then((content) => {
				if (!live || token !== readToken) return
				source = { path, content, error: null }
				editorPath = path
				localDirty = false
				code.setDoc(content)
				pushDiagnostics()
				patch()
			})
			.catch((err) => {
				if (!live || token !== readToken) return
				source = { path, content: null, error: messageOf(err) }
				patch()
			})
	}

	// Load the manifest first, then flip to settings in one patch — no blank
	// flash, and the live preview keeps running behind the hidden shell.
	const openSettings = () => {
		if (settings) return
		void client
			.readMeta({})
			.then((meta) => {
				if (!live || settings) return
				const form = createLocal(settingsForm(meta), (effect, send) => {
					switch (effect.type) {
						case 'saveMeta':
							void client.saveMeta(effect.params).then(
								() => send({ type: 'close' }),
								(error) => send({ type: 'saveFailed', error: messageOf(error) })
							)
							return
						case 'export':
							void exportZip().then(
								() => send({ type: 'exported' }),
								(error) => send({ type: 'exported', error: messageOf(error) })
							)
							return
						case 'delete':
							return nav.onDelete()
						case 'close':
							return closeSettings()
					}
				})
				form.subscribe(patch)
				settings = { meta, form }
				patch()
			})
			.catch((err) => live && nav.onError('Could not open the settings', err))
	}
	// A late reply to a closed form is dropped.
	const closeSettings = () => {
		settings?.form.dispose()
		settings = null
		patch()
	}

	const send = (message: EditorMessage) => {
		switch (message.type) {
			case 'back':
				return nav.onLeave()
			case 'settings':
				return openSettings()
			case 'run':
				return runPreview()
			case 'stop':
				return stopPreview()
			case 'install':
				return install()
			case 'toggleFiles':
				fileTreeOpen = !fileTreeOpen
				return patch()
			case 'rescan':
				if (view.slug) void client.open({ slug: view.slug }).catch(() => {})
		}
	}

	const setIcon = (file: File) => {
		const reader = new FileReader()
		reader.onload = () => {
			if (!live || run.blocked) return
			const dataUrl = String(reader.result)
			iconUrl = dataUrl
			patch()
			void client.writeIcon({ dataUrl }).catch(() => {})
		}
		reader.readAsDataURL(file)
	}

	const patch = () => {
		if (!live) return
		render(
			<EditorScreen
				view={{
					app: view,
					source,
					status: launched ? statusOf(view, run.running) : 'idle',
					dirty: localDirty,
					filesOpen: fileTreeOpen,
					launched,
					installing,
					installLabel,
					problems,
					previewSrc
				}}
				send={send}
				code={code}
				iconUrl={iconUrl}
				split={split}
				settings={
					settings && (
						<View
							node={settingsScreen(settings.form.state, settings.meta, view.slug ?? '')}
							send={settings.form.send}
						/>
					)
				}
				onStart={controller.start}
				onSelectPath={selectPath}
				onDrag={startDrag}
				onIconFile={setIcon}
			/>
		)
	}

	const controller: EditorController = {
		start() {
			if (started || !live) return
			started = true
			patch()
			syncSource()
			refreshIcon()
		},
		render: patch,
		update(next) {
			view = next
			syncSource()
			patch()
		},
		slug: () => view.slug,
		async leave() {
			launched = false
			mounted = false
			run.blocked = true
			if (run.active) await run.active.catch(() => {})
			await writer.drain()
			await client.stop({}).catch(() => {})
		},
		destroy() {
			live = false
			settings?.form.dispose()
			readToken++
			problemChecks.stop()
			writer.flush()
			code.destroy()
		}
	}

	return controller
}

function versionedPreviewSrc(
	preview: Extract<DevkitPreview, { kind: 'url' }>,
	version?: string
): string {
	if (!version) return preview.src
	try {
		const url = new URL(preview.src, location.href)
		url.searchParams.set('v', version)
		return url.href
	} catch {
		return `${preview.src}${preview.src.includes('?') ? '&' : '?'}v=${encodeURIComponent(version)}`
	}
}

function failedDiagnostic(source: string, error: unknown): Diagnostic {
	return {
		file: '',
		range: {
			start: { line: 0, character: 0 },
			end: { line: 0, character: 0 }
		},
		severity: 'error',
		source,
		message: messageOf(error)
	}
}
