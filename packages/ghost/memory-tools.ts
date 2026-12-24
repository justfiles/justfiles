import { bounded, fits, limits } from './budget.ts'
import { compactMemory, MAX_DAYS } from './consolidation.ts'
import { names, readText } from './files.ts'
import { journalEntry, noteId, searchNotes, sourceId, sources } from './journal.ts'
import type { Layout } from './paths.ts'
import { DEFAULT_TIMEZONE, dayBefore, dayInTz } from './timezone.ts'
import type { GhostDeps, MemoryVolume, Tool, ToolResult } from './types.ts'

const bytes = (text: string) => new TextEncoder().encode(text)
const string = { type: 'string', minLength: 1 }
const schema = (properties: Record<string, unknown>, ...required: string[]) => ({
	type: 'object',
	properties,
	required,
	additionalProperties: false
})

/** A memory tool, given the KB of the turn it serves. */
export type KbTool = Omit<Tool, 'execute'> & {
	execute(
		params: unknown,
		ctx: Parameters<Tool['execute']>[1] & { kb?: MemoryVolume }
	): Promise<ToolResult>
}

/**
 * Home paths and the KB are bound by the host, never taken from a model argument: the KB is
 * that of the origin of the turn, and the KB tools are there when a turn can have one.
 */
export function memoryTools(
	deps: GhostDeps,
	paths: Layout,
	append: (text: string) => Promise<void>
): KbTool[] {
	if (!deps.home) return []
	const home = deps.home.volume
	const anyKb = !!deps.kb || !!deps.bind
	const locked = deps.withMemoryLock ?? (async <T>(write: () => Promise<T>) => write())
	const tools: KbTool[] = []
	function register<P>(
		name: string,
		description: string,
		parameters: Tool['parameters'],
		run: (p: P, signal: AbortSignal, kb?: MemoryVolume) => Promise<string>
	) {
		tools.push({
			name,
			description,
			parameters,
			async execute(p, { signal, kb }) {
				try {
					return { text: await run(p as P, signal, kb) }
				} catch (error) {
					return { text: String(error), isError: true }
				}
			}
		})
	}

	register<{ text: string }>(
		'remember',
		`Keep a self-contained private observation in ${paths.journal ? 'your journal' : 'this task’s daily notes'}.`,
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

	register<{ scope: string; path?: string; query?: string }>(
		'recall',
		paths.journal
			? 'Read a home skill by its catalogue path, list or read your journal across shells (/YYYY-MM-DD.md, /<shell>/YYYY-MM-DD.md or the cited source path), or browse the KB. Omit path to list the root. With scope daily, query finds the journal lines holding every word.'
			: 'Read a home skill by its catalogue path, list or read this task’s daily notes, or browse the KB. Omit path to list the root. With scope daily, query finds the note lines holding every word.',
		schema(
			{
				scope: { type: 'string', enum: ['skill', 'daily', ...(anyKb ? ['kb'] : [])] },
				path: string,
				query: string
			},
			'scope'
		),
		async ({ scope, path = '/', query }, _signal, kb) => {
			const file = absolute(path)
			if (scope === 'kb' && !kb) throw new Error(NO_KB)
			if (scope === 'skill' && !paths.skills.some((dir) => file.startsWith(`${dir}/`)))
				throw new Error('Use a listed skill path')
			if (!['skill', 'daily', 'kb'].includes(scope)) throw new Error('Unknown scope')
			if (query !== undefined) {
				if (scope !== 'daily') throw new Error('query searches daily notes only')
				return bounded(await searchNotes(home, paths, query, 30), 4000, scope).text
			}
			if (scope === 'daily' && paths.journal)
				return bounded(await journalEntry(home, paths, file), 4000, scope).text
			const target = scope === 'kb' && kb ? kb : home
			const key = scope === 'daily' ? paths.dailyDir + (file === '/' ? '' : file) : file
			const text = await readText(target, key)
			if (text === undefined && !(await target.exists(key))) throw new Error('No such entry')
			return bounded(text ?? (await names(target, key)).join('\n'), 4000, scope).text
		}
	)

	if (anyKb)
		register<{ path: string; text: string; source: string }>(
			'recordFact',
			'Append an established fact or attributed decision and its evidence to a Markdown page in the KB of this request. Use the original wording when promoting a note.',
			schema({ path: string, text: string, source: string }, 'path', 'text', 'source'),
			async ({ path, text, source }, _signal, kb) => {
				// Only the KB of the request: never one selected before or after it.
				if (!kb) throw new Error(NO_KB)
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
					const id = await noteId(match)
					const receipts = paths.receipts(deps.shell.id)
					const held = (await readText(home, receipts))?.split('\n') ?? []
					const fresh = paths.journal
						? (await promotedFrom(match)).map((source) => `${id} ${source}`)
						: [id]
					const lines = fresh.filter((line) => !held.includes(line))
					if (lines.length > 0) {
						await home.mkdir(receipts.slice(0, receipts.lastIndexOf('/')), { recursive: true })
						await home.appendFile(receipts, bytes(`${lines.join('\n')}\n`))
					}
					return 'Recorded in the KB.'
				})
			}
		)
	return tools

	/**
	 * The files of notes holding `match` as a line, as receipts name them: of today and of every
	 * finished day consolidation can still take.
	 */
	async function promotedFrom(match: string): Promise<string[]> {
		const days = [dayInTz(new Date(), deps.settings?.timeZone ?? DEFAULT_TIMEZONE)]
		while (days.length <= MAX_DAYS) days.unshift(dayBefore(days[0] as string))
		const found: string[] = []
		for (const { path } of await sources(home, paths, days)) {
			const text = (await readText(home, path)) ?? ''
			if (text.split('\n').some((line) => line.trim().replace(/^- /, '') === match))
				found.push(sourceId(paths, path))
		}
		return found
	}
}

const NO_KB = 'No KB is attached to this request.'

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
