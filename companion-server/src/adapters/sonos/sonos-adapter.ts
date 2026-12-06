import * as dgram from 'dgram';
import * as http from 'http';
import { Device } from '../../types';
import { DeviceAdapter } from '../types';
import { sonosLog, sonosError } from '../../debug-logger';

const SSDP_MULTICAST = '239.255.255.250';
const SSDP_PORT = 1900;
const SONOS_SEARCH_TARGET = 'urn:schemas-upnp-org:device:ZonePlayer:1';
const SEARCH_DURATION_MS = 5000;
const MAX_DEVICES_PER_SEARCH = 32;
const MAX_ROOM_NAME_RESPONSE_BYTES = 64 * 1024;

interface SonosDeviceInfo {
  ip: string;
  room?: string;
}

/**
 * At most one SSDP search runs per process. Callers that arrive while it is
 * running share its result instead of opening another socket and another set
 * of room-name lookups.
 */
let activeSearch: Promise<Device[]> | null = null;

export class SonosAdapter implements DeviceAdapter {
  readonly type = 'sonos';
  private connectedDevices: Map<string, SonosDeviceInfo> = new Map();
  private streamUrl: string | null = null;

  async discover(): Promise<Device[]> {
    if (!activeSearch) {
      const search = this.runSearch();
      activeSearch = search;
      search.finally(() => {
        if (activeSearch === search) activeSearch = null;
      }).catch(() => {});
    }
    const devices = await activeSearch;
    return devices.map((device) => ({ ...device }));
  }

  private runSearch(): Promise<Device[]> {
    return new Promise((resolve) => {
      const client = dgram.createSocket('udp4');
      const devices: Map<string, Device> = new Map();
      const lookupAbort = new AbortController();
      let finished = false;
      const finish = (): void => {
        if (finished) return;
        finished = true;
        clearTimeout(timeout);
        lookupAbort.abort();
        try {
          client.close();
        } catch {
          // Already closed
        }
        resolve(Array.from(devices.values()));
      };
      const timeout = setTimeout(finish, SEARCH_DURATION_MS);

      const searchMessage = [
        'M-SEARCH * HTTP/1.1',
        `HOST: ${SSDP_MULTICAST}:${SSDP_PORT}`,
        'MAN: "ssdp:discover"',
        'MX: 1',
        `ST: ${SONOS_SEARCH_TARGET}`,
        '',
        ''
      ].join('\r\n');

      // devices is keyed by UDP source address, and the slot is taken before any lookup starts.
      client.on('message', (msg, rinfo) => {
        if (finished || devices.size >= MAX_DEVICES_PER_SEARCH) return;
        const source = rinfo.address;
        if (devices.has(source)) return;

        const locationMatch = msg.toString().match(/LOCATION:\s*(.+)/i);
        if (!locationMatch) return;
        let url: URL;
        try {
          url = new URL(locationMatch[1].trim());
        } catch {
          return;
        }
        const ip = url.hostname;
        // A reply may only describe the host it was sent from.
        if (ip !== source) return;

        const device: Device = { id: `${ip}:${url.port || 1400}`, type: 'sonos', name: `Sonos ${ip}`, ip };
        devices.set(source, device);

        this.fetchRoomName(ip, lookupAbort.signal).then((room) => {
          if (finished || !room) return;
          device.name = room;
          device.room = room;
        }).catch(() => {});
      });

      client.on('error', (err) => {
        sonosError(`SSDP search socket error: ${err.message}`);
        finish();
      });

      client.bind(() => {
        client.setBroadcast(true);
        client.setMulticastTTL(4);
        client.send(searchMessage, 0, searchMessage.length, SSDP_PORT, SSDP_MULTICAST);
      });
    });
  }

  private async fetchRoomName(ip: string, signal: AbortSignal): Promise<string | null> {
    const fromSoap = await this.getZoneNameViaSoap(ip, signal);
    if (fromSoap || signal.aborted) return fromSoap;
    return this.fetchRoomNameFromStatus(ip, signal);
  }

