//! Byte-metered pass-through for our own Yellowstone gRPC plugin.
//!
//! The full Solana stream (every account, transaction, block, entry and slot) comes from a Yellowstone
//! plugin loaded into our own validator. This module sits in front of it, so one credit ledger covers
//! HTTP, WebSocket and gRPC. Frames are forwarded unchanged: decoding them here would silently drop any
//! field our copy of the protocol does not know.
//!
//! Price: 10 credits to open a subscription, then 1 credit per started 64 KiB (both directions together)
//! and 1 credit per 100 messages received. Any other call costs 1 credit, which covers its first 64 KiB.
//! Data is paid for before it is delivered.

use crate::{
    grpc_server::{
        GRPC_SUBSCRIBE_OPEN_CREDITS, GRPC_UNARY_CREDITS, authenticate_grpc_metadata,
        grpc_payment_status,
    },
    state::AppState,
    stream_hub::ActiveStreamGuard,
};
use axum::{Router, extract::State, http::HeaderMap, response::Response};
use bytes::Bytes;
use holo_common::pricing::StreamUsage;
use http_body::{Body as HttpBody, Frame, SizeHint};
use std::{
    pin::Pin,
    sync::{Arc, Mutex},
    task::{Context, Poll},
    time::Duration,
};
use tonic::{
    Code, Status,
    body::Body as TonicBody,
    metadata::MetadataMap,
    transport::{Channel, Endpoint},
};
use tower::ServiceExt;

const SERVICE_PREFIX: &str = "/geyser.Geyser/";

/// Credit headers that must never travel past the gateway.
const PRIVATE_HEADERS: [&str; 5] =
    ["x-token", "x-api-key", "authorization", "payment-signature", "host"];

struct Usage {
    stream: StreamUsage,
    exhausted: bool,
}

/// Running usage of one call, shared by its two directions.
struct Meter {
    state: Arc<AppState>,
    api_key: String,
    usage: Mutex<Usage>,
}

impl Meter {
    /// Records usage and debits whatever became due. `false` means the balance ran out.
    fn add(&self, bytes: u64, messages: u64) -> bool {
        let mut u = self.usage.lock().unwrap();
        if u.exhausted {
            return false;
        }
        let due = u.stream.add(bytes, messages);
        if due == 0 {
            return true;
        }
        if self.state.try_debit(&self.api_key, due).is_err() {
            u.exhausted = true;
            return false;
        }
        u.stream.mark_paid(due);
        true
    }

    fn exhausted(&self) -> bool {
        self.usage.lock().unwrap().exhausted
    }

    fn exhausted_status(&self) -> Status {
        grpc_payment_status(
            &self.state,
            Code::ResourceExhausted,
            "credits used up mid-stream; top up via POST /x402/session".into(),
            1,
        )
    }
}

/// Counts gRPC messages (1 flag byte, 4 length bytes, payload) across arbitrary chunk boundaries.
#[derive(Default)]
struct MessageCounter {
    header: [u8; 5],
    header_len: usize,
    payload_left: usize,
}

impl MessageCounter {
    fn count(&mut self, mut data: &[u8]) -> u64 {
        let mut messages = 0;
        while !data.is_empty() {
            if self.payload_left > 0 {
                let n = self.payload_left.min(data.len());
                self.payload_left -= n;
                data = &data[n..];
                continue;
            }
            let n = (5 - self.header_len).min(data.len());
            self.header[self.header_len..self.header_len + n].copy_from_slice(&data[..n]);
            self.header_len += n;
            data = &data[n..];
            if self.header_len == 5 {
                let [_, a, b, c, d] = self.header;
                self.payload_left = u32::from_be_bytes([a, b, c, d]) as usize;
                self.header_len = 0;
                messages += 1;
            }
        }
        messages
    }
}

/// A body that pays for each chunk before passing it on.
struct MeteredBody<B> {
    inner: B,
    meter: Arc<Meter>,
    /// Set for data going to the caller: messages are counted and errors end in gRPC trailers.
    to_caller: Option<MessageCounter>,
    done: bool,
    _open: Option<ActiveStreamGuard>,
}

