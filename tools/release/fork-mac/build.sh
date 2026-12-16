#!/bin/bash
# Builds the unofficial "OpenPencil Fast" DMG for Apple silicon and its checksum into
# target/fork-release. The app is signed ad hoc, so macOS asks for approval on first launch.
# Pass a build number to tell builds of one version apart: "build.sh 2" names it 0.19.0-beta.1.2.
# Publish with a tag that does not start with "v": those start the upstream release workflow.
set -euo pipefail
cd "$(dirname "$0")/../../.."
[ "$(uname -m)" = arm64 ] || { echo "Needs an Apple silicon Mac" >&2; exit 1; }

here=tools/release/fork-mac
name="OpenPencil Fast"
version=$(bun -p 'require("./package.json").version')${1:+.$1}
app="${CARGO_TARGET_DIR:-target}/release/bundle/macos/$name.app"
out=target/fork-release
dmg="OpenPencil-Fast-$version-arm64.dmg"

bun run generate:icons --target desktop
bun run generate:tauri-menu
bun run build:packages
bunx vite build
bun tauri build --bundles app --config "$here/tauri.conf.json"

# No update to the official build, and no keychain prompt, which would block the window.
/usr/libexec/PlistBuddy -c "Add :LSEnvironment dict" \
  -c "Add :LSEnvironment:OPENPENCIL_SELF_UPDATE string 0" \
  -c "Add :LSEnvironment:OPENPENCIL_SYSTEM_KEYCHAIN string 0" "$app/Contents/Info.plist"
codesign -f -s - --options runtime --entitlements "$here/entitlements.plist" "$app"
codesign --verify --deep --strict "$app"

rm -rf "$out"
mkdir -p "$out/stage"
ditto "$app" "$out/stage/$name.app"
cp "$here/READ ME FIRST.txt" "$out/stage/"
ln -s /Applications "$out/stage/Applications"
hdiutil create -volname "$name" -srcfolder "$out/stage" -fs HFS+ -format ULMO "$out/$dmg"
rm -rf "$out/stage"
(cd "$out" && shasum -a 256 "$dmg" > SHA256SUMS && cat SHA256SUMS)
