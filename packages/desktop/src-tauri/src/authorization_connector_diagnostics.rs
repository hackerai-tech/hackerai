//! Optional connector phase snapshot for the native authorization POST.
//!
//! A pass-through tower layer around reqwest's own connector records only how
//! many times the connector was called and whether the single call's future
//! had resolved when the send failed. `connected` means only that the
//! underlying connector (as reqwest configures DNS, proxy, TCP and TLS)
//! returned a connection: never that the request was written or delivered.
//! The v1 snapshot does not distinguish DNS, TCP and TLS. Nothing is read from the request
//! URI, the connection or the error, so the snapshot holds no URL, address,
//! hostname, header, body, error text or identifier.
//!
//! With a separate opt-in, the same record is also read once when a send's
//! response headers are available, for the read timing of a body that later
//! timed out. That copy claims only phases the headers support.
//!
//! On Windows only, with its own literal opt-in beside the connector channel,
//! the single call's polls also read hyper-util's own TCP connect callsites
//! (metadata only, never their fields). A send failure's snapshot then becomes
//! v2 with a closed TCP progress, but only when every poll of that one call
//! was observed and the progress agrees with its phase; otherwise it stays the
//! exact v1. The headers copy is always v1. Progress never claims a DNS
//! failure, a TLS state or a written request.
//!
//! With one more literal opt-in beside that one, the same callsites' times
//! are also kept lock-free, and a v2 `tcp_connected` snapshot of one fully
//! observed call becomes v5: the first TCP attempt's and the first returned
//! stream's offsets from that call's start, with the bounded attempt count.
//! Offsets that disagree with the call's own time, or more attempts than the
//! bound, keep the exact v2. The offsets tell a late TCP connection from a
//! stall after it, never a TLS state or a written request.
//!
//! A client shared by several sends carries one layer without a record. Each
//! observed send installs its own record only while that send is polled, and
//! a connector call is counted by the send that made it. That send's pool
//! checkout can still win after its own call started; hyper-util then finishes
//! the call in the background for the pool. A shared send's single call
//! therefore claims a phase only when it ended inside that send: one that
//! outlived the send, or was polled or dropped outside it, omits the snapshot.
//! A send that reused a pooled connection made no call and stays
//! `not_started`.
//!
//! On Windows only, with a further literal opt-in for a shared send, every
//! poll of that send also reads hyper-util's own pool reuse callsite (metadata
//! only, never its fields, which hold the URI). A send failure that was
//! reqwest's own timeout, with no connector call of its own, is then v3 with
//! `poolCheckout: observed`, but only when that callsite fired while this send
//! was polled. That proves a checkout of an idle pooled connection for this
//! send, never that the request was written, sent or arrived. Without the
//! observation the snapshot stays exactly as before.
//!
//! With one more literal opt-in beside that one, a v3 snapshot is held until
//! the same send's shared client lease has settled, then sent once as v4 with
//! what that settlement found under the slot's lock: it retired the client
//! this send used, or another client had already replaced it, or the slot was
//! already empty. Every other snapshot, and v3 without a settlement, is sent
//! exactly as before. The settlement says nothing about any connection or
//! request.

use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use tower_layer::Layer;
use tower_service::Service;

const MAX_ELAPSED_MS: u64 = 60_000;
/// Connector calls are counted up to this bound and saturate there.
const MAX_ATTEMPTS: u8 = 8;

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ConnectorPhase {
    /// The connector was never called.
    NotStarted,
    /// The single call had not resolved. It may have been dropped with the
    /// failed send; it is never reported as finished afterwards.
    Pending,
    /// The single call returned a connection. Not a written or delivered
    /// request.
    Connected,
    /// The single call returned an error.
    Failed,
    /// More than one call; no single phase is claimed.
    Multiple,
}

/// Sent on its own optional channel so the frozen send receipts are unchanged.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorPhaseSnapshot {
    version: u8,
    phase: ConnectorPhase,
    /// Connector calls, at most `MAX_ATTEMPTS`.
    attempts: u8,
    /// Monotonic time of the single call: until it resolved, or until the
    /// snapshot while pending. Null when no single call exists.
    elapsed_ms: Option<u64>,
    /// Only in v2: the single call's observed TCP progress. Absent from v1.
    #[cfg(windows)]
    #[serde(skip_serializing_if = "Option::is_none")]
    tcp_progress: Option<tcp_progress::TcpProgress>,
    /// Only in v5, beside v2's `tcp_connected`: the call's TCP offsets, all
    /// three keys or none. Absent from v1 to v4.
    #[cfg(windows)]
    #[serde(flatten)]
    tcp_timing: Option<tcp_progress::TcpTiming>,
    /// Only in v3, beside `not_started`: this send checked out a pooled
    /// connection. Absent from v1 and v2.
    #[cfg(windows)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pool_checkout: Option<tcp_progress::PoolCheckout>,
    /// Only in v4, beside v3's checkout: how this send's own shared client
    /// lease settled. Absent from v1 to v3.
    #[cfg(windows)]
    #[serde(skip_serializing_if = "Option::is_none")]
    client_retirement: Option<ClientRetirement>,
}

/// What a timed-out send's shared client lease found when it settled, under
/// the slot's lock. Never a connection or request state.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ClientRetirement {
    /// The slot still held the client this send used, and was emptied.
    Retired,
    /// Another client was already in the slot; it was kept.
    AlreadyReplaced,
    /// The slot was already empty.
    AlreadyEmpty,
}

impl ConnectorPhaseSnapshot {
    /// Only a v3 pooled checkout waits for its send's lease settlement.
    fn awaits_client_retirement(&self) -> bool {
        #[cfg(windows)]
        return self.version == 3 && self.pool_checkout.is_some();
        #[cfg(not(windows))]
        false
    }

    /// v4 when this is a v3 pooled checkout and the lease settled; otherwise
    /// exactly this snapshot.
    fn with_client_retirement(self, retirement: Option<ClientRetirement>) -> Self {
        #[cfg(windows)]
        if let Some(retirement) = retirement.filter(|_| self.awaits_client_retirement()) {
            return Self {
                version: 4,
                client_retirement: Some(retirement),
                ..self
            };
        }
        #[cfg(not(windows))]
        let _ = retirement;
        self
    }
}

fn bounded_elapsed_ms(elapsed: Duration) -> u64 {
    u64::try_from(elapsed.as_millis())
        .unwrap_or(MAX_ELAPSED_MS)
        .min(MAX_ELAPSED_MS)
}

#[derive(Default)]
struct Attempts {
    count: u8,
    first_started: Option<Instant>,
    /// When the first call resolved, and whether it returned a connection.
    first_settled: Option<(Instant, bool)>,
    /// Shared sends only: the first call resolved or was dropped.
    first_ended: bool,
    /// Shared sends only: the first call was polled or dropped outside its
    /// own send, so the send did not wait on it.
    first_detached: bool,
}

#[derive(Default)]
struct TrackerState {
    attempts: Mutex<Attempts>,
    /// Set once any update could not be recorded; the snapshot is then omitted.
    lost: AtomicBool,
    /// The record of one send on a shared client; see the module notes.
    shared: bool,
    /// Lock-free marks of the first call's TCP progress, when opted in.
    #[cfg(windows)]
    tcp: tcp_progress::TcpMarks,
    /// A shared send's own pool checkout, when opted in.
    #[cfg(windows)]
    pool: tcp_progress::PoolMark,
}

/// Never waits on the connector path: a contended or poisoned record is marked
/// lost and its optional snapshot omitted, rather than blocking the connector
/// or reporting a phase it may not have.
#[derive(Clone, Default)]
struct ConnectorPhaseTracker(Arc<TrackerState>);

impl ConnectorPhaseTracker {
    /// A tracker whose first call's polls also observe TCP progress.
    #[cfg(all(windows, test))]
    fn observing_tcp() -> Self {
        Self(Arc::new(TrackerState {
            tcp: tcp_progress::TcpMarks::requested(false),
            ..TrackerState::default()
        }))
    }

    /// An opted-in send's record. `tcp_progress` and `pool_checkout` are
    /// honored only on Windows, where the callsite reader is registered before
    /// the first poll, for the life of the process. `tcp_timing` is honored
    /// only beside `tcp_progress`, and `pool_checkout` only for a shared send.
    fn for_send(tcp_progress: bool, tcp_timing: bool, pool_checkout: bool, shared: bool) -> Self {
        #[cfg(windows)]
        let tcp = if tcp_progress {
            tcp_progress::register();
            tcp_progress::TcpMarks::requested(tcp_timing)
        } else {
            tcp_progress::TcpMarks::default()
        };
        #[cfg(windows)]
        let pool = if pool_checkout && shared {
            tcp_progress::register();
            tcp_progress::PoolMark::requested()
        } else {
            tcp_progress::PoolMark::default()
        };
        #[cfg(not(windows))]
        let _ = (tcp_progress, tcp_timing, pool_checkout);
        Self(Arc::new(TrackerState {
            shared,
            #[cfg(windows)]
            tcp,
            #[cfg(windows)]
            pool,
            ..TrackerState::default()
        }))
    }

    /// Whether this tracker's send is the one being polled on this task.
    fn is_current_send(&self) -> bool {
        SEND.try_with(|current| Arc::ptr_eq(&current.0, &self.0))
            .unwrap_or(false)
    }

    /// Shared sends only: records that the first call ended, and whether
    /// that happened outside its own send.
    fn end_first(&self) {
        let detached = !self.is_current_send();
        self.try_with_attempts(|attempts| {
            attempts.first_ended = true;
            attempts.first_detached |= detached;
        });
    }

    /// Shared sends only: a poll of the first call outside its own send.
    fn detach_first(&self) {
        self.try_with_attempts(|attempts| attempts.first_detached = true);
    }

    fn try_with_attempts<T>(&self, f: impl FnOnce(&mut Attempts) -> T) -> Option<T> {
        match self.0.attempts.try_lock() {
            Ok(mut attempts) => Some(f(&mut attempts)),
            Err(_) => {
                self.0.lost.store(true, Ordering::SeqCst);
                None
            }
        }
    }

    /// Counts a call; returns whether it is the first one.
    fn start(&self) -> bool {
        self.try_with_attempts(|attempts| {
            let first = attempts.count == 0;
            attempts.count = attempts.count.saturating_add(1).min(MAX_ATTEMPTS);
            if first {
                attempts.first_started = Some(Instant::now());
            }
            first
        })
        .unwrap_or(false)
    }

    fn settle_first(&self, connected: bool) {
        self.try_with_attempts(|attempts| {
            attempts
                .first_settled
                .get_or_insert((Instant::now(), connected));
        });
    }

    /// A copied value: a call that resolves later cannot change it. `None`
    /// when any update was lost, or when a shared send's single call did not
    /// end inside that send.
    fn snapshot(&self) -> Option<ConnectorPhaseSnapshot> {
        self.timed_snapshot().map(|(snapshot, _)| snapshot)
    }

    /// As `snapshot`, with the single call's start and its unbounded time
    /// behind `elapsed_ms`, when there is a single call.
    fn timed_snapshot(&self) -> Option<(ConnectorPhaseSnapshot, Option<(Instant, Duration)>)> {
        let shared = self.0.shared;
        let snapshot = self.try_with_attempts(|attempts| {
            if shared && attempts.count == 1 && (!attempts.first_ended || attempts.first_detached) {
                return None;
            }
            let (phase, single) = match (attempts.count, attempts.first_started) {
                (1, Some(started)) => match attempts.first_settled {
                    None => (ConnectorPhase::Pending, Some((started, started.elapsed()))),
                    Some((settled, connected)) => (
                        if connected {
                            ConnectorPhase::Connected
                        } else {
                            ConnectorPhase::Failed
                        },
                        Some((started, settled.saturating_duration_since(started))),
                    ),
                },
                (0, _) => (ConnectorPhase::NotStarted, None),
                _ => (ConnectorPhase::Multiple, None),
            };
            let snapshot = ConnectorPhaseSnapshot {
                version: 1,
                phase,
                attempts: attempts.count,
                elapsed_ms: single.map(|(_, elapsed)| bounded_elapsed_ms(elapsed)),
                #[cfg(windows)]
                tcp_progress: None,
                #[cfg(windows)]
                tcp_timing: None,
                #[cfg(windows)]
                pool_checkout: None,
                #[cfg(windows)]
                client_retirement: None,
            };
            Some((snapshot, single))
        });
        // Read after the attempt: a failed snapshot also marks the record lost.
        snapshot
            .flatten()
            .filter(|_| !self.0.lost.load(Ordering::SeqCst))
    }

