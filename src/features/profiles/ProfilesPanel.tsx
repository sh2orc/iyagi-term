/**
 * 프로필 설정 섹션 (I11): 프로필 목록/편집/삭제/신규 + JSON 내보내기·
 * 가져오기(version 검증) + 호환성 매트릭스.
 *
 * Workbench의 설정 영역에 마운트한다(wiring은 App 에이전트):
 *   <ProfilesPanel probe={probe} capabilities={snapshot.capabilities} />
 */

import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type MutableRefObject } from "react";
import type { Capabilities } from "../../generated/Capabilities";
import { useI18n } from "../../i18n";
import type { SystemProbe } from "./probeTypes";
import { parseProfileImport, useProfilesStore } from "./profileStore";
import { CLI_KIND_LABELS, type LaunchProfile } from "./types";
import { ProfileForm } from "./ProfileForm";
import { CompatibilityMatrix } from "./CompatibilityMatrix";
import { ShellProfilesCard } from "./ShellProfilesCard";
import { versionProbeText } from "./probe";
import type { PlatformFlag } from "./validation";
import "./profiles.css";

export interface ProfilesPanelProps {
  onDirtyChange?: (dirty: boolean) => void;
  closeAttempt?: number;
  showCompatibility?: boolean;
  probe?: SystemProbe | null;
  platform?: PlatformFlag;
  capabilities?: Capabilities | null;
  /** 삭제 확인이 열려 있는 동안 그 확인을 닫는 함수가 들어온다 — 설정 화면이 목록 밖에서 누른 Esc에 쓴다. */
  cancelDeleteRef?: MutableRefObject<(() => void) | null>;
}

const DELETE_CONFIRM_MS = 4_000;

const ProfileRow = memo(function ProfileRow({ profile: p, confirming, t, onEdit, onDelete }: {
  profile: LaunchProfile;
  confirming: boolean;
  t: ReturnType<typeof useI18n>["t"];
  onEdit: (id: string, opener: HTMLButtonElement) => void;
  onDelete: (profile: LaunchProfile, confirming: boolean) => void;
}) {
  return (
    <li className="profile-list-item">
      <span className="workload-title">{p.label}</span>
      <span className="muted">{CLI_KIND_LABELS[p.descriptor.kind]}</span>
      <code title={p.descriptor.program}>{p.descriptor.program || t("profile.programUnset")}</code>
      <span className="muted">{versionProbeText(p.descriptor.detected_version === null ? { status: "unavailable", value: null } : { status: "value", value: p.descriptor.detected_version })}</span>
      <button type="button" aria-label={t("profile.editAria", { label: p.label })} onClick={event => onEdit(p.id, event.currentTarget)}>
        {t("profile.edit")}
      </button>
      <button
        type="button"
        aria-label={t(confirming ? "profile.deleteConfirmAria" : "profile.deleteAria", { label: p.label })}
        aria-keyshortcuts={confirming ? "Escape" : undefined}
        onKeyDown={event => {
          if (event.key === "Enter" && event.repeat) event.preventDefault();
        }}
        onClick={event => {
          // 같은 더블클릭의 두 번째 클릭은 삭제 확인으로 받지 않는다.
          if (event.detail > 1) return;
          // WebKit에서도 마우스로 시작한 삭제 확인을 Esc로 취소할 수 있게 한다.
          if (!confirming) event.currentTarget.focus({ preventScroll: true });
          onDelete(p, confirming);
        }}
      >
        {t(confirming ? "profile.deleteConfirm" : "profile.delete")}
      </button>
    </li>
  );
});