  /**
   * Room-name lookup request: aborted with the search, and the response body
   * is capped so a slow or oversized reply cannot hold memory.
   */
  private roomNameRequest(
    options: http.RequestOptions,
    body: string | null,
    signal: AbortSignal
  ): Promise<{ statusCode: number; data: string } | null> {
    return new Promise((resolve) => {
      let settled = false;
      const done = (result: { statusCode: number; data: string } | null): void => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      if (signal.aborted) {
        done(null);
        return;
      }
      const req = http.request({ ...options, signal }, (res) => {
        let data = '';
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_ROOM_NAME_RESPONSE_BYTES) {
            req.destroy();
            done(null);
            return;
          }
          data += chunk;
        });
        res.on('error', () => done(null));
        res.on('aborted', () => done(null));
        res.on('end', () => done({ statusCode: res.statusCode || 0, data }));
      });
      req.on('error', () => done(null));
      req.setTimeout(3000, () => {
        req.destroy();
        done(null);
      });
      if (body !== null) req.write(body);
      req.end();
    });
  }

  private async getZoneNameViaSoap(ip: string, signal: AbortSignal): Promise<string | null> {
    const serviceType = 'urn:schemas-upnp-org:service:DeviceProperties:1';
    const envelope = [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">',
      '<s:Body>',
      `<u:GetZoneAttributes xmlns:u="${serviceType}">`,
      '</u:GetZoneAttributes>',
      '</s:Body>',
      '</s:Envelope>'
    ].join('');

    const options: http.RequestOptions = {
      hostname: ip,
      port: 1400,
      path: '/DeviceProperties/Control',
      method: 'POST',
      headers: {
        'Content-Type': 'text/xml; charset="utf-8"',
        'SOAPAction': `"${serviceType}#GetZoneAttributes"`,
        'Content-Length': Buffer.byteLength(envelope)
      }
    };

    const result = await this.roomNameRequest(options, envelope, signal);
    if (!result || result.statusCode < 200 || result.statusCode >= 300) return null;
    const match = result.data.match(/<CurrentZoneName>([^<]*)<\/CurrentZoneName>/);
    return match ? match[1].trim() || null : null;
  }

  private async fetchRoomNameFromStatus(ip: string, signal: AbortSignal): Promise<string | null> {
    const options: http.RequestOptions = {
      hostname: ip,
      port: 1400,
      path: '/status/info',
      method: 'GET'
    };
    const result = await this.roomNameRequest(options, null, signal);
    if (!result) return null;
    try {
      const info = JSON.parse(result.data);
      return info.roomName || info.playerName || info.zoneName || null;
    } catch {
      return null;
    }
  }

  async connect(streamUrl: string, deviceIds: string[]): Promise<void> {
    this.streamUrl = streamUrl;
    this.connectedDevices.clear();
    const coordinatorIds = await this.filterToCoordinators(deviceIds);
    for (const id of coordinatorIds) {
      const [ip] = id.split(':');
      this.connectedDevices.set(id, { ip });
    }
  }

  /**
   * Get ZoneGroupState and return only coordinator IDs. Sending SetAVTransportURI
   * to a satellite (non-coordinator) in a group causes error 1023.
   */
  private async filterToCoordinators(deviceIds: string[]): Promise<string[]> {
    if (deviceIds.length === 0) return [];
    const firstIp = deviceIds[0].split(':')[0];
    const xml = await this.getZoneGroupState(firstIp);
    if (!xml) return deviceIds;

    const ipToCoordinatorIp = new Map<string, string>();
    const zoneGroups = xml.match(/<ZoneGroup[^>]*>[\s\S]*?<\/ZoneGroup>/g);
    if (!zoneGroups) return deviceIds;

    for (const g of zoneGroups) {
      const coordUuidMatch = g.match(/Coordinator="(RINCON_[^"]+)"/);
      const coordinatorUuid = coordUuidMatch ? coordUuidMatch[1] : null;
      const memberBlocks = g.match(/<ZoneGroupMember[^>]*>/g) || [];
      let coordinatorIp: string | null = null;
      const memberIps: string[] = [];
      for (const block of memberBlocks) {
        const locMatch = block.match(/Location="http:\/\/([^:"]+):/);
        const uuidMatch = block.match(/UUID="(RINCON_[^"]+)"/);
        if (locMatch && uuidMatch) {
          const ip = locMatch[1];
          const uuid = uuidMatch[1];
          memberIps.push(ip);
          if (uuid === coordinatorUuid) {
            coordinatorIp = ip;
          }
        }
      }
      if (coordinatorIp) {
        for (const ip of memberIps) {
          ipToCoordinatorIp.set(ip, coordinatorIp);
        }
      }
    }

    const seen = new Set<string>();
    const result: string[] = [];
    for (const id of deviceIds) {
      const ip = id.split(':')[0];
      const coordIp = ipToCoordinatorIp.get(ip) || ip;
      const coordId = `${coordIp}:1400`;
      if (!seen.has(coordId)) {
        seen.add(coordId);
        result.push(coordId);
      }
    }
    if (result.length !== deviceIds.length) {
      sonosLog(`Using coordinators only: ${result.join(', ')} (from ${deviceIds.length} selected)`);
    }
    return result.length > 0 ? result : deviceIds;
  }

  private async getZoneGroupState(ip: string): Promise<string | null> {
    const serviceType = 'urn:schemas-upnp-org:service:ZoneGroupTopology:1';
    const envelope = [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">',
      '<s:Body>',
      `<u:GetZoneGroupState xmlns:u="${serviceType}">`,
      '</u:GetZoneGroupState>',
      '</s:Body>',
      '</s:Envelope>'
    ].join('');

    return new Promise((resolve) => {
      const options: http.RequestOptions = {
        hostname: ip,
        port: 1400,
        path: '/ZoneGroupTopology/Control',
        method: 'POST',
        headers: {
          'Content-Type': 'text/xml; charset="utf-8"',
          'SOAPAction': `"${serviceType}#GetZoneGroupState"`,
          'Content-Length': Buffer.byteLength(envelope)
        }
      };

      const req = http.request(options, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            const m = data.match(/<ZoneGroupState>([\s\S]*?)<\/ZoneGroupState>/);
            let xml = m ? m[1] : null;
            if (xml && xml.includes('&lt;')) {
              xml = xml.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
            }
            resolve(xml);
          } else {
            resolve(null);
          }
        });
      });
      req.on('error', () => resolve(null));
      req.setTimeout(5000, () => {
        req.destroy();
        resolve(null);
      });
      req.write(envelope);
      req.end();
    });
  }

  private readonly URI_FORMATS: Array<(url: string) => string> = [
    (url) => {
      const stripped = url.replace(/^https?:\/\//, '');
      return `x-rincon-mp3radio://${stripped}`;
    },
    (url) => `x-rincon-mp3radio://${url}`,
    (url) => url
  ];

  async play(): Promise<void> {
    if (!this.streamUrl) return;
    const metaOrder: boolean[] = [true, false];
    for (const [, info] of this.connectedDevices) {
      let lastError: Error | null = null;
      let success = false;
      for (const useMeta of metaOrder) {
        for (let i = 0; i < this.URI_FORMATS.length; i++) {
          const uri = this.URI_FORMATS[i](this.streamUrl);
          try {
            sonosLog(`SetAVTransportURI to ${info.ip} uriFormat=${i + 1} meta=${useMeta} uri=${uri}`);
            try {
              await this.soapRequest(info.ip, 'AVTransport', 'Stop', '<InstanceID>0</InstanceID>');
            } catch {
              // Ignore Stop errors (e.g. already stopped)
            }
            await this.delay(300);
            await this.setAVTransportURI(info.ip, uri, useMeta);
            await this.waitForTransportReady(info.ip);
            const mediaInfo = await this.getMediaInfo(info.ip);
            if (mediaInfo) sonosLog(`GetMediaInfo: CurrentURI=${mediaInfo.uri} NrTracks=${mediaInfo.nrTracks} MediaDuration=${mediaInfo.mediaDuration}`);
            const playBody = '<InstanceID>0</InstanceID><Speed>1</Speed>';
            let playSucceeded = false;
            for (let playAttempt = 0; playAttempt < 4; playAttempt++) {
              await this.delay(playAttempt === 0 ? 12000 : 3000);
              try {
                await this.soapRequest(info.ip, 'AVTransport', 'Play', playBody);
                const playing = await this.pollUntilPlaying(info.ip, 5);
                if (playing) {
                  playSucceeded = true;
                  sonosLog(`Play succeeded for ${info.ip} with uriFormat=${i + 1}`);
                  break;
                }
                if (playAttempt < 3) sonosLog(`Play sent but not PLAYING, retrying...`);
              } catch (playErr) {
                if (playAttempt < 3) {
                  sonosLog(`Play attempt ${playAttempt + 1} failed, retrying in 3s...`);
                } else {
                  throw playErr;
                }
              }
            }
            if (!playSucceeded) throw new Error('Play did not start after 4 attempts');
            success = true;
            break;
          } catch (err) {
            lastError = err instanceof Error ? err : new Error(String(err));
            sonosLog(`SetAVTransportURI/Play failed for ${info.ip}, trying next`);
          }
        }
        if (success) break;
      }
      if (!success) {
        sonosLog(`Trying AddURIToQueue fallback for ${info.ip}`);
        const queueSuccess = await this.tryAddURIToQueuePlay(info.ip);
        if (queueSuccess) return;
        if (lastError) throw lastError;
      }
    }
  }

  private async tryAddURIToQueuePlay(ip: string): Promise<boolean> {
    const uri = this.URI_FORMATS[0](this.streamUrl!);
    const metadata = this.buildStreamMetadata();
    const addBody = [
      '<InstanceID>0</InstanceID>',
      `<EnqueuedURI>${this.escapeXml(uri)}</EnqueuedURI>`,
      `<EnqueuedURIMetaData>${this.escapeXml(metadata)}</EnqueuedURIMetaData>`,
      '<DesiredFirstTrackNumberEnqueued>1</DesiredFirstTrackNumberEnqueued>',
      '<EnqueueAsNext>0</EnqueueAsNext>'
    ].join('');
    try {
      await this.soapRequest(ip, 'AVTransport', 'Stop', '<InstanceID>0</InstanceID>');
      await this.delay(300);
      try {
        await this.soapRequest(ip, 'AVTransport', 'RemoveAllTracksFromQueue', '<InstanceID>0</InstanceID>');
      } catch {
        // Ignore if not supported
      }
      await this.soapRequest(ip, 'AVTransport', 'AddURIToQueue', addBody);
      await this.delay(3000);
      await this.soapRequest(ip, 'AVTransport', 'Play', '<InstanceID>0</InstanceID><Speed>1</Speed>');
      sonosLog(`AddURIToQueue+Play succeeded for ${ip}`);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Poll GetTransportInfo until state is PLAYING. Returns true if PLAYING within maxAttempts.
   */
  private async pollUntilPlaying(ip: string, maxAttempts: number): Promise<boolean> {
    for (let n = 0; n < maxAttempts; n++) {
      const state = await this.getTransportState(ip);
      if (state === 'PLAYING') return true;
      await this.delay(500);
    }
    return false;
  }

  /**
   * Poll GetTransportInfo until state is STOPPED or PAUSED_PLAYBACK (Play allowed).
   * Sonos returns 402 if Play is called while TRANSITIONING.
   */
  private async waitForTransportReady(ip: string): Promise<void> {
    const maxAttempts = 30;
    const intervalMs = 500;
    for (let n = 0; n < maxAttempts; n++) {
      const state = await this.getTransportState(ip);
      if (state === 'STOPPED' || state === 'PAUSED_PLAYBACK' || state === 'PLAYING') {
        if (n > 0) sonosLog(`Transport ready after ${n * intervalMs}ms (state=${state})`);
        return;
      }
      await this.delay(intervalMs);
    }
    return;
  }

  private async getTransportState(ip: string): Promise<string | null> {
    const body = '<InstanceID>0</InstanceID>';
    const envelope = [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">',
      '<s:Body>',
      '<u:GetTransportInfo xmlns:u="urn:schemas-upnp-org:service:AVTransport:1">',
      body,
      '</u:GetTransportInfo>',
      '</s:Body>',
      '</s:Envelope>'
    ].join('');

    return new Promise((resolve) => {
      const options: http.RequestOptions = {
        hostname: ip,
        port: 1400,
        path: '/MediaRenderer/AVTransport/Control',
        method: 'POST',
        headers: {
          'Content-Type': 'text/xml; charset="utf-8"',
          'SOAPAction': '"urn:schemas-upnp-org:service:AVTransport:1#GetTransportInfo"',
          'Content-Length': Buffer.byteLength(envelope)
        }
      };

      const req = http.request(options, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            const m = data.match(/<CurrentTransportState>([^<]+)<\/CurrentTransportState>/);
            resolve(m ? m[1].trim() : null);
          } else {
            resolve(null);
          }
        });
      });
      req.on('error', () => resolve(null));
      req.setTimeout(3000, () => {
        req.destroy();
        resolve(null);
      });
      req.write(envelope);
      req.end();
    });
  }

  private async getMediaInfo(ip: string): Promise<{ uri: string; nrTracks: string; mediaDuration: string } | null> {
    const body = '<InstanceID>0</InstanceID>';
    const envelope = [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">',
      '<s:Body>',
      '<u:GetMediaInfo xmlns:u="urn:schemas-upnp-org:service:AVTransport:1">',
      body,
      '</u:GetMediaInfo>',
      '</s:Body>',
      '</s:Envelope>'
    ].join('');

    return new Promise((resolve) => {
      const options: http.RequestOptions = {
        hostname: ip,
        port: 1400,
        path: '/MediaRenderer/AVTransport/Control',
        method: 'POST',
        headers: {
          'Content-Type': 'text/xml; charset="utf-8"',
          'SOAPAction': '"urn:schemas-upnp-org:service:AVTransport:1#GetMediaInfo"',
          'Content-Length': Buffer.byteLength(envelope)
        }
      };

      const req = http.request(options, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            const uri = (data.match(/<CurrentURI>([^<]*)<\/CurrentURI>/) || [])[1] || '';
            const nrTracks = (data.match(/<NrTracks>([^<]*)<\/NrTracks>/) || [])[1] || '';
            const mediaDuration = (data.match(/<MediaDuration>([^<]*)<\/MediaDuration>/) || [])[1] || '';
            resolve({ uri, nrTracks, mediaDuration });
          } else {
            resolve(null);
          }
        });
      });
      req.on('error', () => resolve(null));
      req.setTimeout(3000, () => {
        req.destroy();
        resolve(null);
      });
      req.write(envelope);
      req.end();
    });
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async pause(): Promise<void> {
    for (const [, info] of this.connectedDevices) {
      await this.soapRequest(info.ip, 'AVTransport', 'Pause', '<InstanceID>0</InstanceID>');
    }
  }

  async disconnect(): Promise<void> {
    for (const [, info] of this.connectedDevices) {
      try {
        await this.soapRequest(info.ip, 'AVTransport', 'Stop', '<InstanceID>0</InstanceID>');
      } catch {
        // Ignore errors on disconnect
      }
    }
    this.connectedDevices.clear();
    this.streamUrl = null;
  }

  private buildStreamMetadata(): string {
    return [
      '<DIDL-Lite xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/">',
      '<item id="-1" restricted="true">',
      '<dc:title>Browser to Sonos</dc:title>',
      '<upnp:class>object.item.audioItem.audioBroadcast</upnp:class>',
      '</item>',
      '</DIDL-Lite>'
    ].join('');
  }

  private async setAVTransportURI(ip: string, uri: string, useMetadata = true): Promise<void> {
    const metadata = useMetadata ? this.buildStreamMetadata() : '';
    const body = [
      '<InstanceID>0</InstanceID>',
      `<CurrentURI>${this.escapeXml(uri)}</CurrentURI>`,
      `<CurrentURIMetaData>${this.escapeXml(metadata)}</CurrentURIMetaData>`
    ].join('');
    await this.soapRequest(ip, 'AVTransport', 'SetAVTransportURI', body);
  }

  private escapeXml(str: string): string {
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  private async soapRequest(
    ip: string,
    service: string,
    action: string,
    body: string
  ): Promise<void> {
    const controlPath = service === 'AVTransport'
      ? '/MediaRenderer/AVTransport/Control'
      : '/MediaRenderer/RenderingControl/Control';
    const serviceType = service === 'AVTransport'
      ? 'urn:schemas-upnp-org:service:AVTransport:1'
      : 'urn:schemas-upnp-org:service:RenderingControl:1';

    const envelope = [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">',
      '<s:Body>',
      `<u:${action} xmlns:u="${serviceType}">`,
      body,
      `</u:${action}>`,
      '</s:Body>',
      '</s:Envelope>'
    ].join('');

    return new Promise((resolve, reject) => {
      const options: http.RequestOptions = {
        hostname: ip,
        port: 1400,
        path: controlPath,
        method: 'POST',
        headers: {
          'Content-Type': 'text/xml; charset="utf-8"',
          'SOAPAction': `"${serviceType}#${action}"`,
          'Content-Length': Buffer.byteLength(envelope)
        }
      };

      const req = http.request(options, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            resolve();
          } else {
            const msg = `SOAP ${action} failed: ${res.statusCode} - ${data}`;
            sonosError(msg);
            reject(new Error(msg));
          }
        });
      });

      req.on('error', (err) => {
        sonosError(`SOAP ${action} to ${ip} failed: ${err.message}`);
        reject(err);
      });
      req.setTimeout(10000, () => {
        req.destroy();
        reject(new Error(`SOAP ${action} timed out`));
      });
      req.write(envelope);
      req.end();
    });
  }
}
