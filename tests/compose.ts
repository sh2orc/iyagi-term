import type { Page } from "@playwright/test";

// Chromium exposes real IME state. On WebKit deliver the composition sequence
// to the actual focused control, including the pre-edit value and input event.
export async function beginComposition(page: Page, browser: string, text: string) {
  if (browser === "chromium") {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
    return async () => {
      await cdp.send("Input.insertText", { text });
      await cdp.detach();
    };
  }
  const field = await page.evaluateHandle((data) => {
    const target = document.activeElement;
    if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) throw Error("No IME target");
    target.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    target.dispatchEvent(new CompositionEvent("compositionupdate", { bubbles: true, data }));
    target.setRangeText(data, target.selectionStart!, target.selectionEnd!, "end");
    target.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertCompositionText", isComposing: true, data }));
    return target;
  }, text);
  return async () => {
    await field.evaluate((target, data) => {
      if (target !== document.activeElement) throw Error("IME target lost focus");
      target.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data }));
    }, text);
    await field.dispose();
  };
}