    /// The send failure's snapshot: v2 with TCP progress only on Windows, when
    /// opted in, and when that progress is trustworthy for the single call;
    /// otherwise exactly `snapshot`. The marks are read before the phase, so
    /// a connection returned in between is rejected rather than understated.
    /// v3 instead, only on Windows and when opted in, for reqwest's own
    /// timeout of a send that made no connector call and was seen checking
    /// out a pooled connection. The two never apply together: progress needs
    /// one call. v5 instead of v2 only with the timing opt-in, for a
    /// `tcp_connected` call whose offsets agree with its own time. The times
    /// are read before the marks, so a mark without its time is rejected.
    fn failure_snapshot(&self, timeout: bool) -> Option<ConnectorPhaseSnapshot> {
        #[cfg(windows)]
        let times = self.0.tcp.read_times();
        #[cfg(windows)]
        let marks = self.0.tcp.read();
        #[cfg(windows)]
        let pooled = timeout && self.0.pool.observed();
        #[cfg(not(windows))]
        let _ = timeout;
        let (snapshot, single) = self.timed_snapshot()?;
        #[cfg(not(windows))]
        let _ = single;
        #[cfg(windows)]
        if pooled && snapshot.phase == ConnectorPhase::NotStarted {
            return Some(ConnectorPhaseSnapshot {
                version: 3,
                pool_checkout: Some(tcp_progress::PoolCheckout::Observed),
                ..snapshot
            });
        }
        #[cfg(windows)]
        let snapshot = match marks.and_then(|marks| tcp_progress::progress(marks, &snapshot)) {
            Some(progress) => {
                let tcp_timing = times
                    .zip(single)
                    .filter(|_| progress == tcp_progress::TcpProgress::TcpConnected)
                    .and_then(|(times, (started, elapsed))| times.offsets(started, elapsed));
                ConnectorPhaseSnapshot {
                    version: if tcp_timing.is_some() { 5 } else { 2 },
                    tcp_progress: Some(progress),
                    tcp_timing,
                    ..snapshot
                }
            }
            None => snapshot,
        };
        Some(snapshot)
    }
}

tokio::task_local! {
    /// The record of the shared-client send being polled on this task.
    static SEND: ConnectorPhaseTracker;
}

/// A client's own record, or `None` on a shared client: each call is then
/// counted by the record of the send polling it, if that send observes.
#[derive(Clone)]
struct ConnectorPhaseLayer(Option<ConnectorPhaseTracker>);

impl<S> Layer<S> for ConnectorPhaseLayer {
    type Service = ConnectorPhaseService<S>;

    fn layer(&self, inner: S) -> Self::Service {
        ConnectorPhaseService {
            inner,
            tracker: self.0.clone(),
        }
    }
}

#[derive(Clone)]
struct ConnectorPhaseService<S> {
    inner: S,
    tracker: Option<ConnectorPhaseTracker>,
}

impl<S, Request> Service<Request> for ConnectorPhaseService<S>
where
    S: Service<Request>,
    S::Future: Unpin,
{
    type Response = S::Response;
    type Error = S::Error;
    type Future = ConnectorPhaseFuture<S::Future>;

    /// Readiness belongs to the same inner service that is then called.
    fn poll_ready(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        self.inner.poll_ready(cx)
    }

    fn call(&mut self, request: Request) -> Self::Future {
        // hyper-util makes a call only while polling the send that needs it.
        let tracker = match &self.tracker {
            Some(tracker) => Some(tracker.clone()),
            None => SEND.try_with(ConnectorPhaseTracker::clone).ok(),
        };
        let first = tracker.filter(ConnectorPhaseTracker::start);
        ConnectorPhaseFuture {
            inner: self.inner.call(request),
            first,
        }
    }
}

/// Owns the inner future, so dropping this cancels it; its output is returned
/// unchanged.
struct ConnectorPhaseFuture<F> {
    inner: F,
    first: Option<ConnectorPhaseTracker>,
}

impl<F> Drop for ConnectorPhaseFuture<F> {
    fn drop(&mut self) {
        // An unresolved first call dropped, normally with its failed send.
        if let Some(tracker) = self.first.take().filter(|tracker| tracker.0.shared) {
            tracker.end_first();
        }
    }
}

impl<F, T, E> Future for ConnectorPhaseFuture<F>
where
    F: Future<Output = Result<T, E>> + Unpin,
{
    type Output = F::Output;

    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        let this = &mut *self;
        // Marked before the poll that may resolve it, so a snapshot never
        // sees a background result without the mark.
        if let Some(tracker) = &this.first {
            if tracker.0.shared && !tracker.is_current_send() {
                tracker.detach_first();
            }
        }
        let inner = Pin::new(&mut this.inner);
        // Only the first call's own polls are observed, and only when opted in.
        #[cfg(windows)]
        let polled = match &this.first {
            Some(tracker) if tracker.0.tcp.is_requested() => {
                tcp_progress::observe(tracker, || inner.poll(cx))
            }
            _ => inner.poll(cx),
        };
        #[cfg(not(windows))]
        let polled = inner.poll(cx);
        let output = std::task::ready!(polled);
        if let Some(tracker) = this.first.take() {
            tracker.settle_first(output.is_ok());
            if tracker.0.shared {
                tracker.end_first();
            }
        }
        Poll::Ready(output)
    }
}

/// Present only when the frontend supplied the connector channel.
pub struct ConnectorPhaseReport<H> {
    tracker: ConnectorPhaseTracker,
    observer: H,
    /// Only with the client retirement opt-in: where a v3 failure snapshot
    /// and its observer wait for the lease settlement.
    held: Option<HeldSnapshot<H>>,
}

/// A failure snapshot taken at the send failure, with its observer.
type HeldSnapshot<H> = Arc<Mutex<Option<(ConnectorPhaseSnapshot, H)>>>;

impl<H: FnOnce(ConnectorPhaseSnapshot)> ConnectorPhaseReport<H> {
    /// The handle that sends a held v3 snapshot once this send's lease has
    /// settled; `None` without the opt-in.
    pub fn after_lease(&self) -> Option<LeaseSettledSnapshot<H>> {
        self.held
            .clone()
            .map(|held| LeaseSettledSnapshot(Some(held)))
    }
}

/// Sends a held snapshot exactly once: as v4 with the settlement passed to
/// `settle`, or unchanged when no settlement is given or the handle is
/// dropped first. A send that held nothing sends nothing.
pub struct LeaseSettledSnapshot<H: FnOnce(ConnectorPhaseSnapshot)>(Option<HeldSnapshot<H>>);

impl<H: FnOnce(ConnectorPhaseSnapshot)> LeaseSettledSnapshot<H> {
    /// `retirement` must come from this same send's own lease.
    pub fn settle(mut self, retirement: Option<ClientRetirement>) {
        self.send(retirement);
    }

    fn send(&mut self, retirement: Option<ClientRetirement>) {
        let Some(pending) = self.0.take() else {
            return;
        };
        let held = pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        if let Some((snapshot, observer)) = held {
            let snapshot = snapshot.with_client_retirement(retirement);
            // As the failure observers: a panicking observer never reaches
            // the authorization result.
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| observer(snapshot)));
        }
    }
}

impl<H: FnOnce(ConnectorPhaseSnapshot)> Drop for LeaseSettledSnapshot<H> {
    fn drop(&mut self) {
        self.send(None);
    }
}

impl<H> ConnectorPhaseReport<H> {
    /// The same tracker, for a successful send's read timing only. It never
    /// reports on its own and leaves the send-failure snapshot unchanged.
    pub fn probe(&self) -> ConnectorPhaseProbe {
        ConnectorPhaseProbe(self.tracker.clone())
    }

    /// The same tracker, for `within` this report's own send.
    pub fn scope(&self) -> SendScope {
        SendScope(self.tracker.clone())
    }
}

/// Reads the existing connector record when a send's response headers are
/// available. Only phases those headers support are returned.
pub struct ConnectorPhaseProbe(ConnectorPhaseTracker);

impl ConnectorPhaseProbe {
    /// The snapshot as the headers arrived `headers_elapsed` after the send
    /// started: either one returned connection, whose time cannot exceed the
    /// headers' time, or several calls with no single phase or time. A phase a
    /// response contradicts (not started, pending or failed), an inconsistent
    /// count or time, or a lost record returns `None`.
    pub fn at_headers(&self, headers_elapsed: Duration) -> Option<ConnectorPhaseSnapshot> {
        let snapshot = self.0.snapshot()?;
        let supported = match (snapshot.phase, snapshot.elapsed_ms) {
            (ConnectorPhase::Connected, Some(elapsed_ms)) => {
                snapshot.attempts == 1 && elapsed_ms <= bounded_elapsed_ms(headers_elapsed)
            }
            (ConnectorPhase::Multiple, None) => (2..=MAX_ATTEMPTS).contains(&snapshot.attempts),
            _ => false,
        };
        supported.then_some(snapshot)
    }
}

#[cfg(test)]
impl ConnectorPhaseProbe {
    /// Whether this send's own scope saw a pool checkout, whatever its
    /// outcome. Always false off Windows.
    pub fn pool_checkout_seen(&self) -> bool {
        #[cfg(windows)]
        return self.0 .0.pool.observed();
        #[cfg(not(windows))]
        false
    }
}

/// Without an observer, returns `builder` untouched: reqwest keeps its
/// unlayered connector. With one, wraps the existing connector in the
/// pass-through layer; reqwest still builds the connector, resolver, proxies
/// and TLS itself.
#[cfg(test)]
pub fn observe_connector<H>(
    builder: reqwest::ClientBuilder,
    observer: Option<H>,
) -> (reqwest::ClientBuilder, Option<ConnectorPhaseReport<H>>)
where
    H: FnOnce(ConnectorPhaseSnapshot),
{
    observe_connector_with_tcp_progress(builder, observer, false, false)
}

/// As `observe_connector`. `tcp_progress` is honored only on Windows and only
/// beside an observer: the first call's polls then read hyper-util's TCP
/// connect callsites. `tcp_timing`, only beside it, also keeps their times.
/// Elsewhere both are ignored and the snapshot stays v1.
pub fn observe_connector_with_tcp_progress<H>(
    builder: reqwest::ClientBuilder,
    observer: Option<H>,
    tcp_progress: bool,
    tcp_timing: bool,
) -> (reqwest::ClientBuilder, Option<ConnectorPhaseReport<H>>)
where
    H: FnOnce(ConnectorPhaseSnapshot),
{
    let Some(observer) = observer else {
        return (builder, None);
    };
    let tracker = ConnectorPhaseTracker::for_send(tcp_progress, tcp_timing, false, false);
    let builder = builder.connector_layer(ConnectorPhaseLayer(Some(tracker.clone())));
    let report = ConnectorPhaseReport {
        tracker,
        observer,
        held: None,
    };
    (builder, Some(report))
}

/// For a client that several sends share: the pass-through layer always
/// wraps its connector, and records nothing outside an observed send's scope.
pub fn shared_connector_layer(builder: reqwest::ClientBuilder) -> reqwest::ClientBuilder {
    builder.connector_layer(ConnectorPhaseLayer(None))
}

/// As `observe_connector_with_tcp_progress`, for one send on a client built
/// with `shared_connector_layer`. Its calls are recorded only while that send
/// runs inside `within` its own `scope`. `pool_checkout`, honored only on
/// Windows beside an observer, also reads that send's own pool checkout.
/// `client_retirement`, honored only beside `pool_checkout`, holds that
/// send's v3 snapshot for `after_lease`.
pub fn observe_shared_send<H>(
    observer: Option<H>,
    tcp_progress: bool,
    tcp_timing: bool,
    pool_checkout: bool,
    client_retirement: bool,
) -> Option<ConnectorPhaseReport<H>>
where
    H: FnOnce(ConnectorPhaseSnapshot),
{
    let held = cfg!(windows) && pool_checkout && client_retirement;
    observer.map(|observer| ConnectorPhaseReport {
        tracker: ConnectorPhaseTracker::for_send(tcp_progress, tcp_timing, pool_checkout, true),
        observer,
        held: held.then(HeldSnapshot::default),
    })
}

/// One observed send's record, installed while that send is polled.
pub struct SendScope(ConnectorPhaseTracker);

