/** Spending limits and the list of sites allowed to receive credentials or signed payments. */
export const DEFAULT_MAX_PAYMENT_USD = 0.05;
export const DEFAULT_MAX_PAYMENT_SOL = 0.0005;

/** A limit must be a real number of 0 or more. Anything else is an error, never "no limit". */
export function parseLimit(name, value, fallback) {
  if (value === undefined || value === null) return fallback;
  const text = typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : "";
  const n = DECIMAL.test(text) ? Number(text) : NaN;
  if (!Number.isFinite(n)) throw new TypeError(`${name} must be a number of 0 or more`);
  if (canonical(text) !== canonical(String(n))) throw new TypeError(`${name} has more digits than can be kept exactly`);
  return n;
}

const DECIMAL = /^[0-9]+(\.[0-9]+)?(e[+-]?[0-9]+)?$/i;

/** The same value always gives the same text: digits without outer zeros, then the power of ten. */
function canonical(text) {
  const [mantissa, exponent = "0"] = text.toLowerCase().split("e");
  const [whole, fraction = ""] = mantissa.split(".");
  const digits = (whole + fraction).replace(/^0+/, "");
  const kept = digits.replace(/0+$/, "");
  return kept ? `${kept}e${Number(exponent) - fraction.length + digits.length - kept.length}` : "0";
}

/** Quoted amounts are whole, positive base units. */
export function parseAtomicAmount(value) {
  const s = String(value ?? "");
  if (!/^[1-9][0-9]{0,18}$/.test(s)) throw new Error("402 quote has an invalid amount");
  return BigInt(s);
}

/** A limit in whole base units, always rounded down. Uses the decimal digits, so no float error can raise it. */
export function limitToAtomic(limit, decimals) {
  const [mantissa, exponent = "0"] = String(limit).toLowerCase().split("e");
  const [whole, fraction = ""] = mantissa.split(".");
  const shift = Number(exponent) + decimals - fraction.length;
  const digits = BigInt(whole + fraction);
  return shift >= 0 ? digits * 10n ** BigInt(shift) : digits / 10n ** BigInt(-shift);
}

export function assertWithinLimit(amountAtomic, decimals, limit, limitName, symbol) {
  if (amountAtomic > limitToAtomic(limit, decimals)) {
    throw new Error(`Quoted payment ${Number(amountAtomic) / 10 ** decimals} ${symbol} exceeds ${limitName} ${limit}`);
  }
}

/** Without a total of its own, a client may spend this many payments' worth. */
export const DEFAULT_TOTAL_PAYMENTS = 20n;

/**
 * Everything one client may sign for, per asset, until it is created again.
 * `reserve` checks and adds in one step and must run before signing. A reservation is kept after
 * a failed or unclear response, because the signed payment can still settle.
 */
export function createSpendBudget({ maxPaymentUsd, maxPaymentSol, maxTotalUsd, maxTotalSol }) {
  const rail = (name, value, perPayment, decimals, symbol) => {
    const total = parseLimit(name, value, null);
    const max = total === null ? DEFAULT_TOTAL_PAYMENTS * limitToAtomic(perPayment, decimals) : limitToAtomic(total, decimals);
    return { name, max, decimals, symbol, spent: 0n };
  };
  const rails = {
    usdc: rail("maxTotalUsd", maxTotalUsd, maxPaymentUsd, 6, "USDC"),
    sol: rail("maxTotalSol", maxTotalSol, maxPaymentSol, 9, "SOL"),
  };
  return {
    /** Returns a function that undoes the reservation. Call it only if nothing was signed. */
    reserve(asset, amountAtomic) {
      const r = rails[asset];
      if (r.spent + amountAtomic > r.max) {
        const show = (n) => Number(n) / 10 ** r.decimals;
        throw new Error(`Payment of ${show(amountAtomic)} ${r.symbol} would pass the total limit ${r.name} ${show(r.max)}. Already signed: ${show(r.spent)}`);
      }
      r.spent += amountAtomic;
      return () => {
        r.spent -= amountAtomic;
      };
    },
  };
}

export function originOf(url) {
  try {
    const u = new URL(String(url));
    return u.protocol === "https:" || u.protocol === "http:" ? u.origin : null;
  } catch {
    return null;
  }
}

export function isHolosolUrl(url) {
  try {
    const u = new URL(String(url));
    return u.protocol === "https:" && u.port === "" && (u.hostname === "holosol.xyz" || u.hostname.endsWith(".holosol.xyz"));
  } catch {
    return false;
  }
}

/** Holosol over HTTPS, plus any exact origin the caller named. */
export function isTrustedUrl(url, trustedOrigins = []) {
  return isHolosolUrl(url) || trustedOrigins.includes(originOf(url));
}

export function parseTrustedOrigins(list = []) {
  return list.map((entry) => {
    const origin = originOf(entry);
    if (!origin) throw new TypeError(`trustedOrigins entry is not an http(s) URL: ${entry}`);
    return origin;
  });
}
