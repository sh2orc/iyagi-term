import { expect, test, type Locator, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

async function seedReviews(page: Page, submit: boolean, instructions: string[]) {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  await page.evaluate(async ({ submit, instructions }) => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    for (const [i, instruction] of instructions.entries()) {
      client.mockNextInstruction = instruction;
      const rule = await client.automationCreate({ spec: {
        name: i ? `선택 확인 ${i + 1}` : "선택 확인", trigger: { kind: "every", interval_ms: 60000 }, target: { kind: "all" },
        protected: true, writer: { goal: "리뷰" }, text: "", submit, pause_on_user_input: true,
        stop_phrase: "FINISHED",
      } });
      await client.automationUpdate({ rule_id: rule.rule_id, action: "fire_now" });
    }
  }, { submit, instructions });
  await page.locator(".automation-button").click();
}

async function openFields(page: Page, submit: boolean, confirmOriginal = false) {
  await seedReviews(page, submit, ["첫 지시\n빼야 할 지시\n수정할 지시"]);
  if (confirmOriginal) await page.locator(".automation-review-warning input").check();
  const form = page.getByRole("region", { name: /줄별 검토 및 수정/ });
  await form.getByRole("button", { name: "줄별 검토 및 수정" }).press("Enter");
  await expect(form.locator("fieldset").first()).toContainText("원안 신뢰도 50%");
  await expect(form.getByRole("button", { name: "편집 취소" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(form.getByLabel("1번 입력 처리")).toBeFocused();
  expect(await form.locator("select").first().evaluate((select: HTMLSelectElement) => select.labels?.[0]?.textContent)).toContain("1번 입력 처리");
  await expect(form.getByLabel("1번 입력 처리")).toHaveAccessibleDescription(/첫 지시.*50%/);
  return form;
}

test("줄별 검토에서 Home과 End로 양끝에 덧붙인 내용을 미리보고 그대로 적용한다", async ({ page }) => {
  const form = await openFields(page, false);
  await form.getByLabel("2번 입력 처리").selectOption("reject");
  await form.getByLabel("3번 입력 처리").selectOption("edit");
  const edit = form.getByLabel("3번 입력 수정");
  await edit.fill("검토");
  await edit.press("Home");
  await page.keyboard.insertText("먼저 ");
  await edit.press("End");
  await page.keyboard.insertText(" 후 보고");
  await expect(edit).toHaveValue("먼저 검토 후 보고", { timeout: 1000 });
  const apply = form.getByRole("button", { name: "선택 적용 · 선택 확인 · zsh", exact: true });
  await expect(apply).toBeDisabled();
  await form.getByRole("button", { name: "선택 검증" }).press("Enter");
  const expected = "첫 지시\n먼저 검토 후 보고";
  await expect(form.locator("pre")).toHaveText(expected);
  await apply.press("Enter");
  await expect(page.locator(".automation-review-text")).toHaveText(expected);
});

test("긴 예상 입력은 키보드로 끝까지 읽고 선택 검증으로 돌아간다", async ({ page, browserName }) => {
  await seedReviews(page, false, [Array.from({ length: 32 }, (_, i) => `지시 ${i + 1}`).join("\n")]);
  const form = page.getByRole("region", { name: /줄별 검토 및 수정/ });
  await form.getByRole("button", { name: "줄별 검토 및 수정" }).press("Enter");
  const preview = form.getByRole("status").locator("pre");
  await expect(preview).toContainText("지시 32");
  expect(await preview.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
  const check = form.getByRole("button", { name: "선택 검증" });
  await check.focus();
  await page.keyboard.press(browserName === "webkit" ? "Alt+Shift+Tab" : "Shift+Tab");
  await expect(preview).toBeFocused();
  await expect(preview).toHaveAccessibleName(/예상 입력/);
  await page.keyboard.press("End");
  await expect.poll(() => preview.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(1);
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  await expect(check).toBeFocused();
});

test("제안 8건의 256개 필드에서 입력한 줄만 갱신하고 32줄 전체를 검증한다", async ({ page }) => {
  const instructions = Array.from({ length: 8 }, (_, i) =>
    Array.from({ length: 32 }, (_, j) => `review ${i} line ${j + 1}`).join("\n"));
  await seedReviews(page, false, instructions);
  const open = page.getByRole("button", { name: "줄별 검토 및 수정", exact: true });
  await expect(open).toHaveCount(8);
  await open.evaluateAll(buttons => buttons.forEach(button => (button as HTMLButtonElement).click()));
  const reviews = page.locator(".automation-fields");
  await expect(reviews.locator("pre")).toHaveCount(8);
  await expect(reviews.locator("select")).toHaveCount(256);
  const first = reviews.first();
  const lines = (await first.locator("pre").innerText()).split("\n");
  await first.locator("select").nth(15).selectOption("edit");
  const input = first.locator("textarea");
  await input.focus();
  await input.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(el.value.length, el.value.length));

  // React는 제어된 select를 갱신할 때 options를 읽는다. 실행 시간 대신 실제로 접근한 칸을 센다.
  const probe = await page.evaluateHandle(() => {
    const selects = [...document.querySelectorAll<HTMLSelectElement>(".automation-fields select")];
    const get = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "options")!.get!;
    const touched = new Set<number>();
    selects.forEach((select, i) => Object.defineProperty(select, "options", {
      configurable: true,
      get() { touched.add(i + 1); return get.call(select); },
    }));
    return () => {
      selects.forEach(select => Reflect.deleteProperty(select, "options"));
      return [...touched];
    };
  });
  await input.pressSequentially(" updated");
  expect(await probe.evaluate(finish => finish())).toEqual([16]);
  lines[15] += " updated";
  await first.getByRole("button", { name: "선택 검증" }).press("Enter");
  await expect(first.locator("pre")).toHaveText(lines.join("\n"));
  await expect(reviews.locator("pre")).toHaveCount(8);
});

test("키보드로 제안을 검증해도 초점이 보이고 적용·복원 뒤 재승인한 내용만 한 번 전송한다", async ({ page, browserName }) => {
  await page.setViewportSize({ width: 1040, height: 760 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  const original = "first line\nsecond line\nthird line";
  const mac = await page.evaluate(async text => {
    // 네이티브 select의 키보드 문자 탐색으로 Edit와 Reject를 고른다.
    const language = "/src/i18n/index.ts";
    (await import(language)).useI18nStore.setState({ language: "en" });
    const client = window.__mockDaemon!.client as MockDaemonClient;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    client.mockNextInstruction = text;
    const path = "/src/features/terminal/shortcuts.ts";
    return (await import(path)).currentPlatform() === "darwin";
  }, original);
  const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
  const press = (key: string) => page.keyboard.press(key);
  // locator.press는 대상을 직접 포커스하므로 실제 탭 경로를 검사할 수 없다.
  const tabTo = async (target: Locator, key = tab) => {
    await expect(target).toBeVisible();
    // 중간 단추 수가 달라져도 화면을 벗어나거나 같은 요소로 순환하면 실패한다.
    const visited = await page.evaluateHandle(() => new Set<Element>());
    try {
      while (!await target.evaluate(el => el === document.activeElement)) {
        const advanced = await visited.evaluate(seen => {
          const active = document.activeElement;
          if (!active?.closest(".automation-page") || seen.has(active)) return false;
          seen.add(active);
          return true;
        });
        expect(advanced, `${key}로 ${target}까지 자동 입력 화면 안에서 이동`).toBe(true);
        await press(key);
      }
    } finally {
      await visited.dispose();
    }
    await expect(target).toBeFocused();
  };
  await press(mac ? "Meta+k" : "Control+k");
  await expect(page.getByRole("dialog").getByRole("combobox")).toBeFocused();
  await page.keyboard.insertText("Auto input");
  await expect(page.getByText("Auto input…", { exact: true })).toBeVisible();
  await press("Enter");
  await expect(page.locator("#automation-title")).toBeFocused();
  await press("Shift+?");
  const help = page.getByRole("dialog");
  await expect(help.getByRole("button")).toBeFocused();
  // 도움말의 keepTabInModal은 Alt 없이 누른 Tab을 직접 순환시킨다.
  await press("Tab");
  await expect(help.locator(".shortcut-help-list")).toBeFocused();
  await press("Tab");
  await expect(help.getByRole("button")).toBeFocused();
  await press("Escape");
  await expect(page.locator("#automation-title")).toBeFocused();

  await tabTo(page.getByRole("button", { name: "Set up AI auto input" }));
  await press("Enter");
  await expect(page.locator("#automation-goal")).toBeFocused();
  await page.keyboard.insertText("Review test output");
  await press(tab);
  await expect(page.locator("#automation-protected")).toBeFocused();
  await press("Space");
  await tabTo(page.locator('.automation-form button[type="submit"]'));
  await press("Enter");
  await expect(page.locator("[data-rule-status]")).toBeFocused();
  await press(tab);
  await expect(page.getByRole("button", { name: /^Draft now/ })).toBeFocused();
  await press("Enter");
  const draft = page.locator(".automation-review-text");
  const badge = page.locator(".automation-review-status");
  await expect(draft).toBeFocused();
  await expect(badge).toHaveAttribute("aria-live", "polite");
  await tabTo(page.locator(".automation-review-jump"), browserName === "webkit" ? "Alt+Shift+Tab" : "Shift+Tab");
  await press("Enter");
  await expect(draft).toBeFocused();

  const form = page.locator(".automation-fields");
  const apply = async () => {
    await tabTo(form.getByRole("button", { name: "Review and edit lines" }));
    await press("Enter");
    await expect(form.locator("pre")).toHaveText(original);
    await press(tab);
    await expect(form.locator("select").first()).toBeFocused();
    await press("Shift+?");
    await expect(form.getByRole("note").getByRole("button")).toBeFocused();
    await press("Escape");
    await expect(form.locator("select").first()).toBeFocused();
    await press("e");
    await press(tab);
    await expect(form.getByRole("textbox", { name: "Edit input 1", exact: true })).toBeFocused();
    await press("ControlOrMeta+a");
    await page.keyboard.insertText("reviewed");
    await tabTo(form.locator("select").nth(1));
    await press("r");
    for (const [index, decision] of ["Edit", "Reject", "Accept"].entries()) {
      const choice = form.getByRole("combobox", { name: `Decision for input ${index + 1}`, exact: true });
      await expect(choice.getByRole("option", { name: decision, selected: true })).toHaveCount(1);
    }
    await expect(form.getByRole("status").filter({ hasText: "Accepted 1 · Edited 1 · Excluded 1" }))
      .toHaveAttribute("aria-atomic", "true");
    const validate = form.getByRole("button", { name: "Validate selection" });
    await tabTo(validate);
    await press("Enter");
    await expect(form.locator("pre")).toHaveText("reviewed\nthird line");
    await expect(validate).toBeFocused();
    await expect(validate).toBeInViewport({ ratio: 1 });
    await press(tab);
    await expect(form.getByRole("button", { name: /^Apply selection · .+/ })).toBeFocused();
    await press("Enter");
    await expect(draft).toHaveText("reviewed\nthird line");
    await expect(draft).toBeFocused();
  };
  await apply();
  await tabTo(form.getByRole("button", { name: "Undo selection" }));
  await press("Enter");
  await expect(draft).toHaveText(original);
  await expect(draft).toBeFocused();
  await apply();
  await press(tab);
  await expect(page.locator(".automation-review-warning input")).toBeFocused();
  await press("Space");
  await press(tab);
  await expect(page.getByRole("button", { name: /^Approve and send/ })).toBeFocused();
  await press("Enter");
  await expect(badge).toHaveText("Approved");
  await expect(page.locator(".automation-phase")).toBeFocused();
  const history = await page.evaluate(async () => (await window.__mockDaemon!.client.automationList()).history);
  expect(history.filter(e => e.change === "fired").map(e => e.text)).toEqual(["reviewed\nthird line"]);
});

test("줄별 선택을 적용하고 전송 없이 되돌린 뒤 선택한 내용만 한 번 승인한다", async ({ page }) => {
  const form = await openFields(page, true);
  const original = page.locator(".automation-review-text");
  const apply = form.getByRole("button", { name: "선택 적용 · 선택 확인 · zsh", exact: true });
  const select = async () => {
    await form.getByLabel("2번 입력 처리").selectOption("reject");
    await form.getByLabel("3번 입력 처리").selectOption("edit");
    await form.getByLabel("3번 입력 수정").fill("새 지시");
    await expect(form.getByLabel("3번 입력 수정")).toHaveAccessibleDescription(/수정할 지시.*원안 신뢰도 50%/);
    const diff = form.getByRole("region", { name: "원안과 달라지는 내용" });
    await expect(diff).toBeVisible();
    await expect(diff.locator("del")).toHaveText(["빼야 할 지시", "수정할 지시"]);
    await expect(diff.locator("ins")).toHaveText("새 지시");
    await expect(form.locator("pre")).toHaveCount(0);
    await form.getByRole("checkbox").press("Space");
    await expect(form).toHaveAccessibleName(/Enter 없이 입력/);
    await expect(apply).not.toHaveAccessibleDescription(/입력 후 Enter/);
    await expect(apply).toBeDisabled();
    await expect(apply).toHaveAccessibleDescription(/승인 1개 · 수정 1개 · 제외 1개.*선택 검증/);
    await form.getByRole("button", { name: "선택 검증" }).press("Enter");
    await expect(form.locator("pre")).toHaveText("첫 지시\n새 지시");
    await expect(diff.locator("del")).toHaveText(["빼야 할 지시", "수정할 지시"]);
    await expect(diff.locator("ins")).toHaveText("새 지시");
    await expect(diff).toContainText("입력에서 제외");
    await expect(diff).toContainText("Enter를 누르지 않습니다");
    await expect(apply).toHaveAccessibleDescription(/원안과 달라지는 내용.*예상 입력/);
    await expect(form).toContainText("Enter 없이 입력");
    await apply.press("Enter");
    await expect(original).toHaveText("첫 지시\n새 지시");
    await expect(original).toBeFocused();
    await expect(page.getByRole("button", { name: /^입력만 승인/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /^입력만 승인/ })).toHaveAccessibleDescription(/새 지시.*되돌릴 수 있습니다/);
  };
  await expect(page.getByRole("button", { name: /^승인하고 전송/ })).toBeDisabled();
  await select();
  await form.getByRole("button", { name: "선택 적용 되돌리기" }).press("Enter");
  await expect(original).toHaveText("첫 지시\n빼야 할 지시\n수정할 지시");
  await expect(page.getByRole("button", { name: /^승인하고 전송/ })).toBeVisible();
  await form.getByRole("button", { name: "줄별 검토 및 수정" }).press("Enter");
  await select();
  const rule = page.locator(".automation-rule");
  await expect(rule).toContainText("0회");
  await rule.getByRole("checkbox").check();
  await page.getByRole("button", { name: /^입력만 승인/ }).press("Enter");
  await expect(rule).toContainText("1회");
  await expect(form).toHaveCount(0);
  const history = await page.evaluate(async () => (await window.__mockDaemon!.client.automationList()).history);
  expect(history.filter(e => e.change === "fired")).toMatchObject([{
    text: "첫 지시\n새 지시", audit: { submit: false, fields: ["accepted", "rejected", "edited"] },
  }]);
});

test("검증 요청 후 바뀐 줄은 느린 응답이 덮지 못하고 새 미리보기만 적용된다", async ({ page }) => {
  const form = await openFields(page, false);
  const gate = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const send = client.automationFields.bind(client);
    const calls: string[] = [];
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    client.automationFields = async request => {
      const first = request.choices[0];
      const count = calls.push(request.action + "/" + (first?.kind === "edit" ? first.text : first?.kind));
      const result = await send(request);
      if (count === 1) await held;
      return result;
    };
    return { calls, release };
  });
  await form.getByLabel("1번 입력 처리").selectOption("edit");
  await form.getByLabel("2번 입력 처리").selectOption("reject");
  const edit = form.getByLabel("1번 입력 수정");
  const preview = form.getByRole("button", { name: "선택 검증" });
  const apply = form.getByRole("button", { name: "선택 적용 · 선택 확인 · zsh", exact: true });
  await edit.fill("초안 A");
  await preview.press("Enter");
  await expect(form.getByText("검토본 확인 중…")).toBeVisible();
  await expect(edit).toBeDisabled();
  // 잠긴 칸도 브라우저의 범위 교체 API로 input 이벤트 없이 바뀔 수 있다.
  await edit.evaluate((el: HTMLTextAreaElement) => el.setRangeText("B", el.value.length - 1, el.value.length, "end"));
  await expect(edit).toHaveValue("초안 B");
  await gate.evaluate(state => state.release());
  await expect(form.getByRole("alert")).toContainText(/검증 중 입력이 바뀌어.*미리보기를 다시 생성/);
  await expect(form.getByText("검토본 확인 중…")).toHaveCount(0);
  await expect(preview).toHaveAccessibleDescription(/검증 중 입력이 바뀌어/);
  await expect(edit).toHaveValue("초안 B");
  await expect(edit).toBeEditable();
  await expect(edit).toHaveAccessibleDescription(/미리보기와 다른 입력/);
  await expect(form.getByLabel("2번 입력 처리")).toHaveValue("reject");
  await expect(form.locator("pre")).toHaveCount(0);
  await expect(form.locator(".automation-field-diff del")).toHaveText(["첫 지시", "빼야 할 지시"]);
  await expect(form.locator(".automation-field-diff ins")).toHaveText("초안 B");
  await expect(apply).toBeDisabled();
  await apply.evaluate((button: HTMLButtonElement) => button.click());
  expect(await gate.evaluate(state => state.calls)).toEqual(["preview/초안 A"]);
  await expect(page.locator(".automation-review-text")).toHaveText("첫 지시\n빼야 할 지시\n수정할 지시");
  await preview.press("Enter");
  await expect(form.getByRole("alert")).toHaveCount(0);
  await expect(form.locator("pre")).toHaveText("초안 B\n수정할 지시");
  await apply.press("Enter");
  await expect(page.locator(".automation-review-text")).toHaveText("초안 B\n수정할 지시");
  expect(await gate.evaluate(state => state.calls)).toEqual(["preview/초안 A", "preview/초안 B", "apply/초안 B"]);
});

test("검증 뒤 직접 교체한 줄은 이전 제안으로 덮지 않고 미리보기를 재생성한 뒤 한 번만 적용한다", async ({ page }) => {
  const form = await openFields(page, false);
  const requests = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const send = client.automationFields.bind(client);
    const actions: string[] = [];
    client.automationFields = async request => {
      actions.push(request.action);
      return send(request);
    };
    return actions;
  });
  const validate = form.getByRole("button", { name: "선택 검증" });
  const apply = form.getByRole("button", { name: "선택 적용 · 선택 확인 · zsh", exact: true });
  const second = form.getByLabel("2번 입력 처리");
  await second.selectOption("reject");
  await form.getByLabel("3번 입력 처리").selectOption("edit");
  const edit = form.getByLabel("3번 입력 수정");
  await edit.fill("수정 A");
  await validate.press("Enter");
  await expect(form.locator("pre")).toHaveText("첫 지시\n수정 A");
  await edit.fill("수정 B");
  await expect(apply).toBeDisabled();
  await validate.press("Enter");
  await expect(form.locator("pre")).toHaveText("첫 지시\n수정 B");
  // 브라우저가 input 이벤트를 발생시키지 않는 범위 교체로 검증본과 화면을 어긋나게 한다.
  await edit.evaluate((el: HTMLTextAreaElement) => el.setRangeText("C", el.value.length - 1, el.value.length, "end"));
  await expect(edit).toHaveValue("수정 C");
  await apply.press("Enter");
  await expect(form.getByRole("alert")).toContainText(/입력 충돌.*미리보기를 다시 생성/);
  await expect(validate).toBeFocused();
  await expect(validate).toHaveAccessibleDescription(/입력 충돌/);
  await expect(apply).toBeDisabled();
  await expect(form.locator("pre")).toHaveCount(0);
  await expect(form.locator(".automation-field-diff del")).toHaveText(["빼야 할 지시", "수정할 지시"]);
  await expect(form.locator(".automation-field-diff ins")).toHaveText("수정 C");
  await expect(page.locator(".automation-review-text")).toHaveText("첫 지시\n빼야 할 지시\n수정할 지시");
  await expect(second).toHaveValue("reject");
  await expect(edit).toHaveValue("수정 C");
  await expect(edit).toHaveAccessibleDescription(/미리보기와 다른 입력/);
  expect(await requests.jsonValue()).toEqual(["preview", "preview"]);
  await form.getByRole("button", { name: "3번 입력으로 이동" }).press("Enter");
  await expect(edit).toBeFocused();
  await validate.press("Enter");
  await expect(form.getByRole("alert")).toHaveCount(0);
  await expect(form.locator("pre")).toHaveText("첫 지시\n수정 C");
  await expect(form.locator("ins")).toHaveText("수정 C");
  await apply.press("Enter");
  await expect(page.locator(".automation-review-text")).toHaveText("첫 지시\n수정 C");
  expect(await requests.jsonValue()).toEqual(["preview", "preview", "preview", "apply"]);
});

test("검증된 차이에서 한 줄만 복원하면 나머지 선택은 유지하고 적용 전 다시 검증한다", async ({ page }) => {
  const form = await openFields(page, true);
  const second = form.getByLabel("2번 입력 처리");
  await second.selectOption("reject");
  await form.getByLabel("3번 입력 처리").selectOption("edit");
  await form.getByLabel("3번 입력 수정").fill("변경 유지");
  const validate = form.getByRole("button", { name: "선택 검증" });
  await validate.press("Enter");
  const diff = form.getByRole("region", { name: "원안과 달라지는 내용" });
  await expect(diff.getByRole("listitem").first()).toContainText("원안 신뢰도 50%");
  await expect(diff.getByRole("button", { name: "2번 입력만 원안으로 복원" })).toHaveAccessibleDescription(/빼야 할 지시.*입력에서 제외/);
  await expect(diff.getByRole("button", { name: "3번 입력만 원안으로 복원" })).toHaveAccessibleDescription(/수정할 지시.*변경 유지/);
  await diff.getByRole("button", { name: "2번 입력만 원안으로 복원" }).press("Enter");
  await expect(second).toBeFocused();
  await expect(second).toHaveValue("accept");
  await expect(form.getByLabel("3번 입력 수정")).toHaveValue("변경 유지");
  await expect(diff).toBeVisible();
  await expect(diff.locator("del")).toHaveText("수정할 지시");
  await expect(diff.locator("ins")).toHaveText("변경 유지");
  await expect(form.locator("pre")).toHaveCount(0);
  const apply = form.getByRole("button", { name: /^선택 적용(?: ·|$)/ });
  await expect(apply).toBeDisabled();
  await validate.press("Enter");
  await expect(form.locator("pre")).toHaveText("첫 지시\n빼야 할 지시\n변경 유지");
  await expect(diff.locator("del")).toHaveText("수정할 지시");
  await apply.press("Enter");
  await expect(page.locator(".automation-review-text")).toHaveText("첫 지시\n빼야 할 지시\n변경 유지");
  await expect(page.getByRole("button", { name: /^승인하고 전송/ })).toBeDisabled();
  await form.getByRole("button", { name: "선택 적용 되돌리기" }).press("Enter");
  await expect(page.locator(".automation-review-text")).toHaveText("첫 지시\n빼야 할 지시\n수정할 지시");
});

test("375×560에서 ? 도움말의 첫 안내부터 닫기 단추까지 가리지 않고 Esc로 검토를 이어간다", async ({ page }) => {
  const review = await openFields(page, true);
  const origin = review.getByLabel("1번 입력 처리");
  await page.setViewportSize({ width: 375, height: 560 });
  await expect(origin).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Shift+?");
  const note = review.getByRole("note", { name: "제안 검토 도움말" });
  const close = note.getByRole("button", { name: "닫기" });
  const steps = note.locator("p");
  await expect(close).toBeFocused();
  await expect(close).toBeInViewport({ ratio: 1 });
  await expect(steps).toContainText("줄마다 승인·수정·거부를 고른 뒤 선택 검증을 눌러 변경 전후와 Enter 전송 여부를 확인하세요.");
  await expect(steps).toBeInViewport({ ratio: 1 });
  // 닫기 단추만 보이고 첫 줄이 헤더 뒤에 숨는 경우를 줄마다 검사한다.
  expect(await steps.evaluate(el => {
    const body = el.closest(".automation-body")!.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(el);
    const lines = [...range.getClientRects()].filter(rect => rect.width > 0);
    return lines.length > 0 && lines.every(rect =>
      rect.top >= body.top && rect.bottom <= body.bottom && rect.left >= body.left && rect.right <= body.right &&
      el.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)));
  })).toBe(true);
  await page.keyboard.press("Escape");
  await expect(note).toHaveCount(0);
  await expect(origin).toBeFocused();
  await expect(origin).toBeInViewport({ ratio: 1 });
});

