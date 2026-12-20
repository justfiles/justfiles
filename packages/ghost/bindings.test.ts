import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai'
import { type Volume, volume } from '@justfiles/fs'
import { memStore } from '@justfiles/fs/mem'
import { describe, expect, it, vi } from 'vitest'
import { type Ghost, type Origin, openGhost, type Tool } from './index.ts'
import { openNodeSqliteState } from './state/node-sqlite.ts'
import {
	calls,
	dec,
	depsOn,
	faux,
	gate,
	open,
	put,
	stateFile,
	systemPrompt,
	toolResults
} from './test-support.ts'
import type { GhostDeps } from './types.ts'

const HOME = '/Users/me'
const WORK = `${HOME}/work`
const PERSONAL = `${HOME}/personal`
/** Two roots, each with its own KB; both hold `notes.md` and `src/notes.md`. */
const justfiles: Origin = {
	from: 'Emacs',
	workspace: `${HOME}/dev/justfiles`,
	cwd: '/',
	kb: { path: WORK, name: 'work' }
}
const ken: Origin = { from: 'Emacs', workspace: `${HOME}/c/ken`, cwd: '/', kb: { path: PERSONAL } }

/** A host with both roots and KBs, which logs what it opens and releases. */
async function host() {
	const roots: Record<string, Volume> = {
		[justfiles.workspace as string]: volume(memStore()),
		[ken.workspace as string]: volume(memStore())
	}
	const kbs: Record<string, Volume> = {
		[WORK]: volume(memStore()),
		[PERSONAL]: volume(memStore())
	}
	for (const [root, world] of Object.entries(roots)) {
		await put(world, '/notes.md', `notes of ${root}`)
		await put(world, '/src/notes.md', `source notes of ${root}`)
	}
	const log: string[] = []
	const bind: NonNullable<GhostDeps['bind']> = {
		async open({ workspace, kb }) {
			const world = roots[workspace]
			if (world === undefined) throw new Error(`The workspace ${workspace} is not there.`)
			log.push(`open ${workspace}`)
			return {
				volume: world,
				kb: kb ? kbs[kb.path] : undefined,
				release: async () => {
					log.push(`release ${workspace}`)
				}
			}
		}
	}
	return { roots, kbs, log, bind }
}

/** A ghost with a home that binds each turn through `bind`; `decoy` is its single Volume. */
async function ghostOn(
	path: string,
	bind: GhostDeps['bind'],
	{ tools, decoy }: { tools?: Tool[]; decoy?: Volume } = {}
): Promise<Ghost> {
	const ghost = await openGhost({
		...depsOn(await openNodeSqliteState(path), volume(memStore()), tools),
		volume: decoy,
		home: { volume: volume(memStore()), agent: 'main' },
		bind,
		userHome: HOME
	})
	open.push(ghost)
	return ghost
}

/** Settles once an input waits behind the one being answered. */
function queued(ghost: Ghost): Promise<void> {
	return new Promise((resolve) => {
		const stop = ghost.watch((event) => {
			if (event.type === 'status' && event.status.queued > 0) {
				stop()
				resolve()
			}
		})
	})
}

const read = (world: Volume, path: string) => world.readFile(path).then(dec)
const texts = (ghost: Ghost) => toolResults(ghost).map(({ name, text }) => `${name}: ${text}`)

