import { renderToString } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import type { SessionController } from "../terminal/sessionController";
import { NotificationAnnouncements, NotificationBell } from "./NotificationBell";

it.each([
  { name: "NotificationBell", component: <NotificationBell /> },
  { name: "NotificationAnnouncements", component: <NotificationAnnouncements /> },
])("$name 서버 렌더링 중 레이아웃 효과 경고가 없다", ({ component }) => {
  const errors = vi.spyOn(console, "error");
  try {
    renderToString(
      <ControllerContext.Provider value={{} as SessionController}>
        {component}
      </ControllerContext.Provider>,
    );
    expect(errors.mock.calls.flat().join("\n")).not.toContain("useLayoutEffect does nothing on the server");
  } finally {
    errors.mockRestore();
  }
});
