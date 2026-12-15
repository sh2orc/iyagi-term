// npm run check:bundle — analyze production JS without replacing dist/.
import { gzipSync } from "node:zlib";
import { build } from "vite";

const { output } = await build({ logLevel: "warn", build: { write: false } });
const chunks = new Map(output.filter(asset => asset.type === "chunk").map(chunk => [
  chunk.fileName,
  { chunk, raw: Buffer.byteLength(chunk.code), gzip: gzipSync(chunk.code).length },
]));

// A lazy page may import the entry and its shared dependencies again. Count
// each file only once and compress each response independently, as Vite does.
function collect(file, files) {
  if (files.has(file)) return;
  files.add(file);
  for (const dependency of chunks.get(file).chunk.imports) collect(dependency, files);
}

function report(label, files) {
  let raw = 0, gzip = 0;
  for (const file of files) {
    raw += chunks.get(file).raw;
    gzip += chunks.get(file).gzip;
  }
  console.log(`${label.padEnd(32)} ${String(raw).padStart(9)} bytes   ${String(gzip).padStart(8)} gzip`);
}

const initial = new Set();
for (const [file, { chunk }] of chunks) {
  if (chunk.isEntry) collect(file, initial);
}
report("Static imports", initial);
// The desktop theme synchronizes the native window on first render.
const desktop = new Set(initial);
const nativeWindow = [...chunks.values()].find(({ chunk }) => chunk.name === "window");
if (nativeWindow) collect(nativeWindow.chunk.fileName, desktop);
report("Desktop", desktop);
// A route wrapper can change the chunk name. Check the actual implementation.
const chunkFor = source => [...chunks.values()].find(({ chunk }) =>
  chunk.moduleIds.some(id => id.endsWith(source)))?.chunk;
for (const [name, source, ...pageAssets] of [
  ["webglRenderer", "/src/features/terminal/webglRenderer.ts"],
  ["AutomationPage", "/src/features/automation/AutomationPage.tsx",
    "/src/i18n/automationPageCatalog.ts", "/src/features/automation/automation.css"],
  ["SettingsPage", "/src/app/SettingsPage.tsx"],
]) {
  const target = chunkFor(source);
  if (!target) throw new Error(`Missing module: ${source}`);
  if (desktop.has(target.fileName)) throw new Error(`${name} must be lazy`);
  const files = new Set(desktop);
  collect(target.fileName, files);
  for (const asset of pageAssets) {
    const owner = chunkFor(asset);
    if (!owner || desktop.has(owner.fileName) || !files.has(owner.fileName)) {
      throw new Error(`${asset} must load with ${name}`);
    }
  }
  report(`Desktop + ${name}`, files);
}
report("All JS", chunks.keys());
for (const [file, { raw }] of [...chunks].sort((a, b) => b[1].raw - a[1].raw)) {
  if (raw >= 100_000) report(file, [file]);
  if (raw > 500_000) {
    console.error(`${file} exceeds 500 kB of minified JS`);
    process.exitCode = 1;
  }
}
