# Sonos Supported Audio Formats - Source Reference

Source: https://docs.sonos.com/docs/supported-audio-formats
Fetched: 2025-02-26

## File Formats

| Codec | Formats | Media Types | Sample Rates | Transport |
|-------|---------|-------------|--------------|-----------|
| AAC-LC, HE-AAC, HEv2-AAC | .m4a, .mp4, .aac | audio/mp4, audio/aac, application/x-mpegURL, application/vnd.apple.mpegURL, audio/x-mpegurl | 48-8 kHz | HTTP, HTTPS |
| FLAC | .flac | audio/flac | 48-8 kHz | HTTP, HTTPS |
| MP3 | .mp3 | audio/mp3, audio/mpeg3, audio/mpeg | 48-16 kHz | HTTP, HTTPS |
| Ogg Vorbis | .ogg | application/ogg | 48-8 kHz | HTTP, HTTPS |
| WMA | .asf, .wma | audio/wma, audio/x-ms-wma | 48-8 kHz | HTTP, HTTPS, MMS, RTSP |

## Notes

- Sonos supports fragmented MP4
- HLS (HTTP Live Streaming) supported - see docs
- VBR MP3 requires TOC in Xing header for scrubbing
- Metadata: Icecast2 ICY protocol for non-HLS; ID3v2 for HLS
- Sonos does NOT support WebM, Opus container, or WMA voice
