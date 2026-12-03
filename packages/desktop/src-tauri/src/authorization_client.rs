use std::time::Duration;

#[derive(Clone, Copy)]
pub(crate) enum Operation {
    Standard,
    StreamCommand,
}

const STANDARD_DEADLINE: Duration = Duration::from_secs(8);
const WINDOWS_STREAM_DEADLINE: Duration = Duration::from_secs(12);

pub(crate) fn builder(operation: Operation) -> reqwest::ClientBuilder {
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
