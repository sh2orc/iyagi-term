import { memo, type RefObject } from "react";
import type { DaemonClient } from "../daemon/client";
import type { HostClientManager } from "../bridge/hostClients";
import type { DraftOrigin } from "./draftPersistence";
import type { SessionController } from "../terminal/sessionController";
import type { SummaryRecord } from "../../generated/SummaryRecord";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { useI18n } from "../../i18n";
import { useCompositionGuard } from "../../app/useCompositionKeys";
import { normalizeHostId, scopedSessionKey } from "../bridge/hostKeys";
import { assertDraftSendAvailable } from "./draftSubmission";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { hasValidSummarySource, refreshSummary, runSummaryNow, summaryConnectionGeneration, summaryErrorText, sameReviewedSummary, summarySendGuard, useSummaryStore } from "./summaryStore";
import { draftSendGuard, draftStorageMessage, useDraftStore } from "./draftStore";

interface SummaryItemProps {
  hostId: string;
  manager: HostClientManager;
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
  run: (key: string, action: (isCurrent: () => boolean, signal?: AbortSignal) => Promise<void>) => Promise<void>;
  insert: (record: SummaryRecord, trigger: HTMLButtonElement) => Promise<void>;
  onEdit: (sessionId: string, trigger: HTMLButtonElement | null) => void;
}