impl<B> HttpBody for MeteredBody<B>
where
    B: HttpBody<Data = Bytes> + Unpin,
    B::Error: std::fmt::Display,
{
    type Data = Bytes;
    type Error = Status;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, Status>>> {
        let this = &mut *self;
        if this.done {
            return Poll::Ready(None);
        }
        let polled = Pin::new(&mut this.inner).poll_frame(cx);
        let failure = match polled {
            Poll::Pending => return Poll::Pending,
            Poll::Ready(None) => {
                this.done = true;
                return Poll::Ready(None);
            }
            Poll::Ready(Some(Ok(frame))) => {
                let Some(data) = frame.data_ref() else {
                    return Poll::Ready(Some(Ok(frame)));
                };
                let messages = this.to_caller.as_mut().map_or(0, |c| c.count(data));
                if this.meter.add(data.len() as u64, messages) {
                    return Poll::Ready(Some(Ok(frame)));
                }
                this.meter.exhausted_status()
            }
            // Running out while sending ends the call from our side, which shows up here as a broken stream.
            Poll::Ready(Some(Err(_))) if this.meter.exhausted() => this.meter.exhausted_status(),
            Poll::Ready(Some(Err(e))) => {
                tracing::warn!(error = %e, "gRPC stream ended early");
                Status::unavailable("stream interrupted; reconnect with from_slot")
            }
        };
        this.done = true;
        if this.to_caller.is_none() {
            return Poll::Ready(Some(Err(failure)));
        }
        let mut trailers = HeaderMap::new();
        Poll::Ready(Some(match failure.add_header(&mut trailers) {
            Ok(()) => Ok(Frame::trailers(trailers)),
            Err(e) => Err(e),
        }))
    }

    fn is_end_stream(&self) -> bool {
        self.done || self.inner.is_end_stream()
    }

    fn size_hint(&self) -> SizeHint {
        SizeHint::default()
    }
}

#[derive(Clone)]
struct Proxy {
    state: Arc<AppState>,
    upstream: Channel,
}

fn opening_price(method: &str) -> Option<u64> {
    match method {
        "Subscribe" | "SubscribeDeshred" => Some(GRPC_SUBSCRIBE_OPEN_CREDITS),
        "SubscribeReplayInfo" | "Ping" | "GetLatestBlockhash" | "GetBlockHeight" | "GetSlot"
        | "IsBlockhashValid" | "GetVersion" => Some(GRPC_UNARY_CREDITS),
        _ => None,
    }
}

async fn forward(State(proxy): State<Proxy>, req: axum::extract::Request) -> Response {
    let price = req.uri().path().strip_prefix(SERVICE_PREFIX).and_then(opening_price);
    let Some(price) = price else {
        return Status::unimplemented("unknown method").into_http();
    };
    let metadata = MetadataMap::from_headers(req.headers().clone());
    let api_key = match authenticate_grpc_metadata(&proxy.state, &metadata, price).await {
        Ok((key, _)) => key,
        Err(status) => return status.into_http(),
    };
    let meter = Arc::new(Meter {
        state: proxy.state.clone(),
        api_key,
        usage: Mutex::new(Usage {
            stream: if price == GRPC_UNARY_CREDITS {
                StreamUsage::with_first_block_paid()
            } else {
                StreamUsage::default()
            },
            exhausted: false,
        }),
    });

    let (mut parts, body) = req.into_parts();
    for name in PRIVATE_HEADERS {
        parts.headers.remove(name);
    }
    let body = TonicBody::new(MeteredBody {
        inner: body,
        meter: meter.clone(),
        to_caller: None,
        done: false,
        _open: None,
    });
    match proxy.upstream.oneshot(http::Request::from_parts(parts, body)).await {
        Ok(resp) => {
            let guard = proxy.state.stream_hub.track_grpc_stream();
            let (parts, inner) = resp.into_parts();
            let body = MeteredBody {
                inner,
                meter,
                to_caller: Some(MessageCounter::default()),
                done: false,
                _open: Some(guard),
            };
            Response::from_parts(parts, axum::body::Body::new(body))
        }
        Err(e) => {
            if meter.exhausted() {
                return meter.exhausted_status().into_http();
            }
            // Nothing was served, so give the opening price back.
            proxy.state.reconcile_execution_cost(&meter.api_key, price, 0);
            tracing::warn!(error = %e, "own Yellowstone node unreachable");
            Status::unavailable("Solana stream node unavailable").into_http()
        }
    }
}

