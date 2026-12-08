//! Multi-stage Solana RPC RPS Ramp Benchmarker (50 -> 200 -> 500 -> 2000+ RPS).
//! Measures exact achieved RPS, error rate, p50/p95/p99 latency, cache hit rate,
//! and dynamic x402 execution credits across Plane 1 & Plane 2 methods.

use clap::Parser;
use reqwest::Client;
use serde_json::json;
use std::{
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

#[derive(Debug, Parser)]
#[command(name = "holo-bench", about = "Holosol RPC RPS Ramp Benchmarker")]
struct Cli {
    #[arg(long, default_value = "http://127.0.0.1:8080/")]
    url: String,

    #[arg(long)]
    api_key: Option<String>,

    /// Comma-separated target RPS stages
    #[arg(long, value_delimiter = ',', default_value = "50,200,500,1500")]
    stages: Vec<u64>,

    /// Duration in seconds per stage
    #[arg(long, default_value_t = 5)]
    duration_secs: u64,

    /// Concurrent async workers
    #[arg(long, default_value_t = 64)]
    concurrency: usize,

    /// Program ID to include in Plane 2 getProgramAccounts mix
    #[arg(long, default_value = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA")]
    program_id: String,

    /// Pubkey for getAccountInfo mix
    #[arg(long, default_value = "11111111111111111111111111111111")]
    account_pubkey: String,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let cli = Cli::parse();
    let client = Client::builder()
        .pool_max_idle_per_host(cli.concurrency * 2)
        .tcp_nodelay(true)
        .timeout(Duration::from_secs(10))
        .build()?;

    let payloads = Arc::new(vec![
        json!({"jsonrpc":"2.0","id":1,"method":"getSlot","params":[{"commitment":"confirmed"}]}),
        json!({"jsonrpc":"2.0","id":2,"method":"getAccountInfo","params":[&cli.account_pubkey,{"encoding":"base64"}]}),
        json!({"jsonrpc":"2.0","id":3,"method":"getProgramAccountsV2","params":[&cli.program_id,{"limit":10,"encoding":"base64"}]}),
        json!({"jsonrpc":"2.0","id":4,"method":"getSupply","params":[]}),
    ]);

    println!(
        "holo-bench target={} stages={:?} duration={}s concurrency={}",
        cli.url, cli.stages, cli.duration_secs, cli.concurrency
    );

    for &target_rps in &cli.stages {
        let ok_count = Arc::new(AtomicU64::new(0));
        let err_count = Arc::new(AtomicU64::new(0));
        let cache_hits = Arc::new(AtomicU64::new(0));
        let total_credits = Arc::new(AtomicU64::new(0));
        let latencies = Arc::new(tokio::sync::Mutex::new(Vec::<u64>::with_capacity(
            (target_rps * cli.duration_secs) as usize,
        )));

        let per_worker_rps = (target_rps as f64 / cli.concurrency as f64).max(1.0);
        let interval = Duration::from_secs_f64(1.0 / per_worker_rps);
        let stage_start = Instant::now();
        let deadline = stage_start + Duration::from_secs(cli.duration_secs);

        let mut handles = Vec::with_capacity(cli.concurrency);
        for w in 0..cli.concurrency {
            let client = client.clone();
            let url = cli.url.clone();
            let key = cli.api_key.clone();
            let payloads = payloads.clone();
            let ok_count = ok_count.clone();
            let err_count = err_count.clone();
            let cache_hits = cache_hits.clone();
            let total_credits = total_credits.clone();
            let latencies = latencies.clone();

            handles.push(tokio::spawn(async move {
                let mut local_lat = Vec::new();
                let mut idx = w;
                let mut next_tick = Instant::now();
                while Instant::now() < deadline {
                    let body = &payloads[idx % payloads.len()];
                    idx += 1;
                    let t0 = Instant::now();
                    let mut req = client.post(&url).json(body);
                    if let Some(ref k) = key {
                        req = req.header("x-api-key", k);
                    }
                    match req.send().await {
                        Ok(resp) if resp.status().is_success() => {
                            if resp
                                .headers()
                                .get("x-holosol-plane")
                                .and_then(|v| v.to_str().ok())
                                == Some("cache")
                            {
                                cache_hits.fetch_add(1, Ordering::Relaxed);
                            }
                            if let Some(cr) = resp
                                .headers()
                                .get("x-holosol-actual-credits")
                                .and_then(|v| v.to_str().ok())
                                .and_then(|s| s.parse::<u64>().ok())
                            {
                                total_credits.fetch_add(cr, Ordering::Relaxed);
                            }
                            let _ = resp.bytes().await;
                            local_lat.push(t0.elapsed().as_micros() as u64);
                            ok_count.fetch_add(1, Ordering::Relaxed);
                        }
                        _ => {
                            err_count.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                    next_tick += interval;
                    let now = Instant::now();
                    if next_tick > now {
                        tokio::time::sleep(next_tick - now).await;
                    }
                }
                latencies.lock().await.extend(local_lat);
            }));
        }

        for h in handles {
            let _ = h.await;
        }
        let elapsed = stage_start.elapsed().as_secs_f64();
        let ok = ok_count.load(Ordering::Relaxed);
        let errs = err_count.load(Ordering::Relaxed);
        let hits = cache_hits.load(Ordering::Relaxed);
        let cr = total_credits.load(Ordering::Relaxed);
        let mut lats = latencies.lock().await;
        lats.sort_unstable();
        let p50 = percentile(&lats, 0.50) as f64 / 1000.0;
        let p95 = percentile(&lats, 0.95) as f64 / 1000.0;
        let p99 = percentile(&lats, 0.99) as f64 / 1000.0;
        println!(
            "stage={:>5} rps | achieved={:>7.1} rps | ok={:>6} err={:>4} | p50={:>6.2}ms p95={:>6.2}ms p99={:>6.2}ms | cache={:>5.1}% | avg_cr={:.2}",
            target_rps,
            ok as f64 / elapsed,
            ok,
            errs,
            p50,
            p95,
            p99,
            if ok > 0 { (hits as f64 / ok as f64) * 100.0 } else { 0.0 },
            if ok > 0 { cr as f64 / ok as f64 } else { 0.0 }
        );
    }

    Ok(())
}

fn percentile(sorted: &[u64], p: f64) -> u64 {
    if sorted.is_empty() {
        return 0;
    }
    let idx = ((sorted.len() as f64 * p).ceil() as usize)
        .saturating_sub(1)
        .min(sorted.len() - 1);
    sorted[idx]
}
