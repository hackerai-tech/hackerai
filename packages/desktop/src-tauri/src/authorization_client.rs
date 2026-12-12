use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

use crate::authorization_connector_diagnostics::{
    observe_shared_send, shared_connector_layer, ClientRetirement, ConnectorPhaseReport,
    ConnectorPhaseSnapshot,
};

#[derive(Clone, Copy)]
pub(crate) enum Operation {
    Standard,
    StreamCommand,
}

const STANDARD_DEADLINE: Duration = Duration::from_secs(8);
const WINDOWS_STREAM_DEADLINE: Duration = Duration::from_secs(12);

/// Authorization operations reuse one client per operation class, so a POST can
/// take an idle connection to the same endpoint instead of setting up a new
/// one. The client is rebuilt this long after it was built, which bounds how
/// long its proxy, resolver and TLS configuration can be reused.
const SHARED_CLIENT_LIFETIME: Duration = Duration::from_secs(60);
/// Idle connections kept for the shared client's one endpoint, and for how
/// long. hyper re-sends only a request it never wrote, so a connection the
/// server closes while idle cannot replay a delivered POST.
const SHARED_MAX_IDLE: usize = 2;
const SHARED_IDLE_TIMEOUT: Duration = Duration::from_secs(45);

static SHARED_STANDARD: SharedClient = SharedClient::new();
static SHARED_STREAM: SharedClient = SharedClient::new();

/// Retires every cached pooled authorization client (for example after system
/// wake) so the next POST never tries to reuse a stale half-open socket.
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub fn retire_all() {
    SHARED_STANDARD.retire_any();
    SHARED_STREAM.retire_any();
}

/// The client for one authorization POST to `endpoint`, already derived from
/// the validated loaded origin, with the connector report for that POST
/// alone. Run the send `within` the report's scope. The returned lease must be
/// settled with `SharedLease::after_send` so post-connect timeouts retire the
/// cached client. `tcp_progress`, `tcp_timing`, `pool_checkout`, and
/// `client_retirement` diagnostics remain gated strictly to Windows
/// `Operation::StreamCommand`.
pub(crate) async fn client<H>(
    operation: Operation,
    endpoint: &str,
    connector_observer: Option<H>,
    tcp_progress: bool,
    tcp_timing: bool,
    pool_checkout: bool,
    client_retirement: bool,
) -> reqwest::Result<(
    reqwest::Client,
    Option<ConnectorPhaseReport<H>>,
    Option<SharedLease<'static>>,
)>
where
    H: FnOnce(ConnectorPhaseSnapshot),
{
    let cache = match operation {
        Operation::Standard => &SHARED_STANDARD,
        Operation::StreamCommand => &SHARED_STREAM,
    };
    let (client, lease) = cache.get_async(endpoint, operation).await?;
    let windows_stream = cfg!(windows) && matches!(operation, Operation::StreamCommand);
    Ok((
        client,
        observe_shared_send(
            connector_observer,
            windows_stream && tcp_progress,
            windows_stream && tcp_timing,
            windows_stream && pool_checkout,
            windows_stream && client_retirement,
        ),
        Some(lease),
    ))
}

/// Only pool bounds and the per-send diagnostics layer are added; deadlines,
/// redirects, proxies, resolver and TLS stay exactly as `base` sets them.
fn shared_builder(base: reqwest::ClientBuilder) -> reqwest::ClientBuilder {
    shared_connector_layer(
        base.pool_max_idle_per_host(SHARED_MAX_IDLE)
            .pool_idle_timeout(SHARED_IDLE_TIMEOUT),
    )
}

/// One slot: a different endpoint, an expired client or a retired one
/// replaces it. Only the client is kept; never a credential, approval or
/// response. The counter numbers each cached client.
struct SharedClient(Mutex<Option<SharedSlot>>, AtomicU64);

struct SharedSlot {
    endpoint: String,
    built: Instant,
    generation: u64,
    client: reqwest::Client,
}

/// The cached client one send used, by its number only.
pub(crate) struct SharedLease<'a> {
    cache: &'a SharedClient,
    generation: u64,
}

impl SharedLease<'_> {
    /// A send that reached its own deadline before any response headers, other
    /// than by the connect timeout, retires the client it used, and only that
    /// one, so the next authorized command builds a client with no idle
    /// connections. Nothing is resent: this POST still fails, and sends
    /// already given the client keep their own handle. Returns what that
    /// retirement found, or `None` when the result retires nothing.
    pub(crate) fn after_send<T>(self, sent: &reqwest::Result<T>) -> Option<ClientRetirement> {
        matches!(sent, Err(error) if error.is_timeout() && !error.is_connect())
            .then(|| self.cache.retire(self.generation))
    }
}

impl SharedClient {
    const fn new() -> Self {
        Self(Mutex::new(None), AtomicU64::new(0))
    }

    #[cfg(test)]
    fn get(
        &self,
        endpoint: &str,
        clock: impl Fn() -> Instant,
        build: impl FnOnce() -> reqwest::Result<reqwest::Client>,
    ) -> reqwest::Result<(reqwest::Client, SharedLease<'_>)> {
        let reusable = |slot: &SharedSlot, now: Instant| {
            slot.endpoint == endpoint
                && now.saturating_duration_since(slot.built) < SHARED_CLIENT_LIFETIME
        };
        let leased = |slot: &SharedSlot| {
            (
                slot.client.clone(),
                SharedLease {
                    cache: self,
                    generation: slot.generation,
                },
            )
        };
        if let Some(slot) = self
            .0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .as_ref()
            .filter(|slot| reusable(slot, clock()))
        {
            return Ok(leased(slot));
        }
        // Reading the system proxy and setting up TLS can block. Build
        // outside the lock so it cannot stop other sends from using the cache.
        let client = build()?;
        let mut slot = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let built = clock();
        if let Some(slot) = slot.as_ref().filter(|slot| reusable(slot, built)) {
            return Ok(leased(slot));
        }
        // A replaced client's idle connections close once its in-flight
        // sends, which hold their own handle, finish.
        Ok(leased(slot.insert(SharedSlot {
            endpoint: endpoint.to_owned(),
            built,
            generation: self.1.fetch_add(1, Ordering::Relaxed),
            client,
        })))
    }

    async fn get_async(
        &self,
        endpoint: &str,
        operation: Operation,
    ) -> reqwest::Result<(reqwest::Client, SharedLease<'_>)> {
        let reusable = |slot: &SharedSlot, now: Instant| {
            slot.endpoint == endpoint
                && now.saturating_duration_since(slot.built) < SHARED_CLIENT_LIFETIME
        };
        let leased = |slot: &SharedSlot| {
            (
                slot.client.clone(),
                SharedLease {
                    cache: self,
                    generation: slot.generation,
                },
            )
        };
        if let Some(slot) = self
            .0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .as_ref()
            .filter(|slot| reusable(slot, Instant::now()))
        {
            return Ok(leased(slot));
        }
        // Reading system proxy settings and initializing TLS root stores can
        // block; build on the blocking thread pool outside the cache lock.
        let client = match tokio::task::spawn_blocking(move || {
            shared_builder(builder(operation)).build()
        })
        .await
        {
            Ok(result) => result?,
            Err(_) => shared_builder(builder(operation)).build()?,
        };
        let mut slot = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let built = Instant::now();
        if let Some(slot) = slot.as_ref().filter(|slot| reusable(slot, built)) {
            return Ok(leased(slot));
        }
        Ok(leased(slot.insert(SharedSlot {
            endpoint: endpoint.to_owned(),
            built,
            generation: self.1.fetch_add(1, Ordering::Relaxed),
            client,
        })))
    }

