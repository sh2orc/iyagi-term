import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LaunchRequest } from "../../generated/LaunchRequest";
import { t } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { RpcClientError } from "../daemon/client";
import { MissionCreate } from "./MissionCreate";
import { click, flushAsync, installMockClient, renderUi, resetAllMissionState, setValue } from "./testSupport";

const previous = useWorkbenchStore.getState();
let root: string, home: string;
/** The person's own Git settings, hooks and signing must not matter. */
const env = () => ({ PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: "1" });
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: env(), encoding: "utf8" }).trim();

/** Runs what the form launches for real, and inspects the folder the way the daemon does. */
function realGitClient() {
  const client = installMockClient(), inspect = client.repositoryInspect.bind(client);
  const launch = vi.spyOn(client, "workloadLaunch").mockImplementation(async ({ program, argv, cwd }: LaunchRequest) => {
    const { status } = spawnSync(program, argv, { cwd, env: env() });
    useWorkbenchStore.setState({ workloads: [{ workload_id: "git", state: status ? "FAILED" : "SUCCEEDED" }] as never });
    return { workload_id: "git", session_id: null, state: "RUNNING" } as never;
  });
  vi.spyOn(client, "repositoryInspect").mockImplementation(async ({ path }) => {
    const refuse = (reason_code: string) => { throw new RpcClientError("INVALID_ARGUMENT", reason_code, false, { reason_code }); };
    if (spawnSync("git", ["-C", path, "rev-parse", "--git-dir"], { env: env() }).status) refuse("not_a_repository");
    if (spawnSync("git", ["-C", path, "rev-parse", "-q", "--verify", "HEAD"], { env: env() }).status) refuse("no_commits");
    return inspect({ path });
  });
  return launch;
}
const open = async (path: string) => {
  const ui = renderUi(<MissionCreate onClose={() => {}} initialRepositoryPath={path} />);
  await flushAsync(30);
  const find = <T extends HTMLElement>(id: string) => ui.container.querySelector<T>(`[data-testid="${id}"]`);
  return { ...ui, find, button: () => find("create-folder-setup")?.querySelector("button") ?? null };
};

beforeEach(() => {
  resetAllMissionState();
  root = realpathSync(mkdtempSync(join(tmpdir(), "iyagi-folder-")));
  home = join(root, "home");
  mkdirSync(home);
  useWorkbenchStore.setState({ homeDir: `${home}/`, workloads: [] });
});
afterEach(() => {
  useWorkbenchStore.setState(previous, true);
  resetAllMissionState();
  rmSync(root, { recursive: true, force: true });
});

it.skipIf(process.platform === "win32").each(["files", "missing", "staged"])("터미널 없이 폴더를 작업 저장소로 준비한다 (%s)", async kind => {
  const folder = join(home, "My 'app'"), path = kind === "staged" ? join(folder, "src") : folder;
  if (kind !== "missing") {
    mkdirSync(join(folder, "src"), { recursive: true });
    writeFileSync(join(folder, "note.txt"), "내 파일");
  }
  if (kind === "staged") { git(folder, "init", "-q"); git(folder, "add", "note.txt"); }
  const launch = realGitClient(), ui = await open(path);
  try {
    setValue(ui.find<HTMLTextAreaElement>("create-goal")!, "로그인 개선");
    expect(ui.find("create-repo-error")!.textContent)
      .toContain(t(`missions.error.reason.${kind === "staged" ? "noCommits" : "notRepository"}`));
    ui.button()!.focus();
    click(ui.button());
    await flushAsync(30);
    expect(launch).toHaveBeenCalledOnce();
    expect(ui.button()).toBeNull();
    expect(ui.find("create-repo-error")).toBeNull();
    expect(ui.find("create-repo-status")!.textContent).toContain(path);
    // The button is gone: the focus stays in the form.
    expect(document.activeElement).toBe(ui.find("create-repo"));
    expect(ui.find<HTMLTextAreaElement>("create-goal")!.value).toBe("로그인 개선");
    // One empty commit. Files, and what was staged, are untouched.
    expect(git(folder, "rev-list", "--count", "HEAD")).toBe("1");
    expect(git(folder, "ls-tree", "-r", "HEAD")).toBe("");
    expect(git(folder, "status", "--porcelain")).toBe({ files: "?? note.txt", missing: "", staged: "A  note.txt" }[kind]);
    if (kind !== "missing") expect(readFileSync(join(folder, "note.txt"), "utf8")).toBe("내 파일");
  } finally { ui.unmount(); }
});

