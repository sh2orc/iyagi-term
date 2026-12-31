import { useRef, useState, type KeyboardEvent } from "react";
import type { ArtifactRef } from "../../generated/ArtifactRef";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { getMissionClient } from "./clientAccess";
import { useMissionConnectionStore } from "./missionConnection";
import { useArtifactText } from "./viewUtils";

export function taskActionLabel(task: Task, label: string) {
  return { "aria-label": `${label} · ${task.title}`, children: label };
}

export function RunResult({ task, artifact, active = true, attempt }: {
  task: Task; artifact: ArtifactRef; active?: boolean; attempt?: number;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [retryKey, setRetryKey] = useState(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const offline = useMissionConnectionStore(state => expanded && state.status === "disconnected");
  const result = useArtifactText(expanded ? artifact : null, retryKey, active);
  const waiting = result.text === null && (offline || (result.error && !getMissionClient()));
  const prefix = attempt === undefined ? "" : t("missions.team.attempt", { n: attempt }) + " · ";
  const label = taskActionLabel(task, prefix + t("missions.board.runResult"));
  const collapse = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing ||
      event.nativeEvent.keyCode === 229 || (!expanded && !event.repeat)) return;
    event.preventDefault();
    event.stopPropagation();
    // 접은 직후 버튼에 전달되는 키 반복으로 상위 상세 화면까지 닫지 않는다.
    if (event.repeat) return;
    trigger.current?.focus();
    setExpanded(false);
  };
  return <>
    <button type="button" ref={trigger} aria-expanded={expanded} aria-keyshortcuts={expanded ? "Escape" : undefined}
      onKeyDown={collapse} onClick={() => setExpanded(!expanded)} {...label} />
    {active && expanded && (result.expired ? <span role="status">{t("missions.error.code.contentExpired")}</span>
      : waiting ? <span role="status">{t("missions.board.runResultOffline")}</span>
      : result.error ? <div role="alert">
        {t("missions.board.runResultError")}{" "}
        <button type="button" onKeyDown={collapse} onClick={() => { trigger.current?.focus(); setRetryKey(n => n + 1); }}
          {...taskActionLabel(task, prefix + t("missions.common.retry"))} />
      </div> : result.text === null ? <span role="status">{t("missions.result.candidateLoading")}</span>
      : <pre className="orchestration-result" tabIndex={0} role="region" aria-label={label["aria-label"]} onKeyDown={collapse}>
        {result.text.trim() ? result.text : t("missions.board.runResultEmpty")}
      </pre>)}
  </>;
}
