//! A closed adapter owns one capture until its terminal event commits.
//! Only Git runs on the worker. The actor always makes the policy, lease,
//! cancellation and SQLite decisions from a fresh snapshot.
use std::{
    io::{Read, Write},
    path::{Path, PathBuf},
    thread::JoinHandle,
};

use super::{error, workflow, AdapterEvent, MissionEntities, MissionService};
use crate::mission::save_queue::{SaveStage, FALLBACK_AFTER};
use crate::{
    mission::artifacts::ArtifactStore,
    workspace::{capture, CapturedCandidate},
};
use term_contracts::mission::{types::*, MissionErrorCode, MissionRpcError};

// Only the daemon writes this record. Orphan uploads, timestamps and an exit
// code alone cannot identify a particular provider result or Git candidate.
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct PendingPatch {
    task_id: Id,
    exec_id: Id,
    token: u64,
    workspace_id: Option<Id>,
    allowed_paths: Vec<String>,
    candidate: Candidate,
    result: ArtifactRef,
}

// This is metadata only. A local fallback must never include provider text
// or allow a second document to displace an existing receipt.
const MAX_RECEIPT: u64 = 1024 * 1024;

fn read_receipt(path: &Path) -> std::io::Result<Option<String>> {
    let metadata = match path.symlink_metadata() {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    if !metadata.is_file()
        || metadata.len() > MAX_RECEIPT
        || !path
            .parent()
            .expect("receipt directory")
            .symlink_metadata()?
            .is_dir()
    {
        return Err(std::io::ErrorKind::InvalidData.into());
    }
    let mut text = String::new();
    std::fs::File::open(path)?
        .take(MAX_RECEIPT + 1)
        .read_to_string(&mut text)?;
    if text.len() as u64 > MAX_RECEIPT {
        return Err(std::io::ErrorKind::InvalidData.into());
    }
    Ok(Some(text))
}

fn save_receipt(path: &Path, document: &str) -> std::io::Result<()> {
    if document.len() as u64 > MAX_RECEIPT {
        return Err(std::io::ErrorKind::InvalidData.into());
    }
    let parent = path.parent().expect("mission pending directory");
    std::fs::create_dir_all(parent)?;
    if !parent.symlink_metadata()?.is_dir() {
        return Err(std::io::ErrorKind::InvalidData.into());
    }
    match read_receipt(path)? {
        Some(existing) if existing != document => {
            return Err(std::io::ErrorKind::AlreadyExists.into())
        }
        Some(_) => {} // A previous attempt may have failed at directory sync.
        None => {
            let mut temp = tempfile::NamedTempFile::new_in(parent)?;
            temp.write_all(document.as_bytes())?;
            temp.as_file().sync_all()?;
            temp.persist_noclobber(path).map_err(|e| e.error)?;
        }
    }
    #[cfg(unix)]
    std::fs::File::open(parent)?.sync_all()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retries_may_sync_the_same_receipt_but_never_replace_another() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pending").join("run.json");
        assert!(read_receipt(&path).unwrap().is_none());
        save_receipt(&path, "first").unwrap();
        save_receipt(&path, "first").unwrap();
        assert_eq!(
            save_receipt(&path, "second").unwrap_err().kind(),
            std::io::ErrorKind::AlreadyExists
        );
        assert_eq!(read_receipt(&path).unwrap().as_deref(), Some("first"));
    }
}

