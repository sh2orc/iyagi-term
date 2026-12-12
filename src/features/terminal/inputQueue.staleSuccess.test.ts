import { expect, it, vi } from "vitest";
import { InputQueue } from "./pipeline";

it("ignores a discarded request's late success while another terminal succeeds and the replacement fails", async () => {
  let finishOld!: () => void;
  let failNew!: (error: Error) => void;
  const sendA = vi.fn()
    .mockImplementationOnce(() => new Promise<void>(resolve => { finishOld = resolve; }))
    .mockImplementationOnce(() => new Promise<void>((_, reject) => { failNew = reject; }));
  const deliveredA = vi.fn(), errorA = vi.fn(), deliveredB = vi.fn();
  const queueA = new InputQueue(sendA, errorA, deliveredA);
  const queueB = new InputQueue(async () => undefined, undefined, deliveredB);
  const flush = async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve(); };
  try {
    queueA.enqueue("old");
    queueB.enqueue("other terminal");
    await flush();
    expect(deliveredB).toHaveBeenCalledTimes(1);

    queueA.discardPending();
    queueA.enqueue("replacement");
    finishOld();
    await flush();
    expect(sendA).toHaveBeenCalledTimes(2);
    expect(deliveredA).not.toHaveBeenCalled();
    expect(deliveredB).toHaveBeenCalledTimes(1);

    const failure = new Error("replacement input rejected");
    failNew(failure);
    await flush();
    expect(errorA).toHaveBeenCalledOnce();
    expect(errorA).toHaveBeenCalledWith(failure);
    expect(deliveredA).not.toHaveBeenCalled();
    expect(deliveredB).toHaveBeenCalledTimes(1);
  } finally {
    queueA.dispose();
    queueB.dispose();
  }
});
