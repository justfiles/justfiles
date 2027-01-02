// The bare specifiers an app-code draft may import.
//
// An app artifact bundles everything it uses into `app.js`/`gui.js`. No host serves
// framework bytes; the only thing a host injects is the platform stylesheet (see
// `iframe.ts`). A draft gets the platform SDK, including the optional
// React GUI adapter. The adapter's React imports still come from the draft's pinned
// import map, so no framework bytes live in the SDK.

// The platform SDK + valibot modules app-code ships in its `devkit/runtime/**` sysroot.
// Hosts load those bytes and feed them to devkit compilers as bundle-able source, so SDK
// imports are inlined into draft `app.js`/`gui.js` with no node_modules or package links.
//
// This list must enumerate every SDK subpath app-code may import so the virtual devkit
// resolver can map it to bundled runtime source. Code imports the `devkit` factory here;
// the host enforces its grant when invoked.
export const sdkRuntimeSpecs: readonly string[] = [
	'@justfiles/app',
	'@justfiles/app/browser',
	'@justfiles/app/react',
	'@justfiles/app/view',
	'@justfiles/app/capabilities/volume',
	'@justfiles/app/capabilities/notify',
	'@justfiles/app/capabilities/email',
	'@justfiles/app/capabilities/calendar',
	'@justfiles/app/capabilities/ai',
	'@justfiles/app/capabilities/reader',
	'@justfiles/app/capabilities/devkit',
	'valibot'
]
