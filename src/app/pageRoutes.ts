import { createElement, lazy, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type PropsWithRef } from "react";
import { t, useI18n } from "../i18n";
import { isTauri } from "../features/bridge/ipc";
import { hasUnsavedDraftInput, missionDraftKey } from "../features/missions/createDraft";
import { useWorkbenchStore } from "../store/workbenchStore";

export function confirmPageNavigation(): boolean {
  const request = useWorkbenchStore.getState().missionCreate;
  if (!request || isTauri()) return true;
  const path = request.repositoryPath?.trim() ? request.repositoryPath : "";
  const key = missionDraftKey(path, request.goal, request.followUpOf, request.sameGoalOf, request.draftId);
  return !hasUnsavedDraftInput(key) || window.confirm(t("missions.create.leaveWarning"));
}

type PageComponent<Props> = (props: Props) => JSX.Element;

// 누르는 동안 코드만 읽고, 실제 전환은 기존 click과 Suspense에 맡긴다.
function pageRoute<Props extends object>(load: () => Promise<{ default: PageComponent<Props> }>) {
  type PageProps = Props & PropsWithRef<Props>;
  let request: ReturnType<typeof load> | undefined;
  let ready: PageComponent<Props> | undefined;
  const read = (): ReturnType<typeof load> => request ??= load().then(module => {
    ready = module.default;
    return module;
  }, () => {
    request = undefined;
    return { default: FailedPage };
  });
  let LazyPage = lazy(read);
  function FailedPage() {
    const { t } = useI18n();
    const back = useRef<HTMLButtonElement>(null);
    useEffect(() => {
      // lazy가 실패 화면을 캐시하므로 다음 진입에는 새로 읽는다.
      LazyPage = lazy(read);
      // WebKit에서는 숨겨진 워크벤치의 호출 버튼에 초점이 잠시 남을 수 있다.
      const active = document.activeElement;
      if (!useWorkbenchStore.getState().modal && (!active || active === document.body || !active.getClientRects().length)) {
        back.current?.focus();
      }
    }, []);
    return createElement("main", { className: "app-startup" },
      createElement("p", { id: "page-load-error", role: "alert" }, t("app.pageLoadFailed")),
      createElement("button", {
        ref: back,
        type: "button",
        "aria-describedby": "page-load-error",
        onClick: () => useWorkbenchStore.getState().setPage("terminal"),
      }, t("settings.return")),
    );
  }
  function prepare() {
    void read();
  }

  return {
    prepare,
    Page(props: PageProps) {
      // lazy는 이미 끝난 Promise도 처음에는 대기 화면을 그린다. 준비된 경우 곧바로
      // 진입하고, 열린 동안에는 같은 컴포넌트를 유지해 화면 상태를 보존한다.
      const [Component] = useState(() => ready ?? LazyPage);
      return createElement<PageProps>(Component, props);
    },
    buttonEvents: {
      onPointerDown(event: PointerEvent<HTMLButtonElement>) {
        if (event.isPrimary && event.button === 0) prepare();
      },
      onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
        // Space는 키를 놓을 때 click이 발생한다.
        if (event.key === " " && !event.repeat) prepare();
      },
    },
  };
}

// Chromium은 실패한 모듈 URL도 캐시한다. 재진입 시 같은 디렉터리의 해당 화면 청크만 다시 요청한다.
export function retryablePageImport<T>(load: () => Promise<T>, filename: RegExp, sourceDir = "./") {
  let retry: URL | undefined;
  let attempt = 0;
  return async (): Promise<T> => {
    if (retry) {
      retry.searchParams.set("retry", String(++attempt));
      return import(/* @vite-ignore */ retry.href);
    }
    try {
      return await load();
    } catch (error) {
      const file = error instanceof TypeError && error.message.match(filename);
      if (file) {
        const dir = file[1].endsWith(".tsx") ? sourceDir : "./";
        retry = new URL(dir + file[1], import.meta.url);
      }
      throw error;
    }
  };
}

const loadLayout = retryablePageImport(() => import("./LayoutEditorPage"), /\/(LayoutEditorPage(?:-[\w-]+\.js|\.tsx))(?:\?[^\s]*)?$/);
const loadSettings = retryablePageImport(() => import("./SettingsPage"), /\/(SettingsPage(?:-[\w-]+\.js|\.tsx))(?:\?[^\s]*)?$/);
const loadAutomation = retryablePageImport(
  () => import("../features/automation/AutomationPagePlainTab"),
  /\/(AutomationPagePlainTab(?:-[\w-]+\.js|\.tsx))(?:\?[^\s]*)?$/,
  "../features/automation/",
);

export const { Page: LayoutEditorPage } = pageRoute(
  async () => ({ default: (await loadLayout()).LayoutEditorPage }),
);
export const { Page: SettingsPage, buttonEvents: settingsPageEvents, prepare: prepareSettingsPage } = pageRoute(
  async () => ({ default: (await loadSettings()).SettingsPage }),
);
export const { Page: AutomationPage, buttonEvents: automationPageEvents, prepare: prepareAutomationPage } = pageRoute(
  async () => ({ default: (await loadAutomation()).AutomationPagePlainTab }),
);
