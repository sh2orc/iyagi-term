import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { StatusNotice } from "./StatusNotice";

it("associates each details control with its own status and visible label", () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    act(() => root.render(<>
      <StatusNotice testId="first" line="Waiting for input" details={<p>First detail</p>} />
      <StatusNotice testId="second" line="Connection unavailable" details={<p>Second detail</p>} />
    </>));
    const summaries = [...host.querySelectorAll("summary")];
    expect(summaries).toHaveLength(2);
    const names = summaries.map((summary) => {
      const ids = summary.getAttribute("aria-labelledby")?.split(/\s+/) ?? [];
      expect(ids).toHaveLength(2);
      const labels = ids.map((id) => document.getElementById(id));
      expect(labels.every(Boolean)).toBe(true);
      expect(labels[1]).toBe(summary);
      return labels.map((label) => label?.textContent?.trim()).join(" ");
    });
    expect(names[0]).toMatch(/^Waiting for input\s+\S/);
    expect(names[1]).toMatch(/^Connection unavailable\s+\S/);
    expect(summaries[0].id).not.toBe(summaries[1].id);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
