//! Each service has its own trust roots, optional mTLS identity and pinned
//! address. The URL hostname is still used for SNI and certificate checks.
use super::*;
use reqwest::{blocking::Response, Url};
use std::{net::IpAddr, time::Duration};

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Tls {
    pub address: IpAddr,
    ca_pem: PathBuf,
    identity_pem: Option<PathBuf>,
    timeout_ms: u64,
}

pub(crate) fn external(ip: IpAddr) -> bool {
    let ip = ip.to_canonical();
    !(ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_multicast()
        || match ip {
            IpAddr::V4(v) => v.octets()[0] == 0 || v.is_broadcast() || v.is_link_local(),
            IpAddr::V6(v) => v.is_unicast_link_local() || v.segments()[..6] == [0; 6],
        })
}

pub(crate) fn service_name(endpoint: &str) -> io::Result<String> {
    let url = Url::parse(endpoint).map_err(|_| invalid())?;
    let domain = url.domain().ok_or_else(invalid)?.trim_end_matches('.');
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.port() == Some(0)
        || domain.is_empty()
        || domain == "localhost"
        || domain.ends_with(".localhost")
    {
        return Err(invalid());
    }
    Ok(domain.to_owned())
}

impl Tls {
    pub fn validate(&self, root: &Path, endpoint: &str) -> io::Result<String> {
        let domain = service_name(endpoint)?;
        if !(50..=1500).contains(&self.timeout_ms) {
            return Err(invalid());
        }
        for path in std::iter::once(&self.ca_pem).chain(&self.identity_pem) {
            // Do not follow a mutable credential symlink into the data tree.
            if !path.is_absolute()
                || path.starts_with(root)
                || path.canonicalize()? != *path
                || !path.is_file()
            {
                return Err(invalid());
            }
        }
        Ok(domain)
    }

    pub fn request(
        &self,
        endpoint: &str,
        json: Option<Vec<u8>>,
        limit: u64,
    ) -> io::Result<Vec<u8>> {
        let url = Url::parse(endpoint).map_err(|_| invalid())?;
        let addr = std::net::SocketAddr::new(
            self.address,
            url.port_or_known_default().ok_or_else(invalid)?,
        );
        let mut builder = reqwest::blocking::Client::builder()
            .use_rustls_tls()
            .tls_built_in_root_certs(false)
            .min_tls_version(reqwest::tls::Version::TLS_1_2)
            .resolve(url.domain().ok_or_else(invalid)?, addr)
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .https_only(true)
            .timeout(Duration::from_millis(self.timeout_ms));
        let roots = reqwest::Certificate::from_pem_bundle(&read(&self.ca_pem, 262144)?)
            .map_err(|_| invalid())?;
        if roots.is_empty() {
            return Err(invalid());
        }
        for root in roots {
            builder = builder.add_root_certificate(root);
        }
        if let Some(path) = &self.identity_pem {
            let pem = Zeroizing::new(read(path, 65536)?);
            builder = builder.identity(reqwest::Identity::from_pem(&pem).map_err(|_| invalid())?);
        }
        let client = builder.build().map_err(|_| invalid())?;
        let req = match json {
            Some(data) => client
                .post(url)
                .header("Content-Type", "application/json")
                .body(data),
            None => client.get(url),
        };
        let response = req
            .header("Cache-Control", "no-store, no-cache")
            .send()
            .map_err(|_| io::Error::other("capture service TLS or transport failure"))?;
        if response.remote_addr() != Some(addr) {
            return Err(invalid());
        }
        bounded(response, limit)
    }
}

pub(super) fn bounded(response: Response, limit: u64) -> io::Result<Vec<u8>> {
    if response.status() != reqwest::StatusCode::OK
        || response.content_length().is_some_and(|n| n > limit)
    {
        return Err(invalid());
    }
    let mut data = Vec::new();
    response.take(limit + 1).read_to_end(&mut data)?;
    if data.len() as u64 > limit {
        return Err(invalid());
    }
    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn synthetic_addresses_and_downgrades_are_not_external() {
        for ip in [
            "::1",
            "127.3.2.1",
            "::ffff:127.0.0.1",
            "::127.0.0.1",
            "0.0.0.0",
            "fe80::1",
            "169.254.1.2",
        ] {
            assert!(!external(ip.parse().unwrap()));
        }
        for url in [
            "https://localhost./",
            "https://a.localhost",
            "https://[::1]/",
            "http://example.invalid",
            "https://user@example.invalid/",
            "https://127.1/",
        ] {
            assert!(service_name(url).is_err());
        }
    }
}
