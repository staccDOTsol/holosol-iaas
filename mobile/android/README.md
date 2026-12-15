# Holosol for Android

**Unsigned review build 1.0 (1)** · provisional package `xyz.holosol.rpc` · Android 8.0 and later · target SDK 36.

The native Java app checks a finalized Solana slot through Holosol. It opens without making requests. **Check mainnet** is the only primary action. The disclosure explains the free read, cross-check and absence of payments. A failed check can still use that read. A user can copy the public blockhash from any of the last five verified receipts. The app keeps receipts in memory and clears the current result on pause, expiry or a new check.

## What earns a verified result

* The first POST asks `https://holosol.xyz/rpc` for `getLatestBlockhash` with finalized commitment. Only this request carries `X-Holosol-Trial: 1`. A positive slot and expiry height, a nonzero 32-byte Base58 hash, the free `dev-trial` plane, zero charged credits and valid trial headers are required. Remaining reads must be below the limit. The plane names a billing tier. Chain identity comes from the next two checks.
* The app asks `https://api.mainnet-beta.solana.com` for `getGenesisHash`. The decoded hash must be 32 bytes and its first 32 Base58 characters must match the Solana mainnet CAIP-2 reference. The same service must return the Holosol hash at that exact finalized slot via `getBlock`. The block must have a positive height below the reported expiry height. Block time must be at most 120 seconds old or at most 15 seconds ahead of device time.
* Every response must match its numeric JSON-RPC ID and version. A payment challenge or receipt, nonzero charge, malformed data, stale block, failed cross-check, network error or 15-second deadline produces **Unavailable**. The verifier supplies no substitute slot or trial count. The timing is for the whole check. The public verifier can be unavailable, rate limited or behind Holosol. Agreement confirms a matching block at check time. It cannot establish which internal upstream answered Holosol.
* No account setup, cookies, keys, payment flow, tracking SDK, persistent receipts or background polling. The two servers can observe connection metadata including the source IP. Copying a hash explicitly places that public value on the system clipboard.

## Review map

| Path | Responsibility |
| --- | --- |
| `src/xyz/holosol/rpc/MainActivity.java` | Native screen, accessibility labels, tap guard, cancellation, freshness and receipt history |
| `src/xyz/holosol/rpc/Monitor.java` | Request order, per-response validation and receipt construction |
| `src/xyz/holosol/rpc/OneShot.java` | One platform TLS connection per POST, HTTPS hostname verification, SNI, no redirects or replay, bounded HTTP/1.1 |
| `src/xyz/holosol/rpc/Json.java` | Bounded JSON parsing with strict integer handling and duplicate-key rejection |
| `tests/xyz/holosol/rpc/Checks.java` | Synthetic JVM fixtures compiled separately |
| `AndroidManifest.xml`, `res/` | Single launcher activity, INTERNET permission, original vector icon and theme |
| `build.sh`, `build.sb`, `compile.sh` | macOS sandbox, local checks, builds and archive audit |

The client accepts plain UTF-8 JSON with identity encoding and a maximum 64 KiB payload. It supports fixed-length, chunked without extensions or trailers, and connection-close framing. A non-200 status ends processing before the response body. Unsupported transport variants fail closed.

## Reproduce offline on the equipped Mac

The build uses the existing Homebrew OpenJDK 27.0.1.0.3 at `/opt/homebrew/opt/openjdk`, Java 17 source compatibility, Android SDK platform 36, SDK Build Tools 36.0.0, and the existing separate Google Maven AAPT2 9.5.3-16666295 and bundletool 1.18.3. The SDK root is `$HOME/Library/Android/sdk`. The second argument must point to the local toolchain directory containing `aapt2-9.5.3-16666295-osx.jar`, its matching `aapt2` executable and `bundletool-all-1.18.3.jar`. The build verifies pinned hashes and compares the executable bytes with the JAR. None of those tools is redistributed.

From this source directory, with `TOOLCHAIN` set to that directory, run

```sh
mkdir -p ../holosol-scratch
bash build.sh ../holosol-scratch "$TOOLCHAIN"
```

The command creates a fresh directory there with private HOME and TMPDIR, denies network access using `sandbox-exec`, runs JVM assertions, compiles the APK using SDK AAPT2, javac, D8 and zipalign, links the AAB resources using standalone AAPT2, and invokes bundletool build-bundle, validate and dump manifest. It prints the artifact directory and both digests. It makes no Gradle, signing, install, emulator or device calls.

## Validated here

Two clean builds produced byte-identical unsigned APKs and AABs. **132 offline assertions passed** in each, covering request order, trial and fee evidence, mismatches, malformed or duplicate fields, freshness boundaries, timeouts, interrupted responses, non-200 body avoidance, framing and size limits. Bundletool validation, APK alignment, matching resource IDs, ZIP integrity and identical DEX content all passed. Bundletool emitted a protobuf deprecation warning on JDK 27.

| File | Bytes | SHA-256 |
| --- | ---: | --- |
| `Holosol-1.0-unsigned.apk` | 19,824 | `1d343d2f01495d35485b2d156428d5e97a6a79d1c10d3271ba32074b05df339f` |
| `Holosol-1.0-unsigned.aab` | 19,436 | `846deb7df5aaaf7d3aeda205a91071a26f0f8398c5859889fd369d4db6e2976d` |

The APK has five entries covering its manifest, vector, adaptive icon, resource table and DEX. The AAB has their equivalents plus bundle configuration. Both DEX files have SHA-256 `c48b614eda0b1ffd7d87290eb0085342566c779cc14e8b079edd5ccb4c72ced6`. The compiled class list contains the application, generated resources and compiler helpers. The archives exclude tests, sample assets, native libraries and credentials. The app disables backup and cleartext traffic.

## Release limits

The package ID and version remain provisional. No signing or installation was attempted. No device, emulator, live endpoint, app store or customer data was used. These checks establish compilation and offline behavior only. Before distribution, verify the exact signed candidate on approved hardware, including layout at large text sizes, TalkBack, rotation, background cancellation, clipboard behavior, blocked traffic, real TLS and production trial-header compatibility. The public RPC cross-check depends on the device clock, endpoint availability and service terms. Confirm authorized use and disclosures before release.
