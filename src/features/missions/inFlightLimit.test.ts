import { expect, it } from "vitest";
import { inFlightLimit } from "./inFlightLimit";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

it("자리가 있으면 그 자리에서 곧바로 부르고, 없으면 앞선 요청이 끝나는 순서대로 부른다", async () => {
  const send = inFlightLimit(2);
  const started: number[] = [];
  const jobs = [0, 1, 2, 3, 4].map(() => deferred<string>());
  const results = jobs.map((job, i) => send(() => {
    started.push(i);
    return job.promise;
  }));
  // 기다림 없이 같은 호출 안에서 두 건이 나간다.
  expect(started).toEqual([0, 1]);
  await tick();
  expect(started).toEqual([0, 1]);

  jobs[1].resolve("b");
  await tick();
  expect(started).toEqual([0, 1, 2]);
  expect(await results[1]).toBe("b");

  // 실패해도 다음 차례는 이어지고, 실패는 부른 쪽에 그대로 간다.
  jobs[0].reject(new Error("offline"));
  await expect(results[0]).rejects.toThrow("offline");
  await tick();
  expect(started).toEqual([0, 1, 2, 3]);

  jobs[2].resolve("c");
  jobs[3].resolve("d");
  await tick();
  expect(started).toEqual([0, 1, 2, 3, 4]);
  jobs[4].resolve("e");
  expect(await Promise.all(results.slice(2))).toEqual(["c", "d", "e"]);
});

it("동시에 나가 있는 요청은 한도를 넘지 않고, 그 자리에서 던진 오류도 자리를 돌려준다", async () => {
  const send = inFlightLimit(3);
  let inFlight = 0;
  let most = 0;
  const results = Array.from({ length: 20 }, (_, i) => send(async () => {
    if (i === 4) throw new Error("refused");
    inFlight++;
    most = Math.max(most, inFlight);
    await tick();
    inFlight--;
    return i;
  }).catch(error => (error as Error).message));
  expect(await Promise.all(results)).toEqual(Array.from({ length: 20 }, (_, i) => i === 4 ? "refused" : i));
  expect(most).toBe(3);

  // 차례가 왔을 때 약속을 만들기도 전에 던져도 뒤의 호출은 계속 나간다.
  const after = [send(() => { throw new Error("stopped"); }), send(async () => "next")];
  await expect(after[0]).rejects.toThrow("stopped");
  expect(await after[1]).toBe("next");
});
