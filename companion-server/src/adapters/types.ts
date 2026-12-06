import { Device } from '../types';

export interface DeviceAdapter {
  readonly type: string;
  discover(): Promise<Device[]>;
  /** Adapters must stop all device I/O and reject promptly once `signal` aborts. */
  connect(streamUrl: string, deviceIds: string[], signal?: AbortSignal): Promise<void>;
  play(signal?: AbortSignal): Promise<void>;
  pause(): Promise<void>;
  disconnect(): Promise<void>;
}
