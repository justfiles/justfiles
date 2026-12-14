import { mkdtemp, rm } from 'node:fs/promises'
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
import { openGhost } from '@justfiles/ghost'
import { openNodeSqliteState } from '@justfiles/ghost/state/node-sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { connect, exchange, Lost } from './client.ts'
import { idle, serve } from './daemon.ts'
import { socketPath } from './paths.ts'
import type { Reply, Request } from './protocol.ts'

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

	async function ghost(path = ':memory:') {
		const models = createModels()
		models.setProvider(faux.provider)
		return openGhost({
			volume: volume(memStore()),
			state: await openNodeSqliteState(path),
			models,
			shell: { id: 'test', name: 'Test', kind: 'test' },
			settings: { model: { provider: 'faux', modelId: 'faux-1' } }
		})
	}

	it('streams the transcript, settles an ask, and exits once idle', async () => {
		faux.setResponses([fauxAssistantMessage('Paris')])
		let closed = false
		const served = serve(await ghost(), socketPath(dir), { idleMs: 50 }).then(() => {
			closed = true
		})

		const replies: Reply[] = []
		await exchange(
			await connected(dir),
			{ type: 'ask', id: 'q1', text: 'Capital of France?', cwd: '/' },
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

	it('answers status, abort and new, and stays up while a client is connected', async () => {
		const stop = new AbortController()
		const served = serve(await ghost(), socketPath(dir), { idleMs: 20, signal: stop.signal })

		const replies: Reply[] = []
		const watching = exchange(await connected(dir), undefined, (reply) => {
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
		const watching = exchange(await connected(dir), undefined, (reply) => {
			replies.push(reply)
			return false
		}).catch(() => {})

		const observe = (id: string, text: string): Request => ({ type: 'observe', id, text, cwd: '/' })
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

		const asked = one(dir, { type: 'ask', id: 'q', text: 'Capital?', cwd: '/' }, 'settled')
		await waitForBusy(dir)
		const request: Request = { type: 'observe', id: 'o', text: 'saved a.c', cwd: '/' }
		expect(await one(dir, request, 'observed')).toEqual({
			type: 'observed',
			id: 'o',
			status: 'busy'
		})
		release()
		expect(await asked).toMatchObject({ type: 'settled', status: 'done' })
		const malformed = { type: 'observe', id: 'o', text: '', cwd: '/' } as Request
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
		const request: Request = { type: 'observe', id: 'o', text: '$ ./count a.txt', cwd: '/' }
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
		const watching = exchange(await connected(dir), undefined, (reply) => {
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
	await exchange(await connected(dir), undefined, (reply) =>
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
