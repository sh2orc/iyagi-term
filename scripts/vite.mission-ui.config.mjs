import { mergeConfig } from "vite";
import base from "../vite.config.ts";

// test:mission-ui의 5183 서버 전용 설정. 개발 서버(scripts/vite.webgl.config.mjs)와 플러그인 구성이 달라 의존성 캐시 해시가
// 다르다. 같은 node_modules/.vite를 쓰면 한쪽이 뜰 때마다 Vite가 상대의 묶음을 지우고 다시 만들므로 폴더를 따로 둔다.
export default mergeConfig(base, { cacheDir: "node_modules/.vite-mission-ui" });
