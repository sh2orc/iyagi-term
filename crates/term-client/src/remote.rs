use std::sync::Arc;

use term_contracts::error::ErrorCode;
use term_contracts::rpc::{methods, Frame, HelloResult, HelloRole};
use tokio::sync::mpsc;

use crate::connection::{BridgeError, Connection};
use crate::transport::{IrohTransport, Transport};

/// Authenticate the existing device identity before attempting a new pairing.
/// A missing local host entry does not imply that the remote revoked this key.
pub async fn authorize_or_pair(
    transport: &IrohTransport,
    host_id: &str,
    pairing_code: &str,
    device_name: &str,
) -> Result<Option<String>, BridgeError> {
    let expected_host: iroh::EndpointId = host_id
        .parse()
        .map_err(|_| BridgeError::invalid_argument("invalid host identity"))?;
    if expected_host != transport.host_id() {
        return Err(BridgeError::invalid_argument("host identity mismatch"));
    }
    let stream = transport.connect("iroh").await?;
    match Connection::open(stream, "", HelloRole::Control).await {
        Ok((control, Some(_), _events)) => {
            let info = control
                .call("host-info", methods::HOST_INFO, serde_json::json!({}))
                .await;
            control.close();
            Ok(info
                .ok()
                .and_then(|value| value.get("host_name")?.as_str().map(str::to_owned)))
        }
        Ok((control, None, _)) => {
            control.close();
            Err(BridgeError::daemon_unavailable("missing control hello"))
        }
        Err(BridgeError::Rpc(error))
            if error.code == ErrorCode::InvalidArgument
                && error.message == "authentication failed" =>
        {
            if pairing_code.trim().is_empty() {
                return Err(BridgeError::invalid_argument(
                    "pairing code required for an unpaired device",
                ));
            }
            let stream = transport.connect("iroh").await?;
            let paired = crate::pair(stream, pairing_code, device_name).await?;
            if paired.host_id.parse::<iroh::EndpointId>().ok() != Some(expected_host)
                || paired.device_id.parse::<iroh::EndpointId>().ok() != Some(transport.device_id())
            {
                return Err(BridgeError::invalid_argument("pairing identity mismatch"));
            }
            Ok(Some(paired.host_name))
        }
        Err(error) => Err(error),
    }
}

pub struct RemoteConnection {
    pub control: Arc<Connection>,
    pub data: Arc<Connection>,
    pub control_events: mpsc::UnboundedReceiver<Frame>,
    pub data_events: mpsc::UnboundedReceiver<Frame>,
    pub hello: HelloResult,
}

impl RemoteConnection {
    pub fn close(&self) {
        self.control.close();
        self.data.close();
    }
}

pub async fn connect(transport: &IrohTransport) -> Result<RemoteConnection, BridgeError> {
    let connected = connect_streams(transport).await;
    if connected.is_err() {
        // The cached connection may be one a restarted host no longer knows.
        transport.forget_connection().await;
    }
    connected
}

async fn connect_streams(transport: &IrohTransport) -> Result<RemoteConnection, BridgeError> {
    let control_stream = transport.connect("iroh").await?;
    let (control, hello, control_events) =
        Connection::open(control_stream, "", term_contracts::rpc::HelloRole::Control).await?;
    let hello = hello.ok_or_else(|| BridgeError::daemon_unavailable("missing control hello"))?;
    let control = Arc::new(control);
    let data_result = async {
        let data_stream = transport.connect("iroh").await?;
        Connection::open(
            data_stream,
            &hello.data_token,
            term_contracts::rpc::HelloRole::Data,
        )
        .await
    }
    .await;
    let (data, _, data_events) = match data_result {
        Ok(connection) => connection,
        Err(error) => {
            control.close();
            return Err(error);
        }
    };
    Ok(RemoteConnection {
        control,
        data: Arc::new(data),
        control_events,
        data_events,
        hello,
    })
}
