import { memo, type RefObject } from "react";
import type { DaemonClient } from "../daemon/client";
import type { DraftOrigin } from "./draftPersistence";
import type { SessionController } from "../terminal/sessionController";
import type { SummaryRecord } from "../../generated/SummaryRecord";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { useI18n } from "../../i18n";
import { useCompositionKeys } from "../../app/useCompositionKeys";
import { normalizeHostId } from "../bridge/hostKeys";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { refreshSummary, runSummaryNow, summaryErrorText, summaryFor, summarySendGuard, useSummaryStore } from "./summaryStore";
import { draftSendGuard, draftStorageMessage, useDraftStore } from "./draftStore";

interface SummaryItemProps {
  hostId: string;
  client: DaemonClient;
  controller: SessionController;
  workload: WorkloadSummary;
  record?: SummaryRecord;
  ready: boolean;
  busy: string | null;
  storage: "loading" | "ready" | "error" | "unavailable";
  lost: boolean;
  draft?: string;
  origin?: DraftOrigin;
  editing: boolean;
  editor: RefObject<HTMLTextAreaElement>;
  run: (key: string, action: (isCurrent: () => boolean) => Promise<void>) => Promise<void>;
  insert: (record: SummaryRecord, trigger: HTMLButtonElement) => Promise<void>;
  onEdit: (sessionId: string | null) => void;
}

export const SummaryItem = memo(function SummaryItem(props: SummaryItemProps): JSX.Element {
  const { hostId, client, controller, workload, record, ready, busy, storage, lost, draft, origin, editing, editor, run, insert, onEdit } = props;
  const { t } = useI18n();
  const draftComposition = useCompositionKeys();
  const sessionId = workload.session_id!;
  return (
    <article className="summary-item" data-session-id={sessionId}>
      <header><strong>{workload.title}</strong><span>{t(`summary.status.${record?.status ?? "idle"}`)}</span></header>
      <label><input
        type="checkbox"
        checked={record?.enabled ?? false}
        disabled={busy !== null}
        onChange={(event) => void run(`set:${sessionId}`, async () => {
          if (!client.summarySet) throw new Error(t("summary.unsupported"));
          const next = await client.summarySet(sessionId, event.target.checked);
          useSummaryStore.getState().upsert(hostId, next);
        })}
      />{t("summary.enableTerminal")}</label>
      {record?.summary ? <p className="summary-text">{record.summary}</p>
        : ready ? <p className="muted">{t("summary.empty")}</p> : null}
      {record?.error ? <p role="status" className="summary-error">{summaryErrorText(record.error)}</p> : null}
      <button type="button" disabled={busy !== null || !record?.enabled}
        onClick={() => void run(`run:${sessionId}`, () => runSummaryNow(client, hostId, sessionId))}>{t("summary.runNow")}</button>
      {record?.suggested_input ? (
        <div className="summary-draft">
          <pre>{record.suggested_input}</pre>
          {record.stale ? <p role="status">{t("summary.stale")}</p> : null}
          <button type="button" disabled={busy !== null || storage === "loading"} onClick={event => void insert(record, event.currentTarget)}>{t("summary.insertDraft")}</button>
        </div>
      ) : null}
      {!editing && draft ? (
        <button type="button" onClick={() => onEdit(sessionId)}>{t("summary.editDraft")}</button>
      ) : null}
      {editing ? (
        <form className="summary-draft" onSubmit={(event) => {
          event.preventDefault();
          const text = draft ?? "";
          const sameDraft = draftSendGuard(hostId, sessionId, text, origin);
          void run(`send:${sessionId}`, async (isCurrent) => {
            const before = summaryFor(hostId, sessionId);
            const latest = await refreshSummary(client, hostId, sessionId);
            if (!isCurrent()) return;
            if (!sameDraft()) throw new Error(t("summary.draftChanged"));
            if (latest.stale && !before?.stale) throw new Error(t("summary.stale"));
            if (before && (latest.updated_at_ms !== before.updated_at_ms || latest.source_seq !== before.source_seq)) {
              throw new Error(t("summary.changed"));
            }
            const pane = Object.values(useWorkbenchStore.getState().panes).find((item) =>
              item.sessionId === sessionId && normalizeHostId(item.hostId) === normalizeHostId(hostId));
            if (!pane) throw new Error(t("summary.noPane"));
            const sameScreen = summarySendGuard(hostId, sessionId);
            // The draft was written for the screen at its origin seq; the daemon
            // refuses it if anything was printed after that.
            await controller.sendDraft(pane.leafId, text, () => isCurrent() && sameDraft() && sameScreen(), origin?.sourceSeq ?? latest.source_seq);
            if (!sameDraft()) return;
            useDraftStore.getState().clearIfUnchanged(hostId, sessionId, text);
            if (!isCurrent()) return;
            onEdit(null);
          });
        }}>
          {record && origin &&
            (record.stale || origin.sourceSeq !== record.source_seq || origin.updatedAtMs !== record.updated_at_ms)
            ? <p role="status">{t("summary.stale")}</p> : null}
          <small role="status">{t(draftStorageMessage({ storage, lost }))}</small>
          <textarea ref={editor} aria-label={t("summary.draftInput")} value={draft ?? ""}
            {...draftComposition}
            onChange={(event) => useDraftStore.getState().set(hostId, sessionId, event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.shiftKey) return;
              // WebKit은 조합 종료 뒤에도 후보 확정 키를 229로 본다.
              if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
              event.preventDefault();
              // 삽입 버튼에서 누른 Enter가 포커스 이동 뒤 반복돼도 전송하지 않는다.
              if (!event.repeat) event.currentTarget.form?.requestSubmit();
            }} />
          <button type="submit" disabled={busy !== null}>{t("summary.sendDraft")}</button>
        </form>
      ) : null}
    </article>
  );
}, (before, after) =>
  before.hostId === after.hostId &&
  before.client === after.client &&
  before.controller === after.controller &&
  before.workload === after.workload &&
  before.record === after.record &&
  before.ready === after.ready &&
  before.busy === after.busy &&
  before.storage === after.storage &&
  before.lost === after.lost &&
  before.draft === after.draft &&
  before.origin === after.origin &&
  before.editing === after.editing &&
  before.editor === after.editor,
);
