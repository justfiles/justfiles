import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
