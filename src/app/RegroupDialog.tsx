/**
 * "프로젝트별로 다시 묶기" 미리보기(04-ui.md §2-5).
 *
 * 배치를 통째로 바꾸는 동작이라 계획을 먼저 보여 준다: 결과 탭이 몇 개인지,
 * 각 탭이 완전히 그대로인지("그대로")·격자를 다시 짜는지("배치 정리")·
 * 이름만 프로젝트 이름으로 바뀌는지("이름 정리")·새로 생기는지("새 탭"),
 * 각 탭에 어떤 터미널이 들어가는지.
 * 계획은 대화상자를 연 시점의 것이고, 그사이 배치가 바뀌면 적용이
 * 실패한다(컨트롤러가 사유를 토스트로 알린다).
 */

import { useWorkbenchStore } from "../store/workbenchStore";
import { useController } from "./controllerContext";
import { useI18n } from "../i18n";
import { AgentIcon } from "../features/terminal/AgentIcon";
import { terminalDisplayTitle } from "../features/terminal/shellEnvironment";
import type { RegroupGroup, RegroupPlan } from "../features/terminal/regroup";

/**
 * 그룹 배지 4종: 새 탭 / 배치 정리(relayout — 이름이 같이 바뀔 수 있다) /
 * 이름 정리(renamed) / 그대로(완전히 손대지 않음).
 */
function regroupBadgeClass(group: RegroupGroup): "new" | "relayout" | "renamed" | "kept" {
  if (group.keepTabId === null) return "new";
  if (group.relayout) return "relayout";
  return group.renamed ? "renamed" : "kept";
}

function regroupBadgeKey(
  group: RegroupGroup,
): "regroup.new" | "regroup.relayout" | "regroup.renamed" | "regroup.kept" {
  return `regroup.${regroupBadgeClass(group)}`;
}

export function RegroupDialog({ plan }: { plan: RegroupPlan }): JSX.Element {
  const { t } = useI18n();
  const controller = useController();
  const closeModal = useWorkbenchStore((s) => s.closeModal);
  // panes는 스토어가 들고 있는 객체 그대로다(매 렌더 새로 만들지 않는다).
  const panes = useWorkbenchStore((s) => s.panes);

  const apply = () => {
    // 적용 결과(성공·실패)는 컨트롤러가 토스트로 알린다 — 대화상자는 먼저 닫는다.
    closeModal();
    controller.applyRegroup(plan);
  };

  return (
    <div className="regroup-dialog">
      <h2 id="regroup-title">{t("regroup.title")}</h2>
      <p id="regroup-description" className="muted">{t("regroup.description")}</p>
      {!plan.changed ? (
        // 방어적 경로 — 보통은 컨트롤러가 이 대화상자를 열지 않고 토스트만 띄운다.
        <>
          <p role="status">{t("regroup.noChange")}</p>
          <div className="modal-actions">
            <button type="button" autoFocus onClick={closeModal}>
              {t("notice.confirm")}
            </button>
          </div>
        </>
      ) : (
        <>
          <p id="regroup-summary" className="regroup-summary">
            {t("regroup.summary", { before: plan.tabsBefore, after: plan.tabsAfter })}
          </p>
          <ul className="regroup-list" tabIndex={0} aria-labelledby="regroup-summary">
            {plan.groups.map((group, index) => (
              <li className="regroup-group" key={group.keepTabId ?? `group-${index}`}>
                <span className="regroup-group-head">
                  {/* 이름과 터미널은 한 줄에서 잘린다 — 마우스를 올리면 전체를 보인다(잘린 채로는 어느 터미널인지 가릴 수 없었다). */}
                  <span className="regroup-group-title" title={terminalDisplayTitle(group.title)}>{terminalDisplayTitle(group.title)}</span>
                  <span className={`regroup-badge ${regroupBadgeClass(group)}`}>
                    {t(regroupBadgeKey(group))}
                  </span>
                </span>
                <span className="regroup-panes">
                  {group.leafIds.map((leafId) => {
                    const pane = panes[leafId];
                    const name = pane ? terminalDisplayTitle(pane.title) : leafId;
                    return (
                      <span className="regroup-pane" key={leafId} title={name}>
                        {pane?.agent ? <AgentIcon agent={pane.agent.agent} /> : null}
                        {name}
                      </span>
                    );
                  })}
                </span>
              </li>
            ))}
          </ul>
          <div className="modal-actions">
            {/* 미리보기를 연 Enter를 누른 채로 두면 그 반복이 초점을 받은 이 단추를 눌러, 계획을 보기도 전에 다시 묶였다. */}
            <button type="button" className="primary" autoFocus onClick={apply}
              onKeyDown={(event) => { if (event.key === "Enter" && event.repeat) event.preventDefault(); }}>
              {t("regroup.apply")}
            </button>
            <button type="button" onClick={closeModal}>
              {t("regroup.cancel")}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
