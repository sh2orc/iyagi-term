import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { useCompositionKeys } from "../../app/useCompositionKeys";
import { useI18n } from "../../i18n";
import type { HostClientManager } from "../bridge/hostClients";
import { currentPlatform } from "../terminal/shortcuts";
import { allowedAddress, parseInvitation, readInvitationClipboard, readInvitationImages } from "./invitation";

type AddHost = Parameters<HostClientManager["add"]>[0];

function preventRepeatedEnter(event: KeyboardEvent<HTMLButtonElement>) {
  if (event.key === "Enter" && event.repeat) event.preventDefault();
}

// 거절 응답이 빨리 와도 같은 조작으로 짝짓기 시도 횟수를 더 쓰지 않는다.
function pairingButton(connect: () => void, edited?: { current: boolean }) {
  return {
    onKeyDown: preventRepeatedEnter,
    onClick(event: MouseEvent<HTMLButtonElement>) {
      if (event.defaultPrevented || (event.detail > 1 && !edited?.current)) return;
      if (edited) edited.current = false;
      connect();
    },
  };
}

function checkInvitation(text: string, now: number, localId?: string) {
  const invite = parseInvitation(text);
  let problem = "";
  if (invite) {
    if (invite.expires_at_ms <= now) problem = "hosts.expired";
    else if (invite.host_id === localId) problem = "hosts.sameHost";
  } else if (text.trim()) {
    problem = /^[a-z2-7]{8}$/i.test(text.trim()) ? "hosts.shortCode" : "hosts.invalidInvite";
  }
  return { invite, problem };
}

interface JoinHostProps {
  busy: boolean;
  add: (input: AddHost, reset: () => void, manual?: {
    onPairingStarted(): void;
    onPairingRejected(): void;
    isMobileFormOpen(): boolean;
  }) => void;
  manualError?: string | null;
  localId?: string;
  retryKey?: HostClientManager;
}

