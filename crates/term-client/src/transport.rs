//! 연결 transport: 주입 가능한 연결 팩토리(원본 bridge/connection.rs에서
//! 분리, T02). UDS(Unix)/named pipe(Windows)/테스트 duplex 모두 같은
//! `Stream` 트레이트로 취급한다.

use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncWrite};

use crate::connection::BridgeError;

/// Any full-duplex async byte stream (UDS, named pipe, test duplex).
pub trait Stream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Stream for T {}
pub type BoxedStream = Box<dyn Stream>;

/// Connects a daemon endpoint string (socket path / pipe name).
pub trait Transport: Send + Sync + 'static {
    fn connect<'a>(
        &'a self,
        endpoint: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<BoxedStream, BridgeError>> + Send + 'a>>;
}

/// OS transport: named pipe on Windows, UDS on Unix.
pub struct OsTransport;

#[cfg(windows)]
impl Transport for OsTransport {
    fn connect<'a>(
        &'a self,
        endpoint: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<BoxedStream, BridgeError>> + Send + 'a>> {
        Box::pin(async move {
            use std::time::Duration;
            use tokio::net::windows::named_pipe::ClientOptions;
            // Retry while another client holds the pipe instance (ERROR_PIPE_BUSY).
            const ERROR_PIPE_BUSY: i32 = 231;
            let name = normalize_pipe_name(endpoint);
            let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
            loop {
                match ClientOptions::new().open(&name) {
                    Ok(client) => return Ok(Box::new(client) as BoxedStream),
                    Err(err) if err.raw_os_error() == Some(ERROR_PIPE_BUSY) => {
                        if tokio::time::Instant::now() >= deadline {
                            return Err(BridgeError::daemon_unavailable(
                                "daemon named pipe stayed busy",
                            ));
                        }
                        tokio::time::sleep(Duration::from_millis(25)).await;
                    }
                    Err(err) => return Err(BridgeError::Io(err)),
                }
            }
        })
    }
}

#[cfg(windows)]
fn normalize_pipe_name(endpoint: &str) -> String {
    let trimmed = endpoint.trim();
    if trimmed.starts_with(r"\\.\pipe\") || trimmed.starts_with(r"\\?\pipe\") {
        trimmed.to_string()
    } else {
        format!(r"\\.\pipe\{trimmed}")
    }
}

#[cfg(unix)]
impl Transport for OsTransport {
    fn connect<'a>(
        &'a self,
        endpoint: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<BoxedStream, BridgeError>> + Send + 'a>> {
        Box::pin(async move {
            let stream = tokio::net::UnixStream::connect(endpoint).await?;
            Ok(Box::new(stream) as BoxedStream)
        })
    }
}

/// How long a device's connection may hear nothing from its host before QUIC
/// closes it. A crashed host tells no one, so this is how long a device takes
/// to notice (QUIC's default is 30 s). QUIC uses the smaller of both sides'
/// values, so the host also lets a silent device go after it. iroh's
/// keep-alive (every 5 s) keeps an idle but healthy connection open, and iroh
/// itself gives up a path silent for 15 s.
pub const DEVICE_IDLE_TIMEOUT: Duration = Duration::from_secs(15);

/// QUIC settings of a device's endpoint: iroh's, with [`DEVICE_IDLE_TIMEOUT`].
pub fn device_transport_config() -> iroh::endpoint::QuicTransportConfig {
    let idle: iroh::endpoint::IdleTimeout = DEVICE_IDLE_TIMEOUT
        .try_into()
        .expect("DEVICE_IDLE_TIMEOUT is a valid QUIC idle timeout");
    iroh::endpoint::QuicTransportConfig::builder()
        .max_idle_timeout(Some(idle))
        .build()
}

/// Binds a device's endpoint: the app's (one for all its hosts) or a phone's.
pub async fn bind_device_endpoint(
    secret_key: iroh::SecretKey,
) -> Result<iroh::Endpoint, BridgeError> {
    iroh::Endpoint::builder(iroh::endpoint::presets::Minimal)
        .secret_key(secret_key)
        .transport_config(device_transport_config())
        .bind()
        .await
        .map_err(|error| {
            BridgeError::daemon_unavailable(format!("iroh endpoint bind failed: {error}"))
        })
}

pub struct IrohTransport {
    endpoint: iroh::Endpoint,
    remote: iroh::EndpointAddr,
    connection: tokio::sync::Mutex<Option<iroh::endpoint::Connection>>,
}

