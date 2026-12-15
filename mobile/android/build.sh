#!/bin/bash
# macOS only. Supply an empty work directory outside this checkout.
set -euo pipefail
umask 077
project="$(cd "$(dirname "$0")" && pwd -P)"
if [ "$#" != 2 ]; then
  echo 'Usage: bash build.sh WORK_DIRECTORY TOOLCHAIN_DIRECTORY' >&2
  exit 2
fi
sdk="$HOME/Library/Android/sdk"
tools="$sdk/build-tools/36.0.0"
platform="$sdk/platforms/android-36"
chain="$(cd "$2" && pwd -P)"
aaptJar="$chain/aapt2-9.5.3-16666295-osx.jar"
bundle="$chain/bundletool-all-1.18.3.jar"
scratch="$(cd "$1" && mktemp -d "$PWD/build.XXXXXXXX")"
cd "$scratch"
mkdir home tmp
/usr/bin/env -i HOME="$scratch/home" TMPDIR="$scratch/tmp" TZ=UTC LANG=en_US.UTF-8 \
  JAVA_HOME=/opt/homebrew/opt/openjdk PATH=/opt/homebrew/opt/openjdk/bin:/usr/bin:/bin \
  SOURCE="$project" TOOLS="$tools" PLATFORM="$platform" BUNDLE_JAR="$bundle" AAPT_JAR="$aaptJar" AAPT="$chain/aapt2" \
  /usr/bin/sandbox-exec -f "$project/build.sb" -D SOURCE="$project" -D SCRATCH="$scratch" \
  -D PLATFORM="$platform" -D TOOLS="$tools" -D BUNDLE_JAR="$bundle" -D AAPT_JAR="$aaptJar" -D AAPT="$chain/aapt2" \
  /bin/bash "$project/compile.sh"
printf 'Verified unsigned artifacts in %s\n' "$scratch"
