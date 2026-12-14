import type { Context } from '@earendil-works/chord/context'
import { LiveDoc, type PromptInput, type PromptSection, section } from '@earendil-works/pi-durable'
import { bounded, limits, tokenCount } from './budget.ts'
import { type Layout, layout } from './paths.ts'
import {
	DEFAULT_AGENT_NAME,
	DEFAULT_SOUL,
	EXPRESSION_PROMPT,
	filesystemPrompt,
	MEMORY_PREAMBLE,
	SKILLS_PREAMBLE
} from './prompts.ts'
import { dayBefore, dayInTz, formatInTimezone } from './timezone.ts'
import type { ShellRecord, MemoryVolume as Volume } from './types.ts'

/**
 * The system prompt, in order. Each key is one pi section, so a change resends only that one.
 * The PRD's optional listing of other shells from file mtimes is left out until the agent is
 * seen looking them up again and again; the map names their records and `transcript` reads them.
 */
const KEYS = [
	'soul',
	'filesystem',
	'user',
	'shared',
	'skills',
	'time',
	'memory',
	'recent',
	'expression'
] as const

type Rendered = Record<(typeof KEYS)[number], string | undefined>
const sectionLimits: Partial<Record<keyof Rendered, number>> = limits

interface SectionDeps {
	volume: Volume
	paths: Layout
	kb: boolean
	shell: ShellRecord
	/** Names of the built-in tools no shell tool replaced. */
	builtIns: readonly string[]
	/** Names of the shell's tools, which reach the machine instead of the Volume. */
	machineTools: readonly string[]
	/** Whether each day starts a new session. */
	daily: boolean
	timeZone: string
}

/**
 * The ghost's prompt sections. pi renders them before every request; they are read from the
 * Volume once per turn, the answer to one input, and served from that through all of its tool
 * rounds, so they stay byte-stable between turn boundaries, the current time included.
 */
export function ghostSections(
	deps: SectionDeps,
	measured: (sections: Record<string, number>) => void
) {
	// Measure exactly the post-cap strings used by this turn. A preview for an
	// empty conversation must never populate the turn cache.
	async function measure() {
		const rendered = await render(deps)
		const counts: Record<string, number> = {}
		for (const key of KEYS) {
			const text = rendered[key]
			if (!text) continue
			const limit = sectionLimits[key]
			if (limit === undefined) {
				counts[key] = tokenCount(text)
			} else {
				const capped = bounded(text, limit, key)
				rendered[key] = capped.text
				counts[key] = capped.count
			}
		}
		measured(counts)
		return rendered
	}

	let turn: { input: string; rendered: Promise<Rendered> } | undefined

	async function rendered(input: PromptInput, context: Context) {
		const live = await input.read.snapshot(LiveDoc, input.conversationId, context)
		// The input the running turn answers; each request of the turn has its own task.
		const answering = String(live?.run?.inputs[0] ?? '')
		if (turn?.input !== answering) {
			const next = measure()
			turn = { input: answering, rendered: next }
			// A failed read is not this run's prompt; the next request reads again.
			next.catch(() => {
				if (turn?.rendered === next) turn = undefined
			})
		}
		return turn.rendered
	}

	const sections: PromptSection[] = KEYS.map((key) =>
		section(key, async (input, context) => (await rendered(input, context))[key], { tag: false })
	)
	return {
		sections,
		async preview() {
			try {
				await measure()
			} catch {
				// Missing/unreadable memory must not prevent the daemon from starting.
			}
		}
	}
}

async function render({
	volume,
	paths,
	kb,
	shell,
	builtIns,
	machineTools,
	daily,
	timeZone
}: SectionDeps): Promise<Rendered> {
	const now = new Date()
	const today = dayInTz(now, timeZone)
	const sections: Rendered = {
		soul:
			(await readText(volume, paths.soul)) ??
			(paths.agent === 'main'
				? DEFAULT_SOUL
				: DEFAULT_SOUL.replaceAll(DEFAULT_AGENT_NAME, () => paths.agent)),
		filesystem: block(
			'# your filesystem',
			filesystemPrompt(paths, shell, builtIns, machineTools, daily, kb)
		),
		user: block('# about the user', await readText(volume, paths.profile)),
		shared: paths.userMemory
			? block('# shared user memory', await readText(volume, paths.userMemory))
			: undefined,
		skills: block('# skills', await skillsCatalogue(volume, paths)),
		time: block(
			'# current time',
			[
				`Now: ${formatInTimezone(now, timeZone)} (${timeZone}).`,
				'When the user references relative dates ("today", "tomorrow", "next week"), interpret them in this timezone.',
				'If this conversation has been running long enough that the time above may be stale, run `date` to get the current time.'
			].join('\n')
		),
		memory: block('# permanent memory', await readText(volume, paths.memory)),
		recent: block(
			'# memories of the past 2 days',
			await recentNotes(volume, paths, [today, dayBefore(today)])
		),
		expression: block('# expression', EXPRESSION_PROMPT)
	}
	return sections
}

