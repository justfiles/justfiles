import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall
} from '@earendil-works/pi-ai'
import { volume } from '@justfiles/fs'
import { memStore } from '@justfiles/fs/mem'
import { openGhost, type WorkspaceVolume } from '@justfiles/ghost'
import { openNodeSqliteState } from '@justfiles/ghost/state/node-sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { connect, exchange, Lost } from './client.ts'
import { idle, serve } from './daemon.ts'
import { localVolume } from './local-volume.ts'
import { socketPath } from './paths.ts'
import type { Origin, Reply, Request } from './protocol.ts'

/** An origin in the workspace `/w`, from `cwd`. */
const at = (cwd: string): Origin => ({ workspace: '/w', cwd, kb: null })

describe('idle', () => {
	it('is idle with no client and nothing running', () => {
		expect(idle(0, { busy: false })).toBe(true)
		expect(idle(0, { busy: false, consolidation: { from: '2026-10-20', running: false } })).toBe(
			true
		)
	})

	it('is not idle while a client is connected or an input is answered', () => {
		expect(idle(1, { busy: false })).toBe(false)
		expect(idle(0, { busy: true })).toBe(false)
	})

	it('is not idle while a consolidation runs', () => {
		expect(idle(0, { busy: false, consolidation: { from: '2026-10-20', running: true } })).toBe(
			false
		)
	})
})

