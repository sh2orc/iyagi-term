import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import defaults from "../../../docs/orchestration/defaults.json";
import { confirmationKeys, dismissConfirmation, showConfirmation } from "../../app/dialogFocus";
import type { ArtifactRef } from "../../generated/ArtifactRef";
import type { Mission } from "../../generated/Mission";
import type { Role } from "../../generated/Role";
import { useI18n } from "../../i18n";
import { getMissionClient, subscribeMissionClient } from "./clientAccess";
import { roleLabel } from "./labels";
import { readVerifiedText } from "./verifiedArtifact";

// 누르고 있는 Enter의 반복은 받지 않는다: 창을 연 Enter가 초점을 받은 닫기를 누르고, 초점이 돌아온 단추가 창을 다시 열었다.
const ignoreHeldEnter = (event: KeyboardEvent) => { if (event.key === "Enter" && event.repeat) event.preventDefault(); };

/** Inspect the mission snapshot, including roles that have no task yet. */
export function RoleInstructions({ mission, currentRole }: { mission: Mission; currentRole?: Role | null }) {
  const { t } = useI18n();
  const id = useId();
  const opener = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const roleSelect = useRef<HTMLSelectElement>(null);
  const [selected, select] = useState<Role | null>(null);
  const entries = mission.role_instructions;
  const active = entries?.find(item => item.role === selected);
  const open = !!active && mission.state !== "draft";
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!open || !element) return;
    const trigger = opener.current;
    showConfirmation(element);
    return () => dismissConfirmation(element, trigger);
  }, [open]);
  if (!entries?.length || mission.state === "draft") return null;
  const close = () => select(null);
  return <>
    <button ref={opener} type="button" aria-haspopup="dialog" data-testid="role-instructions" onKeyDown={ignoreHeldEnter}
      onClick={() => select((entries.find(item => item.role === currentRole) ?? entries[0]).role)}>
      {t("missions.instructions.open", { count: entries.length })}
    </button>
    {active && <dialog ref={dialog} className="mission-instructions" aria-labelledby={id}
      aria-describedby={id + "-description"} {...confirmationKeys(close)} onKeyDownCapture={ignoreHeldEnter}>
      <header>
        <h3 id={id}>{t("missions.instructions.title")}</h3>
        <button type="button" aria-keyshortcuts="Escape" onClick={close}>{t("missions.common.close")}</button>
      </header>
      <label>{t("missions.detail.role")}
        <select ref={roleSelect} value={active.role} onChange={event => select(event.target.value as Role)}>
          {entries.map(item => <option key={item.role} value={item.role}>{roleLabel(t, item.role)}</option>)}
        </select>
      </label>
      <p className="muted" id={id + "-description"}>{t("missions.instructions.hint")}</p>
      <dl>
        <dt>{t("missions.instructions.path")}</dt><dd><code>{active.source_path}</code></dd>
        <dt>{t("missions.instructions.base")}</dt><dd><code>{mission.base_oid}</code></dd>
        <dt>Git blob</dt><dd><code>{active.blob_oid}</code></dd>
      </dl>
      <InstructionBody key={JSON.stringify([active.role, active.artifact.id, active.artifact.sha256,
        active.artifact.bytes, active.artifact.media_type])} artifact={active.artifact} label={active.source_path}
        focusRole={() => roleSelect.current?.focus()} />
    </dialog>}
  </>;
}

function InstructionBody({ artifact, label, focusRole }: { artifact: ArtifactRef; label: string; focusRole: () => void }) {
  const { t } = useI18n();
  const client = useSyncExternalStore(subscribeMissionClient, getMissionClient, getMissionClient);
  const [result, setResult] = useState<{ client: typeof client; text: string | null }>();
  const previousClient = useRef(client);
  const retry = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (previousClient.current === client) return;
    // 같은 클라이언트가 다시 연결돼도 이전 결과를 새 요청의 결과로 표시하지 않는다.
    setResult(undefined);
    // 연결 해제 시 재시도 버튼은 사라지지 않고 비활성화될 수도 있다.
    if (document.activeElement === document.body || (retry.current?.disabled && document.activeElement === retry.current)) focusRole();
    previousClient.current = client;
  }, [client, focusRole]);
  const [attempt, setAttempt] = useState(0);
  const { id, bytes, sha256, media_type } = artifact;
  const tooLarge = Number(bytes) > defaults.max_role_instruction_bytes;
  useEffect(() => {
    if (tooLarge || !client || media_type !== "text/markdown") return;
    const controller = new AbortController();
    const received = (text: string | null) => {
      if (!controller.signal.aborted) setResult({ client, text });
    };
    void readVerifiedText(client, { id, bytes, sha256, media_type },
      defaults.max_role_instruction_bytes, controller.signal).then(received, () => received(null));
    return () => controller.abort();
  }, [client, id, bytes, sha256, media_type, attempt, tooLarge]);

  if (tooLarge) {
    return <div role="alert" className="mission-area-error">{t("missions.error.reason.roleInstructionInvalid")}</div>;
  }
  if (!client || media_type !== "text/markdown" || (result?.client === client && result.text === null)) {
    return <div role="alert" className="mission-area-error">
      {t("missions.instructions.failed")}{" "}
      <button ref={retry} type="button" disabled={!client || media_type !== "text/markdown"}
        onClick={() => { focusRole(); setResult(undefined); setAttempt(n => n + 1); }}>{t("missions.error.action.retry")}</button>
    </div>;
  }
  if (result?.client !== client) return <p role="status">{t("missions.instructions.loading")}</p>;
  return <pre tabIndex={0} role="region" aria-label={label}>{result.text}</pre>;
}
