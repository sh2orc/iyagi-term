import { describe, expect, it } from "vitest";
import { RpcClientError } from "../daemon/client";
import { classifyInputRejection } from "./inputHealth";

describe("terminal input rejection reason priority", () => {
  it("does not turn a structured budget rejection into a stalled terminal based on its message", () => {
    const error = new RpcClientError("BUSY", "input queue is full", true, { reason_code: "PENDING_BUDGET" });
    expect(classifyInputRejection(error)).toBe("other");
  });

  it("does not infer a guard suspension for an unrelated structured reason", () => {
    const error = new RpcClientError("INVALID_STATE", "session is suspended by the resource guard", false, { reason_code: "OTHER_REASON" });
    expect(classifyInputRejection(error)).toBe("other");
  });

  it("uses a structured stall reason even when a message resembles a detached view", () => {
    const error = new RpcClientError("BUSY", "not attached", true, { reason_code: "INPUT_STALLED" });
    expect(classifyInputRejection(error)).toBe("stalled");
    expect(classifyInputRejection(new Error("not attached"))).toBe("detached");
    expect(classifyInputRejection(new RpcClientError("STALE_EPOCH", "not attached", false, { reason_code: "INPUT_STALLED" }))).toBe("detached");
  });
});
