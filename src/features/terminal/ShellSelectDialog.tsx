/**
 * 시작 터미널 선택 대화상자(첫 실행/기본 미지정): 감지된 셸 프로필 중
 * 하나를 고르면 그 셸로 pane 1개를 전체 창에 띄운다. "기본으로 저장"이
 * 켜져 있으면 다음 실행부터는 묻지 않고 바로 시작한다.
 *
 * 프로필 목록은 shellDeps 캐시에서 동기 초깃값을 즉시 보여주고, 탐지가
 * 끝나면 갱신한다(이 대화상자는 보통 탐지 완료 후 연 시점이라 캐시가
 * 이미 덥다).
 */

import { useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import type { Platform } from "./shortcuts";
import { cachedBuiltinProfiles, detectShellProfiles } from "./shellDeps";
import { profileDisplayLabel, resolveProfile, type ShellProfile } from "./shellProfiles";
import { useShellProfileStore } from "../../stores/shellProfileStore";

export interface ShellSelectDialogProps {
  platform: Platform;
  onCancel?: () => void;
  /** 프로필 선택 시: (선택한 프로필, 기본 저장 여부) */
  onPick: (profile: ShellProfile, saveDefault: boolean) => void;
}

export function ShellSelectDialog(props: ShellSelectDialogProps): JSX.Element {
  const { t } = useI18n();
  const custom = useShellProfileStore((s) => s.custom);
  const [builtin, setBuiltin] = useState(() => cachedBuiltinProfiles(props.platform));
  // 탐지 지연으로 임시 셸을 열 때 기존 기본값을 덮어쓰지 않는다.
  const [saveDefault, setSaveDefault] = useState(() => useShellProfileStore.getState().defaultProfileId === null);
  const list = useRef<HTMLDivElement>(null);
  const focusBeforeScan = useRef<Element | null>(null);

  useEffect(() => {
    let alive = true;
    void detectShellProfiles(props.platform).then((next) => {
      if (!alive) return;
      const active = document.activeElement;
      focusBeforeScan.current = list.current?.contains(active) ? active : null;
      setBuiltin(next);
    });
    return () => {
      alive = false;
    };
  }, [props.platform]);

  // 탐지 결과에서 사라진 임시 셸에 초점이 있었다면 새 목록에서 키보드 이동을 이어간다.
  useEffect(() => {
    const previous = focusBeforeScan.current;
    focusBeforeScan.current = null;
    if (!previous || previous.isConnected || document.activeElement !== document.body) return;
    list.current?.querySelector<HTMLButtonElement>(".shell-select-item")?.focus();
  }, [builtin]);

  const profiles = [...builtin, ...custom];
  // 늦게 감지된 기본 셸이 사용자가 옮긴 초점을 가져가지 않도록 첫 목록에서만 정한다.
  const [initialFocusId] = useState(() => resolveProfile(profiles, null)?.id);
  const pick = (profile: ShellProfile) => props.onPick(profile, saveDefault);

  return (
    <div className="shell-select">
      <h2 id="shell-select-title">{t("terminal.select.title")}</h2>
      <p className="muted" id="shell-select-hint">
        {t(saveDefault ? "terminal.select.body" : "terminal.select.once")}
      </p>
      {profiles.length === 0 ? (
        <p className="shell-select-empty" role="status">{t("terminal.select.empty")}</p>
      ) : (
        <div
          ref={list}
          className="shell-select-list"
          role="group"
          aria-label={t("terminal.menu")}
          aria-describedby="shell-select-hint"
          // 다른 탭으로 이동 목록처럼 위·아래 화살표로 셸 사이를 옮겨 다니고(끝에서는 멈춘다) Home·End로 처음·끝에 간다.
          onKeyDown={(event) => {
            // 창이 열리기 전부터 누른 Enter로 첫 셸이 기본값으로 저장되지 않게 한다.
            if (event.key === "Enter" && event.repeat) {
              event.preventDefault();
              return;
            }
            if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 ||
                event.altKey || event.ctrlKey || event.metaKey) return;
            if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
            const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(".shell-select-item"));
            const next = event.key === "Home" ? items[0]
              : event.key === "End" ? items[items.length - 1]
                : items[items.indexOf(event.target as HTMLButtonElement) + (event.key === "ArrowDown" ? 1 : -1)];
            event.preventDefault();
            next?.focus();
          }}
        >
          {profiles.map((profile) => (
            <button
              key={profile.id}
              type="button"
              className="shell-select-item"
              autoFocus={profile.id === initialFocusId}
              title={`${profile.program} ${profile.argv.join(" ")}`.trim()}
              onClick={() => pick(profile)}
            >
              <span className="shell-select-label">{profileDisplayLabel(profile, t)}</span>
              {profile.isDefault ? <span className="shell-select-detail">{t("terminal.select.systemDefault")}</span> : null}
              {profile.detail ? (
                <span className="shell-select-detail" aria-hidden={profile.labelKey === "terminal.shell.wsl"}>
                  {profile.detail}
                </span>
              ) : null}
            </button>
          ))}
        </div>
      )}
      <label className="shell-select-save" htmlFor="shell-select-default">
        <input
          id="shell-select-default"
          aria-describedby="shell-select-hint"
          type="checkbox"
          checked={saveDefault}
          onChange={(e) => setSaveDefault(e.target.checked)}
        />
        {t("terminal.select.save")}
      </label>
      {props.onCancel && <div className="modal-actions">
        <button type="button" aria-keyshortcuts="Escape" onClick={props.onCancel}>{t("terminal.close.cancel")}</button>
      </div>}
    </div>
  );
}
