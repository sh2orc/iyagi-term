import type { PaletteEntry } from "../../generated/PaletteEntry";
import type { PaletteRequest } from "../../generated/PaletteRequest";
import type { PaletteResult } from "../../generated/PaletteResult";
import { auditText } from "../automation/auditMask";
import { AUTOMATION_LIMITS } from "../automation/automationSpec";
import { utf8ByteLength } from "../schedule/scheduleText";
import { RpcClientError } from "./client";

// In-browser fixture. The desktop uses the daemon's guarded PTY writer.
export class MockPalette {
  templates: PaletteEntry[] = [];
  recent: PaletteEntry[] = [];
  private previews = new Map<string, { session: string; entry: PaletteEntry; high: boolean; expires: number }>();

  request(req: PaletteRequest, uuid: () => string): PaletteResult {
    const fail = (reason_code: string): never => {
      throw new RpcClientError("INVALID_ARGUMENT", "Invalid palette request", false, { reason_code });
    };
    if (req.action === "search") {
      const words = req.query.toLowerCase().split(/\s+/);
      const rows = (req.scope === "recent" ? this.recent : this.templates)
        .filter(row => words.every(w => (row.name + " " + row.pattern).toLowerCase().includes(w)));
      if (req.scope === "templates") rows.sort((a, b) => Number(b.pinned) - Number(a.pinned));
      return { kind: "page", entries: structuredClone(rows.slice(req.offset, req.offset + req.limit)), total: rows.length };
    }
    if (req.action === "delete" || req.action === "pin") {
      const row = this.templates.find(e => e.id === req.id);
      if (req.action === "delete") this.templates = this.templates.filter(e => e !== row);
      else if (row) row.pinned = req.pinned;
      else fail("palette_expired");
      return { kind: "saved", id: req.id };
    }
    if (req.action === "execute") {
      const previous = this.recent.find(e => e.id === req.ticket);
      if (previous?.outcome) return { kind: "execution", outcome: previous.outcome };
      const p = this.previews.get(req.ticket);
      if (!p || p.session !== req.session_id || p.expires < Date.now()) return fail("palette_expired");
      if (p.high && !req.risk_confirmed) return fail("palette_confirm");
      this.previews.delete(req.ticket);
      this.recent.unshift({ ...p.entry, at_ms: Date.now(), outcome: "sent" });
      this.recent.length = Math.min(10000, this.recent.length);
      return { kind: "execution", outcome: "sent" };
    }
    const { name, pattern } = req;
    if ([name, pattern].some(v => auditText(v) === "[redacted]")) fail("palette_sensitive");
    const entry = { id: uuid(), name, pattern, pinned: false, at_ms: Date.now(), outcome: null };
    if (req.action === "save") {
      const old = this.templates.find(t => t.name === name && t.pattern === pattern);
      if (!old) this.templates.unshift({ ...entry, pinned: req.pinned });
      return { kind: "saved", id: old?.id ?? entry.id };
    }
    const command = pattern.replace(/\{\{(\w+)\}\}/g, (_, key: string) => req.values[key] || fail("palette_variables"));
    if (utf8ByteLength(command) > AUTOMATION_LIMITS.TEXT_MAX_BYTES) fail("palette_format");
    if (auditText(command) === "[redacted]") fail("palette_sensitive");
    const high = /[;&|<>`$]|\b(rm|sudo|deploy|push|reset|delete|drop|curl|wget|publish|shutdown|mv)\b|배포|삭제/i.test(command);
    this.previews.set(entry.id, { session: req.session_id, entry, high, expires: Date.now() + 90000 });
    return { kind: "preview", ticket: entry.id, command, high_risk: high };
  }
}
