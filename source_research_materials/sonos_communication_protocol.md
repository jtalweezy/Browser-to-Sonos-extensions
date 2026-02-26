# Sonos Communication Protocol - Source Reference

Source: https://sonos.svrooij.io/sonos-communication.html
Fetched: 2025-02-26

## Summary

Sonos speakers communicate on the local network using:
- New secure RestURL at https://{ip}:1443/api (not covered in community docs)
- UDP Datagram and SSDP at port 1900 for device discovery
- HTTP requests at port 1400 for UPnP service info and device status
- SOAP over HTTP for calling Sonos services at port 1400

## SSDP Discovery

Send UDP multicast to 239.255.255.250:1900 and 255.255.255.255:1900:

```
M-SEARCH * HTTP/1.1
HOST: 239.255.255.250:1900
MAN: ssdp:discover
MX: 1
ST: urn:schemas-upnp-org:device:ZonePlayer:1
```

## HTTP Endpoints

| URL | Description |
|-----|-------------|
| http://{ip}:1400/status/info | playerId, serialNumber, groupId, householdId, capabilities (JSON) |
| http://{ip}:1400/status | connection information |
| http://{ip}:1400/status/batterystatus | battery status (JSON) |
| http://{ip}:1400/xml/device_description.xml | Sonos services description |

## SOAP Format

- POST to control endpoint
- soapaction header: "urn:schemas-upnp-org:service:{ServiceName}:1#{ActionName}"
- Content-Type: text/xml; charset="utf-8"
- Booleans: 1 = true, 0 = false
