import type { Volume } from '@justfiles/fs'
import type {
	ActionMeta,
	AppBundle,
	AppManifest,
	DispatchResult,
	InstalledApp,
	Message,
	RawAppHandle,
	RuntimeContext,
	Subscription
} from './app.ts'
import type { Capabilities, CapabilityCall } from './capabilities/types.ts'
import { apps, type FetchAsset } from './kernel.app.ts'
import { capabilityResolver } from './kernel.capability.ts'
import { commandRuntime } from './kernel.command.ts'
import { stateStore } from './kernel.state.ts'
import { subscriptionRuntime } from './kernel.subscription.ts'
import { CMD_RESULT_PREFIX, SUB_EVENT_PREFIX } from './sdk.ts'

export type {
	ActionMeta,
	AppBundle,
	AppHandle,
	AppManifest,
	CapabilityDecl,
	// Already the return type of `app()` below — named here so a host can write it
	// down instead of reaching for `Awaited<ReturnType<…>>`.
	InstalledApp,
	Message,
	RawAppHandle
} from './app.ts'
// `install(app: AppBundle)` and `dispatch(appId, message: Message)` are the
// kernel's API surface, so a host (frieren) needs these to wire a transport.
export { appBundleFromMemory, safeBundlePath } from './app.ts'
// The one capability seam a host wires in (a local registry, a remote proxy, or
// both composed). Re-exported so a host types its wiring against it.
export type { Capabilities } from './capabilities/types.ts'

interface System {
	fs: Volume
	sandbox: GetSandbox
	clock: Clock
	// How this host reaches a hosted app's origin to mount its payload (see
	// `AppManifest.baseUrl`). The browser's `fetch` in a client; the `ASSETS` binding
	// in the worker, where a built-in's bytes are a local asset read. Absent → only
	// apps whose bytes live in the volume can run.
	fetchAsset?: FetchAsset
	// The host's capability seam. Either a built registry, or a FACTORY the kernel
	// calls with ITSELF — so a kernel-reflective capability (devkit, which reads
	// installed bundles and installs drafts) gets the exact kernel it lives in, never
	// a hand-passed instance. The kernel owns the seam; apps never receive it
	// directly. Before each call the kernel attaches the app's DECLARED scopes (not
	// what the isolate claims) and its appId, so a compromised isolate cannot
	// escalate scope or reach an undeclared capability. Absent → commands fail
	// "unavailable" and subscriptions are inert.
	capabilities?: Capabilities | ((kernel: Kernel) => Capabilities)
}

export type GetSandbox = (input: { appId: string; code: string }) => Promise<Sandbox>

export type Sandbox = {
	run(message: Message, ctx: RuntimeContext): Promise<DispatchResult<unknown>>
	initialState?(): Promise<unknown>
	actions?(): Promise<Record<string, ActionMeta>>
	// Declared capabilities (local name → { id, scopes }). The kernel reads
	// these to attach trusted scopes; mirrors `actions()` as a bundle accessor.
	capabilities?(): Promise<Record<string, { id: string; scopes: readonly string[] }>>
	// Run a declared procedure (Part C). The kernel builds the `app` handle and
	// invokes this OUTSIDE the dispatch queue; the handle's `dispatch`/`read`
	// round-trip back into the kernel.
	runProcedure?(name: string, params: unknown, app: RawAppHandle): Promise<unknown>
	// The streams the given state declares (Part D). The kernel calls this after
	// every commit (and on boot) to diff the live stream set. Absent → no streams.
	subscriptions?(state: unknown): Promise<Subscription[]>
}
type Clock = object

type AppId = string
type Unsubscribe = () => void

