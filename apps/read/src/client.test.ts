import { type Client, defineApp } from '@justfiles/app'
import { expectTypeOf, test } from 'vitest'
import type { ReadApp, ReadState } from './app.ts'

// Checked by this package's `typecheck`. Read probes the SDK's typed client because it
// has every kind of edge: an exact key set also proves its private commits, command
// results, stream events and agent procedure are not offered.

test('the typed client offers exactly what the GUI may call', () => {
	expectTypeOf<keyof Client<ReadApp>>().toEqualTypeOf<
		| 'open'
		| 'setRead'
		| 'setShowRead'
		| 'remove'
		| 'dismissFailed'
		| 'openUrl'
		| 'save'
		| 'savePdf'
		| 'refresh'
		| 'load'
		| 'select'
	>()
	expectTypeOf<Client<ReadApp>['setShowRead']>().toEqualTypeOf<
		(params: { showRead: boolean }) => Promise<ReadState>
	>()
	expectTypeOf<Parameters<Client<ReadApp>['load']>>().toEqualTypeOf<[{ slug: string }]>()
})

test('an app without edges or procedures offers no names', () => {
	const empty = defineApp({ init: 0 })
	expectTypeOf<keyof Client<typeof empty>>().toEqualTypeOf<never>()
})
