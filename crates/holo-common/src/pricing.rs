use serde::{Deserialize, Serialize};

pub const HOURS_PER_MONTH: f64 = 720.0;
pub const HELIUS_EDGE_MONTHLY_USD: f64 = 49.0;
pub const HELIUS_EDGE_BURN_USD_PER_HR: f64 = HELIUS_EDGE_MONTHLY_USD / HOURS_PER_MONTH;
pub const CHERRY_9900X_MONTHLY_USD: f64 = 229.32;
pub const CHERRY_7965WX_MONTHLY_USD: f64 = 1145.0;

pub const DEFAULT_TARGET_MARGIN: f64 = 1.35;
/// Covers marginal Helius credit cost ($49 / 10M = $0.0000049/cr) with strictly positive unit margin.
pub const DEFAULT_FLOOR_USD_PER_CREDIT: f64 = 0.000005;
/// Cold-start ceiling: 10x floor -> 10x lower break-even RPS at low load, still ~85x cheaper than Helius $8.54/1k.
pub const DEFAULT_CEILING_USD_PER_CREDIT: f64 = 0.000050;
/// Cold-start denominator floor so 0 volume anchors cleanly at the ceiling.
pub const DEFAULT_MIN_TARGET_CREDITS_PER_HR: f64 = 1800.0;
/// Standard read weight (credits per typical RPC request).
pub const DEFAULT_AVG_CREDITS_PER_REQ: f64 = 2.0;
/// Reference Helius Developer low-utilization effective cost ($49 / 5.74k reqs = $8.5366 per 1k reqs).
pub const HELIUS_LOW_UTIL_USD_PER_1K: f64 = 8.54;
/// Reference SOL price used to match holo-gw's 35 lamports/cr at $0.000005/cr.
pub const SOL_USD_REF: f64 = 1e9 * DEFAULT_FLOOR_USD_PER_CREDIT / 35.0;

pub const METHOD_MULT_MIN: f64 = 0.85;
pub const METHOD_MULT_MAX: f64 = 3.0;
pub const CALLER_TIER_MIN: f64 = 0.55;
pub const CALLER_TIER_MAX: f64 = 1.35;
pub const MAX_GET_MULTIPLE_ACCOUNTS_KEYS: usize = 10_000;
pub const UPSTREAM_GMA_CHUNK_SIZE: usize = 100;
pub const MAX_GET_SIGNATURE_STATUSES_SIGS: usize = 10_000;
pub const UPSTREAM_SIG_STATUS_CHUNK_SIZE: usize = 256;
pub const MAX_GET_SIGNATURES_FOR_ADDRESS_LIMIT: usize = 10_000;
pub const UPSTREAM_SIGS_FOR_ADDR_PAGE_SIZE: usize = 1_000;
pub const MAX_GET_BLOCKS_SPAN: u64 = 5_000_000;
pub const UPSTREAM_GET_BLOCKS_WINDOW: u64 = 500_000;
pub const MAX_ETH_GET_LOGS_SPAN: u64 = 500_000;
pub const UPSTREAM_ETH_GET_LOGS_CHUNK: u64 = 5_000;
pub const MAX_JSONRPC_BATCH_SIZE: usize = 500;
pub const STREAM_BYTES_PER_CREDIT: u64 = 65_536; // 1 cr / 64 KiB = 16 cr/MB

/// Ingress + egress byte metering for gRPC / LaserStream / WSS streams:
/// `ceil((ingressBytes + egressBytes) / 65536)` credits (`1 cr / 64 KiB` = `16 cr/MB`).
pub fn compute_stream_byte_credits(ingress_bytes: u64, egress_bytes: u64) -> u64 {
    let total = ingress_bytes.saturating_add(egress_bytes);
    if total == 0 {
        return 0;
    }
    total.div_ceil(STREAM_BYTES_PER_CREDIT)
}

pub const STREAM_MESSAGES_PER_CREDIT: u64 = 100;

/// Running usage of one stream. Every transport charges through this, so the price is the same on all.
#[derive(Debug, Default)]
pub struct StreamUsage {
    bytes: u64,
    messages: u64,
    paid: u64,
}

impl StreamUsage {
    /// Usage whose opening price already covers the first 64 KiB, as for a single call.
    pub fn with_first_block_paid() -> Self {
        Self { paid: 1, ..Self::default() }
    }

