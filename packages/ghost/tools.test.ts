import { existsSync } from 'node:fs'
import { fauxAssistantMessage } from '@earendil-works/pi-ai'
import { ExecutionError } from '@earendil-works/pi-durable/env'
import { type Volume, volume } from '@justfiles/fs'
import { memStore } from '@justfiles/fs/mem'
import { describe, expect, it, vi } from 'vitest'
import { openRotating } from './ghost.ts'
import { openGhost, type Tool } from './index.ts'
import { openNodeSqliteState } from './state/node-sqlite.ts'
import {
	calls,
	dec,
	depsOn,
	enc,
	faux,
	gate,
	open,
	openOn,
	put,
	sectionsOf,
	shellTool,
	stateFile,
	toolResults
} from './test-support.ts'

describe('the Volume is the world', () => {
	it('writes and reads files in the Volume, not on disk', async () => {
		const world = volume(memStore())
		const ghost = await openOn(':memory:', undefined, world)
		faux.setResponses([
			...calls(
				['write', { path: 'ghost-notes/a.md', content: 'hello volume' }],
				['read', { path: 'ghost-notes/a.md' }]
			),
			fauxAssistantMessage('done')
		])

		await ghost.ask('Note it.', { id: 'w' })

		expect(dec(await world.readFile('/ghost-notes/a.md'))).toBe('hello volume')
		expect(toolResults(ghost)).toMatchObject([
			{ name: 'write', isError: false },
			{ name: 'read', isError: false, text: 'hello volume' }
		])
		expect(existsSync('ghost-notes')).toBe(false)
		expect(existsSync('/ghost-notes')).toBe(false)
	})

	it('keeps the paths the host denies from every built-in file tool', async () => {
		const world = volume(memStore())
		await put(world, '/private/token.json', '{"token":"SECRET"}')
		const ghost = await openGhost({
			...depsOn(await openNodeSqliteState(':memory:'), world),
			deny: ['/private']
		})
		open.push(ghost)
		faux.setResponses([
			...calls(
				['read', { path: '/private/token.json' }],

				['write', { path: '/private/evil.json', content: 'x' }]
			),
			fauxAssistantMessage('done')
		])

		await ghost.ask('Peek.', { id: 'p' })

		const results = toolResults(ghost)
		expect(results).toMatchObject([
			{ name: 'read', isError: true },

			{ name: 'write', isError: true }
		])
		expect(JSON.stringify(results)).not.toContain('SECRET')
		expect(await world.exists('/private/evil.json')).toBe(false)
	})

	it('denies nothing when the host names nothing', async () => {
		const world = volume(memStore())
		await put(world, '/private/token.json', '{"token":"SECRET"}')
		const ghost = await openOn(':memory:', undefined, world)
		faux.setResponses([
			...calls(['read', { path: '/private/token.json' }]),
			fauxAssistantMessage('done')
		])

		await ghost.ask('Peek.', { id: 'p' })

		expect(toolResults(ghost)).toMatchObject([
			{ name: 'read', isError: false, text: '{"token":"SECRET"}' }
		])
	})

	it('reports the default device timeout and honors an explicit override', async () => {
		const timeouts: (number | undefined)[] = []
		const ghost = await openGhost({
			...depsOn(await openNodeSqliteState(':memory:'), volume(memStore())),
			bash: {
				scope: 'device',
				async exec(_, options) {
					timeouts.push(options?.timeout)
					return { ok: false, error: new ExecutionError('timeout', 'timed out') }
				},
				async cleanup() {}
			}
		})
		open.push(ghost)
		faux.setResponses([
			...calls(['bash', { command: 'slow' }], ['bash', { command: 'slow', timeout: 5 }]),
			fauxAssistantMessage('done')
		])
		await ghost.ask('run', { id: 'a' })
		expect(timeouts).toEqual([120, 5])
		expect(toolResults(ghost)).toMatchObject([
			{ text: expect.stringContaining('120 seconds') },
			{ text: expect.stringContaining('5 seconds') }
		])
	})

	it('keeps the supplied shell available across resets and cleans up only at shutdown', async () => {
		const cleanup = vi.fn(async () => {})
		const exec = vi.fn<import('@earendil-works/pi-durable/env').Shell['exec']>(
			async (_, options, context) => {
				options?.onOutput?.('ok', context, { stream: 'stdout' })
				return { ok: true, value: { exitCode: 0 } }
			}
		)
		const world = volume(memStore())
		const watch = vi.spyOn(world, 'watch')
		const ghost = await openRotating(
			{
				...depsOn(await openNodeSqliteState(':memory:'), world),
				bash: { scope: 'volume', exec, cleanup }
			},
			0
		)
		open.push(ghost)
		await ghost.newSession()
		faux.setResponses([...calls(['bash', { command: 'pwd' }]), fauxAssistantMessage('done')])
		await ghost.ask('where?', { id: 'b', origin: { cwd: '/proj' } })
		expect(cleanup).not.toHaveBeenCalled()
		expect(watch).not.toHaveBeenCalled()
		expect(exec).toHaveBeenCalledWith(
			'pwd',
			expect.objectContaining({ cwd: '/proj' }),
			expect.anything()
		)
		expect(toolResults(ghost)).toMatchObject([{ name: 'bash', text: 'ok', isError: false }])
		await ghost.close()
		expect(cleanup).toHaveBeenCalledTimes(1)
	})

	it('resolves relative paths against the cwd of each ask', async () => {
		const world = volume(memStore())
		const ghost = await openOn(':memory:', undefined, world)
		faux.setResponses([
			...calls(['write', { path: 'x.txt', content: 'A' }]),
			fauxAssistantMessage('a done'),
			...calls(['write', { path: 'x.txt', content: 'B' }], ['read', { path: 'x.txt' }]),
			fauxAssistantMessage('b done')
		])

		await ghost.ask('A', { id: 'a', origin: { cwd: '/a' } })
		await ghost.ask('B', { id: 'b', origin: { cwd: '/b' } })

		expect(dec(await world.readFile('/a/x.txt'))).toBe('A')
		expect(dec(await world.readFile('/b/x.txt'))).toBe('B')
		expect(toolResults(ghost).at(-1)?.text.trim()).toBe('B')
	})

	it('finishes a turn cut off after a write without writing again', async () => {
		const path = stateFile()
		const world = volume(memStore())
		let writes = 0
		const { wait: landed, resolve: written } = gate()
		const { wait: held, resolve: release } = gate()
		// The write lands, and the tool is held there until the ghost closes under it.
		const dying = new Proxy(world, {
			get(target, key) {
				if (key !== 'writeFile') return Reflect.get(target, key)
				return async (...args: Parameters<Volume['writeFile']>) => {
					await target.writeFile(...args)
					if (args[0] !== '/out.txt') return
					writes++
					written()
					await held
				}
			}
		})
		faux.setResponses([
			...calls(['write', { path: 'out.txt', content: 'once' }]),
			fauxAssistantMessage('finished')
		])

		const first = await openOn(path, undefined, dying)
		const cut = expect(first.ask('Write it.', { id: 'turn' })).rejects.toThrow()
		await landed
		const closing = first.close()
		release()
		await closing
		await cut

		const second = await openOn(path, undefined, dying)
		const settled = await second.ask('Write it.', { id: 'turn' })

		expect(settled).toEqual({ id: 'turn', status: 'done', text: 'finished' })
		expect(writes).toBe(1)
		expect(dec(await world.readFile('/out.txt'))).toBe('once')
		expect(toolResults(second)).toMatchObject([{ name: 'write', isError: true }])
	})
})

