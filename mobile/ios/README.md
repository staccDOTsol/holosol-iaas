# Holosol for iPhone

Native SwiftUI monitor, version **1.0 (1)**. The provisional bundle identifier is `xyz.holosol.rpc`. The target supports iPhone on iOS 17 or later. Signing is disabled. The unsigned arm64 bundle is for inspection and cannot be installed on a stock iPhone as supplied.

## What the app does

Opening the app sends no request. **Check mainnet** asks Holosol for a finalized slot and blockhash using its anonymous trial header. The button discloses one free read when available and a cross-check with Solana’s public RPC. It never offers or initiates a payment.

1. `https://holosol.xyz/rpc` must return a matching JSON-RPC response, slot, valid blockhash, last valid height and consistent free-read headers. The `dev-trial` header describes the free tier. It does not identify the chain.
2. `https://api.mainnet-beta.solana.com` must return a valid genesis hash with the Solana mainnet prefix. The same public endpoint must then confirm the exact blockhash at that finalized slot, a valid lower height and a block time within the freshness window.
3. The result expires 120 seconds after the block time. The clock allows up to 15 seconds of forward skew. A failed check clears the current result. Up to eight verified receipts remain in memory with the time, read allowance, latency and sources observed at the time. Only an explicit copy action writes the public blockhash to the local device clipboard, with a two-minute expiry.

The two hosts receive normal HTTPS connection metadata when a check runs. Requests use no accounts, cookies, stored credentials, payments or analytics. A failed cross-check may still consume a free read. Public verification confirms the block against the second source. It cannot identify Holosol’s upstream.

## Rebuild offline

From this directory on an Apple Silicon Mac with the installed Xcode iOS 27.3 SDKs, pass an existing writable scratch directory to the included script. The example uses the isolated working directory alongside this deliverable.

```sh
/bin/sh Tools/check-offline.sh ../../work/native-ios
```

The script makes a private build directory, denies networking, restricts writes to scratch, and uses an empty environment and private caches. It runs the synthetic Swift test executable on macOS, type-checks against the simulator SDK without starting a simulator, then compiles and links the iPhone app using the device SDK. It checks the app inventory, linker metadata and selected binary strings. For direct builds it copies the two pre-rendered icon sizes under `Tools`. The separate Xcode project uses the 1024-pixel original app icon catalog. No packages are needed.

| Files | Scope |
|---|---|
| `Holosol/HolosolApp.swift` | Native controls, current status, timed expiry, session receipts and copy action |
| `Holosol/RPC.swift` | Restricted HTTPS transport and sequential calls |
| `Holosol/Verification.swift` | Pure response, integer, Base58 and block checks |
| `Holosol/Info.plist`, `Holosol/Assets.xcassets`, `Holosol.xcodeproj` | App metadata, icon and build target |
| `Tests/Offline.swift` | Host-only synthetic tests, excluded from both application builds |

## Review boundaries

The device build uses the Xcode compilers directly. The IDE project was syntax-checked separately. No simulator, device, live RPC, Apple account, signing, upload or store process ran. The tests validate requests and responses in memory. They cannot establish provider availability, on-device appearance, real TLS behavior or distribution readiness.
