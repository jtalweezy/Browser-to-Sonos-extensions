import * as dgram from 'dgram';
import * as http from 'http';
import { Device } from '../../types';
import { DeviceAdapter } from '../types';

const SSDP_MULTICAST = '239.255.255.250';
const SSDP_PORT = 1900;
const SONOS_SEARCH_TARGET = 'urn:schemas-upnp-org:device:ZonePlayer:1';

interface SonosDeviceInfo {
  ip: string;
  room?: string;
}

export class SonosAdapter implements DeviceAdapter {
  readonly type = 'sonos';
  private connectedDevices: Map<string, SonosDeviceInfo> = new Map();
  private streamUrl: string | null = null;

  async discover(): Promise<Device[]> {
    return new Promise((resolve) => {
      const client = dgram.createSocket('udp4');
      const devices: Map<string, Device> = new Map();
      const timeout = setTimeout(() => {
        client.close();
        resolve(Array.from(devices.values()));
      }, 5000);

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
        const key = `${ip}:${url.port || 1400}`;
        if (devices.has(key)) return;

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

  private async fetchRoomName(ip: string): Promise<string | null> {
    return new Promise((resolve) => {
      const req = http.get(`http://${ip}:1400/status/info`, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          try {
            const info = JSON.parse(data);
            resolve(info.roomName || info.playerName || null);
          } catch {
            resolve(null);
          }
        });
      });
      req.on('error', () => resolve(null));
      req.setTimeout(3000, () => {
        req.destroy();
        resolve(null);
      });
    });
  }

  async connect(streamUrl: string, deviceIds: string[]): Promise<void> {
    this.streamUrl = streamUrl;
    this.connectedDevices.clear();
    for (const id of deviceIds) {
      const [ip] = id.split(':');
      this.connectedDevices.set(id, { ip });
    }
  }

  async play(): Promise<void> {
    if (!this.streamUrl) return;
    const sonosUri = `x-rincon-mp3radio://${this.streamUrl}`;
    for (const [, info] of this.connectedDevices) {
      await this.setAVTransportURI(info.ip, sonosUri);
      await this.soapRequest(info.ip, 'AVTransport', 'Play', '<InstanceID>0</InstanceID>');
    }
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

  private async setAVTransportURI(ip: string, uri: string): Promise<void> {
    const body = [
      '<InstanceID>0</InstanceID>',
      `<CurrentURI>${this.escapeXml(uri)}</CurrentURI>`,
      '<CurrentURIMetaData></CurrentURIMetaData>'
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
            reject(new Error(`SOAP request failed: ${res.statusCode} - ${data}`));
          }
        });
      });

      req.on('error', reject);
      req.write(envelope);
      req.end();
    });
  }
}
