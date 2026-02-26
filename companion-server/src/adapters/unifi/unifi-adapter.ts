import { Device } from '../../types';
import { DeviceAdapter } from '../types';

/**
 * UniFi Play adapter scaffold.
 * UniFi Play (PowerAmp) supports AirPlay. Full implementation requires:
 * - Discovering AirPlay receivers (mDNS/Bonjour)
 * - Sending audio via AirPlay protocol (node library or external tool)
 * - Documented limitations: AirPlay 2 vs AirPlay 1, sync
 */
export class UnifiAdapter implements DeviceAdapter {
  readonly type = 'unifi';
  private connectedDeviceIds: string[] = [];

  async discover(): Promise<Device[]> {
    // TODO: Implement AirPlay receiver discovery via mDNS
    // UniFi Play devices advertise as AirPlay targets
    return [];
  }

  async connect(streamUrl: string, deviceIds: string[]): Promise<void> {
    this.connectedDeviceIds = deviceIds;
    // TODO: Start AirPlay sender, stream to each device
    // Options: node-airplay2, forked-daapd, or spawn external AirPlay sender
  }

  async play(): Promise<void> {
    // TODO: Resume AirPlay stream
  }

  async pause(): Promise<void> {
    // TODO: Pause AirPlay stream
  }

  async disconnect(): Promise<void> {
    this.connectedDeviceIds = [];
    // TODO: Stop AirPlay sender
  }
}