/// Runs `send` with its own record installed for every poll; without a scope
/// the send runs unchanged. A client's own record ignores it. With the pool
/// checkout opt-in, each poll of this send alone also reads the pool callsite.
pub async fn within<F: Future>(scope: Option<SendScope>, send: F) -> F::Output {
    match scope {
        #[cfg(windows)]
        Some(SendScope(tracker)) if tracker.0.pool.is_requested() => {
            let mut send = std::pin::pin!(send);
            let observer = tracker.clone();
            let polled = std::future::poll_fn(move |cx| {
                tcp_progress::observe_send(&observer, || send.as_mut().poll(cx))
            });
            SEND.scope(tracker, polled).await
        }
        Some(SendScope(tracker)) => SEND.scope(tracker, send).await,
        None => send.await,
    }
}

/// Whether a send failure was reqwest's own deadline.
pub trait SendFailureTimeout {
    fn is_timeout(&self) -> bool;
}

/// Joins the snapshot to the send-failure observer, so it is taken only at the
/// original send failure, never for an answered POST. The snapshot is taken
/// before either observer runs, and the existing observer is called first.
/// A lost record omits only the snapshot. Without either observer this is
/// `None`, keeping the direct send. With the client retirement opt-in, only a
/// v3 snapshot is held, unchanged, for `after_lease`; any other is sent here.
pub fn with_connector_phase<F, H, A, B, C>(
    send_failure_observer: Option<F>,
    report: Option<ConnectorPhaseReport<H>>,
) -> Option<impl FnOnce(A, B, C)>
where
    F: FnOnce(A, B, C),
    H: FnOnce(ConnectorPhaseSnapshot),
    A: SendFailureTimeout,
{
    if send_failure_observer.is_none() && report.is_none() {
        return None;
    }
    Some(move |receipt: A, cause: B, detail: C| {
        let timeout = receipt.is_timeout();
        let snapshot = report.map(|report| {
            (
                report.tracker.failure_snapshot(timeout),
                report.observer,
                report.held,
            )
        });
        if let Some(observer) = send_failure_observer {
            observer(receipt, cause, detail);
        }
        match snapshot {
            Some((Some(snapshot), observer, Some(held))) if snapshot.awaits_client_retirement() => {
                *held
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner) =
                    Some((snapshot, observer));
            }
            Some((Some(snapshot), observer, _)) => observer(snapshot),
            _ => {}
        }
    })
}

/// Windows-only reader of hyper-util's own TCP connect callsites, scoped to
/// one opted-in connector call's polls, and of its pool reuse callsite,
/// scoped to one opted-in shared send's polls.
#[cfg(windows)]
mod tcp_progress {
    use super::{
        ConnectorPhase, ConnectorPhaseSnapshot, ConnectorPhaseTracker, MAX_ATTEMPTS, MAX_ELAPSED_MS,
    };
    use std::cell::RefCell;
    use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
    use std::sync::OnceLock;
    use std::time::{Duration, Instant};
    use tracing::dispatcher::{self, Dispatch};
    use tracing::level_filters::{LevelFilter, STATIC_MAX_LEVEL};
    use tracing::span::{Attributes, Id, Record};
    use tracing::subscriber::{Interest, NoSubscriber, Subscriber};
    use tracing::{Event, Level, Metadata};

    /// `ConnectingTcpRemote::connect` in the locked hyper-util 0.1.19: DEBUG
    /// "connecting to" before each TCP attempt, "connected to" after one
    /// returned a stream. A lock change that moves them fails the loopback
    /// tests; at run time a connection without them is rejected.
    const MODULE: &str = "hyper_util::client::legacy::connect::http";
    const TCP_ATTEMPT_LINE: u32 = 768;
    const TCP_CONNECTED_LINE: u32 = 771;
    pub(super) const ATTEMPT: u8 = 1;
    pub(super) const CONNECTED: u8 = 2;

    /// Metadata only: the event's fields, including the address, are never
    /// visited.
    pub(super) fn marker(meta: &Metadata<'_>) -> Option<u8> {
        if !meta.is_event() || *meta.level() != Level::DEBUG || meta.module_path() != Some(MODULE) {
            return None;
        }
        match meta.line() {
            Some(TCP_ATTEMPT_LINE) => Some(ATTEMPT),
            Some(TCP_CONNECTED_LINE) => Some(CONNECTED),
            _ => None,
        }
    }

    /// `Pool::reuse` in the locked hyper-util 0.1.19: DEBUG "reuse idle
    /// connection" when a checkout returns an idle connection, or one handed
    /// to its waiter, before any request is dispatched on it. A lock change
    /// that moves it fails the loopback test; at run time the opt-in then
    /// only omits the observation.
    const POOL_MODULE: &str = "hyper_util::client::legacy::pool";
    const POOL_REUSE_LINE: u32 = 269;

    /// Metadata only: the event's fields, including the pool key's URI, are
    /// never visited.
    pub(super) fn pool_reuse(meta: &Metadata<'_>) -> bool {
        meta.is_event()
            && *meta.level() == Level::DEBUG
            && meta.module_path() == Some(POOL_MODULE)
            && meta.line() == Some(POOL_REUSE_LINE)
    }

    /// The only v3 value: absence means no trustworthy observation, never
    /// that no pooled connection was used.
    #[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
    #[serde(rename_all = "snake_case")]
    pub enum PoolCheckout {
        /// This send's checkout returned a pooled connection. Not a written,
        /// sent or delivered request.
        Observed,
    }

    #[derive(Default)]
    pub(super) struct PoolMark {
        requested: bool,
        pub(super) seen: AtomicBool,
    }

    impl PoolMark {
        pub(super) fn requested() -> Self {
            Self {
                requested: true,
                ..Self::default()
            }
        }

        pub(super) fn is_requested(&self) -> bool {
            self.requested
        }

        pub(super) fn observed(&self) -> bool {
            self.requested && self.seen.load(Ordering::SeqCst)
        }
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
    #[serde(rename_all = "snake_case")]
    pub enum TcpProgress {
        /// No TCP attempt was observed. Not a DNS failure: resolution, proxy
        /// selection or the first poll may simply not have finished.
        NoTcpAttemptObserved,
        /// A TCP attempt began and none returned a stream.
        TcpAttemptObserved,
        /// A TCP attempt (to the server or a proxy) returned a stream. Not a
        /// TLS state, a tunnel or a written request.
        TcpConnected,
    }

    /// v5's offsets from the single call's start, in whole milliseconds:
    /// `tcp_first_attempt_ms <= tcp_connected_ms <= elapsed_ms`.
    #[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct TcpTiming {
        tcp_first_attempt_ms: u64,
        tcp_connected_ms: u64,
        /// TCP attempts in this call, `1..=MAX_ATTEMPTS`.
        tcp_attempts: u8,
    }

    /// The first attempt's and first stream's times, as one read.
    #[derive(Clone, Copy)]
    pub(super) struct TcpTimes {
        first_attempt: Instant,
        connected: Instant,
        attempts: u8,
    }

    impl TcpTimes {
        /// The offsets from `started`, only when every time lies inside the
        /// call's own unbounded `elapsed` and the count is within the bound.
        pub(super) fn offsets(self, started: Instant, elapsed: Duration) -> Option<TcpTiming> {
            let first = self.first_attempt.checked_duration_since(started)?;
            let connected = self.connected.checked_duration_since(started)?;
            let trusted = first <= connected
                && connected <= elapsed
                && elapsed <= Duration::from_millis(MAX_ELAPSED_MS)
                && (1..=MAX_ATTEMPTS).contains(&self.attempts);
            // Truncated alike, so the order holds in whole milliseconds.
            let ms = |offset: Duration| u64::try_from(offset.as_millis()).ok();
            trusted.then_some(TcpTiming {
                tcp_first_attempt_ms: ms(first)?,
                tcp_connected_ms: ms(connected)?,
                tcp_attempts: self.attempts,
            })
        }
    }

    #[derive(Default)]
    pub(super) struct TcpMarks {
        requested: bool,
        pub(super) seen: AtomicU8,
        /// A poll of the call ran without this observer in scope.
        pub(super) unobserved: AtomicBool,
        /// Only with the timing opt-in: the base of the offsets below.
        pub(super) base: Option<Instant>,
        /// Nanoseconds after `base`, plus one; zero until the first event.
        pub(super) first_attempt: AtomicU64,
        pub(super) connected: AtomicU64,
        /// TCP attempts, saturating one past `MAX_ATTEMPTS` as overflow.
        pub(super) attempts: AtomicU8,
    }

    impl TcpMarks {
        pub(super) fn requested(timing: bool) -> Self {
            Self {
                requested: true,
                base: timing.then(Instant::now),
                ..Self::default()
            }
        }

        pub(super) fn is_requested(&self) -> bool {
            self.requested
        }

        /// Timing marks whose offsets are kept from `base`.
        #[cfg(test)]
        pub(super) fn timed_since(base: Instant) -> Self {
            Self {
                requested: true,
                base: Some(base),
                ..Self::default()
            }
        }

        /// Stop one past the reporting limit. The count only increases,
        /// so each lost exchange moves us closer to that bound.
        fn count_attempt(&self) {
            let mut count = self.attempts.load(Ordering::SeqCst);
            while count <= MAX_ATTEMPTS {
                match self.attempts.compare_exchange(
                    count,
                    count + 1,
                    Ordering::SeqCst,
                    Ordering::SeqCst,
                ) {
                    Ok(_) => break,
                    Err(current) => count = current,
                }
            }
        }

        /// One observed callsite hit; lock-free. The time is stored before
        /// the mark, so a mark read after it always has its time.
        pub(super) fn record(&self, mark: u8) {
            if let Some(base) = self.base {
                let at = u64::try_from(base.elapsed().as_nanos())
                    .unwrap_or(u64::MAX - 1)
                    .min(u64::MAX - 1)
                    + 1;
                let first = match mark {
                    ATTEMPT => {
                        self.count_attempt();
                        &self.first_attempt
                    }
                    _ => &self.connected,
                };
                let _ = first.compare_exchange(0, at, Ordering::SeqCst, Ordering::SeqCst);
            }
            self.seen.fetch_or(mark, Ordering::SeqCst);
        }

        /// The times, or `None` without the timing opt-in or before both a
        /// first attempt and a stream. The stream is read first: every
        /// attempt counted before it is then counted here too.
        pub(super) fn read_times(&self) -> Option<TcpTimes> {
            let base = self.base?;
            let at = |offset: u64| {
                offset
                    .checked_sub(1)
                    .and_then(|nanos| base.checked_add(Duration::from_nanos(nanos)))
            };
            let connected = at(self.connected.load(Ordering::SeqCst))?;
            let attempts = self.attempts.load(Ordering::SeqCst);
            let first_attempt = at(self.first_attempt.load(Ordering::SeqCst))?;
            Some(TcpTimes {
                first_attempt,
                connected,
                attempts,
            })
        }

        /// The marks, or `None` when not opted in or any poll was unobserved.
        pub(super) fn read(&self) -> Option<u8> {
            let seen = self.seen.load(Ordering::SeqCst);
            (self.requested && !self.unobserved.load(Ordering::SeqCst)).then_some(seen)
        }
    }

    /// Progress only for one call whose marks agree with its phase: a
    /// returned connection must have connected over TCP, and a connection
    /// needs an attempt. Anything else keeps the v1 snapshot.
    pub(super) fn progress(marks: u8, snapshot: &ConnectorPhaseSnapshot) -> Option<TcpProgress> {
        if snapshot.attempts != 1 {
            return None;
        }
        let progress = match marks {
            0 => TcpProgress::NoTcpAttemptObserved,
            ATTEMPT => TcpProgress::TcpAttemptObserved,
            _ if marks == ATTEMPT | CONNECTED => TcpProgress::TcpConnected,
            _ => return None,
        };
        match (snapshot.phase, progress) {
            (ConnectorPhase::Pending | ConnectorPhase::Failed, _)
            | (ConnectorPhase::Connected, TcpProgress::TcpConnected) => Some(progress),
            _ => None,
        }
    }

    thread_local! {
        /// The tracker whose call this thread is polling, only during that poll.
        static CURRENT: RefCell<Option<ConnectorPhaseTracker>> = const { RefCell::new(None) };
        /// The tracker whose shared send this thread is polling, only during
        /// that poll. The innermost send polled is the one whose code runs.
        static CHECKOUT: RefCell<Option<ConnectorPhaseTracker>> = const { RefCell::new(None) };
    }

    struct Callsites;

