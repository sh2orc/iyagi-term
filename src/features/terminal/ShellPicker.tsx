/**
 * 셸 프로필 선택 UI(Workbench 헤더): `+ Terminal` 본체 + ▾ 드롭다운.
 * 프로필 클릭 = 그 셸로 새 터미널, "기본으로 설정" = 저장된 기본 프로필.
 */

import { useContext, useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { ControllerContext } from "../../app/controllerContext";
import { useSurfaceFocus } from "../../app/focusTerminal";
import { useShellProfileStore } from "../../stores/shellProfileStore";
import type { Platform } from "./shortcuts";
import { detectShellProfiles } from "./shellDeps";
import { profileDisplayLabel, resolveProfile, type ShellProfile } from "./shellProfiles";
import { HostSelect } from "../hosts/HostSelect";
import type { HostClientManager } from "../bridge/hostClients";
import { useWorkbenchStore } from "../../store/workbenchStore";

export interface ShellPickerProps {
  platform: Platform;
  onNewTerminal: (shell: { program: string; argv: string[]; label: string }, hostId?: string) => void;
  hosts?: HostClientManager;
}

export function ShellPicker(props: ShellPickerProps): JSX.Element {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [hostId, setHostId] = useState(() => {
    const state = useWorkbenchStore.getState();
    return state.focusedLeafId ? state.panes[state.focusedLeafId]?.hostId ?? "local" : "local";
  });
  const [builtin, setBuiltin] = useState<ShellProfile[] | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  // 마우스로 열면 초점이 메뉴 안의 첫 항목으로(Esc로 바로 닫고 Tab으로 오가게 — pane ⋯ 메뉴와
  // 같다), 닫혀 초점이 사라지면(항목을 고르면 그 단추가 사라진다) 키보드로 연 경우 이
  // 단추로, 아니면 보고 있는 터미널로 돌려간다. macOS WebKit의 Tab 탐색을 위해
  // 트리거와 메뉴 안의 각 버튼에 tabIndex를 명시한다.
  const controller = useContext(ControllerContext);
  useSurfaceFocus(open, controller, toggle, menu);

  const defaultId = useShellProfileStore((s) => s.defaultProfileId);
  const custom = useShellProfileStore((s) => s.custom);
  const setDefault = useShellProfileStore((s) => s.setDefault);
  const profiles = [...(builtin ?? []), ...custom];
  const selected = builtin === null
    ? custom.find(profile => profile.id === defaultId)
    : resolveProfile(profiles, defaultId);

  useEffect(() => {
    let alive = true;
    void detectShellProfiles(props.platform).then((detected) => {
      if (alive) setBuiltin(detected);
    });
    return () => {
      alive = false;
    };
  }, [props.platform]);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (!wrapRef.current?.contains(event.target as globalThis.Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const startWith = (profile: ShellProfile) => {
    setOpen(false);
    // 라벨은 화면 표시 언어로 번역해 넘긴다(pane 제목으로 쓰인다).
    const shell = { program: profile.program, argv: profile.argv, label: profileDisplayLabel(profile, t) };
    if (hostId === "local") props.onNewTerminal(shell);
    else props.onNewTerminal(shell, hostId);
  };

  const display = (profile: ShellProfile | null) => (profile ? profileDisplayLabel(profile, t) : "");
  const name = selected ? t("terminal.newTerminalWith", { label: display(selected) }) : t("terminal.newTerminal");
  return (
    <div className="shell-picker" ref={wrapRef}>
      {props.hosts ? <HostSelect manager={props.hosts} value={hostId} onChange={setHostId} /> : null}
      <button
        type="button"
        className="primary"
        disabled={!selected}
        aria-label={name}
        title={name}
        onClick={() => selected && startWith(selected)}
      >
        {/* 좁은 창에서는 "새 터미널 · "을 감추고 "+ zsh"만 보인다(workbench.css .toolbar-label-full). */}
        {selected ? (
          <>
            + <span className="toolbar-label-full">{t("terminal.newTerminal")} · </span>
            {display(selected)}
          </>
        ) : (
          `+ ${t("terminal.newTerminal")}`
        )}
      </button>
      <button
        ref={toggle}
        type="button"
        tabIndex={0}
        className="primary shell-picker-toggle"
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={t("terminal.choose")}
        onClick={() => {
          const state = useWorkbenchStore.getState();
          setHostId(state.focusedLeafId ? state.panes[state.focusedLeafId]?.hostId ?? "local" : "local");
          setOpen((v) => !v);
        }}
        // 마우스로 눌러도 초점을 가져가지 않는다(표시줄의 단추·벨과 같은 규칙) — 메뉴를
        // 열고 닫은 뒤에도 터미널이 입력을 그대로 받는다. 키보드로 여는 길은 그대로다.
        onMouseDown={(event) => event.preventDefault()}
      >
        ▾
      </button>
      {open ? (
        // tabIndex={-1}: "기본으로 저장"을 누르면 그 단추가 표시로 바뀌며 사라진다 — 초점을
        // 메뉴 틀로 옮겨 Esc(닫기)와 Tab(처음 항목부터)이 이어지게 한다. 항목에 두지 않는다:
        // Enter에 다른 셸이 뜨지 않게.
        <div ref={menu} className="shell-picker-menu" role="menu" aria-label={t("terminal.menu")} tabIndex={-1}>
          {profiles.length === 0 ? (
            <p className="shell-picker-empty">{t("terminal.noneDetected")}</p>
          ) : (
            profiles.map((profile) => (
              <div key={profile.id} className="shell-picker-item" role="menuitem">
                <button
                  type="button"
                  tabIndex={0}
                  className="shell-picker-start"
                  onClick={() => startWith(profile)}
                  title={`${profile.program} ${profile.argv.join(" ")}`.trim()}
                >
                  <span className="shell-picker-label">{display(profile)}</span>
                  {profile.detail ? <span className="shell-picker-detail">{profile.detail}</span> : null}
                </button>
                {defaultId === profile.id ? (
                  <span className="shell-picker-default" aria-label={t("terminal.defaultBadgeAria")}>
                    {t("terminal.defaultBadge")}
                  </span>
                ) : (
                  <button
                    type="button"
                    tabIndex={0}
                    className="shell-picker-setdefault"
                    onClick={() => {
                      setDefault(profile.id);
                      menu.current?.focus();
                    }}
                  >
                    {t("terminal.setDefault")}
                  </button>
                )}
              </div>
            ))
          )}
          <p className="shell-picker-note">{t("terminal.note")}</p>
        </div>
      ) : null}
    </div>
  );
}
