#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: Apache-2.0

# Tests pick.py's choice of simulator against sample `xcrun simctl list devices
# available -j` output, so a change to the picker fails here instead of on a
# macOS runner. Needs only python3, so it runs anywhere in under a second.
set -u -o pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
UNDER_TEST="$SCRIPT_DIR/pick.py"

failures=0

# A runner with iPhone 17 Pro on iOS 26.0 and 26.1, other iPhones, an iPad and
# a watchOS runtime that the picker must skip.
LIST_WITH_PREFERRED='{"devices": {
  "com.apple.CoreSimulator.SimRuntime.iOS-26-0": [
    {"name": "iPhone 17 Pro", "udid": "AAAA-260-17PRO", "isAvailable": true, "state": "Shutdown"},
    {"name": "iPhone 17", "udid": "AAAA-260-17", "isAvailable": true, "state": "Shutdown"}
  ],
  "com.apple.CoreSimulator.SimRuntime.iOS-26-1": [
    {"name": "iPad Pro 13-inch (M5)", "udid": "AAAA-261-IPAD", "isAvailable": true, "state": "Shutdown"},
    {"name": "iPhone 17 Pro", "udid": "AAAA-261-17PRO", "isAvailable": true, "state": "Shutdown"},
    {"name": "iPhone Air", "udid": "AAAA-261-AIR", "isAvailable": true, "state": "Shutdown"}
  ],
  "com.apple.CoreSimulator.SimRuntime.watchOS-26-1": [
    {"name": "Apple Watch Series 11 (46mm)", "udid": "AAAA-W", "isAvailable": true, "state": "Shutdown"}
  ]
}}'

# A runner without iPhone 17 Pro. iOS 18.10 is newer than 18.6, which only a
# numeric comparison gets right (as text, "18-10" sorts before "18-6").
LIST_WITHOUT_PREFERRED='{"devices": {
  "com.apple.CoreSimulator.SimRuntime.iOS-18-10": [
    {"name": "iPhone 16", "udid": "BBBB-1810-16", "isAvailable": true, "state": "Shutdown"}
  ],
  "com.apple.CoreSimulator.SimRuntime.iOS-18-6": [
    {"name": "iPhone 16 Pro", "udid": "BBBB-186-16PRO", "isAvailable": true, "state": "Shutdown"},
    {"name": "iPhone 16e", "udid": "BBBB-186-16E", "isAvailable": true, "state": "Shutdown"}
  ]
}}'

LIST_NO_IPHONE='{"devices": {
  "com.apple.CoreSimulator.SimRuntime.iOS-26-1": [
    {"name": "iPad Air 11-inch (M3)", "udid": "CCCC-IPAD", "isAvailable": true, "state": "Shutdown"}
  ],
  "com.apple.CoreSimulator.SimRuntime.watchOS-26-1": []
}}'

# expect_pick <case> <preferred> <list> <expected output>
expect_pick() {
    local got status
    got="$(PREFERRED_SIMULATOR="$2" python3 "$UNDER_TEST" <<< "$3")"
    status=$?
    if [ "$status" -eq 0 ] && [ "$got" = "$4" ]; then
        echo "ok: $1"
    else
        echo "FAIL: $1: expected '$4' (exit 0), got '$got' (exit $status)"
        failures=$((failures + 1))
    fi
}

TAB=$'\t'

expect_pick "preferred device on the newest runtime that has it" "iPhone 17 Pro" \
    "$LIST_WITH_PREFERRED" "AAAA-261-17PRO${TAB}iPhone 17 Pro${TAB}iOS 26.1"
expect_pick "another preferred name is honored" "iPhone 17" \
    "$LIST_WITH_PREFERRED" "AAAA-260-17${TAB}iPhone 17${TAB}iOS 26.0"
expect_pick "preferred missing: an iPhone on the newest runtime, compared as numbers" "iPhone 17 Pro" \
    "$LIST_WITHOUT_PREFERRED" "BBBB-1810-16${TAB}iPhone 16${TAB}iOS 18.10"

if PREFERRED_SIMULATOR="iPhone 17 Pro" python3 "$UNDER_TEST" <<< "$LIST_NO_IPHONE" > /dev/null; then
    echo "FAIL: no iPhone on the runner: expected a non-zero exit"
    failures=$((failures + 1))
else
    echo "ok: no iPhone on the runner exits non-zero"
fi

if [ "$failures" -ne 0 ]; then
    echo "$failures picker test(s) failed"
    exit 1
fi
echo "all picker tests passed"
