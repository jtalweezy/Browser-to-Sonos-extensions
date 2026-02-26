import { Device } from '../types';

export interface DeviceAdapter {
  readonly type: string;
  discover(): Promise<Device[]>;
  connect(streamUrl: string, deviceIds: string[]): Promise<void>;
  play(): Promise<void>;
  pause(): Promise<void>;
  disconnect(): Promise<void>;
}
