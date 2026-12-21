import { decode, encode } from 'gpt-tokenizer/encoding/o200k_base'

export const limits = {
	soul: 2000,
	user: 1000,
	shared: 2000,
	memory: 2000,
	skills: 1000,
	recent: 2000
}

// Treat special-token spellings in Markdown as ordinary user text.
const tokens = (text: string) => encode(text, { disallowedSpecial: new Set<string>() })
export const tokenCount = (text: string) => tokens(text).length
export const fits = (text: string, limit: number) => tokenCount(text) <= limit

export function newestTokens(text: string, count: number) {
	return count > 0 ? decode(tokens(text).slice(-count)).replace(/^�+/, '') : ''
}

/** Hard ceiling even after manual edits. Warn in the prompt and on the host. */
export function bounded(text: string, limit: number, section: string, warn = console.warn) {
	const ids = tokens(text)
	if (ids.length <= limit) return { text, count: ids.length }
	warn(`Ghost: ${section} exceeds ${limit} tokens, omitting excess content`)
	const warning = '\n[Section truncated. Tell the user.]'
	let end = limit - tokenCount(warning) - 1
	while (end > 0) {
		const result = decode(ids.slice(0, end)).replace(/�$/, '') + warning
		const count = tokenCount(result)
		if (count <= limit) return { text: result, count }
		end--
	}
	return { text: '', count: 0 }
}
