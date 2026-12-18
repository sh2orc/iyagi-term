/**
 * "새 출력 ↓": 위로 스크롤해 지난 출력을 읽는 동안 아래에 새 출력이 오면 pane 오른쪽 아래에 띄운다.
 *
 * 터미널은 위로 올라가 있으면 새 출력에 끌려 내려가지 않는다(읽는 자리를 지킨다). 그래서 AI가 계속
 * 쓰고 있어도 화면에는 아무 일도 없어 보였고, 돌아가려면 끝까지 굴리거나 아무 키나 쳐야 했다. 누르면 맨
 * 아래로 가고 키보드를 터미널에 돌려준다. 맨 아래로 돌아오면(어떤 방법이든) 사라진다. 전체 화면 앱의
 * 대체 버퍼에는 스크롤백이 없어 뜨지 않는다.
 *
 * 출력마다 상태를 보지만 바뀔 때만 React에 알린다 — 맨 아래에서 흐르는 출력은 렌더를 만들지 않는다.
 */

import { useEffect, useRef, useState } from "react";
import { useController } from "../../app/controllerContext";
import { useI18n } from "../../i18n";
import { forwardTerminalWheel } from "./tabSwipeDom";
import "./newOutputButton.css";

interface Disposable {
  dispose(): void;
}

/** 버튼이 쓰는 xterm 표면. */
export interface ScrollableTerminal {
  readonly buffer: { readonly active: { readonly type: string; readonly viewportY: number; readonly baseY: number } };
  onScroll(listener: () => void): Disposable;
  onWriteParsed(listener: () => void): Disposable;
  scrollToBottom(): void;
  readonly element?: HTMLElement;
}

export interface NewOutputState {
  /** 위로 올라가 있다. */
  away: boolean;
  /** 올라가 있는 동안 아래에 출력이 왔다. */
  fresh: boolean;
}

export const AT_BOTTOM: NewOutputState = { away: false, fresh: false };

/** 다음 상태 — 같으면 같은 객체를 돌려준다. 출력은 화면을 위로 올리지 않으므로 쓰인 뒤 올라가 있으면 아래에 새 출력이 있다. */
export function nextNewOutputState(prev: NewOutputState, away: boolean, wrote: boolean): NewOutputState {
  const fresh = away && (prev.fresh || wrote);
  return prev.away === away && prev.fresh === fresh ? prev : { away, fresh };
}

function scrolledUp(terminal: ScrollableTerminal): boolean {
  const active = terminal.buffer.active;
  return active.type === "normal" && active.viewportY < active.baseY;
}

function scrollableTerminal(value: unknown): ScrollableTerminal | null {
  const terminal = value as Partial<ScrollableTerminal> | null | undefined;
  return terminal?.buffer && typeof terminal.onScroll === "function" && typeof terminal.onWriteParsed === "function"
    ? (terminal as ScrollableTerminal)
    : null;
}

// 탭을 떠나도 같은 xterm이 유지된다. 화면을 다시 열 때까지 읽지 않은 출력 여부만 기억한다.
const unreadTerminals = new WeakSet<ScrollableTerminal>();

export function NewOutputButton(props: { viewId: string }): JSX.Element | null {
  const { viewId } = props;
  const controller = useController();
  const { t } = useI18n();
  const [state, setState] = useState(() => ({ viewId, output: AT_BOTTOM }));
  const buttonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setState((previous) => previous.viewId === viewId && previous.output === AT_BOTTOM
      ? previous : { viewId, output: AT_BOTTOM });
    const terminal = scrollableTerminal(controller.registry.get(viewId)?.terminal);
    if (!terminal) return;
    let current = AT_BOTTOM;
    const update = (wrote: boolean): void => {
      const next = nextNewOutputState(current, scrolledUp(terminal), wrote);
      if (next === current) return;
      current = next;
      if (!next.fresh && buttonRef.current && document.activeElement === buttonRef.current) {
        terminal.element?.querySelector<HTMLTextAreaElement>("textarea")?.focus({ preventScroll: true });
      }
      setState({ viewId, output: next });
    };
    const subscriptions = [terminal.onScroll(() => update(false)), terminal.onWriteParsed(() => update(true))];
    update(unreadTerminals.has(terminal));
    return () => {
      if (current.fresh) unreadTerminals.add(terminal);
      else unreadTerminals.delete(terminal);
      for (const subscription of subscriptions) subscription.dispose();
    };
  }, [controller, viewId]);

  const fresh = state.viewId === viewId && state.output.fresh;
  const jumpToBottom = (): void => {
    const terminal = scrollableTerminal(controller.registry.get(viewId)?.terminal);
    terminal?.scrollToBottom();
    terminal?.element?.querySelector<HTMLTextAreaElement>("textarea")?.focus();
  };
  return (
    <>
      <span className="new-output-sr-only" role="status" aria-live="polite" aria-atomic="true">
        {fresh ? t("terminal.newOutputBelow") : ""}
      </span>
      {fresh && <button
      ref={buttonRef}
      type="button"
      className="new-output-below"
      title={t("terminal.newOutputBelow.title")}
      // 누르는 동안 초점을 터미널에 둔다 — 키보드로 누르면 onClick이 돌려준다.
      onMouseDown={(event) => event.preventDefault()}
      onClick={jumpToBottom}
      // 버튼은 터미널 위에 떠 있다 — 그 자리에서 굴려도 터미널이 스크롤되게 휠을 넘겨준다.
      onWheel={(event) => {
        const screen = scrollableTerminal(controller.registry.get(viewId)?.terminal)?.element?.querySelector(".xterm-screen");
        if (screen) forwardTerminalWheel(screen, event.nativeEvent);
      }}
    >
      {t("terminal.newOutputBelow")}
    </button>}
    </>
  );
}
