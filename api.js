const fs = require('fs')
const { shell } = require('electron')
const applescript = require('applescript')
var spotify = require('spotify-node-applescript')
const express = require('express')
const http = require('http')
const socketio = require('socket.io')

const config = require('./config.js')
const { validateParams, validateEvents } = require('./validate.js')

const package_json = require('./package.json')
const VERSION = package_json.version

const osascript = require('osascript-promise')

// spotify-node-applescript hands osascript the path of a script file for volume up/down, state and track.
// In a packaged app that path is inside app.asar, which only Electron can read, so osascript fails.
// Read the file here and pass its contents instead.
applescript.execFile = function (file, callback) {
	return applescript.execString(fs.readFileSync(file, 'utf8'), callback)
}

var server = null
var httpServer = null
var io = null

const os = require('os')

const isMac = os.platform() === 'darwin'
const isWindows = os.platform() === 'win32'

// Hand the URI straight to Windows rather than building a shell command, since part of it comes from the network.
// Resolves to an error message if it could not be opened, otherwise undefined.
async function openSpotifyUri(uri) {
	try {
		await shell.openExternal(uri)
	} catch (err) {
		console.error('Failed to open Spotify URI:', err)
		return 'Could not open Spotify. Is it installed?'
	}
}

// Accepts a full Spotify URI (track, album, playlist...) or a bare track ID
function toSpotifyUri(track) {
	return String(track).startsWith('spotify:') ? track : `spotify:track:${track}`
}

function sendOpenResult(res, uri) {
	openSpotifyUri(uri).then((error) => res.send(error ? { error } : { status: 'playing' }))
}

function emitOpenResult(socket, uri) {
	openSpotifyUri(uri).then((error) => {
		if (error) socket.emit('error', error)
	})
}

function updateClients() {
	io.sockets.emit('state_change', STATUS)
	io.sockets.emit('ramping_state', global.RAMPING)
}

// Reads everything in one go, and only if Spotify is open: a bare `tell application "Spotify"` would launch it.
const STATE_SCRIPT = `if application "Spotify" is running then
	tell application "Spotify"
		set t to current track
		return {t's id, sound volume, player position as integer, "" & player state, repeating, shuffling, t's name, t's artist, t's album, t's duration}
	end tell
end if
return "not running"`

function setStopped() {
	STATUS.playbackInfo.playerState = 'Stopped'
	STATUS.playbackInfo.playbackPosition = 0
	STATUS.state.state = 'stopped'
	STATUS.state.position = 0
	updateClients()
}

function getState() {
	updateClients()

	// Reading the player needs AppleScript. Without osascript the call would throw an unhandled error.
	if (!isMac) return

	applescript.execString(STATE_SCRIPT, function (err, result) {
		if (err) return

		if (!Array.isArray(result)) {
			setStopped()
			return
		}

		const [track_id, volume, position, state, isRepeating, isShuffling, name, artist, album, duration] = result

		// Notifications only arrive when something changes, so fill in a track that was already loaded.
		if (STATUS.playbackInfo.trackId !== track_id) {
			const playerState = state.charAt(0).toUpperCase() + state.slice(1)
			STATUS.playbackInfo = { name, artist, album, duration, trackId: track_id, playerState }
		}

		STATUS.playbackInfo.playbackPosition = position
		STATUS.state = {
			track_id,
			volume,
			position,
			state,
			// the applescript parser returns booleans as strings
			isRepeating: isRepeating === 'true',
			isShuffling: isShuffling === 'true',
		}
		updateClients()
	})
}

