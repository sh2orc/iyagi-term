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
// A route wrapper can change the chunk name. Check the actual implementation.
const chunkFor = source => [...chunks.values()].find(({ chunk }) =>
  chunk.moduleIds.some(id => id.endsWith(source)))?.chunk;
const mobileHome = new Set(initial);
collect(chunkFor("/src/features/mobile/MobileApp.tsx").fileName, mobileHome);
report("Mobile home", mobileHome);
const workbench = new Set();
collect(chunkFor("/src/app/workbenchEntry.ts").fileName, workbench);
for (const source of ["/src/i18n/automationCatalog.ts", "/src/i18n/workbenchCatalog.ts"]) {
  const messages = chunkFor(source);
  if (!messages || mobileHome.has(messages.fileName) || !workbench.has(messages.fileName)) {
    throw new Error(`${source} must load with Workbench, after mobile home`);
  }
}
const inviteCard = chunkFor("/src/features/hosts/InviteDeviceCard.tsx");
if (!inviteCard || mobileHome.has(inviteCard.fileName)) {
  throw new Error("Desktop device invitations must stay out of mobile home");
}
for (const source of [
  "/src/features/hosts/HostsPanel.tsx", "/src/features/mobile/MobileTerminal.tsx",
  "/src/features/terminal/registry.ts", "/src/features/terminal/xtermSetup.ts",
  "/src/features/terminal/pipeline.ts", "/src/app/CommandLibrary.tsx",
  "/src/features/automation/automationStore.ts", "/src/features/automation/automationForm.ts",
]) {
  const target = chunkFor(source);
  if (!target || mobileHome.has(target.fileName)) throw new Error(`${source} must load after mobile home`);
}
// The desktop theme and native menu are initialized on first render.
const desktop = new Set(initial);
const nativeWindow = [...chunks.values()].find(({ chunk }) => chunk.name === "window");
if (nativeWindow) collect(nativeWindow.chunk.fileName, desktop);
for (const module of ["nativeMenu", "nativeMenuModel", "nativeMenuCommands"]) {
  const menu = chunkFor(`/src/app/${module}.ts`);
  if (!menu || initial.has(menu.fileName)) throw new Error(`${module} must load only on desktop`);
  collect(menu.fileName, desktop);
}
report("Desktop", desktop);
const paneMenu = chunkFor("/src/features/terminal/TerminalContextMenu.tsx");
if (!paneMenu || desktop.has(paneMenu.fileName) || workbench.has(paneMenu.fileName) || mobileHome.has(paneMenu.fileName) ||
    !chunkFor("/src/features/terminal/TerminalPane.tsx")?.dynamicImports.includes(paneMenu.fileName)) {
  throw new Error("TerminalContextMenu must load on demand");
}
const imeBridge = chunkFor("/src/features/terminal/imeBridge.ts");
if (!imeBridge || desktop.has(imeBridge.fileName) || workbench.has(imeBridge.fileName) || mobileHome.has(imeBridge.fileName)) {
  throw new Error("WebKit IME must load only during WebKit terminal preparation");
}
const profiles = chunkFor("/src/features/profiles/profileStore.ts");
if (!profiles || desktop.has(profiles.fileName) || workbench.has(profiles.fileName) || mobileHome.has(profiles.fileName)) {
  throw new Error("Profile storage must load only for detected programs or profile UI");
}
// A fresh workspace opens the shell picker through ModalHost.
const firstDialog = new Set([...desktop, ...workbench]);
collect(chunkFor("/src/app/Modals.tsx").fileName, firstDialog);
report("Desktop + first dialog", firstDialog);
const projectEditor = chunkFor("/src/app/ProjectDialog.tsx");
if (!projectEditor || firstDialog.has(projectEditor.fileName) || mobileHome.has(projectEditor.fileName)) {
  throw new Error("ProjectDialog must load only when opening projects");
}
if (chunkFor("/src/i18n/projectDialogCatalog.ts")?.fileName !== projectEditor.fileName) {
  throw new Error("Project dialog messages must ship in the lazy ProjectDialog chunk");
}
for (const name of ["MissionList", "MissionFleet"]) {
  const component = chunkFor(`/src/features/missions/${name}.tsx`);
  if (!component || firstDialog.has(component.fileName)) {
    throw new Error(`${name} must stay out of the first dialog's static imports`);
  }
}
const managedRun = chunkFor("/src/features/workloads/ManagedRunDialog.tsx");
if (!managedRun || firstDialog.has(managedRun.fileName)) {
  throw new Error("ManagedRunDialog must stay out of the first dialog's static imports");
}
for (const [name, source, ...pageAssets] of [
  ["webglRenderer", "/src/features/terminal/webglRenderer.ts"],
  ["SummaryPanel", "/src/features/summary/SummaryPanel.tsx",
    "/src/features/summary/SummaryItem.tsx", "/src/features/summary/summary.css"],
  ["AutomationPage", "/src/features/automation/AutomationPage.tsx",
    "/src/i18n/automationPageCatalog.ts", "/src/features/automation/automation.css"],
  ["SettingsPage", "/src/app/SettingsPage.tsx", "/src/i18n/settingsPageCatalog.ts", "/src/i18n/missionSetupCatalog.ts"],
  ["MissionCreateSidebar", "/src/features/missions/MissionCreateSidebar.tsx", "/src/i18n/missionSetupCatalog.ts"],
  ["ResultReview", "/src/features/missions/ResultReview.tsx", "/src/features/missions/ResultImport.tsx",
    "/src/i18n/missionResultCatalog.ts"],
]) {
  const target = chunkFor(source);
  if (!target) throw new Error(`Missing module: ${source}`);
  if (desktop.has(target.fileName)) throw new Error(`${name} must be lazy`);
  const files = new Set(desktop);
  collect(target.fileName, files);
  if (name === "ResultReview") {
    const mission = new Set(desktop);
    collect(chunkFor("/src/features/missions/MissionPage.tsx").fileName, mission);
    for (const module of [source, "/src/features/missions/ResultImport.tsx"]) {
      if (mission.has(chunkFor(module).fileName)) throw new Error(`${module} must load after MissionPage`);
    }
    report("Desktop + MissionPage", mission);
  }
  for (const asset of pageAssets) {
    const owner = chunkFor(asset);
    if (!owner || desktop.has(owner.fileName) || !files.has(owner.fileName)) {
      throw new Error(`${asset} must load with ${name}`);
    }
  }
  if (name === "SettingsPage") {
    const integrations = chunkFor("/src/features/settings/IntegrationPanel.tsx");
    if (!integrations || files.has(integrations.fileName)) {
      throw new Error("IntegrationPanel must load after SettingsPage");
    }
  }
  if (name === "AutomationPage") {
    const editor = chunkFor("/src/features/automation/VersionPanel.tsx");
    if (!editor || files.has(editor.fileName)) throw new Error("VersionPanel must load after AutomationPage");
    const expanded = new Set(files);
    collect(editor.fileName, expanded);
    for (const module of ["RolloutControls", "AutomaticRollout"]) {
      const owner = chunkFor(`/src/features/automation/${module}.tsx`);
      if (!owner || files.has(owner.fileName) || !expanded.has(owner.fileName)) {
        throw new Error(`${module} must load with VersionPanel`);
      }
    }
    report("AutomationPage + VersionPanel", expanded);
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