impl MissionService {
    pub(in crate::mission) fn restore_pending_patches(
        &self,
        snapshot: &MissionEntities,
    ) -> Result<bool, MissionRpcError> {
        if !matches!(
            snapshot.mission.state,
            MissionState::Running | MissionState::Paused | MissionState::Pausing
        ) {
            return Ok(false);
        }
        let mut attempted = false;
        for run in snapshot.runs.iter().filter(|r| {
            r.state == RunState::Running
                && r.dispatch_state == RunDispatchState::Acknowledged
                && r.result_ref.is_none()
                && r.ended_at.is_none()
                && !self.saves.retained(&r.id)
        }) {
            let Some(exec) = crate::mission::reconciliation::ended_exec(snapshot, run)
                .filter(|e| e.exit_code == Some(0))
            else {
                continue;
            };
            let (document, fallback) = match self
                .storage
                .pending_mission_patch(&run.id)
                .map_err(Self::store_error)?
            {
                Some(document) => (document, None),
                None => {
                    let path = self
                        .artifacts
                        .pending_patch_path(&snapshot.mission.id, &run.id);
                    match read_receipt(&path) {
                        Ok(Some(document)) => (document, Some(path)),
                        Ok(None) => continue,
                        Err(e) => {
                            tracing::warn!(run_id = %run.id, kind = ?e.kind(), "unreadable patch receipt");
                            continue;
                        }
                    }
                }
            };
            // An isolated write failure must not abort recovery of other
            // missions. Reload before generic recovery even on an ambiguous
            // commit error, so a successful save cannot be quarantined.
            attempted = true;
            match self.restore_patch(snapshot, run, exec, &document, fallback) {
                Ok(true) if self.saves.retained(&run.id) => tracing::info!(run_id = %run.id,
                    "retained pending patch for asynchronous publication"),
                Ok(true) => tracing::info!(run_id = %run.id,
                    "published retained patch after restart"),
                Ok(false) => tracing::warn!(run_id = %run.id,
                    "could not verify pending patch; leaving run for normal recovery"),
                Err(e) => tracing::warn!(run_id = %run.id, code = ?e.code,
                    "could not publish pending patch; leaving run for normal recovery"),
            }
        }
        Ok(attempted)
    }

