import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, vi } from 'vitest'
import { connectOrStart } from './client.ts'
import { socketPath } from './paths.ts'

vi.mock('node:child_process', () => ({ spawn: vi.fn() }))

it('retries startup when the old daemon outlasts the first lock wait', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'shell-'))
	const server = createServer()
	vi.mocked(spawn, { partial: true })
		.mockReturnValueOnce({ exitCode: 0, unref: vi.fn() })
		.mockImplementationOnce(() => {
			server.listen(socketPath(dir))
			return { exitCode: null, unref: vi.fn() }
		})
	try {
		const socket = await connectOrStart(dir)
		socket.destroy()
		expect(spawn).toHaveBeenCalledTimes(2)
	} finally {
		server.close()
		await rm(dir, { recursive: true, force: true })
	}
})

it('waits for ownership even across a clock jump and starts once the lock is free', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'shell-'))
	const server = createServer()
	const owner = new DatabaseSync(join(dir, 'lock'))
	owner.exec('BEGIN EXCLUSIVE')
	const spawnDaemon = vi.mocked(spawn, { partial: true }).mockClear()
	spawnDaemon.mockImplementation(() => {
		server.listen(socketPath(dir))
		return { exitCode: null, unref: vi.fn() }
	})
	const now = vi.spyOn(Date, 'now')
	const probe = vi.spyOn(DatabaseSync.prototype, 'exec')
	try {
		const waiting = connectOrStart(dir)
		await vi.waitFor(() => expect(probe).toHaveBeenCalled())
		now.mockReturnValue(Date.now() + 60_000)
		await vi.waitFor(() => expect(probe.mock.calls.length).toBeGreaterThan(1))
		expect(spawnDaemon).not.toHaveBeenCalled()
		owner.exec('ROLLBACK')
		const socket = await waiting
		socket.destroy()
		expect(spawnDaemon).toHaveBeenCalledOnce()
	} finally {
		probe.mockRestore()
		now.mockRestore()
		owner.close()
		server.close()
		await rm(dir, { recursive: true, force: true })
	}
})

it('reports failed startup instead of waiting for a lock holder', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'shell-'))
	vi.mocked(spawn, { partial: true }).mockReturnValueOnce({ exitCode: 1, unref: vi.fn() })
	try {
		await expect(connectOrStart(dir)).rejects.toThrow('serve.log')
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})
