import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("호스트별로 순번과 이름이 같은 대기 작업을 행과 취소 버튼에서 구별한다", async ({ page }) => {
  await page.clock.install();
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  // 모의 데몬의 주기적인 스냅샷이 아래의 두 호스트 대기열을 덮어쓰지 않게 한다.
  await page.clock.pauseAt(new Date(Date.now() + 5000));
  const remoteId = "a".repeat(64);
  await page.evaluate(async (remoteId) => {
    window.__mockHosts!.add(remoteId, "빌드 서버");
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore }: typeof import("../../src/store/workbenchStore") = await import(path);
    const jobs = ["local", remoteId].map(hostId => ({
      hostId, workload_id: "same-job", title: "build", program: "make", cwd: "/work",
      mode: "managed", state: "QUEUED", priority: 1, cpu_slots: 1, reservation_bytes: "0",
      enforcement: "observe", root_exited: false, cancel_requested: false, connection: "detached",
      relief: { kind: "NONE" }, guard: { kind: "NONE" }, protected: false,
    } as const));
    useWorkbenchStore.setState(state => ({
      workloads: [...state.workloads, ...jobs],
      queue: jobs.map(({ hostId, workload_id, priority }) => ({
        hostId, workload_id, priority, effective_priority: priority, request_id: "same-request", queued_at_ms: 1,
      })),
    }));
  }, remoteId);
  await page.locator(".strip-managed").click();
  const entries = page.locator(".queue-list .queue-entry");
  await expect(entries.locator(".queue-order")).toHaveText(["#1", "#1"]);
  await expect(entries.locator(".queue-title")).toHaveText(["build", "build"]);
  await expect(entries.first()).toContainText("이 컴퓨터");
  await expect(entries.last()).toContainText("빌드 서버");
  await expect(entries.first().getByRole("button")).toHaveAccessibleName(/이 컴퓨터.*취소/);
  await expect(entries.last().getByRole("button")).toHaveAccessibleName(/빌드 서버.*취소/);

  // 서랍을 열어 둔 채 이름과 주소가 같은 호스트가 추가돼도 취소 대상을 식별할 수 있다.
  await page.evaluate(() => window.__mockHosts!.add("b".repeat(64), "빌드 서버"));
  await expect(entries.last()).toContainText(remoteId);
  await expect(entries.last().getByRole("button")).toHaveAccessibleName(new RegExp(remoteId));
  expect(await entries.last().evaluate(row => row.scrollWidth <= row.clientWidth + 1)).toBe(true);
});
