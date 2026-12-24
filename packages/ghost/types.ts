import type { Models, ThinkingLevel } from '@earendil-works/pi-ai'
import type { Shell } from '@earendil-works/pi-durable/env'
import type { Volume } from '@justfiles/fs'
import type { Stat } from '@justfiles/fs/types'

// The portable files need ordinary file operations only. A shell can serve these
// directly from a directory without indexing it or opening a sync store.
export type MemoryVolume = Pick<
	Volume,
	'readFile' | 'writeFile' | 'appendFile' | 'mkdir' | 'readdir' | 'rename' | 'rm' | 'exists'
>

/** The file operations a workspace needs. A whole Volume has them, and so has a plain directory. */
export type WorkspaceVolume = MemoryVolume &
	Pick<Volume, 'stat' | 'readlink' | 'watch'> & {
		/**
		 * With `hashUpTo`, the `contentHash` of a regular file up to that size. An indexed Volume
		 * always has it; a directory computes it only when asked.
		 */
		lstat(path: string, opts?: { hashUpTo: number }): Promise<Stat>
	}

/** Read-only view for listing workspace skills without starting a shell or indexing the project. */
export type SkillFiles = Pick<MemoryVolume, 'readdir' | 'readFile'>

/** Everything the ghost needs, handed in by the shell. */
export interface GhostDeps {
	/**
	 * Workspace files, with `deny`, `bash` and `kb` the targets of every turn, or with `bind` of
	 * one whose origin names no workspace. Also holds legacy /.ghost when home is omitted.
	 */
	volume?: WorkspaceVolume
	/**
	 * Binds each turn whose origin names a workspace to the targets there, in place of `volume`,
	 * `deny`, `bash` and `kb`, so asks from several roots share one conversation.
	 */
	bind?: {
		/** The Bash every binding gives, which declares the `bash` tool; none without it. */
		bash?: 'volume' | 'device'
		/** Optional workspace files for the prompt, subject to the same exclusions as open. */
		skillFiles?(workspace: string): SkillFiles | undefined
		/**
		 * The targets of a turn from `origin`, opened at the turn's first call of a file, Bash,
		 * KB or `read_source` tool, released once the turn ends, aborted or not, and opened again
		 * for a turn resumed after a restart. Throws when a target is gone, never standing in
		 * another: the call fails with the message.
		 */
		open(origin: Origin & { workspace: string }): Promise<Binding>
	}
	/**
	 * Fixed for the life of this conversation and its state database. With a `task`, daily notes
	 * and transcripts stay that task's. Without one, notes go to the agent's journal for this
	 * shell, and recent notes come from every shell and task.
	 */
	home?: { volume: MemoryVolume; agent: string; task?: string }
	/** Optional, independent knowledge base, beside `volume`. */
	kb?: MemoryVolume
	/** Serialize shared home writes across daemons on this device. */
	withMemoryLock?: <T>(write: () => Promise<T>) => Promise<T>
	/**
	 * Where the harness keeps conversation state. The ghost owns every table in it: rotating
	 * the state drops all but its own. Closed by `Ghost.close`.
	 */
	state: StateDatabase
	/** Built by the shell; credentials are the shell's. */
	models: Models
	shell: ShellRecord
	/** Bash beside `volume`. */
	bash?: Shell & { scope: 'volume' | 'device' }
	/** Declared for every turn; each call gets its turn's origin. */
	tools?: Tool[]
	/** Volume paths excluded from built-in file tools. The host enforces its own shell policy. */
	deny?: readonly string[]
	/** The user's home directory on the host's device: a workspace under it reads from `~`. */
	userHome?: string
	settings?: GhostSettings
}

/** What the tools of a turn reach, as `GhostDeps.bind` opens it for the turn's origin. */
export interface Binding {
	/** The workspace, rooted at `/`. */
	volume: WorkspaceVolume
	/** Volume paths excluded from built-in file tools, as `GhostDeps.deny`. */
	deny?: readonly string[]
	/** Runs `bash` in the workspace, in the scope `GhostDeps.bind` names. */
	bash?: Shell
	/** The origin's KB; none for an origin without one. */
	kb?: MemoryVolume
	/** Frees what `open` took, such as the shell's processes. */
	release?(): Promise<void>
}