describe('serve', () => {
	let dir: string
	let faux: ReturnType<typeof fauxProvider>

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'shell-'))
		faux = fauxProvider()
	})

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true })
	})

	async function ghost(path = ':memory:', workspace: WorkspaceVolume = volume(memStore())) {
		const models = createModels()
		models.setProvider(faux.provider)
		return openGhost({
			volume: workspace,
			state: await openNodeSqliteState(path),
			models,
			shell: { id: 'test', name: 'Test', kind: 'test' },
			settings: { model: { provider: 'faux', modelId: 'faux-1' } }
		})
	}

	it('sends only the requested reply to clients that do not stream', async () => {
		faux.setResponses([fauxAssistantMessage('Paris'), fauxAssistantMessage('Check the test.')])
		const stop = new AbortController()
		const served = serve(await ghost(), socketPath(dir), { signal: stop.signal })
		const replies: string[] = []
		try {
			const requests: Request[] = [
				{ type: 'ask', id: 'q', text: 'Capital?', origin: at('/'), stream: false },
				{ type: 'observe', id: 'o', text: 'saved', origin: at('/') },
				{ type: 'status' }
			]
			for (const request of requests)
				await exchange(await connected(dir), request, (reply) => {
					replies.push(reply.type)
					return ['settled', 'observed', 'status', 'error'].includes(reply.type)
				})
			expect(replies).toEqual(['settled', 'observed', 'status'])
		} finally {
			stop.abort()
			await served
		}
	})

	it('streams the transcript, settles an ask, and exits once idle', async () => {
		faux.setResponses([fauxAssistantMessage('Paris')])
		let closed = false
		const served = serve(await ghost(), socketPath(dir), { idleMs: 50 }).then(() => {
			closed = true
		})

		const replies: Reply[] = []
		await exchange(
			await connected(dir),
			{ type: 'ask', id: 'q1', text: 'Capital of France?', origin: at('/') },
			(reply) => {
				replies.push(reply)
				return reply.type === 'settled'
			}
		)

		expect(replies[0]?.type).toBe('snapshot')
		expect(replies.at(-1)).toEqual({ type: 'settled', id: 'q1', status: 'done', text: 'Paris' })
		expect(replies.some((reply) => reply.type === 'text')).toBe(true)
		await served
		expect(closed).toBe(true)
	})

	it('closes the conversation if the socket cannot be opened', async () => {
		const instance = await ghost()
		const close = vi.spyOn(instance, 'close')
		await expect(serve(instance, dir)).rejects.toThrow()
		expect(close).toHaveBeenCalledOnce()
	})

	it('does no more work on the socket path after the listener closes', async () => {
		const path = socketPath(dir)
		const instance = await ghost()
		const close = instance.close
		instance.close = async () => {
			await close()
			// The listener has already unlinked its socket. Anything here now is not ours.
			await writeFile(path, 'replacement', { flag: 'wx' })
		}
		await serve(instance, path, { idleMs: 10 })
		expect(await readFile(path, 'utf8')).toBe('replacement')
	})

	it('answers status, abort and new, and stays up while a client is connected', async () => {
		const stop = new AbortController()
		const served = serve(await ghost(), socketPath(dir), { idleMs: 20, signal: stop.signal })

		const replies: Reply[] = []
		const watching = exchange(await connected(dir), { type: 'watch' }, (reply) => {
			replies.push(reply)
			return false
		}).catch(() => {})
		await new Promise((resolve) => setTimeout(resolve, 100))
		const status = await one(dir, { type: 'status' }, 'status')
		expect(status).toMatchObject({ type: 'status', status: { busy: false, queued: 0 } })
		expect(await one(dir, { type: 'abort' }, 'done')).toEqual({ type: 'done', request: 'abort' })
		expect(await one(dir, { type: 'new', handoff: 'next' }, 'done')).toEqual({
			type: 'done',
			request: 'new'
		})

		expect(replies[0]?.type).toBe('snapshot')
		stop.abort()
		await served
		await watching
	})

	it('settles an observation to its client alone, and shows watchers only the remark', async () => {
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('stay_silent', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage('Try a file containing just x.')
		])
		const stop = new AbortController()
		const served = serve(await ghost(), socketPath(dir), { signal: stop.signal })
		const replies: Reply[] = []
		const watching = exchange(await connected(dir), { type: 'watch' }, (reply) => {
			replies.push(reply)
			return false
		}).catch(() => {})

		const observe = (id: string, text: string): Request => ({
			type: 'observe',
			id,
			text,
			origin: at('/')
		})
		expect(await one(dir, observe('o1', 'compile: ok'), 'observed')).toEqual({
			type: 'observed',
			id: 'o1',
			status: 'silent'
		})
		expect(await one(dir, observe('o2', '$ ./count x\n0'), 'observed')).toEqual({
			type: 'observed',
			id: 'o2',
			status: 'remark',
			text: 'Try a file containing just x.'
		})
		await new Promise((resolve) => setTimeout(resolve, 50))
		expect(replies.some((reply) => reply.type === 'observed' || reply.type === 'tool')).toBe(false)
		const shown = replies.flatMap((reply) => (reply.type === 'entry' ? [reply.entry] : []))
		expect(shown).toMatchObject([{ kind: 'assistant', text: 'Try a file containing just x.' }])
		expect(shown).toHaveLength(1)
		expect(JSON.stringify(replies)).not.toMatch(/compile: ok|count x|stay_silent/)

		stop.abort()
		await served
		await watching
	})

	it('lets an observation read source in the workspace of its own selection, and nowhere else', async () => {
		// Two selections, each a directory and a daemon of its own; `outside.txt` is in neither.
		for (const name of ['a', 'b']) {
			await mkdir(join(dir, name, 'src'), { recursive: true })
			await mkdir(join(dir, `run-${name}`))
			await writeFile(join(dir, name, 'src', 'count.c'), `workspace ${name}\n`)
		}
		await writeFile(join(dir, 'outside.txt'), 'SECRET')
		await symlink('../../outside.txt', join(dir, 'a', 'src', 'up'))
		await symlink(join(dir, 'outside.txt'), join(dir, 'a', 'src', 'abs'))
		let results: { isError: boolean; text: string }[] = []
		/** The model reads each of `paths`, then remarks; `results` is what it got. */
		const reads = (...paths: string[]) => [
			fauxAssistantMessage(
				paths.map((path) => fauxToolCall('read_source', { path })),
				{ stopReason: 'toolUse' }
			),
			(context: { messages: readonly object[] }) => {
				results = (
					context.messages as { role: string; isError: boolean; content: { text?: string }[] }[]
				).flatMap((m) =>
					m.role === 'toolResult'
						? [{ isError: m.isError, text: m.content.map((b) => b.text).join('') }]
						: []
				)
				return fauxAssistantMessage('Counting lines.')
			}
		]
		const observe: Request = { type: 'observe', id: 'o', text: 'diff: count.c', origin: at('/src') }
		const remark = { type: 'observed', id: 'o', status: 'remark', text: 'Counting lines.' }

		faux.setResponses(reads('count.c', 'up', 'abs', '../../b/src/count.c'))
		const a = new AbortController()
		const first = serve(
			await ghost(':memory:', await localVolume(join(dir, 'a'))),
			socketPath(join(dir, 'run-a')),
			{ signal: a.signal }
		)
		const replies: Reply[] = []
		const watching = exchange(await connected(join(dir, 'run-a')), { type: 'watch' }, (reply) => {
			replies.push(reply)
			return false
		}).catch(() => {})
		expect(await one(join(dir, 'run-a'), observe, 'observed')).toEqual(remark)

		expect(results.map((result) => result.isError)).toEqual([false, true, true, true])
		expect(results[0]?.text).toContain('/src/count.c, lines 1 to 1 of 1, as saved on disk now.')
		expect(results[0]?.text).toContain('workspace a')
		// A link that climbs out is refused; an absolute target is a Volume path, with nothing there.
		expect(results[1]?.text).toMatch(/up is outside what may be read/)
		expect(results[2]?.text).toMatch(/abs is not a file/)
		expect(JSON.stringify(results)).not.toMatch(/SECRET|workspace b/)
		// Watchers see the remark and nothing of the reading.
		await new Promise((resolve) => setTimeout(resolve, 50))
		expect(replies.some((reply) => reply.type === 'tool')).toBe(false)
		expect(JSON.stringify(replies)).not.toMatch(/read_source|workspace a/)
		a.abort()
		await first
		await watching

		// The other selection: the same request reads its own workspace, not the one before.
		faux.setResponses([
			...reads('count.c', '../../a/src/count.c'),
			fauxAssistantMessage(fauxToolCall('read', { path: 'count.c' }), { stopReason: 'toolUse' }),
			fauxAssistantMessage('It says workspace b.')
		])
		const b = new AbortController()
		const second = serve(
			await ghost(':memory:', await localVolume(join(dir, 'b'))),
			socketPath(join(dir, 'run-b')),
			{ signal: b.signal }
		)
		expect(await one(join(dir, 'run-b'), observe, 'observed')).toEqual(remark)

		expect(results.map((result) => result.isError)).toEqual([false, true])
		expect(results[0]?.text).toContain('workspace b')
		expect(JSON.stringify(results)).not.toContain('workspace a')
		// An ask keeps its usual tools.
		const ask: Request = { type: 'ask', id: 'q', text: 'What is in count.c?', origin: at('/src') }
		const shown: Reply[] = []
		await exchange(await connected(join(dir, 'run-b')), ask, (reply) => {
			shown.push(reply)
			return reply.type === 'settled'
		})
		expect(shown.at(-1)).toMatchObject({ status: 'done', text: 'It says workspace b.' })
		expect(shown).toContainEqual(
			expect.objectContaining({
				type: 'entry',
				entry: expect.objectContaining({ kind: 'tool', name: 'read', text: 'workspace b\n' })
			})
		)
		b.abort()
		await second
	})

	it('shows an observation what was saved since the one before, with no ask in between', async () => {
		await mkdir(join(dir, 'w'))
		await writeFile(join(dir, 'w', 'count.c'), 'first\n')
		const workspace = await localVolume(join(dir, 'w'))
		const read: string[] = []
		/** The model reads each of `paths`, then stays silent; `read` is what it got. */
		const reads = (...paths: string[]) => [
			fauxAssistantMessage(
				paths.map((path) => fauxToolCall('read_source', { path })),
				{ stopReason: 'toolUse' }
			),
			(context: { messages: readonly object[] }) => {
				read.push(JSON.stringify(context.messages.slice(-paths.length)))
				return fauxAssistantMessage(fauxToolCall('stay_silent', {}), { stopReason: 'toolUse' })
			}
		]
		faux.setResponses([...reads('count.c'), ...reads('count.c', 'new.c')])
		const stop = new AbortController()
		const served = serve(await ghost(':memory:', workspace), socketPath(dir), {
			signal: stop.signal
		})
		const observe = (id: string): Request => ({
			type: 'observe',
			id,
			text: 'saved',
			origin: at('/')
		})

		expect(await one(dir, observe('o1'), 'observed')).toMatchObject({ status: 'silent' })
		expect(read[0]).toContain('first')
		// Saved by an editor, not through the ghost: the daemon learns of it from the disk.
		await writeFile(join(dir, 'w', 'count.c'), 'second\n')
		await writeFile(join(dir, 'w', 'new.c'), 'added\n')
		expect(await one(dir, observe('o2'), 'observed')).toMatchObject({ status: 'silent' })

		expect(read[1]).toContain('second')
		expect(read[1]).toContain('added')
		expect(read[1]).not.toContain('first')
		stop.abort()
		await served
	})

	it('refuses an ask or observation from an origin it may not serve, unadmitted, and admits any other', async () => {
		faux.setResponses([fauxAssistantMessage('Paris')])
		const stop = new AbortController()
		const served = serve(await ghost(), socketPath(dir), {
			signal: stop.signal,
			refuse: ({ workspace, kb }) =>
				[workspace, kb?.path].includes('/private') ? 'not the credentials' : undefined
		})

		const refused: Request = {
			type: 'ask',
			id: 'q',
			text: 'Capital?',
			origin: { ...at('/'), workspace: '/private' }
		}
		expect(await one(dir, refused, 'settled')).toEqual({
			type: 'error',
			message: 'not the credentials'
		})
		const viaKb: Request = {
			type: 'observe',
			id: 'o',
			text: 'saved',
			origin: { ...at('/'), kb: { path: '/private' } }
		}
		expect(await one(dir, viaKb, 'observed')).toEqual({
			type: 'error',
			message: 'not the credentials'
		})
		expect(faux.state.callCount).toBe(0)
		// The same id from another workspace and KB is a new request, admitted to the one conversation.
		const ask: Request = {
			...refused,
			origin: { ...at('/src'), workspace: '/other', kb: { path: '/kb', name: 'work' } }
		}
		expect(await one(dir, ask, 'settled')).toMatchObject({ status: 'done', text: 'Paris' })
		stop.abort()
		await served
	})

	it('turns an observation away while an ask is answered, and refuses a malformed one', async () => {
		let release!: () => void
		const held = new Promise<void>((resolve) => {
			release = resolve
		})
		faux.setResponses([
			async () => {
				await held
				return fauxAssistantMessage('Paris')
			}
		])
		const stop = new AbortController()
		const served = serve(await ghost(), socketPath(dir), { signal: stop.signal })

		const asked = one(dir, { type: 'ask', id: 'q', text: 'Capital?', origin: at('/') }, 'settled')
		await waitForBusy(dir)
		const request: Request = { type: 'observe', id: 'o', text: 'saved a.c', origin: at('/') }
		expect(await one(dir, request, 'observed')).toEqual({
			type: 'observed',
			id: 'o',
			status: 'busy'
		})
		release()
		expect(await asked).toMatchObject({ type: 'settled', status: 'done' })
		const malformed = { type: 'observe', id: 'o', text: '', origin: at('/') } as Request
		expect(await one(dir, malformed, 'observed')).toEqual({
			type: 'error',
			message: 'not a request'
		})
		expect(faux.state.callCount).toBe(1)

		stop.abort()
		await served
	})

	it('answers an observation retried after the daemon restarted from the same observation', async () => {
		const path = join(dir, 'state.sqlite')
		let started!: () => void
		const running = new Promise<void>((resolve) => {
			started = resolve
		})
		faux.setResponses([
			(_context, options) => {
				started()
				return new Promise((_resolve, reject) => {
					options?.signal?.addEventListener('abort', () => reject(options.signal?.reason))
				})
			},
			fauxAssistantMessage('Check the last line.')
		])
		const request: Request = { type: 'observe', id: 'o', text: '$ ./count a.txt', origin: at('/') }
		const first = new AbortController()
		const served = serve(await ghost(path), socketPath(dir), { signal: first.signal })
		const lost = one(dir, request, 'observed').catch((error: unknown) => error)
		await running
		first.abort()
		await served
		expect(await lost).toBeInstanceOf(Lost)

		const second = new AbortController()
		const again = serve(await ghost(path), socketPath(dir), { signal: second.signal })
		const remark = { type: 'observed', id: 'o', status: 'remark', text: 'Check the last line.' }
		expect(await one(dir, request, 'observed')).toEqual(remark)
		expect(await one(dir, request, 'observed')).toEqual(remark)
		expect(faux.state.callCount).toBe(2)
		second.abort()
		await again
	})

	it('answers a quick to its client alone', async () => {
		const stop = new AbortController()
		const asked: Request[] = []
		const served = serve(await ghost(), socketPath(dir), {
			signal: stop.signal,
			quick: async (request) => {
				asked.push(request)
				return `${request.system}: ${request.text}`
			}
		})

		const replies: Reply[] = []
		const watching = exchange(await connected(dir), { type: 'watch' }, (reply) => {
			replies.push(reply)
			return false
		}).catch(() => {})
		const request: Request = { type: 'quick', text: 'apple', system: 'Explain', effort: 'low' }
		expect(await one(dir, request, 'quick')).toEqual({ type: 'quick', text: 'Explain: apple' })
		expect(asked).toEqual([request])
		await new Promise((resolve) => setTimeout(resolve, 50))
		expect(replies.map((reply) => reply.type)).toEqual(['snapshot'])

		stop.abort()
		await served
		await watching
	})

	it('stops for a restart, closing every connection, and lets the next daemon in', async () => {
		const served = serve(await ghost(), socketPath(dir))
		const watching = exchange(await connected(dir), { type: 'watch' }, () => false)
		const lost = expect(watching).rejects.toThrow(Lost)
		await expect(exchange(await connected(dir), { type: 'restart' }, () => true)).rejects.toThrow(
			Lost
		)
		// Once the client hears of it, nothing takes a connection to the old daemon.
		expect(await connect(socketPath(dir))).toBeUndefined()
		await lost
		await served
	})

	it('relays a login and restarts when it asks to', async () => {
		const logins: boolean[] = []
		const served = serve(await ghost(), socketPath(dir), {
			login: async (device, notify) => {
				logins.push(device)
				notify({ type: 'auth_url', url: 'https://example.test/authorize' })
				return device
			}
		})

		const replies: Reply[] = []
		const login = (request: Request) =>
			connected(dir).then((socket) =>
				exchange(socket, request, (reply) => {
					if (reply.type === 'auth' || reply.type === 'done') replies.push(reply)
					return reply.type === 'done'
				})
			)
		await login({ type: 'login' })
		await login({ type: 'login', device: true })

		expect(logins).toEqual([false, true])
		expect(replies).toEqual([
			{ type: 'auth', event: { type: 'auth_url', url: 'https://example.test/authorize' } },
			{ type: 'done', request: 'login' },
			{ type: 'auth', event: { type: 'auth_url', url: 'https://example.test/authorize' } },
			{ type: 'done', request: 'login' }
		])
		await served
	})

	it('aborts a login when its client leaves', async () => {
		const stop = new AbortController()
		let aborted: () => void = () => {}
		const left = new Promise<void>((resolve) => {
			aborted = resolve
		})
		const served = serve(await ghost(), socketPath(dir), {
			signal: stop.signal,
			login: (_device, notify, signal) => {
				signal.addEventListener('abort', aborted)
				notify({ type: 'progress', message: 'waiting' })
				return new Promise(() => {})
			}
		})

		const socket = await connected(dir)
		await exchange(socket, { type: 'login' }, (reply) => reply.type === 'auth')
		await left
		stop.abort()
		await served
	})

	it('reports consolidation in status, and exits idle while it waits', async () => {
		const stop = new AbortController()
		let closed = false
		const served = serve(await ghost(), socketPath(dir), {
			idleMs: 20,
			signal: stop.signal
		}).then(() => {
			closed = true
		})

		const status = await one(dir, { type: 'status' }, 'status')
		await new Promise((resolve) => setTimeout(resolve, 100))

		expect(status).toMatchObject({
			status: { consolidation: { from: new Date().toISOString().slice(0, 10), running: false } }
		})
		expect(closed).toBe(true)
		stop.abort()
		await served
	})
})

async function one(dir: string, request: Request, type: Reply['type']) {
	let got: Reply | undefined
	await exchange(await connected(dir), request, (reply) => {
		if (reply.type !== type && reply.type !== 'error') return false
		got = reply
		return true
	})
	return got
}

/** Resolves once the daemon in `dir` reports itself busy. */
async function waitForBusy(dir: string) {
	await exchange(await connected(dir), { type: 'watch' }, (reply) =>
		reply.type === 'status' || reply.type === 'snapshot' ? reply.status.busy : false
	)
}

/** A connection to the daemon in `dir`, once it listens. */
async function connected(dir: string) {
	for (;;) {
		const socket = await connect(socketPath(dir))
		if (socket !== undefined) return socket
		await new Promise((resolve) => setTimeout(resolve, 10))
	}
}
