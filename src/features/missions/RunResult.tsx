import { useRef, useState } from "react";
import type { ArtifactRef } from "../../generated/ArtifactRef";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { useArtifactText } from "./viewUtils";

export function taskActionLabel(task: Task, label: string) {
  return { "aria-label": `${label} · ${task.title}`, children: label };
}

export function RunResult({ task, artifact }: { task: Task; artifact: ArtifactRef }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const result = useArtifactText(expanded ? artifact : null, attempt);
  const label = taskActionLabel(task, t("missions.board.runResult"));
  return <>
    <button type="button" ref={trigger} aria-expanded={expanded} onClick={() => setExpanded(!expanded)} {...label} />
    {expanded && (result.error ? <div role="alert">
      {t("missions.board.runResultError")}{" "}
      <button type="button" onClick={() => { trigger.current?.focus(); setAttempt(n => n + 1); }}
        {...taskActionLabel(task, t("missions.common.retry"))} />
    </div> : result.text === null ? <span role="status">{t("missions.result.candidateLoading")}</span>
      : <pre className="orchestration-result" tabIndex={0} role="region" aria-label={label["aria-label"]}>
        {result.text.trim() ? result.text : t("missions.board.runResultEmpty")}
      </pre>)}
  </>;
}