    /// Adds bytes (either direction) and received messages, and returns the credits now due.
    /// Unpaid credits stay due until [`Self::mark_paid`].
    pub fn add(&mut self, bytes: u64, messages: u64) -> u64 {
        self.bytes += bytes;
        self.messages += messages;
        (compute_stream_byte_credits(self.bytes, 0) + self.messages / STREAM_MESSAGES_PER_CREDIT)
            .saturating_sub(self.paid)
    }

    pub fn mark_paid(&mut self, credits: u64) {
        self.paid += credits;
    }
}

/// Live USD per GB (16,000 credits/GB at 16 cr/MB): `$0.80/GB` at cold-start `$0.00005/cr`,
/// scaling smoothly down to `$0.08/GB` at floor `$0.000005/cr`.
pub fn compute_stream_usd_per_gb(live_usd_per_credit: f64) -> f64 {
    16_000.0 * live_usd_per_credit
}

/// Proportional credit weight for uncapped `getMultipleAccounts` (up to 10,000 keys):
/// `baseRead(1) + ceil(max(1, keyCount) / 10)`.
pub fn get_multiple_accounts_credits(key_count: usize) -> u64 {
    let n = key_count.max(1) as u64;
    1 + n.div_ceil(10)
}

/// Proportional credit weight for uncapped `getSignatureStatuses` (up to 10,000 sigs):
/// `1 + ceil(max(1, sigCount) / 32)`.
pub fn get_signature_statuses_credits(sig_count: usize) -> u64 {
    let n = sig_count.max(1) as u64;
    1 + n.div_ceil(32)
}

/// Proportional credit weight for uncapped `getSignaturesForAddress` (up to limit=10,000):
/// `3 * ceil(max(1, limit) / 1000)` (3 cr per 1,000-sig page).
pub fn get_signatures_for_address_credits(limit: usize) -> u64 {
    let n = limit.max(1) as u64;
    3 * n.div_ceil(UPSTREAM_SIGS_FOR_ADDR_PAGE_SIZE as u64)
}

/// Proportional credit weight for uncapped `getBlocks` (auto-split into <= 500,000-slot windows):
/// `5 * ceil(max(1, slotSpan) / 500_000)`.
pub fn get_blocks_credits(slot_span: u64) -> u64 {
    let n = slot_span.max(1);
    5 * n.div_ceil(UPSTREAM_GET_BLOCKS_WINDOW)
}

/// Proportional credit weight for uncapped `eth_getLogs` (auto-split into <= 5,000-block chunks):
/// `3 * ceil(max(1, blockSpan) / 5_000)`.
pub fn eth_get_logs_credits(block_span: u64) -> u64 {
    let n = block_span.max(1);
    3 * n.div_ceil(UPSTREAM_ETH_GET_LOGS_CHUNK)
}

