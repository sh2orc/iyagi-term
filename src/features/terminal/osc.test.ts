/** OSC 파싱 순수 함수(W1-3/4) — 제목 정리와 cwd 추출의 계약. */
import { describe, expect, it } from "vitest";
import { acceptReportedCwd, cwdFromOsc7, sanitizeOscTitle } from "./osc";

describe("sanitizeOscTitle", () => {
  it("제어 문자를 없애고 트림한다", () => {
    expect(sanitizeOscTitle("  hello\x07 world ")).toBe("hello world");
  });
  it("빈 값·공백뿐 값은 null", () => {
    expect(sanitizeOscTitle("")).toBeNull();
    expect(sanitizeOscTitle("   ")).toBeNull();
    expect(sanitizeOscTitle("\x07\x1b")).toBeNull();
  });
  it("200자 상한", () => {
    expect(sanitizeOscTitle("x".repeat(300))?.length).toBe(200);
  });
  it("글자 순서를 뒤집는 bidi 제어와 C1 제어를 뗀다", () => {
    expect(sanitizeOscTitle("report\u202Egnp.exe")).toBe("reportgnp.exe");
    expect(sanitizeOscTitle("a\x85b\u2066c\u2069\u202A")).toBe("abc");
    // RTL 글자와 방향 표시(RLM)는 남는다.
    expect(sanitizeOscTitle("שלום\u200F")).toBe("שלום\u200F");
  });
  it("상한에서 이모지를 반으로 자르지 않는다", () => {
    expect(sanitizeOscTitle("x".repeat(199) + "🚀")).toBe("x".repeat(199));
    expect(sanitizeOscTitle("x".repeat(198) + "🚀")).toBe("x".repeat(198) + "🚀");
  });
});

describe("cwdFromOsc7", () => {
  it.each(["file:", "file:repo", "file:../work"])("절대 경로가 없는 %s 보고로 현재 폴더를 덮어쓰지 않는다", (report) => {
    expect(cwdFromOsc7(report)).toBeNull();
  });
  it("호스트를 생략한 절대 경로는 유지한다", () => {
    expect(cwdFromOsc7("file:/home/user")).toBe("/home/user");
    expect(cwdFromOsc7("file:C:/work")).toBe("C:/work");
  });
  it("file:// URL에서 경로를 percent-decoding해 돌려준다", () => {
    expect(cwdFromOsc7("file://myhost/Users/me/프로젝트")).toBe("/Users/me/프로젝트");
    expect(cwdFromOsc7("file:///home/user/repo")).toBe("/home/user/repo");
  });
  it("끝 슬래시를 정규화하고 루트는 /로", () => {
    expect(cwdFromOsc7("file:///home/user/")).toBe("/home/user");
    expect(cwdFromOsc7("file:///")).toBe("/");
  });
  it("Windows 드라이브 문자 경로의 앞 슬래시를 덜어낸다", () => {
    expect(cwdFromOsc7("file:///C:/Users/me/repo")).toBe("C:/Users/me/repo");
  });
  it.each([
    ["file:///C:/", "C:\\"],
    ["file://workstation/d:///", "d:\\"],
  ])("드라이브 루트 보고 %s를 새 터미널의 절대 시작 경로로 받아들인다", (report, expected) => {
    const cwd = cwdFromOsc7(report);
    expect(cwd && acceptReportedCwd(cwd, "windows")).toBe(expected);
  });
  it("구분자 없는 드라이브 표기는 Windows 절대 경로로 취급하지 않는다", () => {
    const cwd = cwdFromOsc7("file:///C:");
    expect(cwd && acceptReportedCwd(cwd, "windows")).toBeNull();
  });
  it("file:// 가 아니거나 깨진 URL은 null", () => {
    expect(cwdFromOsc7("http://example.com/x")).toBeNull();
    expect(cwdFromOsc7("not a url")).toBeNull();
  });
  it("디코딩한 경로의 제어 문자는 거부하고 일반 Unicode 경로는 보존한다", () => {
    for (const path of ["file:///work/%00bad", "file:///work/%0Abad", "file:///work/%C2%85bad"]) {
      expect(cwdFromOsc7(path)).toBeNull();
    }
    expect(cwdFromOsc7("file:///work/%ED%95%9C%EA%B8%80%20repo")).toBe("/work/한글 repo");
  });
});

describe("acceptReportedCwd — 다음 pane의 시작 cwd로 써도 되는가(W3 Windows)", () => {
  it("Windows에서는 드라이브/UNC 절대 경로만 받고 구분자를 \\로 통일한다", () => {
    expect(acceptReportedCwd("C:/Users/me/repo", "windows")).toBe("C:\\Users\\me\\repo");
    expect(acceptReportedCwd("D:\\work", "windows")).toBe("D:\\work");
    expect(acceptReportedCwd("\\\\server\\share\\dir", "windows")).toBe("\\\\server\\share\\dir");
  });
  it("Windows에서 WSL·Git Bash의 POSIX 경로는 버린다(데몬이 거절해 pane이 실패하는 대신)", () => {
    expect(acceptReportedCwd("/home/u", "windows")).toBeNull();
    expect(acceptReportedCwd("/mnt/c/Users/u", "windows")).toBeNull();
    expect(acceptReportedCwd("", "windows")).toBeNull();
  });
  it("macOS/Linux에서는 /로 시작하는 경로만 받는다", () => {
    expect(acceptReportedCwd("/home/u", "linux")).toBe("/home/u");
    expect(acceptReportedCwd("/Users/u", "darwin")).toBe("/Users/u");
    expect(acceptReportedCwd("C:\\Users\\u", "darwin")).toBeNull();
    expect(acceptReportedCwd("relative/dir", "linux")).toBeNull();
  });
  it("저장된 경로에도 제어 문자가 있으면 플랫폼에 관계없이 거부한다", () => {
    expect(acceptReportedCwd("/work/\u0000bad", "darwin")).toBeNull();
    expect(acceptReportedCwd("/work/\u0085bad", "linux")).toBeNull();
    expect(acceptReportedCwd("C:\\work\\bad\nname", "windows")).toBeNull();
    expect(acceptReportedCwd("/work/한글 repo", "linux")).toBe("/work/한글 repo");
  });
});
