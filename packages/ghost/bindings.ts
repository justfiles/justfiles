import { volumeEnv } from './env.ts'
import type { GhostDeps, MemoryVolume, Origin } from './types.ts'

/** What a turn's tools reach: its workspace as pi's environment, and its KB. */
export type Bound = { env: ReturnType<typeof volumeEnv>; kb?: MemoryVolume }

type Opened = Bound & { release?: () => Promise<void> }
type Held = { run: string; bound: Promise<Opened>; users: number; released?: true }

/**
 * The targets of the running turn, by the origin of the input it answers. A turn's first call
 * opens them, through `bind` for an origin with a workspace and otherwise from `volume`; its
 * later calls share them, and they are released once another turn starts or `end` says the turn
 * is over, after the calls still using them return. Nothing is switched for the process: each
 * turn has its own.
 */
export function turnBindings({ volume, deny, bash, kb, bind }: GhostDeps) {
	const single = volume && volumeEnv(volume, deny, bash)
	let held: Held | undefined
	const releasing = new Set<Promise<void>>()

	async function open(origin: Origin): Promise<Opened> {
		const { workspace } = origin
		if (bind !== undefined && workspace !== undefined) {
			const binding = await bind.open({ ...origin, workspace })
			const env = volumeEnv(binding.volume, binding.deny, binding.bash)
			return {
				env,
				kb: binding.kb,
				async release() {
					await env.close()
					await binding.release?.()
				}
			}
		}
		if (single === undefined) throw new Error('This input names no workspace to act in.')
		return { env: single, kb }
	}

	/** Release `turn`'s targets once no call uses them; it is no longer held. */
	function retire(turn: Held) {
		if (turn.users > 0 || turn.released) return
		turn.released = true
		const done = turn.bound
			.then((bound) => bound.release?.())
			.catch(() => {})
			.finally(() => releasing.delete(done))
		releasing.add(done)
	}

	/** The running turn is now `run`, or none: release any other's targets. */
	function end(run: string | undefined) {
		if (held && held.run !== run) {
			retire(held)
			held = undefined
		}
	}

	return {
		end,
		skillFiles: single?.skillFiles,
		/** Run `fn` with the targets of the turn `run`, which acts where `origin` says. */
		async use<T>(run: string, origin: Origin, fn: (bound: Bound) => Promise<T>): Promise<T> {
			if (held?.run !== run) {
				if (held) retire(held)
				const turn: Held = { run, bound: open(origin), users: 0 }
				// A target that is gone fails this call; the next one tries again.
				turn.bound.catch(() => {
					if (held === turn) held = undefined
				})
				held = turn
			}
			const turn = held
			turn.users++
			try {
				return await fn(await turn.bound)
			} finally {
				turn.users--
				if (held !== turn) retire(turn)
			}
		},
		async close() {
			end(undefined)
			await Promise.all(releasing)
			await single?.close()
		}
	}
}
