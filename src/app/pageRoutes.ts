import { createElement, lazy, useEffect, useState, type KeyboardEvent, type PointerEvent, type PropsWithRef } from "react";
import { useI18n } from "../i18n";
import { useWorkbenchStore } from "../store/workbenchStore";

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
    // lazy가 실패 화면을 캐시하므로 다음 진입에는 새로 읽는다.
    useEffect(() => { LazyPage = lazy(read); }, []);
    return createElement("main", { className: "app-startup" },
      createElement("p", { role: "alert" }, t("app.pageLoadFailed")),
      createElement("button", {
        type: "button",
        onClick: () => useWorkbenchStore.getState().setPage("terminal"),
      }, t("settings.return")),
    );
  }
  function prepare() {
    void read();
  }

  return {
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

export const { Page: SettingsPage, buttonEvents: settingsPageEvents } = pageRoute(
  async () => ({ default: (await import("./SettingsPage")).SettingsPage }),
);
export const { Page: AutomationPage, buttonEvents: automationPageEvents } = pageRoute(
  async () => ({ default: (await import("../features/automation/AutomationPagePlainTab")).AutomationPagePlainTab }),
);
