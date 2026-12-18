//! The "own machines only" switch.
//!
//! `HOLO_OWNED_UPSTREAMS` names the servers we run. `HOLO_OWNED_ONLY` picks the lanes (`solana`, `evm`)
//! that may use nothing else. Loopback is not trusted by itself: a local proxy port can lead to a
//! provider, so it has to be listed like any other address.

use crate::config::{GwConfig, redact_rpc_url};
use anyhow::{Result, bail};
use std::collections::BTreeMap;

fn endpoint(raw: &str) -> Option<(String, u16)> {
    let raw = raw.trim();
    let with_scheme = if raw.contains("://") { raw.to_string() } else { format!("http://{raw}") };
    let url = reqwest::Url::parse(&with_scheme).ok()?;
    Some((url.host_str()?.to_ascii_lowercase(), url.port_or_known_default()?))
}

/// Removes every upstream we do not run from the chosen lanes. Returns what was removed, without secrets.
/// Fails when a lane would be left without the node it cannot work without.
pub fn enforce(cfg: &mut GwConfig) -> Result<Vec<String>> {
    let owned: Vec<_> = cfg.owned_upstreams.iter().filter_map(|u| endpoint(u)).collect();
    let is_owned = |url: &str| endpoint(url).is_some_and(|e| owned.contains(&e));
    let mut removed = Vec::new();
    let mut note = |name: &str, url: &str| removed.push(format!("{name} {}", redact_rpc_url(url)));

    if let Some(url) = cfg.grpc_upstream.as_deref().filter(|u| !is_owned(u)) {
        bail!("HOLO_GRPC_UPSTREAM {} is not in HOLO_OWNED_UPSTREAMS", redact_rpc_url(url));
    }

    for lane in cfg.owned_only.clone() {
        match lane.trim().to_ascii_lowercase().as_str() {
            "" => {}
            "solana" => {
                for url in cfg.leaf_urls.iter().chain(&cfg.leaf_ws_urls) {
                    if !is_owned(url) {
                        bail!("Solana node {} is not in HOLO_OWNED_UPSTREAMS", redact_rpc_url(url));
                    }
                }
                if !cfg.indexer_url.trim().is_empty() && !is_owned(&cfg.indexer_url) {
                    note("indexer", &cfg.indexer_url);
                    cfg.indexer_url.clear();
                }
                for (name, slot) in [
                    ("archive", &mut cfg.archive_url),
                    ("old-faithful", &mut cfg.old_faithful_rpc_url),
                ] {
                    if let Some(url) = slot.take_if(|u| !is_owned(u)) {
                        note(name, &url);
                    }
                }
                for (name, list) in [
                    ("indexer fallback", &mut cfg.indexer_fallback_urls),
                    ("history fallback", &mut cfg.archival_fallback_rpc_url),
                    ("transaction relay", &mut cfg.sendtx_fanout_urls),
                ] {
                    list.retain(|url| {
                        let keep = is_owned(url);
                        if !keep && !url.trim().is_empty() {
                            note(name, url);
                        }
                        keep
                    });
                }
            }
            "evm" => {
                if let Some(url) = cfg.evm_archive_url.take_if(|u| !is_owned(u)) {
                    note("evm archive", &url);
                }
                let join = |m: BTreeMap<String, String>| {
                    m.into_iter().map(|(c, u)| format!("{c}={u}")).collect::<Vec<_>>().join(",")
                };
                let mut upstreams = cfg.parsed_evm_upstreams();
                upstreams.retain(|chain, url| {
                    let keep = is_owned(url);
                    if !keep {
                        note(chain, url);
                    }
                    keep
                });
                cfg.evm_upstreams = join(upstreams);
                let peers = cfg.parsed_evm_batch_peers().into_iter().filter_map(|(chain, urls)| {
                    let kept: Vec<_> = urls.into_iter().filter(|u| is_owned(u)).collect();
                    (!kept.is_empty()).then(|| (chain, kept.join("|")))
                });
                cfg.evm_batch_peers = join(peers.collect());
            }
            other => bail!("HOLO_OWNED_ONLY has unknown lane {other:?}; use solana or evm"),
        }
    }
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    fn cfg(args: &[&str]) -> GwConfig {
        GwConfig::parse_from([&["holo-gw"], args].concat())
    }

    #[test]
    fn solana_lane_keeps_only_our_machines() {
        let mut c = cfg(&[
            "--owned-only=solana",
            "--owned-upstreams=127.0.0.1:18899,127.0.0.1:18900,http://10.0.0.5:8891",
            "--leaf-urls=http://127.0.0.1:18899",
            "--leaf-ws-urls=ws://127.0.0.1:18900",
            "--indexer-url=http://127.0.0.1:28899",
            "--archive-url=http://10.0.0.5:8891",
            "--archival-fallback-rpc-url=http://127.0.0.1:28899,https://rpc.example/?api-key=SECRET",
            "--sendtx-fanout-urls=https://relay.example",
        ]);
        let removed = enforce(&mut c).unwrap();
        assert_eq!(c.indexer_url, "", "an unlisted loopback proxy is not ours");
        assert!(c.indexer_fallback_urls.is_empty(), "the public default must go too");
        assert!(c.archival_fallback_rpc_url.is_empty());
        assert!(c.sendtx_fanout_urls.is_empty());
        assert_eq!(c.archive_url.as_deref(), Some("http://10.0.0.5:8891"));
        assert_eq!(removed.len(), 5);
        assert!(!removed.join(" ").contains("SECRET"));
    }

    #[test]
    fn refuses_to_start_on_somebody_elses_node() {
        assert!(enforce(&mut cfg(&["--owned-only=solana", "--leaf-urls=https://rpc.example"])).is_err());
        assert!(enforce(&mut cfg(&["--grpc-upstream=https://stream.example"])).is_err());
        assert!(enforce(&mut cfg(&["--owned-only=solanna"])).is_err());
    }

    #[test]
    fn evm_lane_drops_public_chains_and_spares() {
        let mut c = cfg(&[
            "--owned-only=evm",
            "--owned-upstreams=10.0.0.6:8545,127.0.0.1:8899",
            "--evm-upstreams=ethereum=http://10.0.0.6:8545,base=https://base.example",
            "--evm-batch-peers=ethereum=https://eth.example|http://10.0.0.6:8545,base=https://b.example",
            "--evm-archive-url=http://127.0.0.1:8899",
        ]);
        enforce(&mut c).unwrap();
        assert_eq!(c.parsed_evm_upstreams().into_keys().collect::<Vec<_>>(), ["ethereum"]);
        assert_eq!(c.parsed_evm_batch_peers()["ethereum"], ["http://10.0.0.6:8545"]);
        assert_eq!(c.parsed_evm_batch_peers().len(), 1);
        assert!(c.evm_archive_url.is_some());
    }

    #[test]
    fn changes_nothing_until_a_lane_is_chosen() {
        let mut c = cfg(&[]);
        let before = serde_json::to_value(&c).unwrap();
        assert!(enforce(&mut c).unwrap().is_empty());
        assert_eq!(serde_json::to_value(&c).unwrap(), before);
    }
}
