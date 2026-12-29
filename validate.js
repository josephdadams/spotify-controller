'use strict'

// Values from the network end up inside AppleScript source (and Spotify links on Windows), so anything that is not
// plainly a number or a Spotify URI/ID must be rejected before it reaches a handler. Used by both REST and socket.io.

const NUMBER = /^[+-]?(\d+(\.\d*)?|\.\d+)$/

// spotify:<type>:<id>, including longer forms such as spotify:user:<name>:playlist:<id>.
// Letters in any script are allowed because Express has already decoded %C3%B6 and similar in user names.
const SPOTIFY_URI = /^spotify:[a-z]+(:([\p{L}\p{M}\p{N}_.~+-]|%[0-9A-Fa-f]{2})*)+(?<!:)$/u
const SPOTIFY_ID = /^[A-Za-z0-9]{22}$/

function number(name, { min = -Infinity, max = Infinity, optional = false } = {}) {
	return function (value) {
		// socket.io delivers an omitted argument as null if a later one was given
		if (optional && value == null) return undefined

		let result = NaN
		if (typeof value === 'number') result = value
		else if (typeof value === 'string' && NUMBER.test(value.trim())) result = Number(value)

		if (!Number.isFinite(result)) throw new Error(`Invalid ${name}: must be a number.`)
		if (result < min || result > max) throw new Error(`Invalid ${name}: must be between ${min} and ${max}.`)
		return result
	}
}

function spotifyUri(name) {
	return function (value) {
		const result = typeof value === 'string' ? value.trim() : ''
		if (!SPOTIFY_URI.test(result) && !SPOTIFY_ID.test(result)) {
			throw new Error(`Invalid ${name}: must be a Spotify URI, such as spotify:track:[ID], or a Spotify ID.`)
		}
		return result
	}
}

const track = spotifyUri('track')
const context = spotifyUri('context')
const seconds = number('seconds')
const volume = number('volume', { min: 0, max: 100 })

// REST: keyed by route parameter name
const PARAMS = {
	track,
	context,
	seconds,
	volume,
	changepercent: number('change percent'),
	ramptime: number('ramp time'),
}

// socket.io: keyed by event name, one validator per argument
const EVENTS = new Map([
	['playtrack', [track]],
	['playtrackincontext', [track, context]],
	['movePlayerPosition', [seconds]],
	['setPlayerPosition', [seconds]],
	['setVolume', [volume]],
	['rampVolume', [volume, number('change percent', { optional: true }), number('ramp time', { optional: true })]],
])

module.exports = {
	// Checks route parameters before any route runs, replacing each with its validated value
	validateParams: function (server) {
		for (const [name, validate] of Object.entries(PARAMS)) {
			server.param(name, function (req, res, next, value) {
				try {
					req.params[name] = validate(value)
				} catch (error) {
					return res.status(400).send({ error: error.message })
				}
				next()
			})
		}
	},

	// Checks event arguments before any listener runs, replacing each with its validated value
	validateEvents: function (socket) {
		socket.use(function (packet, next) {
			try {
				const validators = EVENTS.get(packet[0]) || []
				validators.forEach((validate, i) => {
					packet[i + 1] = validate(packet[i + 1])
				})
			} catch (error) {
				return socket.emit('error', error.message)
			}
			next()
		})
	},
}
