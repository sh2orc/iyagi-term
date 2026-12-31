import { useEffect, useMemo, useRef, useState } from "react";
import type { AutomationHistoryQuery } from "../../generated/AutomationHistoryQuery";
import type { AutomationHistorySlice as Slice } from "../../generated/AutomationHistorySlice";
import type { AutomationChangedPayload as Entry } from "../../generated/AutomationChangedPayload";
import type { DaemonClient } from "../daemon/client";
import { auditText, detailText, maskEntry } from "./auditMask";
import { HISTORY_LIMIT, historyStatus } from "./auditHistory";

type Reader = Pick<DaemonClient, "automationHistoryQuery">;
type Filter = Partial<AutomationHistoryQuery>;
type Cursor = { before?: string; start: number };
const initial: Cursor[] = [{ start: 0 }];

export type HistoryPageStatus = "loading" | "failed" | "ready" | "pending";

// 실패한 조회만 현재 위치에서 다시 시도한다. 명시적인 초기화는 첫 페이지로 돌아간다.
export function historyPageRecovery(options: {
  status?: HistoryPageStatus;
  previous: boolean;
  hasPage: boolean;
  reset: () => void;
  refresh: () => void;
}) {
  const { status, previous, hasPage, reset, refresh } = options;
  const reload = () => { reset(); refresh(); };
  return {
    canGoBack: previous && (hasPage || status === "failed"),
    reload,
    reloadPage: status === "failed" ? refresh : reload,
  };
}

// 검색 실패 시 같은 데몬과 기록 버전의 선택지만 재사용한다. 결과 행은 반환하지 않는다.
export function failedHistoryQuery<R extends { revision?: string }, T>(
  request: R, previous?: { revision: string; catalog: T },
) {
  return { request, catalog: previous?.revision === request.revision ? previous?.catalog : undefined };
}

export function historyFilterCatalog<T>(
  client: object | null, revision: string | undefined,
  result?: { request: { client: object | null; revision?: string }; page?: { revision: string }; catalog?: T },
): T | undefined {
  if (!revision || !client || result?.request.client !== client) return;
  if (result.request.revision === revision || result.page?.revision === revision) return result.catalog;
}

export function useAuditPage(client: Reader | null, revision: string | undefined, filter: Filter) {
  const [navigation, navigate] = useState<{ client: Reader | null; revision?: string; filter: Filter; stack: Cursor[] }>();
  const stack = navigation?.client === client && navigation.revision === revision && navigation.filter === filter
    ? navigation.stack : initial;
  const cursor = stack[stack.length - 1];
  const [retry, refresh] = useState(0);
  const request = useMemo(() => ({ client, revision, filter, cursor, retry }), [client, revision, filter, cursor, retry]);
  const cache = useRef<{ client: Reader; page: Slice }>();
  const [result, setResult] = useState<{ request: typeof request; page?: Slice; catalog?: Slice["catalog"] }>();
  useEffect(() => {
    if (!client?.automationHistoryQuery || !revision) {
      cache.current = undefined;
      setResult(undefined);
      return;
    }
    let ignore = false;
    const read = client.automationHistoryQuery.bind(client);
    const previous = cache.current?.client === client ? cache.current.page : undefined;
    void (async () => {
      try {
        const reuse = previous?.revision === revision;
        const query = { ...filter, before: cursor.before };
        let page = await read(reuse ? query : { ...query, catalog_offset: 0 });
        if (ignore) return;
        if (reuse && page.revision !== revision) {
          page = await read({ ...query, catalog_offset: 0 });
          if (ignore) return;
        }
        let offset = page.catalog_next;
        const catalog = previous?.revision === page.revision ? previous.catalog : [...page.catalog];
        while (offset != null) {
          if (offset <= 0 || offset >= HISTORY_LIMIT) throw new Error("Invalid history catalog");
          const next = await read({ catalog_offset: offset, revision: page.revision });
          if (ignore) return;
          if (next.catalog_next != null && next.catalog_next <= offset) throw new Error("Repeated history catalog");
          catalog.push(...next.catalog);
          offset = next.catalog_next;
        }
        const existing = new Map(previous?.history.map(e => [e.event_id, e]));
        const history = page.history.map(entry => existing.get(entry.event_id) ?? maskEntry(entry));
        cache.current = { client, page: { ...page, catalog, history } };
        setResult({ request, page: cache.current.page, catalog });
      } catch {
        if (!ignore) setResult(failedHistoryQuery(request, previous));
      }
    })();
    return () => { ignore = true; };
  }, [request, client, revision, filter, cursor]);
  // Keep expanded rows and keyboard focus during a background refresh.
  // An empty page has no focus to preserve. Wait for the new result before showing "no matches".
  const prior = result?.request;
  const page = revision && prior?.client === client && prior.filter === filter
    && prior.cursor === cursor && prior.retry === retry
    && (prior === request || result?.page?.history.length) ? result?.page : undefined;
  const catalog = historyFilterCatalog(client, revision, result);
  const status: HistoryPageStatus | undefined = !revision ? undefined : result?.request !== request ? "loading" : !page ? "failed"
    : page.pending_save ? "pending" : "ready";
  return {
    page, catalog, status, start: cursor.start, previous: stack.length > 1,
    back: () => navigate({ client, revision, filter, stack: stack.slice(0, -1) }),
    next: () => {
      if (page?.next_before) navigate({ client, revision, filter, stack: [...stack, { before: page.next_before, start: cursor.start + page.history.length }] });
    },
    ...historyPageRecovery({
      status, previous: stack.length > 1, hasPage: !!page,
      reset: () => navigate(undefined), refresh: () => refresh(n => n + 1),
    }),
  };
}

