# Independent native contract replay

These are review tests only. [Results](../Evidence.txt) include source hashes, the four initial failures, the corrected behavior and the number of in-memory requests for each journey. No native build target depends on this directory.

## Boundaries

* `FreeBoundary.test.mjs` checks the SHA-256 of the reviewed local Worker source before running only the opt-in, method set, quota, credit and response-header regions. These are lines 61–73, 458–459, 476–482, 6642–6741, 7163–7164 and 7331–7369 of the v5 `site/src/x402.ts`. The harness supplies the external classification and availability flag, one memory bucket and a fictional upstream body. It stops before the provider challenge branch. No service startup, KV, real transport, telemetry, payment or secret handling runs. Ineligible scenarios exercise non-admission. The real 402 body is deliberately absent.
* Three logic tests check eligibility, quota reset with zero charged credits and an RPC error inside a successful HTTP response. Two companion tests produce 32 disposable rows per platform with the exact Worker trial headers, a fictional slot and block, and the service's public chain reference with a fictional suffix. Only the JSON-RPC ID representation differs between Swift and Java.
* `Contract.swift` and `Contract.java` run the application validators against those cases. Two must pass and thirty must fail closed on each platform. Initial Swift accepted an all-zero hash, an unsafe integer and a zero-padded quota. Initial Android accepted a contradictory payment challenge. All four have dedicated retests.
* `Journey.swift` calls the app's `MonitorRPC.check()` with a memory transport. It inspects generated URLs, opt-in, parameters and IDs. `Journey.java` calls `Monitor.check()` and runs the production HTTP/1.1 writer and reader over memory buffers. Both verify that a payment rejection makes one request, a wrong network makes two and a fully checked result makes three. No additional attempt occurs on failure.

## Replay environment

Use a new scratch directory, separate from both applications. The recorded replay ran with an empty environment, network denied by macOS sandbox-exec, writes restricted to scratch, and only the copied inputs and installed tools readable within the user directory. The commands below show the compiler and test arguments inside that isolation. Use the exact checked service source at `work/holosol-release-v5/verify/site/src/x402.ts` as `src/x402.ts` in scratch. The fixture generator refuses another revision.

Copy the five test sources, the iOS workspace's `Holosol/{Verification,RPC}.swift` and the Android workspace's `src/xyz/holosol/rpc/{Monitor,Json,OneShot}.java` into scratch. The Swift tests use the existing macOS SDK. The app build separately targets the iOS device SDK. No third-party test libraries are needed.

```sh
mkdir -p classes swift/modules
node --test FreeBoundary.test.mjs
javac --release 17 -d classes Monitor.java Json.java OneShot.java Contract.java Journey.java
java -cp classes xyz.holosol.rpc.Contract
java -cp classes xyz.holosol.rpc.Journey
swiftc -module-cache-path swift/modules Verification.swift Contract.swift -o contract
./contract
swiftc -module-cache-path swift/modules Verification.swift RPC.swift Journey.swift -o journey
./journey
```

The runtime test harnesses are separate from the [Android build](../../Holosol-Android/README.md) and [iOS project](../../Holosol-iOS/README.md). None of the tests establishes genuine HTTPS success, real mainnet availability, free allowance on a reviewer's network, store acceptance or physical-device rendering.
