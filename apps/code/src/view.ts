// Code's four screens as data: the gallery, the two forms and the editor. editor-screen.tsx
// draws the editor's surfaces, which are what only a browser can show.
import type { Diagnostic } from '@justfiles/app/capabilities/devkit'
import { button, choice, field, stack, surface, text, type ViewNode } from '@justfiles/app/view'
import type { CodeState, CodeStatus } from './app.ts'
import {
	type NewProject,
	type NewProjectMessage,
	projectId,
	type Settings,
	type SettingsMessage
} from './forms.ts'
import type { Project, SourceView } from './gui-util.ts'
import type { ProjectMeta } from './projects.ts'

export type GalleryMessage = { type: 'new' } | { type: 'open'; slug: string }

export function galleryScreen(projects: Project[]): ViewNode<GalleryMessage> {
	const create = button(
		{ name: 'new-project', kind: 'primary', press: { type: 'new' } },
		'+ New Project'
	)
	return stack(
		{ name: 'screen' },
		stack({ name: 'head', axis: 'row' }, text('Projects', { heading: 1 }), create),
		projects.length === 0
			? stack(
					{ name: 'empty', align: 'center' },
					text('No projects yet', { strong: true }),
					text('Create your first app to get started.', { name: 'empty-copy' }),
					text('Use the platform SDK, or add pinned browser packages from esm.sh.', {
						name: 'empty-copy'
					}),
					create
				)
			: stack(
					{ name: 'projects' },
					...projects.map((project) =>
						projectRow(
							project,
							projects.some(({ name, slug }) => name === project.name && slug !== project.slug)
						)
					)
				)
	)
}

// Names may repeat, and then the identifier tells them apart.
function projectRow({ slug, name }: Project, duplicate: boolean): ViewNode<GalleryMessage> {
	return button(
		{ key: slug, name: 'project', kind: 'plain', press: { type: 'open', slug } },
		stack({}, text(name, { strong: true }), duplicate && text(slug, { name: 'project-slug' })),
		text('›', { name: 'chevron' })
	)
}

export function newProjectScreen(state: NewProject): ViewNode<NewProjectMessage> {
	const submit = { type: 'submit' } as const
	return stack(
		{ name: 'screen' },
		stack(
			{ name: 'head', axis: 'row' },
			button({ name: 'cancel', kind: 'ghost', press: { type: 'cancel' } }, '‹ Cancel'),
			text('New Project', { heading: 1 }),
			button({ name: 'create', kind: 'primary', disabled: state.creating, press: submit }, 'Create')
		),
		stack(
			{ name: 'form' },
			field({
				name: 'name',
				label: 'Name',
				showLabel: true,
				autofocus: true,
				change: { type: 'name', value: state.name },
				submit
			}),
			stack(
				{},
				field({
					name: 'id',
					label: 'Bundle Identifier',
					showLabel: true,
					describedBy: 'id-hint',
					change: { type: 'id', value: projectId(state) },
					submit
				}),
				hint('Use your GitHub user or organization: <github-login>.<app>', 'id-hint')
			),
			choice({
				name: 'template',
				label: 'Template',
				showLabel: true,
				options: [
					{ value: 'plain', label: 'Plain DOM' },
					{ value: 'react', label: 'React' }
				],
				change: { type: 'template', value: state.template }
			}),
			hint(
				'Projects can use pinned browser packages from esm.sh. Add package URLs in Project Settings.'
			),
			formError(state.error)
		)
	)
}

