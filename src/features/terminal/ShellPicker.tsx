/**
 * 셸 프로필 선택 UI(Workbench 헤더): `+ Terminal` 본체 + ▾ 드롭다운.
 * 프로필 클릭 = 그 셸로 새 터미널, "기본으로 설정" = 저장된 기본 프로필.
 */

import { useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { ControllerContext } from "../../app/controllerContext";
import { useSurfaceFocus } from "../../app/focusTerminal";
import { useShellProfileStore } from "../../stores/shellProfileStore";
import type { Platform } from "./shortcuts";
import { detectPlacementShellProfiles, detectShellProfiles } from "./shellDeps";
import { builtinProfiles, hostPlatform, profileDisplayLabel, resolveProfile, type ShellProfile } from "./shellProfiles";
import { AUTO_CUSTOM_HOST_ID, automaticArchitecture, automaticCpuSlots, automaticGpu, automaticMemoryBytes, automaticJournalBytes, HostSelect, isAutoHostId } from "../hosts/HostSelect";
import { placementHostInfo, placementShells, placementSnapshot, placementTransportStatus, type HostClientManager } from "../bridge/hostClients";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { architectureKey, assessHostsForShell, placementRequirementsSupported, type PlacementArchitecture, type PlacementCandidate, type PlacementReason, type PlacementRequirements } from "./hostPlacement";
import type { Snapshot } from "../../generated/Snapshot";

export interface ShellPickerProps {
  platform: Platform;
  onNewTerminal: (shell: { program: string; argv: string[]; label: string }, hostId?: string, reserved?: boolean, architecture?: PlacementArchitecture, cpuSlots?: number, requireGpu?: boolean, memoryBytes?: number, diskBytes?: number, transportGeneration?: number) => boolean | void;
  hosts?: HostClientManager;
  /** Resource requirements use reserved launches. */
  placementRequirements?: Readonly<PlacementRequirements>;
}

const usePrePaintEffect = typeof document === "undefined" ? useEffect : useLayoutEffect;

type CustomResources = { cpu: string; memory: string; gpu: boolean; disk: string };
type ResourceField = "cpu" | "memory" | "disk";
type ResourceError = { field: ResourceField; message: "hosts.resourceInvalid" | "hosts.resourceTooLarge" };
function customPlacementRequirements(value: CustomResources): PlacementRequirements | ResourceError {
  const cpuSlots = /^\d+$/.test(value.cpu) ? Number(value.cpu) : NaN;
  const gib = (text: string): number | ResourceError["message"] => {
    // Convert decimal GiB exactly: Number(text) can round a request down
    // before the bytes are rounded up. Bound input before BigInt conversion.
    if (text.length > 128 || !/^\d+(?:\.\d+)?$/.test(text)) return "hosts.resourceInvalid";
    const [whole, fraction = ""] = text.split(".");
    const scale = 10n ** BigInt(fraction.length);
    const numerator = (BigInt(whole) * scale + BigInt(fraction || "0")) * 1073741824n;
    const bytes = (numerator + scale - 1n) / scale;
    if (bytes === 0n) return "hosts.resourceInvalid";
    return bytes <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(bytes) : "hosts.resourceTooLarge";
  };
  const memoryBytes = gib(value.memory);
  const diskBytes = value.disk === "" ? undefined : gib(value.disk);
  if (!Number.isInteger(cpuSlots) || cpuSlots < 1 || cpuSlots > 1024) return { field: "cpu", message: "hosts.resourceInvalid" };
  if (typeof memoryBytes === "string") return { field: "memory", message: memoryBytes };
  if (typeof diskBytes === "string") return { field: "disk", message: diskBytes };
  return { cpuSlots, memoryBytes, requireGpu: value.gpu, diskBytes };
}

const reasonKeys: Record<PlacementReason, string> = {
  unavailable: "hosts.reasonUnavailable", busy: "hosts.reasonBusy", concurrency: "hosts.reservationConcurrency", cpuUnknown: "hosts.reasonCpuUnknown", cpuFull: "hosts.reasonCpuFull",
  memoryUnknown: "hosts.reasonMemoryUnknown", memoryFull: "hosts.reasonMemoryFull", gpuUnknown: "hosts.reasonGpuUnknown", gpuFull: "hosts.reasonGpuFull",
  diskUnknown: "hosts.reasonDiskUnknown", diskFull: "hosts.reasonDiskFull", architecture: "hosts.reasonArchitecture",
};

export function ShellPicker(props: ShellPickerProps): JSX.Element {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [placing, setPlacing] = useState(false);
  const [placementNotice, setPlacementNotice] = useState<string | ResourceError | null>(null);
  const noticeId = useId();
  const invalidResource = typeof placementNotice === "string" ? null : placementNotice;
  const validationProps = (field: ResourceField) => invalidResource?.field === field
    ? { "aria-invalid": true, "aria-describedby": noticeId } : {};
  const [customResources, setCustomResources] = useState<CustomResources>({ cpu: "1", memory: "2", gpu: false, disk: "" });
  const [hostId, setHostId] = useState(() => {
    const state = useWorkbenchStore.getState();
    return state.focusedLeafId ? state.panes[state.focusedLeafId]?.hostId ?? "local" : "local";
  });
  const focusedHost = useWorkbenchStore((state) =>
    state.focusedLeafId ? state.panes[state.focusedLeafId]?.hostId ?? "local" : "local");
  const [builtin, setBuiltin] = useState<{ hostId: string; profiles: ShellProfile[] } | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const currentHost = useRef(hostId);
  currentHost.current = hostId;
  const currentHosts = useRef(props.hosts);
  currentHosts.current = props.hosts;
  const placementGeneration = useRef(0);
  const currentRequirements = useRef(props.placementRequirements);
  currentRequirements.current = props.placementRequirements;
  const requirementsSupported = placementRequirementsSupported(props.placementRequirements);
  const configuredArchitecture = requirementsSupported ? props.placementRequirements?.architecture : undefined;
  const configuredGpu = requirementsSupported ? props.placementRequirements?.requireGpu : undefined;
  const configuredCpuSlots = requirementsSupported ? props.placementRequirements?.cpuSlots : undefined;
  const configuredMemoryBytes = requirementsSupported ? props.placementRequirements?.memoryBytes : undefined;
  const configuredDiskBytes = requirementsSupported ? props.placementRequirements?.diskBytes : undefined;
  const placingRef = useRef(false);
  const mounted = useRef(true);
  const updateCustom = (change: Partial<CustomResources>) => {
    placementGeneration.current += 1;
    placingRef.current = false;
    setPlacing(false);
    setPlacementNotice(null);
    setCustomResources((current) => ({ ...current, ...change }));
  };
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; placementGeneration.current += 1; }; }, []);
  useEffect(() => {
    placementGeneration.current += 1;
    placingRef.current = false;
    setPlacing(false);
    setPlacementNotice(null);
  }, [configuredArchitecture, configuredGpu, configuredCpuSlots, configuredMemoryBytes, configuredDiskBytes, requirementsSupported]);
  useEffect(() => {
    placementGeneration.current += 1;
    placingRef.current = false;
    setPlacing(false);
    setPlacementNotice(null);
  }, [props.hosts]);
  // 마우스로 열면 초점이 메뉴 안의 첫 항목으로(Esc로 바로 닫고 Tab으로 오가게 — pane ⋯ 메뉴와
  // 같다), 닫혀 초점이 사라지면(항목을 고르면 그 단추가 사라진다) 키보드로 연 경우 이
  // 단추로, 아니면 보고 있는 터미널로 돌려간다. macOS WebKit의 Tab 탐색을 위해
  // 트리거와 메뉴 안의 각 버튼에 tabIndex를 명시한다.
  const controller = useContext(ControllerContext);
  useSurfaceFocus(open, controller, toggle, menu);

  const defaultId = useShellProfileStore((s) => s.defaultProfileId);
  const custom = useShellProfileStore((s) => s.custom);
  const setDefault = useShellProfileStore((s) => s.setDefault);
  const detected = builtin?.hostId === hostId ? builtin.profiles : null;
  const profiles = [...(detected ?? []), ...(hostId === "local" ? custom : [])];
  const selected = detected === null
    ? hostId === "local" ? custom.find(profile => profile.id === defaultId) : null
    : resolveProfile(profiles, hostId === "local" ? defaultId : null);

  useEffect(() => {
    if (currentHost.current !== focusedHost) {
      placementGeneration.current += 1;
      placingRef.current = false;
      setPlacing(false);
      setPlacementNotice(null);
    }
    setHostId(focusedHost);
  }, [focusedHost]);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      if (isAutoHostId(hostId)) return [];
      if (hostId === "local") return detectShellProfiles(props.platform);
      const client = props.hosts?.get(hostId);
      if (!client?.hostInfo || !client.hostListShells) throw new Error("Host shell discovery unavailable");
      const [info, shells] = await Promise.all([placementHostInfo(client), placementShells(client)]);
      return builtinProfiles(hostPlatform(info.os), shells);
    };
    void load().then((profiles) => {
      if (alive) setBuiltin({ hostId, profiles });
    }).catch(() => {
      if (alive) setBuiltin({ hostId, profiles: [] });
    });
    return () => {
      alive = false;
    };
  }, [props.platform, props.hosts, hostId]);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (!wrapRef.current?.contains(event.target as globalThis.Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    // Tab의 도착점이 정해진 뒤 닫아야 메뉴의 초점 복원이 이동을 가로채지 않는다.
    const onFocus = (event: FocusEvent) => {
      if (event.target instanceof Node && event.target !== toggle.current && !menu.current?.contains(event.target)) {
        setOpen(false);
      }
    };
    window.addEventListener("focusin", onFocus);
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("focusin", onFocus);
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const navigateShells = (event: React.KeyboardEvent<HTMLElement>) => {
    if (!menu.current || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey ||
        event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    // 방향키는 셸 사이를 이동하고 각 행의 기본값 설정 단추는 Tab으로 접근한다.
    const items = Array.from(menu.current.querySelectorAll<HTMLButtonElement>(".shell-picker-start"));
    if (!items.length) return;
    const current = items.findIndex(item => item.parentElement?.contains(event.target as Node));
    let next = 0;
    if (event.key === "End") next = items.length - 1;
    if (event.key === "ArrowUp") next = current <= 0 ? items.length - 1 : current - 1;
    if (event.key === "ArrowDown") next = (current + 1) % items.length;
    event.preventDefault();
    event.stopPropagation();
    items[next].focus();
  };

  const startWith = (profile: ShellProfile) => {
    setOpen(false);
    if (!requirementsSupported) {
      setPlacementNotice(t("hosts.autoUnavailable"));
      return;
    }
    // 라벨은 화면 표시 언어로 번역해 넘긴다(pane 제목으로 쓰인다).
    const shell = { program: profile.program, argv: profile.argv, label: profileDisplayLabel(profile, t) };
    if (configuredCpuSlots !== undefined || configuredArchitecture !== undefined || configuredGpu === true || configuredMemoryBytes !== undefined || configuredDiskBytes !== undefined) {
      const architecture = configuredArchitecture === undefined ? null : architectureKey(configuredArchitecture);
      if (configuredArchitecture !== undefined && !architecture) {
        setPlacementNotice(t("hosts.autoUnavailable"));
        return;
      }
      if (configuredDiskBytes !== undefined) props.onNewTerminal(shell, hostId, true, architecture ?? undefined, configuredCpuSlots, configuredGpu === true ? true : undefined, configuredMemoryBytes, configuredDiskBytes);
      else if (configuredMemoryBytes !== undefined) props.onNewTerminal(shell, hostId, true, architecture ?? undefined, configuredCpuSlots, configuredGpu === true ? true : undefined, configuredMemoryBytes);
      else if (configuredGpu === true) props.onNewTerminal(shell, hostId, true, architecture ?? undefined, configuredCpuSlots, true);
      else if (configuredCpuSlots !== undefined) props.onNewTerminal(shell, hostId, true, architecture ?? undefined, configuredCpuSlots);
      else props.onNewTerminal(shell, hostId, true, architecture ?? undefined);
      return;
    }
    // 호스트를 생략하면 분할할 때 초점 창의 원격 호스트를 상속한다.
    props.onNewTerminal(shell, hostId);
  };

  // 오류 설명이 DOM에 연결된 뒤 첫 오류 입력으로 초점을 옮긴다.
  usePrePaintEffect(() => {
    if (!invalidResource) return;
    const settings = wrapRef.current?.querySelector<HTMLDetailsElement>(".shell-resource-settings");
    if (!settings) return;
    settings.open = true;
    settings.querySelector<HTMLInputElement>(`input[name="${invalidResource.field}"]`)?.focus();
  }, [invalidResource]);

  const startAutomatically = async () => {
    const manager = props.hosts;
    if (!manager || placingRef.current) return;
    const custom = hostId === AUTO_CUSTOM_HOST_ID ? customPlacementRequirements(customResources) : undefined;
    if (custom && "field" in custom) {
      setPlacementNotice(custom);
      controller?.toast(t(custom.message));
      return;
    }
    placingRef.current = true;
    const generation = placementGeneration.current;
    const configuredSupported = requirementsSupported;
    const configured = configuredSupported ? { ...props.placementRequirements } : {};
    const selectedArchitecture = automaticArchitecture(hostId);
    const selectedCpuSlots = custom?.cpuSlots ?? automaticCpuSlots(hostId);
    const selectedGpu = custom?.requireGpu ?? automaticGpu(hostId);
    const selectedMemory = custom?.memoryBytes ?? automaticMemoryBytes(hostId);
    const selectedDisk = custom?.diskBytes ?? automaticJournalBytes(hostId);
    const requirements = { ...configured, ...(selectedArchitecture ? { architecture: selectedArchitecture } : {}), ...(selectedCpuSlots ? { cpuSlots: selectedCpuSlots } : {}), ...(selectedGpu ? { requireGpu: true } : {}), ...(selectedMemory !== undefined ? { memoryBytes: selectedMemory } : {}), ...(selectedDisk !== undefined ? { diskBytes: selectedDisk } : {}) };
    const active = () => mounted.current && currentHosts.current === manager && currentHost.current === hostId && isAutoHostId(hostId) && placementGeneration.current === generation &&
      placementRequirementsSupported(currentRequirements.current) === configuredSupported &&
      (!configuredSupported || (currentRequirements.current?.architecture === configured.architecture && currentRequirements.current?.requireGpu === configured.requireGpu && currentRequirements.current?.cpuSlots === configured.cpuSlots && currentRequirements.current?.memoryBytes === configured.memoryBytes && currentRequirements.current?.diskBytes === configured.diskBytes));
    setPlacing(true);
    setPlacementNotice(null);
    let failureMessage = t("hosts.reasonUnavailable");
    const excluded = new Set<string>();
    const choose = async (): Promise<{ hostId: string; generation: number | null } | null> => {
      if (!configuredSupported) return null;
      const statuses = await manager.statuses();
      if (!active()) return null;
      const connected = statuses.filter((status) => !excluded.has(status.hostId) && status.controlAlive && status.dataAlive && !status.daemonOutdated);
      const snapshots = new Map<string, Snapshot>();
      const journalMounts = new Map<string, string | null>();
      const architectures = new Map<string, string | null>();
      const gpus = new Map<string, { total: number; available: number }>();
      const diskReservations = new Map<string, { mount: string; available_bytes: string }>();
      const reservations = new Map<string, { reservation_bytes: string; cpu_slots: number }>();
      let next = 0;
      const worker = async () => {
        while (active() && next < connected.length) {
          const status = connected[next++];
          try {
            const client = manager.get(status.hostId);
            if (!client.hostInfo) continue;
            const [snapshot, info] = await Promise.all([placementSnapshot(client), placementHostInfo(client)]);
            if (manager.get(status.hostId) !== client) continue;
            snapshots.set(status.hostId, snapshot);
            journalMounts.set(status.hostId, info.journal_disk_mount ?? null);
            architectures.set(status.hostId, typeof info.arch === "string" ? info.arch : null);
            if (info.gpu_placement_v1) gpus.set(status.hostId, info.gpu_placement_v1);
            if (info.journal_disk_placement_v1) diskReservations.set(status.hostId, info.journal_disk_placement_v1);
            if (info.reservation_placement_v1) reservations.set(status.hostId, info.reservation_placement_v1);
          } catch {
            // Missing or ambiguous host state must never become a candidate.
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, connected.length) }, worker));
      if (!active()) return null;
      const state = useWorkbenchStore.getState();
      const candidates: PlacementCandidate[] = statuses.flatMap((status) => {
        const local = status.hostId === "local";
        const sample = local ? state.host : state.remoteHostSamples[status.hostId];
        const receivedAt = local ? state.localHostSampleReceivedAt : state.remoteHostSampleReceivedAt[status.hostId];
        const snapshot = snapshots.get(status.hostId);
        return sample && receivedAt != null && snapshot ? [{ ...status, sample, receivedAt, snapshot, journalMount: journalMounts.get(status.hostId) ?? null, architecture: architectures.get(status.hostId) ?? null, gpuPlacement: gpus.get(status.hostId) ?? null, journalDiskPlacement: diskReservations.get(status.hostId) ?? null, reservationPlacement: reservations.get(status.hostId) ?? null }] : [];
      });
      const assessment = assessHostsForShell(candidates, Date.now(), requirements);
      if (!assessment.hostId) failureMessage = assessment.reasons.map((reason) => t(reasonKeys[reason])).join(" ");
      if (!assessment.hostId) return null;
      const status = statuses.find((entry) => entry.hostId === assessment.hostId);
      const generation = status?.generation;
      return { hostId: assessment.hostId, generation: typeof generation === "number" && Number.isSafeInteger(generation) && generation >= 0 ? generation : null };
    };
    try {
      if (selectedArchitecture && configured.architecture !== undefined && architectureKey(configured.architecture) !== selectedArchitecture) {
        failureMessage = t("hosts.resourceConflict");
        throw new Error("conflicting architecture requirements");
      }
      if (selectedCpuSlots && configured.cpuSlots !== undefined && configured.cpuSlots !== selectedCpuSlots) {
        failureMessage = t("hosts.resourceConflict");
        throw new Error("conflicting CPU requirements");
      }
      if ((selectedGpu && configured.requireGpu === false) || (custom && configured.requireGpu === true && !selectedGpu)) { failureMessage = t("hosts.resourceConflict"); throw new Error("conflicting GPU requirements"); }
      if (selectedMemory !== undefined && configured.memoryBytes !== undefined && configured.memoryBytes !== selectedMemory) { failureMessage = t("hosts.resourceConflict"); throw new Error("conflicting memory requirements"); }
      if (configured.diskBytes !== undefined && ((custom && custom.diskBytes !== configured.diskBytes) || (selectedDisk !== undefined && configured.diskBytes !== selectedDisk))) { failureMessage = t("hosts.resourceConflict"); throw new Error("conflicting disk requirements"); }
      let chosen: string | null = null;
      let selectedGeneration: number | null = null;
      let profile: ShellProfile | null = null;
      let selectedClient: ReturnType<HostClientManager["get"]> | null = null;
      while (active()) {
        profile = null;
        const selection = await choose();
        if (!active()) return;
        if (!selection) throw new Error("no eligible host");
        chosen = selection.hostId;
        selectedGeneration = selection.generation;
        try {
          selectedClient = manager.get(chosen);
          const profiles = chosen === "local"
            ? [...await detectPlacementShellProfiles(props.platform), ...useShellProfileStore.getState().custom]
            : await (async () => {
                const client = selectedClient!;
                const [info, shells] = await Promise.all([placementHostInfo(client), placementShells(client)]);
                return builtinProfiles(hostPlatform(info.os), shells);
              })();
          if (!active()) return;
          if (manager.get(chosen) !== selectedClient) throw new Error("host client changed during discovery");
          profile = resolveProfile(profiles, chosen === "local" ? useShellProfileStore.getState().defaultProfileId : null);
        } catch {
          if (!active()) return;
        }
        if (!profile) {
          excluded.add(chosen);
          continue;
        }
        const confirmed = await choose();
        if (!active()) return;
        if (!confirmed) throw new Error("no eligible host");
        try {
          if (!selectedClient || confirmed.hostId !== chosen || confirmed.generation !== selectedGeneration || manager.get(chosen) !== selectedClient) throw new Error("host changed during placement");
          if (selectedClient.transportStatus) {
            const transport = await placementTransportStatus(selectedClient);
            if (!active()) return;
            if (selectedGeneration === null || transport.generation !== selectedGeneration || !transport.controlAlive || !transport.dataAlive || transport.daemonOutdated || manager.get(chosen) !== selectedClient) throw new Error("host transport changed before launch");
          }
        } catch {
          if (!active()) return;
          excluded.add(chosen);
          continue;
        }
        break;
      }
      if (!chosen || !profile || !selectedClient || !active()) return;
      if (!active()) return;
      if (manager.get(chosen) !== selectedClient) throw new Error("host client changed before launch");
      const shell = { program: profile.program, argv: profile.argv, label: profileDisplayLabel(profile, t) };
      const architecture = architectureKey(requirements.architecture);
      let started: boolean | void;
      if (selectedGeneration !== null) started = props.onNewTerminal(shell, chosen, true, architecture ?? undefined, requirements.cpuSlots, requirements.requireGpu === true ? true : undefined, requirements.memoryBytes, requirements.diskBytes, selectedGeneration);
      else if (requirements.diskBytes !== undefined) started = props.onNewTerminal(shell, chosen, true, architecture ?? undefined, requirements.cpuSlots, requirements.requireGpu === true ? true : undefined, requirements.memoryBytes, requirements.diskBytes);
      else if (requirements.memoryBytes !== undefined) started = props.onNewTerminal(shell, chosen, true, architecture ?? undefined, requirements.cpuSlots, requirements.requireGpu === true ? true : undefined, requirements.memoryBytes);
      else if (requirements.requireGpu === true) started = props.onNewTerminal(shell, chosen, true, architecture ?? undefined, requirements.cpuSlots, true);
      else if (requirements.cpuSlots !== undefined) started = props.onNewTerminal(shell, chosen, true, architecture ?? undefined, requirements.cpuSlots);
      else if (architecture) started = props.onNewTerminal(shell, chosen, true, architecture);
      else started = props.onNewTerminal(shell, chosen, true);
      // The controller reports pane/session limits itself. Do not overwrite
      // that failure with a host-selection success message.
      if (started === false) return;
      const name = chosen === "local" ? t("hosts.local") : manager.hosts().find((item) => item.host_id === chosen)?.name ?? chosen;
      const notice = t("hosts.autoChosen", { name });
      setPlacementNotice(notice);
      controller?.toast(notice);
    } catch {
      if (active()) {
        setPlacementNotice(failureMessage);
        controller?.toast(failureMessage);
      }
    } finally {
      if (placementGeneration.current === generation) {
        placingRef.current = false;
        if (mounted.current) setPlacing(false);
      }
    }
  };

  const display = (profile: ShellProfile | null) => (profile ? profileDisplayLabel(profile, t) : "");
  const name = selected ? t("terminal.newTerminalWith", { label: display(selected) }) : t("terminal.newTerminal");
  return (
    <div className="shell-picker" ref={wrapRef}>
      {props.hosts ? <HostSelect manager={props.hosts} value={hostId} onChange={(value) => { placementGeneration.current += 1; placingRef.current = false; setPlacing(false); setPlacementNotice(null); setHostId(value); }} allowAuto /> : null}
      {hostId === AUTO_CUSTOM_HOST_ID ? (
        <details className="shell-resource-settings" open>
          <summary aria-label={t("hosts.customResources")} title={t("hosts.customResources")} />
          <div className="shell-resource-fields">
            <label>{t("hosts.resourceCpu")}<input name="cpu" type="text" required {...validationProps("cpu")} inputMode="numeric" value={customResources.cpu} onChange={(event) => updateCustom({ cpu: event.target.value })} /></label>
            <label>{t("hosts.resourceMemory")}<input name="memory" type="text" required {...validationProps("memory")} inputMode="decimal" value={customResources.memory} onChange={(event) => updateCustom({ memory: event.target.value })} /></label>
            <label>{t("hosts.resourceDisk")}<input name="disk" type="text" {...validationProps("disk")} inputMode="decimal" value={customResources.disk} onChange={(event) => updateCustom({ disk: event.target.value })} /></label>
            <label><input type="checkbox" checked={customResources.gpu} onChange={(event) => updateCustom({ gpu: event.target.checked })} /> {t("hosts.resourceGpu")}</label>
          </div>
        </details>
      ) : null}
      <button
        type="button"
        className="primary"
        disabled={placing || (!isAutoHostId(hostId) && !selected)}
        aria-label={name}
        title={name}
        onClick={() => isAutoHostId(hostId) ? void startAutomatically() : selected && startWith(selected)}
      >
        {/* 좁은 창에서는 "새 터미널 · "을 감추고 "+ zsh"만 보인다(workbench.css .toolbar-label-full). */}
        {selected ? (
          <>
            + <span className="toolbar-label-full">{t("terminal.newTerminal")} · </span>
            {display(selected)}
          </>
        ) : (
          <>+ <span className="toolbar-label-full">{t("terminal.newTerminal")}</span></>
        )}
      </button>
      {placementNotice ? <span id={noticeId} role="status">{typeof placementNotice === "string" ? placementNotice : t(placementNotice.message)}</span> : null}
      <button
        ref={toggle}
        type="button"
        tabIndex={0}
        className="primary shell-picker-toggle"
        disabled={placing || isAutoHostId(hostId)}
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={t("terminal.choose")}
        onKeyDown={navigateShells}
        onClick={() => setOpen((v) => !v)}
        // 마우스로 눌러도 초점을 가져가지 않는다(표시줄의 단추·벨과 같은 규칙) — 메뉴를
        // 열고 닫은 뒤에도 터미널이 입력을 그대로 받는다. 키보드로 여는 길은 그대로다.
        onMouseDown={(event) => event.preventDefault()}
      >
        ▾
      </button>
      {open ? (
        // tabIndex={-1}: "기본으로 저장"을 누르면 그 단추가 표시로 바뀌며 사라진다 — 초점을
        // 메뉴 틀로 옮겨 Esc(닫기)와 Tab(처음 항목부터)이 이어지게 한다. 항목에 두지 않는다:
        // Enter에 다른 셸이 뜨지 않게.
        <div ref={menu} className="shell-picker-menu" role="menu" aria-label={t("terminal.menu")} tabIndex={-1}
          onKeyDown={navigateShells}>
          {profiles.length === 0 ? (
            <p className="shell-picker-empty">{t("terminal.noneDetected")}</p>
          ) : (
            profiles.map((profile) => (
              <div key={profile.id} className="shell-picker-item" role="menuitem">
                <button
                  type="button"
                  tabIndex={0}
                  className="shell-picker-start"
                  onClick={() => startWith(profile)}
                  title={`${profile.program} ${profile.argv.join(" ")}`.trim()}
                >
                  <span className="shell-picker-label">{display(profile)}</span>
                  {profile.detail ? <span className="shell-picker-detail">{profile.detail}</span> : null}
                </button>
                {hostId !== "local" ? null : defaultId === profile.id ? (
                  <span className="shell-picker-default" aria-label={t("terminal.defaultBadgeAria")}>
                    {t("terminal.defaultBadge")}
                  </span>
                ) : (
                  <button
                    type="button"
                    tabIndex={0}
                    className="shell-picker-setdefault"
                    onClick={() => {
                      setDefault(profile.id);
                      menu.current?.focus();
                    }}
                  >
                    {t("terminal.setDefault")}
                  </button>
                )}
              </div>
            ))
          )}
          <p className="shell-picker-note">{t("terminal.note")}</p>
        </div>
      ) : null}
    </div>
  );
}