    #[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
    fn retire_any(&self) {
        let mut slot = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        *slot = None;
    }

    /// Empties the slot only if it still holds `generation`; a client that
    /// already replaced it is kept. The outcome is the one decided under the
    /// lock, never re-read.
    fn retire(&self, generation: u64) -> ClientRetirement {
        let mut slot = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        match slot.as_ref() {
            None => ClientRetirement::AlreadyEmpty,
            Some(current) if current.generation == generation => {
                *slot = None;
                ClientRetirement::Retired
            }
            Some(_) => ClientRetirement::AlreadyReplaced,
        }
    }
}

fn builder(operation: Operation) -> reqwest::ClientBuilder {
    let builder = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none());
    if cfg!(windows) && matches!(operation, Operation::StreamCommand) {
        // Slow Windows connections can leave too little time for the approval
        // response. Allow up to eight seconds to connect and keep at least
        // four seconds of the total budget for the same POST to finish.
        builder
            .connect_timeout(STANDARD_DEADLINE)
            .timeout(WINDOWS_STREAM_DEADLINE)
    } else {
        builder.timeout(STANDARD_DEADLINE)
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tower_layer::Layer;
    use tower_service::Service;

    #[derive(Clone)]
    struct Delay(Duration);

    impl<S> Layer<S> for Delay {
        type Service = DelayedConnector<S>;

        fn layer(&self, inner: S) -> Self::Service {
            DelayedConnector {
                inner,
                delay: self.0,
            }
        }
    }

    #[derive(Clone)]
    struct DelayedConnector<S> {
        inner: S,
        delay: Duration,
    }

    impl<S, Request> Service<Request> for DelayedConnector<S>
    where
        S: Service<Request>,
        S::Future: Send + 'static,
    {
        type Response = S::Response;
        type Error = S::Error;
        type Future = std::pin::Pin<
            Box<dyn std::future::Future<Output = Result<Self::Response, Self::Error>> + Send>,
        >;

        fn poll_ready(
            &mut self,
            cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), Self::Error>> {
            self.inner.poll_ready(cx)
        }

        fn call(&mut self, request: Request) -> Self::Future {
            let connecting = self.inner.call(request);
            let delay = self.delay;
            Box::pin(async move {
                tokio::time::sleep(delay).await;
                connecting.await
            })
        }
    }

    #[tokio::test]
    async fn authorization_windows_stream_leaves_time_to_read_a_late_connection() {
        async fn post(
            operation: Operation,
            connector_delay: Duration,
            response_delay: Duration,
        ) -> (Result<serde_json::Value, reqwest::Error>, usize) {
            let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
            let url = format!(
                "http://{}/api/desktop/authorized-operation",
                listener.local_addr().unwrap()
            );
            let received = std::sync::Arc::new(AtomicUsize::new(0));
            let posts = received.clone();
            let server = tokio::spawn(async move {
                while let Ok((mut socket, _)) = listener.accept().await {
                    let posts = posts.clone();
                    tokio::spawn(async move {
                        let mut request = Vec::new();
                        let mut buffer = [0; 256];
                        while !request.windows(4).any(|part| part == b"\r\n\r\n") {
                            match socket.read(&mut buffer).await {
                                Ok(0) | Err(_) => return,
                                Ok(count) => request.extend_from_slice(&buffer[..count]),
                            }
                        }
                        if request.starts_with(b"POST /api/desktop/authorized-operation ") {
                            posts.fetch_add(1, Ordering::Relaxed);
                        }
                        tokio::time::sleep(response_delay).await;
                        let _ = socket
                            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 17\r\nConnection: close\r\n\r\n{\"approved\":true}")
                            .await;
                    });
                }
            });
            let response = builder(operation)
                .no_proxy()
                .connector_layer(Delay(connector_delay))
                .build()
                .unwrap()
                .post(url)
                .send()
                .await;
            // Consume the response while this case is still in flight. Other
            // cases can take longer than this request's body deadline.
            let result = match response {
                Ok(response) => response.json().await,
                Err(error) => Err(error),
            };
            server.abort();
            (result, received.load(Ordering::Relaxed))
        }

        let delay = Duration::from_secs(6);
        let late_headers = Duration::from_millis(4750);
        let (
            (standard, standard_posts),
            (stream, stream_posts),
            (stalled, stalled_posts),
            (no_reply, no_reply_posts),
        ) = tokio::join!(
            post(Operation::Standard, delay, Duration::from_millis(2600)),
            post(Operation::StreamCommand, delay, late_headers),
            post(
                Operation::StreamCommand,
                Duration::from_secs(15),
                late_headers
            ),
            post(
                Operation::StreamCommand,
                Duration::ZERO,
                Duration::from_secs(30)
            ),
        );

        assert!(standard.unwrap_err().is_timeout());
        assert_eq!(standard_posts, 1);
        assert_eq!(
            stream.expect("stream authorization should receive approval after ten seconds"),
            serde_json::json!({"approved": true})
        );
        assert_eq!(stream_posts, 1);
        let error = stalled.unwrap_err();
        assert!(error.is_timeout() && error.is_connect());
        assert_eq!(stalled_posts, 0);
        let error = no_reply.unwrap_err();
        assert!(error.is_timeout() && !error.is_connect());
        assert_eq!(no_reply_posts, 1);
    }
}