    fn restore_patch(
        &self,
        snapshot: &MissionEntities,
        run: &Run,
        exec: &ExecRecord,
        document: &str,
        fallback: Option<PathBuf>,
    ) -> Result<bool, MissionRpcError> {
        let invalid = || error(MissionErrorCode::IntegrityFailed, "invalid pending patch");
        let saved: PendingPatch = serde_json::from_str(document).map_err(|_| invalid())?;
        let task = snapshot
            .tasks
            .iter()
            .find(|t| t.id == run.task_id)
            .ok_or_else(invalid)?;
        let ws = snapshot
            .workspaces
            .iter()
            .find(|ws| Some(&ws.id) == run.workspace_id.as_ref())
            .ok_or_else(invalid)?;
        let c = saved.candidate;
        if saved.token != run.fencing_token.get()
            || saved.exec_id != exec.id
            || saved.task_id != task.id
            || saved.workspace_id != run.workspace_id
            || task.state != TaskState::Running
            || !owns_workspace(snapshot, task, run, ws)
            || task.attempt_count != run.attempt
            || !super::writer(task.kind)
            || task.is_resolving_integration()
            || saved.allowed_paths != task.contract.allowed_paths
            || c.mission_id != snapshot.mission.id
            || c.revision != 0
            || c.supersedes_id.is_some()
            || c.source_run_ids.as_slice() != std::slice::from_ref(&run.id)
            || c.base_oid != ws.base_oid
            || snapshot
                .candidates
                .iter()
                .any(|other| other.id == c.id || other.source_run_ids.contains(&run.id))
            || !crate::workspace::git::retained_candidate_matches(
                Path::new(&ws.path),
                c.mission_id.as_str(),
                c.id.as_str(),
                &c.commit_oid,
                &c.tree_oid,
            )
        {
            return Ok(false);
        }
        let read = |reference: &ArtifactRef| {
            self.artifacts
                .read_mission_body(&c.mission_id, reference, 64 * 1024 * 1024)
                .map_err(|(code, message)| error(code, message))
        };
        let manifest: crate::workspace::Manifest =
            serde_json::from_slice(&read(&c.manifest_ref)?).map_err(|_| invalid())?;
        if manifest.base_oid != c.base_oid
            || manifest.entries.is_empty()
            || manifest.entries.iter().any(|entry| {
                !crate::workspace::capture::path_allowed(&entry.path, &saved.allowed_paths)
            })
        {
            return Ok(false);
        }
        if fallback.is_some() {
            let actual = crate::workspace::capture::manifest_for_commit(
                Path::new(&ws.path),
                &c.base_oid,
                &c.commit_oid,
            )
            .map_err(|_| invalid())?;
            if actual != manifest {
                return Ok(false);
            }
        }
        let AgentResult::Patch {
            report_ref,
            verification_claims,
        } = serde_json::from_slice(&read(&saved.result)?).map_err(|_| invalid())?
        else {
            return Ok(false);
        };
        let report_text = String::from_utf8(read(&report_ref)?).map_err(|_| invalid())?;
        let mut capture = PatchCapture {
            worker: None,
            result: Some(Ok(CapturedCandidate {
                candidate_id: c.id,
                mission_id: c.mission_id,
                base_oid: c.base_oid,
                commit_oid: c.commit_oid,
                tree_oid: c.tree_oid,
                manifest,
                source_run_ids: c.source_run_ids,
            })),
            scope: saved.allowed_paths,
            journaled: true,
            fallback,
            receipt_failures: 0,
            receipt_created_at: Some(c.created_at),
            files: PatchFiles {
                manifest: PendingArtifact::committed(c.manifest_ref),
                report: PendingArtifact::committed(report_ref),
                result: PendingArtifact::committed(saved.result),
            },
        };
        // Re-enter the ordinary lease, cancellation and revision checks.
        // No adapter start, new Git capture or new result upload is needed.
        let event = AdapterEvent::Result {
            run_id: run.id.clone(),
            fencing_token: saved.token,
            result: ProviderResult::Patch {
                report_text,
                verification_claims,
            },
        };
        match self.apply_adapter_event_outcome(
            &snapshot.mission.id,
            &event,
            Some(ws),
            Some(&mut capture),
        ) {
            Err(e)
                if matches!(
                    e.code,
                    MissionErrorCode::StorageUnavailable | MissionErrorCode::RevisionConflict
                ) =>
            {
                // A persistent database outage must not turn a verified
                // receipt into Unknown and delete it on the next transition.
                self.saves
                    .postpone(&snapshot.mission.id, &run.id, e.code, capture.save_stage());
                self.saves.retain(crate::mission::actor::PendingCompletion {
                    mission_id: snapshot.mission.id.clone(),
                    workspace: ws.clone(),
                    event,
                    capture,
                });
                Ok(true)
            }
            Ok(outcome) => {
                if let Some(update) = &outcome.run_evidence {
                    self.record_run_evidence(update);
                }
                Ok(outcome.terminal)
            }
            Err(e) => Err(e),
        }
    }
}

fn owns_workspace(snapshot: &MissionEntities, task: &Task, run: &Run, ws: &Workspace) -> bool {
    task.active_run_id.as_ref() == Some(&run.id)
        && run.workspace_id.as_ref() == Some(&ws.id)
        && ws.mission_id == snapshot.mission.id
        && ws.owned_by_daemon
        && ws.state == WorkspaceState::Busy
        && ws.writer_run_id.as_ref() == Some(&run.id)
        && ws.lease_token == run.fencing_token
        && snapshot.workspaces.contains(ws)
}

// Uploads commit separately from the fenced run transition. Keep their IDs
// across a lost revision or an unavailable writer, including partial saves.
// A live capture belongs to one run and never outlives its terminal event.
#[derive(Default)]
pub(super) struct PatchFiles {
    pub manifest: PendingArtifact,
    pub report: PendingArtifact,
    pub result: PendingArtifact,
}

#[derive(Default)]
pub(super) struct PendingArtifact {
    reference: Option<ArtifactRef>,
    upload: Option<workflow::ArtifactUpload>,
}