/**
 * Where an ask or observation comes from, resolved by its sender and kept with it: the place
 * its turn acts in, also when it waits in the queue, is retried or resumes after a restart. A
 * host with a single Volume can give `cwd` alone.
 */
export type Origin = {
	/** The workspace, as the host names it: the path of its root on the host's device. */
	workspace?: string
	/** The working directory: a normalized Volume path in the workspace. */
	cwd: string
	/** The KB the input may consult; `null` for none, a detached one included. */
	kb?: { path: string; name?: string } | null
	/** What sent it, as the model reads it: `Emacs`, `Build`. */
	from?: string
	/** The file it is about, a normalized Volume path. */
	file?: string
}

/** This shell: a device running the ghost, with its own conversation and state. */
export interface ShellRecord {
	id: string
	/** Installation identity when a readable id alone cannot distinguish two owners. */
	uuid?: string
	name: string
	kind: string
}

export interface GhostSettings {
	/** Without one, every ask fails. */
	model?: { provider: string; modelId: string }
	/** Default reasoning effort for conversation turns. */
	effort?: ThinkingLevel
	/** Names the day of the daily notes and the time in the prompt. Default `UTC`. */
	timeZone?: string
	/**
	 * Consolidation of the agent's notes into its memory, once a day in `timeZone` after
	 * an ask; on unless `false`. One shell per Volume has it on.
	 */
	consolidate?: boolean
	/**
	 * The hour, 0 to 23 in `timeZone`, a day starts at. The first ask of a day starts a new
	 * session, as `newSession` does, so each day's conversation begins from memory alone.
	 * Default 4; `false` keeps one session across days.
	 */
	dayBoundary?: number | false
	/** Automatic compaction; on unless `false`. An object tunes its thresholds, in tokens. */
	compaction?:
		| boolean
		| { reserveTokens?: number; keepRecentTokens?: number; backgroundTokens?: number }
}

export type SqlValue = null | number | bigint | string | Uint8Array

/** Asynchronous methods; node:sqlite, a Durable Object's SQL, or ":memory:" all fit. */
export interface StateDatabase {
	exec(sql: string): Promise<void>
	runCounted(sql: string, ...params: SqlValue[]): Promise<number>
	run(sql: string, ...params: SqlValue[]): Promise<void>
	get<T extends object>(sql: string, ...params: SqlValue[]): Promise<T | undefined>
	all<T extends object>(sql: string, ...params: SqlValue[]): Promise<T[]>
	/** All work inside uses `tx`; calling the database itself from `fn` never settles. */
	transaction<T>(fn: (tx: Omit<StateDatabase, 'transaction' | 'close'>) => Promise<T>): Promise<T>
	close(): Promise<void>
}

/** TypeBox objects are JSON Schema, so either works. */
export type JsonSchema = object

/** A machine capability. A call cut off by a restart is not rerun; the model is told. */
export interface Tool<P = unknown> {
	name: string
	description: string
	parameters: JsonSchema
	/**
	 * `origin` is where the input the turn answers came from, and `cwd` its directory, a Volume
	 * path: the same for every call of a turn. Throwing is an error result.
	 */
	execute(params: P, ctx: { signal: AbortSignal; cwd: string; origin: Origin }): Promise<ToolResult>
}

export interface ToolResult {
	text: string
	isError?: boolean
}

