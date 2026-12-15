import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BACKGROUND_CONTEXT as context, withAbortSignal } from '@earendil-works/chord/context'
import { OutputBuffer } from '@earendil-works/chord/output'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { deviceShell } from './bash.ts'

describe.skipIf(process.platform !== 'darwin')('deviceShell', () => {
	let base: string
	let root: string
	let denied: string
	async function run(command: string, cwd = '/', timeout?: number, signal?: AbortSignal) {
		const output = new OutputBuffer({ maxBytes: 50 * 1024, maxLines: 2000, retain: 'tail' })
		const result = await deviceShell({ root, denied }).exec(
			command,
			{ cwd, timeout, onOutput: (chunk) => output.push(chunk) },
			signal ? withAbortSignal(signal, context) : context
		)
		output.end()
		return {
			text: output.snapshot().text.trimEnd(),
			code: result.ok ? result.value.exitCode : result.error.code
		}
	}

	beforeAll(async () => {
		base = await realpath(await mkdtemp(join(tmpdir(), 'ghost-bash-')))
		root = join(base, 'files')
		denied = join(root, 'private')
		await mkdir(join(root, 'docs'), { recursive: true })
		await mkdir(denied)
		await writeFile(join(denied, 'credentials.json'), 'secret')
		await symlink(denied, join(base, 'link'))
		await symlink(join(denied, 'credentials.json'), join(root, 'docs', 'file-link'))
	})

	afterAll(async () => {
		await rm(base, { recursive: true, force: true })
	})

	it('runs in the ask’s directory mapped under the root', async () => {
		expect(await run('pwd', '/docs')).toEqual({ text: join(root, 'docs'), code: 0 })
		expect(await run('pwd')).toEqual({ text: root, code: 0 })
	})

	it('sets GHOST_VOLUME to the root', async () => {
		expect(await run('cd docs; echo "$GHOST_VOLUME"', '/')).toEqual({ text: root, code: 0 })
	})

	it('reports a failing command with its exit code and output', async () => {
		expect(await run('echo out; echo err >&2; exit 3')).toEqual({
			text: 'out\nerr',
			code: 3
		})
	})

	it('cuts long output to its end', async () => {
		const { text } = await run('seq 1 3000')
		expect(text.split('\n')[0]).toBe('1001')
		expect(text.endsWith('\n3000')).toBe(true)
	})

	it('keeps partial output on timeout', async () => {
		expect(await run('echo started; sleep 30', '/', 0.5)).toEqual({
			text: 'started',
			code: 'timeout'
		})
	})

	it('cancels the command on abort', async () => {
		const controller = new AbortController()
		const pending = run('sleep 30', '/', undefined, controller.signal)
		setTimeout(() => controller.abort(), 50)
		expect((await pending).code).toBe('aborted')
	})

	it('cannot read or write the denied directory', async () => {
		for (const command of [
			`cat ${denied}/credentials.json`,
			`ls ${denied}`,
			`echo x > ${denied}/new`,
			`cat ${base}/link/credentials.json`,
			'cat docs/file-link'
		]) {
			const { text, code } = await run(command)
			expect(code, command).not.toBe(0)
			expect(text, command).toContain('Operation not permitted')
			expect(text, command).not.toContain('secret')
		}
	})

	it('finds nothing from the denied directory when it searches everything', async () => {
		const { text } = await run(`grep -r secret ${base} 2>/dev/null; true`)
		expect(text).toBe('')
	})
})