function rampVolume(volume, changePercent = 5, rampTime = 3) {
	if (global.RAMPING == true) {
		//currently ramping, cannot ramp again
		return
	} else {
		global.RAMPING = true
		//STATUS.playbackInfo.playerState = `Ramping Volume to ${volume}`;
		updateClients()

		let rampScript = `tell application "Spotify"
			set currentVolume to get sound volume
			set desiredVolume to ${volume}

			set changePercent to ${changePercent}

			if changePercent < 1 then
				set changePercent to 1 --wanting to avoid a divide by zero error
			end if

			set rampTime to ${rampTime}

			--to avoid a negative delay, we need to know which is higher
			set higherVolume to currentVolume
			set lowerVolume to desiredVolume

			if lowerVolume > higherVolume then
				set higherVolume to desiredVolume
				set lowerVolume to currentVolume
			end if

			set totalSteps to (higherVolume - lowerVolume) / changePercent

			if totalSteps < 1 then
				set totalSteps to 1 --wanting to avoid a divide by zero error
			end if

			set delayTime to rampTime / totalSteps

			if delayTime < 0.1 then
				set delayTime to 0.1 --cant have delay time less than .1 second
			end if

			--display dialog "Ramping Volume from " & currentVolume & " to " & desiredVolume & " over " & rampTime & " seconds with " & totalSteps & " steps: " & delayTime buttons {"OK"} default button 1 with icon 1 giving up after 5
			
			if currentVolume < desiredVolume then
				repeat while currentVolume < desiredVolume
					if currentVolume > desiredVolume then
						set sound volume to desiredVolume
					else
						set sound volume to currentVolume + changePercent
					end if
					set currentVolume to get sound volume
					delay delayTime
				end repeat
			else
				repeat while currentVolume > desiredVolume
					if currentVolume < desiredVolume then
						set sound volume to desiredVolume
					else
						set sound volume to currentVolume - changePercent
					end if
					set currentVolume to get sound volume
					delay delayTime
				end repeat
			end if
			set sound volume to desiredVolume
			
		end tell`

		return osascript(rampScript).then(function (response) {
			global.RAMPING = false
			updateClients()
			getState()
			return response
		})
	}
}

function movePlayerPosition(seconds) {
	let positionScript = `tell application "Spotify"
		set currentPosition to get player position
		set desiredPosition to (currentPosition + ${seconds})
		set player position to desiredPosition
	end tell`

	STATUS.playbackInfo.playerState = `Moving Player Position ${seconds} seconds`

	return osascript(positionScript).then(function (response) {
		return response
	})
}

function setPlayerPosition(seconds) {
	let positionScript = `tell application "Spotify"
		set desiredPosition to ${seconds}
		set player position to desiredPosition
	end tell`

	STATUS.playbackInfo.playerState = `Setting Player Position ${seconds} seconds`

	return osascript(positionScript).then(function (response) {
		return response
	})
}