impl PendingArtifact {
    fn committed(reference: ArtifactRef) -> Self {
        Self {
            reference: Some(reference),
            upload: None,
        }
    }

    pub(super) fn store(
        &mut self,
        store: &ArtifactStore,
        mission: &Id,
        media_type: &str,
        bytes: &[u8],
    ) -> Result<ArtifactRef, MissionRpcError> {
        if let Some(reference) = &self.reference {
            let stored = store
                .read_mission_body(mission, reference, bytes.len())
                .map_err(|(code, message)| error(code, message))?;
            if reference.media_type != media_type || stored.as_slice() != bytes {
                return Err(error(
                    MissionErrorCode::IntegrityFailed,
                    "pending patch artifact changed before publication",
                ));
            }
            return Ok(reference.clone());
        }
        let reference = match workflow::resume_artifact(
            store,
            mission,
            media_type,
            bytes,
            None,
            &mut self.upload,
        ) {
            // The one-hour sweeper may have removed an incomplete upload
            // during a long outage. Only this unpublished file needs a new ID.
            Err(e) if e.code == MissionErrorCode::NotFound && self.upload.is_some() => {
                self.upload = None;
                return Err(error(
                    MissionErrorCode::StorageUnavailable,
                    "pending upload expired",
                ));
            }
            other => other?,
        };
        self.reference = Some(reference.clone());
        Ok(reference)
    }
}

#[derive(Default)]
pub(in crate::mission) struct PatchCapture {
    worker: Option<JoinHandle<Result<CapturedCandidate, String>>>,
    result: Option<Result<CapturedCandidate, String>>,
    scope: Vec<String>,
    journaled: bool,
    fallback: Option<PathBuf>,
    receipt_failures: u32,
    receipt_created_at: Option<Timestamp>,
    pub(super) files: PatchFiles,
}

impl PatchCapture {
    pub(super) fn published(&mut self) {
        if let Some(path) = self.fallback.take() {
            if let Err(e) = std::fs::remove_file(path) {
                tracing::warn!(kind = ?e.kind(), "could not remove resolved patch receipt");
            }
        }
    }

    pub(in crate::mission) fn journaled(&self) -> bool {
        self.journaled
    }

    pub(in crate::mission) fn save_stage(&self) -> SaveStage {
        if self.fallback.is_some() {
            SaveStage::FileReceipt
        } else if self.journaled {
            SaveStage::DatabaseReceipt
        } else if self.receipt_failures > 0 {
            SaveStage::Receipt
        } else if [&self.files.manifest, &self.files.report, &self.files.result]
            .iter()
            .any(|file| {
                file.upload
                    .as_ref()
                    .is_some_and(workflow::ArtifactUpload::using_local_write)
            })
        {
            SaveStage::LocalUpload
        } else {
            SaveStage::Pending
        }
    }

    pub(in crate::mission) fn started(&self) -> bool {
        self.worker.is_some() || self.result.is_some()
    }

    pub(in crate::mission) fn busy(&self) -> bool {
        self.worker
            .as_ref()
            .is_some_and(|worker| !worker.is_finished())
    }

    // Only shutdown may wait for a worker that is still running.
    pub(in crate::mission) fn collect(&mut self) {
        if let Some(worker) = self.worker.take() {
            self.result = Some(
                worker
                    .join()
                    .unwrap_or_else(|_| Err("patch capture worker stopped unexpectedly".into())),
            );
        }
    }

    pub(in crate::mission) fn candidate(&self) -> Option<&CapturedCandidate> {
        self.result.as_ref()?.as_ref().ok()
    }

