/**
 * TerminalView: mounts the registry-owned terminal into this pane's DOM.
 *
 * Lifecycle contract (04-ui.md §4, U09): the effect only acquires/mounts and
 * unmounts DOM+subscriptions. Session creation/kill never happens here, so
 * React StrictMode's mount→cleanup→mount yields exactly one terminal and
 * zero duplicate launches.
 */

import { useEffect, useLayoutEffect, useRef } from "react";
import { useController } from "../../app/controllerContext";
import { refocusActiveTerminal } from "../../app/focusTerminal";
import { NewOutputButton } from "./NewOutputButton";
import { copyOnSelectFailedMessage, copySelectionOnRelease } from "./copyOnSelect";
import "@xterm/xterm/css/xterm.css";

const usePrePaintEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

export function TerminalView(props: { viewId: string }): JSX.Element {
  const { viewId } = props;
  const controller = useController();
  const pending = controller.registry.prepareTerminal?.();
  if (pending) throw pending;
  const hostRef = useRef<HTMLDivElement>(null);
  const pendingCopyCleanup = useRef<(() => void) | null>(null);

  // A split reparents the existing pane. In the browser, move the registry-
  // owned xterm DOM during the layout phase so an empty host is never painted.
  usePrePaintEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const entry = controller.registry.acquire(viewId);
    entry.mount(host);
    // 첫 import를 기다리는 동안 탭 전환의 초점 복구가 이미 끝났을 수 있다.
    if (document.activeElement === document.body) refocusActiveTerminal(controller);
    return () => {
      pendingCopyCleanup.current?.();
      pendingCopyCleanup.current = null;
      // DOM + subscriptions only — 세션과 xterm 인스턴스는 유지된다.
      entry.unmount(host);
    };
  }, [viewId, controller]);

  return (
    <>
      <div
        className="terminal-view"
        ref={hostRef}
        onMouseDown={(event) => {
          // 왼쪽 버튼을 누른 채 다른 버튼을 눌러도 진행 중인 선택의 복사 대기를 유지한다.
          if (event.button !== 0 && (event.buttons & 1) !== 0) return;
          pendingCopyCleanup.current?.();
          pendingCopyCleanup.current = copySelectionOnRelease(
            event,
            controller.registry.get(viewId)?.terminal,
            () => controller.toast(copyOnSelectFailedMessage()),
          ) ?? null;
        }}
      />
      <NewOutputButton viewId={viewId} />
    </>
  );
}