/// Effective credit weight for a method with optional uncapped work quantity
/// (`keyCount` for `getMultipleAccounts`, `sigCount` for `getSignatureStatuses`,
/// `limit` for `getSignaturesForAddress`, `slotSpan` for `getBlocks`, `blockSpan` for `eth_getLogs`).
pub fn effective_method_credits(method: &str, cache_hit: bool, work_units: Option<u64>) -> (MethodClass, u64) {
    if cache_hit {
        return (MethodClass::CacheHit, MethodClass::CacheHit.credit_weight());
    }
    if let Some(n) = work_units {
        match method {
            "getMultipleAccounts" => return (MethodClass::StandardRead, get_multiple_accounts_credits(n as usize)),
            "getSignatureStatuses" => return (MethodClass::StandardRead, get_signature_statuses_credits(n as usize)),
            "getSignaturesForAddress" => {
                return (MethodClass::StandardRead, get_signatures_for_address_credits(n as usize));
            }
            "getBlocks" => return (MethodClass::StandardRead, get_blocks_credits(n)),
            "eth_getLogs" => return (MethodClass::StandardRead, eth_get_logs_credits(n)),
            _ => {}
        }
    }
    classify_method_weight(method, false)
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MethodUsageStats {
    pub calls_per_min: f64,
    pub ewma_exec_ms: f64,
    pub ewma_resp_bytes: f64,
    pub cache_hit_rate: f64,
    pub upstream_429_rate: f64,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CallerUsageStats {
    pub ewma_credits_per_hr: f64,
    pub ewma_calls_per_min: f64,
    pub ewma_cache_hit_rate: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CallFeeQuote {
    pub method: String,
    pub method_class: MethodClass,
    pub effective_credits: u64,
    pub live_usd_per_credit: f64,
    pub method_usage_mult: f64,
    pub caller_tier_mult: f64,
    pub min_positive_margin_floor_usd: f64,
    pub fee_per_call_usd: f64,
    pub fee_per_1k_calls_usd: f64,
    pub usdc_micro_amount: u64,
    pub sol_lamports_amount: u64,
}

pub fn is_heavy_method(method: &str) -> bool {
    matches!(
        method,
        "getProgramAccounts"
            | "getProgramAccountsV2"
            | "getTokenAccountsByOwner"
            | "getTokenAccountsByDelegate"
            | "sendTransaction"
            | "sendBundle"
    )
}

/// Real-time per-method usage & congestion multiplier in `[0.85, 3.0]`.
/// Cool/cached methods discount down to `0.85x`; spiking latency, bytes, call rate,
/// or upstream 429 pressure surges smoothly up to `3.0x`.
pub fn compute_method_usage_mult(stats: &MethodUsageStats, heavy_method: bool) -> f64 {
    let cache_rate = if stats.cache_hit_rate.is_finite() {
        stats.cache_hit_rate.clamp(0.0, 1.0)
    } else {
        0.0
    };
    let exec_ms = if stats.ewma_exec_ms.is_finite() && stats.ewma_exec_ms > 0.0 {
        stats.ewma_exec_ms
    } else {
        0.0
    };
    let resp_bytes = if stats.ewma_resp_bytes.is_finite() && stats.ewma_resp_bytes > 0.0 {
        stats.ewma_resp_bytes
    } else {
        0.0
    };
    let cpm = if stats.calls_per_min.is_finite() && stats.calls_per_min > 0.0 {
        stats.calls_per_min
    } else {
        0.0
    };
    let rate_429 = if stats.upstream_429_rate.is_finite() {
        stats.upstream_429_rate.clamp(0.0, 1.0)
    } else {
        0.0
    };

    let cache_discount = 0.15 * cache_rate;
    let latency_surge = 0.35 * ((exec_ms - 150.0) / 500.0).clamp(0.0, 2.0);
    let bytes_surge = 0.30 * ((resp_bytes - 32_768.0) / 262_144.0).clamp(0.0, 2.0);
    let (cpm_base, cpm_span) = if heavy_method { (30.0, 60.0) } else { (300.0, 600.0) };
    let rate_surge = 0.25 * ((cpm - cpm_base) / cpm_span).clamp(0.0, 2.5);
    let throttle_surge = 1.80 * rate_429;

    (1.0 - cache_discount + latency_surge + bytes_surge + rate_surge + throttle_surge)
        .clamp(METHOD_MULT_MIN, METHOD_MULT_MAX)
}

/// Real-time caller volume tier multiplier in `[0.55, 1.35]`.
/// Sustained paying agents step down smoothly `1.0x -> 0.55x`; uncached burst spikes pay live surge.
pub fn compute_caller_tier_mult(stats: &CallerUsageStats) -> f64 {
    let credits_hr = if stats.ewma_credits_per_hr.is_finite() && stats.ewma_credits_per_hr > 0.0 {
        stats.ewma_credits_per_hr
    } else {
        0.0
    };
    let cpm = if stats.ewma_calls_per_min.is_finite() && stats.ewma_calls_per_min > 0.0 {
        stats.ewma_calls_per_min
    } else {
        0.0
    };
    let cache_rate = if stats.ewma_cache_hit_rate.is_finite() {
        stats.ewma_cache_hit_rate.clamp(0.0, 1.0)
    } else {
        0.0
    };

    let denom = (1.0_f64 + 50_000.0 / 250.0).log10();
    let vol_factor = ((1.0 + credits_hr / 250.0).log10() / denom).clamp(0.0, 1.0);
    let base_tier = 1.0 - 0.45 * vol_factor;

    let uncached_burst = if cpm > 120.0 && cache_rate < 0.25 {
        ((cpm - 120.0) / 240.0).clamp(0.0, 1.0) * (1.0 - cache_rate) * 0.35
    } else {
        0.0
    };

    (base_tier + uncached_burst).clamp(CALLER_TIER_MIN, CALLER_TIER_MAX)
}

/// Computes exact real-time fee-per-call in USD and payment rail base units:
/// `max(minPositiveMarginFloor, effectiveCredits * liveUsdPerCredit * methodUsageMult * callerTierMult)`
pub fn compute_fee_per_call(
    method: &str,
    cache_hit: bool,
    live_usd_per_credit: f64,
    method_stats: &MethodUsageStats,
    caller_stats: &CallerUsageStats,
    cfg: &DynamicPricingConfig,
) -> CallFeeQuote {
    compute_fee_per_call_with_units(
        method,
        cache_hit,
        None,
        live_usd_per_credit,
        method_stats,
        caller_stats,
        cfg,
    )
}

pub fn compute_fee_per_call_with_units(
    method: &str,
    cache_hit: bool,
    work_units: Option<u64>,
    live_usd_per_credit: f64,
    method_stats: &MethodUsageStats,
    caller_stats: &CallerUsageStats,
    cfg: &DynamicPricingConfig,
) -> CallFeeQuote {
    let (method_class, effective_credits) = effective_method_credits(method, cache_hit, work_units);
    let method_usage_mult = compute_method_usage_mult(method_stats, is_heavy_method(method));
    let caller_tier_mult = compute_caller_tier_mult(caller_stats);

    let min_positive_margin_floor_usd = (effective_credits as f64) * cfg.floor_usd_per_credit;
    let raw_fee_usd =
        (effective_credits as f64) * live_usd_per_credit * method_usage_mult * caller_tier_mult;
    let fee_per_call_usd = raw_fee_usd.max(min_positive_margin_floor_usd);
    let usdc_micro_amount = (fee_per_call_usd * 1_000_000.0).ceil().max(1.0) as u64;
    let sol_lamports_amount = ((fee_per_call_usd / SOL_USD_REF) * 1e9)
        .ceil()
        .max(1.0) as u64;

    CallFeeQuote {
        method: method.to_string(),
        method_class,
        effective_credits,
        live_usd_per_credit,
        method_usage_mult,
        caller_tier_mult,
        min_positive_margin_floor_usd,
        fee_per_call_usd,
        fee_per_1k_calls_usd: fee_per_call_usd * 1000.0,
        usdc_micro_amount,
        sol_lamports_amount,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MethodClass {
    CacheHit,
    StandardRead,
    GetTokenAccountsByOwner,
    GetProgramAccounts,
    SendTransaction,
}

impl MethodClass {
    pub const fn credit_weight(self) -> u64 {
        match self {
            Self::CacheHit => 1,
            Self::StandardRead => 2,
            Self::GetTokenAccountsByOwner => 5,
            Self::GetProgramAccounts => 25,
            Self::SendTransaction => 10,
        }
    }
}

pub fn classify_method_weight(method: &str, cache_hit: bool) -> (MethodClass, u64) {
    if cache_hit {
        return (MethodClass::CacheHit, MethodClass::CacheHit.credit_weight());
    }
    let class = match method {
        "getTokenAccountsByOwner"
        | "getTokenAccountsByDelegate"
        | "getTokenLargestAccounts" => MethodClass::GetTokenAccountsByOwner,
        "getProgramAccounts" | "getProgramAccountsV2" => MethodClass::GetProgramAccounts,
        "sendTransaction" | "sendBundle" => MethodClass::SendTransaction,
        _ => MethodClass::StandardRead,
    };
    (class, class.credit_weight())
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DynamicPricingConfig {
    pub target_margin: f64,
    pub floor_usd_per_credit: f64,
    pub ceiling_usd_per_credit: f64,
    pub min_target_credits_per_hr: f64,
    pub avg_credits_per_req: f64,
}

impl Default for DynamicPricingConfig {
    fn default() -> Self {
        Self {
            target_margin: DEFAULT_TARGET_MARGIN,
            floor_usd_per_credit: DEFAULT_FLOOR_USD_PER_CREDIT,
            ceiling_usd_per_credit: DEFAULT_CEILING_USD_PER_CREDIT,
            min_target_credits_per_hr: DEFAULT_MIN_TARGET_CREDITS_PER_HR,
            avg_credits_per_req: DEFAULT_AVG_CREDITS_PER_REQ,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InfraTierProgress {
    pub id: String,
    pub label: String,
    pub monthly_usd: f64,
    pub hourly_burn_usd: f64,
    pub status: String,
    pub break_even_credits_per_hr: f64,
    pub break_even_rps: f64,
    pub static_break_even_rps: f64,
    pub speedup_vs_static: f64,
    pub promotion_progress_pct: f64,
    pub promoted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DynamicPricingSnapshot {
    pub live_usd_per_credit: f64,
    pub micro_usdc_per_credit: u64,
    pub lamports_per_credit: u64,
    pub effective_cost_per_1k: f64,
    pub effective_cost_per_1k_credits: f64,
    pub vs_helius_low_util_multiplier: f64,
    pub live_burn_usd_per_hr: f64,
    pub ewma_credits_per_hr: f64,
    pub live_rev_usd_per_hr: f64,
    pub net_run_rate_usd_per_hr: f64,
    pub target_margin: f64,
    pub floor_usd_per_credit: f64,
    pub ceiling_usd_per_credit: f64,
    pub min_target_credits_per_hr: f64,
    pub session_credits_per_usd: u64,
    pub tiers: Vec<InfraTierProgress>,
}

/// Pure real-time dynamic break-even credit price formula:
/// `clamp(floor, (burnUsdPerHr * targetMargin) / max(ewmaCreditsPerHr, minTargetCreditsPerHr), ceiling)`
pub fn compute_usd_per_credit(
    burn_usd_per_hr: f64,
    ewma_credits_per_hr: f64,
    cfg: &DynamicPricingConfig,
) -> f64 {
    let safe_burn = if burn_usd_per_hr.is_finite() && burn_usd_per_hr > 0.0 {
        burn_usd_per_hr
    } else {
        HELIUS_EDGE_BURN_USD_PER_HR
    };
    let safe_ewma = if ewma_credits_per_hr.is_finite() && ewma_credits_per_hr > 0.0 {
        ewma_credits_per_hr
    } else {
        0.0
    };
    let denom = safe_ewma.max(cfg.min_target_credits_per_hr.max(1.0));
    let raw = (safe_burn * cfg.target_margin) / denom;
    raw.clamp(cfg.floor_usd_per_credit, cfg.ceiling_usd_per_credit)
}

/// Time-decayed EWMA velocity update (credits/hour) with configurable half-life in seconds.
pub fn update_ewma_credits_per_hr(
    prev_ewma_credits_per_hr: f64,
    credits_delta: f64,
    dt_secs: f64,
    half_life_secs: f64,
) -> f64 {
    let prev = if prev_ewma_credits_per_hr.is_finite() && prev_ewma_credits_per_hr > 0.0 {
        prev_ewma_credits_per_hr
    } else {
        0.0
    };
    let delta = if credits_delta.is_finite() && credits_delta > 0.0 {
        credits_delta
    } else {
        0.0
    };
    let dt = if dt_secs.is_finite() && dt_secs > 0.0 {
        dt_secs
    } else {
        1.0
    };
    let hl = if half_life_secs.is_finite() && half_life_secs > 1.0 {
        half_life_secs
    } else {
        300.0
    };
    let decay = 0.5_f64.powf(dt / hl);
    // Contribution of an impulse of `delta` credits integrated over EWMA window with decay constant ln(2)/hl:
    // steady state for rate R cr/s is R * 3600 = (delta / dt) * 3600 * (1 - decay) + prev * decay.
    let instant_rate_per_hr = (delta / dt) * 3600.0;
    let next = prev * decay + instant_rate_per_hr * (1.0 - decay);
    if next.is_finite() && next >= 0.0 {
        next
    } else {
        0.0
    }
}

pub fn build_tier_progress(
    id: &str,
    label: &str,
    monthly_usd: f64,
    status: &str,
    live_usd_per_credit: f64,
    live_rev_usd_per_hr: f64,
    cfg: &DynamicPricingConfig,
) -> InfraTierProgress {
    let hourly_burn_usd = monthly_usd / HOURS_PER_MONTH;
    let break_even_credits_per_hr = hourly_burn_usd / live_usd_per_credit;
    let avg_cr = cfg.avg_credits_per_req.max(1.0);
    let break_even_rps = break_even_credits_per_hr / (3600.0 * avg_cr);
    let static_break_even_rps = (hourly_burn_usd / cfg.floor_usd_per_credit) / (3600.0 * avg_cr);
    let speedup_vs_static = if break_even_rps > 0.0 {
        static_break_even_rps / break_even_rps
    } else {
        1.0
    };
    let raw_pct = if hourly_burn_usd > 0.0 {
        (live_rev_usd_per_hr / hourly_burn_usd) * 100.0
    } else {
        100.0
    };
    let promotion_progress_pct = raw_pct.clamp(0.0, 100.0);
    InfraTierProgress {
        id: id.to_string(),
        label: label.to_string(),
        monthly_usd,
        hourly_burn_usd,
        status: status.to_string(),
        break_even_credits_per_hr,
        break_even_rps,
        static_break_even_rps,
        speedup_vs_static,
        promotion_progress_pct,
        promoted: live_rev_usd_per_hr >= hourly_burn_usd,
    }
}

pub fn compute_pricing_snapshot(
    live_burn_usd_per_hr: f64,
    ewma_credits_per_hr: f64,
    extra_settled_rev_usd_per_hr: f64,
    bare_metal_active: bool,
    cfg: &DynamicPricingConfig,
) -> DynamicPricingSnapshot {
    let live_usd_per_credit = compute_usd_per_credit(live_burn_usd_per_hr, ewma_credits_per_hr, cfg);
    let micro_usdc_per_credit = (live_usd_per_credit * 1_000_000.0).round().max(1.0) as u64;
    let lamports_per_credit = ((live_usd_per_credit / SOL_USD_REF) * 1e9)
        .round()
        .max(1.0) as u64;
    let effective_cost_per_1k_credits = live_usd_per_credit * 1000.0;
    let effective_cost_per_1k = live_usd_per_credit * cfg.avg_credits_per_req.max(1.0) * 1000.0;
    let vs_helius_low_util_multiplier = if effective_cost_per_1k > 0.0 {
        HELIUS_LOW_UTIL_USD_PER_1K / effective_cost_per_1k
    } else {
        0.0
    };

    let safe_ewma = if ewma_credits_per_hr.is_finite() && ewma_credits_per_hr > 0.0 {
        ewma_credits_per_hr
    } else {
        0.0
    };
    let safe_extra = if extra_settled_rev_usd_per_hr.is_finite() && extra_settled_rev_usd_per_hr > 0.0 {
        extra_settled_rev_usd_per_hr
    } else {
        0.0
    };
    let live_rev_usd_per_hr = safe_ewma * live_usd_per_credit + safe_extra;
    let net_run_rate_usd_per_hr = live_rev_usd_per_hr - live_burn_usd_per_hr;
    let session_credits_per_usd = (1.0 / live_usd_per_credit).round().max(1.0) as u64;

    let bm_status = if bare_metal_active {
        "LIVE"
    } else {
        "STANDBY: bare-metal promotes at 100% break-even"
    };

    let tiers = vec![
        build_tier_progress(
            "helius-edge",
            "Helius Edge ($49/mo)",
            HELIUS_EDGE_MONTHLY_USD,
            "LIVE",
            live_usd_per_credit,
            live_rev_usd_per_hr,
            cfg,
        ),
        build_tier_progress(
            "cherry-9900x",
            "Cherry Ryzen 9 9900X ($229.32/mo)",
            CHERRY_9900X_MONTHLY_USD,
            bm_status,
            live_usd_per_credit,
            live_rev_usd_per_hr,
            cfg,
        ),
        build_tier_progress(
            "cherry-7965wx",
            "Cherry 7965WX ($1,145/mo)",
            CHERRY_7965WX_MONTHLY_USD,
            bm_status,
            live_usd_per_credit,
            live_rev_usd_per_hr,
            cfg,
        ),
    ];

    DynamicPricingSnapshot {
        live_usd_per_credit,
        micro_usdc_per_credit,
        lamports_per_credit,
        effective_cost_per_1k,
        effective_cost_per_1k_credits,
        vs_helius_low_util_multiplier,
        live_burn_usd_per_hr,
        ewma_credits_per_hr: safe_ewma,
        live_rev_usd_per_hr,
        net_run_rate_usd_per_hr,
        target_margin: cfg.target_margin,
        floor_usd_per_credit: cfg.floor_usd_per_credit,
        ceiling_usd_per_credit: cfg.ceiling_usd_per_credit,
        min_target_credits_per_hr: cfg.min_target_credits_per_hr,
        session_credits_per_usd,
        tiers,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cold_start_clamps_to_ceiling_and_cuts_breakeven_rps_10x() {
        let cfg = DynamicPricingConfig::default();
        let snap = compute_pricing_snapshot(HELIUS_EDGE_BURN_USD_PER_HR, 0.0, 0.0, false, &cfg);

        assert!((snap.live_usd_per_credit - DEFAULT_CEILING_USD_PER_CREDIT).abs() < 1e-12);
        assert_eq!(snap.micro_usdc_per_credit, 50);
        assert_eq!(snap.lamports_per_credit, 350);
        assert!((snap.effective_cost_per_1k - 0.10).abs() < 1e-9);
        assert!(snap.vs_helius_low_util_multiplier > 80.0);

        let helius = &snap.tiers[0];
        assert_eq!(helius.id, "helius-edge");
        assert!((helius.speedup_vs_static - 10.0).abs() < 1e-6);
        assert!(helius.break_even_rps < 0.20);
        assert!((helius.static_break_even_rps - 1.890432).abs() < 0.001);

        let cherry_9900x = &snap.tiers[1];
        assert_eq!(cherry_9900x.id, "cherry-9900x");
        assert!(cherry_9900x.break_even_rps < 0.90);
        assert_eq!(cherry_9900x.promotion_progress_pct, 0.0);
        assert!(!cherry_9900x.promoted);

        let cherry_7965wx = &snap.tiers[2];
        assert_eq!(cherry_7965wx.id, "cherry-7965wx");
        assert!(cherry_7965wx.break_even_rps < 4.50);
    }

    #[test]
    fn high_volume_drops_smoothly_to_positive_margin_floor() {
        let cfg = DynamicPricingConfig::default();
        let mid = compute_usd_per_credit(HELIUS_EDGE_BURN_USD_PER_HR, 5_000.0, &cfg);
        assert!(mid > cfg.floor_usd_per_credit && mid < cfg.ceiling_usd_per_credit);

        let high = compute_usd_per_credit(HELIUS_EDGE_BURN_USD_PER_HR, 200_000.0, &cfg);
        assert!((high - cfg.floor_usd_per_credit).abs() < 1e-12);
        // Floor $0.000005/cr strictly exceeds Helius marginal $0.0000049/cr
        assert!(high > HELIUS_EDGE_MONTHLY_USD / 10_000_000.0);

        let snap = compute_pricing_snapshot(HELIUS_EDGE_BURN_USD_PER_HR, 200_000.0, 0.0, false, &cfg);
        assert_eq!(snap.micro_usdc_per_credit, 5);
        assert_eq!(snap.lamports_per_credit, 35);
        assert!(snap.tiers[0].promoted);
        assert!(snap.tiers[1].promoted);
        assert!(!snap.tiers[2].promoted);
    }

    #[test]
    fn method_weights_match_spec() {
        assert_eq!(classify_method_weight("getSlot", true), (MethodClass::CacheHit, 1));
        assert_eq!(classify_method_weight("getSlot", false), (MethodClass::StandardRead, 2));
        assert_eq!(
            classify_method_weight("getTokenAccountsByOwner", false),
            (MethodClass::GetTokenAccountsByOwner, 5)
        );
        assert_eq!(
            classify_method_weight("getProgramAccounts", false),
            (MethodClass::GetProgramAccounts, 25)
        );
        assert_eq!(
            classify_method_weight("sendTransaction", false),
            (MethodClass::SendTransaction, 10)
        );
    }

    #[test]
    fn ewma_converges_to_constant_credit_rate() {
        let mut ewma = 0.0;
        // 10 credits every 1 second = 36,000 credits/hr
        for _ in 0..3000 {
            ewma = update_ewma_credits_per_hr(ewma, 10.0, 1.0, 60.0);
        }
        assert!((ewma - 36_000.0).abs() < 1.0, "ewma={ewma}");
    }

    #[test]
    fn method_usage_mult_discounts_cached_and_surges_under_load() {
        let cool = MethodUsageStats {
            calls_per_min: 10.0,
            ewma_exec_ms: 8.0,
            ewma_resp_bytes: 512.0,
            cache_hit_rate: 1.0,
            upstream_429_rate: 0.0,
        };
        assert!((compute_method_usage_mult(&cool, false) - 0.85).abs() < 1e-9);

        let congested = MethodUsageStats {
            calls_per_min: 180.0,
            ewma_exec_ms: 950.0,
            ewma_resp_bytes: 600_000.0,
            cache_hit_rate: 0.0,
            upstream_429_rate: 0.5,
        };
        assert!((compute_method_usage_mult(&congested, true) - 3.0).abs() < 1e-9);
    }

    #[test]
    fn caller_tier_discounts_sustained_payers_and_clamps_fee_above_floor() {
        let cfg = DynamicPricingConfig::default();
        let cold = CallerUsageStats::default();
        assert!((compute_caller_tier_mult(&cold) - 1.0).abs() < 1e-9);

        let whale = CallerUsageStats {
            ewma_credits_per_hr: 80_000.0,
            ewma_calls_per_min: 60.0,
            ewma_cache_hit_rate: 0.6,
        };
        assert!((compute_caller_tier_mult(&whale) - 0.55).abs() < 1e-9);

        // Even at floor usdPerCredit with 0.85x method mult and 0.55x caller mult,
        // fee_per_call_usd MUST stay >= effective_credits * floor_usd_per_credit!
        let cool = MethodUsageStats {
            cache_hit_rate: 1.0,
            ..Default::default()
        };
        let quote = compute_fee_per_call(
            "getSlot",
            false,
            DEFAULT_FLOOR_USD_PER_CREDIT,
            &cool,
            &whale,
            &cfg,
        );
        assert!((quote.fee_per_call_usd - 2.0 * DEFAULT_FLOOR_USD_PER_CREDIT).abs() < 1e-12);
    }

    #[test]
    fn uncapped_methods_scale_proportionally_by_actual_work() {
        let cfg = DynamicPricingConfig::default();
        let m = MethodUsageStats::default();
        let c = CallerUsageStats::default();

        // 1. getMultipleAccounts
        let q1 = compute_fee_per_call_with_units("getMultipleAccounts", false, Some(1), DEFAULT_CEILING_USD_PER_CREDIT, &m, &c, &cfg);
        let q100 = compute_fee_per_call_with_units("getMultipleAccounts", false, Some(100), DEFAULT_CEILING_USD_PER_CREDIT, &m, &c, &cfg);
        let q500 = compute_fee_per_call_with_units("getMultipleAccounts", false, Some(500), DEFAULT_CEILING_USD_PER_CREDIT, &m, &c, &cfg);
        let q2500 = compute_fee_per_call_with_units("getMultipleAccounts", false, Some(2500), DEFAULT_CEILING_USD_PER_CREDIT, &m, &c, &cfg);
        assert_eq!((q1.effective_credits, q100.effective_credits, q500.effective_credits, q2500.effective_credits), (2, 11, 51, 251));
        assert_eq!(q500.usdc_micro_amount, 51 * 50);

        // 2. getSignatureStatuses
        let s256 = compute_fee_per_call_with_units("getSignatureStatuses", false, Some(256), DEFAULT_CEILING_USD_PER_CREDIT, &m, &c, &cfg);
        let s1000 = compute_fee_per_call_with_units("getSignatureStatuses", false, Some(1000), DEFAULT_CEILING_USD_PER_CREDIT, &m, &c, &cfg);
        assert_eq!((s256.effective_credits, s1000.effective_credits), (9, 33));

        // 3. getSignaturesForAddress
        let a1000 = compute_fee_per_call_with_units("getSignaturesForAddress", false, Some(1000), DEFAULT_CEILING_USD_PER_CREDIT, &m, &c, &cfg);
        let a3500 = compute_fee_per_call_with_units("getSignaturesForAddress", false, Some(3500), DEFAULT_CEILING_USD_PER_CREDIT, &m, &c, &cfg);
        assert_eq!((a1000.effective_credits, a3500.effective_credits), (3, 12));

        // 4. getBlocks
        let b500k = compute_fee_per_call_with_units("getBlocks", false, Some(500_000), DEFAULT_CEILING_USD_PER_CREDIT, &m, &c, &cfg);
        let b1200k = compute_fee_per_call_with_units("getBlocks", false, Some(1_200_000), DEFAULT_CEILING_USD_PER_CREDIT, &m, &c, &cfg);
        assert_eq!((b500k.effective_credits, b1200k.effective_credits), (5, 15));

        // 5. eth_getLogs
        let e5k = compute_fee_per_call_with_units("eth_getLogs", false, Some(5_000), DEFAULT_CEILING_USD_PER_CREDIT, &m, &c, &cfg);
        let e25k = compute_fee_per_call_with_units("eth_getLogs", false, Some(25_000), DEFAULT_CEILING_USD_PER_CREDIT, &m, &c, &cfg);
        assert_eq!((e5k.effective_credits, e25k.effective_credits), (3, 15));
    }

    #[test]
    fn stream_usage_charges_started_blocks_once_and_keeps_debts() {
        let mut u = StreamUsage::default();
        assert_eq!(u.add(1, 0), 1, "a started block is due at once");
        assert_eq!(u.add(0, 0), 1, "and stays due until paid");
        u.mark_paid(1);
        assert_eq!(u.add(65_535, 99), 0);
        assert_eq!(u.add(1, 1), 2, "next block and the hundredth message");
        let mut call = StreamUsage::with_first_block_paid();
        assert_eq!(call.add(65_536, 1), 0);
        assert_eq!(call.add(1, 0), 1);
    }

    #[test]
    fn stream_ingress_egress_byte_metering_scales_from_080_to_008_per_gb() {
        assert_eq!(compute_stream_byte_credits(0, 0), 0);
        assert_eq!(compute_stream_byte_credits(1024, 64_512), 1);
        assert_eq!(compute_stream_byte_credits(1024, 64_513), 2);
        assert_eq!(compute_stream_byte_credits(0, 1_048_576), 16);
        assert!((compute_stream_usd_per_gb(DEFAULT_CEILING_USD_PER_CREDIT) - 0.80).abs() < 1e-9);
        assert!((compute_stream_usd_per_gb(DEFAULT_FLOOR_USD_PER_CREDIT) - 0.08).abs() < 1e-9);
    }
}
