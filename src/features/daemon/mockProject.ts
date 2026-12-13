import type { TerminalProject } from "../../generated/TerminalProject";
import type { TerminalProjectRequest } from "../../generated/TerminalProjectRequest";
import type { TerminalProjectResult } from "../../generated/TerminalProjectResult";
import { metadataText } from "../../store/metadata";
import { decodeWorkspace, encodeWorkspace } from "../../store/workspaceStorage";
import { base64ToBytes, bytesToBase64 } from "./base64";

const key = "iyagi.mock.terminal.projects";
const uploads = new Map<string, Uint8Array>();
type Row = TerminalProject & { raw: string };

export function mockProject(req: TerminalProjectRequest): TerminalProjectResult {
  const rows = JSON.parse(localStorage.getItem(key) ?? "[]") as Row[];
  if (req.action === "list") {
    const projects = rows.map(({ id, name, revision, tabs, bytes, updated_ms }) =>
      ({ id, name, revision, tabs, bytes, updated_ms }));
    return { kind: "list", projects };
  }
  if (req.action === "claimed") {
    const refs = new Set(rows.filter(row => row.id !== req.except).flatMap(row =>
      Object.values(decodeWorkspace(row.raw)?.panes ?? {}).map(p => JSON.stringify([p.hostId ?? "local", p.sessionId]))));
    return { kind: "claimed", keys: req.keys.filter(k => refs.has(k)) };
  }
  const current = rows.find(row => row.id === req.id);
  if ((current?.revision ?? null) !== req.revision) throw Error("revision");
  if (req.action === "read" && current) return {
    kind: "chunk", data_b64: bytesToBase64(new TextEncoder().encode(current.raw).subarray(req.offset, req.offset + 36000)),
  };
  const others = rows.filter(row => row !== current);
  if (req.action === "delete" && req.id !== "default") {
    localStorage.setItem(key, JSON.stringify(others));
    return { kind: "deleted" };
  }
  if (req.action !== "write" || others.length >= 16 || metadataText(req.name) !== req.name) throw Error("invalid");
  const before = uploads.get(req.upload) ?? new Uint8Array();
  const part = base64ToBytes(req.data_b64);
  if (before.length !== req.offset || req.offset + part.length > 512000) throw Error("offset");
  const data = new Uint8Array(req.offset + part.length);
  data.set(before);
  data.set(part, req.offset);
  if (!req.complete) {
    uploads.set(req.upload, data);
    return { kind: "pending" };
  }
  uploads.delete(req.upload);
  const state = decodeWorkspace(new TextDecoder("utf-8", { fatal: true }).decode(data));
  if (!state) throw Error("layout");
  const raw = encodeWorkspace(state);
  const revision = crypto.randomUUID();
  const row: Row = { id: req.id, name: req.name, revision, raw, tabs: state.tabs.length,
    bytes: new TextEncoder().encode(raw).length, updated_ms: Date.now() };
  localStorage.setItem(key, JSON.stringify([row, ...others]));
  return { kind: "saved", revision };
}
