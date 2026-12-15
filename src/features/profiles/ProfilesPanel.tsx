/**
 * 프로필 설정 섹션 (I11): 프로필 목록/편집/삭제/신규 + JSON 내보내기·
 * 가져오기(version 검증) + 호환성 매트릭스.
 *
 * Workbench의 설정 영역에 마운트한다(wiring은 App 에이전트):
 *   <ProfilesPanel probe={probe} capabilities={snapshot.capabilities} />
 */

import { memo, useCallback, useEffect, useRef, useState } from "react";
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
  showCompatibility?: boolean;
  probe?: SystemProbe | null;
  platform?: PlatformFlag;
  capabilities?: Capabilities | null;
}

const DELETE_CONFIRM_MS = 4_000;

const ProfileRow = memo(function ProfileRow({ profile: p, confirming, t, onEdit, onDelete }: {
  profile: LaunchProfile;
  confirming: boolean;
  t: ReturnType<typeof useI18n>["t"];
  onEdit: (id: string) => void;
  onDelete: (profile: LaunchProfile, confirming: boolean) => void;
}) {
  return (
    <li className="profile-list-item">
      <span className="workload-title">{p.label}</span>
      <span className="muted">{CLI_KIND_LABELS[p.descriptor.kind]}</span>
      <code title={p.descriptor.program}>{p.descriptor.program || t("profile.programUnset")}</code>
      <span className="muted">{versionProbeText(p.descriptor.detected_version === null ? { status: "unavailable", value: null } : { status: "value", value: p.descriptor.detected_version })}</span>
      <button type="button" aria-label={t("profile.editAria", { label: p.label })} onClick={() => onEdit(p.id)}>
        {t("profile.edit")}
      </button>
      <button
        type="button"
        aria-label={t(confirming ? "profile.deleteConfirmAria" : "profile.deleteAria", { label: p.label })}
        onClick={() => onDelete(p, confirming)}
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
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [failedDelete, setFailedDelete] = useState<LaunchProfile | null>(null);
  useEffect(() => {
    if (confirmDelete === null) return;
    const timer = setTimeout(() => setConfirmDelete(null), DELETE_CONFIRM_MS);
    return () => clearTimeout(timer);
  }, [confirmDelete]);
  const [creating, setCreating] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [exportFailed, setExportFailed] = useState(false);
  const [appliedImport, setAppliedImport] = useState<{ filename: string; count: number } | null>(null);
  const [preview, setPreview] = useState<{ filename: string; count: number; text: string } | null>(null);
  const latestFile = useRef(0);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const editing: LaunchProfile | null = useProfilesStore((s) =>
    editingId ? s.profileById(editingId) : null,
  );

  const edit = useCallback((id: string) => {
    setCreating(false);
    setEditingId(id);
  }, []);
  const handleDelete = useCallback((profile: LaunchProfile, confirming: boolean) => {
    if (!confirming) {
      setConfirmDelete(profile.id);
      return;
    }
    setConfirmDelete(null);
    if (!removeProfile(profile.id)) {
      setFailedDelete(profile);
      return;
    }
    setFailedDelete(null);
    setEditingId(current => current === profile.id ? null : current);
  }, [removeProfile]);

  const onImportFile = async (file: File | null): Promise<void> => {
    if (!file) return;
    const request = ++latestFile.current;
    setImportError(null);
    setAppliedImport(null);
    setPreview(null);
    try {
      const text = await file.text();
      if (request !== latestFile.current) return;
      setPreview({ filename: file.name, count: parseProfileImport(text).length, text });
    } catch (error) {
      if (request === latestFile.current) setImportError(error instanceof Error ? error.message : t("profile.error.importFailed"));
    }
  };

  const restoreDefaults = (): void => {
    const store = useProfilesStore.getState();
    if (store.profiles.length > 0) return;
    const result = store.resetToDefaults();
    setAppliedImport(null);
    setImportError(result.ok ? null : result.error);
  };

  const applyImport = (): void => {
    if (!preview) return;
    const result = importJson(preview.text);
    if (!result.ok) {
      setImportError(result.error);
      return;
    }
    setImportError(null);
    setAppliedImport({ filename: preview.filename, count: preview.count });
    setPreview(null);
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

  return (
    <section className="profiles-panel" aria-label={t("profile.panel.aria")}>
      <h2>{t("profile.panel.title")}</h2>
      <ul className="profile-list">
        {profiles.map((p) => (
          <ProfileRow key={p.id} profile={p} confirming={confirmDelete === p.id}
            t={t} onEdit={edit} onDelete={handleDelete} />
        ))}
        {profiles.length === 0 ? <li className="muted">{t("profile.empty")}</li> : null}
      </ul>
      {failedDelete && profiles.includes(failedDelete) && (
        <p className="workload-notice notice-warn" role="alert">{t("profile.error.importSave")}</p>
      )}
      <div className="modal-actions">
        <button type="button" onClick={() => { setEditingId(null); setCreating(true); }}>
          {t("profile.new")}
        </button>
        {profiles.length === 0 && !creating && !preview ? (
          <button type="button" onClick={restoreDefaults}>
            {t("profile.restoreDefaults")}
          </button>
        ) : null}
        <button type="button" onClick={onExport}>
          {t("profile.exportJson")}
        </button>
        <button type="button" onClick={() => fileRef.current?.click()}>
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
      {exportFailed && <p className="workload-notice notice-warn" role="alert">{t("profile.error.exportFailed")}</p>}
      {preview ? (
        <div className="workload-notice notice-warn" role="group" aria-label={t("profile.importJson")}>
          <p role="status">{t("profile.importPreview", { file: preview.filename, current: profiles.length, incoming: preview.count })}</p>
          <div className="modal-actions">
            <button type="button" onClick={() => { setPreview(null); setImportError(null); }}>{t("profile.form.cancel")}</button>
            <button type="button" onClick={applyImport}>{t("profile.importReplace")}</button>
          </div>
        </div>
      ) : null}
      {importError ? <p className="workload-notice notice-warn" role="alert">{importError}</p> : null}
      {appliedImport ? <p className="workload-notice" role="status" data-testid="profile-import-applied">
        {t("profile.importApplied", { file: appliedImport.filename, count: appliedImport.count })}
      </p> : null}

      {creating || editing ? (
        <ProfileForm
          key={editing?.id ?? "new"}
          profile={editing}
          probe={props.probe ?? null}
          platform={props.platform}
          capabilities={props.capabilities ?? null}
          onSaved={() => {
            setCreating(false);
          }}
          onCancel={() => {
            setCreating(false);
            setEditingId(null);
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
