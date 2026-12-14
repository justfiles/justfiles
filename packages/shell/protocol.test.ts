import { describe, expect, it } from 'vitest'
import { asRequest, decoder, encode, OBSERVATION_LIMIT } from './protocol.ts'

describe('framing', () => {
	it('is one JSON value per line', () => {
		const line = encode({ type: 'ask', id: 'a', text: 'two\nlines', cwd: '/' })
		expect(line.endsWith('\n')).toBe(true)
		expect(line.slice(0, -1)).not.toContain('\n')
		expect(JSON.parse(line)).toEqual({ type: 'ask', id: 'a', text: 'two\nlines', cwd: '/' })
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
	it('accepts the seven requests', () => {
		for (const request of [
			{ type: 'ask', id: 'a', text: 'hi', cwd: '/docs', steer: true },
			{ type: 'observe', id: 'o', text: 'compile: ok', cwd: '/counter' },
			{ type: 'observe', id: 'o', text: 'x'.repeat(OBSERVATION_LIMIT), cwd: '/' },
			{ type: 'ask', id: 'a', text: 'hi', cwd: '/', context: 'From Emacs: /docs/x.md, line 3' },
			{ type: 'quick', text: 'hi', system: 'Explain.', model: 'gpt-6', effort: 'low' },
			{ type: 'quick', text: 'hi' },
			{ type: 'abort' },
			{ type: 'new', handoff: 'carry on' },
			{ type: 'status' },
			{ type: 'login', device: true }
		])
			expect(asRequest(request)).toEqual(request)
	})

	it('refuses anything else', () => {
		for (const message of [
			null,
			'ask',
			{ type: 'ask', id: 'a', text: 'hi' },
			{ type: 'ask', id: 1, text: 'hi', cwd: '/' },
			{ type: 'ask', id: 'a', text: 'hi', cwd: '/', context: ['From Emacs'] },
			{ type: 'observe', text: 'compile: ok', cwd: '/' },
			{ type: 'observe', id: '', text: 'compile: ok', cwd: '/' },
			{ type: 'observe', id: 'o', text: ' \n', cwd: '/' },
			{ type: 'observe', id: 'o', text: 'x'.repeat(OBSERVATION_LIMIT + 1), cwd: '/' },
			{ type: 'observe', id: 'o', text: 'compile: ok' },
			// An ask's or quick's options, even well formed, are not an observation's.
			{ type: 'observe', id: 'o', text: 'compile: ok', cwd: '/', steer: true },
			{ type: 'observe', id: 'o', text: 'compile: ok', cwd: '/', context: 'x' },
			{ type: 'observe', id: 'o', text: 'compile: ok', cwd: '/', model: 'm' },
			{ type: 'observe', id: 'o', text: 'compile: ok', cwd: '/', steer: 'yes' },
			...['', 'counter', '/counter/', '/a//b', '/a/../b', '/./a'].map((cwd) => ({
				type: 'observe',
				id: 'o',
				text: 'compile: ok',
				cwd
			})),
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
