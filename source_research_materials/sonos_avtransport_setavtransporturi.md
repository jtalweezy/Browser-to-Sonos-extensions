# Sonos SetAVTransportURI - Source Reference

Source: https://sonos.svrooij.io/services/av-transport
Fetched: 2025-02-26

## SetAVTransportURI Action

Sets the transport URI to a song, stream, queue, another player-rincon, etc.

Control URL: http://{ip}:1400/MediaRenderer/AVTransport/Control
Service type: urn:schemas-upnp-org:service:AVTransport:1

## Parameters

- InstanceID: 0 (always)
- CurrentURI: Special Sonos format (e.g., x-rincon-mp3radio://https://...)
- CurrentURIMetaData: Track metadata as embedded XML (optional)

## URI Formats

- x-rincon-mp3radio://https://... - Direct stream URLs (MP3 or AAC)
- spotify:track:... - Spotify tracks
- x-rincon-queue:... - Queue references
- x-rincon-stream:RINCON_... - Line-in from another player

## Usage

After SetAVTransportURI, call Play() separately to start playback.
Send to coordinator device in a group.