export function JoinHostCard({ busy, add, localId, retryKey, manualError }: JoinHostProps): JSX.Element {
  const { t } = useI18n();
  const [raw, setRaw] = useState("");
  const [manualVersion, setManualVersion] = useState(0);
  const [reading, setReading] = useState(false);
  const [issue, setIssue] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const inviteKeys = useCompositionKeys();
  const inviteEdited = useRef(false);
  const file = useRef<HTMLInputElement>(null);
  const openImage = useRef<HTMLButtonElement>(null);
  const previewId = useId();
  const [focusConnect, setFocusConnect] = useState(false);
  const camera = useRef<HTMLInputElement>(null);
  const [now, setNow] = useState(Date.now);
  const { invite, problem: inputProblem } = useMemo(() => checkInvitation(raw, now, localId), [raw, now, localId]);
  const problem = issue || inputProblem;
  const inviteErrorId = useId();
  const invalidInvite = !reading && !issue && !!inputProblem;
  const showPreview = !reading && !!invite && !problem;
  const disabled = busy || reading;
  const android = currentPlatform() === "android";

  useEffect(() => {
    if (!invite) return;
    const delay = invite.expires_at_ms - Date.now();
    // Only schedule a wakeup for a real five-minute invitation.
    if (delay <= 0 || delay > 600_000) return;
    const timer = setTimeout(() => setNow(Date.now()), delay + 1);
    return () => clearTimeout(timer);
  }, [invite]);

  const receive = (text: string, fromImageButton = false) => {
    if (text !== raw) inviteEdited.current = true;
    setFocusConnect(fromImageButton);
    setRaw(text);
    setNow(Date.now());
    setIssue("");
  };
  const read = async (source: File[] | "clipboard", expiredText?: string) => {
    setReading(true);
    setIssue("");
    try {
      const text = source === "clipboard" ? await readInvitationClipboard() : await readInvitationImages(source, expiredText);
      if (!text.trim() || text.length > 4096) throw new Error();
      // 작성 중인 코드는 이미지에서 사용 가능한 초대를 확인한 뒤에만 교체한다.
      if (raw && source !== "clipboard") {
        const result = checkInvitation(text, Date.now(), localId);
        if (result.problem) {
          setIssue(result.problem);
          return;
        }
      }
      // 판독 중 다른 곳으로 이동한 경우에는 초점을 가져오지 않는다.
      receive(text, source !== "clipboard" && document.activeElement === openImage.current);
    } catch {
      setIssue(source === "clipboard" ? "hosts.clipboardFailed" : "hosts.qrFailed");
    } finally {
      setReading(false);
    }
  };

  const connect = () => {
    if (!invite || disabled || problem) return;
    if (invite.expires_at_ms <= Date.now()) {
      setNow(Date.now());
      return;
    }
    const { host_id, direct_addr, pairing_code } = invite;
    // 입력란에서 Enter로 연결한 뒤에도 후속 클릭은 새 시도가 아니다.
    inviteEdited.current = false;
    const retry = retryKey && manualRetries.get(retryKey);
    const attempt = retryKey && latestManualAttempt.get(retryKey);
    add({ host_id, direct_addr, pairing_code }, () => {
      receive("");
      // 새 주소의 초대로 연결해도 같은 호스트의 이전 코드와 재시도 정보는 폐기한다.
      // 다른 화면에서 편집하거나 다시 제출한 대상은 그대로 둔다.
      if (!retryKey || latestManualAttempt.get(retryKey) !== attempt) return;
      // 이전 화면의 수동 요청이 아직 거절되지 않았다면 저장된 재시도 정보가 없을 수 있다.
      if (attempt?.hostId === host_id) latestManualAttempt.delete(retryKey);
      const current = manualRetries.get(retryKey);
      if (current?.hostId.trim().toLowerCase() === host_id && current === retry) {
        manualRetries.delete(retryKey);
        setManualVersion(version => version + 1);
      } else if (!retry && attempt?.hostId === host_id && current?.hostId.trim().toLowerCase() === host_id) {
        // 초대 연결을 기다리는 사이에 도착한 이전 거절도 폐기한다.
        manualRetries.delete(retryKey);
      }
    });
  };
  const selectImage = (element: HTMLInputElement) => {
    const image = element.files?.[0];
    element.value = "";
    if (image) void read([image]);
  };

  return (
    <section className="hosts-card host-join" aria-labelledby="hosts-add-title">
      <h3 id="hosts-add-title">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 7V4h12v16H9v-3M3 12h12m-5-5 5 5-5 5" /></svg>
        {t("hosts.addTitle")}
      </h3>
      <p className="muted">{t("hosts.joinHint")}</p>
      <details className="host-cli">
        <summary>{t("hosts.noScreen")}</summary>
        <div className="host-manual">
          <p>{t("hosts.cliHint")}</p>
          <code>iyagi-termd remote enable</code>
          <code>iyagi-termd remote status</code>
          <code>iyagi-termd remote pair --invite</code>
          <code>iyagi-termd remote pair --qr</code>
        </div>
      </details>
      <div className="host-invite-field">
        <input ref={input} aria-label={t("hosts.invite")} placeholder={t("hosts.invitePlaceholder")}
          type="password" autoComplete="off" spellCheck={false} disabled={reading} readOnly={busy} maxLength={4096}
          value={raw} onChange={(event) => receive(event.target.value)}
          aria-invalid={invalidInvite || undefined}
          aria-describedby={invalidInvite ? inviteErrorId : showPreview ? previewId : undefined}
          {...inviteKeys}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            if (event.key === "Enter" && !event.defaultPrevented && !event.repeat) connect();
          }}
          onPaste={(event) => {
            if (event.defaultPrevented || disabled) return;
            // 붙여넣기 이벤트가 끝나면 FileList가 비워질 수 있다.
            const images = Array.from(event.clipboardData.files ?? []);
            if (!images.length) return;
            event.preventDefault();
            // 붙여넣기 버튼처럼 초대 텍스트를 우선하고, 이미지 설명 등은 QR로 읽는다.
            const text = event.clipboardData.getData("text/plain");
            const pasted = parseInvitation(text);
            if (pasted && pasted.expires_at_ms > Date.now()) receive(text);
            else void read(images, pasted ? text : undefined);
          }} />
        {/* 붙여넣기 후 같은 자리에 지우기가 나타나도 누르고 있던 Enter로 실행하지 않는다. */}
        {raw ? (
          <button type="button" disabled={disabled} onKeyDown={preventRepeatedEnter}
            onClick={() => { receive(""); input.current?.focus(); }}>{t("hosts.clear")}</button>
        ) : (
          <button type="button" disabled={busy} aria-disabled={reading || undefined} onKeyDown={preventRepeatedEnter}
            onClick={() => { if (!disabled) void read("clipboard"); }}>{t("hosts.paste")}</button>
        )}
      </div>
      {!reading && problem && <p id={inviteErrorId} role="alert">{t(problem)}</p>}
      {showPreview ? (
        <>
          <div id={previewId} className="host-preview">
            <strong>{invite.direct_addr}</strong>
            <small>{t("hosts.verifyId")} <code>{invite.host_id.slice(0, 8)}…{invite.host_id.slice(-8)}</code></small>
          </div>
          <button type="button" className="primary" autoFocus={focusConnect} aria-describedby={previewId}
            aria-disabled={busy || undefined} {...pairingButton(connect, inviteEdited)}>{t("hosts.connect")}</button>
        </>
      ) : (
        <div className="host-actions">
          {android && <button type="button" className="primary" disabled={disabled} onClick={() => camera.current?.click()}>{t("hosts.capture")}</button>}
          <button ref={openImage} type="button" disabled={busy} aria-disabled={reading || undefined}
            onClick={() => { if (!disabled) file.current?.click(); }}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h3v3h4m-7 1v3h3m4 0h.01M21 14h.01" /></svg>
            {t("hosts.qrFile")}
          </button>
          {reading && <span role="status">{t("hosts.reading")}</span>}
        </div>
      )}
      <input type="file" hidden ref={file} accept="image/*" onChange={(event) => selectImage(event.target)} />
      {android && <input type="file" hidden ref={camera} accept="image/*" capture="environment" onChange={(event) => selectImage(event.target)} />}
      <details>
        <summary>{t("hosts.manual")}</summary>
        <ManualHostForm key={manualVersion} busy={disabled} add={add} localId={localId} retryKey={retryKey} manualError={manualError} />
      </details>
    </section>
  );
}

