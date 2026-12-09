# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: Apache-2.0

# Reads `xcrun simctl list devices available -j` on stdin and prints
# "<udid>\t<name>\tiOS <version>" for the simulator to use: PREFERRED_SIMULATOR
# on the newest iOS runtime that has it, else any iPhone on the newest iOS
# runtime that has one. Exits 1 when the runner has no available iPhone.
import json
import os
import re
import sys


def version(runtime):
    m = re.search(r"SimRuntime\.iOS-([0-9-]+)$", runtime)
    return tuple(int(p) for p in m.group(1).split("-")) if m else None


def pick(devices, preferred):
    iphones = []
    for runtime, entries in devices.items():
        v = version(runtime)
        if v is None:
            continue
        for d in entries:
            if d.get("isAvailable", True) and d.get("name", "").startswith("iPhone"):
                iphones.append((v, d["name"], d["udid"]))
    if not iphones:
        return None
    exact = [d for d in iphones if d[1] == preferred]
    # Newest runtime first, then by name so the pick is stable between runs.
    return max(exact or iphones, key=lambda d: (d[0], d[1]))


def main():
    devices = json.load(sys.stdin).get("devices", {})
    best = pick(devices, os.environ.get("PREFERRED_SIMULATOR", ""))
    if best is None:
        sys.exit(1)
    v, name, udid = best
    print(f"{udid}\t{name}\tiOS {'.'.join(str(p) for p in v)}")


if __name__ == "__main__":
    main()
