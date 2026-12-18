import type { TerminalProject } from "../../generated/TerminalProject";
import type { TerminalProjectRequest } from "../../generated/TerminalProjectRequest";
import type { TerminalProjectResult } from "../../generated/TerminalProjectResult";
import { metadataText } from "../../store/metadata";
import { decodeWorkspace, encodeWorkspace } from "../../store/workspaceStorage";
import { base64ToBytes, bytesToBase64 } from "./base64";

const key = "iyagi.mock.terminal.projects";
const uploads = new Map<string, { id: string; name: string; revision: string | null; data: Uint8Array }>();
type Row = TerminalProject & { raw: string; expires_ms?: number };

function sessionKeys(row: Row) {
  return Object.values(decodeWorkspace(row.raw)?.panes ?? {}).map(p => JSON.stringify([p.hostId ?? "local", p.sessionId]));
}

export function mockProject(req: TerminalProjectRequest): TerminalProjectResult {
  const all = JSON.parse(localStorage.getItem(key) ?? "[]") as Row[];
  const rows = all.filter(row => row.expires_ms === undefined);
  const now = Date.now();
  const deleted = all.filter(row => row.expires_ms !== undefined && row.expires_ms > now);
  if (rows.length + deleted.length !== all.length) localStorage.setItem(key, JSON.stringify([...rows, ...deleted]));
  if (req.action === "list") {
    const projects = rows.map(({ id, name, revision, tabs, bytes, updated_ms }) =>
      ({ id, name, revision, tabs, bytes, updated_ms }));
    // 데몬의 ORDER BY updated DESC, id와 같은 순서로 반환한다.
    projects.sort((a, b) => b.updated_ms - a.updated_ms || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return { kind: "list", projects, deleted: deleted.map(({ id, revision, name, expires_ms }) =>
      ({ id, revision, name, expires_ms: expires_ms! })) };
  }
  if (req.action === "claimed") {
    const refs = new Set(rows.filter(row => row.id !== req.except).flatMap(sessionKeys));
    return { kind: "claimed", keys: req.keys.filter(k => refs.has(k)) };
  }
  const current = rows.find(row => row.id === req.id);
  if (req.action === "restore") {
    const saved = deleted.find(row => row.id === req.id && row.revision === req.revision);
    if (!saved || current || req.id === "default" || rows.length >= 16 || !decodeWorkspace(saved.raw)) throw Error("restore");
    const claimed = new Set(rows.flatMap(sessionKeys));
    if (sessionKeys(saved).some(k => claimed.has(k))) throw Error("claimed");
    const revision = crypto.randomUUID();
    const restored = { ...saved, expires_ms: undefined, revision, updated_ms: now };
    localStorage.setItem(key, JSON.stringify([restored, ...rows, ...deleted.filter(row => row !== saved)]));
    return { kind: "saved", revision };
  }
  if ((current?.revision ?? null) !== req.revision) throw Error("revision");
  if (req.action === "read" && current) return {
    kind: "chunk", data_b64: bytesToBase64(new TextEncoder().encode(current.raw).subarray(req.offset, req.offset + 36000)),
  };
  const others = rows.filter(row => row !== current);
  if ((req.action === "delete" || req.action === "trash") && current && req.id !== "default") {
    if (req.action === "trash") {
      if (deleted.length >= 32) throw Error("full");
      deleted.unshift({ ...current, expires_ms: now + 600_000 });
    }
    localStorage.setItem(key, JSON.stringify([...others, ...deleted]));
    return { kind: "deleted" };
  }
  if (req.action !== "write" || others.length >= 16 || metadataText(req.name) !== req.name) throw Error("invalid");
  const pending = uploads.get(req.upload);
  if (pending && (pending.id !== req.id || pending.name !== req.name || pending.revision !== req.revision)) {
    throw Error("upload");
  }
  const before = pending?.data ?? new Uint8Array();
  const part = base64ToBytes(req.data_b64);
  if (before.length !== req.offset || req.offset + part.length > 512000) throw Error("offset");
  const data = new Uint8Array(req.offset + part.length);
  data.set(before);
  data.set(part, req.offset);
  if (!req.complete) {
    uploads.set(req.upload, { id: req.id, name: req.name, revision: req.revision, data });
    return { kind: "pending" };
  }
  uploads.delete(req.upload);
  const state = decodeWorkspace(new TextDecoder("utf-8", { fatal: true }).decode(data));
  if (!state) throw Error("layout");
  const raw = encodeWorkspace(state);
  const revision = crypto.randomUUID();
  const row: Row = { id: req.id, name: req.name, revision, raw, tabs: state.tabs.length,
    bytes: new TextEncoder().encode(raw).length, updated_ms: Date.now() };
  localStorage.setItem(key, JSON.stringify([row, ...others, ...deleted]));
  return { kind: "saved", revision };
}
