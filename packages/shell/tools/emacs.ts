import { execFile } from 'node:child_process'
import { realpath, stat } from 'node:fs/promises'
import { promisify } from 'node:util'
import type { Origin, Tool } from '@justfiles/ghost'
import { devicePath } from '../paths.ts'

/** Emacs answers at once unless it is waiting on the user, for a minibuffer prompt say. */
const TIMEOUT_MS = 30_000

/** `emacsclient --eval` in the user's running Emacs. */
export function emacsTool(): Tool<{ expression: string }> {
	return {
		name: 'emacs',
		description: `Evaluate an Emacs Lisp expression in the user's running Emacs on this device with \`emacsclient --eval\`, and return the value Emacs prints. An error signalled in Emacs, or no Emacs server, comes back as an error with Emacs's message. It evaluates in the directory the request came from, so a relative path starts there. Emacs sees real paths: the Volume path \`/x\` is \`x\` in the workspace the request names, so from \`~/dev/app\` it is \`~/dev/app/x\` there. Use it to act in the user's editor, for example \`(find-file "~/dev/app/docs/a.md")\`, to ask what they have open, or to run their own commands.`,
		parameters: {
			type: 'object',
			properties: {
				expression: { type: 'string', description: 'Emacs Lisp expression to evaluate' }
			},
			required: ['expression']
		},
		async execute({ expression }, { signal, origin }) {
			let evaluated: string
			try {
				evaluated = await inDirectory(expression, origin)
			} catch (error) {
				return { text: (error as Error).message, isError: true }
			}
			try {
				const { stdout } = await promisify(execFile)('emacsclient', ['--eval', evaluated], {
					signal,
					timeout: TIMEOUT_MS
				})
				return { text: stdout.replace(/\n$/, '') }
			} catch (error) {
				if (signal.aborted) throw error
				const { stderr, killed, message } = error as {
					stderr?: string
					killed?: boolean
					message: string
				}
				if (killed)
					return { text: `Emacs did not answer in ${TIMEOUT_MS / 1000} seconds`, isError: true }
				return { text: stderr?.trim() || message, isError: true }
			}
		}
	}
}

/**
 * `expression` evaluated with `default-directory` the directory its request came from, not the
 * buffer Emacs shows now, so a relative path there means what it did when the user asked.
 * Throws when that directory is gone. As it is without a workspace.
 */
export async function inDirectory(expression: string, origin: Origin): Promise<string> {
	if (origin.workspace === undefined) return expression
	const dir = devicePath(origin.cwd, origin.workspace)
	// Its real path, as the sender resolved it: one moved, or replaced by a link, is not there.
	const real = await realpath(dir).catch(() => undefined)
	if (real !== dir || !(await stat(dir)).isDirectory())
		throw new Error(`The directory ${dir} is not there.`)
	// A JSON string reads as the same Lisp string; the line break ends a trailing comment.
	return `(let ((default-directory ${JSON.stringify(`${dir}/`)}))\n${expression}\n)`
}
