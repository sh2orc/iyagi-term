import { describe, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { RpcClientError } from "../daemon/client";
import { draftSendFailure, reviewedDraftSubmission, submitReviewedDraft } from "./draftSubmission";

describe("reviewed draft submission", () => {
  it.each([
    ["CRLF and tab", "echo safe\r\nnext\tvalue\n"],
    ["Unicode line and paragraph separators", "echo safe\u2028next\u2029value\n"],
    ["mixed separators", "echo safe\r\n\u2028next\u2029\tvalue\n"],
  ])("sends one normalized line ending in Enter through the guarded target only (%s)", async (_, text) => {
    const target = { sendReviewedDraft: vi.fn(async () => true) };
    await submitReviewedDraft(target, text, "7", () => true, "a:session");
    expect(target.sendReviewedDraft).toHaveBeenCalledTimes(1);
    expect(target.sendReviewedDraft).toHaveBeenCalledWith("echo safe next value\r", "7", expect.any(Function));
    expect(reviewedDraftSubmission("a\n\n")).toBe("a\r");
  });

  it.each(["accepted", "unknown"])("blocks a second submit on a reopened target until the first settles (%s)", async outcome => {
    let finish!: () => void;
    const firstReply = new Promise<boolean>((resolve, reject) => {
      finish = () => outcome === "accepted" ? resolve(true) : reject(new Error("lost reply"));
    });
    const target = { sendReviewedDraft: vi.fn().mockReturnValueOnce(firstReply).mockResolvedValue(true) };
    const other = { sendReviewedDraft: vi.fn(async () => true) };
    const send = () => submitReviewedDraft(target, "echo safe", "7", () => true, "a:session");
    const first = send();
    await expect(send()).rejects.toThrow(t("summary.sendPending"));
    expect(target.sendReviewedDraft).toHaveBeenCalledTimes(1);
    await expect(submitReviewedDraft(other, "echo safe", "7", () => true, "a:session"))
      .rejects.toThrow(t("summary.sendPending"));
    await submitReviewedDraft(other, "echo safe", "7", () => true, "b:session");
    expect(other.sendReviewedDraft).toHaveBeenCalledTimes(1);

    finish();
    if (outcome === "accepted") await first;
    else await expect(first).rejects.toThrow(t("summary.sendUnknown"));
    expect(target.sendReviewedDraft).toHaveBeenCalledTimes(1);
    await send();
    expect(target.sendReviewedDraft).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["interrupt", "echo \x03한글"],
    ["paste boundary", "echo \x1b[201~text"],
    ["delete", "echo safe\x7f"],
    ["trailing vertical tab", "echo safe\x0b"],
    ["C1 next line", "echo safe\u0085next"],
    ["C1 control sequence introducer", "echo \u009b201~text"],
    ["right-to-left override", "echo \u202eabc\u202c"],
    ["directional isolate", "echo \u2067abc\u2069"],
    ["right-to-left mark", "echo abc\u200f"],
  ])("blocks hidden controls before normalization and accepts a corrected draft (%s)", async (_, text) => {
    const target = { sendReviewedDraft: vi.fn(async () => true) };
    await expect(submitReviewedDraft(target, text, "7", () => true, "a:session")).rejects.toThrow(t("summary.draftControlChars"));
    expect(target.sendReviewedDraft).not.toHaveBeenCalled();
    await submitReviewedDraft(target, "echo 한글 مرحبا 👩‍💻", "7", () => true, "a:session");
    expect(target.sendReviewedDraft).toHaveBeenCalledTimes(1);
    expect(target.sendReviewedDraft).toHaveBeenCalledWith("echo 한글 مرحبا 👩‍💻\r", "7", expect.any(Function));
  });

  it("refuses an oversized draft before anything is sent", async () => {
    const target = { sendReviewedDraft: vi.fn(async () => true) };
    await expect(submitReviewedDraft(target, "x".repeat(4096), "1", () => true, "a:session")).rejects.toThrow(t("summary.draftTooLong"));
    expect(target.sendReviewedDraft).not.toHaveBeenCalled();
  });

  it("says why a draft was not sent locally", async () => {
    const target = { sendReviewedDraft: vi.fn(async () => false) };
    await expect(submitReviewedDraft(target, "x", "1", () => false, "a:session")).rejects.toThrow(t("summary.stale"));
    await expect(submitReviewedDraft(target, "x", "1", () => true, "a:session")).rejects.toThrow(t("summary.sendNotReady"));
  });

  it.each([
    [new RpcClientError("INVALID_STATE", "changed", false, { reason_code: "OUTPUT_CHANGED" }), "summary.sendOutputChanged"],
    [new RpcClientError("INVALID_STATE", "full", false, { reason_code: "DRAFT_HISTORY_FULL" }), "summary.sendHistoryFull"],
    [new RpcClientError("INVALID_STATE", "session is suspended by the resource guard; resume it first", false, { reason_code: "GUARD_SUSPENDED" }), "summary.sendSuspended"],
    [new RpcClientError("NOT_INPUT_OWNER", "owner"), "summary.sendNotOwner"],
    [new RpcClientError("STALE_EPOCH", "epoch"), "summary.sendNotOwner"],
    [new RpcClientError("BUSY", "stalled", true, { reason_code: "INPUT_STALLED" }), "summary.sendBusy"],
    [new RpcClientError("BUSY", "full", true, { reason_code: "INPUT_QUEUE_FULL" }), "summary.sendBusy"],
    [new RpcClientError("BUSY", "deadline", true, { reason_code: "rpc_deadline" }), "summary.sendUnknown"],
    [new RpcClientError("BUSY", "rpc timed out", true), "summary.sendUnknown"],
    [new RpcClientError("CAPABILITY_UNAVAILABLE", "old daemon"), "summary.safeSendUnavailable"],
    [new RpcClientError("INVALID_ARGUMENT", "unknown method summary.draft_send"), "summary.safeSendUnavailable"],
    [new RpcClientError("INPUT_OUTCOME_UNKNOWN", "unknown"), "summary.sendUnknown"],
    [new RpcClientError("DAEMON_UNAVAILABLE", "connection lost", true), "summary.sendUnknown"],
    [new Error("bridge failed"), "summary.sendUnknown"],
  ])("maps %s to a definite or unknown outcome", async (error, key) => {
    expect(draftSendFailure(error)).toBe(t(key));
    const target = { sendReviewedDraft: vi.fn(async () => { throw error; }) };
    await expect(submitReviewedDraft(target, "x", "1", () => true, "a:session")).rejects.toThrow(t(key));
    expect(target.sendReviewedDraft).toHaveBeenCalledTimes(1);
  });
});