// `meta` is what the form was opened with.
export function settingsScreen(
	state: Settings,
	meta: ProjectMeta,
	slug: string
): ViewNode<SettingsMessage> {
	const save = { type: 'save' } as const
	const jsx = meta.compiler?.jsx === 'react-jsx' ? ' This project uses automatic React JSX.' : ''
	return stack(
		{ name: 'screen' },
		stack(
			{ name: 'head', axis: 'row' },
			button({ name: 'cancel', kind: 'ghost', press: { type: 'close' } }, '‹ Cancel'),
			text('Project Settings', { heading: 1 }),
			button({ name: 'save', kind: 'primary', disabled: state.saving, press: save }, 'Save')
		),
		stack(
			{ name: 'form' },
			field({
				name: 'name',
				label: 'Name',
				showLabel: true,
				change: { type: 'edit', field: 'name', value: state.name },
				submit: save
			}),
			stack(
				{},
				field({
					name: 'id',
					label: 'Bundle Identifier (fixed)',
					showLabel: true,
					readOnly: true,
					describedBy: 'id-hint',
					change: { type: 'id', value: slug },
					submit: save
				}),
				hint('Set once at creation · the folder is the id.', 'id-hint')
			),
			field({
				name: 'version',
				label: 'Version (optional)',
				showLabel: true,
				change: { type: 'edit', field: 'version', value: state.version },
				submit: save
			}),
			field({
				name: 'description',
				label: 'Description (optional)',
				showLabel: true,
				multiline: true,
				change: { type: 'edit', field: 'description', value: state.description }
			}),
			stack(
				{},
				field({
					name: 'imports',
					label: 'Browser imports',
					showLabel: true,
					multiline: true,
					spellcheck: false,
					describedBy: 'imports-hint',
					change: { type: 'edit', field: 'imports', value: state.imports }
				}),
				hint(
					`Enter a JSON object of bare imports and pinned https://esm.sh URLs.${jsx}`,
					'imports-hint'
				)
			),
			formError(state.error)
		),
		stack(
			{ name: 'settings-actions', axis: 'row' },
			button(
				{ name: 'export', disabled: state.exporting, press: { type: 'export' } },
				state.exporting ? 'Exporting…' : 'Export as .zip'
			),
			state.confirming
				? stack(
						{ name: 'confirm', axis: 'row', gap: 'medium' },
						text('Delete this project?'),
						button(
							{ name: 'keep', kind: 'ghost', press: { type: 'confirm', confirming: false } },
							'Cancel'
						),
						button({ name: 'delete', kind: 'danger', press: { type: 'delete' } }, 'Delete')
					)
				: button(
						{
							name: 'ask-delete',
							kind: 'danger',
							press: { type: 'confirm', confirming: true }
						},
						'Delete Project'
					)
		)
	)
}

const hint = (value: string, anchor?: string) => text(value, { name: 'hint', anchor })

// Always there, so an error moves nothing and is read out when it comes.
const formError = (error: string) => stack({ name: 'form-error', role: 'alert' }, text(error))

// What the editor shows, from the app's state and the editor session's own.
export type EditorView = {
	app: CodeState
	source: SourceView
	status: CodeStatus
	// The shown file has edits that are not on disk yet.
	dirty: boolean
	filesOpen: boolean
	launched: boolean
	installing: boolean
	installLabel: string
	problems: Diagnostic[]
	// The running draft, when this host shows it beside the source.
	previewSrc: string | null
}

export type EditorMessage =
	| { type: 'back' }
	| { type: 'settings' }
	| { type: 'chooseIcon' }
	| { type: 'run' }
	| { type: 'stop' }
	| { type: 'install' }
	| { type: 'toggleFiles' }
	| { type: 'rescan' }

const STATUS: Record<CodeStatus, string> = {
	idle: 'Idle',
	updating: 'Updating',
	building: 'Building',
	live: 'Live',
	'needs-fixes': 'Needs fixes',
	crashed: 'Crashed'
}

export function editorScreen(view: EditorView): ViewNode<EditorMessage> {
	const { previewSrc } = view
	return stack(
		{ name: 'editor' },
		toolbar(view),
		stack(
			{ name: 'content', axis: 'row', align: 'stretch', grow: true },
			source(view),
			previewSrc !== null && surface({ name: 'split' }),
			previewSrc !== null && surface({ name: 'preview', id: previewSrc })
		),
		feedback(view)
	)
}

