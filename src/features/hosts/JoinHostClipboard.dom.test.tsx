import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { invitationText } from "./invitation";
import { JoinHostCard } from "./JoinHostCard";

const decode = vi.hoisted(() => vi.fn());
vi.mock("jsqr", () => ({ default: decode }));

it.each([
  ["공백", "  \n"], ["이미지 설명", "빌드 서버 QR 코드"], ["텍스트 읽기 실패", null],
  ["첫 이미지 읽기 실패", null], ["첫 이미지에 QR 없음", null], ["첫 QR이 초대가 아님", null],
  ["첫 QR 만료", null], ["직접 붙여넣기 첫 QR 만료", null], ["모든 QR 만료", null],
  ["직접 붙여넣기 QR 없음", null], ["직접 붙여넣기 다른 QR", null],
  ["만료 텍스트와 새 QR", null], ["직접 붙여넣기 만료 텍스트와 새 QR", null],
  ["만료 텍스트와 손상된 이미지", null],
] as const)("클립보드에서 초대 QR을 찾아 연결 전에 대상을 보여준다 (%s)", async (scenario, caption) => {
  decode.mockReset();
  const address = "100.64.4.5:47391";
  const offer = { host_id: "cd".repeat(32), host_name: "server", listen: address,
    code: "ABCDEF23", expires_at_ms: Date.now() + 60_000 };
  decode.mockReturnValue({ data: invitationText(offer, address) });
  const expired = { data: invitationText({ ...offer, code: "ZZZZZZ22", expires_at_ms: Date.now() - 1000 }, address) };
  const text = scenario.includes("만료 텍스트") ? expired.data : caption;
  if (scenario === "만료 텍스트와 손상된 이미지") decode.mockReturnValue(null);
  if (scenario.endsWith("첫 QR 만료")) decode.mockReturnValueOnce(expired);
  if (scenario === "모든 QR 만료") decode.mockReturnValue(expired);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("createImageBitmap", async () => ({ width: 1, height: 1, close: vi.fn() }));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage: vi.fn(), getImageData: () => ({ data: new Uint8ClampedArray(4), width: 1, height: 1 }),
  } as unknown as CanvasRenderingContext2D);
  const items = [{
    types: ["text/plain", "image/png"],
    getType: async (type: string) => {
      if (type === "text/plain" && text === null) throw new Error("text format unavailable");
      return new Blob([type === "text/plain" ? text ?? "" : "png"], { type });
    },
  } as unknown as ClipboardItem];
  if (scenario.startsWith("첫") || scenario === "모든 QR 만료") {
    items.unshift({
      types: ["image/png"],
      getType: async () => {
        if (scenario === "첫 이미지 읽기 실패") throw new Error("image unavailable");
        return new Blob(["first"], { type: "image/png" });
      },
    } as unknown as ClipboardItem);
    if (scenario === "첫 이미지에 QR 없음") decode.mockReturnValueOnce(null);
    if (scenario === "첫 QR이 초대가 아님") decode.mockReturnValueOnce({ data: "unrelated" });
  }
  vi.spyOn(navigator.clipboard, "read").mockResolvedValue(items);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const add = vi.fn();
  try {
    act(() => root.render(<JoinHostCard busy={false} add={add} />));
    const button = (key: string) => [...host.querySelectorAll("button")].find(b => b.textContent === t(key))!;
    if (scenario.startsWith("직접")) {
      if (!text && !scenario.endsWith("만료")) decode.mockReturnValueOnce(scenario.endsWith("없음") ? null : { data: "unrelated" });
      const paste = new Event("paste", { bubbles: true, cancelable: true });
      const files = ["first", "invite", "extra"].map(name => new File([name], name + ".png", { type: "image/png" }));
      Object.defineProperty(paste, "clipboardData", { value: { files, getData: () => text ?? "" } });
      await act(async () => {
        host.querySelector(".host-invite-field input")!.dispatchEvent(paste);
        files.length = 0;
      });
      expect(paste.defaultPrevented).toBe(true);
      expect(navigator.clipboard.read).not.toHaveBeenCalled();
    } else {
      await act(async () => button("hosts.paste").click());
    }
    const multiple = (scenario.startsWith("직접") && !text) || items.length > 1;
    expect(decode).toHaveBeenCalledTimes(multiple && scenario !== "첫 이미지 읽기 실패" ? 2 : 1);
    if (scenario === "모든 QR 만료" || scenario === "만료 텍스트와 손상된 이미지") {
      expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("hosts.expired"));
      expect(host.querySelector(".host-preview")).toBeNull();
      expect(add).not.toHaveBeenCalled();
      return;
    }
    expect(host.querySelector(".host-preview strong")?.textContent).toBe(address);
    expect(add).not.toHaveBeenCalled();
    act(() => button("hosts.connect").click());
    expect(add).toHaveBeenCalledWith({ host_id: offer.host_id, direct_addr: address, pairing_code: offer.code }, expect.any(Function));
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