it.skipIf(process.platform === "win32")("준비하지 못하면 이유를 알리고 같은 단추로 다시 시도한다. 이미 있는 커밋은 옮기지 않는다", async () => {
  const path = join(home, "app");
  writeFileSync(path, "폴더가 아닌 파일");
  const launch = realGitClient(), ui = await open(path);
  try {
    ui.button()!.focus();
    click(ui.button());
    await flushAsync(30);
    expect(ui.find("create-folder-setup")!.querySelector('[role="alert"]')!.textContent).toBe(t("missions.folderSetup.failed"));
    expect(document.activeElement).toBe(ui.button());
    expect(readFileSync(path, "utf8")).toBe("폴더가 아닌 파일");
    rmSync(path);
    click(ui.button());
    await flushAsync(30);
    expect(ui.button()).toBeNull();
    const head = git(path, "rev-parse", "HEAD"), { program, argv, cwd } = launch.mock.calls[1][0];
    expect(spawnSync(program, argv, { cwd, env: env() }).status).not.toBe(0);
    expect(git(path, "rev-parse", "HEAD")).toBe(head);
  } finally { ui.unmount(); }
});

it.skipIf(process.platform === "win32").each(["", "/", "/.."])("홈 폴더나 그 위 폴더는 저장소로 만들지 않고, 경로를 입력하지 않아도 제안한 폴더로 시작할 수 있다 (%s)", async above => {
  const launch = realGitClient(), path = above === "/.." ? root : home + above, ui = await open(path), folder = join(home, "my-app");
  try {
    setValue(ui.find<HTMLTextAreaElement>("create-goal")!, "로그인 개선");
    expect(ui.button()).toBeNull();
    const offer = ui.find("create-folder-home")!;
    expect(offer.textContent).toContain(t("missions.folderSetup.home"));
    const pick = offer.querySelector("button")!;
    expect(pick.textContent).toBe(folder);
    click(pick);
    await flushAsync(30);
    // Choosing only fills in the path: the folder is made by the next button, after its explanation.
    expect(ui.find<HTMLInputElement>("create-repo")!.value).toBe(folder);
    expect(document.activeElement).toBe(ui.find("create-repo"));
    expect(ui.find("create-restore-folder")).toBeNull();
    expect(launch).not.toHaveBeenCalled();
    expect(existsSync(folder)).toBe(false);
    click(ui.button());
    await flushAsync(30);
    expect(launch).toHaveBeenCalledOnce();
    expect(ui.find("create-repo-status")!.textContent).toContain(folder);
    expect(ui.find<HTMLTextAreaElement>("create-goal")!.value).toBe("로그인 개선");
    expect(git(folder, "rev-list", "--count", "HEAD")).toBe("1");
    expect(existsSync(join(home, ".git"))).toBe(false);
  } finally { ui.unmount(); }
});

it.skipIf(process.platform === "win32")("제안한 폴더에 이미 쓰던 저장소가 있으면 새로 만들지 않고 그대로 쓴다", async () => {
  const folder = join(home, "my-app"), launch = realGitClient();
  mkdirSync(folder);
  git(folder, "init", "-q");
  git(folder, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "mine", "--allow-empty");
  const head = git(folder, "rev-parse", "HEAD"), ui = await open(home);
  try {
    click(ui.find("create-folder-home")!.querySelector("button"));
    await flushAsync(30);
    expect(ui.button()).toBeNull();
    expect(ui.find("create-repo-status")!.textContent).toContain(folder);
    expect(launch).not.toHaveBeenCalled();
    expect(git(folder, "rev-parse", "HEAD")).toBe(head);
  } finally { ui.unmount(); }
});

it.skipIf(process.platform === "win32").each(["app/..", "link", "unborn"])("돌려 적은 경로로도 홈 폴더를 저장소로 만들지 않는다 (%s)", async kind => {
  if (kind === "link") symlinkSync(home, join(root, "link"));
  if (kind === "unborn") git(home, "init", "-q");
  const launch = realGitClient(), ui = await open(kind === "link" ? join(root, "link") : `${home}/${kind}`);
  try {
    click(ui.button());
    await flushAsync(30);
    expect(launch).toHaveBeenCalledOnce();
    expect(ui.find("create-folder-setup")!.querySelector('[role="alert"]')).not.toBeNull();
    if (kind === "unborn") expect(() => git(home, "rev-parse", "-q", "--verify", "HEAD")).toThrow();
    else expect(existsSync(join(home, ".git"))).toBe(false);
  } finally { ui.unmount(); }
});