export interface Kernel {
	install: (app: AppBundle) => Promise<AppId> // after install, we get stable appId
	uninstall: (appId: AppId) => Promise<void>
	subscribe: (handler: KernelEventHandler) => Unsubscribe
	// Call a PUBLIC action, as discovery advertises it: a name the app does not declare,
	// or whose audience excludes the caller, is refused. The caller is the agent when
	// `actor` is 'agent' and the GUI otherwise, so a host must set `actor` itself and
	// never forward one it received.
	dispatch: (appId: AppId, message: Message) => Promise<unknown>
	// Resolve once the app is idle — the per-app queue is drained AND no command
	// is in flight — at a committed version >= `seq`. A command runs outside the
	// queue and re-enters its result as a fresh message, so quiescence means the
	// whole emit→run→result cascade has settled. The monotonic `seq` rides on
	// every `app.update` event. This is the quiescence primitive procedures
	// (later phases) wait on; the GUI never calls it.
	settled: (appId: AppId, seq: number, opts?: { timeout?: number }) => Promise<unknown>
	state: (appId: AppId) => Promise<unknown> // current persisted state, or the app initial state
	// Reload capabilities, procedures, and subscriptions after an external bundle write.
	reloadBundle: (appId: AppId) => Promise<void>
	// The public actions offered to the agent.
	actions: (appId: AppId) => Promise<Record<string, ActionMeta>>
	app: (appId: AppId) => Promise<InstalledApp> // manifest (entry paths) + read assets by path
	list: () => Promise<AppManifest[]> // installed-app catalog for the host launcher (hidden ids omitted)
	// Tear down the in-memory runtime. Durable state remains on the Volume.
	dispose: () => void
}

type AppState = object

type KernelEventHandler = (event: Event) => void

// ----- events -----

type Event =
	| {
			type: 'app.update'
			appId: string
			state: AppState
			// Monotonic per-app version, bumped on each committed state write.
			// Push consumers can order/dedupe by it; `settled` waits on it.
			seq: number
	  }
	| {
			type: 'app.error'
			appId: string
			error: string
	  }
	// Catalog lifecycle — the SET of installed apps changed (a bundle was created,
	// overwritten, or removed). Distinct from `app.update`, which is a running app's
	// STATE advancing. Consumers that render the catalog (a launcher, an OS
	// projection) subscribe and re-read `list()`. Never emitted for hidden ids (a
	// hidden app is off the catalog surface — see `hidden`); overwrite reuses
	// `app.installed`, since no consumer distinguishes create from replace.
	| {
			type: 'app.installed'
			appId: string
	  }
	| {
			type: 'app.uninstalled'
			appId: string
	  }
	| {
			type: 'system.error'
			error: string
	  }

// ------------------

function text(data: Uint8Array): string {
	return new TextDecoder().decode(data)
}

// A hidden app is off the CATALOG surface: not enumerated by `list()`, and its
// install/uninstall raises no lifecycle event. It stays fully addressable by
// exact id (`app`/`state`/`dispatch`/`subscribe`) and still emits `app.update` —
// exactly the dotfile convention (`ls` hides `.foo`, `cat .foo` works). The one
// generic rule the kernel enforces so it never learns caller conventions like
// "preview": devkit names live previews `.preview.<slug>` to opt into it.
function hidden(id: string): boolean {
	return id.startsWith('.')
}

// A name a caller may use at all. The type is checked because a wire message can carry
// anything, and `['add']` would otherwise look up `add`; the prefixes address the
// kernel's own deliveries, so even an app that advertises one cannot make it public.
function isPublicName(name: unknown): boolean {
	return (
		typeof name === 'string' &&
		!name.startsWith(CMD_RESULT_PREFIX) &&
		!name.startsWith(SUB_EVENT_PREFIX)
	)
}

// The one audience rule, for what a caller discovers and what it may dispatch.
function offeredTo(caller: 'gui' | 'agent', { audience = 'both' }: ActionMeta): boolean {
	return audience === 'both' || audience === caller
}

