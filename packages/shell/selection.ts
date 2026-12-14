import { createHash } from 'node:crypto'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { shellDir } from './paths.ts'
import { readSettings } from './settings.ts'

type Options = { agent?: string; workspace?: string; kb?: string }
const hash = (...parts: (string | undefined)[]) =>
	createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24)
const expand = (path: string) => resolve(path.replace(/^~(?=\/|$)/, homedir()))
function canonical(path: string): string {
	return existsSync(path) ? realpathSync(path) : join(canonical(dirname(path)), basename(path))
}
function directory(path: string) {
	const real = realpathSync(expand(path))
	if (!statSync(real).isDirectory()) throw new Error(`Not a directory: ${path}`)
	return real
}

/** Every CLI command, including watch and serve, makes the same selection.
 * A task has its own daemon, lock and database. Device configuration stays shared. */
export function selection(
	options: Options = {},
	env: NodeJS.ProcessEnv = process.env,
	base = shellDir()
) {
	const dir = expand(env.GHOST_HOME || '~/.ghost')
	const home = canonical(dir)
	const settings = readSettings(home)
	const agent = options.agent ?? env.GHOST_AGENT ?? settings.agent ?? 'main'
	if (!/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(agent)) throw new Error('Invalid agent id')
	const root = directory(options.workspace ?? env.GHOST_WORKSPACE ?? process.cwd())
	const defaults = Object.entries(settings.workspaces ?? {}).find(
		([path]) => canonical(expand(path)) === root
	)?.[1]
	const key = options.kb ?? env.GHOST_KB ?? defaults ?? settings.kb
	const named =
		key && !isAbsolute(key) && settings.kbs && Object.hasOwn(settings.kbs, key)
			? settings.kbs[key]
			: undefined
	const kb = key && key !== '-' ? directory(named ?? key) : undefined
	const kbName = named ? key : options.kb === undefined && kb ? env.GHOST_KB_ID : undefined
	const task = hash(root, kb)
	// Include the resolved binding so a changed alias cannot redirect an old daemon.
	const runtime = join(base, hash(home, agent, task))
	return { base, home, agent, root, kb, kbName, task, runtime }
}
export type Selection = ReturnType<typeof selection>
