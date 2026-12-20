// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { Floor } from "./Floor";
import type { Seat } from "./Desk";

it("마지막 좌석이 상태를 벗어나도 초점 있는 상태 바로가기 단추를 disabled로 만들지 않는다", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const seat = (tone: Seat["tone"]): Seat => ({ id: "a", title: "A", subtitle: "", status: "", tone });
  const render = (tone: Seat["tone"]) => act(async () => root.render(<Floor mission seats={[seat(tone)]} current="a" select={() => {}} />));
  await render("running");
  const button = host.querySelector<HTMLButtonElement>('.office-summary button[data-tone="running"]')!;
  button.focus();
  await render("finished");
  // happy-dom은 disabled가 된 단추의 초점을 버리지 않으므로 속성으로 확인한다. Chromium·WebKit은 body로 옮긴다.
  expect(button.disabled).toBe(false);
  expect(button.getAttribute("aria-disabled")).toBe("true");
  expect(document.activeElement).toBe(button);
  await act(async () => root.unmount());
  host.remove();
});