export function kernel({ fs, sandbox, capabilities, fetchAsset }: System): Kernel {
	// The app store owns the `/applications/<id>` bundle layout; the state store
	// owns each app's guarded state transactions + commit version; the capability resolver
	// owns the local-name → trusted { id, scopes } boundary. The kernel orchestrates
	// the rest (commands, streams) on top of them.
	const store = apps(fs, fetchAsset)
	const states = stateStore(fs)
	const resolver = capabilityResolver(
		async (appId) => (await loadBundle(appId)).sandbox.capabilities?.() ?? {}
	)
	// Resolve the capability seam against THIS kernel. A factory is called with the
	// kernel itself, so a kernel-reflective capability (devkit) gets the exact
	// instance it lives in — and the kernel↔capability cycle is broken HERE, once,
	// instead of by a forward-ref in every host. `self` is for LATER use (invoke
	// time); a factory must not call it during construction — the runtimes below
	// aren't wired yet. `return self` so host and capability share ONE identity.
	const self: Kernel = {
		install,
		uninstall,
		dispatch,
		settled,
		state,
		reloadBundle,
		actions,
		subscribe,
		app,
		list,
		dispose
	}
	const caps = typeof capabilities === 'function' ? capabilities(self) : capabilities
	let disposed = false
	// The command runtime (Part B) runs an edge's emitted Command off-queue and
	// re-enters its Result via `deliver`. It owns the in-flight count `settled`
	// waits on (via `commands.pending`).
	const commands = commandRuntime({
		resolve: resolver.resolve,
		invoke: caps ? invoke : undefined,
		dispatch: deliver,
		onError: backgroundError
	})
	// The subscription reconciler (Part D) keeps the streams an app's state
	// declares alive, re-entering each event via `deliver`. `loadDesired` rebuilds
	// the set from persisted state when warming from boot.
	const subs = subscriptionRuntime({
		resolve: resolver.resolve,
		subscribe: caps?.subscribe,
		dispatch: deliver,
		enqueue,
		loadDesired: async (appId) => {
			if (!(await store.has(appId))) return null
			const { sandbox: sb } = await loadBundle(appId)
			return (await sb.subscriptions?.((await states.read(appId)).value)) ?? []
		},
		onError: backgroundError
	})
	const handlers = new Set<KernelEventHandler>()
	// Per-app serialization. `queues` holds each app's tail promise so every
	// dispatch (GUI, agent, capability event) runs to completion before the next
	// begins. This orders local reducer events. The volume guard below also protects
	// the transaction from a synced write that lands while the reducer is running.
	const queues = new Map<AppId, Promise<void>>()
	// Each app's action table, so `dispatch` checks and routes a call without an
	// `actions()` RPC each time. Only good for the code it was read from: sync can
	// replace a bundle without telling this kernel. Also dropped on reload, for a host
	// that serves new code behind the same entry (the dev server).
	const tables = new Map<AppId, { code: string; actions?: Record<string, ActionMeta> }>()
	return self

	// Chain `task` after the app's current tail so per-app work is strictly
	// serialized. The stored tail always resolves (errors are swallowed there)
	// so one failed dispatch never wedges the queue; the returned promise still
	// carries the real result/rejection to the caller.
	function enqueue<T>(appId: AppId, task: () => Promise<T>): Promise<T> {
		const prev = queues.get(appId) ?? Promise.resolve()
		const run = prev.then(task, task)
		queues.set(
			appId,
			run.then(
				() => {},
				() => {}
			)
		)
		return run
	}

	// Load the app's sandbox: read its compiled entry and hand it to the host's
	// `GetSandbox`. The adapters content-address the isolate, so repeated loads
	// of the same bytes reuse it.
	async function loadBundle(appId: AppId): Promise<{ code: string; sandbox: Sandbox }> {
		const installed = await store.get(appId)
		if (!installed) throw new Error(`app not found: ${appId}`)
		const code = text(await installed.read(installed.manifest.app))
		return { code, sandbox: await sandbox({ appId, code }) }
	}

	// The gate on a public dispatch: the action's meta, or a refusal. Runs in the app's
	// queue, so calls never race to fill `tables`. A sandbox with no `actions` method
	// (a bare test host) declares nothing more to enforce; an EMPTY table declares that
	// nothing is callable.
	async function publicAction(
		appId: AppId,
		bundle: { code: string; sandbox: Sandbox },
		message: Message
	): Promise<ActionMeta | undefined> {
		if (!isPublicName(message.type)) throw new Error(`unknown action: ${message.type}`)
		let table = tables.get(appId)
		if (table?.code !== bundle.code) {
			const actions = bundle.sandbox.actions && ((await bundle.sandbox.actions()) ?? {})
			table = { code: bundle.code, actions }
			tables.set(appId, table)
		}
		if (!table.actions) return undefined
		const meta = Object.hasOwn(table.actions, message.type)
			? table.actions[message.type]
			: undefined
		if (!meta || !offeredTo(message.actor === 'agent' ? 'agent' : 'gui', meta))
			throw new Error(`unknown action: ${message.type}`)
		return meta
	}

	// Kernel-mediated capability invocation for a procedure's `app.cap` methods.
	// Same trust boundary as the command executor: the app names a LOCAL
	// capability, the kernel resolves the trusted id + declared scopes — never
	// the isolate.
	async function invokeCapability(
		appId: AppId,
		capability: string,
		method: string,
		args: readonly unknown[],
		actor?: string
	): Promise<unknown> {
		const declared = await resolver.resolve(appId, capability)
		if (!declared) throw new Error(`undeclared capability: ${capability}`)
		if (!caps) throw new Error('capability execution unavailable')
		return invoke({
			appId,
			capability: declared.id,
			method,
			args,
			scopes: declared.scopes,
			actor
		})
	}

	async function invoke(call: CapabilityCall): Promise<unknown> {
		assertActive()
		if (!caps) throw new Error('capability execution unavailable')
		if (call.capability !== 'ai' || call.method !== 'runAgent') return caps.invoke(call)
		return caps.invoke({
			...call,
			app: {
				bindings: await resolver.all(call.appId),
				invoke: (name, method, args) => invokeCapability(call.appId, name, method, args, call.actor)
			}
		})
	}

	async function settled(appId: AppId, seq: number, opts?: { timeout?: number }): Promise<unknown> {
		assertActive()
		const deadline = opts?.timeout ? Date.now() + opts.timeout : Number.POSITIVE_INFINITY
		// Wait out both the queue and any in-flight command until neither advances:
		// a queued task may enqueue more, and a command (run off-queue) re-enters
		// its result as a fresh dispatch. Idle means the queue didn't move while we
		// waited AND no command is outstanding. Once idle the committed version
		// must be >= seq; if it isn't, nothing pending will ever reach it.
		while (true) {
			const tail = queues.get(appId)
			const pendingCommand = commands.pending(appId)
			await Promise.all([
				(tail ?? Promise.resolve()).catch(() => {}),
				pendingCommand ?? Promise.resolve()
			])
			assertActive()
			if (queues.get(appId) === tail && !commands.pending(appId)) {
				if (states.seq(appId) >= seq) return state(appId)
				throw new Error(
					`settled: app ${appId} idle at seq ${states.seq(appId)}, never reached ${seq}`
				)
			}
			if (Date.now() > deadline) throw new Error(`settled: timeout waiting for app ${appId}`)
		}
	}

	function emit(event: Event): void {
		// Snapshot: a handler may unsubscribe (e.g. SSE connection close)
		// while we iterate.
		for (const handler of [...handlers]) handler(event)
	}

	function backgroundError(appId: AppId, error: string): void {
		if (disposed) {
			console.error(`[app:${appId}] discarded background work after runtime reset: ${error}`)
			return
		}
		emit({ type: 'app.error', appId, error })
	}

	function assertActive(): void {
		if (disposed) throw new Error('Runtime reset while the app was running. Try again.')
	}

	async function install(app: AppBundle): Promise<AppId> {
		assertActive()
		const appId = await store.install(app)
		assertActive()
		// The bundle changed — its declared capabilities, procedures, and
		// `subscriptions(state)` may have too. Drop the memoized caps/actions and stop
		// the running streams, then re-warm against the NEW bundle so streams the
		// installed state declares (incl. an unconditional `init` stream) come up
		// without waiting for a first dispatch/snapshot (Part D).
		await reloadBundle(appId)
		subs.ensure(appId)
		if (!hidden(appId)) emit({ type: 'app.installed', appId })
		return appId
	}

	async function uninstall(appId: AppId): Promise<void> {
		assertActive()
		await store.uninstall(appId)
		assertActive()
		// State and per-app data outlive the bundle dir, and the memoized
		// caps/actions/streams are keyed off it — tear them all down here, the one
		// place that crosses the stores into the runtime subsystems.
		await states.drop(appId)
		await fs.rm(`/data/${appId}`, { recursive: true, force: true })
		subs.stop(appId)
		resolver.forget(appId)
		tables.delete(appId)
		if (!hidden(appId)) emit({ type: 'app.uninstalled', appId })
	}

	// Public dispatch. The queue is occupied SYNCHRONOUSLY (before any await) so a
	// fire-and-forget `dispatch` is immediately visible to `settled`. The queued
	// router checks the call (see `publicAction`), then decides: a procedure (Part C)
	// is a caller that must block nothing — it is kicked off OUTSIDE the queue and the
	// slot returns at once, so it never deadlocks against its own `settled`. A plain
	// message runs serialized via `dispatchNow`; the agent default is that a plain
	// agent dispatch which changed state resolves with the SETTLED state (act →
	// converged model), while the GUI gets the immediate result and renders via push.
	function dispatch(appId: AppId, message: Message): Promise<unknown> {
		assertActive()
		// First touch of this app (post-boot/reinstall) warms its streams, so a
		// procedure-only or non-state-changing dispatch still rehydrates them.
		subs.ensure(appId)
		let settle!: (value: unknown) => void
		let reject!: (error: unknown) => void
		const result = new Promise<unknown>((res, rej) => {
			settle = res
			reject = rej
		})
		enqueue(appId, async () => {
			assertActive()
			const bundle = await loadBundle(appId)
			if ((await publicAction(appId, bundle, message))?.kind === 'procedure') {
				// Off-queue: kick it off, return so the slot frees immediately.
				runProcedure(appId, bundle.sandbox, message).then(settle, reject)
				return
			}
			const committed = await dispatchNow(appId, bundle.sandbox, message)
			assertActive()
			// Settle off-queue too — `settled` waits for the queue to drain, so
			// awaiting it inside the slot would deadlock.
			if (message.actor === 'agent' && committed.state !== undefined)
				settled(appId, committed.seq).then(settle, reject)
			else settle(committed.result)
		}).catch(reject)
		return result
	}

	type Committed = { result: unknown; state?: unknown; seq: number }

	// Re-entry for messages the kernel or the app's own procedure produced: a command
	// result, a stream event, a `t.commit`. Same queue, but no public check — these are
	// exactly the edges `dispatch` refuses, so this never leaves the kernel.
	function deliver(appId: AppId, message: Message): Promise<Committed> {
		return enqueue(appId, async () => {
			assertActive()
			return dispatchNow(appId, (await loadBundle(appId)).sandbox, message)
		})
	}

	async function dispatchNow(appId: AppId, sb: Sandbox, message: Message): Promise<Committed> {
		assertActive()
		for (;;) {
			const snapshot = await states.read(appId)
			// The bundle is a pure reducer. If sync changes the file during this await,
			// the guarded commit fails and the same message is reduced again from the
			// new state. Effects are scheduled only after a successful transaction.
			const out = await sb.run(message, { state: snapshot.value })
			assertActive()
			if (out.state === undefined) {
				if ((await states.read(appId)).hash !== snapshot.hash) continue
				if (out.command) commands.schedule(appId, out.command, message.actor)
				return { result: out.result, seq: states.seq(appId) }
			}

			const committed = await states.commit(appId, snapshot.hash, out.state)
			if (!committed) continue
			if (committed.changed) {
				emit({ type: 'app.update', appId, state: out.state as AppState, seq: committed.seq })
				subs.reconcile(appId, out.subscriptions ?? [])
			}
			if (out.command) commands.schedule(appId, out.command, message.actor)
			return { result: out.result, state: out.state, seq: committed.seq }
		}
	}

	// Run a procedure (Part C). The handle drives the reducer (each `dispatch`
	// re-enters the per-app queue and reports its `seq`), waits via `settled`,
	// and reads capabilities through the kernel — all without the procedure
	// itself occupying the queue, so a long procedure never freezes the GUI.
	async function runProcedure(appId: AppId, sb: Sandbox, message: Message): Promise<unknown> {
		assertActive()
		if (!sb.runProcedure) throw new Error(`procedures unsupported by sandbox: ${appId}`)
		const handle: RawAppHandle = {
			state: (await states.read(appId)).value,
			dispatch: (m) => deliver(appId, m).then(({ seq }) => ({ seq })),
			settled: (seq, opts) => settled(appId, seq, opts),
			invoke: (capability, method, ...args) =>
				invokeCapability(appId, capability, method, args, message.actor)
		}
		const result = await sb.runProcedure(message.type, message.params, handle)
		assertActive()
		return result
	}

	async function state(appId: AppId): Promise<unknown> {
		assertActive()
		if (!(await store.has(appId))) throw new Error(`app not found: ${appId}`)
		// Boot/connect path: a host snapshotting state is the first touch after a DO
		// restart, so warm the app's streams from persisted state (Part D). Fire and
		// forget — the snapshot itself doesn't depend on the streams being live yet.
		subs.ensure(appId)
		const current = (await states.read(appId)).value
		assertActive()
		const result = current === undefined ? await initialState(appId) : current
		assertActive()
		return result
	}

	async function reloadBundle(appId: AppId): Promise<void> {
		assertActive()
		await enqueue(appId, async () => {
			resolver.forget(appId)
			tables.delete(appId)
			if (subs.stop(appId) && (await store.has(appId))) subs.ensure(appId)
		})
		assertActive()
	}

	async function initialState(appId: AppId): Promise<unknown> {
		return (await loadBundle(appId)).sandbox.initialState?.()
	}

	async function actions(appId: AppId): Promise<Record<string, ActionMeta>> {
		assertActive()
		// Agent first-touch is often listing tools before it dispatches — warm
		// streams here too so they don't stay cold until the first action.
		subs.ensure(appId)
		const all = (await (await loadBundle(appId)).sandbox.actions?.()) ?? {}
		assertActive()
		return Object.fromEntries(
			Object.entries(all).filter(([name, meta]) => isPublicName(name) && offeredTo('agent', meta))
		)
	}

	function subscribe(handler: KernelEventHandler): Unsubscribe {
		assertActive()
		handlers.add(handler)
		return () => handlers.delete(handler)
	}

	async function app(appId: AppId): Promise<InstalledApp> {
		assertActive()
		const installed = await store.get(appId)
		assertActive()
		if (!installed) throw new Error(`app not found: ${appId}`)
		return installed
	}

	async function list(): Promise<AppManifest[]> {
		assertActive()
		const manifests = await store.list()
		assertActive()
		return manifests.filter((manifest) => !hidden(manifest.id))
	}

	function dispose(): void {
		if (disposed) return
		disposed = true
		subs.dispose()
		resolver.clear()
		tables.clear()
		queues.clear()
		handlers.clear()
	}
}
