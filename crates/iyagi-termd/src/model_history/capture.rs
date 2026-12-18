//! Offline exchange only. Never open a ledger or contact an endpoint on import.
use super::*;
use std::io::Write;
use term_core::reservation::{ReplayReport, ANALYSIS_VERSION};
use term_core::AdmissionRequest;

use super::contributors::{Attribution, MissionTrace};
const FORMAT: u32 = 5;
pub mod study;

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize, Deserialize, clap::ValueEnum)]
#[serde(rename_all = "snake_case")]
pub enum CaptureSource {
    Operational,
    Synthetic,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Payload {
    version: u32,
    source: CaptureSource,
    history: ModelHistory,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    analysis_version: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    mission: Option<MissionTrace>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    payload: Payload,
    sha256: [u8; 32],
}

pub struct ImportedCapture(Envelope);

#[derive(Debug, Serialize)]
pub struct Provenance {
    pub declared_source: CaptureSource,
    pub synthetic: bool,
    pub domain: &'static str,
    pub payload_sha256: [u8; 32],
    pub analysis_version: u32,
    pub recorded_analysis_version: Option<u32>,
    pub quality_policy: &'static str,
    pub offline_only: bool,
    pub memory_bytes: u64,
    pub cpu_slots: u32,
    pub concurrency: usize,
}

#[derive(Debug, Serialize)]
pub struct CaptureReport {
    pub version: u32,
    pub source: CaptureSource,
    pub provenance: Provenance,
    pub mission: Option<Attribution>,
    pub replay: ReplayReport,
}

pub(super) fn invalid() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "invalid, unredacted or unsupported model capture",
    )
}

impl Payload {
    fn checksum(&self) -> io::Result<[u8; 32]> {
        Ok(Sha256::digest(serde_json::to_vec(self)?).into())
    }
}

pub fn export_capture(root: &Path, output: &Path, source: CaptureSource) -> io::Result<()> {
    let history = Journal::read(root)?
        .1
        .and_then(|h| h.deidentified())
        .ok_or_else(invalid)?;
    write(output, source, history, None)
}

/// Export only the explicitly requested mission. HTTP and mission aliases
/// have different scopes and must never be joined by numerical equality.
pub fn export_mission_capture(
    database: &Path,
    mission_id: &term_contracts::mission::types::Id,
    output: &Path,
    source: CaptureSource,
) -> io::Result<()> {
    let mission = super::contributors::read(database, mission_id)?;
    write(output, source, ModelHistory::default(), Some(mission))
}

fn write(
    output: &Path,
    source: CaptureSource,
    history: ModelHistory,
    mission: Option<MissionTrace>,
) -> io::Result<()> {
    let payload = Payload {
        version: FORMAT,
        source,
        history,
        analysis_version: Some(ANALYSIS_VERSION),
        mission,
    };
    let bytes = serde_json::to_vec(&Envelope {
        sha256: payload.checksum()?,
        payload,
    })?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err(invalid());
    }
    persist(output, &bytes)
}

fn persist(output: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = output
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
    temp.write_all(bytes)?;
    temp.as_file().sync_all()?;
    temp.persist_noclobber(output).map_err(|e| e.error)?;
    Ok(())
}

pub fn import_capture(input: &Path) -> io::Result<ImportedCapture> {
    let mut bytes = Vec::new();
    std::fs::File::open(input)?
        .take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err(invalid());
    }
    validate(serde_json::from_slice(&bytes).map_err(|_| invalid())?)
}

fn validate(Envelope { payload, sha256 }: Envelope) -> io::Result<ImportedCapture> {
    let supported = match payload.version {
        1 => {
            payload.analysis_version.is_none()
                && payload.mission.is_none()
                && !payload.history.has_timed_attempts()
        }
        2 => {
            payload.analysis_version == Some(1)
                && payload
                    .mission
                    .as_ref()
                    .is_none_or(|m| m.results.iter().all(|r| r.coverage.is_empty()))
        }
        3 | 4 | FORMAT => {
            payload.analysis_version == Some(payload.version - 1)
                && payload.mission.as_ref().is_none_or(|m| {
                    m.results
                        .iter()
                        .all(|r| r.coverage.len() == r.contributors.len())
                })
        }
        _ => false,
    };
    if !supported
        || (payload.version < FORMAT && payload.history.has_session_tags())
        || (payload.version < 3 && payload.history.has_propensity_data())
        || payload.checksum()? != sha256
    {
        return Err(invalid());
    }
    // Checksums detect damage, not provenance. Reject even a checksummed
    // journal with stable identifiers or a surviving proposal join key.
    let canonical = if let Some(mission) = &payload.mission {
        if !mission.valid() {
            return Err(invalid());
        }
        ModelHistory::default()
    } else {
        payload.history.deidentified().ok_or_else(invalid)?
    };
    if serde_json::to_vec(&canonical)? != serde_json::to_vec(&payload.history)? {
        return Err(invalid());
    }
    Ok(ImportedCapture(Envelope { payload, sha256 }))
}

impl ImportedCapture {
    pub fn replay(
        &self,
        budget: AdmissionRequest,
        concurrency: usize,
    ) -> io::Result<CaptureReport> {
        let payload = &self.0.payload;
        if budget.cpu_slots == 0 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "--cpu-slots must be greater than zero",
            ));
        }
        if concurrency == 0 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "--concurrency must be greater than zero",
            ));
        }
        let mission = payload.mission.clone().map(MissionTrace::attribution);
        let replay = if mission.is_some() {
            ReplayReport::default()
        } else {
            payload
                .history
                .replay(budget, concurrency)
                .ok_or_else(invalid)?
        };
        Ok(CaptureReport {
            version: payload.version,
            source: payload.source,
            provenance: Provenance {
                declared_source: payload.source,
                synthetic: payload.source == CaptureSource::Synthetic,
                domain: if mission.is_some() { "mission" } else { "http" },
                payload_sha256: self.0.sha256,
                analysis_version: replay.analysis.version,
                recorded_analysis_version: payload.analysis_version,
                quality_policy: term_core::reservation::QUALITY_POLICY,
                offline_only: true,
                memory_bytes: budget.reservation_bytes,
                cpu_slots: budget.cpu_slots,
                concurrency,
            },
            mission,
            replay,
        })
    }
}
