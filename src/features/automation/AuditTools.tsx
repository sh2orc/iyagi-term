import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { confirmationKeys, dismissConfirmation, showConfirmation } from "../../app/dialogFocus";
import type { AutomationHistoryQuery } from "../../generated/AutomationHistoryQuery";
import type { AutomationHistorySlice } from "../../generated/AutomationHistorySlice";
import { useI18n } from "../../i18n";
import type { AutomationPageClient } from "./AutomationPage";
import { refreshIfCurrent } from "./automationStore";
import { collectAudit, serializeAudit } from "./auditPages";

type Confirmation = {
  action: "clear" | "retention";
  client: AutomationPageClient;
  revision: string;
  total: number;
  days: number | null;
};
export function AuditTools({ client, filter, page, reload }: {
  client: AutomationPageClient;
  filter: Partial<AutomationHistoryQuery>;
  page?: AutomationHistorySlice;
  reload: () => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const pendingFocus = useRef<HTMLButtonElement | null>(null);
  const exportOpener = useRef<HTMLButtonElement | null>(null);
  const cancelExport = useRef<HTMLButtonElement | null>(null);
  const status = useRef<HTMLSpanElement>(null);
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const [days, setDays] = useState(page?.retention_days ?? 0);
  const [message, setMessage] = useState("");
  const [problem, setProblem] = useState(false);
  const [busy, setBusy] = useState<"export" | "manage">();
  const active = useRef<AbortController>();
  const saving = useRef<Confirmation>();
  const stored = page?.retention_days;
  const blocked = !page || page.pending_save || !!busy;
  // 기록 버전은 같은 클라이언트 안에서만 비교할 수 있다.
  const stale = !!confirmation && (blocked || confirmation.client !== client ||
    confirmation.revision !== page?.revision || confirmation.total !== page?.total);
  // 재조회 중 page가 비었다가 같은 값으로 돌아오면 저장하지 못한 선택을 유지한다.
  const lastStored = useRef({ client, days: stored });
  useEffect(() => {
    if (stored == null || (lastStored.current.client === client && lastStored.current.days === stored)) return;
    lastStored.current = { client, days: stored };
    setDays(stored);
  }, [client, stored]);
  useLayoutEffect(() => () => active.current?.abort(), [client]);
  useLayoutEffect(() => {
    if (!saving.current || saving.current.client === client) return;
    saving.current = undefined;
    setBusy(undefined);
    setProblem(false);
    setMessage("");
  }, [client]);
  useLayoutEffect(() => {
    if (stale) {
      // 기록을 다시 읽는 동안에는 확인창을 연 단추도 비활성화된다.
      if (blocked) pendingFocus.current = opener.current;
      dismiss();
      return;
    }
    if (confirmation && dialog.current && !dialog.current.open) showConfirmation(dialog.current);
    if (busy === "manage") status.current?.focus();
  }, [confirmation, busy, stale]);
  useLayoutEffect(() => {
    const trigger = pendingFocus.current;
    if (!trigger || blocked) return;
    pendingFocus.current = null;
    // WebKit에서는 닫힌 확인창 안에 초점이 잠시 남기도 한다.
    const focused = document.activeElement;
    if (!trigger.disabled && (focused === document.body || dialog.current?.contains(focused))) {
      trigger.focus({ preventScroll: true });
    }
  }, [blocked]);
  useLayoutEffect(() => {
    const trigger = exportOpener.current;
    if (!trigger) return;
    if (busy === "export") {
      cancelExport.current?.focus();
    } else {
      // 취소 버튼이 사라져 초점이 빠진 경우에만 원래 형식으로 돌아간다.
      exportOpener.current = null;
      if (document.activeElement === document.body) {
        if (blocked) pendingFocus.current = trigger;
        else trigger.focus();
      }
    }
  }, [busy, blocked]);
  function ask(action: Confirmation["action"], trigger: HTMLButtonElement) {
    if (!page || blocked) return;
    opener.current = trigger;
    setConfirmation({ action, client, total: page.total, revision: page.revision, days: action === "clear" ? null : days });
  }
  // A queued native close event can arrive after a subsequent dialog opens.
  function dismiss() {
    dismissConfirmation(dialog.current, saving.current ? null : opener.current);
    opener.current = null;
    setConfirmation(undefined);
  }
  async function manage() {
    if (!confirmation || stale || !dialog.current?.open || !client.automationHistoryManage || saving.current) return;
    saving.current = confirmation;
    dismiss();
    setBusy("manage");
    setProblem(false);
    setMessage(t("automation.history.saving"));
    try {
      const { revision, action, days } = confirmation;
      const n = await client.automationHistoryManage({ revision, action, days, confirm: true });
      if (saving.current !== confirmation) return;
      setMessage(t(action === "clear" ? "automation.history.cleared" : "automation.history.saved", { n }));
    } catch {
      if (saving.current !== confirmation) return;
      setProblem(true);
      setMessage(t("automation.history.manageError"));
    } finally {
      if (saving.current === confirmation && dialog.current) {
        reload();
        await refreshIfCurrent(client);
      }
      if (saving.current === confirmation) {
        saving.current = undefined;
        setBusy(undefined);
      }
    }
  }
  async function download(format: "csv" | "json", trigger: HTMLButtonElement | null) {
    if (!page || blocked || active.current) return;
    exportOpener.current = trigger;
    const controller = new AbortController();
    active.current = controller;
    setBusy("export");
    setProblem(false);
    setMessage(t("automation.history.exporting"));
    let failureKey = "automation.history.exportError";
    try {
      const entries = await collectAudit(client, filter, page.revision, controller.signal);
      controller.signal.throwIfAborted();
      if (entries.length !== page.matched) throw new Error("History changed");
      const content = serializeAudit(entries, format);
      failureKey = "automation.history.downloadError";
      const blob = new Blob([content], { type: format === "csv" ? "text/csv;charset=utf-8" : "application/json" });
      const url = URL.createObjectURL(blob);
      try {
        const a = document.createElement("a");
        a.href = url;
        a.download = "iyagi-history-" + new Date().toISOString().replace(/[:.]/g, "-") + "." + format;
        a.click();
      } finally {
        setTimeout(() => URL.revokeObjectURL(url), 30000);
      }
      setMessage(t("automation.history.exported", { n: entries.length }));
    } catch {
      setProblem(!controller.signal.aborted);
      setMessage(t(controller.signal.aborted ? "automation.history.exportCancelled" : failureKey));
    } finally {
      active.current = undefined;
      setBusy(undefined);
    }
  }
  const period = (n: number) => n ? t("automation.history.days", { n }) : t("automation.history.unlimited");
  // 누르고 있는 Enter의 반복은 받지 않는다: 확인창을 연 Enter가 초점을 받은 취소를 눌러 열림과 닫힘을 되풀이했고,
  // 내보내기는 반복마다 다운로드를 다시 요청했다. 확인창은 키 전파를 끊으므로 캡처 단계에서 막는다.
  return (
    <div className="automation-audit-tools" onKeyDownCapture={event => { if (event.key === "Enter" && event.repeat) event.preventDefault(); }}>
      <div role="group" aria-label={t("automation.history.export")} aria-describedby={id + "-privacy"}>
        <span>{t("automation.history.export")}</span>
        {(["csv", "json"] as const).map(format => (
          <button key={format} type="button" disabled={blocked || !page?.matched}
            onClick={event => void download(format, event.detail === 0 ? event.currentTarget : null)}>
            {t("automation.history.download", { format: format.toUpperCase() })}
          </button>
        ))}
        {busy === "export" && <button ref={cancelExport} type="button" onClick={() => active.current?.abort()}>{t("automation.history.cancel")}</button>}
      </div>
      <small id={id + "-privacy"}>{t("automation.history.privacy")}</small>
      <div role="group" aria-label={t("automation.history.manage")}>
        <label htmlFor={id}>{t("automation.history.period")}</label>
        <select id={id} value={days} disabled={blocked} onChange={e => setDays(Number(e.target.value))}>
          {[...new Set([0, 1, 7, 30, 90, 365, days])].map(value => <option key={value} value={value}>{period(value)}</option>)}
        </select>
        <button type="button" aria-haspopup="dialog" disabled={blocked || stored === days} onClick={e => ask("retention", e.currentTarget)}>{t("automation.history.apply")}</button>
        <button type="button" aria-haspopup="dialog" disabled={blocked || !page?.total} onClick={e => ask("clear", e.currentTarget)}>{t("automation.history.clear")}</button>
      </div>
      <span ref={status} tabIndex={-1} role={problem ? "alert" : "status"}>{message}</span>
      <dialog ref={dialog} aria-labelledby={id + "-title"} aria-describedby={id + "-warning"} {...confirmationKeys(dismiss)}>
        <h3 id={id + "-title"}>{t(confirmation?.action === "clear" ? "automation.history.clear" : "automation.history.apply")}</h3>
        <p id={id + "-warning"}>{confirmation?.action === "clear"
          ? t("automation.history.clearWarning", { n: confirmation.total })
          : t("automation.history.periodWarning", { period: period(confirmation?.days ?? 0) })}</p>
        <button type="button" aria-keyshortcuts="Escape" onClick={dismiss}>{t("automation.history.cancel")}</button>
        <button type="button" aria-describedby={id + "-warning"} onClick={() => void manage()}>{t(confirmation?.action === "clear" ? "automation.history.confirmClear" : "automation.history.confirmApply")}</button>
      </dialog>
    </div>
  );
}