/// Router that meters `geyser.Geyser` calls and forwards them to `upstream`. Nothing else is forwarded.
pub fn router(state: Arc<AppState>, upstream: &str) -> anyhow::Result<Router> {
    let upstream = Endpoint::from_shared(upstream.to_string())?
        .connect_timeout(Duration::from_secs(5))
        .http2_keep_alive_interval(Duration::from_secs(20))
        .keep_alive_timeout(Duration::from_secs(10))
        .tcp_nodelay(true)
        .connect_lazy();
    Ok(Router::new().fallback(forward).with_state(Proxy { state, upstream }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::GwConfig;
    use clap::Parser;
    use futures_util::stream;
    use http::{HeaderName, HeaderValue, Request};
    use tonic::{service::Routes, transport::Server};

    const KIB: usize = 1024;

    /// One gRPC message. The payload is not valid for our copy of the protocol, on purpose.
    fn message(len: usize) -> Bytes {
        let mut out = vec![0];
        out.extend((len as u32).to_be_bytes());
        out.resize(5 + len, 0xEE);
        out.into()
    }

    async fn serve(app: Router) -> String {
        let tcp = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", tcp.local_addr().unwrap());
        let incoming = tokio_stream::wrappers::TcpListenerStream::new(tcp);
        tokio::spawn(Server::builder().add_routes(Routes::from(app)).serve_with_incoming(incoming));
        url
    }

    /// A node that reads the whole request, then sends `count` messages of `len` bytes.
    async fn node(count: usize, len: usize) -> String {
        serve(Router::new().fallback(move |req: axum::extract::Request| async move {
            let leaked = PRIVATE_HEADERS.iter().any(|h| *h != "host" && req.headers().contains_key(*h));
            let sent = axum::body::to_bytes(axum::body::Body::new(req.into_body()), usize::MAX).await;
            if leaked || sent.is_err() {
                return Status::internal("credentials leaked or request cut short").into_http();
            }
            let items = (0..count).map(move |_| Ok::<_, std::io::Error>(message(len)));
            Response::new(axum::body::Body::from_stream(stream::iter(items)))
        }))
        .await
    }

    async fn gateway(upstream: &str, credits: u64) -> (Channel, Arc<AppState>, String) {
        let mut cfg = GwConfig::parse_from(["holo-gw"]);
        cfg.state_path =
            std::env::temp_dir().join(format!("holo-meter-{}.json", uuid::Uuid::new_v4())).display().to_string();
        let state = AppState::new(cfg);
        let (key, _) = state.credit_wallet("meter-test", credits);
        let url = serve(router(state.clone(), upstream).unwrap()).await;
        (Endpoint::from_shared(url).unwrap().connect_lazy(), state, key)
    }

    struct Reply {
        data: Vec<u8>,
        status: Option<String>,
        headers: HeaderMap,
    }

    async fn call(gw: &Channel, method: &str, key: Option<&str>, body: Bytes) -> Reply {
        let mut req = Request::post(format!("{SERVICE_PREFIX}{method}"))
            .header("content-type", "application/grpc")
            .body(TonicBody::new(axum::body::Body::from(body)))
            .unwrap();
        if let Some(key) = key {
            req.headers_mut()
                .insert(HeaderName::from_static("x-token"), HeaderValue::from_str(key).unwrap());
        }
        let (parts, mut body) = gw.clone().oneshot(req).await.unwrap().into_parts();
        let (mut data, mut headers) = (Vec::new(), parts.headers);
        while let Some(frame) = std::future::poll_fn(|cx| Pin::new(&mut body).poll_frame(cx)).await {
            match frame.unwrap().into_data() {
                Ok(d) => data.extend_from_slice(&d),
                Err(f) => headers.extend(f.into_trailers().unwrap()),
            }
        }
        let status = headers.get("grpc-status").map(|v| v.to_str().unwrap().to_string());
        Reply { data, status, headers }
    }

    fn left(state: &AppState, key: &str) -> u64 {
        state.tenants.get(key).unwrap().credits
    }

    #[test]
    fn counts_messages_split_anywhere() {
        let mut wire = Vec::new();
        for len in [0, 1, 300, 7] {
            wire.extend_from_slice(&message(len));
        }
        for step in [1, 2, 4, 5, 6, 11, wire.len()] {
            let mut c = MessageCounter::default();
            assert_eq!(wire.chunks(step).map(|p| c.count(p)).sum::<u64>(), 4, "step {step}");
        }
    }

    #[tokio::test]
    async fn stream_passes_unchanged_and_is_charged_by_byte_and_message() {
        let (gw, state, key) = gateway(&node(250, KIB).await, 1_000).await;
        let reply = call(&gw, "Subscribe", Some(&key), message(10)).await;
        let expected: Vec<u8> = (0..250).flat_map(|_| message(KIB)).collect();
        assert!(reply.data == expected, "frames must arrive byte for byte");
        let bytes = (expected.len() + 15) as u64;
        assert_eq!(1_000 - left(&state, &key), 10 + bytes.div_ceil(64 * 1024) + 2);
    }

    #[tokio::test]
    async fn sent_bytes_are_charged_too() {
        let (gw, state, key) = gateway(&node(1, 8).await, 1_000).await;
        call(&gw, "Subscribe", Some(&key), message(640 * KIB)).await;
        assert_eq!(1_000 - left(&state, &key), 10 + 11);
        call(&gw, "GetSlot", Some(&key), message(1)).await;
        assert_eq!(1_000 - left(&state, &key), 10 + 11 + 1, "a small call costs its one credit");
    }

    #[tokio::test]
    async fn stream_stops_when_the_balance_runs_out() {
        let (gw, state, key) = gateway(&node(100, 32 * KIB).await, 13).await;
        let reply = call(&gw, "Subscribe", Some(&key), message(1)).await;
        assert_eq!(reply.status.as_deref(), Some("8"));
        assert!(reply.headers.contains_key("payment-required"));
        assert_eq!(left(&state, &key), 0);
        assert!(reply.data.len() < 4 * 64 * KIB, "never deliver more than was paid for");
        assert!(reply.data.len() >= 2 * 64 * KIB, "deliver what was paid for");
    }

    #[tokio::test]
    async fn nothing_is_charged_when_our_node_is_down() {
        let (gw, state, key) = gateway("http://127.0.0.1:1", 100).await;
        let reply = call(&gw, "GetSlot", Some(&key), message(0)).await;
        assert_eq!(reply.status.as_deref(), Some("14"));
        assert_eq!(left(&state, &key), 100);
    }

    #[tokio::test]
    async fn unpaid_and_unknown_calls_never_reach_the_node() {
        let (gw, state, key) = gateway(&node(1, 8).await, 100).await;
        let unpaid = call(&gw, "Subscribe", None, message(0)).await;
        assert_eq!(unpaid.status.as_deref(), Some("16"));
        assert!(unpaid.headers.contains_key("payment-required"));
        assert!(unpaid.data.is_empty());
        let unknown = call(&gw, "Nope", Some(&key), message(0)).await;
        assert_eq!(unknown.status.as_deref(), Some("12"));
        assert_eq!(left(&state, &key), 100);
    }

    #[tokio::test]
    async fn both_directions_stay_open_at_once() {
        let echo = serve(Router::new().fallback(|req: axum::extract::Request| async move {
            Response::new(req.into_body())
        }))
        .await;
        let (gw, state, key) = gateway(&echo, 100).await;
        let (tx, rx) = tokio::sync::mpsc::channel::<Result<Bytes, std::io::Error>>(1);
        let sent = axum::body::Body::from_stream(tokio_stream::wrappers::ReceiverStream::new(rx));
        let req = Request::post(format!("{SERVICE_PREFIX}Subscribe"))
            .header("x-token", &key)
            .body(TonicBody::new(sent))
            .unwrap();
        tx.send(Ok(message(3))).await.unwrap();
        let mut body = gw.oneshot(req).await.unwrap().into_body();
        for len in [3, 9] {
            let frame = std::future::poll_fn(|cx| Pin::new(&mut body).poll_frame(cx));
            let frame = tokio::time::timeout(Duration::from_secs(3), frame).await.unwrap();
            assert_eq!(frame.unwrap().unwrap().into_data().unwrap(), message(len));
            if len == 3 {
                assert_eq!(state.stream_hub.active_grpc_streams.load(std::sync::atomic::Ordering::Relaxed), 1);
                tx.send(Ok(message(9))).await.unwrap();
            }
        }
        drop(tx);
        assert_eq!(left(&state, &key), 100 - 11);
    }
}
