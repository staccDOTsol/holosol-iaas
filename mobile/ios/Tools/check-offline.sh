#!/bin/sh
# Run from the Holosol-iOS directory on Apple Silicon. Pass an existing scratch directory.
set -eu
test "$#" -eq 1 || { echo "Usage: /bin/sh Tools/check-offline.sh /absolute/scratch-directory"; exit 2; }
sourceRoot=$(pwd -P)
test -f "$sourceRoot/Holosol/HolosolApp.swift"
test -d "$1"
parent=$(cd "$1" && pwd -P)
work=$(/usr/bin/mktemp -d "$parent/holosol.XXXXXXXX")
/bin/mkdir "$work/home" "$work/tmp" "$work/modules" "$work/build"
dev=/Applications/Xcode.app/Contents/Developer
cd /
/usr/bin/env -i SOURCE="$sourceRoot" HOME="$work/home" CFFIXED_USER_HOME="$work/home" TMPDIR="$work/tmp" \
  SWIFT_MODULECACHE_PATH="$work/modules" CLANG_MODULE_CACHE_PATH="$work/modules" \
  DEVELOPER_DIR="$dev" PATH=/usr/bin:/bin:/usr/sbin LANG=en_US.UTF-8 \
  /usr/bin/sandbox-exec -D "TEMP=$work" -D "SOURCE=$sourceRoot" -p '
  (version 1)
  (allow default)
  (deny network*)
  (deny mach-lookup (global-name "com.apple.mDNSResponder") (global-name "com.apple.securityd"))
  (deny file-read-data (subpath "/Users"))
  (deny file-write*)
  (allow file-write* (literal "/dev/null"))
  (allow file-read-data (subpath (param "SOURCE")) (subpath (param "TEMP")))
  (allow file-read* file-write* (subpath (param "TEMP")))
' /bin/sh -eu -c '
work=$(dirname "$TMPDIR")
src="$SOURCE/Holosol"
bin="$DEVELOPER_DIR/Toolchains/XcodeDefault.xctoolchain/usr/bin"
ios="$DEVELOPER_DIR/Platforms/iPhoneOS.platform/Developer/SDKs/iPhoneOS27.3.sdk"
sim="$DEVELOPER_DIR/Platforms/iPhoneSimulator.platform/Developer/SDKs/iPhoneSimulator27.3.sdk"
mac="$DEVELOPER_DIR/Platforms/MacOSX.platform/Developer/SDKs/MacOSX.sdk"
app="$work/build/Holosol.app"
mkdir "$app"
"$bin/swiftc" -version
plutil -lint "$SOURCE/Holosol.xcodeproj/project.pbxproj" "$src/Info.plist"
test "$(plutil -extract Version raw "$ios/SDKSettings.plist")" = 27.3
set -- -swift-version 6 -parse-as-library -module-cache-path "$work/modules" -file-prefix-map "$SOURCE"=.
"$bin/swiftc" "$@" -target arm64-apple-macosx15.0 -sdk "$mac" \
    "$src/Verification.swift" "$src/RPC.swift" "$SOURCE/Tests/Offline.swift" -o "$work/build/Offline"
"$work/build/Offline"
set -- "$@" "$src/Verification.swift" "$src/RPC.swift" "$src/HolosolApp.swift"
"$bin/swiftc" "$@" -target arm64-apple-ios17.0-simulator -sdk "$sim" -typecheck
echo "PASS iOS simulator SDK type check"
"$bin/swiftc" "$@" -target arm64-apple-ios17.0 -sdk "$ios" -O -whole-module-optimization \
    -module-name Holosol -emit-object -o "$work/build/Holosol.o"
# Use the actual SDK directory for both compilers. Clang needs -isysroot
# to derive the SDK version separately from the minimum deployment target.
"$bin/clang" -target arm64-apple-ios17.0 -isysroot "$ios" "$work/build/Holosol.o" -O3 \
    -L "$bin/../lib/swift/iphoneos" -L "$ios/usr/lib/swift" -Wl,-rpath,/usr/lib/swift \
    -Wl,-no_adhoc_codesign -o "$app/Holosol"
cp "$src/Info.plist" "$app/"
cp "$SOURCE/Tools/"AppIcon60x60@?x.png "$app/"
plutil -insert MinimumOSVersion -string 17.0 "$app/Info.plist"
plutil -insert UIDeviceFamily -json "[1]" "$app/Info.plist"
plutil -insert CFBundleSupportedPlatforms -json "[\"iPhoneOS\"]" "$app/Info.plist"
plutil -insert CFBundleIcons -json "{\"CFBundlePrimaryIcon\":{\"CFBundleIconFiles\":[\"AppIcon60x60\"]}}" "$app/Info.plist"
plutil -lint "$app/Info.plist"
"$bin/otool" -l "$app/Holosol" > "$work/load.txt"
grep -A5 LC_BUILD_VERSION "$work/load.txt"
grep -Eq "platform +2$" "$work/load.txt"
grep -Eq "minos +17\.0$" "$work/load.txt"
grep -Eq "sdk +27\.3$" "$work/load.txt"
if grep -q LC_CODE_SIGNATURE "$work/load.txt"; then exit 1; fi
"$bin/strings" -a "$app/Holosol" > "$work/strings.txt"
grep -F "https://holosol.xyz/rpc" "$work/strings.txt"
grep -F "https://api.mainnet-beta.solana.com" "$work/strings.txt"
if grep -Eiq "fixture|hs_OFFLINE|hs_YOUR_KEY|/Users/|checkout\.stripe|api/stripe|/x402/|solana\.dev|testnet|devnet" "$work/strings.txt"; then exit 1; fi
test "$(find "$app" -type f | wc -l | tr -d " ")" = 4
echo "PASS unsigned device bundle"
shasum -a 256 "$app/"*
ditto -c -k --norsrc --keepParent "$app" "$work/build/Holosol-unsigned-device.zip"
'
echo "Disposable build directory: $work/build"
