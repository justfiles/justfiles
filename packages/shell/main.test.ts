import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import * as daemon from './daemon.ts'
import { lock } from './lock.ts'
import { main } from './main.ts'
import { selection } from './selection.ts'

it('holds ownership until the ghost has closed, with the workspace a turn held, even if that fails', async () => {
	const dir = await realpath(await mkdtemp(join(tmpdir(), 'shell-')))
	const root = join(dir, 'work')
	await mkdir(root)
	await writeFile(join(dir, 'settings.json'), JSON.stringify({ root: dir }))
	const selected = selection({}, { GHOST_HOME: join(dir, 'home'), GHOST_WORKSPACE: root }, dir)
	const path = join(selected.runtime, 'lock')
	// Closing the ghost releases what a turn opened, such as the workspace's last scan.
	vi.spyOn(daemon, 'serve').mockImplementation(async (ghost) => {
		await ghost.close()
		expect(lock(path)).toBeUndefined()
		throw new Error('scan failed')
	})
	vi.stubEnv('SHELL', '/bin/sh')
	vi.stubEnv('PATH', process.env.PATH)
	try {
		await expect(main(selected)).rejects.toThrow('scan failed')
		const release = lock(path)
		expect(release).toBeDefined()
		release?.()
	} finally {
		vi.restoreAllMocks()
		vi.unstubAllEnvs()
		await rm(dir, { recursive: true, force: true })
	}
})
