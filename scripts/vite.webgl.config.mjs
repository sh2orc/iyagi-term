import path from "node:path";
import { build } from "esbuild";
import { mergeConfig, normalizePath } from "vite";
import base from "../vite.config.ts";
import { webglOptions } from "./build-webgl-addon.mjs";

// 기존 생성 파일을 덮어쓰지 않고 실제 앱의 WebGL 모듈만 원본에서 묶는다.
export default mergeConfig(base, {
  plugins: [{
    name: "iyagi-webgl-from-source",
    enforce: "pre",
    async load(id) {
      if (id !== normalizePath(webglOptions.outfile)) return;
      const result = await build({ ...webglOptions, write: false, metafile: true });
      for (const input of Object.keys(result.metafile.inputs)) {
        if (input.startsWith("vendor/")) this.addWatchFile(path.resolve(webglOptions.absWorkingDir, input));
      }
      return result.outputFiles[0].text;
    },
  }],
});
