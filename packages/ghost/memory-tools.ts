import { bounded, fits, limits } from './budget.ts'
import { compactMemory } from './consolidation.ts'
import type { Layout } from './paths.ts'
import { names, noteId, readText } from './sections.ts'
import type { GhostDeps, Tool } from './types.ts'

const bytes = (text: string) => new TextEncoder().encode(text)
const string = { type: 'string', minLength: 1 }
const schema = (properties: Record<string, unknown>, ...required: string[]) => ({
	type: 'object',
	properties,
	required,
	additionalProperties: false
})

/** Home paths and the KB are bound by the host, never taken from a model argument. */
export function memoryTools(
	deps: GhostDeps,
	paths: Layout,
	append: (text: string) => Promise<void>
): Tool[] {
	if (!deps.home) return []
	const home = deps.home.volume
	const kb = deps.kb
	const locked = deps.withMemoryLock ?? (async <T>(write: () => Promise<T>) => write())
	const tools: Tool[] = []
	function register<P>(
		name: string,
		description: string,
		parameters: Tool['parameters'],
		run: (p: P, signal: AbortSignal) => Promise<string>
	) {
		tools.push({
			name,
			description,
			parameters,
			async execute(p, { signal }) {
				try {
					return { text: await run(p as P, signal) }
				} catch (error) {
					return { text: String(error), isError: true }
				}
			}
		})
	}

	register<{ text: string }>(
		'remember',
		'Keep a self-contained private observation in this task’s daily notes.',
		schema({ text: string }, 'text'),
		async ({ text }) => {
			await append(`- ${note(text)}`)
			return 'Noted privately.'
		}
	)
	const user = paths.userMemory
	if (user)
		register<{ text: string }>(
			'rememberUser',
			'Save a stable personal fact shared by ALL agents across projects.',
			schema({ text: string }, 'text'),
			async ({ text }, signal) => {
				const line = `- ${note(text)}`
				const old = (await readText(home, user)) ?? ''
				if (old.split('\n').includes(line)) return 'Already remembered.'
				const add = (core: string) => `${core.trimEnd()}\n${line}\n`.trimStart()
				let next = add(old)
				if (!fits(next, limits.shared - 100))
					next = add(
						await compactMemory({ models: deps.models, model: deps.settings?.model }, old, signal)
					)
				if (!fits(next, limits.shared - 20))
					throw new Error('Shared memory is full. Original kept.')
				return locked(async () => {
					if (((await readText(home, user)) ?? '') !== old)
						throw new Error('User memory changed. Retry.')
					await home.mkdir('/user', { recursive: true })
					await home.writeFile(user, bytes(next))
					return 'Saved to shared user memory.'
				})
			}
		)

	register<{ scope: string; path?: string }>(
		'recall',
		'Read a skill by its catalogue path, list or read this task’s daily notes, or browse the KB. Omit path to list the root.',
		schema(
			{ scope: { type: 'string', enum: ['skill', 'daily', ...(kb ? ['kb'] : [])] }, path: string },
			'scope'
		),
		async ({ scope, path = '/' }) => {
			const file = absolute(path)
			if (scope === 'kb' && !kb) throw new Error('No KB attached')
			if (scope === 'skill' && !paths.skills.some((dir) => file.startsWith(`${dir}/`)))
				throw new Error('Use a listed skill path')
			if (!['skill', 'daily', 'kb'].includes(scope)) throw new Error('Unknown scope')
			const target = scope === 'kb' && kb ? kb : home
			const key = scope === 'daily' ? paths.dailyDir + (file === '/' ? '' : file) : file
			const text = await readText(target, key)
			if (text === undefined && !(await target.exists(key))) throw new Error('No such entry')
			return bounded(text ?? (await names(target, key)).join('\n'), 4000, scope).text
		}
	)

	if (kb)
		register<{ path: string; text: string; source: string }>(
			'recordFact',
			'Append an established fact or attributed decision and its evidence to a Markdown page in this KB. Use the original wording when promoting a note.',
			schema({ path: string, text: string, source: string }, 'path', 'text', 'source'),
			async ({ path, text, source }) => {
				const file = absolute(path)
				if (!file.endsWith('.md') || !text.trim() || !source.trim() || /[\n\r]/.test(text + source))
					throw new Error('Supply a Markdown page, fact and source')
				const line = `- ${text.trim()} (source: ${source.trim()})`
				return locked(async () => {
					const old = await readText(kb, file)
					if (!old?.split('\n').includes(line)) {
						await kb.mkdir(file.slice(0, file.lastIndexOf('/')) || '/', { recursive: true })
						await kb.appendFile(file, bytes(`${(old && !old.endsWith('\n') ? '\n' : '') + line}\n`))
					}
					// Only retire an exact match after the KB has accepted the write.
					const match = text.trim().replace(/^- /, '')
					const core = await readText(home, paths.memory)
					if (core) {
						const next = core
							.split('\n')
							.filter((l) => l.trim().replace(/^- /, '') !== match)
							.join('\n')
						if (next !== core) await home.writeFile(paths.memory, bytes(next))
					}
					await home.mkdir(paths.dailyDir, { recursive: true })
					const receipts = `${paths.dailyDir}/promoted`
					const id = await noteId(match)
					if (!(await readText(home, receipts))?.split('\n').includes(id))
						await home.appendFile(receipts, bytes(`${id}\n`))
					return 'Recorded in the KB.'
				})
			}
		)
	return tools
}

function absolute(path: string) {
	if (
		path.includes('\\') ||
		path.includes('\0') ||
		path.split('/').some((s) => s === '..' || s === '.')
	)
		throw new Error('Invalid path')
	return `/${path.split('/').filter(Boolean).join('/')}`
}

function note(text: string) {
	const value = text.trim()
	if (!value || /(?:\.\.\/|\]\([^)]+\.md|\S+\.md\b)/i.test(value))
		throw new Error('Keep memory self-contained without file references')
	if (!fits(value, 500)) throw new Error('Summarize the observation first')
	return value
}