describe('shell tools replace built-ins by name', () => {
	/** Answer with `rounds` of tool calls, then 'done', keeping each request's context. */
	function answer(...rounds: Parameters<typeof calls>) {
		const seen: { messages: readonly object[] }[] = []
		faux.setResponses(
			[...calls(...rounds), fauxAssistantMessage('done')].map((message) => (context) => {
				seen.push(context)
				return message
			})
		)
		return seen
	}

	/** The tools offered to the model in a request, by name and description. */
	function toolsOf(context: { messages: readonly object[] }) {
		return (context.messages as { role: string; toolsAdded?: Tool[] }[]).flatMap((message) =>
			message.role === 'system'
				? (message.toolsAdded ?? []).map(({ name, description }) => ({ name, description }))
				: []
		)
	}

	it('runs a custom bash tool, in the cwd of the ask', async () => {
		const world = volume(memStore())
		await world.mkdir('/proj')
		await world.writeFile('/proj/a.txt', enc('apple\n'))
		const bash = shellTool('bash')
		const ghost = await openOn(':memory:', [bash.tool], world)
		const seen = answer(['bash', { command: 'cat a.txt' }])

		await ghost.ask('Look.', { id: 'b', origin: { cwd: '/proj' } })

		expect(bash.got).toEqual([{ params: { command: 'cat a.txt' }, cwd: '/proj' }])
		expect(toolResults(ghost)).toMatchObject([
			{ name: 'bash', text: 'shell bash in /proj', isError: false }
		])
		const offered = toolsOf(seen[0] ?? { messages: [] })
		expect(offered.filter(({ name }) => name === 'bash')).toEqual([
			{ name: 'bash', description: "The shell's bash." }
		])
		expect(offered.map(({ name }) => name).sort()).toEqual([
			'bash',
			'edit',
			'read',
			'read_source',
			'stay_silent',
			'transcript',
			'write'
		])
		const shellRecord = JSON.parse(
			dec(await world.readFile('/.ghost/agents/main/shells/test.json'))
		)
		expect(shellRecord.capabilities).toEqual(['read', 'write', 'edit', 'transcript', 'bash'])
	})

	it('runs a shell read in place of the Volume read, in the cwd of the ask', async () => {
		const world = volume(memStore())
		await put(world, '/proj/a.txt', 'apple')
		const read = shellTool('read')
		const ghost = await openOn(':memory:', [read.tool], world)
		const seen = answer(['read', { path: 'a.txt' }])

		await ghost.ask('Read it.', { id: 'r', origin: { cwd: '/proj' } })

		expect(read.got).toEqual([{ params: { path: 'a.txt' }, cwd: '/proj' }])
		expect(toolResults(ghost)).toMatchObject([{ name: 'read', text: 'shell read in /proj' }])
		const offered = toolsOf(seen[0] ?? { messages: [] })
		expect(offered.filter(({ name }) => name === 'read')).toEqual([
			{ name: 'read', description: "The shell's read." }
		])
		const filesystem = sectionsOf(seen[0] ?? { messages: [] }).filesystem
		expect(filesystem).toContain('apps. `write` and `edit` see the Volume')
		expect(filesystem).toContain('`read` reach this device itself')
	})

	it('offers no bash without a shell', async () => {
		const ghost = await openOn(':memory:')
		const seen = answer()
		await ghost.ask('Hi', { id: 'h' })
		expect(toolsOf(seen[0] ?? { messages: [] }).map((t) => t.name)).not.toContain('bash')
		expect(sectionsOf(seen[0] ?? { messages: [] }).filesystem).not.toMatch(/\b(?:bash|rg)\b/)
	})

	it('drops the built-in transcript lines when transcript is replaced', async () => {
		const replaced = await openOn(':memory:', [shellTool('transcript').tool])
		const seen = answer()
		await replaced.ask('Hi', { id: 'h' })

		const filesystem = sectionsOf(seen[0] ?? { messages: [] }).filesystem
		expect(filesystem).not.toContain('`transcript` searches')
		expect(filesystem).toContain('`transcript` reach this device itself')
		expect(filesystem).toContain('not what they returned. Read only; never edit them.\n\nWhen')
	})

	it('rejects two shell tools with one name, naming the tool', async () => {
		const state = await openNodeSqliteState(':memory:')
		const opening = openGhost(
			depsOn(state, volume(memStore()), [shellTool('open').tool, shellTool('open').tool])
		)

		await expect(opening).rejects.toThrow('two shell tools are named `open`')
	})
})
