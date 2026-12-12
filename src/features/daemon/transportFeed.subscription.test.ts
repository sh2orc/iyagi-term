import { afterEach, expect, it, vi } from "vitest";
import { publishTransportStatus, resetTransportFeedForTests, subscribeTransportStatus } from "./transportFeed";

afterEach(resetTransportFeedForTests);

it("keeps identical callbacks subscribed independently until each is removed", () => {
  const listener = vi.fn();
  const stopFirst = subscribeTransportStatus(listener);
  const stopSecond = subscribeTransportStatus(listener);
  publishTransportStatus({ connected: false, generation: 1 });
  expect(listener).toHaveBeenCalledTimes(2);

  stopFirst();
  stopFirst();
  publishTransportStatus({ connected: true, generation: 2 });
  expect(listener).toHaveBeenCalledTimes(3);
  expect(listener).toHaveBeenLastCalledWith({ connected: true, generation: 2 });

  stopSecond();
  publishTransportStatus({ connected: false, generation: 3 });
  expect(listener).toHaveBeenCalledTimes(3);
});