/// The shared client against the pinned reqwest and hyper-util on loopback,
/// composed as the native send composes it. Only proxies (disabled) and a
/// test connector stall below the diagnostics layer differ.
#[cfg(test)]
mod shared_tests {
    use super::*;
    use crate::authorization_connector_diagnostics::{
        observe_shared_send, within, ConnectorPhaseSnapshot,
    };
    use crate::authorization_response_diagnostics::{
        observed_approval, ResponseHeadersClock, ResponseMitigationReceipt, ResponseReadSnapshot,
        ResponseReadTiming, ResponseRejectionReceipt,
    };
    use crate::authorization_send_diagnostics::{
        observed_send, OriginClass, SendFailureCause, SendFailureReceipt, SendTransportDetail,
    };
    use std::collections::VecDeque;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};
    use tokio::sync::mpsc;
    use tower_layer::Layer;
    use tower_service::Service;

    /// A keep-alive endpoint. Each POST's reply is named by its id's prefix:
    /// `approve`, `deny` (200 with `approved: false`), `forbid` (403), `hold`
    /// (approve after 400 ms), `silent` (never answer) or `close` (read the
    /// whole POST, then close without a response). A POST on a connection
    /// numbered at most `stale` is read but never answered, as on a socket
    /// whose path stopped carrying responses while it sat idle.
    struct Server {
        url: String,
        connections: Arc<AtomicUsize>,
        stale: Arc<AtomicUsize>,
        /// Every fully read POST: (connection number, id), in arrival order.
        posts: Arc<Mutex<Vec<(usize, String)>>>,
        arrived: mpsc::UnboundedReceiver<String>,
    }

    impl Server {
        async fn start() -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!(
                "http://{}/api/desktop/authorized-operation",
                listener.local_addr().unwrap()
            );
            let connections = Arc::new(AtomicUsize::new(0));
            let stale = Arc::new(AtomicUsize::new(0));
            let posts = Arc::new(Mutex::new(Vec::new()));
            let (arrive, arrived) = mpsc::unbounded_channel();
            let (counted, cutoff, recorded) = (connections.clone(), stale.clone(), posts.clone());
            tokio::spawn(async move {
                while let Ok((socket, _)) = listener.accept().await {
                    let connection = counted.fetch_add(1, Ordering::SeqCst) + 1;
                    tokio::spawn(serve(
                        socket,
                        connection,
                        cutoff.clone(),
                        recorded.clone(),
                        arrive.clone(),
                    ));
                }
            });
            Self {
                url,
                connections,
                stale,
                posts,
                arrived,
            }
        }

        /// Waits until the server has read this POST in full.
        async fn received(&mut self, id: &str) {
            loop {
                let arrived = tokio::time::timeout(Duration::from_secs(5), self.arrived.recv())
                    .await
                    .expect("the POST arrives")
                    .unwrap();
                if arrived == id {
                    return;
                }
            }
        }

        fn posts(&self) -> Vec<(usize, String)> {
            self.posts.lock().unwrap().clone()
        }

        fn connections(&self) -> usize {
            self.connections.load(Ordering::SeqCst)
        }
    }

    async fn serve(
        mut socket: TcpStream,
        connection: usize,
        stale: Arc<AtomicUsize>,
        posts: Arc<Mutex<Vec<(usize, String)>>>,
        arrive: mpsc::UnboundedSender<String>,
    ) {
        let mut pending = Vec::new();
        loop {
            let head_end = loop {
                if let Some(end) = pending.windows(4).position(|w| w == b"\r\n\r\n") {
                    break end + 4;
                }
                let mut buffer = [0u8; 1024];
                match socket.read(&mut buffer).await {
                    Ok(0) | Err(_) => return,
                    Ok(n) => pending.extend_from_slice(&buffer[..n]),
                }
            };
            let head = String::from_utf8_lossy(&pending[..head_end]).to_ascii_lowercase();
            let length: usize = head
                .lines()
                .find_map(|line| line.strip_prefix("content-length:"))
                .map(|value| value.trim().parse().unwrap())
                .unwrap_or(0);
            while pending.len() < head_end + length {
                let mut buffer = [0u8; 1024];
                match socket.read(&mut buffer).await {
                    Ok(0) | Err(_) => return,
                    Ok(n) => pending.extend_from_slice(&buffer[..n]),
                }
            }
            let body: Vec<u8> = pending.drain(..head_end + length).skip(head_end).collect();
            let id = serde_json::from_slice::<serde_json::Value>(&body).unwrap()["id"]
                .as_str()
                .unwrap()
                .to_owned();
            posts.lock().unwrap().push((connection, id.clone()));
            let _ = arrive.send(id.clone());
            if connection <= stale.load(Ordering::SeqCst) {
                tokio::time::sleep(Duration::from_secs(30)).await;
                return;
            }
            let (status, json) = match id.split('-').next().unwrap() {
                "approve" => ("200 OK", r#"{"approved":true}"#),
                "deny" => ("200 OK", r#"{"approved":false}"#),
                "forbid" => ("403 Forbidden", r#"{"error":"forbidden"}"#),
                "hold" => {
                    tokio::time::sleep(Duration::from_millis(400)).await;
                    ("200 OK", r#"{"approved":true}"#)
                }
                "silent" => {
                    tokio::time::sleep(Duration::from_secs(30)).await;
                    return;
                }
                "close" => return,
                other => panic!("unscripted reply {other}"),
            };
            let response = format!(
                "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{json}",
                json.len()
            );
            if socket.write_all(response.as_bytes()).await.is_err() {
                return;
            }
        }
    }

    /// Scripted below the diagnostics layer: each connector call either
    /// connects or stalls before any TCP attempt, as the production timeouts
    /// did, until the test ends.
    #[derive(Clone)]
    struct Stall(Arc<Mutex<VecDeque<bool>>>);

    impl Stall {
        fn connecting(script: impl IntoIterator<Item = bool>) -> Self {
            Self(Arc::new(Mutex::new(script.into_iter().collect())))
        }

        fn unused_calls(&self) -> usize {
            self.0.lock().unwrap().len()
        }
    }

    impl<S> Layer<S> for Stall {
        type Service = StalledConnector<S>;

        fn layer(&self, inner: S) -> Self::Service {
            StalledConnector {
                inner,
                script: self.clone(),
            }
        }
    }

    #[derive(Clone)]
    struct StalledConnector<S> {
        inner: S,
        script: Stall,
    }

    impl<S, Request> Service<Request> for StalledConnector<S>
    where
        S: Service<Request>,
        S::Future: Send + 'static,
        S::Response: Send + 'static,
        S::Error: Send + 'static,
    {
        type Response = S::Response;
        type Error = S::Error;
        type Future = std::pin::Pin<
            Box<dyn std::future::Future<Output = Result<Self::Response, Self::Error>> + Send>,
        >;

        fn poll_ready(
            &mut self,
            cx: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), Self::Error>> {
            self.inner.poll_ready(cx)
        }

        fn call(&mut self, request: Request) -> Self::Future {
            let connect = self
                .script
                .0
                .lock()
                .unwrap()
                .pop_front()
                .expect("a scripted connector call");
            if connect {
                Box::pin(self.inner.call(request))
            } else {
                Box::pin(std::future::pending())
            }
        }
    }

    fn shared_client(server: &Server, stall: Stall) -> reqwest::Client {
        SharedClient::new()
            .get(&server.url, Instant::now, || build_shared(stall))
            .unwrap()
            .0
    }

    fn build_shared(stall: Stall) -> reqwest::Result<reqwest::Client> {
        shared_builder(
            builder(Operation::StreamCommand)
                .no_proxy()
                .connector_layer(stall),
        )
        .build()
    }

    fn post(client: &reqwest::Client, server: &Server, id: &str) -> reqwest::RequestBuilder {
        client
            .post(&server.url)
            .json(&serde_json::json!({ "id": id, "digest": "synthetic" }))
    }

    /// The approval decision, read as the native path reads it.
    async fn decision(response: reqwest::Response) -> Result<(), String> {
        observed_approval(
            response,
            OriginClass::Localhost,
            None::<fn(ResponseRejectionReceipt, ResponseMitigationReceipt)>,
            None::<fn(ResponseReadSnapshot)>,
            None::<ResponseHeadersClock<fn(ResponseReadTiming)>>,
        )
        .await
    }

    /// An unobserved send's approval.
    async fn approval(request: reqwest::RequestBuilder) -> Result<(), String> {
        decision(request.send().await.map_err(|error| error.to_string())?).await
    }

    struct Observed {
        result: reqwest::Result<reqwest::Response>,
        send_failures: usize,
        /// The send failure's connector snapshot, in its wire form.
        snapshots: Vec<serde_json::Value>,
        /// The same record as read at a response's headers.
        at_headers: Option<serde_json::Value>,
        /// Whether this send's own scope saw a pool checkout.
        pool_seen: bool,
    }

    /// One send with the connector channel and, as the native stream send
    /// on Windows, the TCP progress opt-in (ignored elsewhere).
    async fn observed(request: reqwest::RequestBuilder) -> Observed {
        observed_with(request, false).await
    }

    /// As `observed`, with or without the pool checkout opt-in.
    async fn observed_with(request: reqwest::RequestBuilder, pool_checkout: bool) -> Observed {
        observed_lease(request, pool_checkout, false, None).await.0
    }

    /// As `observed_with`, also with or without the client retirement opt-in,
    /// and with this send's own lease, settled with its result as the native
    /// send settles it. Returns that settlement and how many snapshots were
    /// sent before it.
    async fn observed_lease(
        request: reqwest::RequestBuilder,
        pool_checkout: bool,
        client_retirement: bool,
        lease: Option<SharedLease<'_>>,
    ) -> (Observed, Option<ClientRetirement>, usize) {
        let snapshots = Arc::new(Mutex::new(Vec::new()));
        let delivered = snapshots.clone();
        let report = observe_shared_send(
            Some(move |snapshot: ConnectorPhaseSnapshot| {
                delivered
                    .lock()
                    .unwrap()
                    .push(serde_json::to_value(snapshot).unwrap())
            }),
            true,
            false,
            pool_checkout,
            client_retirement,
        )
        .unwrap();
        let (scope, probe) = (report.scope(), report.probe());
        let after_lease = report.after_lease();
        let failures = Arc::new(AtomicUsize::new(0));
        let counted = failures.clone();
        let send_observer = Some(
            move |_: SendFailureReceipt, _: SendFailureCause, _: SendTransportDetail| {
                counted.fetch_add(1, Ordering::SeqCst);
            },
        );
        let started = Instant::now();
        let result = within(
            Some(scope),
            observed_send(
                request,
                OriginClass::Localhost,
                crate::authorization_connector_diagnostics::with_connector_phase(
                    send_observer,
                    Some(report),
                ),
            ),
        )
        .await;
        let before_settlement = snapshots.lock().unwrap().len();
        let retirement = lease.and_then(|lease| lease.after_send(&result));
        if let Some(connector) = after_lease {
            connector.settle(retirement);
        }
        let at_headers = result
            .as_ref()
            .ok()
            .and_then(|_| probe.at_headers(started.elapsed()))
            .map(|snapshot| serde_json::to_value(snapshot).unwrap());
        let snapshots = snapshots.lock().unwrap().clone();
        let observed = Observed {
            result,
            send_failures: failures.load(Ordering::SeqCst),
            snapshots,
            at_headers,
            pool_seen: probe.pool_checkout_seen(),
        };
        (observed, retirement, before_settlement)
    }

    /// The exact legacy snapshot of a send that made no connector call.
    fn not_started_v1() -> serde_json::Value {
        serde_json::json!({
            "version": 1, "phase": "not_started", "attempts": 0, "elapsedMs": null
        })
    }

    /// The pooled snapshot on Windows; the exact legacy one elsewhere.
    fn pooled_snapshot() -> serde_json::Value {
        if cfg!(windows) {
            serde_json::json!({
                "version": 3, "phase": "not_started", "attempts": 0, "elapsedMs": null,
                "poolCheckout": "observed"
            })
        } else {
            not_started_v1()
        }
    }

    fn on(connection: usize, ids: &[&str]) -> Vec<(usize, String)> {
        ids.iter().map(|id| (connection, id.to_string())).collect()
    }

    #[tokio::test]
    async fn authorization_shared_client_delivers_a_second_post_on_a_warm_connection_while_a_new_one_stalls(
    ) {
        let mut server = Server::start().await;
        // The warm connection's own call connects; the next call stalls.
        let stall = Stall::connecting([true, false]);
        let client = shared_client(&server, stall.clone());
        let warm = observed(post(&client, &server, "approve-warm")).await;
        assert_eq!(decision(warm.result.unwrap()).await, Ok(()));
        // A shared send's own call that carried it keeps its headers phase.
        let headers = warm.at_headers.expect("its own connection");
        assert_eq!(
            (headers["phase"].as_str(), headers["attempts"].as_u64()),
            (Some("connected"), Some(1))
        );

        let busy = tokio::spawn(approval(post(&client, &server, "hold-busy")));
        server.received("hold-busy").await;
        // No idle connection: this POST starts a new connection, which
        // stalls before TCP, and is then given the warm one when it frees.
        let started = Instant::now();
        let second = observed(post(&client, &server, "approve-second")).await;
        let response = second.result.expect("the warm connection answers");
        assert!(
            started.elapsed() < Duration::from_secs(4),
            "{:?}",
            started.elapsed()
        );
        assert_eq!(decision(response).await, Ok(()));
        assert_eq!(busy.await.unwrap(), Ok(()));
        assert_eq!(stall.unused_calls(), 0, "the second POST's call started");
        assert_eq!(server.connections(), 1);
        // Each POST once, all on the one warm connection.
        assert_eq!(
            server.posts(),
            on(1, &["approve-warm", "hold-busy", "approve-second"])
        );
        assert_eq!((second.send_failures, second.snapshots.len()), (0, 0));
    }

    #[tokio::test]
    async fn authorization_shared_client_never_replays_a_consumed_post_on_a_reused_connection() {
        let mut server = Server::start().await;
        let client = shared_client(&server, Stall::connecting([true, true]));
        assert_eq!(
            approval(post(&client, &server, "approve-warm")).await,
            Ok(())
        );

        // Read in full on the reused connection, which then closes unanswered.
        let error = post(&client, &server, "close-consumed")
            .send()
            .await
            .expect_err("a closed connection is not an answer");
        assert!(!error.is_timeout(), "{error}");
        server.received("close-consumed").await;
        // Give an unexpected replay time to arrive before counting.
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(server.posts(), on(1, &["approve-warm", "close-consumed"]));
        assert_eq!(server.connections(), 1);

        // The client still works, on a new connection.
        assert_eq!(
            approval(post(&client, &server, "approve-after")).await,
            Ok(())
        );
        assert_eq!(server.posts()[2], (2, "approve-after".to_string()));
    }

    #[tokio::test]
    async fn authorization_shared_client_still_fails_denied_approvals() {
        let server = Server::start().await;
        let client = shared_client(&server, Stall::connecting([true]));
        let mut results = Vec::new();
        for id in ["approve-1", "deny-2", "approve-3", "forbid-4", "approve-5"] {
            results.push(approval(post(&client, &server, id)).await.is_ok());
        }
        assert_eq!(results, [true, false, true, false, true]);
        // Every decision came from its own POST on the one reused connection.
        assert_eq!(
            server.posts(),
            on(
                1,
                &["approve-1", "deny-2", "approve-3", "forbid-4", "approve-5"]
            )
        );
    }

    #[tokio::test]
    async fn authorization_shared_sends_report_only_their_own_connector_calls() {
        let mut server = Server::start().await;
        // warm, stalled, second warm, stalled
        let stall = Stall::connecting([true, false, true, false]);
        let client = shared_client(&server, stall.clone());
        assert_eq!(
            approval(post(&client, &server, "approve-warm")).await,
            Ok(())
        );

        // One send holds the warm connection while another stalls in its own
        // new connection; both fail at their own deadlines.
        let reused = tokio::spawn(observed(
            post(&client, &server, "silent-reused").timeout(Duration::from_millis(1500)),
        ));
        server.received("silent-reused").await;
        let stalled =
            observed(post(&client, &server, "approve-stalled").timeout(Duration::from_millis(800)))
                .await;
        let reused = reused.await.unwrap();
        assert!(stalled.result.unwrap_err().is_timeout());
        assert!(reused.result.unwrap_err().is_timeout());
        assert_eq!(stalled.snapshots.len(), 1);
        let snapshot = &stalled.snapshots[0];
        assert_eq!(
            (snapshot["phase"].as_str(), snapshot["attempts"].as_u64()),
            (Some("pending"), Some(1))
        );
        assert!(snapshot["elapsedMs"].as_u64().unwrap() >= 700, "{snapshot}");
        // Stalled before any TCP attempt, as the production timeouts were.
        if cfg!(windows) {
            assert_eq!(
                (&snapshot["version"], &snapshot["tcpProgress"]),
                (
                    &serde_json::json!(2),
                    &serde_json::json!("no_tcp_attempt_observed")
                )
            );
        } else {
            assert_eq!(snapshot["version"], 1);
        }
        // The reused connection's send made no call, and never counts the
        // concurrent send's stalled one.
        assert_eq!(
            reused.snapshots,
            [serde_json::json!({
                "version": 1, "phase": "not_started", "attempts": 0, "elapsedMs": null
            })]
        );

        // A send whose own call stalls, then is carried by a freed warm
        // connection and fails there: its call outlived it, so no phase.
        assert_eq!(
            approval(post(&client, &server, "approve-rewarm")).await,
            Ok(())
        );
        let busy = tokio::spawn(approval(post(&client, &server, "hold-busy")));
        server.received("hold-busy").await;
        let carried =
            observed(post(&client, &server, "silent-carried").timeout(Duration::from_millis(1500)))
                .await;
        assert_eq!(busy.await.unwrap(), Ok(()));
        assert!(carried.result.unwrap_err().is_timeout());
        assert_eq!((carried.send_failures, carried.snapshots.len()), (1, 0));
        assert_eq!(stall.unused_calls(), 0);
        assert_eq!(server.connections(), 2);
        assert_eq!(
            server.posts(),
            [
                on(1, &["approve-warm", "silent-reused"]),
                on(2, &["approve-rewarm", "hold-busy", "silent-carried"]),
            ]
            .concat()
        );
    }

    #[tokio::test]
    async fn authorization_shared_send_timeout_on_a_pooled_connection_reports_its_checkout() {
        let mut server = Server::start().await;
        // Only the cold, warm and rewarm sends may call the connector; any
        // further call panics.
        let stall = Stall::connecting([true, true, true]);
        let client = shared_client(&server, stall.clone());
        let short = Duration::from_millis(800);

        // Cold: its own call connected, so no checkout is claimed, and the
        // TCP progress opt-in still works inside the send's scope.
        let cold = observed_with(post(&client, &server, "silent-cold").timeout(short), true).await;
        assert!(cold.result.unwrap_err().is_timeout());
        assert!(!cold.pool_seen);
        assert_eq!(cold.snapshots.len(), 1);
        let snapshot = &cold.snapshots[0];
        assert_eq!(
            (snapshot["phase"].as_str(), snapshot["attempts"].as_u64()),
            (Some("connected"), Some(1))
        );
        assert!(snapshot.get("poolCheckout").is_none(), "{snapshot}");
        if cfg!(windows) {
            assert_eq!(snapshot["version"], 2);
            assert_eq!(snapshot["tcpProgress"], "tcp_connected");
        }

        // A first POST is answered and leaves its connection idle; the second
        // POST takes that connection and goes unanswered past its deadline.
        let warm = observed_with(post(&client, &server, "approve-warm"), true).await;
        assert_eq!(decision(warm.result.unwrap()).await, Ok(()));
        assert!(warm.snapshots.is_empty());
        let pooled =
            observed_with(post(&client, &server, "silent-pooled").timeout(short), true).await;
        let error = pooled.result.unwrap_err();
        assert!(error.is_timeout() && !error.is_connect(), "{error}");
        assert_eq!(pooled.send_failures, 1);
        assert_eq!(pooled.pool_seen, cfg!(windows));
        assert_eq!(pooled.snapshots, [pooled_snapshot()]);
        assert!(!pooled.snapshots[0].to_string().contains("127.0.0.1"));

        // A pooled send that fails other than by timeout keeps the exact
        // legacy snapshot, though its checkout was seen.
        assert_eq!(
            approval(post(&client, &server, "approve-rewarm")).await,
            Ok(())
        );
        let closed = observed_with(post(&client, &server, "close-pooled"), true).await;
        assert!(!closed.result.unwrap_err().is_timeout());
        server.received("close-pooled").await;
        assert_eq!(closed.pool_seen, cfg!(windows));
        assert_eq!(closed.snapshots, [not_started_v1()]);

        // One POST each, the pooled ones on warm connections.
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(stall.unused_calls(), 0);
        assert_eq!(server.connections(), 3);
        assert_eq!(
            server.posts(),
            [
                on(1, &["silent-cold"]),
                on(2, &["approve-warm", "silent-pooled"]),
                on(3, &["approve-rewarm", "close-pooled"]),
            ]
            .concat()
        );
    }

    #[tokio::test]
    async fn authorization_shared_pool_checkout_is_attributed_only_to_the_send_polled() {
        let server = Server::start().await;
        // Two warm connections, then one stalled call for the other host.
        let stall = Stall::connecting([true, true, false]);
        let client = shared_client(&server, stall.clone());
        let (first, second) = tokio::join!(
            approval(post(&client, &server, "hold-w1")),
            approval(post(&client, &server, "hold-w2")),
        );
        assert_eq!((first, second), (Ok(()), Ok(())));
        assert_eq!(server.connections(), 2);

        // Polled in this order on one task: the cold send to another host
        // stalls in its own call, an unobserved send then takes one idle
        // connection, and the pooled send the other.
        let short = Duration::from_millis(800);
        let other_host = server.url.replace("127.0.0.1", "localhost");
        let (cold, unobserved, pooled) = tokio::join!(
            observed_with(
                client
                    .post(&other_host)
                    .json(&serde_json::json!({ "id": "approve-cold", "digest": "synthetic" }))
                    .timeout(short),
                true,
            ),
            approval(post(&client, &server, "approve-unobserved")),
            observed_with(post(&client, &server, "silent-pooled").timeout(short), true),
        );
        assert_eq!(unobserved, Ok(()));
        assert!(pooled.result.unwrap_err().is_timeout());
        assert_eq!(pooled.snapshots, [pooled_snapshot()]);
        // The unobserved reuse, polled between the cold send's polls, is not
        // the cold send's.
        assert!(cold.result.unwrap_err().is_timeout());
        assert!(!cold.pool_seen);
        assert_eq!(cold.snapshots.len(), 1);
        let snapshot = &cold.snapshots[0];
        assert_eq!(
            (snapshot["phase"].as_str(), snapshot["attempts"].as_u64()),
            (Some("pending"), Some(1))
        );
        assert!(snapshot.get("poolCheckout").is_none(), "{snapshot}");
        if cfg!(windows) {
            assert_eq!(
                (&snapshot["version"], &snapshot["tcpProgress"]),
                (
                    &serde_json::json!(2),
                    &serde_json::json!("no_tcp_attempt_observed")
                )
            );
        }
        assert_eq!(stall.unused_calls(), 0);
        assert_eq!(server.connections(), 2);
        let mut ids: Vec<_> = server.posts().into_iter().map(|(_, id)| id).collect();
        ids.sort();
        assert_eq!(
            ids,
            ["approve-unobserved", "hold-w1", "hold-w2", "silent-pooled"]
        );
    }

    /// An existing subscriber that counts hyper-util's pool events.
    #[cfg(windows)]
    #[derive(Clone, Default)]
    struct PoolEvents(Arc<AtomicUsize>);

    #[cfg(windows)]
    impl tracing::Subscriber for PoolEvents {
        fn enabled(&self, meta: &tracing::Metadata<'_>) -> bool {
            meta.module_path() == Some("hyper_util::client::legacy::pool")
        }
        fn event(&self, _: &tracing::Event<'_>) {
            self.0.fetch_add(1, Ordering::SeqCst);
        }
        fn new_span(&self, _: &tracing::span::Attributes<'_>) -> tracing::span::Id {
            tracing::span::Id::from_u64(1)
        }
        fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}
        fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}
        fn enter(&self, _: &tracing::span::Id) {}
        fn exit(&self, _: &tracing::span::Id) {}
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn authorization_shared_pool_checkout_never_shadows_an_existing_subscriber() {
        use tracing::instrument::WithSubscriber;
        let server = Server::start().await;
        let stall = Stall::connecting([true, true]);
        let client = shared_client(&server, stall.clone());
        let short = Duration::from_millis(800);
        assert_eq!(
            approval(post(&client, &server, "approve-warm")).await,
            Ok(())
        );
        let existing = PoolEvents::default();
        let sent = observed_with(
            post(&client, &server, "silent-existing").timeout(short),
            true,
        )
        .with_subscriber(existing.clone())
        .await;
        assert!(sent.result.unwrap_err().is_timeout());
        // The existing subscriber still received the reuse; this send's
        // snapshot is the exact legacy one.
        assert!(existing.0.load(Ordering::SeqCst) > 0);
        assert!(!sent.pool_seen);
        assert_eq!(sent.snapshots, [not_started_v1()]);

        // A later pooled send outside that scope is observed again.
        assert_eq!(
            approval(post(&client, &server, "approve-rewarm")).await,
            Ok(())
        );
        let sent = observed_with(post(&client, &server, "silent-after").timeout(short), true).await;
        assert_eq!(sent.snapshots, [pooled_snapshot()]);
        assert_eq!(stall.unused_calls(), 0);
        assert!(tracing::dispatcher::get_default(|current| {
            current.is::<tracing::subscriber::NoSubscriber>()
        }));
    }

    #[test]
    fn authorization_shared_client_is_reused_only_for_its_exact_endpoint_and_lifetime() {
        let slot = SharedClient::new();
        let builds = AtomicUsize::new(0);
        let build = || {
            builds.fetch_add(1, Ordering::SeqCst);
            reqwest::Client::builder().build()
        };
        let production = "https://hackerai.co/api/desktop/authorized-operation";
        let local = "http://localhost:3000/api/desktop/authorized-operation";
        let start = Instant::now();
        let expiry = start + SHARED_CLIENT_LIFETIME;
        let mut built = Vec::new();
        for (endpoint, at) in [
            (production, start),
            (production, expiry - Duration::from_millis(1)),
            (local, start),
            (production, start),
            (production, start + Duration::from_secs(1)),
            (production, expiry),
        ] {
            slot.get(endpoint, || at, build).unwrap();
            built.push(builds.load(Ordering::SeqCst));
        }
        // Reused within its lifetime; a different endpoint replaces the one
        // slot; an expired client is rebuilt.
        assert_eq!(built, [1, 1, 2, 3, 3, 4]);
    }

    #[test]
    fn authorization_shared_client_rechecks_competing_slot_age_after_build() {
        let endpoint = "http://localhost:3000/api/desktop/authorized-operation";
        let start = Instant::now();
        let competing_built = start + Duration::from_secs(1);
        let expiry = competing_built + SHARED_CLIENT_LIFETIME;

        for (finished, expected_built) in [
            (expiry - Duration::from_millis(1), competing_built),
            (expiry, expiry),
        ] {
            let cache = SharedClient::new();
            let time = std::cell::Cell::new(start);
            let build = || reqwest::Client::builder().no_proxy().build();
            cache
                .get(
                    endpoint,
                    || time.get(),
                    || {
                        // A competing caller fills the cache while this client builds.
                        time.set(competing_built);
                        cache.get(endpoint, || time.get(), build)?;
                        time.set(finished);
                        build()
                    },
                )
                .unwrap();

            assert_eq!(
                cache.0.lock().unwrap().as_ref().unwrap().built,
                expected_built
            );
        }
    }

    /// One independently authorized command's send, as the native path
    /// leases the cached client and settles that lease with the result.
    async fn authorize(
        cache: &SharedClient,
        server: &Server,
        stall: &Stall,
        id: &str,
    ) -> reqwest::Result<reqwest::Response> {
        let (client, lease) = cache
            .get(&server.url, Instant::now, || build_shared(stall.clone()))
            .unwrap();
        let sent = post(&client, server, id)
            .timeout(Duration::from_millis(800))
            .send()
            .await;
        lease.after_send(&sent);
        sent
    }

    #[tokio::test]
    async fn authorization_shared_send_timeout_sends_the_next_authorization_on_a_fresh_connection()
    {
        let mut server = Server::start().await;
        // Two warm connections, then only the replacement client's own call;
        // any further connector call panics.
        let stall = Stall::connecting([true, true, true]);
        let cache = SharedClient::new();
        let (first, second) = tokio::join!(
            authorize(&cache, &server, &stall, "hold-w1"),
            authorize(&cache, &server, &stall, "hold-w2"),
        );
        assert_eq!(decision(first.unwrap()).await, Ok(()));
        assert_eq!(decision(second.unwrap()).await, Ok(()));
        // Healthy warm reuse, including a denial, keeps the client.
        let denied = authorize(&cache, &server, &stall, "deny-warm").await;
        assert!(decision(denied.unwrap()).await.is_err());
        let reused = authorize(&cache, &server, &stall, "approve-warm").await;
        assert_eq!(decision(reused.unwrap()).await, Ok(()));
        assert_eq!(server.connections(), 2);

        // Both idle connections now read POSTs but never answer.
        server.stale.store(2, Ordering::SeqCst);
        let error = authorize(&cache, &server, &stall, "approve-stale")
            .await
            .expect_err("a stale connection never answers");
        assert!(error.is_timeout() && !error.is_connect(), "{error}");
        server.received("approve-stale").await;

        // The next authorization is answered on a new connection, not sent
        // to the other stale idle one.
        let next = authorize(&cache, &server, &stall, "approve-next")
            .await
            .expect("a fresh connection answers");
        assert_eq!(decision(next).await, Ok(()));
        // The replacement is then reused as before.
        let after = authorize(&cache, &server, &stall, "approve-after").await;
        assert_eq!(decision(after.unwrap()).await, Ok(()));

        // Give an unexpected replay time to arrive before counting.
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(stall.unused_calls(), 0);
        assert_eq!(server.connections(), 3);
        let posts = server.posts();
        let stale: Vec<_> = posts
            .iter()
            .filter(|(_, id)| id == "approve-stale")
            .collect();
        assert!(matches!(stale[..], [(1 | 2, _)]), "{posts:?}");
        assert_eq!(
            posts
                .iter()
                .filter(|(c, _)| *c == 3)
                .cloned()
                .collect::<Vec<_>>(),
            on(3, &["approve-next", "approve-after"])
        );
        assert_eq!(posts.len(), 7, "{posts:?}");
    }

    #[tokio::test]
    async fn authorization_shared_send_retires_only_the_client_generation_it_used() {
        // A real send timeout after connecting, before any headers.
        let server = Server::start().await;
        server.stale.store(usize::MAX, Ordering::SeqCst);
        let timed_out = reqwest::Client::builder()
            .no_proxy()
            .build()
            .unwrap()
            .post(&server.url)
            .json(&serde_json::json!({ "id": "approve-1", "digest": "synthetic" }))
            .timeout(Duration::from_millis(200))
            .send()
            .await
            .map(|_| ());
        assert!(matches!(&timed_out, Err(e) if e.is_timeout() && !e.is_connect()));
        // A connect timeout, and a connection failure that is not a timeout.
        let connect_timeout = reqwest::Client::builder()
            .no_proxy()
            .connect_timeout(Duration::from_millis(200))
            .connector_layer(Stall::connecting([false]))
            .build()
            .unwrap()
            .post(&server.url)
            .send()
            .await
            .map(|_| ());
        assert!(matches!(&connect_timeout, Err(e) if e.is_timeout() && e.is_connect()));
        let refused_on = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let refused_url = format!("http://{}/", refused_on.local_addr().unwrap());
        drop(refused_on);
        let refused = reqwest::Client::builder()
            .no_proxy()
            .build()
            .unwrap()
            .post(refused_url)
            .send()
            .await
            .map(|_| ());
        assert!(matches!(&refused, Err(e) if !e.is_timeout()));

        let cache = SharedClient::new();
        let builds = AtomicUsize::new(0);
        let build = || {
            builds.fetch_add(1, Ordering::SeqCst);
            reqwest::Client::builder().no_proxy().build()
        };
        let endpoint = "https://hackerai.co/api/desktop/authorized-operation";
        let start = Instant::now();
        let lease = |at: Instant| cache.get(endpoint, || at, build).unwrap().1;
        let built = || builds.load(Ordering::SeqCst);

        // Three sends on the first client; other outcomes keep it and
        // settle nothing.
        let (first, late, concurrent) = (lease(start), lease(start), lease(start));
        for kept in [Ok(()), connect_timeout, refused] {
            assert_eq!(lease(start).after_send(&kept), None);
        }
        assert_eq!(built(), 1);
        // One send's timeout retires it; another timeout of that client
        // before any rebuild finds the slot already empty.
        use ClientRetirement::*;
        assert_eq!(first.after_send(&timed_out), Some(Retired));
        assert_eq!(late.after_send(&timed_out), Some(AlreadyEmpty));
        // The next send builds a new client.
        let replacement = lease(start);
        assert_eq!(built(), 2);
        // The concurrent send's later timeout leaves the replacement in use.
        assert_eq!(concurrent.after_send(&timed_out), Some(AlreadyReplaced));
        lease(start);
        assert_eq!(built(), 2);
        // Nor can a timeout on an expired client retire its successor.
        let successor = start + SHARED_CLIENT_LIFETIME;
        lease(successor);
        assert_eq!(built(), 3);
        assert_eq!(replacement.after_send(&timed_out), Some(AlreadyReplaced));
        lease(successor);
        assert_eq!(built(), 3);
    }

    /// v4 on Windows: the pooled snapshot with this settlement; the exact v1
    /// elsewhere.
    fn settled_snapshot(retirement: &str) -> serde_json::Value {
        let mut snapshot = pooled_snapshot();
        if cfg!(windows) {
            snapshot["version"] = 4.into();
            snapshot["clientRetirement"] = retirement.into();
        }
        snapshot
    }

    /// Two pooled sends lease the same client; the early one times out
    /// first and retires it, then, when `replace`, an authorization builds and
    /// uses its replacement before the late one times out.
    async fn late_lease(replace: bool) -> [(Observed, Option<ClientRetirement>, usize); 2] {
        let server = Server::start().await;
        // Two warm connections, then only the replacement's own call.
        let stall = Stall::connecting(vec![true; if replace { 3 } else { 2 }]);
        let cache = SharedClient::new();
        let (first, second) = tokio::join!(
            authorize(&cache, &server, &stall, "hold-w1"),
            authorize(&cache, &server, &stall, "hold-w2"),
        );
        assert_eq!(decision(first.unwrap()).await, Ok(()));
        assert_eq!(decision(second.unwrap()).await, Ok(()));
        // Both idle connections now read POSTs but never answer.
        server.stale.store(2, Ordering::SeqCst);
        let lease = || {
            cache
                .get(&server.url, Instant::now, || build_shared(stall.clone()))
                .unwrap()
        };
        let ((early_client, early), (late_client, late)) = (lease(), lease());
        let early = async {
            let early = observed_lease(
                post(&early_client, &server, "approve-early").timeout(Duration::from_millis(800)),
                true,
                true,
                Some(early),
            )
            .await;
            if replace {
                let next = authorize(&cache, &server, &stall, "approve-next").await;
                assert_eq!(decision(next.unwrap()).await, Ok(()));
            }
            early
        };
        let late = observed_lease(
            post(&late_client, &server, "approve-late").timeout(Duration::from_millis(2000)),
            true,
            true,
            Some(late),
        );
        let (early, late) = tokio::join!(early, late);
        // Give an unexpected replay time to arrive before counting.
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(stall.unused_calls(), 0);
        // Each POST once; the two pooled ones on the two stale connections,
        // and only the replacement's own on a new one.
        let posts = server.posts();
        let mut ids: Vec<_> = posts.iter().map(|(_, id)| id.as_str()).collect();
        ids.sort();
        let mut expected = vec!["approve-early", "approve-late", "hold-w1", "hold-w2"];
        if replace {
            expected.push("approve-next");
            expected.sort();
        }
        assert_eq!(ids, expected, "{posts:?}");
        for (connection, id) in &posts {
            assert_eq!(*connection <= 2, id != "approve-next", "{posts:?}");
        }
        assert_eq!(server.connections(), if replace { 3 } else { 2 });
        [early, late]
    }

    #[tokio::test]
    async fn authorization_shared_send_timeout_reports_its_own_lease_settlement() {
        use ClientRetirement::*;
        for (replace, late_outcome, late_wire) in [
            (true, AlreadyReplaced, "already_replaced"),
            (false, AlreadyEmpty, "already_empty"),
        ] {
            let [early, late] = late_lease(replace).await;
            for ((observed, retirement, before_settlement), outcome, wire) in
                [(early, Retired, "retired"), (late, late_outcome, late_wire)]
            {
                let error = observed.result.unwrap_err();
                assert!(error.is_timeout() && !error.is_connect(), "{error}");
                assert_eq!(observed.send_failures, 1);
                assert_eq!(observed.pool_seen, cfg!(windows));
                // The settlement this send's own lease made under the lock.
                assert_eq!(retirement, Some(outcome));
                // Held only where it can become v4; sent once either way,
                // with no generation, endpoint or other value.
                assert_eq!(before_settlement, usize::from(!cfg!(windows)));
                assert_eq!(observed.snapshots, [settled_snapshot(wire)]);
                assert!(!observed.snapshots[0].to_string().contains("127.0.0.1"));
            }
        }
    }

    #[tokio::test]
    async fn authorization_shared_client_retirement_joins_only_an_opted_in_pooled_timeout() {
        let server = Server::start().await;
        // The cold send's own call, then one warm call per rebuilt client.
        let stall = Stall::connecting([true, true, true]);
        let cache = SharedClient::new();
        let short = Duration::from_millis(800);
        let leased = |id: &str| {
            let (client, lease) = cache
                .get(&server.url, Instant::now, || build_shared(stall.clone()))
                .unwrap();
            (post(&client, &server, id), lease)
        };

        // A timeout of the send's own connector call keeps its snapshot and
        // sends it at the failure, though its lease retires the client.
        let (request, lease) = leased("silent-cold");
        let (cold, retirement, before_settlement) =
            observed_lease(request.timeout(short), true, true, Some(lease)).await;
        assert!(cold.result.unwrap_err().is_timeout());
        assert_eq!(retirement, Some(ClientRetirement::Retired));
        assert_eq!(before_settlement, 1);
        let snapshot = &cold.snapshots[..];
        assert_eq!(snapshot.len(), 1);
        assert_eq!(
            (
                snapshot[0]["phase"].as_str(),
                snapshot[0]["attempts"].as_u64()
            ),
            (Some("connected"), Some(1))
        );
        assert!(
            snapshot[0].get("clientRetirement").is_none(),
            "{snapshot:?}"
        );
        assert!(snapshot[0].get("poolCheckout").is_none(), "{snapshot:?}");

        // Without the opt-in a pooled timeout keeps the exact v3, sent at the
        // failure, though its lease settles the same way.
        let (warm, lease) = leased("approve-warm");
        let sent = warm.send().await;
        assert_eq!(lease.after_send(&sent), None);
        assert_eq!(decision(sent.unwrap()).await, Ok(()));
        let (request, lease) = leased("silent-plain");
        let (plain, retirement, before_settlement) =
            observed_lease(request.timeout(short), true, false, Some(lease)).await;
        assert!(plain.result.unwrap_err().is_timeout());
        assert_eq!(retirement, Some(ClientRetirement::Retired));
        assert_eq!(before_settlement, 1);
        assert_eq!(plain.snapshots, [pooled_snapshot()]);

        // A pooled send that fails other than by timeout settles nothing and
        // keeps the exact legacy snapshot, sent at the failure.
        let (rewarm, lease) = leased("approve-rewarm");
        let sent = rewarm.send().await;
        assert_eq!(lease.after_send(&sent), None);
        assert_eq!(decision(sent.unwrap()).await, Ok(()));
        let (request, lease) = leased("close-pooled");
        let (closed, retirement, before_settlement) =
            observed_lease(request, true, true, Some(lease)).await;
        assert!(!closed.result.unwrap_err().is_timeout());
        assert_eq!(closed.pool_seen, cfg!(windows));
        assert_eq!(retirement, None);
        assert_eq!(before_settlement, 1);
        assert_eq!(closed.snapshots, [not_started_v1()]);

        // One POST each: nothing was resent.
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(stall.unused_calls(), 0);
        assert_eq!(server.connections(), 3);
        assert_eq!(
            server.posts(),
            [
                on(1, &["silent-cold"]),
                on(2, &["approve-warm", "silent-plain"]),
                on(3, &["approve-rewarm", "close-pooled"]),
            ]
            .concat()
        );
    }

    #[tokio::test]
    async fn authorization_client_pools_both_operations_and_retire_all_evicts_both() {
        let server = Server::start().await;
        // Separate endpoints/pools: both Standard and StreamCommand reuse their
        // own cached clients across calls, and retire_all() clears both pools.
        let (std_client_1, _, std_lease_1) = client(
            Operation::Standard,
            &server.url,
            None::<fn(ConnectorPhaseSnapshot)>,
            false,
            false,
            false,
            false,
        )
        .await
        .unwrap();
        let (std_client_2, _, std_lease_2) = client(
            Operation::Standard,
            &server.url,
            None::<fn(ConnectorPhaseSnapshot)>,
            false,
            false,
            false,
            false,
        )
        .await
        .unwrap();
        let std_gen_1 = std_lease_1.unwrap().generation;
        let std_gen_2 = std_lease_2.unwrap().generation;
        assert_eq!(
            std_gen_1, std_gen_2,
            "Standard operation must reuse its pooled client across calls"
        );
        assert_eq!(
            approval(post(&std_client_1, &server, "approve-std-1")).await,
            Ok(())
        );
        assert_eq!(
            approval(post(&std_client_2, &server, "approve-std-2")).await,
            Ok(())
        );
        assert_eq!(
            server.connections(),
            1,
            "reused Standard client must share one warm connection"
        );

        let (stream_client_1, _, stream_lease_1) = client(
            Operation::StreamCommand,
            &server.url,
            None::<fn(ConnectorPhaseSnapshot)>,
            false,
            false,
            false,
            false,
        )
        .await
        .unwrap();
        let (stream_client_2, _, stream_lease_2) = client(
            Operation::StreamCommand,
            &server.url,
            None::<fn(ConnectorPhaseSnapshot)>,
            false,
            false,
            false,
            false,
        )
        .await
        .unwrap();
        let stream_gen_1 = stream_lease_1.unwrap().generation;
        let stream_gen_2 = stream_lease_2.unwrap().generation;
        assert_eq!(
            stream_gen_1, stream_gen_2,
            "StreamCommand operation must reuse its pooled client across calls"
        );
        assert_eq!(
            approval(post(&stream_client_1, &server, "approve-stream-1")).await,
            Ok(())
        );
        assert_eq!(
            approval(post(&stream_client_2, &server, "approve-stream-2")).await,
            Ok(())
        );
        assert_eq!(
            server.connections(),
            2,
            "StreamCommand pool should keep its own connection separate from Standard"
        );

        retire_all();

        let (_, _, std_lease_after) = client(
            Operation::Standard,
            &server.url,
            None::<fn(ConnectorPhaseSnapshot)>,
            false,
            false,
            false,
            false,
        )
        .await
        .unwrap();
        let (_, _, stream_lease_after) = client(
            Operation::StreamCommand,
            &server.url,
            None::<fn(ConnectorPhaseSnapshot)>,
            false,
            false,
            false,
            false,
        )
        .await
        .unwrap();
        assert_ne!(
            std_lease_after.unwrap().generation,
            std_gen_1,
            "retire_all must evict SHARED_STANDARD"
        );
        assert_ne!(
            stream_lease_after.unwrap().generation,
            stream_gen_1,
            "retire_all must evict SHARED_STREAM"
        );
    }
}