export function ProfilesPanel(props: ProfilesPanelProps): JSX.Element {
  const { t } = useI18n();
  const profiles = useProfilesStore((s) => s.profiles);
  const removeProfile = useProfilesStore((s) => s.removeProfile);
  const importJson = useProfilesStore((s) => s.importJson);
  const exportJson = useProfilesStore((s) => s.exportJson);
  const [editingId, setEditingId] = useState<string | null>(null);
  // 한 번 눌러 바로 지우면 경로·환경 변수·정책이 확인도 되돌리기도 없이 사라졌다(바로 옆이 "편집") —
  // 자동 입력 규칙처럼 한 번 더 눌러야 지운다. 잠시 뒤 원래대로 돌아간다.
  // 같은 ID로 수정·교체된 프로필에는 이전 삭제 확인을 적용하지 않는다.
  const [confirmDelete, setConfirmDelete] = useState<LaunchProfile | null>(null);
  const [failedDelete, setFailedDelete] = useState<LaunchProfile | null>(null);
  const { cancelDeleteRef } = props;
  useEffect(() => {
    if (confirmDelete === null) return;
    const cancel = () => setConfirmDelete(null);
    if (cancelDeleteRef) cancelDeleteRef.current = cancel;
    const timer = setTimeout(cancel, DELETE_CONFIRM_MS);
    return () => {
      clearTimeout(timer);
      if (cancelDeleteRef) cancelDeleteRef.current = null;
    };
  }, [confirmDelete, cancelDeleteRef]);
  const [creating, setCreating] = useState(false);
  const newProfileButton = useRef<HTMLButtonElement>(null);
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);
  const { onDirtyChange, closeAttempt } = props;
  const closeWarning = useRef<HTMLParagraphElement>(null);
  const reportChanges = useCallback((dirty: boolean) => {
    setHasUnsavedChanges(dirty);
    onDirtyChange?.(dirty);
  }, [onDirtyChange]);
  useEffect(() => {
    if (closeAttempt) closeWarning.current?.focus();
  }, [closeAttempt]);
  const [importError, setImportError] = useState<string | null>(null);
  const [importFailureCount, setImportFailureCount] = useState(0);
  const [exportFailed, setExportFailed] = useState(false);
  const exportHintId = useId();
  const [appliedImport, setAppliedImport] = useState<{ filename: string; count: number } | null>(null);
  const [preview, setPreview] = useState<{ filename: string; labels: string[]; text: string } | null>(null);
  const latestFile = useRef(0);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const importButton = useRef<HTMLButtonElement>(null);

  const editing: LaunchProfile | null = useProfilesStore((s) =>
    editingId ? s.profileById(editingId) : null,
  );

  const switchWarning = useRef<HTMLParagraphElement>(null);
  const formOpener = useRef<HTMLButtonElement | null>(null);
  const edit = useCallback((id: string | null, opener: HTMLButtonElement) => {
    if (hasUnsavedChanges) {
      switchWarning.current?.focus();
      return;
    }
    formOpener.current = opener;
    setCreating(id === null);
    setEditingId(id);
  }, [hasUnsavedChanges]);
  const handleDelete = useCallback((profile: LaunchProfile, confirming: boolean) => {
    if (!confirming) {
      setConfirmDelete(profile);
      return;
    }
    setConfirmDelete(null);
    // 스토어 갱신 직후 이전 행이 아직 화면에 남아 있을 수 있다.
    if (useProfilesStore.getState().profileById(profile.id) !== profile) return;
    if (!removeProfile(profile.id)) {
      setFailedDelete(profile);
      return;
    }
    setFailedDelete(null);
    setEditingId(current => current === profile.id ? null : current);
    newProfileButton.current?.focus();
  }, [removeProfile]);

  const onImportFile = async (file: File | null): Promise<void> => {
    if (!file) return;
    const request = ++latestFile.current;
    setImportError(null);
    setAppliedImport(null);
    setPreview(null);
    try {
      const bytes = await file.arrayBuffer();
      if (request !== latestFile.current) return;
      // File.text()는 손상된 바이트를 대체 문자로 바꿔도 JSON 검사를 통과할 수 있다.
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        setImportError(t("profile.error.invalidEncoding"));
        return;
      }
      const labels = parseProfileImport(text).map(profile => profile.label);
      setPreview({ filename: file.name, labels, text });
    } catch (error) {
      if (request === latestFile.current) {
        setImportError(error instanceof Error && error.message.trim() ? error.message : t("profile.error.importFailed"));
      }
    }
  };

  const restoreDefaults = (event: React.MouseEvent<HTMLButtonElement>): void => {
    const store = useProfilesStore.getState();
    if (store.profiles.length > 0) return;
    const focused = document.activeElement === event.currentTarget;
    const result = store.resetToDefaults();
    setAppliedImport(null);
    setImportError(result.ok ? null : result.error);
    if (result.ok && focused) newProfileButton.current?.focus();
  };

  const closePreview = (): void => {
    setPreview(null);
    setImportError(null);
    importButton.current?.focus();
  };

  const onImportKeyDown = (event: React.KeyboardEvent): void => {
    if (!preview || event.key !== "Escape" || event.defaultPrevented || event.repeat) return;
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    event.preventDefault();
    closePreview();
  };

  const applyImport = (): void => {
    if (!preview || hasUnsavedChanges) return;
    const result = importJson(preview.text);
    if (!result.ok) {
      setImportFailureCount(count => count + 1);
      setImportError(result.error);
      return;
    }
    setAppliedImport({ filename: preview.filename, count: preview.labels.length });
    closePreview();
    // 백업에 같은 ID가 있어도 교체 전의 삭제 확인을 이어받지 않는다.
    setConfirmDelete(null);
    setEditingId(null);
    setCreating(false);
  };

  const onExport = (): void => {
    let url: string | undefined;
    try {
      const blob = new Blob([exportJson()], { type: "application/json" });
      url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "iyagi.profiles.v1.json";
      a.click();
      setExportFailed(false);
    } catch {
      setExportFailed(true);
    } finally {
      if (url) URL.revokeObjectURL(url);
    }
  };

  // 입력창이나 가져오기 미리보기만 바뀌면 행 요소를 다시 만들지 않는다.
  const profileList = useMemo(() => (
    <ul className="profile-list" onKeyDown={event => {
      if (!confirmDelete || event.key !== "Escape" || event.defaultPrevented || event.repeat) return;
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      event.preventDefault();
      setConfirmDelete(null);
    }}>
      {profiles.map((p) => (
        <ProfileRow key={p.id} profile={p} confirming={confirmDelete === p}
          t={t} onEdit={edit} onDelete={handleDelete} />
      ))}
      {profiles.length === 0 ? <li className="muted">{t("profile.empty")}</li> : null}
    </ul>
  ), [profiles, confirmDelete, t, edit, handleDelete]);

  return (
    <section className="profiles-panel" aria-label={t("profile.panel.aria")}>
      <h2>{t("profile.panel.title")}</h2>
      {profileList}
      {failedDelete && profiles.includes(failedDelete) && (
        <p className="workload-notice notice-warn" role="alert">{t("profile.error.deleteFailed", { label: failedDelete.label })}</p>
      )}
      <div className="modal-actions">
        <button ref={newProfileButton} type="button" onClick={event => edit(null, event.currentTarget)}>
          {t("profile.new")}
        </button>
        {profiles.length === 0 && !creating && !preview ? (
          <button type="button" onClick={restoreDefaults}>
            {t("profile.restoreDefaults")}
          </button>
        ) : null}
        <button type="button" onClick={onExport} aria-describedby={hasUnsavedChanges ? exportHintId : undefined}>
          {t("profile.exportJson")}
        </button>
        <button type="button" ref={importButton} onKeyDown={onImportKeyDown} onClick={() => fileRef.current?.click()}>
          {t("profile.importJson")}
        </button>
        <input
          ref={fileRef}
          type="file"
          accept="application/json,.json"
          style={{ display: "none" }}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0] ?? null;
            event.currentTarget.value = "";
            void onImportFile(file);
          }}
        />
      </div>
      {hasUnsavedChanges && <p id={exportHintId} className="muted">{t("profile.exportUnsaved")}</p>}
      {exportFailed && <p className="workload-notice notice-warn" role="alert">{t("profile.error.exportFailed")}</p>}
      {preview ? (
        <div className="workload-notice notice-warn" role="group" aria-label={t("profile.importJson")} onKeyDown={onImportKeyDown}>
          <p role="status">{t("profile.importPreview", { file: preview.filename, current: profiles.length, incoming: preview.labels.length })}</p>
          {preview.labels.length > 0 && (
            <ul className="profile-import-names" tabIndex={0} aria-label={preview.filename}>
              {preview.labels.map(label => <li key={label}><bdi>{label}</bdi></li>)}
            </ul>
          )}
          {hasUnsavedChanges && <p role="status">{t("profile.importUnsaved")}</p>}
          <div className="modal-actions">
            <button type="button" onClick={closePreview}>{t("profile.form.cancel")}</button>
            <button type="button" disabled={hasUnsavedChanges} onClick={applyImport}>{t("profile.importReplace")}</button>
          </div>
        </div>
      ) : null}
      {importError ? (
        <p className="workload-notice notice-warn" role="alert">
          <span key={importFailureCount}>{importError}</span>
        </p>
      ) : null}
      {appliedImport ? <p className="workload-notice" role="status" data-testid="profile-import-applied">
        {t("profile.importApplied", { file: appliedImport.filename, count: appliedImport.count })}
      </p> : null}

      {hasUnsavedChanges && (
        <p ref={switchWarning} tabIndex={-1} className="muted">{t("profile.switchUnsaved")}</p>
      )}
      {closeAttempt && hasUnsavedChanges ? (
        <p ref={closeWarning} role="alert" tabIndex={-1} className="workload-notice notice-warn">{t("profile.closeUnsaved")}</p>
      ) : null}
      {creating || editing ? (
        <ProfileForm
          key={editing?.id ?? "new"}
          profile={editing}
          onDirtyChange={reportChanges}
          probe={props.probe ?? null}
          platform={props.platform}
          capabilities={props.capabilities ?? null}
          onSaved={() => {
            if (creating) newProfileButton.current?.focus();
            setCreating(false);
          }}
          onCancel={() => {
            setCreating(false);
            setEditingId(null);
            formOpener.current?.focus();
          }}
        />
      ) : null}

      {props.showCompatibility !== false ? <>
        <h3>{t("profile.compatHeading")}</h3>
        <CompatibilityMatrix capabilities={props.capabilities ?? null} />
      </> : null}

      {/* 셸에서 바로 쓰는 ccd/ccg — 프로필과 같은 "실행 방법" 묶음이라 여기에 둔다. */}
      <ShellProfilesCard />
    </section>
  );
}