test("375px로 줄여도 검토 중인 수정 칸과 선택 영역이 보이고 다음 줄별 되돌리기로 이동한다", async ({ page, browserName }) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  const review = await openFields(page, true);
  await review.getByLabel("1번 입력 처리").selectOption("edit");
  const edit = review.getByLabel("1번 입력 수정");
  await edit.fill("검토 초안 A");
  await page.keyboard.press("Shift+ArrowLeft");
  const selection = () => edit.evaluate((el: HTMLTextAreaElement) => el.value.slice(el.selectionStart, el.selectionEnd));
  expect(await selection()).toBe("A");

  // 포커스나 스크롤을 직접 조작하면 한 열로 바뀔 때 화면 밖에 남는 결함을 놓친다.
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(edit).toBeFocused();
  await expect(edit).toBeInViewport({ ratio: 1 });
  expect(await edit.evaluate(el => {
    const box = el.getBoundingClientRect();
    const body = el.closest(".automation-body")!.getBoundingClientRect();
    return box.top >= body.top && box.bottom <= body.bottom &&
      el.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
  })).toBe(true);
  expect(await selection()).toBe("A");
  await page.keyboard.insertText("B");
  await expect(edit).toHaveValue("검토 초안 B");
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  const undo = review.getByRole("button", { name: "1번 입력 변경 되돌리기" });
  await expect(undo).toBeFocused();
  await expect(undo).toBeInViewport({ ratio: 1 });
  await expect(review.getByRole("button", { name: /^선택 적용(?: ·|$)/ })).toBeDisabled();
});