export interface Ghost {
	/**
	 * Settles when the input is answered or fails, and rejects when the ghost closes first. A
	 * retry with the same `id`, also after reopening, waits for the same input instead of
	 * submitting it again, and is refused when it comes from elsewhere. `origin` says where it was
	 * asked from, and the model reads it in a line above `text`; `context` says more, such as the
	 * editor's place and the rules there, and the model reads it beside `text` while the
	 * transcript keeps it apart. A steer joins the running turn only from where that turn acts.
	 */
	ask(
		text: string,
		opts: { id: string; whenBusy?: 'queue' | 'steer'; origin?: Origin; context?: string }
	): Promise<Settled>
	/**
	 * Show the agent `batch`, an account of what the user did, in the same conversation as
	 * their asks. It is not their words: the model reads it as data, may use no tool but
	 * `stay_silent` and `read_source`, which reads a few bounded excerpts of workspace files
	 * from its `origin`, and either remarks or ends silently. Admitted only while idle, never
	 * queued; a retry with the same `id` waits for the same observation. The transcript shows
	 * only a remark, as an ordinary answer.
	 */
	observe(batch: string, opts: { id: string; origin?: Origin }): Promise<Observed>
	abort(): Promise<void>
	/**
	 * Start a new context; the model no longer sees older entries. Notes on the old one go to
	 * the daily file first, and `handoff` opens the new one.
	 */
	newSession(handoff?: string): Promise<void>
	/** The listener gets a snapshot first, then every change. Returns the unsubscribe. */
	watch(listener: (event: TranscriptEvent) => void): () => void
	close(): Promise<void>
}

export type Settled =
	| { id: string; status: 'done'; text: string }
	| { id: string; status: 'failed'; failure: Failure }

/**
 * How an observation ended: a remark, the agent choosing silence, `busy` when another input
 * was being answered so it was never admitted, or failed.
 */
export type Observed =
	| { id: string; status: 'remark'; text: string }
	| { id: string; status: 'silent' }
	| { id: string; status: 'busy' }
	| { id: string; status: 'failed'; failure: Failure }

export interface Failure {
	kind: 'aborted' | 'auth' | 'quota' | 'context' | 'rate_limit' | 'network' | 'error'
	message: string
}

/** The active transcript: what the model sees, from the newest reset or compaction on. */
export interface Transcript {
	session: string
	entries: TranscriptEntry[]
	/** The answer text written so far, while one is being generated. */
	partial?: string
}

/** `at` is when it was said, as an ISO time, when pi kept one. */
export type TranscriptEntry = (
	| {
			id: number
			kind: 'user'
			text: string
			/** The `id` the input was asked with. */
			askId?: string
			/** Where the user asked from, sent beside `text`. */
			context?: string
	  }
	| {
			id: number
			kind: 'assistant'
			text: string
			toolCalls: { id: string; name: string; args: unknown }[]
			/** Set when the response failed or was aborted. */
			error?: string
	  }
	| { id: number; kind: 'tool'; callId: string; name: string; text: string; isError: boolean }
	| { id: number; kind: 'reset'; handoff?: string }
	| { id: number; kind: 'compaction'; summary: string }
) & {
	at?: string
	/**
	 * The real root of the workspace of the input the entry answers or is, from its origin, where
	 * the Volume paths it writes lead; absent when that is not known.
	 */
	workspace?: string
}

export interface GhostStatus {
	/** An input is being answered. */
	busy: boolean
	/** The input being answered is an observation: background work with nothing to show yet. */
	observing?: true
	/** Inputs waiting for the current one. */
	queued: number
	/**
	 * The daily consolidation, absent when off: `from` is the first day whose notes are not in
	 * core.md yet, and `running` says a run is going, which the host keeps running for.
	 */
	consolidation?: { from: string; running: boolean }
	/** Estimated starting load, independent of the conversation's cumulative usage. */
	context?: {
		model?: string
		effort?: ThinkingLevel
		windowTokens?: number
		injectedTokens: number
		percent?: number
		toolTokens: number
		sections: Record<string, number>
	}
	/** Provider-reported input of the last model request, including cached input. */
	lastInputTokens?: number
	usage: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number }
}

/**
 * Apply in order: `snapshot` replaces everything, `entry` appends to the transcript, `text`
 * extends `partial`, and `status` replaces the status. A reset or compaction comes as a
 * snapshot, since it drops earlier entries.
 */
export type TranscriptEvent =
	| { type: 'snapshot'; transcript: Transcript; status: GhostStatus }
	| { type: 'entry'; entry: TranscriptEntry }
	| { type: 'text'; delta: string }
	| { type: 'tool'; callId: string; name: string; args: unknown }
	| { type: 'status'; status: GhostStatus }