describe('a turn bound to its origin', () => {
	it('reads and writes only the root each ask came from, as roots alternate', async () => {
		const { roots, log, bind } = await host()
		const ghost = await ghostOn(':memory:', bind)
		const work = (content: string) => [
			...calls(['read', { path: 'notes.md' }], ['write', { path: 'out.md', content }]),
			fauxAssistantMessage(`${content} done`)
		]
		faux.setResponses([
			...work('J'),
			...work('K'),
			...calls(['read', { path: 'out.md' }]),
			fauxAssistantMessage('Still J.')
		])

		await ghost.ask('Note it.', { id: 'a', origin: justfiles })
		await ghost.ask('Note it here.', { id: 'b', origin: ken })
		await ghost.ask('What did we note?', { id: 'c', origin: justfiles })

		expect(texts(ghost)).toEqual([
			`read: notes of ${justfiles.workspace}`,
			expect.stringMatching(/^write: /),
			`read: notes of ${ken.workspace}`,
			expect.stringMatching(/^write: /),
			'read: J'
		])
		expect(await read(roots[justfiles.workspace as string] as Volume, '/out.md')).toBe('J')
		expect(await read(roots[ken.workspace as string] as Volume, '/out.md')).toBe('K')
		// Each turn opened its own, and gave it back once it ended.
		await vi.waitFor(() =>
			expect(log).toEqual([
				`open ${justfiles.workspace}`,
				`release ${justfiles.workspace}`,
				`open ${ken.workspace}`,
				`release ${ken.workspace}`,
				`open ${justfiles.workspace}`,
				`release ${justfiles.workspace}`
			])
		)
	})

	it('records a fact only in the KB of its ask, tells a detached ask it has none', async () => {
		const { kbs, bind } = await host()
		const ghost = await ghostOn(':memory:', bind)
		const prompts: string[] = []
		const record = (text: string) => [
			(context: { messages: readonly object[] }) => {
				prompts.push(systemPrompt(context))
				return fauxAssistantMessage(
					fauxToolCall('recordFact', { path: '/facts.md', text, source: 'the user' }),
					{ stopReason: 'toolUse' }
				)
			},
			...calls(['recall', { scope: 'kb', path: '/facts.md' }]),
			fauxAssistantMessage('Recorded.')
		]
		faux.setResponses([
			...record('Justfiles uses pnpm.'),
			...record('Ken uses make.'),
			...record('Nobody uses npm.')
		])

		await ghost.ask('Record it.', { id: 'a', origin: justfiles })
		await ghost.ask('Record it.', { id: 'b', origin: ken })
		await ghost.ask('Record it.', { id: 'c', origin: { ...justfiles, kb: null } })

		expect(await read(kbs[WORK] as Volume, '/facts.md')).toBe(
			'- Justfiles uses pnpm. (source: the user)\n'
		)
		expect(await read(kbs[PERSONAL] as Volume, '/facts.md')).toBe(
			'- Ken uses make. (source: the user)\n'
		)
		expect(texts(ghost)).toEqual([
			'recordFact: Recorded in the KB.',
			'recall: - Justfiles uses pnpm. (source: the user)\n',
			'recordFact: Recorded in the KB.',
			'recall: - Ken uses make. (source: the user)\n',
			'recordFact: Error: No KB is attached to this request.',
			'recall: Error: No KB is attached to this request.'
		])
		// The prompt says which: with a KB twice, then none.
		expect(prompts.map((prompt) => prompt.includes('Consult the KB on demand'))).toEqual([
			true,
			true,
			false
		])
		expect(prompts[2]).toContain('No KB attached.')
	})

	it('keeps a blocked call in its root while an ask from another waits', async () => {
		const { roots, log, bind } = await host()
		const { wait: writing, resolve: started } = gate()
		const { wait: held, resolve: release } = gate()
		const justfilesRoot = roots[justfiles.workspace as string] as Volume
		roots[justfiles.workspace as string] = new Proxy(justfilesRoot, {
			get(target, key) {
				if (key !== 'writeFile') return Reflect.get(target, key)
				return async (...args: Parameters<Volume['writeFile']>) => {
					started()
					await held
					return target.writeFile(...args)
				}
			}
		})
		const ghost = await ghostOn(':memory:', bind)
		faux.setResponses([
			...calls(['write', { path: 'out.md', content: 'J' }]),
			fauxAssistantMessage('J done'),
			...calls(['write', { path: 'out.md', content: 'K' }]),
			fauxAssistantMessage('K done')
		])

		const first = ghost.ask('Write it.', { id: 'a', origin: justfiles })
		await writing
		const second = ghost.ask('Write it here.', { id: 'b', origin: ken })
		await vi.waitFor(() => expect(log).toEqual([`open ${justfiles.workspace}`]))
		release()

		expect(await first).toMatchObject({ text: 'J done' })
		expect(await second).toMatchObject({ text: 'K done' })
		expect(await read(justfilesRoot, '/out.md')).toBe('J')
		expect(await read(roots[ken.workspace as string] as Volume, '/out.md')).toBe('K')
		await vi.waitFor(() =>
			expect([...log].sort()).toEqual(
				[
					`open ${justfiles.workspace}`,
					`release ${justfiles.workspace}`,
					`open ${ken.workspace}`,
					`release ${ken.workspace}`
				].sort()
			)
		)
	})

	it('reads a late build in its own root, and nothing else', async () => {
		const { roots, log, bind } = await host()
		const ghost = await ghostOn(':memory:', bind)
		let read = ''
		faux.setResponses([
			fauxAssistantMessage('Asked in Justfiles.'),
			fauxAssistantMessage(
				[
					fauxToolCall('read_source', { path: 'notes.md' }),
					fauxToolCall('write', { path: 'out.md', content: 'x' })
				],
				{ stopReason: 'toolUse' }
			),
			(context) => {
				read = JSON.stringify(context.messages.slice(-2))
				return fauxAssistantMessage(fauxToolCall('stay_silent', {}), { stopReason: 'toolUse' })
			}
		])

		await ghost.ask('Anything here?', { id: 'a', origin: justfiles })
		const build: Origin = { ...ken, from: 'Build', cwd: '/src' }
		expect(await ghost.observe('$ make\nmake: *** Error 1', { id: 'o', origin: build })).toEqual({
			id: 'o',
			status: 'silent'
		})

		expect(read).toContain(`source notes of ${ken.workspace}`)
		expect(read).not.toContain(justfiles.workspace)
		for (const world of Object.values(roots)) expect(await world.exists('/src/out.md')).toBe(false)
		// The ask used no tool, so only the observation opened its root.
		await vi.waitFor(() =>
			expect(log).toEqual([`open ${ken.workspace}`, `release ${ken.workspace}`])
		)
	})

	it('resumes a turn cut off by a restart in its own root, then the queued one in its', async () => {
		const path = stateFile()
		const { roots, bind } = await host()
		const { wait: holding, resolve: holds } = gate()
		const hold: Tool = {
			name: 'hold',
			description: 'Wait until stopped.',
			parameters: { type: 'object', properties: {} },
			execute: (_params, { signal }) => {
				holds()
				return new Promise((_resolve, reject) => {
					signal.addEventListener('abort', () => reject(signal.reason))
				})
			}
		}
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('hold', {}), { stopReason: 'toolUse' }),
			...calls(['write', { path: 'out.md', content: 'J' }]),
			fauxAssistantMessage('J done'),
			...calls(['write', { path: 'out.md', content: 'K' }]),
			fauxAssistantMessage('K done')
		])

		const first = await ghostOn(path, bind, { tools: [hold] })
		const cut = expect(first.ask('Write it.', { id: 'a', origin: justfiles })).rejects.toThrow()
		await holding
		const waiting = queued(first)
		const lost = expect(first.ask('Write it here.', { id: 'b', origin: ken })).rejects.toThrow()
		await waiting
		await first.close()
		await Promise.all([cut, lost])

		const second = await ghostOn(path, bind, { tools: [hold] })
		const [a, b] = await Promise.all([
			second.ask('Write it.', { id: 'a', origin: justfiles }),
			second.ask('Write it here.', { id: 'b', origin: ken })
		])

		expect(a).toMatchObject({ text: 'J done' })
		expect(b).toMatchObject({ text: 'K done' })
		expect(await read(roots[justfiles.workspace as string] as Volume, '/out.md')).toBe('J')
		expect(await read(roots[ken.workspace as string] as Volume, '/out.md')).toBe('K')
	})

	it('fails a call whose root is gone, never acting elsewhere, and binds the next turn', async () => {
		const { roots, log, bind } = await host()
		const decoy = volume(memStore())
		const ghost = await ghostOn(':memory:', bind, { decoy })
		faux.setResponses([
			...calls(
				['write', { path: 'out.md', content: 'lost' }],
				[
					'recordFact',
					{
						path: '/facts.md',
						text: 'Lost.',
						source: 'the user'
					}
				]
			),
			fauxAssistantMessage('Gone.'),
			...calls(['write', { path: 'out.md', content: 'J' }]),
			fauxAssistantMessage('J done')
		])

		const gone = { ...justfiles, workspace: `${HOME}/dev/gone` }
		await ghost.ask('Write it.', { id: 'a', origin: gone })
		await ghost.ask('Write it.', { id: 'b', origin: justfiles })

		expect(texts(ghost).slice(0, 2)).toEqual([
			`write: The workspace ${HOME}/dev/gone is not there.`,
			`recordFact: The workspace ${HOME}/dev/gone is not there.`
		])
		expect(await decoy.exists('/out.md')).toBe(false)
		expect(await read(roots[justfiles.workspace as string] as Volume, '/out.md')).toBe('J')
		await vi.waitFor(() =>
			expect(log).toEqual([`open ${justfiles.workspace}`, `release ${justfiles.workspace}`])
		)
	})

	it('releases a turn aborted while it holds its root', async () => {
		const { log, bind } = await host()
		const ghost = await ghostOn(':memory:', bind)
		const { wait: thinking, resolve: think } = gate()
		faux.setResponses([
			...calls(['read', { path: 'notes.md' }]),
			async (_context, options) => {
				think()
				await new Promise((resolve) => options?.signal?.addEventListener('abort', resolve))
				return fauxAssistantMessage('Cut.', { stopReason: 'aborted' })
			}
		])

		const asked = ghost.ask('Read it.', { id: 'a', origin: justfiles })
		await thinking
		expect(log).toEqual([`open ${justfiles.workspace}`])
		await ghost.abort()

		expect(await asked).toMatchObject({ status: 'failed', failure: { kind: 'aborted' } })
		await vi.waitFor(() =>
			expect(log).toEqual([`open ${justfiles.workspace}`, `release ${justfiles.workspace}`])
		)
	})

	it('releases what a turn holds before the ghost finishes closing', async () => {
		const { log, bind } = await host()
		const ghost = await ghostOn(':memory:', bind)
		const { wait: thinking, resolve: think } = gate()
		faux.setResponses([
			...calls(['read', { path: 'notes.md' }]),
			async (_context, options) => {
				think()
				await new Promise((resolve) => options?.signal?.addEventListener('abort', resolve))
				return fauxAssistantMessage('Cut.', { stopReason: 'aborted' })
			}
		])

		const asked = ghost.ask('Read it.', { id: 'a', origin: justfiles }).catch(() => undefined)
		await thinking
		await ghost.close()

		expect(log).toEqual([`open ${justfiles.workspace}`, `release ${justfiles.workspace}`])
		await asked
	})
})