test.describe("터치 화면의 보호 모드", () => {
  test.use({ isMobile: true, hasTouch: true });

  test("390×844에서 보호 모드 라벨의 위아래 가장자리를 탭해 켜고 끈다", async ({ page }) => {
    await page.setViewportSize({ width: 844, height: 390 });
    await prepare(page);
    await page.locator(".automation-button").tap();
    await expect(page.locator(".automation-form")).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "AI 자동 입력 설정하기" }).tap();
    const checkbox = page.getByRole("checkbox", { name: "보호 모드", exact: true });
    const label = page.locator("label").filter({ has: checkbox });
    await expect(checkbox).not.toBeChecked();
    for (const enable of [true, false]) {
      await label.scrollIntoViewIfNeeded();
      const box = (await label.boundingBox())!;
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);
      const note = page.locator("#automation-protection-note");
      expect(box.y + box.height).toBeLessThanOrEqual((await note.boundingBox())!.y);
      await note.tap({ position: { x: 30, y: 2 } });
      await expect(checkbox).toBeChecked({ checked: !enable });
      await label.tap({ position: { x: box.width / 2, y: enable ? 2 : box.height - 2 } });
      await expect(checkbox).toBeChecked({ checked: enable });
    }
    expect(await page.locator(".automation-body").evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  });
});

