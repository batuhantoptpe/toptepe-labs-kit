#!/bin/sh
# Build the notch light next to this script and check its state logic. Installs nothing.
set -eu
cd "$(dirname "$0")"
# The plist inside the program is what macOS shows when it asks for the Automation permission.
# A new build is a new program to macOS: it asks once more on the next click.
swiftc -O -warnings-as-errors -o notch notch.swift -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker notch-info.plist
codesign --force --sign - --identifier com.toptepe.labs.notch notch
./notch --self-check
