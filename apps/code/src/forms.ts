// The rules of Code's two forms: the new project and the settings of the open one. Each
// window runs its own copy with `createLocal`, and the work they ask for comes back as a
// message.
import type { Part } from '@justfiles/app'
import type { Action } from '@justfiles/app/view'
import type { CodeApp } from './app.ts'
import { messageOf } from './gui-util.ts'
import { type ProjectMeta, type ProjectTemplate, slugifyName } from './projects.ts'

type Call = Action<CodeApp>

export type NewProject = {
	org: string
	name: string
	// What the user typed. Until then the identifier follows the name.
	id: string | null
	template: ProjectTemplate
	error: string
	creating: boolean
}

export type NewProjectMessage =
	| { type: 'name'; value: string }
	| { type: 'id'; value: string }
	| { type: 'template'; value: string }
	| { type: 'submit' }
	| { type: 'failed'; error: string }
	| { type: 'cancel' }

export type NewProjectEffect = Extract<Call, { type: 'create' }> | { type: 'cancel' }

export const projectId = ({ org, name, id }: NewProject) => id ?? `${org}.${slugifyName(name)}`

export const newProjectForm = (
	org: string
): Part<NewProject, NewProjectMessage, NewProjectEffect> => ({
	init: { org, name: '', id: null, template: 'plain', error: '', creating: false },
	update(state, message) {
		switch (message.type) {
			case 'name':
				return { state: { ...state, name: message.value } }
			case 'id':
				return { state: { ...state, id: message.value } }
			case 'template':
				return { state: { ...state, template: message.value === 'react' ? 'react' : 'plain' } }
			case 'submit': {
				if (state.creating) return { state }
				const name = state.name.trim()
				if (!name) return { state: { ...state, error: 'Name is required.' } }
				const params = { name, id: projectId(state).trim(), template: state.template }
				return {
					state: { ...state, error: '', creating: true },
					effect: { type: 'create', params }
				}
			}
			case 'failed':
				return { state: { ...state, error: message.error, creating: false } }
			case 'cancel':
				return { state, effect: message }
		}
	}
})

export type Settings = {
	name: string
	version: string
	description: string
	// The import map as the user types it, which need not be valid JSON yet.
	imports: string
	error: string
	saving: boolean
	exporting: boolean
	// Asking whether to delete the project.
	confirming: boolean
}

export type SettingsMessage =
	| { type: 'edit'; field: 'name' | 'version' | 'description' | 'imports'; value: string }
	// The identifier is read-only, so its field changes nothing.
	| { type: 'id'; value: string }
	| { type: 'save' }
	| { type: 'saveFailed'; error: string }
	| { type: 'export' }
	| { type: 'exported'; error?: string }
	| { type: 'confirm'; confirming: boolean }
	| { type: 'delete' }
	| { type: 'close' }

export type SettingsEffect =
	| Extract<Call, { type: 'saveMeta' }>
	| { type: 'export' }
	| { type: 'delete' }
	| { type: 'close' }

export const settingsForm = (
	meta: ProjectMeta
): Part<Settings, SettingsMessage, SettingsEffect> => ({
	init: {
		name: meta.name,
		version: meta.version ?? '',
		description: meta.description ?? '',
		imports: JSON.stringify(meta.imports ?? {}, null, 2),
		error: '',
		saving: false,
		exporting: false,
		confirming: false
	},
	update(state, message) {
		switch (message.type) {
			case 'edit':
				return { state: { ...state, [message.field]: message.value } }
			case 'id':
				return { state }
			case 'save': {
				if (state.saving) return { state }
				const name = state.name.trim()
				if (!name) return { state: { ...state, error: 'Name is required.' } }
				try {
					const params = {
						name,
						version: state.version.trim() || undefined,
						description: state.description.trim() || undefined,
						imports: parseImportMap(state.imports)
					}
					return {
						state: { ...state, error: '', saving: true },
						effect: { type: 'saveMeta', params }
					}
				} catch (error) {
					return { state: { ...state, error: messageOf(error) } }
				}
			}
			case 'saveFailed':
				return { state: { ...state, error: message.error, saving: false } }
			case 'export':
				if (state.exporting) return { state }
				return { state: { ...state, error: '', exporting: true }, effect: message }
			case 'exported':
				return { state: { ...state, error: message.error ?? state.error, exporting: false } }
			case 'confirm':
				return { state: { ...state, confirming: message.confirming } }
			case 'delete':
				return { state, effect: state.confirming ? message : undefined }
			case 'close':
				return { state, effect: message }
		}
	}
})

function parseImportMap(source: string): Record<string, string> {
	const value: unknown = JSON.parse(source)
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new Error('Browser imports must be a JSON object.')
	}
	for (const [specifier, url] of Object.entries(value)) {
		if (!specifier || typeof url !== 'string') {
			throw new Error('Each browser import must map a name to a URL string.')
		}
	}
	return value as Record<string, string>
}
