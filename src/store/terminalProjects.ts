import type { DaemonClient } from "../features/daemon/client";
import type { TerminalProject } from "../generated/TerminalProject";
import type { DeletedProject } from "../generated/DeletedProject";
import type { TerminalProjectRequest } from "../generated/TerminalProjectRequest";
import { base64ToBytes, bytesToBase64 } from "../features/daemon/base64";
import { deleteFileDraft } from "./projectFiles";
import { metadataText } from "./metadata";
import { sameLayout } from "./sameLayout";
import { currentProject, decodeWorkspace, encodeWorkspace, flushWorkspaceSave, getWorkspaceSaveIssue,
  MAX_WORKSPACE_LENGTH, onWorkspaceSaved, PROJECT_POINTER, projectKey, readProjectPointer, switchWorkspace, type PersistedTab, type SavedWorkspace } from "./workspaceStorage";

// The daemon's v3 layout accepts only terminal, mission and agent-view tabs.
// Keep monitor tabs in the local workspace and its fingerprint, never the upload.
function projectCheckpoint(raw: string): string {
  if (!raw.includes('"kind":"fleet"') && !raw.includes('"kind":"ai-office"')) return raw;
  const layout: { tabs: PersistedTab[]; activeTabId: string | null; focusedLeafId: string | null } = JSON.parse(raw);
  const previous = layout.tabs;
  const supported = (tab: PersistedTab) => tab.kind !== "fleet" && tab.kind !== "ai-office";
  layout.tabs = previous.filter(supported);
  const active = previous.find(tab => tab.id === layout.activeTabId);
  if (active && !supported(active)) {
    const next = previous.slice(previous.indexOf(active) + 1).find(supported) ?? layout.tabs.at(-1);
    layout.activeTabId = next?.id ?? null;
    layout.focusedLeafId = null;
  }
  return JSON.stringify(layout);
}

const CHUNK = 36_000;
const encode = (text: string) => new TextEncoder().encode(text);
// The digest identifies a fully acknowledged local layout. On the next
// startup avoid a duplicate upload, but still send edits flushed on pagehide.
async function fingerprint(raw: string) {
  if (!globalThis.crypto?.subtle) return undefined;
  return bytesToBase64(new Uint8Array(await crypto.subtle.digest("SHA-256", encode(raw))));
}
const empty: SavedWorkspace = { tabs: [], panes: {}, activeTabId: null, focusedLeafId: null };
const hasStartingPane = (state: SavedWorkspace) => Object.values(state.panes).some(p => p.phase === "starting");

// 재시도에서 한글 조합 방식만 달라져도 같은 요청이다. 저장한 이름 자체는 바꾸지 않는다.
function sameCreation(previous: { name: string; raw: string }, name: string, raw: string) {
  return previous.raw === raw && previous.name.normalize("NFC") === name.normalize("NFC");
}

export class TerminalProjects {
  id = "default";
  name = "Default";
  private revision: string | null = null;
  private blocked = false;
  private stopped = false;
  private openSequence = 0;
  private creating?: { name: string; raw: string; result: Promise<{ id: string; revision: string }> };
  private pendingCreation?: { id: string; name: string; raw: string; revision?: string };
  private issue = false;
  private ignored = false;
  private previous?: string;
  private pendingCheckpoint?: { raw: string; name: string; revision: string };
  private autoSaveVersion = 0;
  private pending?: string;
  private saving?: Promise<void>;
  private unsubscribe?: () => void;
  private listeners = new Set<() => void>();
  constructor(private client: DaemonClient) {}