test("375px에서 만들기 막대 뒤로 Tab 초점이 사라지지 않고 긴 제안을 가로 스크롤 없이 검토한다", async ({ page, browserName }) => {
  await page.setViewportSize({ width: 812, height: 375 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  await page.evaluate(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    client.mockNextInstruction = "review-" + "a".repeat(120) + "\n다음 지시";
  });
  await page.locator(".automation-button").click();
  await page.getByRole("button", { name: "AI 자동 입력 설정하기" }).click();
  await page.setViewportSize({ width: 375, height: 812 });
  await page.getByLabel(/^AI가 따라갈 목표/).fill("변경 검토");
  await page.getByRole("checkbox", { name: "보호 모드", exact: true }).check();
  const body = page.locator(".automation-body");
  const button = page.getByRole("button", { name: "작성한 규칙을 버전 관리로 가져오기" });
  const unobscured = (target: Locator) => target.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
  });
  // 글꼴이나 안내문 줄 수와 관계없이 다음 단추를 고정 막대 바로 뒤에 놓는다.
  await page.locator(".automation-advanced > summary").focus();
  await button.evaluate(el => {
    const scroller = el.closest(".automation-body")!;
    const footer = scroller.querySelector(".automation-form-actions")!.getBoundingClientRect();
    // 폼 끝에서는 막대가 본문 하단에서 떨어져 있으므로 고정될 위치를 기준으로 한다.
    const stickyTop = scroller.getBoundingClientRect().bottom - footer.height;
    scroller.scrollTop += el.getBoundingClientRect().top - stickyTop - 6;
  });
  expect(await unobscured(button)).toBe(false);
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  await expect(button).toBeFocused();
  await expect(button).toBeInViewport({ ratio: 1 });
  expect(await unobscured(button)).toBe(true);
  expect(await button.evaluate(el => el.getBoundingClientRect().bottom))
    .toBeLessThanOrEqual(await page.locator(".automation-form-actions").evaluate(el => el.getBoundingClientRect().top));
  expect(await body.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);

  await page.locator('.automation-form button[type="submit"]').click();
  await page.getByRole("button", { name: /^지금 작성/ }).click();
  const review = page.getByRole("region", { name: /줄별 검토 및 수정/ });
  await review.getByRole("button", { name: "줄별 검토 및 수정" }).click();
  await review.getByLabel("1번 입력 처리").selectOption("edit");
  const edited = "revision-" + "b".repeat(120);
  await review.getByLabel("1번 입력 수정").fill(edited);
  await review.getByRole("button", { name: "선택 검증" }).click();
  await expect(review.locator("pre")).toHaveText(edited + "\n다음 지시");
  const apply = review.getByRole("button", { name: /^선택 적용(?: ·|$)/ });
  await apply.scrollIntoViewIfNeeded();
  await expect(apply).toBeEnabled();
  expect(await unobscured(apply)).toBe(true);
  for (const region of [body, review]) {
    expect(await region.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  }
  await apply.click();
  await expect(page.locator(".automation-review-text")).toHaveText(edited + "\n다음 지시");
});

