import type { DaemonClient } from "../features/daemon/client";
import type { TerminalProject } from "../generated/TerminalProject";
import type { TerminalProjectRequest } from "../generated/TerminalProjectRequest";
import { base64ToBytes, bytesToBase64 } from "../features/daemon/base64";
import { metadataText } from "./metadata";
import { currentProject, decodeWorkspace, encodeWorkspace, flushWorkspaceSave, getWorkspaceSaveIssue,
  MAX_WORKSPACE_LENGTH, onWorkspaceSaved, PROJECT_POINTER, projectKey, switchWorkspace, type SavedWorkspace } from "./workspaceStorage";

const CHUNK = 36_000;
const encode = (text: string) => new TextEncoder().encode(text);
// The digest identifies a fully acknowledged local layout. On the next
// startup avoid a duplicate upload, but still send edits flushed on pagehide.
async function fingerprint(raw: string) {
  if (!globalThis.crypto?.subtle) return undefined;
  return bytesToBase64(new Uint8Array(await crypto.subtle.digest("SHA-256", encode(raw))));
}
const empty: SavedWorkspace = { tabs: [], panes: {}, activeTabId: null, focusedLeafId: null };

export class TerminalProjects {
  id = "default";
  name = "Default";
  private revision: string | null = null;
  private blocked = false;
  private stopped = false;
  private openSequence = 0;
  private pendingCreation?: { id: string; name: string; raw: string; revision?: string };
  private issue = false;
  private previous?: string;
  private autoSaveVersion = 0;
  private pending?: string;
  private saving?: Promise<void>;
  private unsubscribe?: () => void;
  private listeners = new Set<() => void>();
  constructor(private client: DaemonClient) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  failed = () => this.issue;
  private report(failed: boolean) {
    if (this.issue === failed) return;
    this.issue = failed;
    for (const notify of this.listeners) notify();
  }
  private async call(request: TerminalProjectRequest) {
    if (!this.client.terminalProject) throw Error("unsupported");
    return this.client.terminalProject(request);
  }
  async list() {
    const result = await this.call({ action: "list" });
    if (result.kind !== "list") throw Error("list");
    return result.projects.map(p => ({ ...p, name: metadataText(p.name) }));
  }
  async read(project: TerminalProject) {
    const { id, revision, bytes } = project;
    if (!Number.isInteger(bytes) || bytes < 1 || bytes > MAX_WORKSPACE_LENGTH) throw Error("size");
    const raw = new Uint8Array(bytes);
    for (let offset = 0; offset < bytes; offset += CHUNK) {
      const result = await this.call({ action: "read", id, revision, offset });
      if (result.kind !== "chunk") throw Error("read");
      const chunk = base64ToBytes(result.data_b64);
      if (chunk.length !== Math.min(CHUNK, bytes - offset)) throw Error("incomplete");
      raw.set(chunk, offset);
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
    const workspace = decodeWorkspace(text);
    if (!workspace || workspace.tabs.length !== project.tabs) throw Error("damaged");
    return workspace;
  }
  private async write(id: string, name: string, revision: string | null, raw: string) {
    const bytes = encode(raw);
    if (!name.trim() || metadataText(name) !== name || encode(name).length > 128 || bytes.length > MAX_WORKSPACE_LENGTH) throw Error("limit");
    const upload = crypto.randomUUID();
    for (let offset = 0; offset < bytes.length; offset += CHUNK) {
      const data = bytes.subarray(offset, offset + CHUNK);
      const complete = offset + data.length === bytes.length;
      const result = await this.call({ action: "write", id, name, revision, upload, offset, data_b64: bytesToBase64(data), complete });
      if (complete && result.kind === "saved") return result.revision;
      if (complete || result.kind !== "pending") throw Error("upload");
    }
    throw Error("incomplete");
  }

  // Called before PTY discovery. A missing or quarantined local copy may be
  // repaired from a complete checkpoint. Never silently resolve diverging edits.
  async prepare(local: SavedWorkspace) {
    try {
      const pointer = currentProject();
      this.id = pointer.id;
      this.revision = pointer.revision;
      const raw = localStorage.getItem(projectKey(this.id));
      const cached = decodeWorkspace(raw);
      const damaged = raw && (!cached || cached.tabs.length !== JSON.parse(raw).tabs.length);
      const project = (await this.list()).find(p => p.id === this.id);
      if (!project) {
        if (this.revision || this.id !== "default") throw Error("missing");
        return;
      }
      this.name = project.name;
      const localRaw = encodeWorkspace(local);
      const acknowledged = !!pointer.fingerprint && pointer.fingerprint === await fingerprint(localRaw);
      if (acknowledged && cached && !damaged && this.revision === project.revision) this.previous = localRaw;
      if (!cached || damaged || this.revision !== project.revision) {
        const recovered = await this.read(project);
        const checkpoint = encodeWorkspace(recovered);
        if (cached && !damaged && !acknowledged && localRaw !== checkpoint) throw Error("conflict");
        this.revision = project.revision;
        this.previous = checkpoint;
        if (!this.stopped) {
          localStorage.setItem(PROJECT_POINTER, JSON.stringify({ id: this.id, revision: this.revision, fingerprint: await fingerprint(checkpoint) }));
          localStorage.setItem(projectKey(this.id), checkpoint);
        }
        return recovered;
      }
    } catch {
      this.blocked = true;
      this.report(true);
    }
  }

  async unclaimed(keys: string[]) {
    const claimed = new Set<string>();
    try {
      for (let start = 0; start < keys.length; start += 32) {
        const result = await this.call({ action: "claimed", except: this.id, keys: keys.slice(start, start + 32) });
        if (result.kind !== "claimed") throw Error("refs");
        for (const key of result.keys) claimed.add(key);
      }
    } catch {
      this.report(true);
      // When ownership is unknown, leave these PTYs in the workload list.
      return new Set<string>();
    }
    return new Set(keys.filter(key => !claimed.has(key)));
  }

  watch(state: SavedWorkspace) {
    if (this.stopped || !this.client.terminalProject || this.unsubscribe) return;
    this.unsubscribe = onWorkspaceSaved(raw => {
      if (!this.blocked) this.autoSaveVersion++;
      void this.enqueue(raw).catch(() => this.report(true));
    });
    if (!this.blocked && state.tabs.length) {
      try { void this.enqueue(encodeWorkspace(state)).catch(() => this.report(true)); }
      catch { this.report(true); }
    }
  }
  private async enqueue(raw: string, name?: string) {
    if (this.stopped || this.blocked) throw Error("blocked");
    if (this.saving) {
      this.pending = raw;
      await this.saving;
      // A notification can arrive between the last iteration and finally.
      if (this.pending) await this.enqueue(this.pending);
      return;
    }
    this.pending = raw;
    this.saving = this.drain(name).finally(() => { this.saving = undefined; });
    return this.saving;
  }
  private async drain(name = this.name) {
    while (this.pending && !this.stopped) {
      const raw = this.pending;
      this.pending = undefined;
      if (raw === this.previous && name === this.name) { this.report(false); continue; }
      const active = currentProject();
      if (active.id !== this.id || active.revision !== this.revision) throw Error("switched");
      const revision = await this.write(this.id, name, this.revision, raw);
      const digest = await fingerprint(raw);
      if (this.stopped) return;
      const latest = currentProject();
      if (latest.id !== this.id || latest.revision !== this.revision) throw Error("switched");
      // 실패한 이름을 다음 자동 저장이나 프로젝트 전환에서 다시 쓰지 않는다.
      this.name = name;
      this.revision = revision;
      localStorage.setItem(PROJECT_POINTER, JSON.stringify({ id: this.id, revision, fingerprint: digest }));
      this.previous = raw;
      this.report(false);
    }
  }
  async save(state: SavedWorkspace, name?: string) {
    flushWorkspaceSave();
    const version = this.autoSaveVersion;
    if (getWorkspaceSaveIssue() || Object.values(state.panes).some(p => p.phase === "starting")) throw Error("busy");
    if (this.blocked) {
      const remote = (await this.list()).find(p => p.id === this.id);
      if ((remote?.revision ?? null) !== this.revision) throw Error("conflict");
      // 최초 조회가 실패하면 this.name은 아직 "Default"다. 전환 전 자동 저장에는 확인한 이름을 쓴다.
      if (remote) this.name = remote.name;
      this.blocked = false;
    }
    // 이름 변경은 진행 중인 배치 자동 저장에 합치지 않고 별도로 보낸다.
    while (this.saving) await this.saving;
    // 기다리는 동안 더 새 배치가 저장됐으면 그 배치에 이름만 반영한다.
    try {
      const raw = version !== this.autoSaveVersion && this.previous !== undefined ? this.previous : encodeWorkspace(state);
      await this.enqueue(raw, name);
    }
    catch (error) { this.report(true); throw error; }
  }
  private async create(name: string, raw: string) {
    // 쓰기 응답이나 후속 목록 조회만 실패했다면 같은 요청의 저장본을 다시 연다.
    const pending = this.pendingCreation;
    let id: string = crypto.randomUUID();
    if (pending && pending.name === name && pending.raw === raw) {
      const row = (await this.list()).find(project => project.id === pending.id);
      if (row) {
        const matches = pending.revision !== undefined
          ? row.revision === pending.revision
          : encodeWorkspace(await this.read(row)) === raw;
        if (row.name !== name || !matches) throw Error("switched");
        return row;
      }
      // 응답을 잃은 첫 요청이 아직 처리 중이어도 같은 ID로 두 번 생성할 수 없다.
      if (pending.revision === undefined) id = pending.id;
    }
    const creation: NonNullable<typeof this.pendingCreation> = { id, name, raw };
    this.pendingCreation = creation;
    const revision = await this.write(id, name, null, raw);
    creation.revision = revision;
    return { id, revision };
  }
  async open(state: SavedWorkspace, target: TerminalProject | string, copy = false) {
    // 복원 도중 창을 다시 열어 다른 프로젝트를 선택해도 마지막 요청만 전환한다.
    const sequence = ++this.openSequence;
    const same = typeof target !== "string" && target.id === this.id;
    if (!same && !copy) await this.save(state);
    if (this.stopped || sequence !== this.openSequence) return;
    // 현재 배치 저장 이후, 복원본 조회나 새 프로젝트 쓰기 도중 다른 창이 갱신한 선택은 보존한다.
    const beforeTransfer = currentProject();
    const raw = encodeWorkspace(typeof target === "string" ? copy ? state : empty : await this.read(target));
    const { id, revision } = typeof target === "string" ? await this.create(target, raw) : target;
    const digest = await fingerprint(raw);
    if (this.stopped || sequence !== this.openSequence) return;
    // 새 저장본은 쓰기 응답 전에 다른 창의 목록에 나타나 삭제될 수 있다.
    if (typeof target === "string") {
      const rows = await this.list();
      if (this.stopped || sequence !== this.openSequence) return;
      if (!rows.some(row => row.id === id && row.revision === revision)) throw Error("switched");
    }
    const latest = currentProject();
    if (latest.id !== beforeTransfer.id || latest.revision !== beforeTransfer.revision) throw Error("switched");
    switchWorkspace(raw, id, revision, digest);
    // Keep only the active named cache and the legacy default. The previous
    // named checkpoint was acknowledged before switching. Never purge drafts.
    if (id !== this.id && this.id !== "default" && this.previous) {
      try {
        const key = projectKey(this.id);
        if (localStorage.getItem(key) === this.previous) localStorage.removeItem(key);
      } catch { /* An obsolete cache must not abort a committed switch. */ }
    }
    this.dispose();
    location.reload();
  }
  async remove(project: TerminalProject) {
    if (project.id === this.id || project.id === "default" || project.id === currentProject().id) throw Error("active");
    const result = await this.call({ action: "delete", id: project.id, revision: project.revision });
    if (result.kind !== "deleted") throw Error("delete");
    try { localStorage.removeItem(projectKey(project.id)); }
    catch { /* The daemon already deleted the canonical checkpoint. */ }
  }
  dispose() {
    this.stopped = true;
    this.unsubscribe?.();
  }
}
