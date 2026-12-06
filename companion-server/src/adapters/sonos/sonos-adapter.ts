import * as dgram from 'dgram';
import * as http from 'http';
import { Device } from '../../types';
import { DeviceAdapter } from '../types';
import { sonosLog, sonosError } from '../../debug-logger';

const SSDP_MULTICAST = '239.255.255.250';
const SSDP_PORT = 1900;
const SONOS_SEARCH_TARGET = 'urn:schemas-upnp-org:device:ZonePlayer:1';
const SONOS_PORT = 1400;
const DISCOVERY_WINDOW_MS = 5000;
const MAX_DISCOVERED_DEVICES = 32;

/**
 * Wall-clock limit for one speaker HTTP exchange (connect, request, full response).
 * A Sonos player on the LAN answers in well under this; anything slower is treated
 * as not answering, and the operation fails instead of being retried.
 */
const SPEAKER_TIMEOUT_MS = 1500;
const MAX_SPEAKER_RESPONSE_BYTES = 1024 * 1024;
const PLAY_ATTEMPTS = 2;
const PLAY_RETRY_DELAY_MS = 1000;
const PLAYING_POLL_ATTEMPTS = 5;
const TRANSPORT_READY_POLL_ATTEMPTS = 10;
const POLL_INTERVAL_MS = 500;

const AV_TRANSPORT_PATH = '/MediaRenderer/AVTransport/Control';
const AV_TRANSPORT_SERVICE = 'urn:schemas-upnp-org:service:AVTransport:1';
const RENDERING_CONTROL_PATH = '/MediaRenderer/RenderingControl/Control';
const RENDERING_CONTROL_SERVICE = 'urn:schemas-upnp-org:service:RenderingControl:1';

// No keep-alive: idle pooled sockets to a speaker would outlive the operation that opened them.
const speakerAgent = new http.Agent({ keepAlive: false });

interface SonosDeviceInfo {
  ip: string;
  room?: string;
}

interface SpeakerResponse {
  statusCode: number;
  body: string;
}

/** The speaker answered, but with a non-2xx status (UPnP fault such as 402 or 1023). */
class SoapFaultError extends Error {}

/** The speaker did not answer within SPEAKER_TIMEOUT_MS. */
class SpeakerTimeoutError extends Error {}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('Operation aborted');
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortReason(signal as AbortSignal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function buildEnvelope(serviceType: string, action: string, body: string): string {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">',
    '<s:Body>',
    `<u:${action} xmlns:u="${serviceType}">`,
    body,
    `</u:${action}>`,
    '</s:Body>',
    '</s:Envelope>'
  ].join('');
}

export class SonosAdapter implements DeviceAdapter {
  readonly type = 'sonos';
  private connectedDevices: Map<string, SonosDeviceInfo> = new Map();
  private streamUrl: string | null = null;
  private discoveryInFlight: Promise<Device[]> | null = null;

  /** Concurrent callers share one SSDP search instead of each opening its own socket. */
  discover(): Promise<Device[]> {
    if (!this.discoveryInFlight) {
      this.discoveryInFlight = this.runDiscovery().finally(() => {
        this.discoveryInFlight = null;
      });
    }
    return this.discoveryInFlight;
  }

