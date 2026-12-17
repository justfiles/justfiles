import { spawn } from 'node:child_process'
import { closeSync, mkdirSync, openSync } from 'node:fs'
import { createConnection, type Socket } from 'node:net'
import { join } from 'node:path'
import { lock } from './lock.ts'
import { socketPath } from './paths.ts'
import { decoder, encode, type Reply, type Request } from './protocol.ts'

/** The connection ended before the exchange did. */
export class Lost extends Error {
	constructor() {
		super('lost the connection to the daemon')
	}
}

/**
 * Send `request` over `socket` and hand every reply to `onReply` until
 * it returns true, then close. Rejects with `Lost` when the daemon goes away first.
 */
export function exchange(
	socket: Socket,
	request: Request,
	onReply: (reply: Reply) => boolean
): Promise<void> {
	return new Promise((resolve, reject) => {
		let finished = false
		socket.setEncoding('utf8')
		socket.on(
			'data',
			decoder((message) => {
				if (finished || !onReply(message as Reply)) return
				finished = true
				socket.end()
				resolve()
			})
		)
		socket.on('error', () => {})
		socket.on('close', () => {
			if (!finished) reject(new Lost())
		})
		socket.write(encode(request))
	})
}

export async function retryLost<T>(attempt: () => Promise<T>): Promise<T> {
	for (let retries = 0; ; retries++) {
		try {
			return await attempt()
		} catch (error) {
			if (!(error instanceof Lost) || retries === 3) throw error
		}
	}
}

/** Connect to the daemon in `dir`; when nothing answers, start it and retry. */
export async function connectOrStart(dir: string): Promise<Socket> {
	const first = await connect(socketPath(dir))
	if (first !== undefined) return first
	mkdirSync(dir, { recursive: true, mode: 0o700 })
	let daemon: ReturnType<typeof start> | undefined
	for (;;) {
		if (!daemon || daemon.exitCode === 0) {
			// A missing socket can mean shutdown is still writing. Probe without
			// waiting. The daemon must win the lock itself if clients race here.
			const release = lock(join(dir, 'lock'))
			if (release) {
				release()
				daemon = start(dir)
			}
		} else if (daemon.exitCode !== null || daemon.signalCode) {
			throw new Error(`the daemon did not start; see ${join(dir, 'serve.log')}`)
		}
		// Polling only paces retries. Neither ownership nor failure depends on elapsed time.
		await new Promise((resolve) => setTimeout(resolve, 100))
		const socket = await connect(socketPath(dir))
		if (socket !== undefined) return socket
	}
}

export function connect(path: string): Promise<Socket | undefined> {
	return new Promise((resolve, reject) => {
		const socket = createConnection(path)
		socket.once('connect', () => resolve(socket))
		socket.once('error', (error: NodeJS.ErrnoException) => {
			if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') resolve(undefined)
			else reject(error)
		})
	})
}

/** `ghost serve`, detached from this process, logging into the shell directory. */
function start(dir: string) {
	const log = openSync(join(dir, 'serve.log'), 'a')
	const daemon = spawn(process.execPath, [...process.execArgv, process.argv[1], 'serve'], {
		detached: true,
		stdio: ['ignore', log, log]
	})
	daemon.unref()
	closeSync(log)
	return daemon
}
