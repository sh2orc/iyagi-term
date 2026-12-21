import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { packCatalog } from "./catalog";
import { registerCatalog, translate } from "./core";

// 프로덕션은 이 문구를 미션 작업 화면 사전(resultI18n.ts가 등록)에만 싣는다.
// 개발 서버와 vitest는 모든 문구를 함께 읽어 원시 키 노출을 놓치므로 프로덕션 분할로 확인한다.
const KEYS = [
  "missions.team.legacyMoves", "missions.team.pausedReady", "missions.team.changed",
  "missions.team.unavailable", "missions.detail.planBaseUnavailable", "missions.detail.planSetupFailed",
];

it("여섯 미션 문구는 프로덕션 시작 사전과 작업 화면 사전으로 두 언어 모두 번역된다", () => {
  const params = { path: "/repo", commit: "abc1234" };
  // vite.config.ts packedMessages와 같은 분할: 시작 사전 + resultI18n.ts가 등록하는 작업 화면 사전.
  registerCatalog("base", packCatalog("startup"));
  registerCatalog("missionResult", packCatalog("missionPage"));
  for (const lang of ["ko", "en"] as const) {
    for (const key of KEYS) expect(translate(lang, key, params)).toMatch(/^(?!.*(?:missions\.|\{\w+\}))\s*\S/);
  }
});

it("여섯 문구를 그리는 파일에 정적 import로 닿는 지연 로드 화면은 작업 화면 사전도 함께 읽는다", () => {
  const files = new Map(readdirSync("src", { recursive: true }).map(String)
    .filter(file => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
    .map(file => [join("src", file), readFileSync(join("src", file), "utf8")]));
  const resolve = (from: string, spec: string) => !spec.startsWith(".") ? undefined
    : ["", ".ts", ".tsx", "/index.ts", "/index.tsx"].map(ext => join(dirname(from), spec) + ext).find(file => files.has(file));
  const imports = (file: string, pattern: RegExp) =>
    [...files.get(file)!.matchAll(pattern)].map(match => resolve(file, match[1])).filter(Boolean) as string[];
  // 타입 전용 import는 번들에서 지워지므로 세지 않는다.
  const staticImports = (file: string) =>
    imports(file, /^\s*(?:import|export)\s+(?!type\b)(?:[^;"']*?\sfrom\s*)?["']([^"']+)["']/gm);
  const closure = (entry: string) => {
    const seen = new Set([entry]);
    for (const file of seen) for (const next of staticImports(file)) seen.add(next);
    return seen;
  };
  // 키를 직접 쓰거나 키를 돌려주는 도우미를 부르는 화면. legacyMoves는 unstarted_assignments를 보내는 요청의 오류로만 나온다.
  const helpers = ["labels.ts", "selectors.ts", "errors.ts"].map(name => join("src/features/missions", name));
  const renders = /missions\.(?:team\.(?:legacyMoves|pausedReady|changed|unavailable)|detail\.plan(?:BaseUnavailable|SetupFailed))\b|\b(?:instructionDeliveryKey|compactBlockedReason|planningSetupFailureKey)\(|\bunstarted_assignments:/;
  const renderers = [...files].filter(([file, code]) => renders.test(code) && !file.startsWith("src/i18n/") && !helpers.includes(file))
    .map(([file]) => file);
  expect(renderers).toEqual(expect.arrayContaining(["src/features/missions/TeamList.tsx", "src/features/missions/MissionTeamEditor.tsx"]));
  const entries = new Set(["src/main.tsx", ...[...files.keys()].flatMap(file => imports(file, /\bimport\(\s*["']([^"']+)["']\s*\)/g))]);
  const missing = [...entries].flatMap(entry => {
    const loaded = closure(entry);
    const drawn = renderers.filter(file => loaded.has(file));
    return drawn.length > 0 && !loaded.has("src/features/missions/resultI18n.ts") ? [`${entry} → ${drawn.join(", ")}`] : [];
  });
  expect(missing).toEqual([]);
});
