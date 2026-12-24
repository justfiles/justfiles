import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai'
import { type Volume, volume } from '@justfiles/fs'
import { memStore } from '@justfiles/fs/mem'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { limits, tokenCount } from './budget.ts'
import { agentName, openGhost, type Tool } from './index.ts'
import { openNodeSqliteState } from './state/node-sqlite.ts'
import {
	calls,
	capturePrompts,
	dailyOf,
	dec,
	depsOn,
	faux,
	gate,
	open,
	openOn,
	put,
	sectionsOf,
	snapshotOf,
	stateFile,
	systemPrompt,
	today,
	toolResults
} from './test-support.ts'

describe('sections and memory notes', () => {
	// 2026-10-20 01:00 in Auckland, still 2026-10-19 in UTC.
	const NOW = new Date('2026-10-19T12:00:00Z')

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'] })
		vi.setSystemTime(NOW)
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	const noop: Tool = {
		name: 'exec',
		description: 'Run a process.',
		parameters: { type: 'object', properties: {} },
		execute: async () => ({ text: '' })
	}

	it('builds the system prompt from the Volume, in order', async () => {
		const world = volume(memStore())
		await put(world, '/.ghost/agents/main/soul.md', 'You are Wisp, a quiet ghost.')
		await put(world, '/.ghost/user.md', 'Name: Ada')
		await put(
			world,
			'/.ghost/skills/brew/SKILL.md',
			'---\nname: brew\ndescription: Brew tea.\n---\nSteep it.'
		)
		await put(world, '/.ghost/core.md', '- Ada drinks oolong.')
		await put(world, '/.ghost/daily/2026-10-20.test.md', '- Ada is moving house.')
		const ghost = await openOn(':memory:', [noop], world, { timeZone: 'Pacific/Auckland' })
		const prompts = capturePrompts()

		await ghost.ask('Hello', { id: 'h' })

		const prompt = prompts[0] ?? ''
		const order = [
			'You are Wisp, a quiet ghost.',
			'# your filesystem',
			'`exec` reach this device itself',
			'shell `Test` (id `test`, kind `test`)',
			'# about the user\n\nName: Ada',
			'# skills\n\n',
			'- brew (`/.ghost/skills/brew/SKILL.md`) — Brew tea.',
			'# current time\n\nNow: 2026-10-20T01:00:00+13:00 (Pacific/Auckland).',
			'# permanent memory\n\n- Ada drinks oolong.',
			'# memories of the past 2 days\n\n',
			'## 2026-10-20, shell test\n\n- Ada is moving house.',
			'# expression'
		]
		for (const text of order) expect(prompt).toContain(text)
		const at = order.map((text) => prompt.indexOf(text))
		expect(at).toEqual([...at].sort((a, b) => a - b))
		expect(prompt).not.toContain('Steep it.')
		expect(prompt).not.toContain('You are Computer')
	})

	it('lists workspace skills beside legacy skills and respects excluded paths', async () => {
		const world = volume(memStore())
		await put(
			world,
			'/.agents/skills/tea/SKILL.md',
			'---\ndescription: Make tea.\n---\nBoil water.'
		)
		await put(world, '/.agents/skills/hidden/SKILL.md', '---\ndescription: Secret.\n---')
		await put(world, '/.ghost/skills/coffee.md', '---\ndescription: Make coffee.\n---')
		const ghost = await openGhost({
			...depsOn(await openNodeSqliteState(':memory:'), world),
			deny: ['/.agents/skills/hidden']
		})
		open.push(ghost)
		const prompts = capturePrompts()
		await ghost.ask('Hello', { id: 'a' })
		expect(prompts[0]).toContain('/.agents/skills/tea/SKILL.md')
		expect(prompts[0]).toContain('Make coffee.')
		expect(prompts[0]).not.toMatch(/Boil water|Secret\./)
	})

	it('gives the built-in soul when none is written', async () => {
		const ghost = await openOn(':memory:')
		const prompts = capturePrompts()

		await ghost.ask('Hello', { id: 'h' })

		expect(prompts[0]).toMatch(/^---\nschema: frieren\/agent-soul\/v1\n[\s\S]*You are Computer/)
		expect(prompts[0]).not.toContain('# about the user\n\n')
		expect(prompts[0]).not.toContain('# permanent memory\n\n')
		expect(prompts[0]).not.toContain('# memories of the past 2 days\n\n')
	})

	it("names the agent from its soul's frontmatter", async () => {
		const world = volume(memStore())
		expect(await agentName(world)).toBe('Computer')
		await put(world, '/.ghost/agents/main/soul.md', 'You are Wisp.\n\nagent_name: Wisp')
		expect(await agentName(world)).toBe('Computer')
		await put(world, '/.ghost/agents/main/soul.md', '---\nagent_name: Wisp\n---\n\nYou are Wisp.')
		expect(await agentName(world)).toBe('Wisp')
	})

	it("shows every shell's daily files for today and yesterday", async () => {
		const world = volume(memStore())
		await put(world, '/.ghost/daily/2026-10-18.laptop.md', '- Too old.')
		await put(world, '/.ghost/daily/2026-10-19.laptop.md', '- Fixed the boiler.')
		await put(world, '/.ghost/daily/2026-10-20.test.md', '- Today, here.')
		const ghost = await openOn(':memory:', undefined, world, { timeZone: 'Pacific/Auckland' })
		const prompts = capturePrompts()

		await ghost.ask('What did I do yesterday?', { id: 'y' })

		expect(prompts[0]).toContain(
			'## 2026-10-19, shell laptop\n\n- Fixed the boiler.\n\n## 2026-10-20, shell test\n\n- Today, here.'
		)
		expect(prompts[0]).not.toContain('Too old.')
	})

	it('keeps the prompt byte-stable within a turn and reads it again at the next', async () => {
		const world = volume(memStore())
		const ghost = await openOn(':memory:', undefined, world)
		const prompts: string[] = []
		faux.setResponses([
			(context) => {
				prompts.push(systemPrompt(context))
				vi.setSystemTime(new Date(NOW.getTime() + 60_000))
				return fauxAssistantMessage(
					fauxToolCall('write', { path: '/.ghost/core.md', content: '- Remembered.' }),
					{ stopReason: 'toolUse' }
				)
			},
			(context) => {
				prompts.push(systemPrompt(context))
				return fauxAssistantMessage('done')
			},
			(context) => {
				prompts.push(systemPrompt(context))
				return fauxAssistantMessage('again')
			}
		])

		await ghost.ask('Remember it.', { id: '1' })
		await ghost.ask('And now?', { id: '2' })

		expect(prompts[1]).toBe(prompts[0])
		expect(prompts[0]).toContain('Now: 2026-10-19T12:00:00Z (UTC).')
		expect(prompts[0]).not.toContain('- Remembered.')
		expect(prompts[2]).toContain('Now: 2026-10-19T12:01:00Z (UTC).')
		expect(prompts[2]).toContain('# permanent memory\n\n- Remembered.')
	})

	it('notes what a compaction summarizes, and the next turn still answers', async () => {
		const world = volume(memStore())
		const ghost = await openOn(':memory:', undefined, world, {
			compaction: {
				reserveTokens: faux.getModel().contextWindow - 500,
				keepRecentTokens: 1,
				backgroundTokens: 0
			}
		})
		let read = ''
		faux.setResponses([
			fauxAssistantMessage('Got it.'),
			(context) => {
				read = JSON.stringify(context.messages)
				return fauxAssistantMessage('- The cat is called Miso.')
			},
			fauxAssistantMessage('The user has a cat.'),
			fauxAssistantMessage('Miso.')
		])

		await ghost.ask('My cat is called Miso.', { id: '1' })
		const settled = await ghost.ask('What is my cat called?', { id: '2' })

		expect(settled).toEqual({ id: '2', status: 'done', text: 'Miso.' })
		expect(read).toContain('My cat is called Miso.')
		expect(read).not.toContain('What is my cat called?')
		expect(await dailyOf(world, '2026-10-19')).toBe('- The cat is called Miso.\n')
		expect(snapshotOf(ghost).transcript.entries).toMatchObject([
			{ kind: 'compaction', summary: expect.stringContaining('The user has a cat.') },
			{ kind: 'user', text: 'What is my cat called?' },
			{ kind: 'assistant', text: 'Miso.' }
		])
	})

	it('notes the answer a new session waits for', async () => {
		const world = volume(memStore())
		const ghost = await openOn(':memory:', undefined, world)
		const { wait: answering, resolve: started } = gate()
		const { wait: held, resolve: release } = gate()
		let read = ''
		faux.setResponses([
			async () => {
				started()
				await held
				return fauxAssistantMessage('The cat is called Miso.')
			},
			(context) => {
				read = JSON.stringify(context.messages)
				return fauxAssistantMessage('- The cat is called Miso.')
			}
		])

		const asked = ghost.ask('What is my cat called?', { id: '1' })
		await answering
		const renewed = ghost.newSession('Fresh start.')
		release()
		await Promise.all([asked, renewed])

		expect(read).toContain('What is my cat called?')
		expect(read).toContain('The cat is called Miso.')
		expect(await dailyOf(world, '2026-10-19')).toBe('- The cat is called Miso.\n')
		expect(snapshotOf(ghost).transcript.entries).toMatchObject([
			{ kind: 'reset', handoff: 'Fresh start.' }
		])
	})

	it('takes a new session note at the next open when the process died before it', async () => {
		const path = stateFile()
		const world = volume(memStore())
		const { wait: noting, resolve: started } = gate()
		faux.setResponses([
			fauxAssistantMessage('Noted.'),
			(_context, options) => {
				started()
				return new Promise((_resolve, reject) => {
					options?.signal?.addEventListener('abort', () => reject(options.signal?.reason))
				})
			},
			fauxAssistantMessage('- The cat is called Miso.')
		])
		const first = await openOn(path, undefined, world)
		await first.ask('My cat is called Miso.', { id: '1' })

		const renewed = first.newSession()
		await noting
		await first.close()
		await renewed
		const second = await openOn(path, undefined, world)

		await vi.waitFor(async () => {
			expect(await dailyOf(world, '2026-10-19')).toBe('- The cat is called Miso.\n')
		})
		await second.close()

		// Taken once: a later open finds the marker and asks the model nothing.
		const calls = faux.state.callCount
		const third = await openOn(path, undefined, world)
		await third.newSession()
		expect(faux.state.callCount).toBe(calls)
	})

	it('stops a new session note when the ghost closes', async () => {
		const world = volume(memStore())
		const { wait: noting, resolve: started } = gate()
		faux.setResponses([
			fauxAssistantMessage('Noted.'),
			(_context, options) => {
				started()
				return new Promise((_resolve, reject) => {
					options?.signal?.addEventListener('abort', () => reject(options.signal?.reason))
				})
			}
		])
		const ghost = await openOn(':memory:', undefined, world)
		await ghost.ask('My cat is called Miso.', { id: '1' })

		const renewed = ghost.newSession()
		await noting
		await ghost.close()

		await renewed
		expect(await world.exists('/.ghost/daily/2026-10-19.test.md')).toBe(false)
	})

	it('appends notes to the daily file without repeating a paragraph', async () => {
		const world = volume(memStore())
		const ghost = await openOn(':memory:', undefined, world)
		faux.setResponses([
			fauxAssistantMessage('one'),
			fauxAssistantMessage('- A.\n\n- B.'),
			fauxAssistantMessage('two'),
			fauxAssistantMessage('- B.\n\n- C.')
		])

		await ghost.ask('first', { id: '1' })
		await ghost.newSession()
		await ghost.ask('second', { id: '2' })
		await ghost.newSession()

		expect(await dailyOf(world, '2026-10-19')).toBe('- A.\n\n- B.\n\n- C.\n')
	})
})

