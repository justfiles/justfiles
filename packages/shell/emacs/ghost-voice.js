// Run by macOS osascript. Only playback commands cross the pipe, never reply text.
ObjC.import('AVFoundation')

// biome-ignore lint/correctness/noUnusedVariables: osascript calls run with its arguments.
function run([file, volume]) {
	const url = $.NSURL.fileURLWithPath(file)
	const player = $.AVAudioPlayer.alloc.initWithContentsOfURLError(url, null)
	player.volume = Number(volume)
	player.numberOfLoops = -1

	const input = $.NSFileHandle.fileHandleWithStandardInput
	const output = $.NSFileHandle.fileHandleWithStandardOutput
	for (;;) {
		const data = input.availableData
		if (Number(data.length) === 0) return
		const commands = $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding)
		if (ObjC.unwrap(commands).endsWith('1')) {
			// Opening the audio device can take longer than a whole reply.
			if (!player.play) throw new Error('Cannot play Ghost voice')
			output.writeData($('1').dataUsingEncoding($.NSUTF8StringEncoding))
		} else {
			player.pause
			player.currentTime = 0
		}
	}
}
