import { mkdir, mkdtemp, realpath, rename, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { inDirectory } from './emacs.ts'

describe('inDirectory', () => {
	let root: string
	beforeAll(async () => {
		root = await realpath(await mkdtemp(join(tmpdir(), 'ghost-emacs-')))
		await mkdir(join(root, 'src'))
	})
	afterAll(() => rm(root, { recursive: true, force: true }))

	it('evaluates in the directory of the request, not the buffer Emacs shows', async () => {
		const expression = '(write-region "x" nil "notes.md") ; here'
		expect(await inDirectory(expression, { workspace: root, cwd: '/src' })).toBe(
			`(let ((default-directory "${root}/src/"))\n${expression}\n)`
		)
	})

	it('keeps a path that needs quoting one Lisp string', async () => {
		const odd = join(root, 'say "hi"\\')
		await mkdir(odd)
		expect(await inDirectory('(pwd)', { workspace: odd, cwd: '/' })).toBe(
			`(let ((default-directory ${JSON.stringify(`${odd}/`)}))\n(pwd)\n)`
		)
	})

	it('refuses a directory that is gone', async () => {
		await expect(inDirectory('(pwd)', { workspace: root, cwd: '/gone' })).rejects.toThrow(
			`The directory ${root}/gone is not there.`
		)
	})

	it('refuses a directory replaced by a link to another', async () => {
		await mkdir(join(root, 'docs'))
		await mkdir(join(root, 'elsewhere'))
		await rename(join(root, 'docs'), join(root, 'docs-old'))
		await symlink(join(root, 'elsewhere'), join(root, 'docs'))
		await expect(inDirectory('(pwd)', { workspace: root, cwd: '/docs' })).rejects.toThrow(
			`The directory ${root}/docs is not there.`
		)
	})
})
