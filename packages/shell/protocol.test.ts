import { describe, expect, it } from 'vitest'
import { asRequest, decoder, encode, OBSERVATION_LIMIT, type Origin } from './protocol.ts'

/** From the directory `cwd` in a workspace, without a KB. */
const at = (cwd: string) => ({ workspace: '/Users/me/dev/justfiles', cwd, kb: null })
const origin: Origin = at('/')

describe('framing', () => {
	it('is one JSON value per line', () => {
		const line = encode({ type: 'ask', id: 'a', text: 'two\nlines', origin })
		expect(line.endsWith('\n')).toBe(true)
		expect(line.slice(0, -1)).not.toContain('\n')
		expect(JSON.parse(line)).toEqual({ type: 'ask', id: 'a', text: 'two\nlines', origin })
	})

	it('joins lines split across chunks and splits chunks holding several', () => {
		const got: unknown[] = []
		const feed = decoder((message) => got.push(message))
		const wire = encode({ type: 'abort' }) + encode({ type: 'status' }) + encode({ type: 'new' })
		feed(wire.slice(0, 5))
		expect(got).toEqual([])
		feed(wire.slice(5, 25))
		feed(wire.slice(25))
		expect(got).toEqual([{ type: 'abort' }, { type: 'status' }, { type: 'new' }])
	})

	it('reports a line that is not JSON and keeps going', () => {
		const got: unknown[] = []
		const bad: string[] = []
		const feed = decoder(
			(message) => got.push(message),
			(line) => bad.push(line)
		)
		feed(`{oops\n\n${encode({ type: 'abort' })}`)
		expect(bad).toEqual(['{oops'])
		expect(got).toEqual([{ type: 'abort' }])
	})
})

describe('asRequest', () => {
	it('accepts the eight requests', () => {
		const kb = { path: '/Users/me/notes', name: 'notes' }
		for (const request of [
			{ type: 'ask', id: 'a', text: 'hi', origin: at('/docs'), steer: true },
			{ type: 'observe', id: 'o', text: 'compile: ok', origin: at('/counter') },
			{ type: 'observe', id: 'o', text: 'x'.repeat(OBSERVATION_LIMIT), origin },
			{ type: 'ask', id: 'a', text: 'hi', origin, context: 'From Emacs: /docs/x.md, line 3' },
			{
				type: 'ask',
				id: 'a',
				text: 'hi',
				origin: { ...origin, kb, from: 'Emacs', file: '/docs/x.md' }
			},
			{ type: 'observe', id: 'o', text: 'compile: ok', origin: { ...origin, from: 'Build' } },
			{ type: 'quick', text: 'hi', system: 'Explain.', model: 'gpt-6', effort: 'low' },
			{ type: 'quick', text: 'hi' },
			{ type: 'abort' },
			{ type: 'new', handoff: 'carry on' },
			{ type: 'status' },
			{ type: 'restart' },
			{ type: 'login', device: true }
		])
			expect(asRequest(request)).toEqual(request)
	})

	it('refuses anything else', () => {
		const observe = (more: object) => ({ type: 'observe', id: 'o', text: 'compile: ok', ...more })
		for (const message of [
			null,
			'ask',
			{ type: 'ask', id: 'a', text: 'hi' },
			{ type: 'ask', id: 1, text: 'hi', origin },
			{ type: 'ask', id: 'a', text: 'hi', origin, context: ['From Emacs'] },
			// A client from before origins sends only its cwd.
			{ type: 'ask', id: 'a', text: 'hi', cwd: '/' },
			{ type: 'observe', text: 'compile: ok', origin },
			observe({ id: '', origin }),
			observe({ text: ' \n', origin }),
			observe({ text: 'x'.repeat(OBSERVATION_LIMIT + 1), origin }),
			observe({}),
			observe({ cwd: '/' }),
			// An ask's or quick's options, even well formed, are not an observation's.
			observe({ origin, steer: true }),
			observe({ origin, context: 'x' }),
			observe({ origin, model: 'm' }),
			observe({ origin, steer: 'yes' }),
			...['', 'counter', '/counter/', '/a//b', '/a/../b', '/./a'].flatMap((path) => [
				observe({ origin: at(path) }),
				observe({ origin: { ...origin, workspace: path || 'w' } }),
				observe({ origin: { ...origin, file: path } }),
				observe({ origin: { ...origin, kb: { path: path || 'notes' } } })
			]),
			observe({ origin: { ...origin, kb: undefined } }),
			observe({ origin: { ...origin, kb: '-' } }),
			observe({ origin: { ...origin, kb: { path: '/notes', name: '' } } }),
			observe({ origin: { ...origin, kb: { path: '/notes', alias: 'n' } } }),
			observe({ origin: { ...origin, project: 'ken' } }),
			...['', 'two\nlines', '[Build]', 'x'.repeat(41), 7].map((from) =>
				observe({ origin: { ...origin, from } })
			),
			{ type: 'quick' },
			{ type: 'quick', text: 'hi', effort: 'lots' },
			{ type: 'quick', text: 'hi', model: 1 },
			{ type: 'new', handoff: 3 },
			{ type: 'login', device: 'yes' },
			{ type: 'logout' }
		])
			expect(asRequest(message)).toBeUndefined()
	})
})