// 데몬 조회는 취소 신호를 받지 않는다. 응답이 지연돼도 취소 즉시 대기를 끝내고 늦은 응답은 무시한다.
function readAuditPage(client: Reader, query: Filter, signal: AbortSignal) {
  signal.throwIfAborted();
  let onAbort: () => void;
  const page = new Promise<Slice>((resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    client.automationHistoryQuery!(query).then(resolve, reject);
  });
  return page.finally(() => signal.removeEventListener("abort", onAbort));
}

// Only explicit exports and expanded proposal details can walk multiple pages.
// An expired snapshot never produces a silently truncated file.
export async function collectAudit(client: Reader, filter: Filter, revision: string, signal: AbortSignal) {
  const rows: Entry[] = [];
  const seen = new Set<string>();
  let before: string | undefined;
  do {
    const page = await readAuditPage(client, { ...filter, before, revision }, signal);
    signal.throwIfAborted();
    if (page.revision !== revision || page.pending_save || page.matched > HISTORY_LIMIT) throw new Error("Audit changed");
    for (const item of page.history) {
      if (!item.event_id || seen.has(item.event_id)) throw new Error("Invalid audit ID");
      seen.add(item.event_id);
      rows.push(maskEntry(item));
    }
    before = page.next_before ?? undefined;
    if (before ? !page.history.length || rows.length >= page.matched : rows.length !== page.matched) {
      throw new Error("Incomplete audit");
    }
  } while (before);
  return rows;
}

export function useProposal(client: Reader | undefined, revision?: string, proposal?: string) {
  const [result, setResult] = useState<{ revision: string; proposal: string; rows?: Entry[] }>();
  useEffect(() => {
    if (!proposal || !client || !revision) return;
    const controller = new AbortController();
    void collectAudit(client, { proposal_id: proposal, oldest_first: true }, revision, controller.signal)
      .then(rows => { if (!controller.signal.aborted) setResult({ revision, proposal, rows }); })
      .catch(() => { if (!controller.signal.aborted) setResult({ revision, proposal }); });
    return () => controller.abort();
  }, [client, revision, proposal]);
  return result && result.revision === revision && result.proposal === proposal ? result : undefined;
}

function csvCell(value: unknown) {
  const text = String(value ?? "");
  // Quoting alone does not prevent a spreadsheet from evaluating a formula.
  let start = 0;
  while (start < text.length && (text.charCodeAt(start) < 32 || /\s/u.test(text[start]))) start++;
  const safe = /^[\t\r\n]/u.test(text) || /^[=+@\-＝＋＠－]/u.test(text.slice(start)) ? "'" + text : text;
  return '"' + safe.replaceAll('"', '""') + '"';
}

export function serializeAudit(entries: Entry[], format: "csv" | "json"): string {
  // Explicit allowlist excludes review credentials, prompts and future fields.
  const safe = (value?: string | null) => value ? auditText(value) : null;
  // A detail is masked the way the history row shows it: the plain mask also hid the fixed key-store failure sentence.
  const cause = (value?: string | null) => value ? detailText(value) : null;
  const rows = entries.map(item => {
    const e = maskEntry(item);
    const version = e.config_version;
    return {
      at_utc: new Date(e.at_ms).toISOString(), event_id: safe(e.event_id), proposal_id: safe(e.audit?.proposal_id),
      rule_id: safe(e.rule_id), name: safe(e.name), session_id: safe(e.session_id), status: safe(historyStatus(e)),
      change: safe(e.change), reason_code: safe(e.reason_code), detail: cause(e.detail), text: safe(e.text),
      trigger: safe(e.audit?.trigger), submit: typeof e.audit?.submit === "boolean" ? e.audit.submit : null,
      feedback: safe(e.audit?.feedback), duplicate: e.audit?.duplicate ?? null,
      config_version: version != null && Number.isInteger(version) && version >= 0 && version <= 0xffff_ffff ? version : null,
      risk: e.audit?.safety?.risk ?? null,
      action: e.audit?.safety?.action ?? null, policy_reason: e.audit?.safety?.reason ?? null,
      confidence: e.audit?.safety?.confidence ?? null, min_confidence: e.audit?.safety?.min_confidence ?? null,
      successes: e.audit?.safety?.successes ?? null,
    };
  });
  if (format === "json") return JSON.stringify(rows, null, 2);
  if (!rows.length) return "";
  return "\uFEFF" + [Object.keys(rows[0]), ...rows.map(row => Object.values(row))]
    .map(cells => cells.map(csvCell).join(",")).join("\r\n") + "\r\n";
}
