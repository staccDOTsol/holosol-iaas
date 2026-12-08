//! Serves `GET /x402.js` — a ~4 KB zero-dependency drop-in browser shim so ANY dApp can delegate
//! Solana RPC & WebSocket payments directly to users simply by setting its RPC to `https://rpc.holosol.xyz`
//! and adding ONE tag: `<script src="https://rpc.holosol.xyz/x402.js" data-app="torosol.fun"></script>`.

use crate::state::AppState;
use axum::{
    extract::State,
    http::{HeaderValue, StatusCode},
    response::{IntoResponse, Response},
};
use std::sync::Arc;

pub async fn handle_x402_browser_script(State(state): State<Arc<AppState>>) -> Response {
    let public_url = state.cfg.public_url.trim_end_matches('/');
    let js = format!(
        r#"(function(){{
  if (window.__HOLOSOL_X402_INSTALLED__) return;
  window.__HOLOSOL_X402_INSTALLED__ = true;
  const scriptEl = document.currentScript;
  const ORIGIN = new URL((scriptEl && scriptEl.dataset.rpc) || "{public_url}").origin;
  const APP_ID = (scriptEl && scriptEl.dataset.app) || location.hostname || "default";
  const STORAGE_KEY = "holosol_x402_session_v2";
  const origFetch = window.fetch.bind(window);
  const OrigWS = window.WebSocket;
  let inflightPay = null;

  function b64DecodeJson(b64) {{
    const norm = b64.trim().replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(atob(norm));
  }}
  function b64EncodeJson(obj) {{
    return btoa(unescape(encodeURIComponent(JSON.stringify(obj))));
  }}
  function isTargetUrl(u) {{
    try {{
      const parsed = new URL(u, location.href);
      return parsed.origin === ORIGIN || parsed.origin === ORIGIN.replace(/^https:/, "wss:").replace(/^http:/, "ws:");
    }} catch {{ return false; }}
  }}
  function appendAppParam(u) {{
    try {{
      const parsed = new URL(u, location.href);
      if (!parsed.searchParams.has("app")) parsed.searchParams.set("app", APP_ID);
      return parsed.toString();
    }} catch {{ return u; }}
  }}

  // Try zero-cost returning wallet auth via CAIP-122 SIGN-IN-WITH-X before requesting payment
  async function trySiwx(pr) {{
    const sol = window.solana || window.phantom?.solana || window.backpack?.solana;
    const siwx = pr?.extensions?.["sign-in-with-x"];
    if (!sol || !sol.isConnected || !sol.publicKey || !sol.signMessage || !siwx?.info) return null;
    const info = siwx.info;
    const addr = sol.publicKey.toBase58();
    const msg = `${{info.domain}} wants you to sign in with your Solana account:\n${{addr}}\n\n${{info.statement || "Sign in"}}\n\nURI: ${{info.uri}}\nVersion: ${{info.version}}\nChain ID: solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp\nNonce: ${{info.nonce}}\nIssued At: ${{info.issuedAt}}`;
    const signed = await sol.signMessage(new TextEncoder().encode(msg), "utf8");
    const sigBytes = signed.signature || signed;
    // Minimal base58 encoder for browser zero-dep signature encoding
    const ALPH = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    let n = 0n;
    for (const b of sigBytes) n = (n << 8n) + BigInt(b);
    let out = "";
    while (n > 0n) {{ out = ALPH[Number(n % 58n)] + out; n /= 58n; }}
    for (const b of sigBytes) {{ if (b === 0) out = "1" + out; else break; }}
    return b64EncodeJson({{
      domain: info.domain, address: addr, uri: info.uri, version: info.version,
      chainId: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", type: "ed25519",
      nonce: info.nonce, issuedAt: info.issuedAt, statement: info.statement, signature: out
    }});
  }}

  async function acquireSessionOrPayment(pr) {{
    if (inflightPay) return inflightPay;
    inflightPay = (async () => {{
      // 1. Custom dApp handler hook if installed (`window.holosolX402PayHandler`)
      if (typeof window.holosolX402PayHandler === "function") {{
        return {{ header: "PAYMENT-SIGNATURE", value: b64EncodeJson(await window.holosolX402PayHandler(pr)) }};
      }}
      // 2. Try zero-cost returning wallet SIWX
      try {{
        const siwxHdr = await trySiwx(pr);
        if (siwxHdr) return {{ header: "SIGN-IN-WITH-X", value: siwxHdr }};
      }} catch {{}}
      // 3. Emit DOM event so any dApp UI can render its own branded modal or auto-pay
      window.dispatchEvent(new CustomEvent("holosol:payment-required", {{ detail: pr }}));
      return null;
    }})().finally(() => {{ inflightPay = null; }});
    return inflightPay;
  }}

  window.fetch = async function(input, init) {{
    const rawUrl = typeof input === "string" ? input : (input instanceof URL ? input.toString() : input.url);
    if (!isTargetUrl(rawUrl)) return origFetch(input, init);

    const url = appendAppParam(rawUrl);
    const tok = localStorage.getItem(STORAGE_KEY);
    const hdrs = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined));
    if (tok && !hdrs.has("authorization") && !hdrs.has("x-api-key")) {{
      hdrs.set("authorization", "Bearer " + tok);
    }}

    let resp = await origFetch(url, {{ ...init, headers: hdrs }});
    if (resp.status === 402) {{
      const prHdr = resp.headers.get("PAYMENT-REQUIRED");
      if (prHdr) {{
        const pr = b64DecodeJson(prHdr);
        const auth = await acquireSessionOrPayment(pr);
        if (auth) {{
          hdrs.set(auth.header, auth.value);
          resp = await origFetch(url, {{ ...init, headers: hdrs }});
        }}
      }}
    }}
    const payResp = resp.headers.get("PAYMENT-RESPONSE");
    if (payResp) {{
      try {{
        const dec = b64DecodeJson(payResp);
        if (dec.sessionToken) localStorage.setItem(STORAGE_KEY, dec.sessionToken);
      }} catch {{}}
    }}
    return resp;
  }};

  window.WebSocket = function(url, protocols) {{
    if (isTargetUrl(url)) {{
      const tok = localStorage.getItem(STORAGE_KEY);
      if (tok) {{
        const u = new URL(url, location.href);
        if (!u.searchParams.has("api-key") && !u.searchParams.has("ticket")) {{
          u.searchParams.set("api-key", tok);
        }}
        return protocols ? new OrigWS(u.toString(), protocols) : new OrigWS(u.toString());
      }}
    }}
    return protocols ? new OrigWS(url, protocols) : new OrigWS(url);
  }};
  window.WebSocket.prototype = OrigWS.prototype;
  Object.assign(window.WebSocket, OrigWS);
}})();
"#
    );

    let mut resp = (StatusCode::OK, js).into_response();
    resp.headers_mut().insert(
        "content-type",
        HeaderValue::from_static("application/javascript; charset=utf-8"),
    );
    resp.headers_mut().insert(
        "cache-control",
        HeaderValue::from_static("public, max-age=300"),
    );
    resp
}
