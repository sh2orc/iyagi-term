import { memo } from "react";
import { useI18n } from "../../i18n";
import "./fileChangeApproval.css";

interface Change { path: string; diff: string; kind: { type: "add" | "delete" | "update"; move_path?: string | null } }
export interface FileChangeRequest { reason: string | null; grant_root: string | null; details_available: boolean; changes: Change[] | null }

export function approvalText(text: string | null | undefined): string | null | undefined {
  if (!text) return text;
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === "object" && "question" in value && typeof value.question === "string") return value.question;
  } catch { /* Older approvals can be plain text. */ }
  return text;
}

export function fileChangeRequest(text: string | null | undefined): FileChangeRequest | null {
  if (!text) return null;
  try {
    const value = JSON.parse(text);
    if (value?.type !== "file_change") return null;
    // Keep malformed file-change requests classified as file changes so the
    // approval UI cannot mistake unavailable details for a plain question.
    const metadataValid = (value.reason === null || typeof value.reason === "string")
      && (value.grant_root === null || typeof value.grant_root === "string");
    const complete = metadataValid && value.details_available === true && Array.isArray(value.changes) && value.changes.length > 0
      && value.changes.every((c: Change) => c && typeof c.path === "string" && c.path.trim() !== "" && typeof c.diff === "string"
        && c.kind && ["add", "delete", "update"].includes(c.kind.type)
        && (c.kind.move_path == null || (typeof c.kind.move_path === "string" && c.kind.move_path.trim() !== "")));
    return { reason: typeof value.reason === "string" ? value.reason : null,
      grant_root: typeof value.grant_root === "string" ? value.grant_root : null,
      details_available: complete, changes: complete ? value.changes : null };
  } catch { return null; }
}

type DiffPart = { text: string; tone: "add" | "del" | "hunk" | null };

/**
 * Per-line diff tone. Codex sends a unified diff for updates (only lines after the first @@ are changes)
 * and the file body for adds and deletes, so every line of those is added or removed.
 */
export function diffLines(kind: Change["kind"]["type"], diff: string): DiffPart[] {
  let inHunk = false;
  return diff.split("\n").map((text) => {
    if (kind !== "update") return { text, tone: kind === "add" ? "add" : "del" };
    if (text.startsWith("@@")) {
      inHunk = true;
      return { text, tone: "hunk" };
    }
    return { text, tone: !inHunk ? null : text.startsWith("+") ? "add" : text.startsWith("-") ? "del" : null };
  });
}

// 같은 색이 이어지는 줄은 한 span으로 그려 긴 diff의 DOM과 레이아웃 비용을 줄인다.
function diffSpans(kind: Change["kind"]["type"], diff: string): DiffPart[] {
  const spans: DiffPart[] = [];
  for (const line of diffLines(kind, diff)) {
    const last = spans.at(-1);
    if (last && last.tone === line.tone) last.text += "\n" + line.text;
    else spans.push(line);
  }
  return spans;
}

// 승인 요청을 다시 파싱해도 유형과 본문이 같으면 줄 분석과 렌더링을 건너뛴다.
const FileDiff = memo(function FileDiff({ type, diff }: { type: Change["kind"]["type"]; diff: string }) {
  return <pre>{diffSpans(type, diff).map((span, index) => (
    <span key={index} className={span.tone ? `diff-${span.tone}` : undefined}>{index > 0 ? "\n" : ""}{span.text}</span>
  ))}</pre>;
});

export function FileChangeApproval({ request }: { request: FileChangeRequest }): JSX.Element {
  const { t } = useI18n();
  // 긴 diff는 이 상자 안에서 넘어간다(28em). 안에 초점 받을 것이 없어 WebKit(macOS 앱)에서는 키보드로 끝까지 볼 수 없었다 — 상자가 Tab을 받는다.
  return <div className="mission-file-approval" data-testid="file-change-approval" tabIndex={0}
    role="region" aria-label={t("missions.decision.fileChangeDetails")}>
    {request.reason ? <p>{request.reason}</p> : null}
    {request.grant_root != null ? <p className="mission-area-error">{t("missions.decision.grantRoot", { path: request.grant_root })}</p> : null}
    {!request.details_available ? <p className="mission-area-error">{t("missions.decision.fileDetailsMissing")}</p> : null}
    {request.changes?.map((change, index) => <div key={index}>
      <strong>{t(`missions.decision.file.${change.kind.type}`)}: <code>{change.path}</code></strong>
      {change.kind.move_path != null ? <p>{t("missions.decision.moveTo", { path: change.kind.move_path })}</p> : null}
      <FileDiff type={change.kind.type} diff={change.diff} />
    </div>)}
  </div>;
}
