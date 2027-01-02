// The web side of a Dictionary window: its styles, the React root that draws `view.ts`, and
// the work `window.ts` asks for, which is the lookup call and the focus.
import { createLocal } from '@justfiles/app'
import { defineGUI, injectStyle } from '@justfiles/app/browser'
import { View } from '@justfiles/app/react'
import { createElement } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import type { DictionaryApp } from './app.ts'
import { dictionary } from './view.ts'
import { dictionaryWindow, reason, type WindowMessage } from './window.ts'

// Layout and the dictionary's own typographic hierarchy — nothing else. The host's platform
// sheet already styles the controls, and every colour here is a design token, so dark mode
// follows for free. Type sizes are em-relative so they track `--text-ui` rather than pinning
// their own scale.
injectStyle(
	`
[data-name='dictionary'] { height: 100%; }

[data-name='search'] { gap: 6px; padding: 6px 8px; background: var(--surface); border-bottom: 1px solid var(--rule); }

[data-name='result'] { min-height: 0; overflow-y: auto; padding: 16px 18px; }
[data-name='result'] > * { max-width: 34em; }
[data-name='note'] { margin-bottom: 6px; opacity: 0.55; }

/* A headword, its part of speech, and numbered senses: a shape the design system
   has no component for, so it lives here. */
[data-name='head'] { padding-bottom: 8px; border-bottom: 1px solid var(--rule); }
[data-name='entry'] h1 { font-size: 2.2em; font-weight: 600; letter-spacing: -0.02em; }
[data-name='entry'] h2 { margin: 16px 0 8px; font-size: 1em; font-style: italic; font-weight: 600; opacity: 0.6; }
[data-name='phonetic'] { font-family: var(--font-mono); opacity: 0.55; }
[data-name='senses'] { gap: 10px; }
[data-name='number'] { box-sizing: border-box; width: 1.6em; padding-right: 0.25em; text-align: right; font-variant-numeric: tabular-nums; }
[data-name='example'], [data-name='gloss'] { margin-top: 4px; padding-left: 8px; border-left: 1px solid var(--rule); opacity: 0.7; }
[data-name='gloss'] { opacity: 0.5; }
[data-name='synonyms'] { margin-top: 7px; }
[data-name='synonyms'] > * { font-size: 0.85em; padding: 1px 8px; background: var(--control-bg); border: 1px solid var(--rule); border-radius: 999px; }

[data-name='skeleton'] { gap: 10px; }
[data-name='skeleton'] > * { height: 12px; border-radius: 999px; background: var(--rule); animation: dict-pulse 1.1s ease-in-out infinite; }
[data-name='skeleton'] > :first-child { height: 26px; width: 44%; }
[data-name='skeleton'] > :last-child { width: 62%; }
@keyframes dict-pulse { 50% { opacity: 0.4; } }
`,
	'app-dictionary'
)

export const gui = defineGUI<DictionaryApp>({
	mount(element, state, { client }) {
		const root = createRoot(element)
		const local = createLocal(dictionaryWindow, async (effect, send) => {
			if (effect.type === 'focus') {
				// A disabled field cannot take the focus, so draw it enabled first.
				flushSync(render)
				return element.querySelector('input')?.focus()
			}
			let error: string | undefined
			try {
				await client.lookup({ word: effect.word })
			} catch (cause) {
				error = reason(cause)
			}
			send({ type: 'settled', error })
		})
		const render = () =>
			root.render(
				createElement(View<WindowMessage>, { node: dictionary(local.state), send: local.send })
			)
		local.send({ type: 'app', state })
		local.subscribe(render)
		render()
		return {
			update: (next) => local.send({ type: 'app', state: next }),
			unmount() {
				local.dispose()
				root.unmount()
			}
		}
	}
})