function toolbar(view: EditorView): ViewNode<EditorMessage> {
	const { app, status, launched, installing, installLabel } = view
	return stack(
		{ name: 'toolbar', axis: 'row', gap: 'medium' },
		stack(
			{ axis: 'row', gap: 'medium', grow: true },
			button({ name: 'back', kind: 'ghost', press: { type: 'back' } }, '‹ Projects'),
			button({ name: 'settings', hint: 'Project settings', press: { type: 'settings' } }, '⚙'),
			button(
				{ name: 'choose-icon', kind: 'plain', hint: 'Set app icon', press: { type: 'chooseIcon' } },
				surface({ name: 'icon' })
			),
			text(app.name || app.slug || '', { name: 'project-name', truncate: true })
		),
		stack({ name: 'status' }, text(`● ${STATUS[status]}`, { name: status })),
		stack(
			{ axis: 'row', gap: 'medium', grow: true, justify: 'end' },
			launched
				? button({ name: 'stop', press: { type: 'stop' } }, '■ Stop')
				: button({ name: 'run', press: { type: 'run' } }, '▶ Run'),
			button(
				{ name: 'install', kind: 'primary', disabled: installing, press: { type: 'install' } },
				installLabel
			)
		)
	)
}

function source(view: EditorView): ViewNode<EditorMessage> {
	const { app, dirty, filesOpen } = view
	const message = sourceMessage(view)
	return stack(
		{ name: 'source' },
		stack(
			{ name: 'source-bar', axis: 'row', gap: 'medium' },
			button(
				{
					name: 'toggle-files',
					pressed: filesOpen,
					hint: filesOpen ? 'Hide file tree' : 'Show file tree',
					press: { type: 'toggleFiles' }
				},
				'Files'
			),
			stack(
				{ name: 'path', axis: 'row', grow: true },
				dirty && text('●', { name: 'dirty' }),
				text(app.selectedPath ?? 'No file selected', { truncate: true })
			),
			button(
				{
					name: 'rescan',
					kind: 'ghost',
					hint: 'Rescan project files',
					press: { type: 'rescan' }
				},
				'⟳'
			)
		),
		stack(
			{ name: 'source-body', axis: 'row', align: 'stretch', grow: true },
			surface({ name: 'files' }),
			stack(
				{ name: 'editor-pane', grow: true },
				surface({ name: 'code' }),
				message &&
					text(message.text, { name: 'source-message', tone: message.error ? 'danger' : 'muted' })
			)
		)
	)
}

// What stands in for the code until the selected file has loaded.
export function sourceMessage({
	app,
	source
}: Pick<EditorView, 'app' | 'source'>): { text: string; error: boolean } | null {
	const { selectedPath } = app
	if (selectedPath && source.path === selectedPath && source.content !== null) return null
	if (app.files.length === 0) return { text: 'Empty project.', error: false }
	if (!selectedPath) return { text: 'Select a file to edit.', error: false }
	if (source.error) return { text: source.error, error: true }
	return { text: 'Loading…', error: false }
}

// The last build, and the problems found in the source.
function feedback({ app: { build }, problems }: EditorView): ViewNode<EditorMessage> | null {
	const diagnostics = problems.length > 0 ? problems.map(diagnostic) : (build?.diagnostics ?? [])
	if (!build && diagnostics.length === 0) return null
	return stack(
		{ name: 'feedback' },
		build &&
			text(build.message, { name: 'build', tone: build.result === 'ok' ? undefined : 'danger' }),
		diagnostics.length > 0 && text(diagnostics.join('\n'), { name: 'diagnostics', tone: 'danger' })
	)
}

function diagnostic({ severity, source, code, file, range, message }: Diagnostic): string {
	const label = `[${severity} ${source}${code ? ` ${code}` : ''}]`
	if (!file) return `${label} ${message}`
	const { line, character } = range.start
	return `${file}:${line + 1}:${character + 1} ${label} ${message}`
}
