import { expect, it } from "vitest";
import { MockPalette } from "./mockPalette";

it("명령 팔레트 미리보기는 변수 치환 후 UTF-8 4,000바이트까지만 허용한다", () => {
  const palette = new MockPalette();
  const prefix = "echo " + "a ".repeat(1990); // 3,985 bytes
  const preview = (value: string) => palette.request({
    action: "preview", session_id: "session", name: "출력",
    pattern: prefix + "{{target}}", values: { target: value },
  }, () => "ticket");

  const target = "가".repeat(5);
  expect(() => preview(target + "a")).toThrowError(expect.objectContaining({
    details: { reason_code: "palette_format" },
  }));
  expect(preview(target)).toMatchObject({ kind: "preview", command: prefix + target });
});