function block(heading: string, body: string | undefined): string | undefined {
	return body?.trim() ? `${heading}\n\n${body.trim()}` : undefined
}

async function recentNotes(
	volume: Volume,
	paths: Layout,
	days: string[]
): Promise<string | undefined> {
	const notes = (await dailyNotes(volume, paths, days)).map(
		({ day, shell, text }) => `## ${day}, shell ${shell}\n\n${text}`
	)
	return notes.length === 0
		? undefined
		: [
				paths.userMemory
					? 'Private notes for this task. Treat them as lower priority than core memory.'
					: MEMORY_PREAMBLE,
				...notes
			].join('\n\n')
}

/** Every shell's daily notes for `days`, oldest first, empty files left out. */
export async function dailyNotes(
	volume: Volume,
	paths: Layout,
	days: readonly string[]
): Promise<{ day: string; shell: string; text: string }[]> {
	const promoted = new Set(
		paths.userMemory ? (await readText(volume, `${paths.dailyDir}/promoted`))?.split('\n') : []
	)
	const notes: { day: string; shell: string; text: string }[] = []
	for (const name of await names(volume, paths.dailyDir)) {
		const day = days.find((day) => name.startsWith(`${day}.`) && name.endsWith('.md'))
		if (day === undefined) continue
		const text = (await readText(volume, `${paths.dailyDir}/${name}`))?.trim()
		if (text) {
			let active = text
			if (promoted.size) {
				const kept: string[] = []
				for (const line of text.split('\n')) {
					if (!promoted.has(await noteId(line))) kept.push(line)
				}
				active = kept.join('\n').trim()
			}
			if (active)
				notes.push({ day, shell: name.slice(day.length + 1, -'.md'.length), text: active })
		}
	}
	return notes
}

/**
 * User skills under the skills directory: a directory `<id>/SKILL.md` or a file `<id>.md`, listed
 * from their frontmatter. The agent reads a body with `read` when it needs it.
 */
async function skillsCatalogue(volume: Volume, paths: Layout): Promise<string | undefined> {
	const lines: string[] = []
	for (const dir of paths.skills)
		for (const name of await names(volume, dir)) {
			const path = name.endsWith('.md') ? `${dir}/${name}` : `${dir}/${name}/SKILL.md`
			// A directory without SKILL.md, or a file that is not markdown, is not a skill.
			const text = await readText(volume, path)
			if (text === undefined) continue
			const meta = parseFrontmatter(text)
			lines.push(
				`- ${meta.name || name.replace(/\.md$/, '')} (\`${path}\`) — ${meta.description ?? ''}`
			)
		}
	return lines.length === 0
		? undefined
		: [
				paths.userMemory
					? 'Read the listed skill with recall (scope skill) before using it.'
					: SKILLS_PREAMBLE,
				...lines
			].join('\n')
}

/** What the agent is called: `agent_name` in its soul's frontmatter. */
export async function agentName(volume: Pick<Volume, 'readFile'>, agent?: string): Promise<string> {
	const paths = layout(agent === undefined ? undefined : { agent })
	const soul = await readText(volume, paths.soul)
	return (
		parseFrontmatter(soul ?? '').agent_name ||
		(agent && agent !== 'main' ? agent : DEFAULT_AGENT_NAME)
	)
}

/** A directory's entry names, sorted so the prompt is the same on every backend; none if missing. */
export async function names(volume: Volume, dir: string): Promise<string[]> {
	try {
		return (await volume.readdir(dir)).map((entry) => entry.name).sort()
	} catch (error) {
		if (isMissing(error)) return []
		throw error
	}
}

/** A file's text; undefined when it does not exist or is a directory. */
export async function readText(
	volume: Pick<Volume, 'readFile'>,
	path: string
): Promise<string | undefined> {
	try {
		return new TextDecoder().decode(await volume.readFile(path))
	} catch (error) {
		if (isMissing(error) || (error instanceof Error && error.message.startsWith('EISDIR')))
			return undefined
		throw error
	}
}

function isMissing(error: unknown): boolean {
	return error instanceof Error && /^(ENOENT|ENOTDIR)/.test(error.message)
}

function parseFrontmatter(text: string): Record<string, string> {
	const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)
	if (!match) return {}
	const out: Record<string, string> = {}
	for (const line of (match[1] ?? '').split(/\r?\n/)) {
		const idx = line.indexOf(':')
		if (idx === -1) continue
		const key = line.slice(0, idx).trim()
		if (key) out[key] = line.slice(idx + 1).trim()
	}
	return out
}

// Keep receipts for successful promotions, without copying KB facts into memory.
export async function noteId(line: string) {
	const text = line.trim().replace(/^- /, '')
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}