    pub(super) fn remember(
        &mut self,
        service: &MissionService,
        snapshot: &MissionEntities,
        run: &Run,
        candidate: &Candidate,
        result: &ArtifactRef,
    ) -> Result<(), MissionRpcError> {
        if self
            .candidate()
            .is_none_or(|patch| patch.candidate_id != candidate.id)
        {
            return Err(error(
                MissionErrorCode::IntegrityFailed,
                "patch identity changed",
            ));
        }
        if self.journaled {
            return Ok(());
        }
        let Some(exec) = crate::mission::reconciliation::ended_exec(snapshot, run)
            .filter(|e| e.exit_code == Some(0))
        else {
            return Ok(());
        };
        let mut candidate = candidate.clone();
        // The actor rebuilds the projection on every pass. Keep the same
        // receipt bytes even when the proposed publication time changes.
        let created_at = self.receipt_created_at.get_or_insert(candidate.created_at);
        candidate.created_at = created_at.clone();
        let receipt = PendingPatch {
            task_id: run.task_id.clone(),
            exec_id: exec.id.clone(),
            token: run.fencing_token.get(),
            workspace_id: run.workspace_id.clone(),
            allowed_paths: self.scope.clone(),
            candidate,
            result: result.clone(),
        };
        let document = serde_json::to_string(&receipt)
            .map_err(|e| error(MissionErrorCode::Internal, e.to_string()))?;
        if let Err(e) = service
            .storage
            .remember_mission_patch(run.id.clone(), receipt.token, document.clone())
            .map_err(MissionService::store_error)
        {
            if e.code != MissionErrorCode::StorageUnavailable {
                return Err(e);
            }
            self.receipt_failures = self.receipt_failures.saturating_add(1);
            if self.receipt_failures < FALLBACK_AFTER {
                return Err(e);
            }
            let path = service
                .artifacts
                .pending_patch_path(&snapshot.mission.id, &run.id);
            save_receipt(&path, &document).map_err(|failure| {
                tracing::warn!(run_id = %run.id, kind = ?failure.kind(), "patch receipt fallback failed");
                e
            })?;
            tracing::warn!(run_id = %run.id, "saved patch receipt outside the unavailable database");
            self.fallback = Some(path);
        }
        self.journaled = true;
        Ok(())
    }

    pub(super) fn prepare(
        &mut self,
        snapshot: &MissionEntities,
        task: &Task,
        run: &Run,
        workspace: &Workspace,
    ) -> Result<Option<(&CapturedCandidate, &mut PatchFiles)>, MissionRpcError> {
        if !owns_workspace(snapshot, task, run, workspace) {
            return Err(error(
                MissionErrorCode::PolicyDenied,
                "patch capture lost its workspace lease",
            ));
        }
        if !self.started() {
            let workspace = workspace.clone();
            let id = run.id.clone();
            let paths = task.contract.allowed_paths.clone();
            let worker = std::thread::Builder::new()
                .name("mission-patch-capture".into())
                .spawn(move || {
                    capture(
                        Path::new(&workspace.path),
                        &workspace.mission_id,
                        vec![id],
                        &paths,
                        &workspace.base_oid,
                    )
                    .map_err(|err| err.to_string())
                })
                .map_err(|err| {
                    error(
                        MissionErrorCode::StorageUnavailable,
                        format!("cannot start patch capture: {err}"),
                    )
                })?;
            self.worker = Some(worker);
            self.scope.clone_from(&task.contract.allowed_paths);
            return Ok(None);
        }
        match &self.result {
            None => Ok(None),
            Some(Err(message)) => Err(error(MissionErrorCode::ResultInvalid, message.clone())),
            Some(Ok(candidate))
                if candidate.mission_id == snapshot.mission.id
                    && candidate.source_run_ids.as_slice() == std::slice::from_ref(&run.id)
                    && candidate.base_oid == workspace.base_oid
                    && self.scope == task.contract.allowed_paths =>
            {
                Ok(Some((candidate, &mut self.files)))
            }
            Some(Ok(_)) => Err(error(
                MissionErrorCode::PolicyDenied,
                "patch assignment changed during capture",
            )),
        }
    }
}
