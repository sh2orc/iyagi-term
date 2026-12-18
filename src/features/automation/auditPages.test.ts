import { expect, it, vi } from "vitest";
import type { AutomationChangedPayload } from "../../generated/AutomationChangedPayload";
import { collectAudit, serializeAudit } from "./auditPages";

const event = (text: string, id = "1"): AutomationChangedPayload => ({
  event_id: id, at_ms: 100, change: "updated", rule_id: "rule", reason_code: "approved", text,
  audit: { trigger: "manual", submit: false, proposal_id: "p" },
});

it("JSON exports only known masked fields even if the daemon includes new private fields", () => {
  const entry = { ...event("sk-shortvalue"), name: "password=hidden", detail: "Bearer hidden", review_id: "private-id" };
  const body = serializeAudit([entry], "json");
  expect(body).not.toMatch(/shortvalue|hidden|private-id|review_id/);
  expect(JSON.parse(body)[0]).toMatchObject({ status: "approved", text: "[redacted]", submit: false, proposal_id: "p" });
});

it("내보내기에서 전송 여부와 설정 버전에 섞인 잘못된 값은 비우고 정상 값은 보존한다", () => {
  const valid = { ...event("normal"), config_version: 3 };
  const invalid = JSON.parse(JSON.stringify(valid));
  invalid.audit.submit = "private submit value";
  invalid.config_version = { note: "private version value" };
  const rows = [valid, invalid];
  const json = JSON.parse(serializeAudit(rows, "json"));
  expect(json[0]).toMatchObject({ submit: false, config_version: 3 });
  expect(json[1]).toMatchObject({ submit: null, config_version: null });
  const [header, , row] = serializeAudit(rows, "csv").trim().split("\r\n");
  for (const field of ["submit", "config_version"]) {
    expect(row.split(",")[header.split(",").indexOf(`"${field}"`)]).toBe('""');
  }
});

it("quotes CSV cells, preserves Korean and line breaks, and neutralizes formulas including leading spaces", () => {
  const text = serializeAudit([event('한글, "quoted"\nnext'), event("  =cmd"), event("@calc"), event("\t+123")], "csv");
  expect(text.startsWith("\uFEFF")).toBe(true);
  expect(text).toContain('"한글, ""quoted""\nnext"');
  for (const cell of ["  =cmd", "@calc", "\t+123"]) expect(text).toContain('"' + "'" + cell + '"');
});

it("never exports a partial, stale, unsaved or duplicate page", async () => {
  const first = { history: [event("test")], matched: 2, revision: "v", next_before: "1" };
  for (const second of [
    { ...first, next_before: null }, { ...first, history: [], next_before: null },
    { ...first, revision: "other" }, { ...first, pending_save: true },
  ]) {
    const read = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    await expect(collectAudit({ automationHistoryQuery: read }, { status: "approved" }, "v", new AbortController().signal)).rejects.toThrow();
    expect(read).toHaveBeenLastCalledWith({ status: "approved", revision: "v", before: "1" });
  }
});

it("stops collecting after cancellation even when the first response arrives late", async () => {
  const abort = new AbortController();
  const read = vi.fn().mockImplementation(async () => {
    abort.abort();
    return { history: [event("late")], matched: 2, revision: "v", next_before: "1" };
  });
  await expect(collectAudit({ automationHistoryQuery: read }, {}, "v", abort.signal)).rejects.toThrow();
  expect(read).toHaveBeenCalledTimes(1);
});

it("exports only known feedback codes and boolean repeat markers", () => {
  const sample = event("normal");
  const rejection = { ...sample, reason_code: "rejected", audit: { ...sample.audit!, feedback: "unsafe" as const, duplicate: true } };
  const unknown = JSON.parse(JSON.stringify(rejection));
  unknown.audit.feedback = "private value";
  unknown.audit.duplicate = "private value";
  const body = serializeAudit([rejection, unknown], "json");
  expect(JSON.parse(body)[0]).toMatchObject({ feedback: "unsafe", duplicate: true });
  expect(body).not.toContain("private value");
  expect(serializeAudit([unknown], "csv")).not.toContain("private value");
});