impl IrohTransport {
    pub async fn new(
        secret_key: iroh::SecretKey,
        host_id: iroh::EndpointId,
        direct_addr: std::net::SocketAddr,
    ) -> Result<Self, BridgeError> {
        let endpoint = bind_device_endpoint(secret_key).await?;
        Ok(Self::from_shared_endpoint(endpoint, host_id, direct_addr))
    }

    pub fn from_shared_endpoint(
        endpoint: iroh::Endpoint,
        host_id: iroh::EndpointId,
        direct_addr: std::net::SocketAddr,
    ) -> Self {
        Self {
            endpoint,
            remote: iroh::EndpointAddr::new(host_id).with_ip_addr(direct_addr),
            connection: tokio::sync::Mutex::new(None),
        }
    }

    /// Drops the cached QUIC connection, so the next `connect` dials again.
    /// A host that restarted no longer knows the old connection, and QUIC
    /// keeps it until its idle timeout ([`DEVICE_IDLE_TIMEOUT`]).
    pub async fn forget_connection(&self) {
        self.connection.lock().await.take();
    }

    pub fn device_id(&self) -> iroh::EndpointId {
        self.endpoint.id()
    }

    /// Expected peer identity pinned by QUIC, independent of its IP address.
    pub fn host_id(&self) -> iroh::EndpointId {
        self.remote.id
    }

    async fn shared_connection(&self) -> Result<iroh::endpoint::Connection, BridgeError> {
        let mut current = self.connection.lock().await;
        if let Some(connection) = current.as_ref() {
            if connection.close_reason().is_none() {
                return Ok(connection.clone());
            }
        }
        let connection = self
            .endpoint
            .connect(self.remote.clone(), term_contracts::rpc::IROH_ALPN)
            .await
            .map_err(|error| {
                BridgeError::daemon_unavailable(format!("iroh connect failed: {error}"))
            })?;
        *current = Some(connection.clone());
        Ok(connection)
    }
}

impl Transport for IrohTransport {
    fn connect<'a>(
        &'a self,
        _endpoint: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<BoxedStream, BridgeError>> + Send + 'a>> {
        Box::pin(async move {
            let connection = self.shared_connection().await?;
            let (send, recv) = connection.open_bi().await.map_err(|error| {
                BridgeError::daemon_unavailable(format!("iroh stream open failed: {error}"))
            })?;
            Ok(Box::new(tokio::io::join(recv, send)) as BoxedStream)
        })
    }
}

#[cfg(test)]
mod iroh_tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[tokio::test]
    async fn two_connect_calls_share_one_quic_connection_and_open_two_streams() {
        let server_key = iroh::SecretKey::generate();
        let server = iroh::Endpoint::builder(iroh::endpoint::presets::Minimal)
            .secret_key(server_key)
            .alpns(vec![term_contracts::rpc::IROH_ALPN.to_vec()])
            .clear_ip_transports()
            .bind_addr("127.0.0.1:0")
            .expect("server bind address")
            .bind()
            .await
            .expect("server endpoint");
        let server_addr = server
            .bound_sockets()
            .into_iter()
            .find(std::net::SocketAddr::is_ipv4)
            .expect("IPv4 loopback");
        let server_id = server.id();
        let (done_tx, done_rx) = tokio::sync::oneshot::channel();
        let server_task = tokio::spawn(async move {
            let connection = server
                .accept()
                .await
                .expect("incoming connection")
                .await
                .expect("handshake");
            for expected in [b"one", b"two"] {
                let (mut send, mut recv) = connection.accept_bi().await.expect("stream");
                let mut received = [0u8; 3];
                recv.read_exact(&mut received).await.expect("read");
                assert_eq!(&received, expected);
                send.write_all(&received).await.expect("write");
                send.flush().await.expect("flush");
                send.finish().expect("finish");
            }
            done_rx.await.expect("client completion");
        });
        let transport = IrohTransport::new(iroh::SecretKey::generate(), server_id, server_addr)
            .await
            .expect("client transport");
        for expected in [b"one", b"two"] {
            let mut stream = transport.connect("iroh").await.expect("client stream");
            stream.write_all(expected).await.expect("client write");
            stream.flush().await.expect("client flush");
            let mut response = [0u8; 3];
            stream.read_exact(&mut response).await.expect("client read");
            assert_eq!(&response, expected);
        }
        done_tx.send(()).expect("server completion receiver");
        tokio::time::timeout(std::time::Duration::from_secs(5), server_task)
            .await
            .expect("two streams on the accepted connection")
            .expect("server task");
        transport.endpoint.close().await;
    }
}
