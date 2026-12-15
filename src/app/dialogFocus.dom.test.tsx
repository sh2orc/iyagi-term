import { afterEach, expect, it, vi } from "vitest";
import { keepTabInModal } from "./dialogFocus";

const dialog = document.createElement("div");
dialog.tabIndex = -1;

afterEach(() => {
  dialog.remove();
  dialog.replaceChildren();
});

function tab(shiftKey = false, cycleAll = true, pointed: Element | null = null) {
  const event = new KeyboardEvent("keydown", { key: "Tab", shiftKey, cancelable: true });
  keepTabInModal(event, dialog, pointed, cycleAll);
  return event.defaultPrevented;
}

it("긴 세션 목록에서 Tab과 Shift+Tab으로 이웃한 단추로 이동할 때 다른 행의 표시 여부를 검사하지 않는다", () => {
  document.body.append(dialog);
  const visible = vi.fn(() => true);
  const buttons = Array.from({ length: 200 }, () => {
    const button = dialog.appendChild(document.createElement("button"));
    button.checkVisibility = visible;
    return button;
  });
  buttons[100].focus();
  expect(tab()).toBe(true);
  expect(document.activeElement).toBe(buttons[101]);
  expect(tab(true)).toBe(true);
  expect(document.activeElement).toBe(buttons[100]);
  expect(visible.mock.calls.length).toBeLessThanOrEqual(4);
});

it("매 이동 때 숨김과 비활성 상태를 반영하고 양 끝에서 순환한다", () => {
  document.body.append(dialog);
  dialog.innerHTML = `
    <button>처음</button><button disabled>사용 불가</button>
    <div hidden><button>숨김</button></div><button tabindex="-1">제외</button>
    <button>중간</button><button>마지막</button>`;
  const [first, , , , middle, last] = dialog.querySelectorAll("button");
  middle.checkVisibility = () => false;
  first.focus();
  tab();
  expect(document.activeElement).toBe(last);
  tab();
  expect(document.activeElement).toBe(first);
  tab(true);
  expect(document.activeElement).toBe(last);
  middle.checkVisibility = () => true;
  tab(true);
  expect(document.activeElement).toBe(middle);
});

it("일반 모달 내부는 기본 Tab을 허용하고 초점이 밖에 있으면 마지막으로 누른 단추를 기준으로 이동한다", () => {
  document.body.append(dialog);
  dialog.innerHTML = "<button>처음</button><button>마지막</button>";
  const [first, last] = dialog.querySelectorAll("button");
  expect(tab(false, false, first)).toBe(true);
  expect(document.activeElement).toBe(last);
  expect(tab(true, false)).toBe(false);
  expect(tab(false, false)).toBe(true);
  expect(document.activeElement).toBe(first);
  dialog.replaceChildren();
  expect(tab()).toBe(true);
  expect(document.activeElement).toBe(dialog);
});
