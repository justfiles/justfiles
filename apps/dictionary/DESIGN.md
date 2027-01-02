# Dictionary — design

Dictionary has one state machine and two clients: its GUI and the JustFiles agent.

The public `lookup` procedure accepts only a word or short term. It uses the AI capability with the
learning context, then commits one bounded dictionary entry. The state stores the submitted term, the
last entry, its result status, and a request token that blocks a slow old result from replacing a newer
one.

The GUI keeps typing and in-flight state local. `src/window.ts` holds those rules as a headless `Part`,
one per window. The field follows the app, including a lookup the agent ran, until the reader edits it.
A rejected word stays in the field, and its notice gives way to the next settled answer. `src/gui.ts`
draws that state with plain DOM and renders model text as text nodes, so model output cannot become HTML.