    impl Subscriber for Callsites {
        fn register_callsite(&self, meta: &'static Metadata<'static>) -> Interest {
            if marker(meta).is_some() || pool_reuse(meta) {
                Interest::always()
            } else {
                Interest::never()
            }
        }

        fn enabled(&self, meta: &Metadata<'_>) -> bool {
            marker(meta).is_some() || pool_reuse(meta)
        }

        fn max_level_hint(&self) -> Option<LevelFilter> {
            Some(LevelFilter::DEBUG)
        }

        fn event(&self, event: &Event<'_>) {
            if pool_reuse(event.metadata()) {
                let _ = CHECKOUT.try_with(|current| {
                    if let Ok(current) = current.try_borrow() {
                        if let Some(tracker) = current.as_ref() {
                            tracker.0.pool.seen.store(true, Ordering::SeqCst);
                        }
                    }
                });
                return;
            }
            let Some(mark) = marker(event.metadata()) else {
                return;
            };
            let _ = CURRENT.try_with(|current| {
                if let Ok(current) = current.try_borrow() {
                    if let Some(tracker) = current.as_ref() {
                        tracker.0.tcp.record(mark);
                    }
                }
            });
        }

        // No span is ever enabled; these exist only to satisfy the trait.
        fn new_span(&self, _: &Attributes<'_>) -> Id {
            Id::from_u64(1)
        }
        fn record(&self, _: &Id, _: &Record<'_>) {}
        fn record_follows_from(&self, _: &Id, _: &Id) {}
        fn enter(&self, _: &Id) {}
        fn exit(&self, _: &Id) {}
    }

    /// Two process-lifetime dispatches. With more than one registered, tracing
    /// asks every registered dispatch about a callsite first hit outside any
    /// scope, rather than only that thread's empty default, so such a hit
    /// cannot cache `never` for the two callsites. Registering also rebuilds
    /// callsites already hit. Never a global default.
    static DISPATCHES: OnceLock<[Dispatch; 2]> = OnceLock::new();

    pub(super) fn register() -> &'static Dispatch {
        &DISPATCHES.get_or_init(|| [Dispatch::new(Callsites), Dispatch::new(Callsites)])[0]
    }

    #[cfg(test)]
    pub(super) fn is_registered() -> bool {
        DISPATCHES.get().is_some()
    }

    #[cfg(test)]
    pub(super) fn current_is_empty() -> bool {
        CURRENT.with(|current| current.borrow().is_none())
            && CHECKOUT.with(|current| current.borrow().is_none())
    }

    /// Restores the thread's previous tracker in `slot`, also on unwind.
    struct Restore(
        &'static std::thread::LocalKey<RefCell<Option<ConnectorPhaseTracker>>>,
        Option<ConnectorPhaseTracker>,
    );

    impl Drop for Restore {
        fn drop(&mut self) {
            let previous = self.1.take();
            let _ = self.0.try_with(|current| {
                if let Ok(mut current) = current.try_borrow_mut() {
                    *current = previous;
                }
            });
        }
    }

    fn debug_enabled() -> bool {
        Level::DEBUG <= STATIC_MAX_LEVEL && Level::DEBUG <= LevelFilter::current()
    }

    /// Runs one poll with this tracker's dispatch as the thread's scoped
    /// default. An existing dispatcher is never shadowed: that poll runs
    /// unchanged and the call's progress is marked unobserved. This module's
    /// own dispatch, installed by the poll of the send that made this call,
    /// is not another subscriber; a nested call is still never observed.
    pub(super) fn observe<T>(tracker: &ConnectorPhaseTracker, poll: impl FnOnce() -> T) -> T {
        let dispatch = register();
        let in_scope = debug_enabled()
            && dispatcher::get_default(|current| {
                current.is::<NoSubscriber>() || current.is::<Callsites>()
            });
        // The thread's previous tracker, once this one is installed.
        let installed = if in_scope {
            CURRENT
                .try_with(|current| {
                    let mut current = current.try_borrow_mut().ok()?;
                    current.is_none().then(|| current.replace(tracker.clone()))
                })
                .ok()
                .flatten()
        } else {
            None
        };
        let Some(previous) = installed else {
            tracker.0.tcp.unobserved.store(true, Ordering::SeqCst);
            return poll();
        };
        let _restore = Restore(&CURRENT, previous);
        dispatcher::with_default(dispatch, poll)
    }

