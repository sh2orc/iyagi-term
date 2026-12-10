use std::sync::Arc;

use term_contracts::rpc::{Frame, HelloResult};
use tokio::sync::mpsc;

use crate::connection::{BridgeError, Connection};
use crate::transport::{IrohTransport, Transport};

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