  private runDiscovery(): Promise<Device[]> {
    return new Promise((resolve) => {
      const client = dgram.createSocket('udp4');
      const devices: Map<string, Device> = new Map();
      const seen: Set<string> = new Set();
      const timeout = setTimeout(() => {
        client.close();
        resolve(Array.from(devices.values()));
      }, DISCOVERY_WINDOW_MS);

      const searchMessage = [
        'M-SEARCH * HTTP/1.1',
        `HOST: ${SSDP_MULTICAST}:${SSDP_PORT}`,
        'MAN: "ssdp:discover"',
        'MX: 1',
        `ST: ${SONOS_SEARCH_TARGET}`,
        '',
        ''
      ].join('\r\n');

      client.on('message', async (msg) => {
        const str = msg.toString();
        const locationMatch = str.match(/LOCATION:\s*(.+)/i);
        if (!locationMatch) return;
        const location = locationMatch[1].trim();
        const url = new URL(location);
        const ip = url.hostname;
        const key = `${ip}:${url.port || SONOS_PORT}`;
        if (seen.has(key) || seen.size >= MAX_DISCOVERED_DEVICES) return;
        seen.add(key);

        try {
          const room = await this.fetchRoomName(ip);
          devices.set(key, {
            id: key,
            type: 'sonos',
            name: room || `Sonos ${ip}`,
            ip,
            room: room || undefined
          });
        } catch {
          devices.set(key, {
            id: key,
            type: 'sonos',
            name: `Sonos ${ip}`,
            ip
          });
        }
      });

      client.bind(() => {
        client.setBroadcast(true);
        client.setMulticastTTL(4);
        client.send(searchMessage, 0, searchMessage.length, SSDP_PORT, SSDP_MULTICAST);
      });
    });
  }