test("좁은 화면에서 합계 한도를 넘긴 수정 칸으로 돌아가 다른 줄을 유지한 채 다시 검증한다", async ({ page }) => {
  await page.setViewportSize({ width: 680, height: 540 });
  const form = await openFields(page, true);
  const preview = form.getByRole("button", { name: "선택 검증" });
  const apply = form.getByRole("button", { name: /^선택 적용(?: ·|$)/ });
  // 검토 본문 한도는 32KiB다(JSON 인코딩 바이트: UTF-8 + 따옴표 2 + 줄바꿈마다 1 더).
  // 3 × (10588 + 334) + 4 = 32770으로 2바이트 넘기고, 한 글자(3바이트)를 빼면 32767로 한도 안이다.
  const first = "가".repeat(10588);
  await form.getByLabel("1번 입력 처리").selectOption("edit");
  await form.getByLabel("1번 입력 수정").fill(first);
  await form.getByLabel("2번 입력 처리").selectOption("reject");
  await form.getByLabel("3번 입력 처리").selectOption("edit");
  const edit = form.getByLabel("3번 입력 수정");
  await edit.fill("나".repeat(334));
  await preview.press("Enter");
  const jump = form.getByRole("button", { name: "3번 입력으로 이동" });
  await expect(form.getByRole("alert")).toContainText("32770/32768바이트");
  await expect(jump).toHaveAccessibleDescription(/2바이트 이상 줄이세요/);
  await expect(apply).toBeDisabled();
  await jump.press("Enter");
  await expect(edit).toBeFocused();
  await expect(edit).toBeInViewport({ ratio: 1 });
  const header = page.locator(".automation-header");
  await expect(header).toBeInViewport({ ratio: 1 });
  expect(await edit.evaluate(el => el.getBoundingClientRect().top))
    .toBeGreaterThanOrEqual(await header.evaluate(el => el.getBoundingClientRect().bottom));
  await expect(edit).toHaveAccessibleDescription(/32770\/32768바이트/);
  await expect(edit).toHaveAttribute("aria-invalid", "true");
  await edit.fill("나".repeat(333));
  await expect(jump).toHaveCount(0);
  await expect(edit).toHaveAttribute("aria-invalid", "false");
  await expect(apply).toBeDisabled();
  await preview.press("Enter");
  await expect(form.locator("pre")).toHaveText(first + "\n" + "나".repeat(333));
  await expect(apply).toBeEnabled();
  await expect(page.locator(".automation-review-text")).toHaveText("첫 지시\n빼야 할 지시\n수정할 지시");
});

test("민감값은 숨기고 형식·교차 규칙 오류는 검증 후 수정할 수 있다", async ({ page }) => {
  const form = await openFields(page, false);
  await expect(form.getByRole("checkbox")).toBeDisabled();
  await form.getByLabel("1번 입력 처리").selectOption("edit");
  const input = form.getByLabel("1번 입력 수정");
  const validate = form.getByRole("button", { name: "선택 검증" });
  const apply = form.getByRole("button", { name: /^선택 적용(?: ·|$)/ });
  await input.fill("token=hidden-example");
  await expect(input).toHaveValue("");
  await expect(form.getByRole("alert")).toContainText("민감한 값");
  await expect(validate).toBeDisabled();
  await expect(page.locator("body")).not.toContainText("hidden-example");
  const maskedDiff = form.getByRole("region", { name: "원안과 달라지는 내용" });
  await expect(maskedDiff.locator("del")).toHaveText("첫 지시");
  await expect(maskedDiff.locator("ins")).toHaveText("[redacted]");
  await expect(input).toHaveAttribute("readonly", "");
  const recover = form.getByRole("button", { name: "1번 입력으로 이동" });
  const reset = form.getByRole("button", { name: "비밀값 없이 다시 입력" });
  await recover.press("Enter");
  await expect(reset).toBeFocused();
  await expect(reset).toHaveAccessibleDescription(/민감한 값/);
  await reset.press("Enter");
  await expect(input).toBeFocused();
  // 한 줄 한도도 32KiB다 — "가" 10,922자는 따옴표까지 꼭 32,768바이트이고 10,923자부터 넘는다.
  for (const [text, hint] of [["a\nb", "줄바꿈"], ["finished", "중지 문구"], ["가".repeat(10923), "32KiB"]]) {
    await input.fill(text);
    await validate.press("Enter");
    await expect(form.getByRole("alert")).toContainText(hint);
    await expect(input).toHaveAttribute("aria-invalid", "true");
    await expect(apply).toBeDisabled();
    await recover.press("Enter");
    await expect(input).toBeFocused();
  }
  await input.fill("안전한 수정");
  await expect(recover).toHaveCount(0);
  await validate.press("Enter");
  await expect(apply).toBeEnabled();
  await expect(validate).toBeFocused();
  await form.getByRole("button", { name: "편집 취소" }).press("Space");
  await expect(page.locator(".automation-review-text")).toHaveText("첫 지시\n빼야 할 지시\n수정할 지시");
});

test("빈 결과와 손상된 민감값 응답을 버리고 같은 편집본을 다시 검증해 적용한다", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const form = await openFields(page, false);
  const faults = ["empty", "type", "missing", "invalidJson", "wrongSubmit", "missingText", "disconnect"];
  const requests = await page.evaluateHandle(queue => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const fields = client.automationFields.bind(client);
    const actions: string[] = [];
    client.automationFields = async req => {
      actions.push(req.action);
      const fault = queue.shift();
      if (fault === "disconnect") throw new Error("connection closed");
      const report = await fields(req);
      if (fault === "invalidJson") return JSON.parse('{"rows":[');
      if (fault === "wrongSubmit") Object.assign(report, { submit: "false" });
      if (fault === "missingText") Reflect.deleteProperty(report, "text");
      if (fault === "empty") report.text = "";
      if (fault === "type" || fault === "missing") {
        report.issue = "sensitive";
        report.text = null;
        if (fault === "type") Object.assign(report.rows[2], { bytes: "private-response" });
        else Reflect.deleteProperty(report, "rows");
      }
      return report;
    };
    return actions;
  }, faults);
  const second = form.getByLabel("2번 입력 처리");
  const third = form.getByLabel("3번 입력 수정");
  const validate = form.getByRole("button", { name: "선택 검증" });
  const apply = form.getByRole("button", { name: /^선택 적용(?: ·|$)/ });
  await second.selectOption("reject");
  await form.getByLabel("3번 입력 처리").selectOption("edit");
  await third.fill("보존할 수정");
  for (const fault of faults) {
    await validate.press("Enter");
    const alert = form.getByRole("alert");
    const failed = fault === "invalidJson" || fault === "disconnect";
    await expect(alert).toContainText(failed ? "다시 시도하세요" : "적용을 막았습니다");
    await expect(alert).toContainText("선택 검증");
    await expect(validate).toBeEnabled();
    await expect(apply).toBeDisabled();
    await expect(form.locator("pre")).toHaveCount(0);
    await expect(form.locator(".automation-field-diff del")).toHaveText(["빼야 할 지시", "수정할 지시"]);
    await expect(form.locator(".automation-field-diff ins")).toHaveText("보존할 수정");
    await expect(second).toHaveValue("reject");
    await expect(third).toHaveValue("보존할 수정");
    await expect(third).toBeEditable();
    await expect(third).toHaveAttribute("aria-invalid", String(fault === "type"));
    if (fault === "type") {
      await expect(third).toHaveAccessibleDescription(/검증 결과가 누락되었거나 올바르지 않습니다/);
      await expect(form).not.toContainText("private-response");
      await form.getByRole("button", { name: "3번 입력으로 이동" }).press("Enter");
      await expect(third).toBeFocused();
    }
    await expect(page.locator(".automation-review-text")).toHaveText("첫 지시\n빼야 할 지시\n수정할 지시");
  }
  await validate.press("Enter");
  await expect(form.getByRole("alert")).toHaveCount(0);
  await expect(form.locator("pre")).toHaveText("첫 지시\n보존할 수정");
  await apply.press("Enter");
  await expect(page.locator(".automation-review-text")).toHaveText("첫 지시\n보존할 수정");
  expect(await requests.evaluate(actions => actions)).toEqual([...faults.map(() => "preview"), "preview", "apply"]);
  expect(errors).toEqual([]);
});