  // 종료 포트(quit.ts)는 이 창의 인스턴스를 모른다: 배치를 지켜보는 인스턴스를 모아 두고 그 업로드를 기다리게 한다.
  private static watching = new Set<TerminalProjects>();
  /** 저장한 배치의 데몬 업로드와 리비전 기록이 끝나거나(실패 포함) timeoutMs가 지나면 끝난다. */
  static async uploadsSettled(timeoutMs: number) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const uploads = [...TerminalProjects.watching].map(async projects => {
      while (projects.saving) await projects.saving.catch(() => undefined);
    });
    await Promise.race([Promise.all(uploads), new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); })]);
    clearTimeout(timer);
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  failed = () => this.issue && !this.ignored;
  /** 지금의 저장 실패 안내를 거둔다. 저장 상태는 그대로다: 실패가 풀리거나 직접 다시 저장하면 무시도 끝난다. */
  ignoreIssue = (on = true) => {
    // 실패가 없을 때는 켜지 않는다: 켜 두면 다음 실패가 조용히 묻힌다.
    const ignored = on && this.issue;
    if (this.ignored === ignored) return;
    this.ignored = ignored;
    for (const notify of this.listeners) notify();
  };
  private saveStatus: "saving" | "saved" | null = null;
  layoutSaveStatus = () => this.saveStatus;
  private report(failed: boolean, status: "saving" | "saved" | null = failed ? null : "saved") {
    if (this.issue === failed && this.saveStatus === status) return;
    this.issue = failed;
    if (!failed) this.ignored = false;
    this.saveStatus = status;
    for (const notify of this.listeners) notify();
  }
  private async call(request: TerminalProjectRequest) {
    if (!this.client.terminalProject) throw Error("unsupported");
    return this.client.terminalProject(request);
  }
  async list(onDeleted?: (rows: DeletedProject[]) => void) {
    const result = await this.call({ action: "list" });
    if (result.kind !== "list") throw Error("list");
    onDeleted?.((result.deleted ?? []).map(p => ({ ...p, name: metadataText(p.name) })));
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
    const bytes = encode(projectCheckpoint(raw));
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
        const remote = encodeWorkspace(recovered);
        const usable = cached && !damaged;
        // 저장 확인 전에 종료·새로고침된 내 업로드는 다른 창의 변경이 아니다(데몬은 키 순서를 바꾸고 관제 탭은 올리지 않는다):
        // 로컬 배치를 두고 리비전만 기록한다.
        const sent = usable && localRaw !== remote ? decodeWorkspace(projectCheckpoint(localRaw)) : null;
        const own = !!sent && sameLayout(encodeWorkspace(sent), remote);
        if (usable && !acknowledged && !own && localRaw !== remote) throw Error("conflict");
        // 데몬의 배치를 받아도 올리지 않는 관제 탭은 이 창에 남긴다. 모두 종료해 비운 배치에는 되살리지 않는다.
        if (usable && !own && recovered.tabs.length) recovered.tabs.push(...local.tabs.filter(tab => tab.kind === "fleet" || tab.kind === "ai-office"));
        const checkpoint = own ? localRaw : encodeWorkspace(recovered);
        const digest = await fingerprint(checkpoint);
        // 복구본 조회와 해시 계산 중 다른 창에서 전환하거나 저장한 프로젝트를 덮지 않는다.
        const latest = currentProject();
        if (latest.id !== pointer.id || latest.revision !== pointer.revision) throw Error("switched");
        if (!this.stopped) {
          // 배치 쓰기가 실패하면 다음 실행에서 이전 캐시를 최신으로 오인하지 않도록 한다.
          localStorage.setItem(projectKey(this.id), checkpoint);
          localStorage.setItem(PROJECT_POINTER, JSON.stringify({ id: this.id, revision: project.revision, fingerprint: digest }));
        }
        this.revision = project.revision;
        this.previous = checkpoint;
        return own ? undefined : recovered;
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
      this.autoSaveVersion++;
      // 재시도에서 원격 리비전을 확인하기 전에는 최신 배치만 보관한다.
      if (this.blocked) {
        this.pending = raw;
        return;
      }
      void this.enqueue(raw).catch(() => this.report(true));
    });
    TerminalProjects.watching.add(this);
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
  private async recordCheckpoint(overwrite = false) {
    const saved = this.pendingCheckpoint;
    if (!saved) return;
    const digest = await fingerprint(saved.raw);
    if (this.stopped) return;
    const latest = readProjectPointer();
    // 덮어쓰기는 다른 창이 기록한 리비전 위에 쓴 것이라 프로젝트만 같으면 된다.
    if (latest.id !== this.id || (!overwrite && latest.revision !== this.revision)) throw Error("switched");
    localStorage.setItem(PROJECT_POINTER, JSON.stringify({ id: this.id, revision: saved.revision, fingerprint: digest }));
    this.name = saved.name;
    this.revision = saved.revision;
    this.previous = saved.raw;
    this.pendingCheckpoint = undefined;
  }
  private async drain(requestedName?: string) {
    // 데몬 저장 후 선택 기록만 실패했다면 다른 창이 배치를 바꾸지 않았을 때만 기록을 마친다.
    if (this.pendingCheckpoint) {
      const remote = (await this.list()).find(row => row.id === this.id);
      if (remote?.revision !== this.pendingCheckpoint.revision) throw Error("switched");
      await this.recordCheckpoint();
    }
    const name = requestedName ?? this.name;
    while (this.pending && !this.stopped) {
      const raw = this.pending;
      this.pending = undefined;
      if (raw === this.previous && name === this.name) { this.report(false); continue; }
      // 저장 전후에 선택 기록을 읽지 못하면 기본 프로젝트로 간주하지 않는다.
      const active = readProjectPointer();
      if (active.id !== this.id || active.revision !== this.revision) throw Error("switched");
      this.report(this.issue, "saving");
      const revision = await this.write(this.id, name, this.revision, raw);
      this.pendingCheckpoint = { raw, name, revision };
      await this.recordCheckpoint();
      if (this.stopped) return;
      if (!this.pending) this.report(false);
    }
  }
  async save(state: SavedWorkspace, name?: string) {
    // 직접 저장하면 무시를 끝낸다: 또 실패하면 안내와 복구 사본 단추가 돌아와야 한다.
    this.ignoreIssue(false);
    flushWorkspaceSave();
    const version = this.autoSaveVersion;
    if (getWorkspaceSaveIssue() || hasStartingPane(state)) throw Error("busy");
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
      const latest = version !== this.autoSaveVersion ? this.pending ?? this.previous : undefined;
      const raw = latest ?? encodeWorkspace(state);
      await this.enqueue(raw, name);
    }
    catch (error) { this.report(true); throw error; }
  }
  /** 데몬의 저장본을 이 창의 배치로 덮어쓴다. 다른 창이 저장한 배치를 버리므로 사용자가 직접 고를 때만 부른다. */
  async overwrite(state: SavedWorkspace) {
    flushWorkspaceSave();
    if (getWorkspaceSaveIssue() || hasStartingPane(state)) throw Error("busy");
    while (this.saving) await this.saving.catch(() => undefined);
    this.saving = (async () => {
      // 다른 프로젝트로 전환한 뒤에는 이 창의 배치로 덮어쓰지 않는다.
      if (this.stopped || readProjectPointer().id !== this.id) throw Error("switched");
      const remote = (await this.list()).find(p => p.id === this.id);
      const raw = encodeWorkspace(state);
      const name = remote?.name ?? this.name;
      // 방금 읽은 저장본을 기준으로 쓴다: 그 사이 또 바뀌면 데몬이 거절하고, 실패하면 이 창의 기록은 그대로다.
      const revision = await this.write(this.id, name, remote?.revision ?? null, raw);
      this.pendingCheckpoint = { raw, name, revision };
      await this.recordCheckpoint(true);
      this.blocked = false;
    })().finally(() => { this.saving = undefined; });
    try { await this.saving; }
    catch (error) { this.report(true); throw error; }
    // 덮어쓰는 동안 바뀐 배치는 이어서 올린다.
    if (this.pending) await this.enqueue(this.pending).catch(error => { this.report(true); throw error; });
    else this.report(false);
  }
  private async create(name: string, raw: string) {
    // 대화상자를 다시 열어 같은 요청을 제출하면 진행 중인 저장 결과를 공유한다.
    if (this.creating && sameCreation(this.creating, name, raw)) return this.creating.result;
    const request = { name, raw, result: this.createOrRecover(name, raw) };
    this.creating = request;
    try {
      return await request.result;
    } finally {
      if (this.creating === request) this.creating = undefined;
    }
  }
  private async createOrRecover(name: string, raw: string) {
    // 쓰기 응답이나 후속 목록 조회만 실패했다면 같은 요청의 저장본을 다시 연다.
    const pending = this.pendingCreation;
    let id: string = crypto.randomUUID();
    if (pending && sameCreation(pending, name, raw)) {
      const row = (await this.list()).find(project => project.id === pending.id);
      if (row) {
        const matches = pending.revision !== undefined
          ? row.revision === pending.revision
          : encodeWorkspace(await this.read(row)) === projectCheckpoint(raw);
        if (row.name !== pending.name || !matches) throw Error("switched");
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
  // 닫힌 창에서 이미 전송한 쓰기는 복구할 수 있도록 두고, 뒤늦은 전환과 재로딩을 막는다.
  cancelPendingSwitch() {
    this.openSequence++;
  }
  async open(state: SavedWorkspace, target: TerminalProject | string, copy = false) {
    // 복구 사본은 save를 거치지 않는다. 세션을 배정받기 전에 인코딩하면 해당 창이 빠질 수 있다.
    if (copy && hasStartingPane(state)) throw Error("busy");
    // 복원 도중 창을 다시 열어 다른 프로젝트를 선택해도 마지막 요청만 전환한다.
    const sequence = ++this.openSequence;
    const same = typeof target !== "string" && target.id === this.id;
    if (!same && !copy) await this.save(state);
    if (this.stopped || sequence !== this.openSequence) return;
    // 현재 배치 저장 이후, 복원본 조회나 새 프로젝트 쓰기 도중 다른 창이 갱신한 선택은 보존한다.
    // 배치가 같아 쓰기를 생략한 경우에도 저장을 기다리는 동안 선택이 바뀔 수 있다.
    const beforeTransfer = same || copy ? currentProject() : readProjectPointer();
    if (!same && !copy && (beforeTransfer.id !== this.id || beforeTransfer.revision !== this.revision)) throw Error("switched");
    const raw = encodeWorkspace(typeof target === "string" ? copy ? state : empty : await this.read(target));
    const { id, revision } = typeof target === "string" ? await this.create(target, raw) : target;
    const digest = await fingerprint(raw);
    if (this.stopped || sequence !== this.openSequence) return;
    // 대상 조회 중 생긴 세션도 전환 전에 저장한다. 처음 받은 state로 다시 저장하면 새 탭이 빠진다.
    if (!same && !copy) {
      flushWorkspaceSave();
      while (this.saving) await this.saving;
      if (this.stopped || sequence !== this.openSequence) return;
      if (getWorkspaceSaveIssue() || this.issue) throw Error("busy");
    }
    // 읽기·쓰기 응답을 기다리는 동안 다른 창에서 전환 대상을 삭제하거나 갱신할 수 있다.
    const rows = await this.list();
    if (this.stopped || sequence !== this.openSequence) return;
    if (!rows.some(row => row.id === id && row.revision === revision)) throw Error("switched");
    // 마지막 목록 조회 중에도 저장이 필요해졌다면 미저장 배치를 남겨 두고 재로드하지 않는다.
    if (!same && !copy) {
      flushWorkspaceSave();
      if (getWorkspaceSaveIssue() || this.saving || this.issue) throw Error("busy");
    }
    const latest = same || copy ? currentProject() : readProjectPointer();
    const expectedRevision = same || copy ? beforeTransfer.revision : this.revision;
    if (latest.id !== beforeTransfer.id || latest.revision !== expectedRevision) throw Error("switched");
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
    if (project.id === this.id || project.id === "default" || project.id === readProjectPointer().id) throw Error("active");
    // Never fall back to the irreversible delete RPC on older daemons.
    const result = await this.call({ action: "trash", id: project.id, revision: project.revision });
    if (result.kind !== "deleted") throw Error("delete");
    // Local cleanup failure must not turn a confirmed deletion into a retry.
    await deleteFileDraft(project.id).catch(() => undefined);
    try { localStorage.removeItem(projectKey(project.id)); }
    catch { /* The daemon already deleted the canonical checkpoint. */ }
  }
  async undoDelete({ id, revision }: DeletedProject) {
    if (id === this.id || id === "default" || id === readProjectPointer().id) throw Error("active");
    const result = await this.call({ action: "restore", id, revision });
    if (result.kind !== "saved") throw Error("restore");
  }
  dispose() {
    this.stopped = true;
    this.unsubscribe?.();
    TerminalProjects.watching.delete(this);
  }
}