    /// Runs one poll of an opted-in shared send with its tracker as the
    /// thread's checkout scope, under this module's dispatch. An existing
    /// dispatcher is never shadowed: that poll runs unchanged, and only a
    /// pool reuse seen in this send's own scope is ever recorded.
    pub(super) fn observe_send<T>(tracker: &ConnectorPhaseTracker, poll: impl FnOnce() -> T) -> T {
        let dispatch = register();
        // Some(true) when this module's dispatch is already the default.
        let own = dispatcher::get_default(|current| {
            if current.is::<Callsites>() {
                Some(true)
            } else if current.is::<NoSubscriber>() {
                Some(false)
            } else {
                None
            }
        })
        .filter(|_| debug_enabled());
        let Some(own) = own else {
            return poll();
        };
        let installed = CHECKOUT
            .try_with(|current| {
                let mut current = current.try_borrow_mut().ok()?;
                Some(current.replace(tracker.clone()))
            })
            .ok()
            .flatten();
        let Some(previous) = installed else {
            return poll();
        };
        let _restore = Restore(&CHECKOUT, previous);
        if own {
            poll()
        } else {
            dispatcher::with_default(dispatch, poll)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::authorization_send_diagnostics::{
        observed_send, OriginClass, SendFailureCause, SendFailureReceipt, SendTransportDetail,
    };
    use std::collections::VecDeque;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::task::Waker;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    /// The scripted receipts here are never a timeout.
    impl SendFailureTimeout for u8 {
        fn is_timeout(&self) -> bool {
            false
        }
    }

    /// A connector stand-in with scripted readiness. It is not `Clone`, and it
    /// rejects a call on an instance that did not just report readiness.
    struct Scripted {
        readiness: VecDeque<Poll<Result<(), &'static str>>>,
        ready: bool,
    }

    impl Scripted {
        fn new(readiness: impl IntoIterator<Item = Poll<Result<(), &'static str>>>) -> Self {
            Self {
                readiness: readiness.into_iter().collect(),
                ready: false,
            }
        }
    }

    impl Service<()> for Scripted {
        type Response = u8;
        type Error = &'static str;
        type Future = Outcome;

        fn poll_ready(&mut self, _: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
            let next = self.readiness.pop_front().unwrap_or(Poll::Ready(Ok(())));
            self.ready = matches!(next, Poll::Ready(Ok(())));
            next
        }

        fn call(&mut self, _: ()) -> Outcome {
            assert!(std::mem::take(&mut self.ready), "call without readiness");
            Outcome::default()
        }
    }

    /// Resolves only with the exact output the test supplies.
    #[derive(Default)]
    struct Outcome {
        output: Arc<Mutex<Option<Result<u8, &'static str>>>>,
        dropped: Arc<AtomicBool>,
    }

    impl Future for Outcome {
        type Output = Result<u8, &'static str>;

        fn poll(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Self::Output> {
            match self.output.lock().unwrap().take() {
                Some(output) => Poll::Ready(output),
                None => Poll::Pending,
            }
        }
    }

    impl Drop for Outcome {
        fn drop(&mut self) {
            self.dropped.store(true, Ordering::SeqCst);
        }
    }

    fn poll_once<F: Future + Unpin>(future: &mut F) -> Poll<F::Output> {
        Pin::new(future).poll(&mut Context::from_waker(Waker::noop()))
    }

    fn ready<S: Service<()>>(service: &mut S) -> Poll<Result<(), S::Error>> {
        service.poll_ready(&mut Context::from_waker(Waker::noop()))
    }

    fn layered(tracker: &ConnectorPhaseTracker) -> ConnectorPhaseService<Scripted> {
        ConnectorPhaseLayer(Some(tracker.clone())).layer(Scripted::new([]))
    }

    fn connect(service: &mut ConnectorPhaseService<Scripted>) -> ConnectorPhaseFuture<Outcome> {
        assert_eq!(ready(service), Poll::Ready(Ok(())));
        service.call(())
    }

    fn snap(tracker: &ConnectorPhaseTracker) -> ConnectorPhaseSnapshot {
        tracker.snapshot().expect("every update was recorded")
    }

    /// Holds the record's lock on another thread until released, or for at
    /// most a few seconds, so a blocking implementation fails instead of hangs.
    struct Holder {
        release: std::sync::mpsc::Sender<()>,
        released: Arc<AtomicBool>,
        thread: std::thread::JoinHandle<()>,
    }

    impl Holder {
        fn hold(tracker: &ConnectorPhaseTracker) -> Self {
            let (release, wait) = std::sync::mpsc::channel();
            let (held, holding) = std::sync::mpsc::channel();
            let released = Arc::new(AtomicBool::new(false));
            let (state, flag) = (tracker.0.clone(), released.clone());
            let thread = std::thread::spawn(move || {
                let guard = state.attempts.lock().unwrap();
                held.send(()).unwrap();
                let _ = wait.recv_timeout(Duration::from_secs(5));
                flag.store(true, Ordering::SeqCst);
                drop(guard);
            });
            holding.recv().unwrap();
            Self {
                release,
                released,
                thread,
            }
        }

        fn released(&self) -> bool {
            self.released.load(Ordering::SeqCst)
        }

        fn release(self) {
            let _ = self.release.send(());
            self.thread.join().unwrap();
        }
    }

    /// Composes the native observers and reports which ones ran.
    fn report_failure(tracker: &ConnectorPhaseTracker) -> (usize, Vec<ConnectorPhaseSnapshot>) {
        let sent = Arc::new(AtomicUsize::new(0));
        let snapshots = Arc::new(Mutex::new(Vec::new()));
        let (counted, delivered) = (sent.clone(), snapshots.clone());
        let report = ConnectorPhaseReport {
            tracker: tracker.clone(),
            observer: move |snapshot: ConnectorPhaseSnapshot| {
                delivered.lock().unwrap().push(snapshot);
            },
            held: None,
        };
        let observer = with_connector_phase(
            Some(move |_: u8, _: u8, _: u8| {
                counted.fetch_add(1, Ordering::SeqCst);
            }),
            Some(report),
        )
        .unwrap();
        observer(0, 0, 0);
        let snapshots = snapshots.lock().unwrap().clone();
        (sent.load(Ordering::SeqCst), snapshots)
    }

    #[test]
    fn authorization_connector_held_record_never_blocks_and_omits_only_the_snapshot() {
        // Held while the call starts: the call is not counted.
        let tracker = ConnectorPhaseTracker::default();
        let mut service = layered(&tracker);
        assert_eq!(ready(&mut service), Poll::Ready(Ok(())));
        let holder = Holder::hold(&tracker);
        let mut connecting = service.call(());
        *connecting.inner.output.lock().unwrap() = Some(Ok(7));
        assert_eq!(poll_once(&mut connecting), Poll::Ready(Ok(7)));
        assert!(tracker.snapshot().is_none());
        assert!(!holder.released(), "the connector path waited for the lock");
        holder.release();
        // Still omitted once free: a missed call would make any phase false.
        assert!(tracker.snapshot().is_none());
        assert_eq!(report_failure(&tracker), (1, Vec::new()));

        // Held only while the call resolves: the exact error is still returned.
        let tracker = ConnectorPhaseTracker::default();
        let mut connecting = connect(&mut layered(&tracker));
        let holder = Holder::hold(&tracker);
        *connecting.inner.output.lock().unwrap() = Some(Err("refused"));
        assert_eq!(poll_once(&mut connecting), Poll::Ready(Err("refused")));
        assert!(!holder.released(), "the connector path waited for the lock");
        holder.release();
        assert_eq!(report_failure(&tracker), (1, Vec::new()));

        // Held only at the failure: the existing observer still runs at once.
        let tracker = ConnectorPhaseTracker::default();
        let _connecting = connect(&mut layered(&tracker));
        let holder = Holder::hold(&tracker);
        assert_eq!(report_failure(&tracker), (1, Vec::new()));
        assert!(
            !holder.released(),
            "the failure observer waited for the lock"
        );
        holder.release();
    }

    #[test]
    fn authorization_connector_poisoned_record_omits_only_the_snapshot() {
        let tracker = ConnectorPhaseTracker::default();
        let mut service = layered(&tracker);
        let state = tracker.0.clone();
        let poisoned = std::thread::spawn(move || {
            let _guard = state.attempts.lock().unwrap();
            panic!("synthetic poison");
        })
        .join();
        assert!(poisoned.is_err());
        let mut connecting = connect(&mut service);
        *connecting.inner.output.lock().unwrap() = Some(Err("refused"));
        assert_eq!(poll_once(&mut connecting), Poll::Ready(Err("refused")));
        assert!(tracker.snapshot().is_none());
        assert_eq!(report_failure(&tracker), (1, Vec::new()));
    }

    #[test]
    fn authorization_connector_layer_passes_readiness_and_exact_output_through() {
        let tracker = ConnectorPhaseTracker::default();
        let mut service = ConnectorPhaseLayer(Some(tracker.clone()))
            .layer(Scripted::new([Poll::Pending, Poll::Ready(Err("busy"))]));
        assert_eq!(ready(&mut service), Poll::Pending);
        assert_eq!(ready(&mut service), Poll::Ready(Err("busy")));
        // Readiness alone is not a connector call.
        assert_eq!(snap(&tracker).phase, ConnectorPhase::NotStarted);
        assert_eq!(snap(&tracker).attempts, 0);
        let mut connecting = connect(&mut service);
        assert_eq!(snap(&tracker).phase, ConnectorPhase::Pending);
        assert_eq!(poll_once(&mut connecting), Poll::Pending);
        *connecting.inner.output.lock().unwrap() = Some(Ok(7));
        assert_eq!(poll_once(&mut connecting), Poll::Ready(Ok(7)));
        let snapshot = snap(&tracker);
        assert_eq!(
            (snapshot.phase, snapshot.attempts),
            (ConnectorPhase::Connected, 1)
        );
        assert!(snapshot.elapsed_ms.is_some());

        let tracker = ConnectorPhaseTracker::default();
        let mut connecting = connect(&mut layered(&tracker));
        *connecting.inner.output.lock().unwrap() = Some(Err("refused"));
        assert_eq!(poll_once(&mut connecting), Poll::Ready(Err("refused")));
        let snapshot = snap(&tracker);
        assert_eq!(
            (snapshot.phase, snapshot.attempts),
            (ConnectorPhase::Failed, 1)
        );
    }

    #[test]
    fn authorization_connector_cancellation_drops_the_call_and_stays_pending() {
        let tracker = ConnectorPhaseTracker::default();
        let mut connecting = connect(&mut layered(&tracker));
        let dropped = connecting.inner.dropped.clone();
        assert_eq!(poll_once(&mut connecting), Poll::Pending);
        let before = snap(&tracker);
        drop(connecting);
        assert!(dropped.load(Ordering::SeqCst));
        // A cancelled call never resolved: it is not reported as connected or
        // failed, and its time keeps growing monotonically.
        let after = snap(&tracker);
        assert_eq!((after.phase, after.attempts), (ConnectorPhase::Pending, 1));
        assert!(after.elapsed_ms.unwrap() >= before.elapsed_ms.unwrap());
    }

    #[test]
    fn authorization_connector_multiple_calls_are_ambiguous_and_bounded() {
        let tracker = ConnectorPhaseTracker::default();
        let mut service = layered(&tracker);
        let mut first = connect(&mut service);
        *first.inner.output.lock().unwrap() = Some(Ok(1));
        assert_eq!(poll_once(&mut first), Poll::Ready(Ok(1)));
        let mut calls = Vec::new();
        for count in 2..=20u8 {
            calls.push(connect(&mut service));
            let snapshot = snap(&tracker);
            // The first call's connection is not claimed for the whole send.
            assert_eq!(snapshot.phase, ConnectorPhase::Multiple);
            assert_eq!(snapshot.attempts, count.min(MAX_ATTEMPTS));
            assert_eq!(snapshot.elapsed_ms, None);
        }
        // Later calls resolving changes nothing either.
        for call in &mut calls {
            *call.inner.output.lock().unwrap() = Some(Ok(2));
            assert_eq!(poll_once(call), Poll::Ready(Ok(2)));
        }
        assert_eq!(snap(&tracker).phase, ConnectorPhase::Multiple);
        assert_eq!(snap(&tracker).attempts, MAX_ATTEMPTS);
    }

    #[test]
    fn authorization_connector_snapshot_is_fixed_at_the_send_failure() {
        let tracker = ConnectorPhaseTracker::default();
        let mut connecting = connect(&mut layered(&tracker));
        let order = Arc::new(Mutex::new(Vec::new()));
        let (sent, delivered) = (order.clone(), order.clone());
        let report = ConnectorPhaseReport {
            tracker: tracker.clone(),
            observer: move |snapshot: ConnectorPhaseSnapshot| {
                delivered.lock().unwrap().push(Err(snapshot));
            },
            held: None,
        };
        let observer = with_connector_phase(
            Some(move |receipt: u8, _: (), _: ()| sent.lock().unwrap().push(Ok(receipt))),
            Some(report),
        )
        .expect("an observer is present");
        observer(9, (), ());
        // The call resolves after the failure was reported.
        *connecting.inner.output.lock().unwrap() = Some(Ok(1));
        assert_eq!(poll_once(&mut connecting), Poll::Ready(Ok(1)));
        assert_eq!(snap(&tracker).phase, ConnectorPhase::Connected);
        let order = order.lock().unwrap();
        // The existing observer runs first; the snapshot stays pending.
        assert_eq!(order.len(), 2);
        assert_eq!(order[0], Ok(9));
        let Err(snapshot) = order[1] else {
            panic!("the connector snapshot is delivered second")
        };
        assert_eq!(
            (snapshot.phase, snapshot.attempts),
            (ConnectorPhase::Pending, 1)
        );
    }

    /// A scripted send failure that is reqwest's own timeout or not.
    impl SendFailureTimeout for bool {
        fn is_timeout(&self) -> bool {
            *self
        }
    }

    type HeldSink = Arc<Mutex<Vec<serde_json::Value>>>;

    /// One shared send's report with the pool checkout and client retirement
    /// opt-ins, as `observe_shared_send` builds it, after a scripted failure
    /// composed as the native send composes it. A `pooled` send's checkout
    /// was seen. Returns its lease handle (only on Windows, where the opt-in
    /// is honored) and every snapshot sent, as they are sent.
    fn held_failure(
        pooled: bool,
        timeout: bool,
    ) -> (
        Option<LeaseSettledSnapshot<impl FnOnce(ConnectorPhaseSnapshot)>>,
        HeldSink,
    ) {
        let sent = HeldSink::default();
        let sink = sent.clone();
        let report = observe_shared_send(
            Some(move |snapshot: ConnectorPhaseSnapshot| {
                sink.lock()
                    .unwrap()
                    .push(serde_json::to_value(snapshot).unwrap());
            }),
            false,
            false,
            true,
            true,
        )
        .unwrap();
        #[cfg(windows)]
        report.tracker.0.pool.seen.store(pooled, Ordering::SeqCst);
        #[cfg(not(windows))]
        let _ = pooled;
        let after_lease = report.after_lease();
        let observer = with_connector_phase(None::<fn(bool, (), ())>, Some(report)).unwrap();
        observer(timeout, (), ());
        (after_lease, sent)
    }

    #[test]
    fn authorization_connector_client_retirement_is_sent_once_only_for_a_pooled_timeout() {
        let read = |sent: &HeldSink| sent.lock().unwrap().clone();
        let not_started = serde_json::json!({
            "version": 1, "phase": "not_started", "attempts": 0, "elapsedMs": null
        });
        let pooled = serde_json::json!({
            "version": 3, "phase": "not_started", "attempts": 0, "elapsedMs": null,
            "poolCheckout": "observed"
        });
        // Off Windows nothing is held and the exact v1 is sent at the failure.
        let legacy = if cfg!(windows) { &pooled } else { &not_started };
        // A pooled timeout's snapshot is held until its lease settles, then
        // sent once with exactly that settlement and no other new key.
        use ClientRetirement::*;
        for (retirement, wire) in [
            (Retired, "retired"),
            (AlreadyReplaced, "already_replaced"),
            (AlreadyEmpty, "already_empty"),
        ] {
            let (after_lease, snapshots) = held_failure(true, true);
            assert_eq!(after_lease.is_some(), cfg!(windows));
            let at_failure = read(&snapshots);
            if let Some(after_lease) = after_lease {
                assert_eq!(at_failure, Vec::<serde_json::Value>::new());
                after_lease.settle(Some(retirement));
                let mut settled = pooled.clone();
                settled["version"] = 4.into();
                settled["clientRetirement"] = wire.into();
                assert_eq!(read(&snapshots), vec![settled]);
            } else {
                assert_eq!(at_failure, vec![legacy.clone()]);
            }
        }
        // Without a settlement, or dropped before one, the held snapshot is
        // still sent once, as the exact v3.
        let (after_lease, snapshots) = held_failure(true, true);
        if let Some(after_lease) = after_lease {
            after_lease.settle(None);
        }
        assert_eq!(read(&snapshots), vec![legacy.clone()]);
        let (after_lease, snapshots) = held_failure(true, true);
        drop(after_lease);
        assert_eq!(read(&snapshots), vec![legacy.clone()]);
        // A failure other than a timeout, or a timeout without a seen
        // checkout, is sent at the failure as before and never upgraded.
        for (pooled_checkout, timeout) in [(true, false), (false, true)] {
            let (after_lease, snapshots) = held_failure(pooled_checkout, timeout);
            assert_eq!(read(&snapshots), vec![not_started.clone()]);
            if let Some(after_lease) = after_lease {
                after_lease.settle(Some(Retired));
            }
            assert_eq!(read(&snapshots), vec![not_started.clone()]);
        }
        // An answered send held nothing and sends nothing.
        let (after_lease, snapshots) = {
            let sent = HeldSink::default();
            let sink = sent.clone();
            let report = observe_shared_send(
                Some(move |snapshot: ConnectorPhaseSnapshot| {
                    sink.lock()
                        .unwrap()
                        .push(serde_json::to_value(snapshot).unwrap());
                }),
                false,
                false,
                true,
                true,
            )
            .unwrap();
            (report.after_lease(), sent)
        };
        if let Some(after_lease) = after_lease {
            after_lease.settle(Some(Retired));
        }
        assert_eq!(read(&snapshots), Vec::<serde_json::Value>::new());
    }

    #[test]
    fn authorization_connector_absent_observer_keeps_the_direct_path() {
        type Snapshots = fn(ConnectorPhaseSnapshot);
        let (_, report) = observe_connector(reqwest::Client::builder(), None::<Snapshots>);
        assert!(report.is_none());
        assert!(with_connector_phase(None::<fn(u8, u8, u8)>, report).is_none());
        // The existing observer alone is still composed, unchanged.
        let calls = Arc::new(AtomicUsize::new(0));
        let counted = calls.clone();
        let observer = with_connector_phase(
            Some(move |_: u8, _: u8, _: u8| {
                counted.fetch_add(1, Ordering::SeqCst);
            }),
            None::<ConnectorPhaseReport<Snapshots>>,
        )
        .unwrap();
        observer(0, 0, 0);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn authorization_connector_snapshot_serializes_only_its_closed_schema() {
        let wire = serde_json::to_value(snap(&ConnectorPhaseTracker::default())).unwrap();
        assert_eq!(
            wire,
            serde_json::json!({
                "version": 1,
                "phase": "not_started",
                "attempts": 0,
                "elapsedMs": null,
            })
        );
        // A call older than the bound is reported at the bound.
        let tracker = ConnectorPhaseTracker::default();
        let _pending = connect(&mut layered(&tracker));
        if let Some(old) = Instant::now().checked_sub(Duration::from_secs(120)) {
            tracker
                .try_with_attempts(|attempts| attempts.first_started = Some(old))
                .unwrap();
            let wire = serde_json::to_value(snap(&tracker)).unwrap();
            assert_eq!(wire["phase"], "pending");
            assert_eq!(wire["elapsedMs"], MAX_ELAPSED_MS);
        }
        use ConnectorPhase::*;
        let names: Vec<_> = [NotStarted, Pending, Connected, Failed, Multiple]
            .into_iter()
            .map(|phase| serde_json::to_value(phase).unwrap())
            .collect();
        assert_eq!(
            names,
            ["not_started", "pending", "connected", "failed", "multiple"]
        );
    }

    #[test]
    fn authorization_connector_headers_snapshot_claims_only_phases_headers_support() {
        let probe = |tracker: &ConnectorPhaseTracker| ConnectorPhaseProbe(tracker.clone());
        let long = Duration::from_secs(60);
        // Never called: headers cannot have arrived over no connection.
        let tracker = ConnectorPhaseTracker::default();
        assert_eq!(probe(&tracker).at_headers(long), None);
        // A pending or failed single call contradicts an answered send.
        let mut connecting = connect(&mut layered(&tracker));
        assert_eq!(probe(&tracker).at_headers(long), None);
        let failed = ConnectorPhaseTracker::default();
        let mut refused = connect(&mut layered(&failed));
        *refused.inner.output.lock().unwrap() = Some(Err("refused"));
        assert_eq!(poll_once(&mut refused), Poll::Ready(Err("refused")));
        assert_eq!(probe(&failed).at_headers(long), None);

        // One returned connection: exactly the existing bounded snapshot.
        *connecting.inner.output.lock().unwrap() = Some(Ok(1));
        assert_eq!(poll_once(&mut connecting), Poll::Ready(Ok(1)));
        assert_eq!(probe(&tracker).at_headers(long), Some(snap(&tracker)));
        // Its time can never exceed the headers' time.
        if let Some(started) = Instant::now().checked_sub(Duration::from_secs(2)) {
            tracker
                .try_with_attempts(|attempts| {
                    attempts.first_started = Some(started);
                    attempts.first_settled = Some((started + Duration::from_millis(1500), true));
                })
                .unwrap();
            let at = |ms| probe(&tracker).at_headers(Duration::from_millis(ms));
            assert_eq!(at(1499), None);
            let snapshot = at(1500).expect("within the headers' time");
            assert_eq!(
                serde_json::to_value(snapshot).unwrap(),
                serde_json::json!({
                    "version": 1,
                    "phase": "connected",
                    "attempts": 1,
                    "elapsedMs": 1500,
                })
            );
        }

        // Several calls: the bounded count, with no single time.
        let mut service = layered(&tracker);
        let _second = connect(&mut service);
        let snapshot = probe(&tracker).at_headers(long).expect("several calls");
        assert_eq!(
            (snapshot.phase, snapshot.attempts, snapshot.elapsed_ms),
            (ConnectorPhase::Multiple, 2, None)
        );

        // A held record is never waited on, and is then lost for good.
        let holder = Holder::hold(&tracker);
        assert_eq!(probe(&tracker).at_headers(long), None);
        assert!(
            !holder.released(),
            "the headers snapshot waited for the lock"
        );
        holder.release();
        assert_eq!(probe(&tracker).at_headers(long), None);
    }

    /// Accepts connections and counts each POST head. `answer` replies 200;
    /// otherwise the request is read and never answered.
    async fn http_url(answer: bool) -> (String, Arc<AtomicUsize>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!(
            "http://{}/api/desktop/authorized-operation",
            listener.local_addr().unwrap()
        );
        let posts = Arc::new(AtomicUsize::new(0));
        let counted = posts.clone();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let counted = counted.clone();
                tokio::spawn(async move {
                    let mut request = Vec::new();
                    let mut buffer = [0u8; 1024];
                    while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                        match socket.read(&mut buffer).await {
                            Ok(0) | Err(_) => break,
                            Ok(n) => request.extend_from_slice(&buffer[..n]),
                        }
                    }
                    if request.starts_with(b"POST ") {
                        counted.fetch_add(1, Ordering::SeqCst);
                    }
                    if answer {
                        let response =
                            b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}";
                        let _ = socket.write_all(response).await;
                    } else {
                        tokio::time::sleep(Duration::from_secs(30)).await;
                    }
                });
            }
        });
        (url, posts)
    }

    /// An `https` endpoint that accepts TCP and never answers the client's TLS
    /// handshake, so the connector itself stalls. Counts connections.
    async fn stalled_tls_url() -> (String, Arc<AtomicUsize>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!(
            "https://{}/api/desktop/authorized-operation",
            listener.local_addr().unwrap()
        );
        let connections = Arc::new(AtomicUsize::new(0));
        let counted = connections.clone();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                counted.fetch_add(1, Ordering::SeqCst);
                tokio::spawn(async move {
                    let mut buffer = [0u8; 4096];
                    while let Ok(n) = socket.read(&mut buffer).await {
                        if n == 0 {
                            break;
                        }
                    }
                });
            }
        });
        (url, connections)
    }

    async fn refused_url() -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        drop(listener);
        format!("http://{address}/api/desktop/authorized-operation")
    }

    /// What the frozen send observer saw, in its public wire form.
    type SendReport = (serde_json::Value, SendFailureCause, SendTransportDetail);

    struct Sent {
        result: reqwest::Result<reqwest::Response>,
        receipts: Vec<SendReport>,
        snapshots: Vec<ConnectorPhaseSnapshot>,
    }

    /// One send through the native composition, with or without the
    /// connector channel. Only proxies differ from the native client.
    async fn send(url: &str, timeout: Duration, observe_phase: bool) -> Sent {
        send_observed(url, timeout, observe_phase, false).await
    }

    /// As `send`, with or without the TCP progress opt-in.
    async fn send_observed(
        url: &str,
        timeout: Duration,
        observe_phase: bool,
        tcp_progress: bool,
    ) -> Sent {
        send_timed(url, timeout, observe_phase, tcp_progress, false).await
    }

    /// As `send_observed`, with or without the TCP timing opt-in.
    async fn send_timed(
        url: &str,
        timeout: Duration,
        observe_phase: bool,
        tcp_progress: bool,
        tcp_timing: bool,
    ) -> Sent {
        let snapshots = Arc::new(Mutex::new(Vec::new()));
        let delivered = snapshots.clone();
        let phase_observer = observe_phase.then(|| {
            move |snapshot: ConnectorPhaseSnapshot| delivered.lock().unwrap().push(snapshot)
        });
        let builder = reqwest::Client::builder()
            .timeout(timeout)
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy();
        let (builder, report) =
            observe_connector_with_tcp_progress(builder, phase_observer, tcp_progress, tcp_timing);
        let request = builder
            .build()
            .unwrap()
            .post(url)
            .json(&serde_json::json!({ "id": "synthetic", "digest": "synthetic" }));
        let receipts = Arc::new(Mutex::new(Vec::new()));
        let recorded = receipts.clone();
        let send_observer = Some(
            move |receipt: SendFailureReceipt,
                  cause: SendFailureCause,
                  detail: SendTransportDetail| {
                let receipt = serde_json::to_value(receipt).unwrap();
                recorded.lock().unwrap().push((receipt, cause, detail));
            },
        );
        let result = observed_send(
            request,
            OriginClass::Localhost,
            with_connector_phase(send_observer, report),
        )
        .await;
        let receipts = receipts.lock().unwrap().clone();
        let snapshots = snapshots.lock().unwrap().clone();
        Sent {
            result,
            receipts,
            snapshots,
        }
    }

    /// The layered send keeps the unlayered send's result and frozen receipts.
    fn assert_same_failure(layered: &Sent, direct: &Sent) {
        let (layered_error, direct_error) = (
            layered.result.as_ref().expect_err("layered send fails"),
            direct.result.as_ref().expect_err("direct send fails"),
        );
        assert_eq!(
            (
                layered_error.is_timeout(),
                layered_error.is_connect(),
                layered_error.is_request()
            ),
            (
                direct_error.is_timeout(),
                direct_error.is_connect(),
                direct_error.is_request()
            )
        );
        assert_eq!(layered.receipts.len(), 1);
        assert_eq!(direct.receipts.len(), 1);
        let (
            (layered_receipt, layered_cause, layered_detail),
            (direct_receipt, direct_cause, direct_detail),
        ) = (&layered.receipts[0], &direct.receipts[0]);
        for key in [
            "version",
            "timeout",
            "connect",
            "request",
            "originClass",
            "platform",
        ] {
            assert_eq!(layered_receipt[key], direct_receipt[key], "{key}");
        }
        assert_eq!(layered_cause, direct_cause);
        assert_eq!(layered_detail, direct_detail);
        assert!(direct.snapshots.is_empty());
    }

    fn single(sent: &Sent) -> ConnectorPhaseSnapshot {
        assert_eq!(sent.snapshots.len(), 1);
        let snapshot = sent.snapshots[0];
        assert_eq!((snapshot.version, snapshot.attempts), (1, 1));
        snapshot
    }

    fn send_elapsed_ms(sent: &Sent) -> u64 {
        sent.receipts[0].0["elapsedMs"].as_u64().unwrap()
    }

    #[tokio::test]
    async fn authorization_connector_lost_response_is_connected_after_one_post() {
        let (url, posts) = http_url(false).await;
        let timeout = Duration::from_millis(250);
        let direct = send(&url, timeout, false).await;
        assert_eq!(posts.load(Ordering::SeqCst), 1);
        let layered = send(&url, timeout, true).await;
        assert!(layered.result.as_ref().unwrap_err().is_timeout());
        assert_same_failure(&layered, &direct);
        // The connector returned its connection; the request then went
        // unanswered until reqwest's own unchanged deadline.
        let snapshot = single(&layered);
        assert_eq!(snapshot.phase, ConnectorPhase::Connected);
        let send_elapsed = send_elapsed_ms(&layered);
        assert!((200..=5_000).contains(&send_elapsed), "{send_elapsed}");
        assert!(snapshot.elapsed_ms.unwrap() <= send_elapsed);
        // Give an unexpected retry time to arrive before counting.
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(posts.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn authorization_connector_stalled_tls_handshake_is_pending() {
        let (url, connections) = stalled_tls_url().await;
        let timeout = Duration::from_millis(300);
        let direct = send(&url, timeout, false).await;
        let layered = send(&url, timeout, true).await;
        assert!(layered.result.as_ref().unwrap_err().is_timeout());
        assert_same_failure(&layered, &direct);
        let snapshot = single(&layered);
        assert_eq!(snapshot.phase, ConnectorPhase::Pending);
        // Measured at the failure: the call was still in the connector.
        let elapsed = snapshot.elapsed_ms.unwrap();
        assert!((200..=5_000).contains(&elapsed), "{elapsed}");
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(connections.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn authorization_connector_refusal_is_failed() {
        let url = refused_url().await;
        // The native budget: a refusal must not be preempted by the deadline.
        let timeout = Duration::from_secs(8);
        let direct = send(&url, timeout, false).await;
        let layered = send(&url, timeout, true).await;
        assert!(layered.result.as_ref().unwrap_err().is_connect());
        assert_same_failure(&layered, &direct);
        let snapshot = single(&layered);
        assert_eq!(snapshot.phase, ConnectorPhase::Failed);
        assert!(snapshot.elapsed_ms.unwrap() <= send_elapsed_ms(&layered));
        let wire = serde_json::to_value(snapshot).unwrap().to_string();
        assert!(!wire.contains("127.0.0.1"));
    }

    #[tokio::test]
    async fn authorization_connector_answered_post_reports_nothing() {
        let (url, posts) = http_url(true).await;
        let sent = send(&url, Duration::from_secs(2), true).await;
        let response = sent.result.expect("an answered POST is not a send failure");
        assert_eq!(response.status().as_u16(), 200);
        assert!(sent.receipts.is_empty());
        assert!(sent.snapshots.is_empty());
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(posts.load(Ordering::SeqCst), 1);
    }

    /// The one delivered snapshot in its wire form.
    fn wire(sent: &Sent) -> serde_json::Value {
        assert_eq!(sent.snapshots.len(), 1);
        serde_json::to_value(sent.snapshots[0]).unwrap()
    }

    /// The exact v1 keys: no progress key, whatever the opt-in.
    fn assert_v1(wire: &serde_json::Value, phase: &str) {
        let keys: Vec<_> = wire.as_object().unwrap().keys().cloned().collect();
        assert_eq!(
            keys,
            ["attempts", "elapsedMs", "phase", "version"],
            "{wire}"
        );
        assert_eq!(
            (wire["version"].as_u64(), wire["phase"].as_str()),
            (Some(1), Some(phase))
        );
    }

    #[tokio::test]
    async fn authorization_connector_tcp_progress_needs_windows_and_its_literal_opt_in() {
        let url = refused_url().await;
        let timeout = Duration::from_secs(8);
        let direct = send(&url, timeout, false).await;
        let plain = send_observed(&url, timeout, true, false).await;
        assert_same_failure(&plain, &direct);
        assert_v1(&wire(&plain), "failed");

        let opted = send_observed(&url, timeout, true, true).await;
        // The opt-in changes no send result or frozen receipt.
        assert_same_failure(&opted, &direct);
        let opted = wire(&opted);
        if cfg!(windows) {
            assert_eq!(
                opted.as_object().unwrap().keys().collect::<Vec<_>>(),
                ["attempts", "elapsedMs", "phase", "tcpProgress", "version"]
            );
            assert_eq!(opted["version"], 2);
            assert_eq!(opted["phase"], "failed");
            assert_eq!(opted["attempts"], 1);
            assert_eq!(opted["tcpProgress"], "tcp_attempt_observed");
            assert!(!opted.to_string().contains("127.0.0.1"));
        } else {
            assert_v1(&opted, "failed");
        }
        // Timing needs the progress opt-in, and only a TCP stream has offsets:
        // a refusal keeps the exact v2, and off Windows the exact v1.
        let alone = send_timed(&url, timeout, true, false, true).await;
        assert_same_failure(&alone, &direct);
        assert_v1(&wire(&alone), "failed");
        let timed = send_timed(&url, timeout, true, true, true).await;
        assert_same_failure(&timed, &direct);
        let timed = wire(&timed);
        if cfg!(windows) {
            assert_eq!(timed["version"], 2);
            assert_eq!(timed["tcpProgress"], "tcp_attempt_observed");
            assert_eq!(timed.as_object().unwrap().len(), 5, "{timed}");
        } else {
            assert_v1(&timed, "failed");
        }
        // Outside a poll the thread's default is still the empty one: never
        // a global default.
        #[cfg(windows)]
        assert!(tracing::dispatcher::get_default(|current| {
            current.is::<tracing::subscriber::NoSubscriber>()
        }));
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn authorization_connector_tcp_progress_keeps_concurrent_calls_apart() {
        // One thread interleaves every poll, so any shared or leaked scope
        // would mix these marks.
        let refused = refused_url().await;
        let (stalled, _) = stalled_tls_url().await;
        let (lost, _) = http_url(false).await;
        let short = Duration::from_millis(400);
        let (refusal, stall, response, plain, direct_stall, direct_response) = tokio::join!(
            send_observed(&refused, Duration::from_secs(8), true, true),
            send_observed(&stalled, short, true, true),
            send_observed(&lost, short, true, true),
            send_observed(&lost, short, true, false),
            send(&stalled, short, false),
            send(&lost, short, false),
        );
        let progress = |sent: &Sent| {
            let wire = wire(sent);
            assert_eq!(
                (wire["version"].as_u64(), wire["attempts"].as_u64()),
                (Some(2), Some(1))
            );
            (wire["phase"].clone(), wire["tcpProgress"].clone())
        };
        assert_eq!(
            progress(&refusal),
            ("failed".into(), "tcp_attempt_observed".into())
        );
        // TCP returned a stream, then the TLS handshake went unanswered. No
        // TLS state is claimed.
        assert_eq!(progress(&stall), ("pending".into(), "tcp_connected".into()));
        assert_eq!(
            progress(&response),
            ("connected".into(), "tcp_connected".into())
        );
        assert_v1(&wire(&plain), "connected");
        assert_same_failure(&stall, &direct_stall);
        assert_same_failure(&response, &direct_response);
        assert!(tcp_progress::current_is_empty());
    }

    /// An existing subscriber that records the same two callsites.
    #[cfg(windows)]
    #[derive(Clone, Default)]
    struct Existing(Arc<std::sync::atomic::AtomicU8>);

    #[cfg(windows)]
    impl tracing::Subscriber for Existing {
        fn enabled(&self, meta: &tracing::Metadata<'_>) -> bool {
            tcp_progress::marker(meta).is_some()
        }
        fn event(&self, event: &tracing::Event<'_>) {
            if let Some(mark) = tcp_progress::marker(event.metadata()) {
                self.0.fetch_or(mark, Ordering::SeqCst);
            }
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
    async fn authorization_connector_tcp_progress_never_shadows_an_existing_subscriber() {
        use tracing::instrument::WithSubscriber;
        let (url, _) = http_url(false).await;
        let timeout = Duration::from_millis(300);
        let existing = Existing::default();
        let sent = send_observed(&url, timeout, true, true)
            .with_subscriber(existing.clone())
            .await;
        // The existing subscriber still receives both events; this call's
        // polls were not observed, so its snapshot stays the exact v1.
        assert_eq!(
            existing.0.load(Ordering::SeqCst),
            tcp_progress::ATTEMPT | tcp_progress::CONNECTED
        );
        assert_v1(&wire(&sent), "connected");
        // A later call outside that scope is observed again.
        let sent = send_observed(&url, timeout, true, true).await;
        assert_eq!(wire(&sent)["tcpProgress"], "tcp_connected");
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn authorization_connector_tcp_progress_survives_unscoped_first_callsite_hits() {
        const FRESH: &str = "HACKERAI_CONNECTOR_TCP_PROGRESS_FRESH_PROCESS";
        const NAME: &str = "authorization_connector_diagnostics::tests::\
            authorization_connector_tcp_progress_survives_unscoped_first_callsite_hits";
        // Callsite interest and the dispatches live for the process, so the
        // ordering below is only meaningful in a fresh test process.
        if std::env::var_os(FRESH).is_none() {
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args([NAME, "--exact", "--nocapture", "--test-threads=1"])
                .env(FRESH, "1")
                .output()
                .unwrap();
            let stdout = String::from_utf8_lossy(&output.stdout);
            let stderr = String::from_utf8_lossy(&output.stderr);
            assert!(output.status.success(), "{stdout}\n{stderr}");
            assert!(stdout.contains("1 passed"), "{stdout}");
            return;
        }
        assert!(!tcp_progress::is_registered());
        let direct = |url: String, timeout| async move {
            reqwest::Client::builder()
                .timeout(timeout)
                .no_proxy()
                .build()
                .unwrap()
                .post(url)
                .send()
                .await
        };
        // The attempt callsite is first hit before any dispatch exists...
        // Winsock can take about two seconds to report loopback refusal.
        assert!(direct(refused_url().await, Duration::from_secs(8))
            .await
            .unwrap_err()
            .is_connect());
        let (lost, _) = http_url(false).await;
        let (builder, _report) = observe_connector_with_tcp_progress(
            reqwest::Client::builder(),
            Some(|_: ConnectorPhaseSnapshot| {}),
            true,
            false,
        );
        drop(builder);
        assert!(tcp_progress::is_registered());
        // ...and the connected callsite first outside any scope after them.
        assert!(direct(lost.clone(), Duration::from_millis(300))
            .await
            .unwrap_err()
            .is_timeout());
        let sent = send_observed(&lost, Duration::from_millis(300), true, true).await;
        let wire = wire(&sent);
        assert_eq!(
            (wire["phase"].as_str(), wire["tcpProgress"].as_str()),
            (Some("connected"), Some("tcp_connected"))
        );
    }

    #[cfg(windows)]
    #[test]
    fn authorization_connector_tcp_progress_is_claimed_only_when_trustworthy() {
        use tcp_progress::{ATTEMPT, CONNECTED};
        let failure = |tracker: &ConnectorPhaseTracker| {
            serde_json::to_value(tracker.failure_snapshot(false).expect("recorded")).unwrap()
        };
        let mark = |tracker: &ConnectorPhaseTracker, marks: u8| {
            tracker.0.tcp.seen.store(marks, Ordering::SeqCst)
        };

        // One pending call, polled in scope: each consistent mark set.
        let tracker = ConnectorPhaseTracker::observing_tcp();
        let mut connecting = connect(&mut layered(&tracker));
        assert_eq!(poll_once(&mut connecting), Poll::Pending);
        assert!(tcp_progress::current_is_empty());
        for (marks, progress) in [
            (0, "no_tcp_attempt_observed"),
            (ATTEMPT, "tcp_attempt_observed"),
            (ATTEMPT | CONNECTED, "tcp_connected"),
        ] {
            mark(&tracker, marks);
            let wire = failure(&tracker);
            assert_eq!(wire["version"], 2);
            assert_eq!(
                (wire["phase"].as_str(), wire["tcpProgress"].as_str()),
                (Some("pending"), Some(progress))
            );
        }
        // A connection without an attempt is inconsistent.
        mark(&tracker, CONNECTED);
        assert_v1(&failure(&tracker), "pending");
        // A returned connection must have connected over TCP.
        mark(&tracker, ATTEMPT);
        *connecting.inner.output.lock().unwrap() = Some(Ok(1));
        assert_eq!(poll_once(&mut connecting), Poll::Ready(Ok(1)));
        assert_v1(&failure(&tracker), "connected");
        mark(&tracker, ATTEMPT | CONNECTED);
        assert_eq!(failure(&tracker)["tcpProgress"], "tcp_connected");
        // The headers copy is always v1.
        let headers = ConnectorPhaseProbe(tracker.clone())
            .at_headers(Duration::from_secs(60))
            .unwrap();
        assert_v1(&serde_json::to_value(headers).unwrap(), "connected");
        // A second call leaves no single call to describe.
        let _second = connect(&mut layered(&tracker));
        assert_v1(&failure(&tracker), "multiple");

        // No call, a call without the opt-in, or a poll outside the scope.
        let tracker = ConnectorPhaseTracker::observing_tcp();
        assert_v1(&failure(&tracker), "not_started");
        let plain = ConnectorPhaseTracker::default();
        let _pending = connect(&mut layered(&plain));
        mark(&plain, ATTEMPT);
        assert_v1(&failure(&plain), "pending");
        let mut refused = connect(&mut layered(&tracker));
        *refused.inner.output.lock().unwrap() = Some(Err("refused"));
        let existing = tracing::Dispatch::new(Existing::default());
        let output = tracing::dispatcher::with_default(&existing, || poll_once(&mut refused));
        assert_eq!(output, Poll::Ready(Err("refused")));
        assert_v1(&failure(&tracker), "failed");

        // A failed call without a TCP attempt makes no DNS claim beyond that.
        let tracker = ConnectorPhaseTracker::observing_tcp();
        let mut refused = connect(&mut layered(&tracker));
        *refused.inner.output.lock().unwrap() = Some(Err("refused"));
        assert_eq!(poll_once(&mut refused), Poll::Ready(Err("refused")));
        assert_eq!(
            failure(&tracker),
            serde_json::json!({
                "version": 2,
                "phase": "failed",
                "attempts": 1,
                "elapsedMs": failure(&tracker)["elapsedMs"],
                "tcpProgress": "no_tcp_attempt_observed",
            })
        );

        // A held record is never waited on and still omits only the snapshot.
        let tracker = ConnectorPhaseTracker::observing_tcp();
        let _pending = connect(&mut layered(&tracker));
        mark(&tracker, ATTEMPT | CONNECTED);
        let holder = Holder::hold(&tracker);
        assert_eq!(report_failure(&tracker), (1, Vec::new()));
        assert!(
            !holder.released(),
            "the failure observer waited for the lock"
        );
        holder.release();
        assert_eq!(report_failure(&tracker), (1, Vec::new()));
    }

    /// The exact v5 keys.
    #[cfg(windows)]
    fn assert_v5(wire: &serde_json::Value) {
        let keys: Vec<_> = wire.as_object().unwrap().keys().cloned().collect();
        assert_eq!(
            keys,
            [
                "attempts",
                "elapsedMs",
                "phase",
                "tcpAttempts",
                "tcpConnectedMs",
                "tcpFirstAttemptMs",
                "tcpProgress",
                "version"
            ],
            "{wire}"
        );
        assert_eq!(
            (&wire["version"], &wire["attempts"], &wire["tcpProgress"]),
            (
                &serde_json::json!(5),
                &serde_json::json!(1),
                &serde_json::json!("tcp_connected")
            )
        );
    }

    /// The exact v2 keys: progress without any timing key.
    #[cfg(windows)]
    fn assert_v2(wire: &serde_json::Value, progress: &str) {
        let keys: Vec<_> = wire.as_object().unwrap().keys().cloned().collect();
        assert_eq!(
            keys,
            ["attempts", "elapsedMs", "phase", "tcpProgress", "version"],
            "{wire}"
        );
        assert_eq!(
            (wire["version"].as_u64(), wire["tcpProgress"].as_str()),
            (Some(2), Some(progress))
        );
    }

    #[cfg(windows)]
    #[test]
    fn authorization_connector_tcp_timing_tells_a_late_connection_from_a_stall_after_it() {
        use tcp_progress::{ATTEMPT, CONNECTED};
        const MS: u64 = 1_000_000;
        let Some(base) = Instant::now().checked_sub(Duration::from_secs(9)) else {
            return;
        };
        let failure = |tracker: &ConnectorPhaseTracker| {
            serde_json::to_value(tracker.failure_snapshot(false).expect("recorded")).unwrap()
        };
        // One call started at `base`, polled in scope and still pending, as
        // the production timeouts were about eight seconds in.
        let pending = |timed: bool| {
            let tcp = if timed {
                tcp_progress::TcpMarks::timed_since(base)
            } else {
                tcp_progress::TcpMarks::requested(false)
            };
            let tracker = ConnectorPhaseTracker(Arc::new(TrackerState {
                tcp,
                ..TrackerState::default()
            }));
            let mut connecting = connect(&mut layered(&tracker));
            assert_eq!(poll_once(&mut connecting), Poll::Pending);
            tracker
                .try_with_attempts(|attempts| attempts.first_started = Some(base))
                .unwrap();
            (tracker, connecting)
        };
        // Offsets in nanoseconds after `base`, plus one, as recorded.
        let times = |tracker: &ConnectorPhaseTracker, first: u64, connected: u64, tcp: u8| {
            let marks = &tracker.0.tcp;
            marks.first_attempt.store(first, Ordering::SeqCst);
            marks.connected.store(connected, Ordering::SeqCst);
            marks.attempts.store(tcp, Ordering::SeqCst);
            marks.seen.store(ATTEMPT | CONNECTED, Ordering::SeqCst);
        };

        // TCP returned a stream only just before the failure: a late
        // connection, not a stall after it.
        let (late, _late_call) = pending(true);
        times(&late, 8_990 * MS + 1, 8_995 * MS + 1, 2);
        let wire = failure(&late);
        assert_v5(&wire);
        assert_eq!(wire["phase"], "pending");
        assert_eq!(
            (
                &wire["tcpFirstAttemptMs"],
                &wire["tcpConnectedMs"],
                &wire["tcpAttempts"]
            ),
            (
                &serde_json::json!(8_990),
                &serde_json::json!(8_995),
                &serde_json::json!(2)
            )
        );
        assert!(wire["elapsedMs"].as_u64().unwrap() >= 8_995, "{wire}");
        // A stream within milliseconds, then nothing until the failure.
        let (early, _early_call) = pending(true);
        times(&early, 1, 12 * MS + 1, 1);
        let wire = failure(&early);
        assert_v5(&wire);
        assert_eq!(
            (
                &wire["tcpFirstAttemptMs"],
                &wire["tcpConnectedMs"],
                &wire["tcpAttempts"]
            ),
            (
                &serde_json::json!(0),
                &serde_json::json!(12),
                &serde_json::json!(1)
            )
        );
        // The bound itself is still trusted.
        times(&early, 1, 12 * MS + 1, MAX_ATTEMPTS);
        assert_eq!(failure(&early)["tcpAttempts"], MAX_ATTEMPTS);

        // Anything ambiguous keeps the exact v2: attempts past the bound or
        // none, a missing time, a stream before its first attempt, a time
        // after the failure or before the call started.
        for (first, connected, tcp) in [
            (1, 12 * MS + 1, MAX_ATTEMPTS + 1),
            (1, 12 * MS + 1, 0),
            (1, 0, 1),
            (0, 12 * MS + 1, 1),
            (13 * MS + 1, 12 * MS + 1, 1),
            (1, 60 * 1_000 * MS, 1),
        ] {
            times(&early, first, connected, tcp);
            assert_v2(&failure(&early), "tcp_connected");
        }
        let (skewed, _skewed_call) = pending(true);
        times(&skewed, 1, 12 * MS + 1, 1);
        skewed
            .try_with_attempts(|attempts| {
                attempts.first_started = Some(base + Duration::from_millis(5))
            })
            .unwrap();
        assert_v2(&failure(&skewed), "tcp_connected");
        // Times beside progress other than a stream claim no offsets.
        times(&early, 1, 12 * MS + 1, 1);
        early.0.tcp.seen.store(ATTEMPT, Ordering::SeqCst);
        assert_v2(&failure(&early), "tcp_attempt_observed");
        // Without the timing opt-in the same marks keep the exact v2.
        let (plain, _plain_call) = pending(false);
        times(&plain, 1, 12 * MS + 1, 1);
        assert_v2(&failure(&plain), "tcp_connected");

        // A returned connection: the stream must precede the call's end.
        let (returned, mut returned_call) = pending(true);
        times(&returned, 1, 12 * MS + 1, 1);
        *returned_call.inner.output.lock().unwrap() = Some(Ok(1));
        assert_eq!(poll_once(&mut returned_call), Poll::Ready(Ok(1)));
        returned
            .try_with_attempts(|attempts| {
                attempts.first_settled = Some((base + Duration::from_millis(40), true))
            })
            .unwrap();
        let wire = failure(&returned);
        assert_v5(&wire);
        assert_eq!(
            (&wire["phase"], &wire["elapsedMs"], &wire["tcpConnectedMs"]),
            (
                &serde_json::json!("connected"),
                &serde_json::json!(40),
                &serde_json::json!(12)
            )
        );
        times(&returned, 1, 41 * MS + 1, 1);
        assert_v2(&failure(&returned), "tcp_connected");
        // The headers copy is always v1.
        times(&returned, 1, 12 * MS + 1, 1);
        let headers = ConnectorPhaseProbe(returned.clone())
            .at_headers(Duration::from_secs(60))
            .unwrap();
        assert_v1(&serde_json::to_value(headers).unwrap(), "connected");
        // A second call leaves no single call to time.
        let _second = connect(&mut layered(&returned));
        assert_v1(&failure(&returned), "multiple");

        // A call longer than the bound has no trustworthy offsets.
        if let Some(old) = Instant::now().checked_sub(Duration::from_secs(70)) {
            let tracker = ConnectorPhaseTracker(Arc::new(TrackerState {
                tcp: tcp_progress::TcpMarks::timed_since(old),
                ..TrackerState::default()
            }));
            let _call = connect(&mut layered(&tracker));
            tracker
                .try_with_attempts(|attempts| attempts.first_started = Some(old))
                .unwrap();
            times(&tracker, 1, 12 * MS + 1, 1);
            assert_v2(&failure(&tracker), "tcp_connected");
        }
    }

    #[cfg(windows)]
    #[test]
    fn authorization_connector_tcp_timing_records_only_the_first_times_and_bounds_attempts() {
        use tcp_progress::{ATTEMPT, CONNECTED};
        let marks = tcp_progress::TcpMarks::requested(true);
        assert!(marks.read_times().is_none());
        marks.record(ATTEMPT);
        let first = marks.first_attempt.load(Ordering::SeqCst);
        assert!(first > 0);
        // A stream not yet seen has no times.
        assert!(marks.read_times().is_none());
        for _ in 0..20 {
            marks.record(ATTEMPT);
        }
        marks.record(CONNECTED);
        let connected = marks.connected.load(Ordering::SeqCst);
        marks.record(CONNECTED);
        // Only the first of each, and the count saturates one past the bound.
        assert_eq!(marks.first_attempt.load(Ordering::SeqCst), first);
        assert_eq!(marks.connected.load(Ordering::SeqCst), connected);
        assert_eq!(marks.attempts.load(Ordering::SeqCst), MAX_ATTEMPTS + 1);
        assert_eq!(marks.read(), Some(ATTEMPT | CONNECTED));
        // Without the timing opt-in only the marks are kept.
        let plain = tcp_progress::TcpMarks::requested(false);
        plain.record(ATTEMPT);
        plain.record(CONNECTED);
        assert_eq!(plain.read(), Some(ATTEMPT | CONNECTED));
        assert_eq!(plain.first_attempt.load(Ordering::SeqCst), 0);
        assert_eq!(plain.attempts.load(Ordering::SeqCst), 0);
        assert!(plain.read_times().is_none());
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn authorization_connector_shared_timeout_reports_tcp_before_lease_settlement() {
        // A cold shared send reaches TCP, then hits the connector deadline.
        // Only pooled timeouts should wait for the client lease to settle.
        let (url, connections) = stalled_tls_url().await;
        let client = shared_connector_layer(
            reqwest::Client::builder()
                .no_proxy()
                .connect_timeout(Duration::from_millis(800))
                .timeout(Duration::from_secs(4)),
        )
        .build()
        .unwrap();
        let (tx, mut rx) = tokio::sync::oneshot::channel();
        let report = observe_shared_send(
            Some(move |snapshot| tx.send(snapshot).unwrap()),
            true,
            true,
            true,
            true,
        )
        .unwrap();
        let _lease = report.after_lease().unwrap();
        let error = within(
            Some(report.scope()),
            observed_send(
                client.post(url),
                OriginClass::Localhost,
                with_connector_phase(Some(|_, _, _| {}), Some(report)),
            ),
        )
        .await
        .unwrap_err();
        assert!(error.is_timeout() && error.is_connect(), "{error}");
        assert_eq!(connections.load(Ordering::SeqCst), 1);
        let wire = serde_json::to_value(rx.try_recv().unwrap()).unwrap();
        assert_v5(&wire);
        assert_eq!(wire["phase"], "pending");
        assert_eq!(wire["tcpAttempts"], 1);
        assert!(wire["tcpConnectedMs"].as_u64().unwrap() <= wire["elapsedMs"].as_u64().unwrap());
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn authorization_connector_tcp_timing_keeps_concurrent_calls_apart() {
        // One thread interleaves every poll, so any shared or leaked scope
        // would mix these times.
        let refused = refused_url().await;
        let (stalled, _) = stalled_tls_url().await;
        let (lost, _) = http_url(false).await;
        let short = Duration::from_millis(400);
        let (stall, response, refusal, progress_only, timing_only, direct_stall) = tokio::join!(
            send_timed(&stalled, short, true, true, true),
            send_timed(&lost, short, true, true, true),
            send_timed(&refused, Duration::from_secs(8), true, true, true),
            send_timed(&stalled, short, true, true, false),
            send_timed(&stalled, short, true, false, true),
            send(&stalled, short, false),
        );
        let offsets = |wire: &serde_json::Value| {
            assert_v5(wire);
            let at = |key: &str| wire[key].as_u64().unwrap();
            let (first, connected, elapsed) = (
                at("tcpFirstAttemptMs"),
                at("tcpConnectedMs"),
                at("elapsedMs"),
            );
            assert!(first <= connected && connected <= elapsed, "{wire}");
            assert_eq!(wire["tcpAttempts"], 1);
            (connected, elapsed)
        };
        // TCP returned a stream at once, then the TLS handshake went
        // unanswered until the deadline: a stall after the connection.
        let stall_wire = wire(&stall);
        assert_eq!(stall_wire["phase"], "pending");
        let (connected, elapsed) = offsets(&stall_wire);
        assert!(connected + 100 <= elapsed, "{stall_wire}");
        assert_same_failure(&stall, &direct_stall);
        let response_wire = wire(&response);
        assert_eq!(response_wire["phase"], "connected");
        offsets(&response_wire);
        assert_v2(&wire(&refusal), "tcp_attempt_observed");
        assert_v2(&wire(&progress_only), "tcp_connected");
        assert_v1(&wire(&timing_only), "pending");
        for sent in [&stall, &response, &refusal] {
            assert!(!wire(sent).to_string().contains("127.0.0.1"));
        }
        assert!(tcp_progress::current_is_empty());
    }

    #[cfg(windows)]
    #[test]
    fn authorization_connector_tcp_progress_scope_is_restored_after_a_panicking_poll() {
        use tracing::subscriber::NoSubscriber;
        let tracker = ConnectorPhaseTracker::observing_tcp();
        let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            tcp_progress::observe(&tracker, || panic!("synthetic connector panic"))
        }));
        assert!(panicked.is_err());
        assert!(tcp_progress::current_is_empty());
        assert!(tracing::dispatcher::get_default(|current| current
            .is::<NoSubscriber>(
        )));
        // A nested call never shadows the outer scope and is not observed.
        let inner = ConnectorPhaseTracker::observing_tcp();
        tcp_progress::observe(&tracker, || tcp_progress::observe(&inner, || ()));
        assert_eq!(inner.0.tcp.read(), None);
        assert_eq!(tracker.0.tcp.read(), Some(0));
        assert!(tcp_progress::current_is_empty());
    }
}