test("한 줄의 검증 상태가 빠지면 적용을 막고 제외·수정을 유지해 재검증한다", async ({ page }) => {
  const form = await openFields(page, false);
  const requests = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const fields = client.automationFields.bind(client);
    const actions: string[] = [];
    client.automationFields = async req => {
      actions.push(req.action);
      const report = await fields(req);
      if (actions.length === 1) Reflect.deleteProperty(report.rows[2], "issue");
      return report;
    };
    return actions;
  });
  const second = form.getByLabel("2번 입력 처리");
  const third = form.getByLabel("3번 입력 수정");
  const validate = form.getByRole("button", { name: "선택 검증" });
  const apply = form.getByRole("button", { name: /^선택 적용(?: ·|$)/ });
  await second.selectOption("reject");
  await form.getByLabel("3번 입력 처리").selectOption("edit");
  await third.fill("수정한 지시");
  await validate.press("Enter");
  await expect(form.getByRole("alert")).toContainText("적용을 막았습니다");
  await expect(validate).toHaveAccessibleDescription(/선택 검증을 다시/);
  await expect(apply).toBeDisabled();
  await expect(form.locator("pre")).toHaveCount(0);
  await expect(form.locator(".automation-field-diff del")).toHaveText(["빼야 할 지시", "수정할 지시"]);
  await expect(form.locator(".automation-field-diff ins")).toHaveText("수정한 지시");
  await expect(second).toHaveValue("reject");
  await expect(third).toHaveValue("수정한 지시");
  await expect(page.locator(".automation-review-text")).toHaveText("첫 지시\n빼야 할 지시\n수정할 지시");
  await validate.press("Enter");
  await expect(form.getByRole("alert")).toHaveCount(0);
  await expect(form.locator("pre")).toHaveText("첫 지시\n수정한 지시");
  await apply.press("Enter");
  await expect(page.locator(".automation-review-text")).toHaveText("첫 지시\n수정한 지시");
  expect(await requests.evaluate(actions => actions)).toEqual(["preview", "preview", "apply"]);
});

test("선택 적용 실패 안내가 적용 버튼에도 연결되고 재검증하면 해제된다", async ({ page }) => {
  await seedReviews(page, false, ["첫 지시\n둘째 지시"]);
  const form = page.getByRole("region", { name: /줄별 검토 및 수정/ });
  await form.getByRole("button", { name: "줄별 검토 및 수정" }).press("Enter");
  await form.getByLabel("2번 입력 처리").selectOption("reject");
  const validate = form.getByRole("button", { name: "선택 검증" });
  const apply = form.getByRole("button", { name: /^선택 적용/ });
  await validate.press("Enter");
  await expect(apply).toBeEnabled();
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const send = client.automationFields.bind(client);
    client.automationFields = async request => {
      if (request.action === "apply") throw new Error("offline");
      return send(request);
    };
  });
  await apply.press("Enter");
  const alert = form.getByRole("alert");
  const failure = /검토 상태를 확인할 수 없습니다.*선택 검증을 눌러/;
  await expect(alert).toBeVisible();
  await expect(alert).toContainText(failure);
  await expect(validate).toHaveAccessibleDescription(failure);
  await expect(apply).toBeDisabled();
  await expect(apply).toHaveAccessibleDescription(failure, { timeout: 1500 });
  await validate.press("Enter");
  await expect(apply).toBeEnabled();
  await expect(alert).toHaveCount(0);
  await expect(apply).not.toHaveAccessibleDescription(/검토 상태를 확인할 수 없습니다/);
});

test("검색으로 카드를 다시 열어도 적용과 복원 중에는 중복 요청을 막고 실패한 복원만 재시도한다", async ({ page }) => {
  const form = await openFields(page, false);
  await form.getByLabel("1번 입력 처리").selectOption("edit");
  await form.getByLabel("1번 입력 수정").fill("직접 수정");
  await form.getByLabel("2번 입력 처리").selectOption("reject");
  await form.getByRole("button", { name: "선택 검증" }).press("Enter");
  await expect(form.locator("pre")).toHaveText("직접 수정\n수정할 지시");
  const requests = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const send = client.automationFields.bind(client);
    const actions: string[] = [];
    let release!: () => void;
    let firstUndo = true;
    client.automationFields = async request => {
      actions.push(request.action);
      if (request.action === "undo" && firstUndo) {
        firstUndo = false;
        throw new Error("not committed");
      }
      if (request.action !== "preview") await new Promise<void>(resolve => { release = resolve; });
      return send(request);
    };
    return { actions, resume: () => release() };
  });
  const search = page.locator(".automation-side input[type=search]");
  const draft = page.locator(".automation-review-text");
  const badge = page.locator(".automation-review-status");
  const undo = form.getByRole("button", { name: "선택 적용 되돌리기" });
  const open = form.getByRole("button", { name: "줄별 검토 및 수정" });
  const checkPending = async (control: Locator, status: string) => {
    await expect(badge).toHaveText(status);
    await search.fill("no such rule");
    await expect(form).toHaveCount(0);
    await search.fill("");
    await expect(badge).toHaveText(status);
    await expect(control).toBeDisabled();
    await expect(page.getByRole("button", { name: /^입력만 승인/ })).toBeDisabled();
    await expect(page.getByRole("button", { name: /^거절 ·/ })).toBeDisabled();
    await control.evaluate(button => (button as HTMLButtonElement).click());
    await requests.evaluate(r => r.resume());
  };
  await form.getByRole("button", { name: /^선택 적용(?: ·|$)/ }).press("Enter");
  await checkPending(form.getByRole("button", { name: "편집 취소" }), "선택 적용 중…");
  await expect(draft).toHaveText("직접 수정\n수정할 지시");
  await expect(page.getByText(/편집 중에 제안이 바뀌어/)).toHaveCount(0);
  await undo.press("Enter");
  await expect(form.getByRole("alert")).toBeVisible();
  await expect(draft).toHaveText("직접 수정\n수정할 지시");
  await expect(undo).toBeEnabled();
  await undo.press("Enter");
  await checkPending(undo, "선택 적용 되돌리는 중…");
  await expect(draft).toHaveText("첫 지시\n빼야 할 지시\n수정할 지시");
  await expect(open).toBeEnabled();
  expect(await requests.evaluate(r => r.actions)).toEqual(["apply", "undo", "undo"]);
  const history = await page.evaluate(async () => (await window.__mockDaemon!.client.automationList()).history);
  expect(history.filter(event => event.reason_code?.startsWith("fields-")).map(event => event.reason_code))
    .toEqual(["fields-undone", "fields-applied"]);
});

