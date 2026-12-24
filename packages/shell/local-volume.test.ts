import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileType } from '@justfiles/fs/types'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { localVolume } from './local-volume.ts'

let dir: string
let root: string
const bytes = (text: string) => new TextEncoder().encode(text)
beforeEach(async () => {
	dir = await realpath(await mkdtemp(join(tmpdir(), 'ghost-volume-')))
	root = join(dir, 'work')
	await mkdir(root)
})
afterEach(async () => {
	await rm(dir, { recursive: true, force: true })
})

it('shares the directory with local tools immediately, without a watcher', async () => {
	const vol = await localVolume(root)
	await vol.mkdir('/src/sub', { recursive: true })
	await vol.writeFile('/src/file', bytes('first'))
	await vol.appendFile('/src/file', bytes('!'))
	await expect(vol.writeFile('/src/file', bytes('no'), { exclusive: true })).rejects.toThrow(
		'EEXIST'
	)
	expect(await readFile(join(root, 'src/file'), 'utf8')).toBe('first!')
	await writeFile(join(root, 'src/file'), 'second')
	expect(await vol.readFile('/src/file')).toEqual(bytes('second'))
	await vol.writeFile('/src/file', bytes('x'))
	await vol.rename('/src/file', '/src/sub/moved')
	expect(await vol.readdir('/src')).toMatchObject([{ name: 'sub', type: FileType.Directory }])
	expect([await vol.exists('/src/sub'), await vol.exists('/src/file')]).toEqual([true, false])
	expect(await vol.readFile('/src/sub/moved')).toEqual(bytes('x'))
	await expect(vol.rm('/src')).rejects.toThrow('ENOTEMPTY')
	await vol.rm('/src/sub/moved')
	await vol.rm('/src/sub')
	await vol.rm('/src', { recursive: true })
	await vol.rm('/src', { force: true })
	await expect(vol.stat('/src')).rejects.toThrow('ENOENT')
})

it('hashes only a bounded observation candidate, leaving ordinary metadata cheap', async () => {
	const vol = await localVolume(root)
	await vol.writeFile('/a', bytes('abc'))
	expect((await vol.stat('/a')).contentHash).toBeUndefined()
	expect((await vol.lstat('/a')).contentHash).toBeUndefined()
	expect((await vol.lstat('/a', { hashUpTo: 2 })).contentHash).toBeUndefined()
	expect((await vol.lstat('/a', { hashUpTo: 3 })).contentHash).toEqual(
		'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
	)
})

it('resolves links inside the Volume and moves or removes the link itself', async () => {
	const vol = await localVolume(root)
	await vol.mkdir('/src/sub', { recursive: true })
	await symlink('/src/sub', join(root, 'alias'))
	await symlink('../file', join(root, 'src/sub/link'))
	await vol.writeFile('/alias/link', bytes('ok'))
	expect(await vol.readFile('/src/file')).toEqual(bytes('ok'))
	expect(await vol.readlink('/alias/link')).toBe('../file')
	expect((await vol.lstat('/alias/link')).type).toBe(FileType.Symlink)
	expect((await vol.stat('/alias/link')).type).toBe(FileType.Regular)
	await vol.rename('/alias/link', '/link')
	await vol.rm('/link')
	expect(await vol.readFile('/src/file')).toEqual(bytes('ok'))
})

it('refuses escapes, loops, reserved names and aliases of private storage', async () => {
	const storage = join(root, 'config/private')
	await mkdir(storage, { recursive: true })
	await writeFile(join(storage, 'key'), 'kept')
	await writeFile(join(root, '.justignore'), 'hidden/\n')
	await symlink('../', join(root, 'up'))
	await symlink('config/private', join(root, 'alias'))
	await symlink('loop', join(root, 'loop'))
	const vol = await localVolume(root, storage)
	for (const path of [
		'/../key',
		'/up/key',
		'/alias/key',
		'/config/PRIVATE/key',
		'/.GIT/index',
		'/.jfs/index.json',
		'/src/hidden/data'
	]) {
		await expect(vol.readFile(path)).rejects.toThrow('EACCES')
		await expect(vol.writeFile(path, bytes('bad'))).rejects.toThrow('EACCES')
	}
	await expect(vol.stat('/loop')).rejects.toThrow('ELOOP')
	await expect(vol.rm('/', { recursive: true })).rejects.toThrow('EACCES')
	await expect(vol.rm('/config', { recursive: true })).rejects.toThrow('EACCES')
	await expect(vol.rename('/config', '/move')).rejects.toThrow('EACCES')
	expect(await vol.readdir('/config')).toEqual([])
	expect(await readFile(join(storage, 'key'), 'utf8')).toBe('kept')
})

it('wakes an explicit watch on a save outside the Volume', async () => {
	const vol = await localVolume(root)
	const changed = vi.fn()
	const stop = await vol.watch('/a', changed)
	try {
		await vi.waitFor(async () => {
			await writeFile(join(root, 'a'), 'save')
			expect(changed).toHaveBeenCalled()
		}, 3000)
	} finally {
		stop()
	}
})

it('preserves hidden trees on recursive removal and never follows a child link', async () => {
	const vol = await localVolume(root)
	await mkdir(join(root, 'repo/.git'), { recursive: true })
	await writeFile(join(root, 'repo/.git/config'), 'config')
	await symlink('../repo', join(root, 'repo/loop'))
	await expect(vol.rm('/repo', { recursive: true })).rejects.toThrow('ENOTEMPTY')
	expect(await readFile(join(root, 'repo/.git/config'), 'utf8')).toEqual('config')
})
