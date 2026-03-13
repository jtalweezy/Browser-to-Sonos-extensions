#!/usr/bin/env python3
"""Verify Sonos can play a stream using SoCo (Python Sonos library).
Run: pip install soco && python scripts/verify-sonos-soco.py
If this works, our Node.js SOAP sequence differs from SoCo. If it fails, Sonos/network is the issue."""

import sys

try:
    import soco
except ImportError:
    print("Install SoCo: pip install soco")
    sys.exit(1)

# Test stream - same as TEST_PUBLIC_STREAM
TEST_URL = "http://vpr.streamguys.net/vpr64.mp3"

def main():
    print("Discovering Sonos devices...")
    devices = list(soco.discover(timeout=5))
    if not devices:
        print("No Sonos devices found. Ensure Sonos is on the same network.")
        sys.exit(1)
    device = devices[0]
    print(f"Using: {device.player_name} at {device.ip_address}")
    print(f"Playing: {TEST_URL}")
    try:
        device.play_uri(TEST_URL)
        print("SUCCESS - SoCo played the stream. Check your Sonos speaker.")
    except Exception as e:
        print(f"FAILED: {e}")
        sys.exit(1)

if __name__ == "__main__":
    main()
