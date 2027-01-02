import { createLocal, type Local } from '@justfiles/app'
import { defineGUI } from '@justfiles/app/browser'
import { View } from '@justfiles/app/react'
import { type ReactNode, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import type { CodeApp } from './app'
import { createEditorView, type EditorController } from './editor-view'
import { type NewProject, type NewProjectMessage, newProjectForm } from './forms'
import guiCss from './gui.css?inline'
import { messageOf, type Project, stateOrInitial } from './gui-util'
import { type GalleryMessage, galleryScreen, newProjectScreen } from './view'

// The shell is a three-view local state machine over the kernel client. The
// gallery is a pure screen derived from `view`. The new-project form runs its own
// rules (`forms.ts`) until the shell leaves it. The editor is a stateful controller
// that owns its own ephemeral view state (see `createEditorView`) and drives its own
// renders. Durable, shared, agent-visible state — the open project (`slug`) and the
// source/app view — lives in the kernel reducer, not here; this union only tracks
// what the webview is showing.
type Shown =
	| { kind: 'gallery'; projects: Project[] }
	| { kind: 'newProject'; form: Local<NewProject, NewProjectMessage> }
	| { kind: 'editor'; controller: EditorController }

export const gui = defineGUI<CodeApp>({
	mount(root, _state, ctx) {
		const styleEl = document.createElement('style')
		styleEl.textContent = guiCss
		document.head.append(styleEl)

		const reactRoot = createRoot(root)
		let mounted = true
		// One transition at a time: open/leave/delete each touch the kernel and the
		// editor lifecycle, so they must not interleave.
		let busy = false
		let view: Shown = { kind: 'gallery', projects: [] }

		const org = () => {
			try {
				const publisher = localStorage.getItem('app-code.org')
				return publisher && !publisher.includes('.') ? publisher : 'github-user'
			} catch {
				return 'github-user'
			}
		}
		const rememberOrg = (id: string) => {
			try {
				const prefix = id.split('.').slice(0, -1).join('.')
				if (prefix) localStorage.setItem('app-code.org', prefix)
			} catch {}
		}

		// The host draws this one: a sandboxed frame has no `alert` of its own.
		const report = (title: string, error: unknown) => {
			if (mounted) void ctx.dialog.alert({ title, body: messageOf(error) }).catch(() => {})
		}

		// Low-level: write a node to the root. The editor controller calls this
		// directly — it patches far more often than the shell changes view.
		const paintNode = (node: ReactNode) => {
			if (mounted) reactRoot.render(<StrictMode>{node}</StrictMode>)
		}

		// The single render: derive the surface from `view`. The editor branch hands
		// off to the controller, which paints its own `EditorScreen`. The keys keep one
		// screen from inheriting the controls of the last.
		const paint = () => {
			if (view.kind === 'gallery')
				paintNode(<View key="gallery" node={galleryScreen(view.projects)} send={choose} />)
			else if (view.kind === 'newProject')
				paintNode(
					<View key="new-project" node={newProjectScreen(view.form.state)} send={view.form.send} />
				)
			else view.controller.render()
		}

		const show = (next: Shown) => {
			if (view.kind === 'newProject') view.form.dispose()
			view = next
			paint()
		}

		const choose = (message: GalleryMessage) => {
			if (message.type === 'new') toNewProject()
			else void openProject(message.slug)
		}

		// Only the screen still waiting for a reply takes it: `view` is the new gallery
		// from here on, though what it replaces stays drawn until the list arrives.
		const toGallery = async () => {
			if (view.kind === 'newProject') view.form.dispose()
			const gallery: Shown = { kind: 'gallery', projects: [] }
			view = gallery
			try {
				gallery.projects = await ctx.client.listProjects({})
			} catch {}
			if (mounted && view === gallery) paint()
		}

		const toNewProject = () => {
			if (busy) return
			const form = createLocal(newProjectForm(org()), async (effect, send) => {
				if (effect.type === 'cancel') {
					if (!busy) await toGallery()
					return
				}
				try {
					const { slug } = await ctx.client.create(effect.params)
					if (mounted && view === shown) {
						rememberOrg(effect.params.id)
						await openProject(slug)
					}
					// Canceled, but created all the same: the gallery has one more to list.
					else if (mounted && view.kind === 'gallery' && !busy) await toGallery()
				} catch (error) {
					send({ type: 'failed', error: messageOf(error) })
				}
			})
			form.subscribe(paint)
			const shown: Shown = { kind: 'newProject', form }
			show(shown)
		}

		const openProject = async (slug: string) => {
			if (busy) return
			busy = true
			try {
				const next = await ctx.client.open({ slug })
				if (!mounted) return
				const controller = createEditorView(
					ctx.client,
					paintNode,
					{
						onLeave: () => void leaveEditor(false),
						onDelete: () => void leaveEditor(true),
						onError: report
					},
					stateOrInitial(next)
				)
				show({ kind: 'editor', controller })
			} catch (err) {
				if (!mounted) return
				report('Could not open the project', err)
				await toGallery()
			} finally {
				busy = false
			}
		}

		// Leave the editor: tear it down (block runs → await the in-flight run +
		// drain → stop → close), then return to the gallery. `view` drops out of the
		// editor first (mirroring the old `editor = null`) so a late state push is
		// ignored instead of hitting the dying controller. Deleting the project removes
		// its folder after that, so no run re-mounts and no watch lingers. Its slug is
		// captured before `close` clears it (the procedure must take it as a param).
		const leaveEditor = async (remove: boolean) => {
			if (busy || view.kind !== 'editor') return
			busy = true
			const controller = view.controller
			const slug = controller.slug()
			view = { kind: 'gallery', projects: [] }
			try {
				await controller.leave()
				await ctx.client.close({}).catch(() => {})
				if (remove && slug) await ctx.client.remove({ slug })
			} catch (err) {
				report(remove ? 'Could not delete the project' : 'Could not close the project', err)
			} finally {
				controller.destroy()
				busy = false
			}
			if (mounted) await toGallery()
		}

		void (async () => {
			await ctx.client.close({}).catch(() => {})
			if (mounted) await toGallery()
		})()

		return {
			update(next) {
				if (view.kind === 'editor') view.controller.update(stateOrInitial(next))
			},
			unmount() {
				mounted = false
				if (view.kind === 'editor') view.controller.destroy()
				if (view.kind === 'newProject') view.form.dispose()
				reactRoot.unmount()
				styleEl.remove()
			}
		}
	}
})
