#!/bin/bash
# Invoked by build.sh inside a network-denied sandbox, from a fresh staging directory.
set -euo pipefail
export JAVA_TOOL_OPTIONS="-XX:-UsePerfData -Djava.io.tmpdir=\"$TMPDIR\" -Duser.home=\"$HOME\""
checkSha() {
  echo "$1  $2" | shasum -a 256 -c -
}
checkSha a43df4c45549e8a877a8d61b130ee255669eec8a36064f2fc8cd58206457f2a3 "$AAPT_JAR"
checkSha a099cfa1543f55593bc2ed16a70a7c67fe54b1747bb7301f37fdfd6d91028e29 "$BUNDLE_JAR"
checkSha 7829dec6a3629bc2956cb531ad6e3f1940e74191b4aa35152f5ddb55652d0f3b "$AAPT"
unzip -p "$AAPT_JAR" aapt2 | cmp - "$AAPT"
android="$PLATFORM/android.jar"
src="$SOURCE/src/xyz/holosol/rpc"
mkdir classes checks dex base
javac --release 17 -encoding UTF-8 -proc:none -d checks "$src"/{Json,Monitor,OneShot}.java "$SOURCE/tests/xyz/holosol/rpc/Checks.java"
java -cp checks xyz.holosol.rpc.Checks
"$TOOLS/aapt2" compile --dir "$SOURCE/res" -o res.zip
"$TOOLS/aapt2" link -I "$android" --manifest "$SOURCE/AndroidManifest.xml" --java generated -o package.apk res.zip
javac --release 17 -Xlint:deprecation -encoding UTF-8 -proc:none -cp "$android" -g:none -d classes \
  generated/xyz/holosol/rpc/R.java "$src"/*.java
java -cp "$TOOLS/lib/d8.jar" com.android.tools.r8.D8 --release --min-api 26 --lib "$android" --output dex classes/xyz/holosol/rpc/*.class
touch -t 198001010000 dex/classes.dex
zip -Xqj package.apk dex/classes.dex
apk=Holosol-1.0-unsigned.apk
aab=Holosol-1.0-unsigned.aab
"$TOOLS/zipalign" -f 4 package.apk "$apk"
"$TOOLS/zipalign" -c 4 "$apk"
"$TOOLS/aapt2" dump badging "$apk"
"$AAPT" compile --dir "$SOURCE/res" -o proto.zip
"$AAPT" link --proto-format --exclude-sources -I "$android" --manifest "$SOURCE/AndroidManifest.xml" --java generated-proto -o base-proto.apk proto.zip
cmp generated/xyz/holosol/rpc/R.java generated-proto/xyz/holosol/rpc/R.java
unzip -q base-proto.apk -d base
mkdir base/manifest base/dex
mv base/AndroidManifest.xml base/manifest/
cp dex/classes.dex base/dex/
(cd base && find . -type f -exec touch -t 198001010000 {} + && find . -type f | LC_ALL=C sort | zip -Xq ../base.zip -@)
java -jar "$BUNDLE_JAR" build-bundle --modules=base.zip --output="$aab"
java -jar "$BUNDLE_JAR" validate --bundle="$aab"
java -jar "$BUNDLE_JAR" dump manifest --bundle="$aab" --module=base
unzip -p "$apk" classes.dex | cmp - dex/classes.dex
unzip -p "$aab" base/dex/classes.dex | cmp - dex/classes.dex
"$TOOLS/dexdump" dex/classes.dex > dex-audit.txt
grep -E "Class descriptor" dex-audit.txt
if grep -E "Class descriptor.*(Checks|Tests|Fixture|Sample)" dex-audit.txt ; then exit 1; fi
for artifact in "$apk" "$aab"; do
  unzip -tq "$artifact"
  unzip -Z1 "$artifact"
  if unzip -Z1 "$artifact" | grep -Ei '(assets/|tests/|fixture|sample|META-INF/|[.]pem$|[.]jks$|[.]keystore$|[.]so$)'; then exit 1; fi
done
# A bundle must not carry the builder's file paths.
for entry in base/resources.pb base/dex/classes.dex base/manifest/AndroidManifest.xml; do
  if unzip -p "$aab" "$entry" | grep -aq '/Users/'; then echo "Local path in $entry" >&2; exit 1; fi
done
shasum -a 256 "$apk" "$aab"
