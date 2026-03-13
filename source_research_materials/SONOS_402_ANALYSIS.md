# Sonos UPnP Error 402 - Detailed Analysis

## 1. UPnP Error 402 Analysis

### What 402 Signifies

In the UPnP/AVTransport context, **error code 402** maps to "Invalid Args" (UPnP standard). For Sonos specifically:

- **Primary meaning:** One or more arguments in the SOAP request are malformed, missing, or outside acceptable range
- **Secondary meaning:** Sonos may also return 402 when it **cannot reach or validate the stream URL** - the device attempts to fetch the stream before accepting Play, and if that fails, it reports 402
- **Not primarily network routing:** The 402 is returned by the Sonos device in response to our SOAP request. The SOAP round-trip (PC -> Sonos -> PC) works; otherwise we would see connection errors, not a SOAP fault with 402

### In Your Context

- **SetAVTransportURI succeeds** - Sonos accepts the URI (GetMediaInfo confirms CurrentURI is set)
- **Play fails with 402** - The failure occurs when Sonos tries to *start* playback
- **Implication:** Sonos validates the stream asynchronously. When Play is called, Sonos attempts to fetch the stream. If the fetch fails (unreachable, timeout, invalid response), Sonos returns 402 on the Play action

### For TEST_PUBLIC_STREAM (vpr.streamguys.net)

The stream is external. The **Sonos device** (192.168.2.27) must fetch it from the internet. The PC's subnet/firewall is irrelevant for this test. If 402 occurs:

1. **Sonos may not have internet access** - Verify: Can the Sonos app play Spotify, TuneIn, or a radio station?
2. **Sonos may block the stream** - Some CDNs or stream formats may be rejected
3. **Transport state** - Sonos may require a specific state before Play (see Section 4)

---

## 2. Network Topology and Cross-Subnet Routing

### For External Stream (TEST_PUBLIC_STREAM)

| Direction | Path | Relevance |
|-----------|------|------------|
| PC -> Sonos (SOAP) | 192.168.3.197 -> 192.168.2.27 | Works (SetAVTransportURI succeeds) |
| Sonos -> Internet (stream fetch) | 192.168.2.27 -> vpr.streamguys.net | Sonos fetches directly; PC not involved |

**Conclusion:** For external streams, subnet separation does NOT affect playback. The PC and Sonos can be on different subnets; SOAP commands reach Sonos, and Sonos fetches the stream from the internet independently.

### For Local Stream (Our stream server)

| Direction | Path | Relevance |
|-----------|------|------------|
| PC -> Sonos (SOAP) | 192.168.3.197 -> 192.168.2.27 | Works |
| Sonos -> PC (stream fetch) | 192.168.2.27 -> 192.168.3.197:8000 | Requires routing 192.168.2.x -> 192.168.3.x |

**Conclusion:** For our local stream, Sonos (192.168.2.x) must reach the PC (192.168.3.197). If there is no routing between subnets, or if the PC firewall blocks inbound connections from 192.168.2.x, Sonos cannot fetch the stream and will return 402.

**Fix for local stream:** Use STREAM_HOST to advertise the PC's IP on the Sonos subnet (e.g., if the PC has 192.168.2.237 on another interface, set STREAM_HOST=192.168.2.237). Ensure Windows Firewall allows inbound TCP 8000.

---

## 3. URI Formatting for Sonos

### Canonical Format for MP3 Streams

Per Sonos docs and SoCo:

- **Preferred:** `x-rincon-mp3radio://host/path` (no `http://` or `https://` in the URI body)
- **Alternative:** `x-rincon-mp3radio://http://host/path` (full URL) - some sources say this works
- **Fallback:** `http://host/path` (plain HTTP) - may work for some players

Your code tries all three. GetMediaInfo shows the URI is set correctly. The issue is not URI format acceptance; it is Play failing after SetAVTransportURI.

### DIDL-Lite Metadata

- **Empty metadata:** `<CurrentURIMetaData></CurrentURIMetaData>` - acceptable for simple streams
- **With metadata:** Use `object.item.audioItem.audioBroadcast` for radio-style streams
- **Your implementation:** Correct. Trying both meta=true and meta=false covers the bases.

### No Didier-URIDecode Requirement

Standard UPnP XML escaping applies. Your `escapeXml` handles `&`, `<`, `>`, `"`, `'`. No special Didier-URIDecode is required for SetAVTransportURI.

---

## 4. Transport State and Recommended Sequence

### Recommended Sequence (from Sonos/UPnP docs)

1. **Stop** - Clear current transport state
2. **SetAVTransportURI** - Load new URI
3. **Wait** - Allow Sonos to validate/fetch (2-5 seconds)
4. **Play** - Start playback

Your current flow: SetAVTransportURI -> waitForTransportReady -> delay -> Play. You do NOT call Stop first. If the transport was in an unexpected state (e.g., TRANSITIONING, or stale URI), calling Stop first may resolve 402.

---

## 5. Windows Firewall and Network Isolation

### For TEST_PUBLIC_STREAM

Windows Firewall on the PC does **not** affect this test. The Sonos fetches from the internet; the PC does not serve the stream.

### For Local Stream

- **Inbound rule:** Allow TCP port 8000 from 192.168.2.0/24 (or Any)
- **Network profile:** Ensure the interface used by Sonos (192.168.2.x) is in Private or Domain profile, not Public with strict rules
- **PowerShell:** Run `scripts/add-firewall-rule.ps1` as Administrator

### UPnP Play Commands

The Play command is sent **from the PC to the Sonos** (outbound from PC). Windows Firewall typically allows outbound by default. The 402 is a SOAP response from Sonos, so the round-trip works. Firewall is only relevant for the **reverse** direction: Sonos -> PC when fetching our local stream.

---

## 6. Actionable Fixes

### Fix 1: Call Stop Before SetAVTransportURI (IMPLEMENTED)

Ensure transport is in a clean state before loading a new URI. The sonos-adapter now calls Stop before SetAVTransportURI, with a 300ms delay before SetAVTransportURI.

### Fix 2: Verify Sonos Internet Access

From a device on the same network as Sonos, or from the Sonos app: play a radio station or Spotify. If that works, Sonos has internet. If TEST_PUBLIC_STREAM still fails, the issue may be stream-specific (CDN, format, etc.).

### Fix 3: Try AddURIToQueue + Play (Alternative)

Some implementations use AddURIToQueue with EnqueueAsNext=1, then Play. This may behave differently than SetAVTransportURI for certain streams.

### Fix 4: For Local Stream - STREAM_HOST and Firewall

Set STREAM_HOST to the PC's IP on the Sonos subnet. Run the firewall script. Verify with: from another device on 192.168.2.x, open http://PC_IP:8000/stream.mp3 in a browser.

---

## 7. PowerShell Diagnostic Commands

```powershell
# Run diagnostic script (from project root)
.\scripts\diagnose-sonos-402.ps1

# Add firewall rule (as Administrator)
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass
cd e:\Projects\Browser_to_Sonos_extensions\scripts
.\add-firewall-rule.ps1

# Test stream reachability (when server is running)
# From a device on 192.168.2.x, or from PC if it has 192.168.2.x:
curl -I http://192.168.2.237:8000/stream.mp3

# Start server with STREAM_HOST for local stream
cd companion-server
$env:STREAM_HOST = "192.168.2.237"   # Use your PC IP on Sonos subnet
npm run dev

# Test with public stream (diagnostic)
$env:TEST_PUBLIC_STREAM = "http://vpr.streamguys.net/vpr64.mp3"
npm run dev
```