export const SummaryItem = memo(function SummaryItem(props: SummaryItemProps): JSX.Element {
  const { hostId, client, controller, workload, record, ready, busy, storage, lost, draft, origin, editing, editor, run, insert, onEdit } = props;
  const { t } = useI18n();
  const { keys: draftComposition, isComposingIn } = useCompositionGuard();
  const sessionId = workload.session_id!;
  const target = workload.title || sessionId;
  const unknown = !record && !ready;
  const generating = busy === `run:${sessionId}`;
  return (
    <article className="summary-item" data-session-id={sessionId}>
      <header><strong>{workload.title}</strong>{!unknown && <span>{t(`summary.status.${record?.status ?? "idle"}`)}</span>}</header>
      {record?.needs_attention ? <p role="status">{t("summary.attentionTitle")}</p> : null}
      <label><input
        type="checkbox"
        ref={input => { if (input) input.indeterminate = unknown; }}
        aria-label={`${t("summary.enableTerminal")} — ${target}`}
        checked={record?.enabled ?? false}
        disabled={busy !== null}
        onChange={(event) => void run(`set:${sessionId}`, async (isCurrent) => {
          if (!client.summarySet) throw new Error(t("summary.unsupported"));
          const next = await client.summarySet(sessionId, event.target.checked);
          if (!isCurrent()) return;
          if (next.session_id !== sessionId || !hasValidSummarySource(next)) throw new Error(t("summary.changed"));
          useSummaryStore.getState().upsert(hostId, next);
        })}
      />{t("summary.enableTerminal")}</label>
      {record?.summary ? <p className="summary-text">{record.summary}</p>
        : ready && !generating ? <p className="muted">{t("summary.empty")}</p> : null}
      {generating ? <p className="summary-text" role="status">{t("summary.generating", { target })}</p>
        : record?.error ? <p role="status" className="summary-error">{summaryErrorText(record.error)}</p> : null}
      <button type="button" aria-busy={generating} disabled={busy !== null || !record?.enabled}
        onClick={() => void run(`run:${sessionId}`, (_, signal) => runSummaryNow(client, hostId, sessionId, props.manager, signal))}>{t("summary.runNow")}</button>
      {record?.suggested_input ? (
        <div className="summary-draft">
          <pre tabIndex={0} role="group" aria-label={`${t("summary.suggestion")} — ${target}`}>{record.suggested_input}</pre>
          {record.stale ? <p role="status">{t("summary.stale")}</p> : null}
          <button type="button" aria-label={`${t("summary.insertDraft")} — ${target}`}
            disabled={busy !== null || storage === "loading"}
            onKeyDown={event => { if (event.key === "Enter" && event.repeat) event.preventDefault(); }}
            onClick={event => {
              const form = editing && editor.current?.form;
              if (event.defaultPrevented || event.detail > 1 || (form && isComposingIn(form))) return;
              void insert(record, event.currentTarget);
            }}
          >{t("summary.insertDraft")}</button>
        </div>
      ) : null}
      {!editing && draft ? (
        <button type="button" onClick={event => onEdit(sessionId, event.currentTarget)}>{t("summary.editDraft")}</button>
      ) : null}
      {editing ? (
        <form className="summary-draft" onSubmit={(event) => {
          if (event.defaultPrevented) return;
          event.preventDefault();
          if (isComposingIn(event.currentTarget)) return;
          const text = draft ?? "";
          const sameDraft = draftSendGuard(hostId, sessionId, text, origin);
          void run(`send:${sessionId}`, async (isCurrent) => {
            assertDraftSendAvailable(scopedSessionKey(hostId, sessionId));
            const pane = Object.values(useWorkbenchStore.getState().panes).find((item) =>
              item.sessionId === sessionId && normalizeHostId(item.hostId) === normalizeHostId(hostId));
            if (!pane) throw new Error(t("summary.noPane"));
            if (pane.readOnly || (pane.ownerViewId != null && pane.ownerViewId !== pane.viewId)) {
              throw new Error(t("summary.sendNotOwner"));
            }
            if (pane.phase !== "live") throw new Error(t("summary.sendNotReady"));
            // A reconnect can restore the same view and owner, but not the earlier click.
            let submissionValid = true;
            const unsubscribe = useWorkbenchStore.subscribe(({ panes }) => {
              const current = panes[pane.leafId];
              if (!current || current.phase !== "live" || current.viewId !== pane.viewId || current.sessionId !== sessionId ||
                  normalizeHostId(current.hostId) !== normalizeHostId(hostId) || current.readOnly ||
                  (current.ownerViewId != null && current.ownerViewId !== pane.viewId)) submissionValid = false;
            });
            try {
              // 전송을 누른 화면에 표시된 요약과 경고를 기준으로 재확인한다.
              const before = record;
              // Output can catch up to the summary during refresh without marking it stale.
              const sameScreen = summarySendGuard(hostId, sessionId);
              const sameInput = controller.draftInputGuard(pane.viewId);
              const sameControl = () => submissionValid && sameInput() && isCurrent();
              // 정기 상태 확인 사이에 연결이 교체돼도 화면과 입력 소유자는 그대로일 수 있다.
              const generation = client.transportStatus ? await summaryConnectionGeneration(client) : null;
              if (!isCurrent()) return;
              if (!submissionValid || !sameInput()) throw new Error(t("summary.sendNotReady"));
              const latest = await refreshSummary(client, hostId, sessionId, sameControl, generation).catch(cause => {
                if (!isCurrent()) return null;
                if (!submissionValid || !sameInput()) throw new Error(t("summary.sendNotReady"));
                throw cause;
              });
              if (!latest || !isCurrent()) return;
              if (!submissionValid || !sameInput()) throw new Error(t("summary.sendNotReady"));
              if (!sameDraft()) throw new Error(t("summary.draftChanged"));
              if (latest.stale && !before?.stale) throw new Error(t("summary.stale"));
              if (!before || !sameReviewedSummary(before, latest)) {
                throw new Error(t("summary.changed"));
              }
              if (!sameScreen()) throw new Error(t("summary.stale"));
              // The draft was written for the screen at its origin seq; the daemon
              // refuses it if anything was printed after that.
              await controller.sendDraft(pane.leafId, text, () => sameControl() && sameDraft() && sameScreen(), origin?.sourceSeq ?? latest.source_seq);
            } finally {
              unsubscribe();
            }
            if (!sameDraft()) return;
            useDraftStore.getState().clearIfUnchanged(hostId, sessionId, text);
            if (!isCurrent()) return;
            onEdit(sessionId, null);
          });
        }}>
          {record && origin &&
            (record.stale || origin.sourceSeq !== record.source_seq || origin.updatedAtMs !== record.updated_at_ms)
            ? <p role="status">{t("summary.stale")}</p> : null}
          <small role="status">{t(draftStorageMessage({ storage, lost }))}</small>
          <textarea ref={editor} aria-label={t("summary.draftInput")} value={draft ?? ""}
            {...draftComposition}
            // 첫 onChange 전에도 조합을 시작하면 이전 삽입과 전송 요청을 무효화한다.
            onCompositionStart={() => useDraftStore.beginComposition(hostId, sessionId)}
            onChange={(event) => useDraftStore.getState().set(hostId, sessionId, event.target.value)}
            onKeyDown={(event) => {
              if (event.defaultPrevented || event.key !== "Enter" ||
                  event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
              // WebKit은 조합 종료 뒤에도 후보 확정 키를 229로 본다.
              if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
              event.preventDefault();
              // 삽입 버튼에서 누른 Enter가 포커스 이동 뒤 반복돼도 전송하지 않는다.
              if (!event.repeat) event.currentTarget.form?.requestSubmit();
            }} />
          <button type="submit" disabled={busy !== null}
            // 응답이 빨라 잠금이 풀려도 같은 조작으로 새 전송 ID를 만들지 않는다.
            onClick={event => { if (event.detail > 1) event.preventDefault(); }}
            onKeyDown={event => { if (event.key === "Enter" && event.repeat) event.preventDefault(); }}
          >{t("summary.sendDraft")}</button>
        </form>
      ) : null}
    </article>
  );
}, (before, after) =>
  before.hostId === after.hostId &&
  before.manager === after.manager &&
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
