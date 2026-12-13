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
  private issue = false;
  private previous?: string;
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
    this.unsubscribe = onWorkspaceSaved(raw => { void this.enqueue(raw).catch(() => this.report(true)); });
    if (!this.blocked && state.tabs.length) {
      try { void this.enqueue(encodeWorkspace(state)).catch(() => this.report(true)); }
      catch { this.report(true); }
    }
  }
  private async enqueue(raw: string) {
    if (this.stopped || this.blocked) throw Error("blocked");
    if (this.saving) {
      this.pending = raw;
      await this.saving;
      // A notification can arrive between the last iteration and finally.
      if (this.pending) await this.enqueue(this.pending);
      return;
    }
    this.pending = raw;
    this.saving = this.drain().finally(() => { this.saving = undefined; });
    return this.saving;
  }
  private async drain() {
    while (this.pending && !this.stopped) {
      const raw = this.pending;
      this.pending = undefined;
      if (raw === this.previous) { this.report(false); continue; }
      const active = currentProject();
      if (active.id !== this.id || active.revision !== this.revision) throw Error("switched");
      const revision = await this.write(this.id, this.name, this.revision, raw);
      const digest = await fingerprint(raw);
      if (this.stopped) return;
      const latest = currentProject();
      if (latest.id !== this.id || latest.revision !== this.revision) throw Error("switched");
      this.revision = revision;
      localStorage.setItem(PROJECT_POINTER, JSON.stringify({ id: this.id, revision, fingerprint: digest }));
      this.previous = raw;
      this.report(false);
    }
  }
  async save(state: SavedWorkspace, name = this.name) {
    flushWorkspaceSave();
    if (getWorkspaceSaveIssue() || Object.values(state.panes).some(p => p.phase === "starting")) throw Error("busy");
    if (this.blocked) {
      const remote = (await this.list()).find(p => p.id === this.id);
      if ((remote?.revision ?? null) !== this.revision) throw Error("conflict");
      this.blocked = false;
    }
    if (this.saving) await this.saving;
    if (name !== this.name) {
      this.name = name;
      this.previous = undefined;
    }
    try { await this.enqueue(encodeWorkspace(state)); }
    catch (error) { this.report(true); throw error; }
  }
  async open(state: SavedWorkspace, target: TerminalProject | string, copy = false) {
    const same = typeof target !== "string" && target.id === this.id;
    if (!same && !copy) await this.save(state);
    const raw = encodeWorkspace(typeof target === "string" ? copy ? state : empty : await this.read(target));
    const id = typeof target === "string" ? crypto.randomUUID() : target.id;
    const revision = typeof target === "string" ? await this.write(id, target, null, raw) : target.revision;
    const digest = await fingerprint(raw);
    if (this.stopped) return;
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
    if (project.id === this.id || project.id === "default") throw Error("active");
    const result = await this.call({ action: "delete", id: project.id, revision: project.revision });
    if (result.kind !== "deleted") throw Error("delete");
    localStorage.removeItem(projectKey(project.id));
  }
  dispose() {
    this.stopped = true;
    this.unsubscribe?.();
  }
}
