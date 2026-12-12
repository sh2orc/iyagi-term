import { describe, expect, it } from "vitest";
import { missionMatchesQuery } from "./MissionList";

describe("missionMatchesQuery", () => {
  it("자모가 풀린(NFD) 한글 경로·제목도 입력기의 NFC 검색어로 찾는다", () => {
    // macOS Finder가 만든 한글 폴더는 NFD로 오기도 한다 — 화면에는 같은 글자인데 검색이 비었다.
    const mission = { title: "보고서 정리".normalize("NFD"), repository_path: "/Users/me/프로젝트/앱".normalize("NFD") };
    expect(missionMatchesQuery(mission, "프로젝트")).toBe(true);
    expect(missionMatchesQuery(mission, "보고서")).toBe(true);
    expect(missionMatchesQuery(mission, "앱")).toBe(true);
    expect(missionMatchesQuery(mission, "다른")).toBe(false);
  });
});
