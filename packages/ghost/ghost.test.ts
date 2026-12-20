import {
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall
} from '@earendil-works/pi-ai'
import { volume } from '@justfiles/fs'
import { memStore } from '@justfiles/fs/mem'
import { describe, expect, it, vi } from 'vitest'
import { openGhost, type Tool } from './index.ts'
import { openNodeSqliteState } from './state/node-sqlite.ts'
import {
	dailyOf,
	depsOn,
	faux,
	gate,
	models,
	open,
	openOn,
	record,
	snapshotOf,
	stateFile,
	today
} from './test-support.ts'

describe('openGhost', () => {
	it('applies effort to asks and clears the saved level when the setting is removed', async () => {
		const path = stateFile('effort.sqlite')
		const world = volume(memStore())
		const faux = fauxProvider({ models: [{ id: 'faux-1', reasoning: true }] })
		models.setProvider(faux.provider)
		const levels: unknown[] = []
		const respond: FauxResponseFactory = (_context, options) => {
			levels.push(options?.reasoning)
			return fauxAssistantMessage('ok')
		}
		faux.setResponses([respond, respond])
		const first = await openOn(path, undefined, world, { effort: 'medium' })
		expect(snapshotOf(first).status.context?.effort).toBe('medium')
		await first.ask('first', { id: '1' })
		await first.close()
		const second = await openOn(path, undefined, world)
		await second.ask('second', { id: '2' })
		expect(levels).toEqual(['medium', undefined])
	})

	it('keeps the active transcript across watch window shifts and a restart', async () => {
		const path = stateFile('history.sqlite')
		const world = volume(memStore())
		const first = await openOn(path, undefined, world)
		// Each turn adds two visible entries. Exceed Pi's 100-entry watch window.
		const turns = 52
		faux.setResponses(Array.from({ length: turns }, () => fauxAssistantMessage('ok')))
		for (let i = 0; i < turns; i++) {
			const answer = await first.ask('hello', { id: String(i) })
			expect(answer.status).toBe('done')
		}
		await vi.waitFor(() => expect(snapshotOf(first).transcript.entries).toHaveLength(turns * 2))
		const before = snapshotOf(first).transcript
		await first.close()
		const second = await openOn(path, undefined, world)
		expect(snapshotOf(second).transcript).toEqual(before)
	})

	it('settles an ask with the answer and streams it to watchers', async () => {
		const ghost = await openOn(':memory:')
		const events = record(ghost)
		faux.setResponses([fauxAssistantMessage('Paris')])

		const settled = await ghost.ask('Capital of France?', { id: 'q1' })

		expect(settled).toEqual({ id: 'q1', status: 'done', text: 'Paris' })
		expect(events[0]).toMatchObject({
			type: 'snapshot',
			transcript: { entries: [] },
			status: { busy: false, queued: 0 }
		})
		await vi.waitFor(() => {
			const entries = events.flatMap((event) => (event.type === 'entry' ? [event.entry] : []))
			expect(entries).toMatchObject([
				{ kind: 'user', text: 'Capital of France?', askId: 'q1' },
				{ kind: 'assistant', text: 'Paris', toolCalls: [] }
			])
			const busy = events.flatMap((event) => (event.type === 'status' ? [event.status.busy] : []))
			expect(busy).toEqual([true, false])
		})
		const text = events.flatMap((event) => (event.type === 'text' ? [event.delta] : []))
		expect(text.join('')).toBe('Paris')
	})

	it('keeps a throwing watcher from stopping the others', async () => {
		const ghost = await openOn(':memory:')
		ghost.watch((event) => {
			if (event.type !== 'snapshot') throw new Error('bad watcher')
		})
		const events = record(ghost)
		faux.setResponses([fauxAssistantMessage('one'), () => fauxAssistantMessage('two')])

		await ghost.ask('first', { id: '1' })
		await ghost.ask('second', { id: '2' })

		await vi.waitFor(() => {
			const answers = events.flatMap((event) =>
				event.type === 'entry' && event.entry.kind === 'assistant' ? [event.entry.text] : []
			)
			expect(answers).toEqual(['one', 'two'])
		})
	})

	it('runs tools in the directory of the ask they answer', async () => {
		const cwds: string[] = []
		const where: Tool = {
			name: 'where',
			description: 'Say the working directory.',
			parameters: { type: 'object', properties: {} },
			execute: async (_params, { cwd }) => {
				cwds.push(cwd)
				return { text: cwd }
			}
		}
		const ghost = await openOn(':memory:', [where])
		const { wait: queued, resolve: release } = gate()
		faux.setResponses([
			async () => {
				await queued
				return fauxAssistantMessage(fauxToolCall('where', {}), { stopReason: 'toolUse' })
			},
			fauxAssistantMessage('a done'),
			fauxAssistantMessage(fauxToolCall('where', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage('b done'),
			fauxAssistantMessage(fauxToolCall('where', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage('c done')
		])
		ghost.watch((event) => {
			if (event.type === 'status' && event.status.queued > 0) release()
		})

		const a = ghost.ask('A', { id: 'a', origin: { cwd: '/a' } })
		const b = ghost.ask('B', { id: 'b', origin: { cwd: '/b' } })
		await Promise.all([a, b])
		await ghost.ask('C', { id: 'c' })

		expect(cwds).toEqual(['/a', '/b', '/'])
	})

	it('does not submit twice for the same id', async () => {
		const ghost = await openOn(':memory:')
		faux.setResponses([fauxAssistantMessage('once')])

		const first = await ghost.ask('hello', { id: 'same' })
		const again = await ghost.ask('hello', { id: 'same' })

		expect(again).toEqual(first)
		expect(faux.state.callCount).toBe(1)
		const users = snapshotOf(ghost).transcript.entries.filter((entry) => entry.kind === 'user')
		expect(users).toHaveLength(1)
	})

	it("sends an ask's context beside its words, and keeps the two apart", async () => {
		const state = await openNodeSqliteState(':memory:')
		const ghost = await openGhost(depsOn(state, volume(memStore())))
		open.push(ghost)
		const sent: unknown[] = []
		faux.setResponses([
			(context) => {
				sent.push(context.messages.at(-1))
				return fauxAssistantMessage('committed')
			},
			(context) => {
				sent.push(context.messages.at(-1))
				return fauxAssistantMessage('hi')
			}
		])
		const where =
			'From Emacs: /Users/me/code/repo/a.ts (on this machine, outside the Volume), line 42'

		await ghost.ask('commit the staged', { id: 'c', origin: { cwd: '/' }, context: where })
		await ghost.ask('hello', { id: 'h' })

		expect(sent).toMatchObject([
			{
				role: 'user',
				content: [
					{ type: 'text', text: '[/]\n' },
					{ type: 'text', text: 'commit the staged' },
					{ type: 'text', text: where }
				]
			},
			{ role: 'user', content: 'hello' }
		])
		const rows = await state.all<{ record: string }>('SELECT record FROM entries ORDER BY id')
		const asks = rows
			.map((row) => JSON.parse(row.record))
			.filter((entry) => entry.kind === 'ghost.ask')
		expect(asks.map((entry) => entry.data)).toEqual([
			{ id: 'c', origin: { cwd: '/' }, context: where },
			{ id: 'h' }
		])
		const users = snapshotOf(ghost).transcript.entries.filter((entry) => entry.kind === 'user')
		expect(users).toMatchObject([
			{ text: 'commit the staged', askId: 'c', context: where },
			{ text: 'hello', askId: 'h' }
		])
		expect(users[1]).not.toHaveProperty('context')
	})

	it('finishes a turn cut off by close when opened again', async () => {
		const path = stateFile()
		const { wait: running, resolve: started } = gate()
		const hold: Tool = {
			name: 'hold',
			description: 'Wait until stopped.',
			parameters: { type: 'object', properties: {} },
			execute: (_params, { signal }) => {
				started()
				return new Promise((_resolve, reject) => {
					signal.addEventListener('abort', () => reject(signal.reason))
				})
			}
		}
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall('hold', {}), { stopReason: 'toolUse' }),
			fauxAssistantMessage('finished')
		])

		const first = await openOn(path, [hold])
		const cut = expect(first.ask('go', { id: 'turn' })).rejects.toThrow()
		await running
		await first.close()
		await cut

		const second = await openOn(path, [hold])
		const settled = await second.ask('go', { id: 'turn' })

		expect(settled).toEqual({ id: 'turn', status: 'done', text: 'finished' })
		expect(snapshotOf(second).transcript.entries).toMatchObject([
			{ kind: 'user', text: 'go' },
			{ kind: 'assistant', toolCalls: [{ name: 'hold' }] },
			{ kind: 'tool', name: 'hold', isError: true },
			{ kind: 'assistant', text: 'finished' }
		])
	})

	it('starts a new session that opens with the handoff, after a note on the old one', async () => {
		const world = volume(memStore())
		const ghost = await openOn(':memory:', undefined, world)
		let read = ''
		let seen: { role: string }[] = []
		faux.setResponses([
			fauxAssistantMessage('noted'),
			(context) => {
				read = JSON.stringify(context.messages)
				return fauxAssistantMessage('- The secret is 42.')
			},
			(context) => {
				seen = context.messages
				return fauxAssistantMessage('fresh')
			}
		])
		await ghost.ask('The secret is 42.', { id: 'old' })

		await ghost.newSession('We were talking about the weather.')
		const settled = await ghost.ask('What now?', { id: 'new' })

		expect(read).toContain('The secret is 42.')
		expect(await dailyOf(world, today())).toBe('- The secret is 42.\n')
		expect(settled).toMatchObject({ status: 'done', text: 'fresh' })
		const sent = JSON.stringify(seen.filter((message) => message.role !== 'system'))
		expect(sent).toContain('We were talking about the weather.')
		expect(sent).not.toContain('The secret is 42.')
		expect(snapshotOf(ghost).transcript.entries).toMatchObject([
			{ kind: 'reset', handoff: 'We were talking about the weather.' },
			{ kind: 'user', text: 'What now?' },
			{ kind: 'assistant', text: 'fresh' }
		])
	})
})
