import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { t } from "../../i18n";
import type { AutomationFieldRequest } from "../../generated/AutomationFieldRequest";
import type { AutomationPageClient } from "./AutomationPage";
import { registerCatalog } from "../../i18n/core";
import { automationPageCatalog } from "../../i18n/automationPageCatalog";
import { wireBytes } from "./fieldReport";
import { FieldReview } from "./FieldReview";

registerCatalog("automationPage", automationPageCatalog);

it.each(["corrected", "token=private-example"])("취소 직전 이벤트 없이 바뀐 값은 복구 시 검증과 민감값 보호를 거친다 (%s)", async value => {
  const automationFields = vi.fn(async ({ choices, submit }: AutomationFieldRequest) => {
    const text = choices[0]?.kind === "edit" ? choices[0].text : "original";
    // 데몬과 같은 전송 크기(JSON 인코딩)여야 reportError가 응답을 모순으로 보지 않는다.
    const bytes = wireBytes(text);
    return { text, bytes, submit, limit: 4000, confirmation: false, issue: null,
      rows: [{ bytes, issue: null, confidence: 50, accepted: 0, misses: 0 }] };
  });
  const client = { automationFields } as unknown as AutomationPageClient;
  const noop = () => {};
  function Editor() {
    const [open, setOpen] = useState(false);
    return <FieldReview client={client} rule="r" session="s" review="v" validationKey="k"
      context="test" text="original" submit applied={false} awaitingReview={false}
      reviewTextId="review" disabled={false} open={open} onOpen={setOpen} sectionRef={noop}
      onModified={noop} onFocusIssue={noop} scrollControl={noop} onMutation={noop} />;
  }

  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const el = document.body.appendChild(document.createElement("div"));
  const root = createRoot(el);
  const button = (label: string) => [...el.querySelectorAll("button")].find(b => b.textContent === label)!;
  const click = (label: string) => act(async () => button(label).click());
  try {
    await act(async () => root.render(<Editor />));
    await click(t("automation.fields.open"));
    const select = el.querySelector("select")!;
    act(() => {
      select.value = "edit";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click(t("automation.fields.preview"));
    const editor = el.querySelector("textarea")!;
    editor.setRangeText(value, 0, editor.value.length);
    await click(t("automation.fields.close"));
    expect(el.querySelector("textarea")).toBeNull();
    if (value !== "corrected") {
      expect(button(t("automation.fields.undoCancel"))).toBeUndefined();
      expect(automationFields).toHaveBeenCalledTimes(2);
      return;
    }
    await click(t("automation.fields.undoCancel"));
    expect(el.querySelector("textarea")?.value).toBe("corrected");
    expect(el.querySelector("pre")).toBeNull();
    expect(button(t("automation.fields.apply")).disabled).toBe(true);
    await click(t("automation.fields.preview"));
    expect(el.querySelector("pre")?.textContent).toBe("corrected");
    expect(button(t("automation.fields.apply")).disabled).toBe(false);
    expect(automationFields.mock.calls.map(([req]) => req.action)).toEqual(["preview", "preview", "preview"]);

    await click(t("automation.fields.close"));
    await click(t("automation.fields.open"));
    el.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked = false;
    await click(t("automation.fields.close"));
    await click(t("automation.fields.undoCancel"));
    expect(el.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(false);
    expect(el.querySelector("textarea")).toBeNull();
    expect(button(t("automation.fields.undoCancel"))).toBeUndefined();
  } finally {
    act(() => root.unmount());
    el.remove();
    vi.unstubAllGlobals();
  }
});