// 적용 요청을 붙잡아 둔 채 카드를 검색으로 숨기고, 다시 보이기와 응답을 한 작업(task) 안에서 처리한다.
// 개발 서버(StrictMode)에서 다시 마운트된 검토 칸은 편집 상태 갱신 하나를 다음 작업으로 미룬다. 카드는 입력
// 이벤트 안에서 다시 그려지고 응답 처리는 마이크로태스크로 이어지므로, 응답이 늘 그 갱신보다 먼저 도착한다.
async function answerRightAfterReshow(page: Page, replaced: boolean) {
  const form = await openFields(page, false);
  await form.getByLabel("1번 입력 처리").selectOption("edit");
  await form.getByLabel("1번 입력 수정").fill("직접 수정");
  await form.getByLabel("2번 입력 처리").selectOption("reject");
  await form.getByRole("button", { name: "선택 검증" }).press("Enter");
  await expect(form.locator("pre")).toHaveText("직접 수정\n수정할 지시");
  const release = await page.evaluateHandle(async replaced => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const send = client.automationFields.bind(client);
    const { rules, history } = await client.automationList();
    Object.assign(rules[0].targets[0], { pending_text: "교체된 지시", review_id: "replacement-review" });
    let release!: () => void;
    client.automationFields = async request => {
      if (request.action !== "apply") return send(request);
      await new Promise<void>(resolve => { release = resolve; });
      if (!replaced) return send(request);
      // 응답을 기다리는 사이 제안이 바뀌어 데몬이 적용을 거절한 경우다.
      client.seedAutomationRules(rules, history);
      throw new Error("replaced");
    };
    return () => release();
  }, replaced);
  const search = page.locator(".automation-side input[type=search]");
  const badge = page.locator(".automation-review-status");
  await form.getByRole("button", { name: /^선택 적용(?: ·|$)/ }).press("Enter");
  await expect(badge).toHaveText("선택 적용 중…");
  await search.fill("no such rule");
  await expect(form).toHaveCount(0);
  const shown = await search.evaluate((input, release) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const status = document.querySelector(".automation-review-status")?.textContent;
    release();
    return status;
  }, release);
  // 응답을 풀기 전에 카드가 이미 다시 그려져 있어야 이 순서가 된다.
  expect(shown).toBe("선택 적용 중…");
  return form;
}

test("적용 요청 중 숨겼다 다시 보인 카드에 밀린 갱신이 남아 있어도 자기 적용 결과를 편집 충돌로 알리지 않는다", async ({ page }) => {
  await answerRightAfterReshow(page, false);
  await expect(page.locator(".automation-review-status")).toHaveText("선택 적용됨 · 승인 대기");
  await expect(page.locator(".automation-review-text")).toHaveText("직접 수정\n수정할 지시");
  await expect(page.getByText(/편집 중에 제안이 바뀌어/)).toHaveCount(0);
});

test("같은 순서에서 제안이 바뀌어 적용이 거절되면 직접 고친 줄을 남기고 편집 충돌을 알린다", async ({ page }) => {
  const form = await answerRightAfterReshow(page, true);
  await expect(page.locator("[data-pending-review]")).toHaveText("교체된 지시");
  await expect(page.getByRole("alert").filter({ hasText: "이전 변경 사항을 적용하지 않았습니다" })).toBeVisible();
  await expect(form.getByLabel("1번 줄의 기존 입력")).toHaveValue("직접 수정");
});

// 되돌리기도 적용 표시를 잠깐 켠다. 그 표시를 끌 때 같은 검토본에 남은 복사용 수정까지 비우면 안 된다.
test("다른 창이 적용한 결과를 되돌리는 동안에도 이 창에서 직접 고친 줄을 복사용으로 남긴다", async ({ page }) => {
  const form = await openFields(page, false);
  await form.getByLabel("1번 입력 처리").selectOption("edit");
  await form.getByLabel("1번 입력 수정").fill("직접 수정");
  const release = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const path = "/src/features/automation/automationStore.ts";
    const { useAutomationStore } = await import(path);
    const send = client.automationFields.bind(client);
    const { rules } = await client.automationList();
    const target = rules[0].targets[0];
    // 다른 창이 둘째 줄을 빼고 적용한 결과가 도착한다.
    await send({ rule_id: rules[0].rule_id, session_id: target.session_id, review_id: target.review_id!, action: "apply",
      choices: [{ kind: "accept" }, { kind: "reject" }, { kind: "accept" }], submit: false });
    await useAutomationStore.getState().refresh(client);
    let release!: () => void;
    client.automationFields = async request => {
      if (request.action === "undo") await new Promise<void>(resolve => { release = resolve; });
      return send(request);
    };
    return () => release();
  });
  const kept = page.getByLabel("1번 줄의 기존 입력");
  await expect(kept).toHaveValue("직접 수정");
  await form.getByRole("button", { name: "선택 적용 되돌리기" }).press("Enter");
  await expect(page.locator(".automation-review-status")).toHaveText("선택 적용 되돌리는 중…");
  await expect(kept).toHaveValue("직접 수정");
  await release.evaluate(release => release());
  await expect(page.locator(".automation-review-text")).toHaveText("첫 지시\n빼야 할 지시\n수정할 지시");
});

test("적용 응답 유실 시 목록과 동기화하고 위험 확인을 새 승인에 넘기지 않는다", async ({ page }) => {
  const form = await openFields(page, true, true);
  const attempts = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const fields = client.automationFields.bind(client);
    let count = 0;
    client.automationFields = async req => {
      const result = await fields(req);
      if (req.action === "apply") {
        count++;
        throw new Error("lost response");
      }
      return result;
    };
    return () => count;
  });
  const confirmation = page.locator(".automation-review-warning input");
  await expect(confirmation).toBeChecked();
  await form.getByLabel("1번 입력 처리").selectOption("edit");
  await form.getByLabel("1번 입력 수정").fill("deploy changes");
  await form.getByLabel("2번 입력 처리").selectOption("reject");
  await form.getByLabel("3번 입력 처리").selectOption("reject");
  await form.getByRole("button", { name: "선택 검증" }).press("Enter");
  await expect(form).toContainText("위험 확인이 필요합니다");
  await expect(form.getByRole("button", { name: /^선택 적용(?: ·|$)/ })).toHaveAccessibleDescription(/위험 확인이 필요합니다/);
  await form.getByRole("button", { name: /^선택 적용(?: ·|$)/ }).press("Enter");
  await expect(page.locator(".automation-review-text")).toHaveText("deploy changes");
  await expect(confirmation).not.toBeChecked();
  await expect(page.getByRole("button", { name: /^승인하고 전송/ })).toBeDisabled();
  await form.getByRole("button", { name: "선택 적용 되돌리기" }).press("Enter");
  await expect(page.locator(".automation-review-text")).toHaveText("첫 지시\n빼야 할 지시\n수정할 지시");
  expect(await attempts.evaluate(read => read())).toBe(1);
  await expect(confirmation).not.toBeChecked();
});

test("수정한 한 줄만 승인한 뒤 부분 입력을 복구하면 목록 조회가 끊겨도 다시 지우지 않는다", async ({ page }) => {
  const form = await openFields(page, true);
  await form.getByLabel("1번 입력 처리").selectOption("reject");
  await form.getByLabel("2번 입력 처리").selectOption("edit");
  await form.getByLabel("2번 입력 수정").fill("manual review");
  await form.getByLabel("3번 입력 처리").selectOption("reject");
  await form.getByRole("button", { name: "선택 검증" }).press("Enter");
  await expect(form.locator("pre")).toHaveText("manual review");
  await form.getByRole("button", { name: /^선택 적용(?: ·|$)/ }).press("Enter");
  await expect(page.locator(".automation-review-text")).toHaveText("manual review");
  const trace = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const update = client.automationUpdate.bind(client);
    const { rules, history } = await client.automationList();
    const applied = rules[0].targets[0];
    const actions: string[] = [];
    client.automationUpdate = async params => {
      if (params.action === "approve") {
        if (!applied.fields_applied || params.review_id !== applied.review_id) throw new Error("wrong review");
        actions.push("approve");
        // 승인 접수 후 한 줄은 입력됐지만 Enter 전송은 실패한 데몬 상태를 재현한다.
        const accepted = structuredClone(rules[0]);
        Object.assign(accepted.targets[0], { phase: "watching", review_status: "approved", in_flight: true,
          review_id: null, pending_text: null, fields_applied: null, pending_submit: null, reason_code: "approved" });
        const partial = structuredClone(rules);
        Object.assign(partial[0].targets[0], { review_id: "partial-1", review_status: "partial", reason_code: "left-unsent",
          fields_applied: null, pending_submit: null, risk_confirmation_required: null });
        client.seedAutomationRules(partial, history);
        return accepted;
      }
      if (params.action === "undo") {
        actions.push("undo");
        client.automationList = async () => { throw new Error("offline"); };
      }
      return update(params);
    };
    return () => ({ actions, text: applied.pending_text, fields: history.find(e => e.reason_code === "fields-applied")?.audit?.fields });
  });
  const confirm = page.locator(".automation-review-warning input");
  if (await confirm.count()) await confirm.check();
  await page.getByRole("button", { name: /^승인하고 전송/ }).press("Enter");
  const badge = page.locator(".automation-review-status");
  await expect(badge).toHaveText("부분 입력");
  await expect(page.locator(".automation-review-text")).toHaveText("manual review");
  const undo = page.getByRole("button", { name: /^한 단계 되돌리기/ });
  await undo.press("Enter");
  await expect(page.locator(".automation-side .automation-error").filter({ hasText: "offline" })).toBeVisible();
  await expect(badge).toHaveText("되돌림");
  await expect(undo).toHaveCount(0);
  await expect(page.locator("[data-partial-recovery], .automation-fields")).toHaveCount(0);
  await page.keyboard.press("Enter");
  expect(await trace.evaluate(read => read())).toEqual({
    actions: ["approve", "undo"], text: "manual review", fields: ["rejected", "edited", "rejected"],
  });
});

