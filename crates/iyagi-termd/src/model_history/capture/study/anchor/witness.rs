//! Each independent witness appends the same checkpoint, with its own
//! signature. The verifier reads signed logs outside the daemon's restore set.
use super::*;
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::PathBuf;

const DOMAIN: &[u8] = b"iyagi/generation-ledger/v1\0";
const MAX_LOG: u64 = 4 * 1024 * 1024;
const MAX_ENTRIES: usize = 256;
type Hash = [u8; 32];

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Pins {
    version: u32,
    witnesses: Vec<Witness>,
    prover: Option<freshness::Prover>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Witness {
    ledger: Option<PathBuf>,
    endpoint: Option<String>,
    tls: Option<transport::Tls>,
    public_key: Hash,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    version: u32,
    previous: Hash,
    issuer: Hash,
    registry: Certified,
    revoke: Vec<Hash>,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Receipt {
    entry: Entry,
    signature: Signature,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Verifiers {
    pub witnesses: [Hash; 3],
    pub prover: Hash,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub feed: Option<Hash>,
}

#[derive(Debug, Serialize)]
pub struct Generation {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rollout_issued_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rollout: Option<rollout::Rollout>,
    pub verifiers: Option<Verifiers>,
    pub generation: u64,
    pub checkpoint: Hash,
    pub registry_sha256: Hash,
    pub authority_sha256: Hash,
    pub source_key_sha256: Hash,
    pub collector_keys_sha256: Hash,
    pub revoked: Vec<Hash>,
}

#[derive(Debug, Serialize)]
pub struct Consensus {
    pub witnesses: Vec<Hash>,
    pub agreeing: usize,
    pub remote: bool,
    pub prover_id: Option<Hash>,
    #[serde(skip)]
    pub(crate) prover: Option<freshness::Prover>,
    pub history: Vec<Generation>,
    #[serde(skip)]
    pub(crate) snapshot: Hash,
    #[serde(skip)]
    pub(crate) files: Hash,
}

#[derive(Default)]
struct Chain {
    history: Vec<Generation>,
    last: Option<Registry>,
    issuers: BTreeSet<Hash>,
    sources: BTreeSet<Hash>,
    revoked: BTreeSet<Hash>,
    collectors: BTreeSet<Hash>,
    retired: BTreeSet<Hash>,
    verifier_ids: BTreeSet<Hash>,
}

fn conflict() -> io::Error {
    io::Error::other("generation ledger rollback, fork or inconsistent witnesses")
}

fn commitment(entry: &Entry) -> io::Result<Vec<u8>> {
    let mut data = DOMAIN.to_vec();
    serde_json::to_writer(&mut data, entry)?;
    Ok(data)
}

impl Chain {
    fn head(&self) -> Hash {
        self.history.last().map_or([0; 32], |v| v.checkpoint)
    }

    fn push(&mut self, receipt: Receipt, key: &PublicKey) -> io::Result<()> {
        let e = receipt.entry;
        if self.history.len() >= MAX_ENTRIES
            || e.version != 1
            || e.previous != self.head()
            || e.revoke.windows(2).any(|w| w[0] >= w[1])
        {
            return Err(conflict());
        }
        let data = commitment(&e)?;
        key.verify(&data, &receipt.signature)
            .map_err(|_| invalid())?;
        let issuer = PublicKey::from_bytes(&e.issuer).map_err(|_| invalid())?;
        let bytes = serde_json::to_vec(&e.registry)?;
        let r = authenticate(&bytes, &issuer)?;
        let seal = r.seal.as_ref().ok_or_else(invalid)?;
        let id = fingerprint(&issuer);
        let source = Hash::from(Sha256::digest(seal.source_public_key));
        if seal.issued_at_ms > now()? {
            return Err(invalid());
        }
        if let (Some(prev), Some(last)) = (&self.last, self.history.last()) {
            if prev.generation.checked_add(1) != Some(r.generation)
                || !successor(prev, &r)
                || (last.authority_sha256 != id && self.issuers.contains(&id))
                || (last.source_key_sha256 != source && self.sources.contains(&source))
                || self.revoked.contains(&id)
                || self.revoked.contains(&source)
            {
                return Err(conflict());
            }
        }
        let old = self.history.last().and_then(|g| g.verifiers);
        if let Some(prev) = old {
            let next = seal.verifiers.ok_or_else(conflict)?;
            let removed: Vec<_> = prev
                .witnesses
                .into_iter()
                .filter(|v| !next.witnesses.contains(v))
                .collect();
            if removed.len() > 1 {
                return Err(conflict());
            }
            self.retired.extend(removed);
            if let Some(old_feed) = prev.feed {
                if next.feed.is_none() {
                    return Err(conflict());
                }
                if next.feed != prev.feed {
                    self.retired.insert(old_feed);
                }
            }
            if prev.prover != next.prover {
                self.retired.insert(prev.prover);
            }
        }
        if let Some(set) = seal.verifiers {
            let members: BTreeSet<_> = set
                .witnesses
                .into_iter()
                .chain([set.prover])
                .chain(set.feed)
                .collect();
            if members.len() != 4 + usize::from(set.feed.is_some())
                || members.contains(&[0; 32])
                || !members.is_disjoint(&self.retired)
            {
                return Err(conflict());
            }
            self.verifier_ids.extend(members);
        }
        self.issuers.insert(id);
        self.sources.insert(source);
        self.collectors.extend(r.keys.iter().map(|k| k.key_id));
        if !self.issuers.is_disjoint(&self.sources)
            || !self.issuers.is_disjoint(&self.collectors)
            || !self.sources.is_disjoint(&self.collectors)
            || self.used(fingerprint(key))
            || self.verifier_ids.iter().any(|&v| self.used(v))
        {
            return Err(invalid());
        }
        for old in &e.revoke {
            if !(self.issuers.contains(old) || self.sources.contains(old))
                || !self.revoked.insert(*old)
            {
                return Err(invalid());
            }
        }
        rollout::transition(&self.history, seal.rollout, &self.revoked)?;
        self.history.push(Generation {
            rollout_issued_ms: seal.rollout.map(|_| seal.issued_at_ms),
            rollout: seal.rollout,
            verifiers: seal.verifiers,
            generation: r.generation,
            checkpoint: Sha256::digest(data).into(),
            registry_sha256: Sha256::digest(bytes).into(),
            authority_sha256: id,
            source_key_sha256: source,
            collector_keys_sha256: Sha256::digest(serde_json::to_vec(&r.keys)?).into(),
            revoked: e.revoke,
        });
        self.last = Some(r);
        Ok(())
    }

    fn used(&self, id: Hash) -> bool {
        self.issuers.contains(&id) || self.sources.contains(&id) || self.collectors.contains(&id)
    }

    fn parse(data: &[u8], key: &PublicKey) -> io::Result<Self> {
        let mut chain = Self::default();
        if !data.is_empty() {
            let rows = data.strip_suffix(b"\n").ok_or_else(invalid)?;
            for row in rows.split(|v| *v == b'\n') {
                let receipt: Receipt = serde_json::from_slice(row).map_err(|_| invalid())?;
                if serde_json::to_vec(&receipt)? != row {
                    return Err(invalid());
                }
                chain.push(receipt, key)?;
            }
        }
        Ok(chain)
    }
}

fn contents(file: &File) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    file.take(MAX_LOG + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_LOG {
        return Err(invalid());
    }
    Ok(bytes)
}

/// Explicit compare-and-append. Only the witness process receives its seed.
/// Identical retry is safe after a lost reply. No history is auto-truncated.
pub fn witness_registry(
    ledger: &Path,
    registry: &Path,
    authority: &Path,
    witness_seed: &Path,
    previous: Hash,
    mut revoke: Vec<Hash>,
) -> io::Result<Hash> {
    let signer = SecretKey::from_bytes(&*key_bytes(witness_seed)?);
    let issuer = *key_bytes(authority)?;
    let raw = read(registry, 65536)?;
    let signed: Certified = serde_json::from_slice(&raw).map_err(|_| invalid())?;
    if serde_json::to_vec(&signed)? != raw {
        return Err(invalid());
    }
    revoke.sort_unstable();
    let entry = Entry {
        version: 1,
        previous,
        issuer,
        registry: signed,
        revoke,
    };
    let message = commitment(&entry)?;
    let receipt = Receipt {
        signature: signer.sign(&message),
        entry,
    };
    let mut file = OpenOptions::new()
        .create(previous == [0; 32])
        .append(true)
        .read(true)
        .open(ledger)?;
    file.lock()?;
    let data = contents(&file)?;
    let mut chain = Chain::parse(&data, &signer.public())?;
    let checkpoint = Hash::from(Sha256::digest(message));
    if !chain.history.is_empty() && checkpoint == chain.head() {
        return Ok(checkpoint);
    }
    let mut line = serde_json::to_vec(&receipt)?;
    chain.push(receipt, &signer.public())?;
    line.push(b'\n');
    if (data.len() + line.len()) as u64 > MAX_LOG {
        return Err(invalid());
    }
    file.write_all(&line)?;
    file.sync_all()?;
    Ok(checkpoint)
}

fn external(root: &Path, path: &Path) -> io::Result<PathBuf> {
    let real = path.canonicalize()?;
    if !path.is_absolute() || real.starts_with(root) || !real.is_file() {
        return Err(io::Error::other(
            "witness file must be outside daemon data directory",
        ));
    }
    Ok(real)
}

struct View {
    seen: u8,
    remote: bool,
    witnesses: Vec<Hash>,
    chain: Chain,
    agreeing: usize,
    digest: Hash,
    files: Hash,
    prover: Option<freshness::Prover>,
    _locks: Vec<File>,
}

struct Files {
    remote: bool,
    pins: Pins,
    config: Hash,
    digest: Hash,
    logs: Vec<Option<Vec<u8>>>,
    locks: Vec<File>,
}

fn files(root: &Path, pins: &Path, synthetic: bool) -> io::Result<Files> {
    let root = root.canonicalize()?;
    let raw = read(&external(&root, pins)?, 8192)?;
    let pins: Pins = serde_json::from_slice(&raw).map_err(|_| invalid())?;
    if !matches!(pins.witnesses.len(), 2 | 3) {
        return Err(invalid());
    }
    let config = Hash::from(Sha256::digest(raw));
    let mut h = Sha256::new();
    h.update(config);
    let mut locks = Vec::new();
    let mut logs = Vec::new();
    let remote = if pins.version == 3 {
        let prover = pins.prover.as_ref().ok_or_else(invalid)?;
        let mut addresses = BTreeSet::new();
        let mut names = BTreeSet::new();
        let mut services = Vec::new();
        let diagnostic = synthetic
            && prover
                .tls
                .as_ref()
                .is_some_and(|t| t.address.to_canonical().is_loopback());
        for w in &pins.witnesses {
            if w.ledger.is_some() {
                return Err(invalid());
            }
            services.push((
                w.endpoint.as_deref().ok_or_else(invalid)?,
                w.tls.as_ref().ok_or_else(invalid)?,
            ));
        }
        if services.len() != 3 {
            return Err(invalid());
        }
        for &(endpoint, tls) in services.iter().chain(std::iter::once(&(
            prover.endpoint.as_str(),
            prover.tls.as_ref().ok_or_else(invalid)?,
        ))) {
            let domain = tls.validate(&root, endpoint)?;
            if !names.insert(domain)
                || if diagnostic {
                    !tls.address.to_canonical().is_loopback()
                } else {
                    !addresses.insert(tls.address.to_canonical())
                        || !transport::external(tls.address)
                }
            {
                return Err(invalid());
            }
        }
        // One deadline per operator, in parallel, outside the admission lock
        // and outside any enclosing Tokio runtime.
        logs = std::thread::scope(|scope| {
            let workers: Vec<_> = services
                .into_iter()
                .map(|(url, tls)| {
                    std::thread::Builder::new()
                        .spawn_scoped(scope, move || tls.request(url, None, MAX_LOG))
                })
                .collect();
            workers
                .into_iter()
                .map(|w| w.ok()?.join().ok()?.ok())
                .collect()
        });
        !diagnostic
    } else {
        if pins.prover.as_ref().is_some_and(|p| p.tls.is_some()) {
            return Err(invalid());
        }
        for w in &pins.witnesses {
            if w.tls.is_some() || w.endpoint.is_some() {
                return Err(invalid());
            }
            let path = w.ledger.as_ref().ok_or_else(invalid)?;
            let read = || -> io::Result<(File, Vec<u8>)> {
                let f = File::open(external(&root, path)?)?;
                f.try_lock_shared().map_err(io::Error::from)?;
                let bytes = contents(&f)?;
                Ok((f, bytes))
            };
            logs.push(read().ok().map(|(f, bytes)| {
                locks.push(f);
                bytes
            }));
        }
        false
    };
    for data in &logs {
        match data {
            Some(bytes) => {
                h.update([1]);
                h.update(Sha256::digest(bytes));
            }
            None => h.update([0]),
        }
    }
    Ok(Files {
        remote,
        pins,
        config,
        digest: h.finalize().into(),
        logs,
        locks,
    })
}

fn snapshot(files: Files) -> io::Result<View> {
    let Files {
        remote,
        pins,
        config,
        digest,
        logs,
        locks,
    } = files;
    match (pins.version, pins.witnesses.len(), &pins.prover) {
        (1, 2, None) => {}
        (2 | 3, 3, Some(p)) => p.validate()?,
        _ => return Err(invalid()),
    }
    let mut witnesses = Vec::new();
    let mut chains = Vec::new();
    let mut observed = Vec::new();
    for (w, data) in pins.witnesses.iter().zip(logs) {
        let key = PublicKey::from_bytes(&w.public_key).map_err(|_| invalid())?;
        let id = fingerprint(&key);
        if witnesses.contains(&id) {
            return Err(invalid());
        }
        witnesses.push(id);
        if let Some(chain) = data
            .and_then(|bytes| Chain::parse(&bytes, &key).ok())
            .filter(|v| !v.history.is_empty())
        {
            observed.push((witnesses.len() - 1, chain.head()));
            chains.push(chain);
        }
    }
    // A stale prefix or an unavailable signer can be tolerated. A signed
    // divergent branch, or a lone newer revocation, cannot be outvoted.
    chains.sort_by_key(|c| c.history.len());
    let chain = chains.pop().ok_or_else(conflict)?;
    let mut agreeing = 1;
    for c in chains {
        if !chain.history.iter().any(|g| g.checkpoint == c.head()) {
            return Err(conflict());
        }
        agreeing += usize::from(c.head() == chain.head());
    }
    match (
        chain.history.last().and_then(|g| g.verifiers),
        pins.prover.as_ref(),
    ) {
        (Some(v), Some(p)) if v.prover == p.id() && v.witnesses.as_slice() == witnesses => {}
        (None, None) => {}
        _ => return Err(conflict()),
    }
    if agreeing < 2
        || witnesses.iter().any(|&id| chain.used(id))
        || pins
            .prover
            .as_ref()
            .is_some_and(|p| chain.used(p.id()) || witnesses.contains(&p.id()))
    {
        return Err(conflict());
    }
    let mut h = Sha256::new();
    h.update(config);
    h.update(chain.head());
    let seen = observed
        .into_iter()
        .filter(|(_, head)| *head == chain.head())
        .fold(0u8, |v, (i, _)| v | (1 << i));
    Ok(View {
        seen,
        remote,
        witnesses,
        chain,
        agreeing,
        digest: h.finalize().into(),
        files: digest,
        prover: pins.prover,
        _locks: locks,
    })
}

// None is a transient transport outage. A signed conflicting view or
// changed trust configuration requires a fresh operator validation.
pub(crate) fn matches(
    root: &Path,
    pins: &Path,
    expected: Hash,
    verified: &mut Hash,
    synthetic: bool,
) -> Option<bool> {
    let Ok(current) = files(root, pins, synthetic) else {
        return Some(false);
    };
    if current.digest == *verified {
        return Some(true);
    }
    if current.remote && current.logs.iter().flatten().count() < 2 {
        return None;
    }
    let Ok(view) = snapshot(current) else {
        return Some(false);
    };
    if view.digest != expected {
        return Some(false);
    }
    *verified = view.files;
    Some(true)
}
pub(super) fn confirm(
    root: &Path,
    pins: &Path,
    r: &Registry,
    bytes: &[u8],
    issuer: &PublicKey,
) -> io::Result<Consensus> {
    let view = snapshot(files(root, pins, r.source == CaptureSource::Synthetic)?)?;
    let a = view.chain;
    let witnesses = view.witnesses;
    let last = a.history.last().ok_or_else(conflict)?;
    let active = a.last.as_ref().ok_or_else(conflict)?;
    if active.study != r.study || active.source != r.source {
        return Err(conflict());
    }
    advance(root, active, None, Some((&a.history, &witnesses)))?;
    if last.registry_sha256 != Hash::from(Sha256::digest(bytes))
        || last.authority_sha256 != fingerprint(issuer)
        || a.revoked.contains(&last.authority_sha256)
        || a.revoked.contains(&last.source_key_sha256)
    {
        return Err(conflict());
    }
    Ok(Consensus {
        remote: view.remote,
        witnesses,
        agreeing: view.agreeing,
        prover_id: view.prover.as_ref().map(|p| p.id()),
        prover: view.prover,
        history: a.history,
        snapshot: view.digest,
        files: view.files,
    })
}

pub(in crate::model_history::capture::study) fn observed_head(
    root: &Path,
    pins: &Path,
    source: CaptureSource,
) -> io::Result<(freshness::Subject, u8)> {
    let view = snapshot(files(root, pins, source == CaptureSource::Synthetic)?)?;
    let r = view.chain.last.as_ref().ok_or_else(invalid)?;
    if r.source != source || (source == CaptureSource::Operational && !view.remote) {
        return Err(invalid());
    }
    advance(root, r, None, Some((&view.chain.history, &view.witnesses)))?;
    Ok((
        freshness::Subject {
            study: r.study,
            source,
            generation: r.generation,
            checkpoint: view.chain.head(),
            witnesses: view.witnesses,
        },
        view.seen,
    ))
}
/// Run on the replacement witness, with an out-of-band checkpoint. The
/// recovering identity never contributes to its own recovery quorum.
pub fn recover_witness(
    root: &Path,
    pins: &Path,
    witness_seed: &Path,
    source: CaptureSource,
    expected: Hash,
    output: &Path,
) -> io::Result<()> {
    let signer = SecretKey::from_bytes(&*key_bytes(witness_seed)?);
    let input = files(root, pins, source == CaptureSource::Synthetic)?;
    let index = input
        .pins
        .witnesses
        .iter()
        .position(|w| w.public_key == *signer.public().as_bytes())
        .ok_or_else(conflict)?;
    let peer = input
        .logs
        .iter()
        .zip(&input.pins.witnesses)
        .enumerate()
        .find_map(|(i, (data, w))| {
            if i == index {
                return None;
            }
            let bytes = data.as_ref()?;
            let key = PublicKey::from_bytes(&w.public_key).ok()?;
            (Chain::parse(bytes, &key).ok()?.head() == expected).then(|| bytes.clone())
        })
        .ok_or_else(conflict)?;
    let view = snapshot(input)?;
    let chain = &view.chain;
    let active = chain.last.as_ref().ok_or_else(conflict)?;
    let head = chain.history.last().ok_or_else(conflict)?;
    if view.witnesses.len() != 3
        || (view.seen & !(1 << index)).count_ones() != 2
        || active.source != source
        || expected != chain.head()
        || (source == CaptureSource::Operational
            && (!view.remote
                || head.verifiers.and_then(|v| v.feed).is_none()
                || head
                    .rollout
                    .is_none_or(|r| r.action != rollout::Action::Hold)
                || active
                    .seal
                    .as_ref()
                    .is_none_or(|seal| seal.expires_at_ms <= now().unwrap_or(u64::MAX))))
        || chain.revoked.contains(&head.authority_sha256)
        || chain.revoked.contains(&head.source_key_sha256)
    {
        return Err(conflict());
    }
    let mut restored = Vec::with_capacity(peer.len());
    for row in peer
        .strip_suffix(b"\n")
        .ok_or_else(invalid)?
        .split(|&b| b == b'\n')
    {
        let mut receipt: Receipt = serde_json::from_slice(row)?;
        receipt.signature = signer.sign(&commitment(&receipt.entry)?);
        serde_json::to_writer(&mut restored, &receipt)?;
        restored.push(b'\n');
    }
    if restored.len() as u64 > MAX_LOG
        || Chain::parse(&restored, &signer.public())?.head() != expected
    {
        return Err(conflict());
    }
    advance(root, active, None, Some((&chain.history, &view.witnesses)))?;
    persist(output, &restored)?;
    #[cfg(unix)]
    File::open(
        output
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new(".")),
    )?
    .sync_all()?;
    Ok(())
}