  /**
   * One HTTP exchange with a speaker. Rejects with SpeakerTimeoutError when the whole
   * exchange exceeds SPEAKER_TIMEOUT_MS, or with the signal's reason once it aborts;
   * the socket is destroyed in every case.
   */
  private speakerRequest(
    ip: string,
    method: 'GET' | 'POST',
    path: string,
    headers: http.OutgoingHttpHeaders,
    payload: string,
    signal?: AbortSignal
  ): Promise<SpeakerResponse> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(abortReason(signal));
        return;
      }
      let settled = false;
      const onAbort = () => finish(abortReason(signal as AbortSignal));
      const finish = (err: Error | null, response?: SpeakerResponse) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        req.destroy();
        if (err) reject(err);
        else resolve(response as SpeakerResponse);
      };

      const req = http.request(
        {
          hostname: ip,
          port: SONOS_PORT,
          path,
          method,
          agent: speakerAgent,
          headers: { ...headers, Connection: 'close' }
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_SPEAKER_RESPONSE_BYTES) {
              finish(new Error(`Response from ${ip} exceeded ${MAX_SPEAKER_RESPONSE_BYTES} bytes`));
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            finish(null, { statusCode: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') });
          });
          res.on('error', (err) => finish(err));
        }
      );
      const timer = setTimeout(() => {
        finish(new SpeakerTimeoutError(`${method} ${path} to ${ip} got no answer within ${SPEAKER_TIMEOUT_MS}ms`));
      }, SPEAKER_TIMEOUT_MS);
      signal?.addEventListener('abort', onAbort, { once: true });
      req.on('error', (err) => finish(err));
      req.end(payload);
    });
  }

  /** SOAP call that resolves with the response body on 2xx and rejects with SoapFaultError otherwise. */
  private async soapCall(
    ip: string,
    controlPath: string,
    serviceType: string,
    action: string,
    body: string,
    signal?: AbortSignal
  ): Promise<string> {
    const envelope = buildEnvelope(serviceType, action, body);
    const res = await this.speakerRequest(
      ip,
      'POST',
      controlPath,
      {
        'Content-Type': 'text/xml; charset="utf-8"',
        'SOAPAction': `"${serviceType}#${action}"`,
        'Content-Length': Buffer.byteLength(envelope)
      },
      envelope,
      signal
    );
    if (res.statusCode >= 200 && res.statusCode < 300) return res.body;
    throw new SoapFaultError(`SOAP ${action} failed: ${res.statusCode} - ${res.body}`);
  }

  private async fetchRoomName(ip: string): Promise<string | null> {
    const fromSoap = await this.getZoneNameViaSoap(ip);
    if (fromSoap) return fromSoap;
    return this.fetchRoomNameFromStatus(ip);
  }

  private async getZoneNameViaSoap(ip: string): Promise<string | null> {
    try {
      const data = await this.soapCall(
        ip,
        '/DeviceProperties/Control',
        'urn:schemas-upnp-org:service:DeviceProperties:1',
        'GetZoneAttributes',
        ''
      );
      const match = data.match(/<CurrentZoneName>([^<]*)<\/CurrentZoneName>/);
      return match ? match[1].trim() || null : null;
    } catch {
      return null;
    }
  }

  private async fetchRoomNameFromStatus(ip: string): Promise<string | null> {
    try {
      const res = await this.speakerRequest(ip, 'GET', '/status/info', {}, '');
      const info = JSON.parse(res.body);
      return info.roomName || info.playerName || info.zoneName || null;
    } catch {
      return null;
    }
  }

  async connect(streamUrl: string, deviceIds: string[], signal?: AbortSignal): Promise<void> {
    this.streamUrl = streamUrl;
    this.connectedDevices.clear();
    const coordinatorIds = await this.filterToCoordinators(deviceIds, signal);
    for (const id of coordinatorIds) {
      const [ip] = id.split(':');
      this.connectedDevices.set(id, { ip });
    }
  }

  /**
   * Get ZoneGroupState and return only coordinator IDs. Sending SetAVTransportURI
   * to a satellite (non-coordinator) in a group causes error 1023.
   */
  private async filterToCoordinators(deviceIds: string[], signal?: AbortSignal): Promise<string[]> {
    if (deviceIds.length === 0) return [];
    const firstIp = deviceIds[0].split(':')[0];
    const xml = await this.getZoneGroupState(firstIp, signal);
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
      const coordId = `${coordIp}:${SONOS_PORT}`;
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

  private async getZoneGroupState(ip: string, signal?: AbortSignal): Promise<string | null> {
    let data: string;
    try {
      data = await this.soapCall(
        ip,
        '/ZoneGroupTopology/Control',
        'urn:schemas-upnp-org:service:ZoneGroupTopology:1',
        'GetZoneGroupState',
        '',
        signal
      );
    } catch (err) {
      if (err instanceof SoapFaultError) return null;
      throw err;
    }
    const m = data.match(/<ZoneGroupState>([\s\S]*?)<\/ZoneGroupState>/);
    let xml = m ? m[1] : null;
    if (xml && xml.includes('&lt;')) {
      xml = xml.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
    }
    return xml;
  }

  private readonly URI_FORMATS: Array<(url: string) => string> = [
    (url) => {
      const stripped = url.replace(/^https?:\/\//, '');
      return `x-rincon-mp3radio://${stripped}`;
    },
    (url) => `x-rincon-mp3radio://${url}`,
    (url) => url
  ];

  async play(signal?: AbortSignal): Promise<void> {
    const streamUrl = this.streamUrl;
    if (!streamUrl) return;
    for (const [, info] of this.connectedDevices) {
      await this.startDevice(info.ip, streamUrl, signal);
    }
  }

  /**
   * Try each URI format until the speaker reports PLAYING. Only SOAP faults (the speaker
   * answered but refused) move on to the next format; a speaker that does not answer,
   * or an aborted signal, fails the whole start immediately.
   */
  private async startDevice(ip: string, streamUrl: string, signal?: AbortSignal): Promise<void> {
    const metaOrder: boolean[] = [true, false];
    let lastError: Error | null = null;
    for (const useMeta of metaOrder) {
      for (let i = 0; i < this.URI_FORMATS.length; i++) {
        const uri = this.URI_FORMATS[i](streamUrl);
        try {
          sonosLog(`SetAVTransportURI to ${ip} uriFormat=${i + 1} meta=${useMeta} uri=${uri}`);
          await this.stopIgnoringFault(ip, signal);
          await delay(300, signal);
          await this.setAVTransportURI(ip, uri, useMeta, signal);
          await this.waitForTransportReady(ip, signal);
          const mediaInfo = await this.getMediaInfo(ip, signal);
          if (mediaInfo) sonosLog(`GetMediaInfo: CurrentURI=${mediaInfo.uri} NrTracks=${mediaInfo.nrTracks} MediaDuration=${mediaInfo.mediaDuration}`);
          if (await this.playUntilPlaying(ip, signal)) {
            sonosLog(`Play succeeded for ${ip} with uriFormat=${i + 1}`);
            return;
          }
          lastError = new Error(`Play did not start after ${PLAY_ATTEMPTS} attempts`);
        } catch (err) {
          if (!(err instanceof SoapFaultError)) throw err;
          lastError = err;
        }
        sonosLog(`SetAVTransportURI/Play failed for ${ip}, trying next`);
      }
    }
    sonosLog(`Trying AddURIToQueue fallback for ${ip}`);
    if (await this.tryAddURIToQueuePlay(ip, streamUrl, signal)) return;
    throw lastError ?? new Error(`Play did not start on ${ip}`);
  }

  private async playUntilPlaying(ip: string, signal?: AbortSignal): Promise<boolean> {
    const playBody = '<InstanceID>0</InstanceID><Speed>1</Speed>';
    for (let playAttempt = 0; playAttempt < PLAY_ATTEMPTS; playAttempt++) {
      if (playAttempt > 0) await delay(PLAY_RETRY_DELAY_MS, signal);
      try {
        await this.soapRequest(ip, 'AVTransport', 'Play', playBody, signal);
      } catch (err) {
        if (!(err instanceof SoapFaultError) || playAttempt === PLAY_ATTEMPTS - 1) throw err;
        sonosLog(`Play attempt ${playAttempt + 1} failed, retrying in ${PLAY_RETRY_DELAY_MS}ms...`);
        continue;
      }
      if (await this.pollUntilPlaying(ip, PLAYING_POLL_ATTEMPTS, signal)) return true;
      if (playAttempt < PLAY_ATTEMPTS - 1) sonosLog(`Play sent but not PLAYING, retrying...`);
    }
    return false;
  }

  private async stopIgnoringFault(ip: string, signal?: AbortSignal): Promise<void> {
    try {
      await this.soapRequest(ip, 'AVTransport', 'Stop', '<InstanceID>0</InstanceID>', signal);
    } catch (err) {
      // A fault here usually means the transport is already stopped.
      if (!(err instanceof SoapFaultError)) throw err;
    }
  }

  private async tryAddURIToQueuePlay(ip: string, streamUrl: string, signal?: AbortSignal): Promise<boolean> {
    const uri = this.URI_FORMATS[0](streamUrl);
    const metadata = this.buildStreamMetadata();
    const addBody = [
      '<InstanceID>0</InstanceID>',
      `<EnqueuedURI>${this.escapeXml(uri)}</EnqueuedURI>`,
      `<EnqueuedURIMetaData>${this.escapeXml(metadata)}</EnqueuedURIMetaData>`,
      '<DesiredFirstTrackNumberEnqueued>1</DesiredFirstTrackNumberEnqueued>',
      '<EnqueueAsNext>0</EnqueueAsNext>'
    ].join('');
    try {
      await this.soapRequest(ip, 'AVTransport', 'Stop', '<InstanceID>0</InstanceID>', signal);
      await delay(300, signal);
      try {
        await this.soapRequest(ip, 'AVTransport', 'RemoveAllTracksFromQueue', '<InstanceID>0</InstanceID>', signal);
      } catch (err) {
        // Ignore if not supported
        if (!(err instanceof SoapFaultError)) throw err;
      }
      await this.soapRequest(ip, 'AVTransport', 'AddURIToQueue', addBody, signal);
      await delay(PLAY_RETRY_DELAY_MS, signal);
      await this.soapRequest(ip, 'AVTransport', 'Play', '<InstanceID>0</InstanceID><Speed>1</Speed>', signal);
      sonosLog(`AddURIToQueue+Play succeeded for ${ip}`);
      return true;
    } catch (err) {
      if (!(err instanceof SoapFaultError)) throw err;
      return false;
    }
  }

  /**
   * Poll GetTransportInfo until state is PLAYING. Returns true if PLAYING within maxAttempts.
   */
  private async pollUntilPlaying(ip: string, maxAttempts: number, signal?: AbortSignal): Promise<boolean> {
    for (let n = 0; n < maxAttempts; n++) {
      const state = await this.getTransportState(ip, signal);
      if (state === 'PLAYING') return true;
      await delay(POLL_INTERVAL_MS, signal);
    }
    return false;
  }

  /**
   * Poll GetTransportInfo until state is STOPPED or PAUSED_PLAYBACK (Play allowed).
   * Sonos returns 402 if Play is called while TRANSITIONING.
   */
  private async waitForTransportReady(ip: string, signal?: AbortSignal): Promise<void> {
    for (let n = 0; n < TRANSPORT_READY_POLL_ATTEMPTS; n++) {
      const state = await this.getTransportState(ip, signal);
      if (state === 'STOPPED' || state === 'PAUSED_PLAYBACK' || state === 'PLAYING') {
        if (n > 0) sonosLog(`Transport ready after ${n * POLL_INTERVAL_MS}ms (state=${state})`);
        return;
      }
      await delay(POLL_INTERVAL_MS, signal);
    }
  }

  private async getTransportState(ip: string, signal?: AbortSignal): Promise<string | null> {
    let data: string;
    try {
      data = await this.soapCall(ip, AV_TRANSPORT_PATH, AV_TRANSPORT_SERVICE, 'GetTransportInfo', '<InstanceID>0</InstanceID>', signal);
    } catch (err) {
      if (err instanceof SoapFaultError) return null;
      throw err;
    }
    const m = data.match(/<CurrentTransportState>([^<]+)<\/CurrentTransportState>/);
    return m ? m[1].trim() : null;
  }

  private async getMediaInfo(ip: string, signal?: AbortSignal): Promise<{ uri: string; nrTracks: string; mediaDuration: string } | null> {
    let data: string;
    try {
      data = await this.soapCall(ip, AV_TRANSPORT_PATH, AV_TRANSPORT_SERVICE, 'GetMediaInfo', '<InstanceID>0</InstanceID>', signal);
    } catch (err) {
      if (err instanceof SoapFaultError) return null;
      throw err;
    }
    const uri = (data.match(/<CurrentURI>([^<]*)<\/CurrentURI>/) || [])[1] || '';
    const nrTracks = (data.match(/<NrTracks>([^<]*)<\/NrTracks>/) || [])[1] || '';
    const mediaDuration = (data.match(/<MediaDuration>([^<]*)<\/MediaDuration>/) || [])[1] || '';
    return { uri, nrTracks, mediaDuration };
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

  private async setAVTransportURI(ip: string, uri: string, useMetadata: boolean, signal?: AbortSignal): Promise<void> {
    const metadata = useMetadata ? this.buildStreamMetadata() : '';
    const body = [
      '<InstanceID>0</InstanceID>',
      `<CurrentURI>${this.escapeXml(uri)}</CurrentURI>`,
      `<CurrentURIMetaData>${this.escapeXml(metadata)}</CurrentURIMetaData>`
    ].join('');
    await this.soapRequest(ip, 'AVTransport', 'SetAVTransportURI', body, signal);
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
    body: string,
    signal?: AbortSignal
  ): Promise<void> {
    const controlPath = service === 'AVTransport' ? AV_TRANSPORT_PATH : RENDERING_CONTROL_PATH;
    const serviceType = service === 'AVTransport' ? AV_TRANSPORT_SERVICE : RENDERING_CONTROL_SERVICE;
    try {
      await this.soapCall(ip, controlPath, serviceType, action, body, signal);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof SoapFaultError) sonosError(msg);
      else sonosError(`SOAP ${action} to ${ip} failed: ${msg}`);
      throw err;
    }
  }
}
