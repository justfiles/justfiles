import { rm } from 'node:fs/promises'
import { createServer, type Socket } from 'node:net'
import type { AuthEvent } from '@earendil-works/pi-ai'
import type { Ghost, GhostStatus } from '@justfiles/ghost'
import { asRequest, decoder, encode, type Origin, type Reply, type Request } from './protocol.ts'
import type { Quick } from './quick.ts'

/** How long the daemon stays up with nothing to do. */
export const IDLE_MS = 5 * 60_000

/** May the daemon exit: no client connected, no input being answered, no consolidation running. */
export function idle(
	clients: number,
	status: Pick<GhostStatus, 'busy' | 'consolidation'>
): boolean {
	return clients === 0 && !status.busy && status.consolidation?.running !== true
}

/**
 * The shell's own sign-in, run for a `login` request. `signal` aborts when the client
 * leaves. Resolves true when the daemon has to restart to use the new credential.
 */
export type Login = (
	device: boolean,
	notify: (event: AuthEvent) => void,
	signal: AbortSignal
) => Promise<boolean>

/**
 * The workspace and KB a daemon's tools reach: one of each, the KB's real directory or none,
 * until each turn binds its own.
 */
export type Binding = { workspace: string; kb?: string }

/** Why the daemon bound to `binding` cannot act where `origin` says, or undefined when it can. */
export function misplaced(origin: Origin, binding: Binding): string | undefined {
	const kb = (path: string | undefined) => (path === undefined ? 'no KB' : `the KB ${path}`)
	if (origin.workspace !== binding.workspace || origin.kb?.path !== binding.kb)
		return `this ghost serves ${binding.workspace} with ${kb(binding.kb)}, not ${origin.workspace} with ${kb(origin.kb?.path)}`
}

/**
 * Serve `ghost` on the Unix socket at `path` until it has stayed idle for `idleMs`,
 * `signal` aborts or a login asks for a restart, then close the ghost. Resolves once it
 * is closed. With a `binding`, an ask or observation from elsewhere is refused unadmitted.
 */
export async function serve(
	ghost: Ghost,
	path: string,
	opts: {
		idleMs?: number
		signal?: AbortSignal
		login?: Login
		quick?: Quick
		binding?: Binding
	} = {}
): Promise<void> {
	const idleMs = opts.idleMs ?? IDLE_MS
	const clients = new Set<Socket>()
	let status: GhostStatus | undefined
	let timer: ReturnType<typeof setTimeout> | undefined
	let closing = false
	let stop = () => {}
	const stopped = new Promise<void>((resolve) => {
		stop = resolve
	})

	// Re-armed on every change, so the daemon exits only after `idleMs` of nothing.
	const check = () => {
		clearTimeout(timer)
		if (!closing && status !== undefined && idle(clients.size, status))
			timer = setTimeout(stop, idleMs)
	}
	const unwatch = ghost.watch((event) => {
		if (event.type !== 'snapshot' && event.type !== 'status') return
		status = event.status
		check()
	})

	function refuseMisplaced(origin: Origin) {
		const refusal = opts.binding && misplaced(origin, opts.binding)
		if (refusal !== undefined) throw new Error(refusal)
	}

	async function handle(request: Request, send: (reply: Reply) => void, left: AbortSignal) {
		switch (request.type) {
			case 'ask': {
				const { id, text, origin, context, steer } = request
				refuseMisplaced(origin)
				const whenBusy = steer ? 'steer' : 'queue'
				const settled = await ghost.ask(text, { id, origin, context, whenBusy })
				return send({ type: 'settled', ...settled })
			}
			case 'observe': {
				const { id, text, origin } = request
				refuseMisplaced(origin)
				return send({ type: 'observed', ...(await ghost.observe(text, { id, origin })) })
			}
			case 'quick': {
				if (opts.quick === undefined) throw new Error('quick is not available')
				const text = await opts.quick(request, left)
				return send({ type: 'quick', text })
			}
			case 'abort':
				await ghost.abort()
				return send({ type: 'done', request: 'abort' })
			case 'new':
				await ghost.newSession(request.handoff)
				return send({ type: 'done', request: 'new' })
			case 'status':
				if (status !== undefined) send({ type: 'status', status })
				return
			case 'login': {
				if (opts.login === undefined) throw new Error('login is not available')
				const notify = (event: AuthEvent) => send({ type: 'auth', event })
				const restart = await opts.login(request.device === true, notify, left)
				send({ type: 'done', request: 'login' })
				if (restart) stop()
			}
		}
	}

	const server = createServer((socket) => {
		clients.add(socket)
		check()
		const send = (reply: Reply) => {
			if (!socket.destroyed) socket.write(encode(reply))
		}
		let unsubscribe: (() => void) | undefined
		const left = new AbortController()
		socket.setEncoding('utf8')
		socket.on(
			'data',
			decoder(
				(message) => {
					const request = asRequest(message)
					if (request === undefined) return send({ type: 'error', message: 'not a request' })
					if (request.type === 'watch' || (request.type === 'ask' && request.stream !== false))
						unsubscribe ??= ghost.watch(send)
					handle(request, send, left.signal).catch((error: unknown) =>
						send({ type: 'error', message: error instanceof Error ? error.message : String(error) })
					)
				},
				() => send({ type: 'error', message: 'not JSON' })
			)
		)
		// A client that vanishes mid-write is the same as one that left.
		socket.on('error', () => {})
		socket.on('close', () => {
			left.abort()
			unsubscribe?.()
			clients.delete(socket)
			check()
		})
	})

	try {
		// Only the lock owner may remove a socket left by a crash.
		await rm(path, { force: true })
		await new Promise<void>((resolve, reject) => {
			server.once('error', reject)
			server.listen(path, resolve)
		})
		opts.signal?.addEventListener('abort', stop, { once: true })
		if (opts.signal?.aborted) stop()
		await stopped
	} finally {
		closing = true
		clearTimeout(timer)
		opts.signal?.removeEventListener('abort', stop)
		unwatch()
		if (server.listening) {
			// Closing the listener unlinks its socket. Never remove it again after cleanup.
			const closed = new Promise((resolve) => server.close(resolve))
			for (const socket of clients) socket.destroy()
			await closed
		}
		await ghost.close()
	}
}
