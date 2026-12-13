//! Synthetic loopback only. Test CA and identities are never used by a daemon.
use super::*;
use rustls::{
    pki_types::{pem::PemObject, CertificateDer, PrivateKeyDer},
    server::WebPkiClientVerifier,
    RootCertStore, ServerConfig, ServerConnection, StreamOwned,
};
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};

fn fixture(name: &str) -> std::path::PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/synthetic-tls")
        .join(name)
        .canonicalize()
        .unwrap()
}

fn server() -> Arc<ServerConfig> {
    let mut roots = RootCertStore::empty();
    roots
        .add(CertificateDer::from_pem_file(fixture("ca.pem")).unwrap())
        .unwrap();
    let verifier = WebPkiClientVerifier::builder(Arc::new(roots))
        .build()
        .unwrap();
    let pem = fixture("server.pem");
    Arc::new(
        ServerConfig::builder()
            .with_client_cert_verifier(verifier)
            .with_single_cert(
                vec![CertificateDer::from_pem_file(&pem).unwrap()],
                PrivateKeyDer::from_pem_file(pem).unwrap(),
            )
            .unwrap(),
    )
}

fn respond(
    mut stream: StreamOwned<ServerConnection, std::net::TcpStream>,
    dir: &Path,
) -> std::io::Result<()> {
    let mut buf = BufReader::new(&mut stream);
    let mut line = String::new();
    buf.read_line(&mut line)?;
    let Some(path) = line.split_whitespace().nth(1) else {
        return Ok(());
    };
    let mut len = 0;
    loop {
        let mut header = String::new();
        if buf.read_line(&mut header)? == 0 {
            return Ok(());
        }
        if header == "\r\n" {
            break;
        }
        if let Some(n) = header.to_lowercase().strip_prefix("content-length:") {
            len = n.trim().parse::<usize>().unwrap().min(8192);
        }
    }
    let mut req = vec![0; len];
    buf.read_exact(&mut req)?;
    let data = match path {
        "/0" | "/1" | "/2" => fs::read(dir.join(format!("{}.log", &path[1..])))?,
        "/slow" => {
            std::thread::sleep(Duration::from_millis(180));
            vec![]
        }
        "/proof" => {
            iyagi_termd_lib::prove_freshness(&dir.join("state"), &dir.join("prover"), &req)?
        }
        _ => return Ok(()),
    };
    write!(
        stream,
        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        data.len()
    )?;
    stream.write_all(&data)?;
    stream.flush()
}

pub(super) fn exercise(
    dir: &Path,
    read: impl Fn() -> std::io::Result<iyagi_termd_lib::StudyReport>,
) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    listener.set_nonblocking(true).unwrap();
    let config = server();
    let stop = Arc::new(AtomicBool::new(false));
    struct Stop(Arc<AtomicBool>);
    impl Drop for Stop {
        fn drop(&mut self) {
            self.0.store(true, Ordering::Release);
        }
    }
    let pins = dir.join("pins");
    let old = fs::read(&pins).unwrap();
    let mut v: Value = serde_json::from_slice(&old).unwrap();
    let tls = json!({"address":"127.0.0.1","ca_pem":fixture("ca.pem"),"identity_pem":fixture("client.pem"),"timeout_ms":1200});
    v["version"] = json!(3);
    for i in 0..3 {
        let w = &mut v["witnesses"][i];
        w.as_object_mut().unwrap().remove("ledger");
        w["endpoint"] = json!(format!("https://w{i}.synthetic.invalid:{port}/{i}"));
        w["tls"] = tls.clone();
    }
    v["prover"]["endpoint"] = json!(format!("https://proof.synthetic.invalid:{port}/proof"));
    v["prover"]["tls"] = tls;
    let set = |v: &Value| fs::write(&pins, v.to_string()).unwrap();
    std::thread::scope(|scope| {
        let done = stop.clone();
        scope.spawn(move || {
            while !done.load(Ordering::Acquire) {
                if let Ok((s, _)) = listener.accept() {
                    s.set_nonblocking(false).unwrap();
                    s.set_read_timeout(Some(Duration::from_secs(1))).unwrap();
                    let conn = ServerConnection::new(config.clone()).unwrap();
                    let _ = respond(StreamOwned::new(conn, s), dir);
                } else {
                    std::thread::sleep(Duration::from_millis(2));
                }
            }
        });
        let _stop = Stop(stop);
        set(&v);
        let report = read().unwrap();
        assert!(
            !report
                .anchor
                .as_ref()
                .unwrap()
                .consensus
                .as_ref()
                .unwrap()
                .remote
        );
        let record = dir.join("mtls-record");
        let metrics = report.record_freshness(&record).unwrap();
        assert!(
            metrics.synthetic
                && metrics.availability_lower_bps.is_none()
                && metrics.policy_cap_bps.is_none()
        );
        assert_eq!(metrics, report.replay_freshness(&record).unwrap());
        let mut bad = v.clone();
        bad["witnesses"][0]["tls"]["identity_pem"] = Value::Null;
        set(&bad);
        assert_eq!(
            read().unwrap().anchor.unwrap().consensus.unwrap().agreeing,
            2
        );
        bad["witnesses"][1]["endpoint"] = json!(format!("https://wrong.invalid:{port}/1"));
        set(&bad);
        assert!(read().is_err());
        bad = v.clone();
        bad["prover"]["tls"]["identity_pem"] = Value::Null;
        set(&bad);
        assert!(read()
            .unwrap()
            .record_freshness(&dir.join("no-client"))
            .is_err());
        bad = v.clone();
        bad["prover"]["endpoint"] = json!(format!("https://proof.synthetic.invalid:{port}/slow"));
        bad["prover"]["tls"]["timeout_ms"] = json!(50);
        set(&bad);
        assert!(read().unwrap().record_freshness(&dir.join("late")).is_err());
    });
    fs::write(pins, old).unwrap();
}