describe('independent agent home, workspace and KB', () => {
	const start = async (home: Volume, agent: string, task: string, kb?: Volume) => {
		const world = volume(memStore())
		const ghost = await openGhost({
			...depsOn(await openNodeSqliteState(':memory:'), world),
			home: { volume: home, agent, task },
			kb
		})
		open.push(ghost)
		return { ghost, world }
	}
	it('previews the starting load and measures the sections actually sent on each turn', async () => {
		const home = volume(memStore())
		const { ghost } = await start(home, 'ada', 'work')
		const before = snapshotOf(ghost).status
		const base = before.context
		if (!base) throw new Error('missing estimate before the first ask')
		expect(before.lastInputTokens).toBeUndefined()
		expect(base.model).toBe('faux-1')
		expect(base.windowTokens).toBe(faux.getModel().contextWindow)
		expect(base.toolTokens).toBeGreaterThan(0)
		expect(base.injectedTokens).toBe(
			Object.values(base.sections).reduce((a, b) => a + b, base.toolTokens)
		)
		expect(base.percent).toBeCloseTo((100 * base.injectedTokens) / faux.getModel().contextWindow)
		expect(base.sections.shared).toBeUndefined()

		await put(home, '/user/core.md', 'Use metric units.')
		let sent: Record<string, string> = {}
		faux.setResponses([
			(context) => {
				sent = sectionsOf(context)
				return fauxAssistantMessage('ok')
			},
			fauxAssistantMessage('again'),
			fauxAssistantMessage('')
		])
		await ghost.ask('first', { id: 'a' })
		expect(sent.shared).toContain('Use metric units.')
		const first = snapshotOf(ghost).status
		expect(first.context?.sections).toEqual(
			Object.fromEntries(Object.entries(sent).map(([key, section]) => [key, tokenCount(section)]))
		)
		const input = first.usage.input + first.usage.cacheRead + first.usage.cacheWrite
		expect(input).toBeGreaterThan(0)
		expect(first.lastInputTokens).toBe(input)
		await ghost.ask('second', { id: 'b' })
		const second = snapshotOf(ghost).status
		expect(second.lastInputTokens).toBe(
			second.usage.input + second.usage.cacheRead + second.usage.cacheWrite - input
		)

		await put(home, '/user/core.md', 'Use metric units and a 24-hour clock. '.repeat(15))
		await ghost.newSession()
		await vi.waitFor(() => expect(snapshotOf(ghost).status.lastInputTokens).toBeUndefined())
		expect(snapshotOf(ghost).status.context?.sections.shared).toBeGreaterThan(
			tokenCount(sent.shared ?? '')
		)
	})
	it('shares user facts, keeps private lessons per agent and recent notes per task', async () => {
		const home = volume(memStore())
		await put(home, '/agents/ada/soul.md', '---\nagent_name: Ada\n---\nPrivate soul')
		await put(home, '/agents/ada/core.md', 'Private lesson')
		await put(home, '/user/profile.md', 'Shared profile')
		await put(home, '/skills/general.md', '---\nname: general\n---\nshared skill')
		await put(home, '/agents/ada/skills/special.md', '---\nname: special\n---\nprivate skill')
		expect(await agentName(home, 'ada')).toBe('Ada')
		const { ghost, world } = await start(home, 'ada', 'work')
		faux.setResponses([
			...calls(
				['remember', { text: 'Private task' }],
				['rememberUser', { text: 'Shared fact' }],
				['write', { path: '/file', content: 'workspace only' }]
			),
			fauxAssistantMessage('ok')
		])
		await ghost.ask('work', { id: 'a' })
		expect(dec(await world.readFile('/file'))).toBe('workspace only')
		expect(await world.exists('/.ghost')).toBe(false)
		expect(await home.exists('/file')).toBe(false)
		const prompts = capturePrompts()
		await ghost.ask('again', { id: 'b' })
		const other = await start(home, 'ada', 'personal')
		const personal = capturePrompts()
		await other.ghost.ask('personal', { id: 'c' })
		const alice = await start(home, 'alice', 'work')
		const review = capturePrompts()
		await alice.ghost.ask('review', { id: 'd' })
		prompts.push(...personal, ...review)
		expect(prompts).toHaveLength(3)
		for (const prompt of prompts) {
			expect(prompt).toContain('Shared profile')
			expect(prompt).toContain('Shared fact')
			expect(prompt).toContain('/skills/general.md')
		}
		expect(prompts[0]).toContain('Private task')
		expect(prompts[1]).not.toContain('Private task')
		expect(prompts[1]).toContain('Private lesson')
		expect(prompts[1]).toContain('Private soul')
		expect(prompts[1]).toContain('/agents/ada/skills/special.md')
		expect(prompts[2]).not.toMatch(/Private|special.md/)
	})
	it('retains history but retires promoted notes only after a KB write succeeds', async () => {
		const home = volume(memStore()),
			kb = volume(memStore())
		const { ghost } = await start(home, 'ada', 'work', kb)
		const text = 'The team chose SQLite.'
		const fact = { path: 'db.md', text, source: 'Decision 12' }
		await put(home, '/agents/ada/core.md', `- Lesson\n- ${text}`)
		faux.setResponses([
			...calls(['remember', { text }], ['recordFact', { ...fact, path: '../lost.md' }]),
			fauxAssistantMessage('done')
		])
		await ghost.ask('first', { id: 'first' })
		expect(toolResults(ghost).at(-1)?.isError).toBe(true)
		const daily = `/agents/ada/daily/work/${today()}.test.md`
		expect(dec(await home.readFile(daily))).toContain(text)
		expect(dec(await home.readFile('/agents/ada/core.md'))).toContain(text)
		faux.setResponses([
			...calls(
				['recordFact', fact],
				['recordFact', fact],
				['recall', { scope: 'kb', path: '/db.md' }]
			),
			fauxAssistantMessage('done')
		])
		await ghost.ask('second', { id: 'second' })
		expect(toolResults(ghost).at(-1)?.text).toContain('Decision 12')
		expect(dec(await kb.readFile('/db.md'))).toBe(
			'- The team chose SQLite. (source: Decision 12)\n'
		)
		expect(dec(await home.readFile(daily))).toContain(text)
		expect(dec(await home.readFile('/agents/ada/core.md'))).toBe('- Lesson')
		const prompts = capturePrompts()
		await ghost.ask('third', { id: 'third' })
		expect(prompts[0]).not.toContain(text)
		expect(prompts[0]).not.toContain('Decision 12')
	})
	it('keeps user-authored profile text intact when condensing a full shared core', async () => {
		const home = volume(memStore())
		await put(home, '/user/profile.md', 'Hand written')
		await put(home, '/user/core.md', 'Earlier preference. '.repeat(1200))
		const { ghost } = await start(home, 'ada', 'work')
		faux.setResponses([
			...calls(['rememberUser', { text: 'New preference' }]),
			fauxAssistantMessage('- Earlier preference'),
			fauxAssistantMessage('ok')
		])
		await ghost.ask('remember', { id: 'one' })
		expect(dec(await home.readFile('/user/core.md'))).toBe(
			'- Earlier preference\n- New preference\n'
		)
		expect(dec(await home.readFile('/user/profile.md'))).toBe('Hand written')
	})
	it('caps manually edited files without rewriting them', async () => {
		const home = volume(memStore())
		const body = `${'中文🙂 <|endoftext|> '.repeat(2000)}secret tail`
		await put(home, '/agents/ada/soul.md', body)
		let soul = ''
		faux.setResponses([
			(context) => {
				soul = sectionsOf(context).soul ?? ''
				return fauxAssistantMessage('ok')
			}
		])
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		try {
			const { ghost } = await start(home, 'ada', 'work')
			const preview = snapshotOf(ghost).status.context?.sections.soul
			warn.mockClear()
			await ghost.ask('ok', { id: 'a' })
			expect(soul).toContain('Section truncated')
			expect(soul).not.toContain('secret tail')
			const count = tokenCount(soul)
			expect(count).toBeLessThanOrEqual(limits.soul)
			expect(preview).toBe(count)
			expect(snapshotOf(ghost).status.context?.sections.soul).toBe(count)
			expect(warn).toHaveBeenCalled()
			expect(dec(await home.readFile('/agents/ada/soul.md'))).toBe(body)
		} finally {
			warn.mockRestore()
		}
	})
})