test("줄별 새 제안 비교에서 기존 수정과 새 제안의 연속 공백을 구분한다", async ({ page }) => {
  const form = await openFields(page, false);
  await form.getByLabel("1번 입력 처리").selectOption("edit");
  await form.getByLabel("1번 입력 수정").fill('echo "a  b"');
  await page.evaluate(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const path = "/src/features/automation/automationStore.ts";
    const { useAutomationStore } = await import(path);
    const { rules, history } = await client.automationList();
    Object.assign(rules[0].targets[0], { pending_text: 'echo "a   b"\n둘\n셋', review_id: "spacing-review" });
    client.seedAutomationRules(rules, history);
    await useAutomationStore.getState().refresh(client);
  });
  const comparison = form.getByRole("group", { name: "줄별로 새 제안 선택" });
  await expect(comparison).toBeVisible();
  expect(await comparison.locator("del").first().innerText()).toBe('echo "a  b"');
  expect(await comparison.locator("ins").first().innerText()).toBe('echo "a   b"');
});

test("제안 조회 중 직접 수정하면 충돌을 알리고 이전 수정을 새 검토본에 옮기지 않는다", async ({ page }) => {
  const form = await openFields(page, false);
  const replacement = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const path = "/src/features/automation/automationStore.ts";
    const { useAutomationStore } = await import(path);
    const list = client.automationList.bind(client);
    const { rules, history } = await list();
    Object.assign(rules[0].targets[0], { pending_text: "교체된 지시", review_id: "replacement-review" });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    client.automationList = async () => { await gate; return list(); };
    const pending = useAutomationStore.getState().refresh(client);
    return async () => {
      client.seedAutomationRules(rules, history);
      client.automationList = list;
      release();
      await pending;
    };
  });
  await form.getByLabel("1번 입력 처리").selectOption("edit");
  const edit = form.getByLabel("1번 입력 수정");
  expect(await form.locator("textarea").evaluate((input: HTMLTextAreaElement) => input.labels?.[0]?.textContent)).toContain("1번 입력 수정");
  await edit.fill("이전 제안의 수정값");
  await expect(edit).toBeFocused();
  await replacement.evaluate(release => release());
  const draft = page.locator("[data-pending-review]");
  await expect(draft).toHaveText("교체된 지시");
  await expect(draft).toBeFocused();
  const warning = page.getByRole("alert").filter({ hasText: "이전 변경 사항을 적용하지 않았습니다" });
  await expect(warning).toBeVisible();
  await expect(draft).toHaveAccessibleDescription(/편집 중에 제안이 바뀌어/);
  await expect(page.getByRole("button", { name: /^입력만 승인/ })).toHaveAccessibleDescription(/새 제안을 다시 확인/);
  await expect(edit).toHaveCount(0);
  const previous = form.getByLabel("1번 줄의 기존 입력");
  await expect(previous).toHaveValue("이전 제안의 수정값");
  await expect(previous).not.toBeEditable();
  await expect(page.getByRole("button", { name: /^입력만 승인/ })).toBeDisabled();
  await page.keyboard.press("Enter");
  await expect(draft).toBeFocused();
  await form.getByRole("button", { name: "취소", exact: true }).press("Enter");
  await expect(previous).toHaveValue("이전 제안의 수정값");
  const compare = form.getByRole("button", { name: "새 제안 다시 보기" });
  await expect(compare).toBeFocused();
  await compare.press("Enter");
  // 다시 보기 직후 이어진 Enter가 기존 수정을 지우는 전체 적용으로 이어지지 않는다.
  await page.keyboard.press("Enter");
  await expect(previous).toBeFocused({ timeout: 1500 });
  await expect(previous).toHaveValue("이전 제안의 수정값");
  await expect(warning).toBeVisible();
  await form.getByRole("button", { name: "새 제안 적용" }).press("Enter");
  await expect(previous).toHaveCount(0);
  await expect(page.locator(".automation-target")).not.toContainText("이전 제안의 수정값");
  await expect(form.locator("pre")).toHaveText("교체된 지시");
  await expect(warning).toHaveCount(0);
  await expect(form.getByLabel("1번 입력 처리")).toHaveValue("accept");
});

test("검증 중 Esc로 편집을 취소하면 늦은 응답이 다시 연 검토본을 덮어쓰지 않는다", async ({ page }) => {
  const form = await openFields(page, false);
  const requests = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const fields = client.automationFields.bind(client);
    const actions: string[] = [];
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    client.automationFields = async req => {
      const first = actions.push(req.action) === 1;
      const result = await fields(req);
      if (first) await gate;
      return result;
    };
    return { actions, resume };
  });
  const cancel = form.getByRole("button", { name: "편집 취소" });
  const open = form.getByRole("button", { name: "줄별 검토 및 수정" });
  const preview = form.getByRole("button", { name: "선택 검증" });
  await form.getByLabel("1번 입력 처리").selectOption("edit");
  await form.getByLabel("1번 입력 수정").pressSequentially(" typing");
  await form.getByLabel("2번 입력 처리").selectOption("reject");
  expect(await requests.evaluate(r => r.actions)).toEqual([]);
  await preview.press("Enter");
  await expect(form.getByText("검토본 확인 중…")).toBeVisible();
  // 요청 중에는 네이티브 disabled로 실제로 막힌다(초점은 Esc 처리 컨테이너가 받는다).
  await expect(preview).toBeDisabled();
  await preview.press("Enter");
  expect(await requests.evaluate(r => r.actions)).toEqual(["preview"]);
  await preview.press("Escape");
  await expect(cancel).toBeFocused();
  await cancel.press("Escape");
  await expect(open).toBeFocused();
  await open.press("Enter");
  const original = "첫 지시\n빼야 할 지시\n수정할 지시";
  await expect(form.locator("pre")).toHaveText(original);
  await requests.evaluate(r => r.resume());
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  expect(await requests.evaluate(r => r.actions)).toEqual(["preview", "preview"]);
  await expect(form.locator("pre")).toHaveText(original);
  await expect(form.getByLabel("2번 입력 처리")).toHaveValue("accept");
  await expect(form.getByRole("button", { name: /^선택 적용(?: ·|$)/ })).toHaveAccessibleDescription(/승인 3개 · 수정 0개 · 제외 0개/);
  await expect(page.getByRole("button", { name: /^입력만 승인/ })).toBeDisabled();
  await expect(page.locator(".automation-review-text")).toHaveText(original);
});
