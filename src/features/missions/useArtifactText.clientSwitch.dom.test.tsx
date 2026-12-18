import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "../daemon/client";
import { resetMissionClientForTests, setMissionClient } from "./clientAccess";
import { useArtifactText, type ArtifactTextState } from "./viewUtils";
import { readArtifactText } from "./bodyCache";

vi.mock("./bodyCache", () => ({ cachedArtifactText: () => undefined, readArtifactText: vi.fn() }));

const artifact = { id: "same-id", sha256: "hash", bytes: "4", media_type: "text/plain" };
const firstClient = {} as DaemonClient;
const secondClient = {} as DaemonClient;
let container: HTMLDivElement;
let root: Root;
let current: ArtifactTextState;

function Probe(): null {
  current = useArtifactText(artifact);
  return null;
}

beforeEach(() => {
  vi.mocked(readArtifactText).mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  resetMissionClientForTests();
});

describe("artifact text when the mission client changes", () => {
  it("loads after the initially unavailable client becomes available", async () => {
    vi.mocked(readArtifactText).mockResolvedValue("new body");
    await act(async () => { root.render(<Probe />); });
    expect(current).toEqual({ text: null, error: true });

    await act(async () => { setMissionClient(firstClient); });
    expect(readArtifactText).toHaveBeenCalledWith(firstClient, "same-id", 4);
    expect(current).toEqual({ text: "new body", error: false });
  });

  it("hides an already loaded body while the new host is loading", async () => {
    let finishNew!: (value: string) => void;
    vi.mocked(readArtifactText)
      .mockResolvedValueOnce("old host")
      .mockImplementationOnce(() => new Promise<string>((resolve) => { finishNew = resolve; }));
    setMissionClient(firstClient);
    await act(async () => { root.render(<Probe />); });
    expect(current).toEqual({ text: "old host", error: false });

    await act(async () => { setMissionClient(secondClient); });
    expect(current).toEqual({ text: null, error: false });
    await act(async () => { finishNew("new host"); });
    expect(current).toEqual({ text: "new host", error: false });
  });

  it("ignores a late response from the previous host", async () => {
    let finishOld!: (value: string) => void;
    vi.mocked(readArtifactText)
      .mockImplementationOnce(() => new Promise<string>((resolve) => { finishOld = resolve; }))
      .mockResolvedValueOnce("new host");
    setMissionClient(firstClient);
    await act(async () => { root.render(<Probe />); });
    await act(async () => { setMissionClient(secondClient); });
    expect(readArtifactText).toHaveBeenCalledWith(secondClient, "same-id", 4);
    expect(current).toEqual({ text: "new host", error: false });

    await act(async () => { finishOld("old host"); });
    expect(current).toEqual({ text: "new host", error: false });
  });
});
