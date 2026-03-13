export interface Device {
  id: string;
  type: 'sonos' | 'unifi';
  name: string;
  ip: string;
  room?: string;
}

export interface StreamStatus {
  active: boolean;
  capturing: boolean;
  streamUrl?: string;
  connectedDevices: Device[];
}
