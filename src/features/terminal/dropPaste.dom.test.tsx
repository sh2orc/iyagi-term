/**
 * 파일 끌어다 놓기: 셸이 한 낱말로 읽는 경로 만들기, 물리 좌표 → pane 되짚기,
 * 끄는 동안의 대상 표시.
 */

import { describe, expect, it, vi } from "vitest";
import { dropPayload, leafIdAtPoint, markDropTarget, quoteDropPath, toCssPoint } from "./dropPaste";

describe("quoteDropPath", () => {
  it("leaves a plain POSIX path bare and quotes anything a shell would reinterpret", () => {
    expect(quoteDropPath("/home/t/shot.png", "linux")).toBe("/home/t/shot.png");
    expect(quoteDropPath("/home/t/my shot.png", "linux")).toBe("'/home/t/my shot.png'");
    expect(quoteDropPath("/home/t/it's.png", "darwin")).toBe(String.raw`'/home/t/it'\''s.png'`);
    // 물결표는 앞에서 확장되므로 한 낱말이어도 감싼다.
    expect(quoteDropPath("/home/t/~draft.png", "linux")).toBe("'/home/t/~draft.png'");
  });

  it("quotes a Windows path only when a space or shell character is in it", () => {
    expect(quoteDropPath(String.raw`C:\tmp\shot.png`, "windows")).toBe(String.raw`C:\tmp\shot.png`);
    expect(quoteDropPath(String.raw`C:\my files\shot.png`, "windows")).toBe(
      String.raw`"C:\my files\shot.png"`,
    );
    // 겹따옴표는 Windows 파일 이름에 올 수 없다 — 섞여 들어오면 떼어 낸다.
    expect(quoteDropPath(String.raw`C:\tmp\a"b.png`, "windows")).toBe(String.raw`C:\tmp\ab.png`);
  });
});

describe("dropPayload", () => {
  it("joins every dropped path with a space and skips empty entries", () => {
    expect(dropPayload(["/a/one.png", "", "/a/two log.txt"], "linux")).toBe(
      "/a/one.png '/a/two log.txt' ",
    );
  });

  it("ends with a space so a second drop does not glue onto the first path", () => {
    const typed = dropPayload(["/a/one.png"], "darwin") + dropPayload(["/a/two.png"], "darwin");
    expect(typed).toBe("/a/one.png /a/two.png ");
    expect(dropPayload([String.raw`C:\my files\a.png`], "windows")).toBe(String.raw`"C:\my files\a.png" `);
  });

  it("is empty when nothing usable was dropped", () => {
    expect(dropPayload([], "linux")).toBe("");
    expect(dropPayload([""], "windows")).toBe("");
  });
});

describe("toCssPoint", () => {
  it("converts the native physical position to CSS pixels", () => {
    expect(toCssPoint({ x: 400, y: 200 }, 2)).toEqual({ x: 200, y: 100 });
  });

  it("treats a missing or nonsensical ratio as 1", () => {
    expect(toCssPoint({ x: 12, y: 8 }, 0)).toEqual({ x: 12, y: 8 });
    expect(toCssPoint({ x: 12, y: 8 }, Number.NaN)).toEqual({ x: 12, y: 8 });
  });
});

describe("leafIdAtPoint", () => {
  it("walks up from the element under the cursor to the owning pane", () => {
    const pane = document.createElement("section");
    pane.dataset.leafId = "leaf-7";
    // 터미널 안쪽 요소만 대상이다 — pane 안의 입력 칸 위에 떨어뜨린 파일은
    // 터미널이 아닌 그 칸의 몫이다(nativePaste.terminalLeafIdOf와 같은 판정).
    const xterm = document.createElement("div");
    xterm.className = "xterm";
    const inner = document.createElement("canvas");
    xterm.appendChild(inner);
    pane.appendChild(xterm);
    document.body.appendChild(pane);

    const doc = { elementFromPoint: () => inner } as unknown as Document;
    expect(leafIdAtPoint(10, 10, doc)).toBe("leaf-7");
  });

  it("is null outside any terminal pane", () => {
    const outside = { elementFromPoint: () => document.createElement("div") } as unknown as Document;
    expect(leafIdAtPoint(10, 10, outside)).toBeNull();
    const empty = { elementFromPoint: () => null } as unknown as Document;
    expect(leafIdAtPoint(10, 10, empty)).toBeNull();
  });

  it("accepts a pane header title as the target without capturing header controls", () => {
    const pane = document.createElement("section");
    pane.className = "terminal-pane";
    pane.dataset.leafId = "leaf-8";
    pane.tabIndex = 0;
    const header = document.createElement("header");
    header.className = "pane-header";
    const title = document.createElement("span");
    const button = document.createElement("button");
    const icon = document.createElement("span");
    const editable = document.createElement("input");
    button.appendChild(icon);
    header.append(title, button, editable);
    pane.appendChild(header);
    document.body.appendChild(pane);
    const doc = (target: Element) => ({ elementFromPoint: () => target }) as unknown as Document;

    expect(leafIdAtPoint(10, 10, doc(title))).toBe("leaf-8");
    expect(leafIdAtPoint(10, 10, doc(icon))).toBeNull();
    expect(leafIdAtPoint(10, 10, doc(editable))).toBeNull();
    pane.remove();
  });
});

describe("markDropTarget", () => {
  it("같은 창 위에서 이동할 때 전체 창을 다시 찾지 않고 교체와 드롭 제한을 반영한다", () => {
    const panes = Array.from({ length: 64 }, (_, index) => {
      const pane = document.createElement("section");
      pane.dataset.leafId = String(index);
      return pane;
    });
    document.body.replaceChildren(...panes);
    const scans = vi.spyOn(document, "querySelectorAll");
    try {
      for (let i = 0; i < 100; i++) markDropTarget("63", document);
      expect(panes[63].classList.contains("drop-target")).toBe(true);
      expect(scans).toHaveBeenCalledTimes(1);

      const replacement = document.createElement("section");
      replacement.dataset.leafId = "63";
      panes[63].replaceWith(replacement);
      markDropTarget("63", document);
      expect(replacement.classList.contains("drop-target")).toBe(true);
      replacement.dataset.fileDropDisabled = "true";
      markDropTarget("63", document);
      expect(replacement.classList.contains("drop-target")).toBe(false);
      const beforeLeaving = scans.mock.calls.length;
      for (let i = 0; i < 100; i++) markDropTarget(null, document);
      expect(scans).toHaveBeenCalledTimes(beforeLeaving);
    } finally {
      scans.mockRestore();
      markDropTarget(null, document);
      document.body.replaceChildren();
    }
  });

  it("marks only the addressed pane and clears every pane on null", () => {
    document.body.innerHTML = "";
    for (const id of ["leaf-a", "leaf-b"]) {
      const pane = document.createElement("section");
      pane.className = "terminal-pane";
      pane.dataset.leafId = id;
      document.body.appendChild(pane);
    }
    const panes = () =>
      Array.from(document.querySelectorAll<HTMLElement>("[data-leaf-id]")).map((pane) =>
        pane.classList.contains("drop-target"),
      );

    markDropTarget("leaf-b", document);
    expect(panes()).toEqual([false, true]);

    markDropTarget("leaf-a", document);
    expect(panes()).toEqual([true, false]);

    markDropTarget(null, document);
    expect(panes()).toEqual([false, false]);
  });
});