module.exports = {
	start: function (port) {
		//starts the REST API
		server = express()

		httpServer = new http.Server(server)
		io = new socketio.Server(httpServer, { allowEIO3: true })

		validateParams(server)

		server.get('/version', function (req, res) {
			res.send({ version: VERSION })
		})

		server.get('/control_status', function (req, res) {
			res.send({ control_status: config.get('allowControl') })
		})

		server.get('/state', function (req, res) {
			res.send({ playbackInfo: STATUS.playbackInfo, state: STATUS.state })
		})

		server.get('/play', function (req, res) {
			if (config.get('allowControl')) {
				try {
					if (isMac) {
						spotify.play()
						res.send({ status: 'playing' })
					} else if (isWindows) {
						sendOpenResult(res, 'spotify:app')
					}
				} catch (error) {
					res.send({ error: error })
				}
			} else {
				res.send({ status: 'not-allowed' })
			}
		})

		server.get('/playTrack/:track', function (req, res) {
			if (config.get('allowControl')) {
				try {
					let track = req.params.track
					if (isMac) {
						spotify.playTrack(track)
						res.send({ status: 'playing' })
					} else if (isWindows) {
						sendOpenResult(res, toSpotifyUri(track))
					}
				} catch (error) {
					res.send({ error: error })
				}
			} else {
				res.send({ status: 'not-allowed' })
			}
		})

		server.get('/playTrackInContext/:track/:context', function (req, res) {
			if (config.get('allowControl')) {
				try {
					let track = req.params.track
					let context = req.params.context
					if (isMac) {
						spotify.playTrackInContext(track, context)
						res.send({ status: 'playing' })
					} else if (isWindows) {
						sendOpenResult(res, `spotify:${context}:${track}`)
					}
				} catch (error) {
					res.send({ error: error })
				}
			} else {
				res.send({ status: 'not-allowed' })
			}
		})

		server.get('/pause', function (req, res) {
			if (config.get('allowControl')) {
				try {
					if (isMac) {
						spotify.pause()
						res.send({ status: 'paused' })
					} else if (isWindows) {
						res.send({ error: 'Pause not supported on Windows.' })
					}
				} catch (error) {
					res.send({ error: error })
				}
			} else {
				res.send({ status: 'not-allowed' })
			}
		})

		server.get('/playToggle', function (req, res) {
			if (config.get('allowControl')) {
				try {
					if (isMac) {
						spotify.playPause()
						res.send({ status: 'play-pause-toggled' })
					} else if (isWindows) {
						res.send({ error: 'Play/Pause toggle not supported on Windows.' })
					}
				} catch (error) {
					res.send({ error: error })
				}
			} else {
				res.send({ status: 'not-allowed' })
			}
		})

		server.get('/movePlayerPosition/:seconds', function (req, res) {
			if (config.get('allowControl')) {
				try {
					if (isMac) {
						movePlayerPosition(req.params.seconds)
						res.send({ status: 'player-position-changed' })
					} else if (isWindows) {
						res.send({ error: 'Seek not supported on Windows.' })
					}
				} catch (error) {
					res.send({ error: error })
				}
			} else {
				res.send({ status: 'not-allowed' })
			}
		})

		server.get('/setPlayerPosition/:seconds', function (req, res) {
			if (config.get('allowControl')) {
				try {
					if (isMac) {
						setPlayerPosition(req.params.seconds)
						res.send({ status: 'player-position-changed' })
					} else if (isWindows) {
						res.send({ error: 'Seek not supported on Windows.' })
					}
				} catch (error) {
					res.send({ error: error })
				}
			} else {
				res.send({ status: 'not-allowed' })
			}
		})

		server.get('/next', function (req, res) {
			if (config.get('allowControl')) {
				if (isMac) {
					spotify.next()
					res.send({ status: 'next' })
				} else if (isWindows) {
					res.send({ error: 'Next track not supported on Windows.' })
				}
			} else {
				res.send({ status: 'not-allowed' })
			}
		})

		server.get('/previous', function (req, res) {
			if (config.get('allowControl')) {
				if (isMac) {
					spotify.previous()
					res.send({ status: 'previous' })
				} else if (isWindows) {
					res.send({ error: 'Previous track not supported on Windows.' })
				}
			} else {
				res.send({ status: 'not-allowed' })
			}
		})

		server.get('/volumeUp', function (req, res) {
			if (config.get('allowControl')) {
				if (isMac && global.RAMPING == false) spotify.volumeUp()
				else return res.send({ error: 'Volume control not supported on this platform.' })
				res.send({ status: 'volume-up' })
			} else res.send({ status: 'not-allowed' })
		})

		server.get('/volumeDown', function (req, res) {
			if (config.get('allowControl')) {
				if (isMac && global.RAMPING == false) spotify.volumeDown()
				else return res.send({ error: 'Volume control not supported on this platform.' })
				res.send({ status: 'volume-down' })
			} else res.send({ status: 'not-allowed' })
		})

		server.get('/setVolume/:volume', function (req, res) {
			if (config.get('allowControl')) {
				if (isMac && global.RAMPING == false) spotify.setVolume(req.params.volume)
				else return res.send({ error: 'Volume control not supported on this platform.' })
				res.send({ status: 'setvolume' })
			} else res.send({ status: 'not-allowed' })
		})

		server.get('/rampVolume/:volume/:changepercent/:ramptime', function (req, res) {
			if (config.get('allowControl')) {
				if (isMac && global.RAMPING == false) {
					let volume = parseInt(req.params.volume)
					let changePercent = parseInt(req.params.changepercent)
					let rampTime = parseInt(req.params.ramptime)
					rampVolume(volume, changePercent, rampTime)
				} else return res.send({ error: 'Ramp volume not supported on this platform.' })
				res.send({ status: 'rampvolume' })
			} else res.send({ status: 'not-allowed' })
		})

		server.get('/mute', function (req, res) {
			if (config.get('allowControl')) {
				if (isMac) spotify.muteVolume()
				else return res.send({ error: 'Mute not supported on this platform.' })
				res.send({ status: 'volume-mute' })
			} else res.send({ status: 'not-allowed' })
		})

		server.get('/unmute', function (req, res) {
			if (config.get('allowControl')) {
				if (isMac) spotify.unmuteVolume()
				else return res.send({ error: 'Unmute not supported on this platform.' })
				res.send({ status: 'volume-unmute' })
			} else res.send({ status: 'not-allowed' })
		})

		server.get('/repeatOn', function (req, res) {
			if (config.get('allowControl')) {
				if (isMac) spotify.setRepeating(true)
				else return res.send({ error: 'Repeat not supported on this platform.' })
				res.send({ status: 'repeat-on' })
			} else res.send({ status: 'not-allowed' })
		})

		server.get('/repeatOff', function (req, res) {
			if (config.get('allowControl')) {
				if (isMac) spotify.setRepeating(false)
				else return res.send({ error: 'Repeat not supported on this platform.' })
				res.send({ status: 'repeat-off' })
			} else res.send({ status: 'not-allowed' })
		})

		server.get('/repeatToggle', function (req, res) {
			if (config.get('allowControl')) {
				if (isMac) spotify.toggleRepeating()
				else return res.send({ error: 'Repeat toggle not supported on this platform.' })
				res.send({ status: 'repeat-toggle' })
			} else res.send({ status: 'not-allowed' })
		})

		server.get('/shuffleOn', function (req, res) {
			if (config.get('allowControl')) {
				if (isMac) spotify.setShuffling(true)
				else return res.send({ error: 'Shuffle not supported on this platform.' })
				res.send({ status: 'shuffle-on' })
			} else res.send({ status: 'not-allowed' })
		})

		server.get('/shuffleOff', function (req, res) {
			if (config.get('allowControl')) {
				if (isMac) spotify.setShuffling(false)
				else return res.send({ error: 'Shuffle not supported on this platform.' })
				res.send({ status: 'shuffle-off' })
			} else res.send({ status: 'not-allowed' })
		})

		server.get('/shuffleToggle', function (req, res) {
			if (config.get('allowControl')) {
				if (isMac) spotify.toggleShuffling()
				else return res.send({ error: 'Shuffle toggle not supported on this platform.' })
				res.send({ status: 'shuffle-toggle' })
			} else res.send({ status: 'not-allowed' })
		})

		server.use(function (req, res) {
			res.status(404).send({ error: true, url: req.originalUrl + ' not found.' })
		})

		io.sockets.on('connection', (socket) => {
			let ipAddr = socket.handshake.address
			validateEvents(socket)
			socket.emit('control_status', config.get('allowControl'))

			socket.on('version', function () {
				socket.emit('version', VERSION)
			})

			socket.on('control_status', function () {
				socket.emit('control_status', config.get('allowControl'))
			})

			socket.on('state', function () {
				getState()
			})

			socket.on('play', function () {
				if (config.get('allowControl')) {
					if (isMac) spotify.play()
					else if (isWindows) emitOpenResult(socket, 'spotify:app')
					else socket.emit('error', 'Platform not supported')
				} else socket.emit('control_status', false)
			})

			socket.on('pause', function () {
				if (config.get('allowControl')) {
					if (isMac) spotify.pause()
					else socket.emit('error', 'Pause not supported on Windows')
				} else socket.emit('control_status', false)
			})

			socket.on('playToggle', function () {
				if (config.get('allowControl')) {
					if (isMac) spotify.playPause()
					else socket.emit('error', 'Play/Pause toggle not supported on Windows')
				} else socket.emit('control_status', false)
			})

			socket.on('movePlayerPosition', function (seconds) {
				if (config.get('allowControl')) {
					if (isMac) {
						movePlayerPosition(seconds)
						getState()
					} else socket.emit('error', 'Seek not supported on Windows')
				} else socket.emit('control_status', false)
			})

			socket.on('setPlayerPosition', function (seconds) {
				if (config.get('allowControl')) {
					if (isMac) {
						setPlayerPosition(seconds)
						getState()
					} else socket.emit('error', 'Seek not supported on Windows')
				} else socket.emit('control_status', false)
			})

			socket.on('playtrack', function (track) {
				if (config.get('allowControl')) {
					if (isMac) spotify.playTrack(track)
					else if (isWindows) emitOpenResult(socket, toSpotifyUri(track))
					else socket.emit('error', 'Platform not supported')
				} else socket.emit('control_status', false)
			})

			socket.on('playtrackincontext', function (track, context) {
				if (config.get('allowControl')) {
					if (isMac) spotify.playTrackInContext(track, context)
					else if (isWindows) emitOpenResult(socket, `spotify:${context}:${track}`)
					else socket.emit('error', 'Platform not supported')
				} else socket.emit('control_status', false)
			})

			socket.on('next', function () {
				if (config.get('allowControl')) {
					if (isMac) spotify.next()
					else socket.emit('error', 'Next not supported on Windows')
				} else socket.emit('control_status', false)
			})

			socket.on('previous', function () {
				if (config.get('allowControl')) {
					if (isMac) spotify.previous()
					else socket.emit('error', 'Previous not supported on Windows')
				} else socket.emit('control_status', false)
			})

			socket.on('volumeUp', function () {
				if (config.get('allowControl')) {
					if (isMac && global.RAMPING == false) {
						spotify.volumeUp()
						getState()
					} else socket.emit('error', 'Volume control not supported on this platform')
				} else socket.emit('control_status', false)
			})

			socket.on('volumeDown', function () {
				if (config.get('allowControl')) {
					if (isMac && global.RAMPING == false) {
						spotify.volumeDown()
						getState()
					} else socket.emit('error', 'Volume control not supported on this platform')
				} else socket.emit('control_status', false)
			})

			socket.on('setVolume', function (volume) {
				if (config.get('allowControl')) {
					if (isMac && global.RAMPING == false) {
						spotify.setVolume(volume)
						getState()
					} else socket.emit('error', 'Volume control not supported on this platform')
				} else socket.emit('control_status', false)
			})

			socket.on('rampVolume', function (volume, changePercent, rampTime) {
				if (config.get('allowControl')) {
					if (isMac && global.RAMPING == false) {
						rampVolume(volume, changePercent, rampTime)
						getState()
					} else socket.emit('error', 'Ramp volume not supported on this platform')
				} else socket.emit('control_status', false)
			})

			socket.on('mute', function () {
				if (config.get('allowControl')) {
					if (isMac) {
						spotify.muteVolume()
						getState()
					} else socket.emit('error', 'Mute not supported on this platform')
				} else socket.emit('control_status', false)
			})

			socket.on('unmute', function () {
				if (config.get('allowControl')) {
					if (isMac) {
						spotify.unmuteVolume()
						getState()
					} else socket.emit('error', 'Unmute not supported on this platform')
				} else socket.emit('control_status', false)
			})

			socket.on('repeatOn', function () {
				if (config.get('allowControl')) {
					if (isMac) {
						spotify.setRepeating(true)
						getState()
					} else socket.emit('error', 'Repeat not supported on this platform')
				} else socket.emit('control_status', false)
			})

			socket.on('repeatOff', function () {
				if (config.get('allowControl')) {
					if (isMac) {
						spotify.setRepeating(false)
						getState()
					} else socket.emit('error', 'Repeat not supported on this platform')
				} else socket.emit('control_status', false)
			})

			socket.on('repeatToggle', function () {
				if (config.get('allowControl')) {
					if (isMac) {
						spotify.toggleRepeating()
						getState()
					} else socket.emit('error', 'Repeat toggle not supported on this platform')
				} else socket.emit('control_status', false)
			})

			socket.on('shuffleOn', function () {
				if (config.get('allowControl')) {
					if (isMac) {
						spotify.setShuffling(true)
						getState()
					} else socket.emit('error', 'Shuffle not supported on this platform')
				} else socket.emit('control_status', false)
			})

			socket.on('shuffleOff', function () {
				if (config.get('allowControl')) {
					if (isMac) {
						spotify.setShuffling(false)
						getState()
					} else socket.emit('error', 'Shuffle not supported on this platform')
				} else socket.emit('control_status', false)
			})

			socket.on('shuffleToggle', function () {
				if (config.get('allowControl')) {
					if (isMac) {
						spotify.toggleShuffling()
						getState()
					} else socket.emit('error', 'Shuffle toggle not supported on this platform')
				} else socket.emit('control_status', false)
			})
		})

		httpServer.listen(port)
		console.log('REST/Socket.io API server started on: ' + port)
	},

	sendUpdates: function () {
		// Spotify also reports Stopped while it is quitting. Asking it for its state then would open it again.
		if (STATUS.playbackInfo.playerState === 'Stopped') setStopped()
		else getState()
	},

	sendControlStatus: function () {
		io.sockets.emit('control_status', config.get('allowControl'))
	},
}