// 새 코드를 받으러 터미널에 다녀올 수 있도록 짝짓기가 거절된 대상만 메모리에 둔다.
// 일회용 코드와 전체 초대 문자열은 화면을 벗어나면 폐기한다.
const manualRetries = new WeakMap<HostClientManager, { hostId: string; address: string; name: string }>();
// 화면을 다시 연 뒤 시작한 시도가 이전 화면의 늦은 응답보다 우선한다.
const latestManualAttempt = new WeakMap<HostClientManager, { hostId: string }>();

function ManualHostForm({ busy, add, localId, retryKey, manualError }: JoinHostProps): JSX.Element {
  const { t } = useI18n();
  const errorId = useId();
  const hostInput = useRef<HTMLInputElement>(null);
  const addressInput = useRef<HTMLInputElement>(null);
  const codeInput = useRef<HTMLInputElement>(null);
  const submit = useRef<HTMLButtonElement>(null);
  const composing = useRef(false);
  // 터치 위치가 직전 단추와 겹쳐도 입력을 고친 뒤의 첫 탭은 새 요청이다.
  const edited = useRef(false);
  useEffect(() => {
    // 좁은 화면에서 오류 문구가 추가되면서 재시도 버튼이 아래로 밀릴 수 있다.
    if (manualError) submit.current?.scrollIntoView({ block: "nearest" });
  }, [manualError]);
  const retry = retryKey && manualRetries.get(retryKey);
  const [hostId, setHostId] = useState(retry?.hostId ?? "");
  const [address, setAddress] = useState(retry?.address ?? "");
  const [code, setCode] = useState("");
  const [name, setName] = useState(retry?.name ?? "");
  const [missing, setMissing] = useState<"host" | "address" | null>(null);
  useEffect(() => {
    if (!retryKey || !manualRetries.has(retryKey)) return;
    if (hostId || address || name) manualRetries.set(retryKey, { hostId, address, name });
    else manualRetries.delete(retryKey);
  }, [retryKey, hostId, address, name]);
  const connect = () => {
    const id = hostId.trim();
    const input = {
      // iroh는 64자리 16진수 ID를 소문자로만 읽는다. 기존 Base32 ID는 그대로 전달한다.
      host_id: /^[0-9a-f]{64}$/i.test(id) ? id.toLowerCase() : id,
      direct_addr: address.trim(),
      pairing_code: code.trim().toUpperCase(),
      ...(name.trim() ? { name: name.trim() } : {}),
    };
    const reset = () => {
      setHostId(""); setAddress(""); setCode(""); setName("");
    };
    if (!retryKey) return add(input, reset);
    const attempt = { hostId: input.host_id.toLowerCase() };
    add(input, () => {
      if (latestManualAttempt.get(retryKey) !== attempt) return;
      manualRetries.delete(retryKey);
      reset();
    }, {
      onPairingStarted: () => { latestManualAttempt.set(retryKey, attempt); },
      onPairingRejected: () => {
        if (latestManualAttempt.get(retryKey) === attempt) manualRetries.set(retryKey, { hostId, address, name });
      },
      isMobileFormOpen: () => !!submit.current?.closest(".mobile-home details[open]"),
    });
  };
  const sameHost = !!localId && hostId.trim().toLowerCase() === localId.toLowerCase();
  const invalidAddress = !!address.trim() && !allowedAddress(address.trim().toLowerCase());
  const hostError = sameHost ? "hosts.sameHost" : missing === "host" ? "hosts.endpointRequired" : null;
  const addressError = invalidAddress ? "hosts.invalidAddress" : missing === "address" ? "hosts.addressRequired" : null;
  const invalidCode = !!code.trim() && !/^[a-z2-7]{8}$/i.test(code.trim());
  return (
    <div className="host-manual" onInput={() => {
        edited.current = true;
        // 다시 연 화면에서 재시도 대상을 편집하면 이전 화면의 응답은 더 이상 유효하지 않다.
        if (!busy && retryKey && manualRetries.has(retryKey)) latestManualAttempt.delete(retryKey);
      }}
      onCompositionStart={() => { composing.current = true; }}
      onCompositionEnd={() => { composing.current = false; }}
      onBlur={() => { composing.current = false; }}
      onKeyDown={(event) => {
        if (!(event.target instanceof HTMLInputElement) || event.key !== "Enter" || event.defaultPrevented) return;
        if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.repeat) return;
        event.preventDefault();
        if (busy) return;
        if (!hostId.trim() || sameHost) {
          if (!hostId.trim()) setMissing("host");
          hostInput.current?.focus();
        } else if (!address.trim() || invalidAddress) {
          if (!address.trim()) setMissing("address");
          addressInput.current?.focus();
        } else if (invalidCode) codeInput.current?.focus();
        else submit.current?.click();
      }}>
      {/* 연결 중에는 편집만 막아 실패해도 같은 입력란에서 Enter로 재시도할 수 있게 한다. */}
      <label>{t("hosts.endpointId")}<input ref={hostInput} required readOnly={busy} value={hostId}
        aria-invalid={!!hostError || undefined} aria-describedby={hostError ? errorId + "-host" : undefined}
        onChange={(event) => {
          setHostId(event.target.value);
          if (missing === "host" && event.target.value.trim()) setMissing(null);
        }} autoComplete="off" /></label>
      <label>{t("hosts.directAddress")}<input ref={addressInput} required readOnly={busy} value={address}
        aria-invalid={!!addressError || undefined} aria-describedby={addressError ? errorId + "-address" : undefined}
        onChange={(event) => {
          setAddress(event.target.value);
          if (missing === "address" && event.target.value.trim()) setMissing(null);
        }} placeholder="100.x.y.z:47391" autoComplete="off" /></label>
      <label>{t("hosts.pairingCode")}<input ref={codeInput} readOnly={busy} value={code}
        aria-invalid={invalidCode || undefined} aria-describedby={invalidCode ? errorId + "-code" : undefined}
        onChange={(event) => setCode(event.target.value)} autoComplete="off" /></label>
      <label>{t("hosts.optionalName")}<input readOnly={busy} value={name} onChange={(event) => setName(event.target.value)} maxLength={64} /></label>
      {hostError && <p id={errorId + "-host"} role="alert">{t(hostError)}</p>}
      {addressError && <p id={errorId + "-address"} role="alert">{t(addressError)}</p>}
      {invalidCode && <p id={errorId + "-code"} role="alert">{t("hosts.invalidCode")}</p>}
      {manualError && <p role="alert">{manualError}</p>}
      <button ref={submit} type="button" className="primary" disabled={busy || sameHost || invalidAddress || invalidCode || !hostId.trim() || !address.trim()} {...pairingButton(connect, edited)}>
        {t("hosts.add")}
      </button>
    </div>
  );
}
