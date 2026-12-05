import { SonosAdapter } from '../adapters/sonos/sonos-adapter';

/**
 * Child process for the SSDP parse tests. It must not install an
 * unhandledRejection handler: the product process does not have one, and
 * the test has to observe the real default Node behavior.
 */
async function main(): Promise<void> {
  const adapter = new SonosAdapter();
  const devices = await adapter.discover();
  process.stdout.write('DISCOVER_OK ' + JSON.stringify(devices) + '\n');
}

main().then(() => {
  process.exit(0);
}).catch((err: unknown) => {
  process.stderr.write('DISCOVER_ERR ' + String(err) + '\n');
  process.exit(2);
});
