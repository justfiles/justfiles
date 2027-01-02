// The web side of a Crossword window: its styles, the React root that draws `view.ts`, and
// the keyboard. Keys belong to the whole window, since typing fills the selected cell
// wherever the focus is.
import { defineGUI } from '@justfiles/app/browser'
import { View } from '@justfiles/app/react'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import type { CrosswordApp } from './app.ts'
import './gui.css'
import { screen } from './view.ts'
import { keyMessage, openWindow } from './window.ts'

export const gui = defineGUI<CrosswordApp>({
	mount(element, state, { client }) {
		const local = openWindow(client)
		local.send({ type: 'app', state })
		const root = createRoot(element)
		const render = () =>
			root.render(
				<StrictMode>
					<main className="cw">
						<View node={screen(local.state)} send={local.send} />
					</main>
				</StrictMode>
			)
		const keydown = (event: KeyboardEvent) => {
			if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
			if (event.metaKey || event.ctrlKey || event.altKey) return
			const message = keyMessage(local.state, event.key)
			if (!message) return
			event.preventDefault()
			local.send(message)
		}
		local.subscribe(render)
		render()
		window.addEventListener('keydown', keydown)
		return {
			update: (next) => local.send({ type: 'app', state: next }),
			unmount() {
				window.removeEventListener('keydown', keydown)
				local.dispose()
				root.unmount()
			}
		}
	}
})
