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
}
