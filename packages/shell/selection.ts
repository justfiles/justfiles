import { createHash } from 'node:crypto'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { invalidOrigin } from '@justfiles/ghost'
import { shellDir, volumeCwd } from './paths.ts'
import type { Origin } from './protocol.ts'
import { readSettings } from './settings.ts'

type Options = { agent?: string; workspace?: string; kb?: string }
const hash = (...parts: (string | undefined)[]) =>
	createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24)
const tilde = (path: string) => path.replace(/^~(?=\/|$)/, homedir())
const expand = (path: string) => resolve(tilde(path))
function canonical(path: string): string {
	return existsSync(path) ? realpathSync(path) : join(canonical(dirname(path)), basename(path))
}
function directory(path: string) {
	const real = realpathSync(expand(path))
	if (!statSync(real).isDirectory()) throw new Error(`Not a directory: ${path}`)
	return real
}

/**
 * The conversation every command of one home and agent addresses: its daemon, lock, socket and
 * database in `runtime`. The daemon resolves only this, never a workspace or KB.
 */
export function conversation(
	options: Pick<Options, 'agent'> = {},
	env: NodeJS.ProcessEnv = process.env,
	base = shellDir()
) {
	const home = canonical(expand(env.GHOST_HOME || '~/.ghost'))
	const settings = readSettings(home)
	const agent = options.agent ?? env.GHOST_AGENT ?? settings.agent ?? 'main'
	if (!/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(agent)) throw new Error('Invalid agent id')
	// Older versions hashed a third part, a daemon per workspace and KB: none of their databases opens.
	const runtime = join(base, hash(home, agent))
	return { base, home, agent, runtime, settings }
}
export type Conversation = Omit<ReturnType<typeof conversation>, 'settings'>

/**
 * Every client command makes the same selection: the conversation, and the workspace and KB a
 * request from here acts in, its origin, which select nothing. Device configuration stays shared.
 */
export function selection(
	options: Options = {},
	env: NodeJS.ProcessEnv = process.env,
	base = shellDir()
) {
	const { settings, ...selected } = conversation(options, env, base)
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
	return { ...selected, root, kb, kbName }
}
export type Selection = ReturnType<typeof selection>

/**
 * Where a request sent from the directory `here` comes from, resolved by the caller: the
 * selection's workspace and KB, `here` in it, and when given, what sent it and the file, from
 * `here`, it is about. A file outside the workspace is refused, as is a label of more than one
 * short line.
 */
export function requestOrigin(
	{ root, kb, kbName }: Selection,
	here: string,
	{ from, file }: { from?: string; file?: string } = {}
): Origin {
	const path = file === undefined ? undefined : canonical(resolve(here, tilde(file)))
	const inside = path === undefined ? undefined : volumeCwd(path, root)
	if (inside === '/' && path !== root) throw new Error(`${file} is outside the workspace ${root}`)
	const origin: Origin = {
		workspace: root,
		cwd: volumeCwd(canonical(here), root),
		kb: kb === undefined ? null : { path: kb, ...(kbName === undefined ? {} : { name: kbName }) },
		...(from === undefined ? {} : { from }),
		...(inside === undefined ? {} : { file: inside })
	}
	const invalid = invalidOrigin(origin)
	if (invalid !== undefined) throw new Error(invalid)
	return origin
}
