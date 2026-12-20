import {
	appendFile,
	chmod,
	lstat,
	mkdir,
	readdir,
	readFile,
	realpath,
	rename,
	rm,
	writeFile
} from 'node:fs/promises'
import { join, sep } from 'node:path'
import type { Volume } from '@justfiles/fs'
import { FileType } from '@justfiles/fs/types'
import type { GhostDeps } from '@justfiles/ghost'

/** Access a small subset of Volume directly. No index, scan or sidecar in a KB.
 * Reject links instead of following them out of the selected directory. `root` is a real path,
 * and stays one: a root moved, or reached through a link put in place of a folder above it,
 * fails every call. */
export function files(
	root: string,
	denied?: string
): NonNullable<GhostDeps['kb']> & Pick<Volume, 'chmod'> {
	async function local(path: string) {
		// An unmounted KB must never be silently recreated on the local disk.
		const real = await realpath(root).catch(() => undefined)
		if (real !== root || !(await lstat(root)).isDirectory()) throw new Error(`${root} is not there`)
		let at = root
		for (const part of path.split('/').filter(Boolean)) {
			if (part === '..' || part === '.' || part.includes('\\')) throw new Error('Invalid path')
			at = join(at, part)
			if (denied && (at === denied || at.startsWith(denied + sep)))
				throw new Error('EACCES: private')
			try {
				if ((await lstat(at)).isSymbolicLink()) throw new Error('EACCES: symbolic link')
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
			}
		}
		return at
	}
	return {
		async readFile(p) {
			return readFile(await local(p))
		},
		async writeFile(p, data, opts) {
			if (opts?.ifHash !== undefined || opts?.update)
				throw new Error('Unsupported conditional write')
			await writeFile(await local(p), data, { mode: 0o600, flag: opts?.exclusive ? 'wx' : 'w' })
		},
		async appendFile(p, data) {
			await appendFile(await local(p), data, { mode: 0o600 })
		},
		async mkdir(p, opts) {
			await mkdir(await local(p), { mode: 0o700, ...opts })
		},
		async chmod(p, mode) {
			await chmod(await local(p), mode)
		},
		async rename(from, to) {
			await rename(await local(from), await local(to))
		},
		async rm(p, opts) {
			await rm(await local(p), opts)
		},
		async exists(p) {
			try {
				await lstat(await local(p))
				return true
			} catch {
				return false
			}
		},
		async readdir(p) {
			const dir = await local(p)
			return (await readdir(dir, { withFileTypes: true }))
				.filter((d) => !d.isSymbolicLink() && join(dir, d.name) !== denied)
				.map((d) => ({
					name: d.name,
					ino: join(dir, d.name),
					type: d.isDirectory() ? FileType.Directory : FileType.Regular
				}))
		}
	}
}
