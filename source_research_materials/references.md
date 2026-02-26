# Browser-to-Sonos Extension - Research References

Compiled: 2025-02-26

## Official Sonos Documentation

- [Sonos Developer Portal](https://developer.sonos.com/s/documentation)
- [Sonos Music API (SMAPI)](https://docs.sonos.com/docs/smapi)
- [Sonos Control API](https://docs.sonos.com/docs/control)
- [Supported Audio Formats](https://docs.sonos.com/docs/supported-audio-formats)
- [Playback on Sonos](https://docs.sonos.com/docs/playback-on-sonos)
- [HTTP Live Streaming (HLS)](https://docs.sonos.com/sonos-demo/docs/http-live-streaming-hls)

## Community / Unofficial Sonos APIs

- [sonos-api-docs (svrooij)](https://sonos.svrooij.io/) - UPnP service documentation
- [node-sonos-http-api (jishi)](https://jishi.github.io/node-sonos-http-api/)
- [node-sonos-ts](https://sonos-ts.svrooij.io/)
- [SoCo Python](https://docs.python-soco.com/)
- [SoCo wiki - UPnP Services](https://github.com/SoCo/SoCo/wiki/Sonos-UPnP-Services-and-Functions)

## Streaming to Sonos

- [AirConnect](https://github.com/skyformat99/AirConnect) - AirPlay to UPnP/Sonos bridge
- [SonoAir](https://sonoair.mihosoft.eu/) - AirPlay for Sonos
- [IceCast to Sonos](https://alexi.ch/projects/icecast_to_sonos/)
- [Stream What You Hear (SWYH)](https://www.howtogeek.com/292842/) - Windows HTTP streaming

## Browser Extension APIs

- [chrome.tabCapture](https://developer.chrome.com/docs/extensions/reference/tabCapture/)
- [Audio recording and screen capture](https://developer.chrome.com/docs/extensions/how-to/web-platform/screen-capture)
- [Chrome Extension host permissions](https://developer.chrome.com/docs/extensions/develop/concepts/declare-permissions)
- [Chrome tabCapture sample](https://github.com/GoogleChrome/chrome-extensions-samples/tree/main/functional-samples/sample.tabcapture-recorder)

## Key Technical Notes

- Sonos uses UPnP/AV, SOAP over HTTP, SSDP for discovery
- Port 1400: HTTP/SOAP; Port 1900: SSDP; Port 1443: Secure REST (new)
- Sonos fetches audio via HTTP GET from URLs; supports HTTP/HTTPS
- MediaRecorder outputs WebM/Opus; Sonos requires MP3, AAC, FLAC, OGG, WMA
- Transcoding required: browser -> MP3/AAC stream -> Sonos
