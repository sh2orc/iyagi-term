import { expect, test } from "@playwright/test";

test("시작 글꼴 두 개를 낮은 우선순위로 미리 요청한다", async ({ page, browserName }) => {
  await page.addInitScript(() => {
    localStorage.setItem("iyagi.shellprofiles.v1", JSON.stringify({
      state: { custom: [], defaultProfileId: "powershell" }, version: 0,
    }));
  });
  const priorities: string[] = [];
  if (browserName === "chromium") {
    const client = await page.context().newCDPSession(page);
    await client.send("Network.enable");
    client.on("Network.requestWillBeSent", ({ request }) => {
      if (new URL(request.url).pathname.startsWith("/fonts/NanumGothicCoding-")) {
        priorities.push(request.initialPriority);
      }
    });
  }
  await page.goto("/");
  await expect(page.getByTestId("new-tab-button")).toBeVisible();
  const fonts = ["/fonts/NanumGothicCoding-Bold.woff", "/fonts/NanumGothicCoding-Regular.woff"];
  for (const href of fonts) {
    await expect(page.locator(`link[rel="preload"][as="font"][href="${href}"]`))
      .toHaveAttribute("fetchpriority", "low");
  }
  if (browserName === "chromium") expect(priorities).toEqual(["Low", "Low"]);
  const cells = await page.evaluate(async () => {
    return Promise.all([400, 700].map(async weight => {
      const context = document.createElement("canvas").getContext("2d")!;
      context.font = `${weight} 16px "Nanum Gothic Coding"`;
      const faces = await document.fonts.load(context.font);
      return [faces[0]?.status, context.measureText("M").width, context.measureText("한").width];
    }));
  });
  expect(cells).toEqual([["loaded", 8, 16], ["loaded", 8, 16]]);
});
