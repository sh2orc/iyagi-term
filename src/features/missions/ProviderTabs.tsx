import { useState, type KeyboardEvent } from "react";
import { useI18n } from "../../i18n";
import type { SetupRoute } from "./QuickSetup";
import "./providerTabs.css";

type StoredKeys = Record<NonNullable<SetupRoute["keyStore"]>, boolean | null>;

const PICK_KEY = "iyagi.missions.provider.v1";

/** A provider that can make a team right now: its CLI was found and its sign-in or stored key exists. */
export function routeReady(route: SetupRoute, keys: StoredKeys): boolean {
  const { installation, program, login } = route.detected;
  if (installation !== "verified" || !program) return false;
  return route.keyStore ? keys[route.keyStore] === true : login === "found";
}

/** The user's pick while that provider is still listed, else the first ready one, else the first CLI found here, else the first. */
export function shownRoute(routes: readonly SetupRoute[], keys: StoredKeys, picked: string | null): string | undefined {
  return (routes.find(route => route.key === picked) ?? routes.find(route => routeReady(route, keys))
    ?? routes.find(route => route.detected.program) ?? routes[0])?.key;
}

/** Quick setup opens on this provider's card the next time it is shown. */
export function pickProvider(key: string): void {
  try { localStorage.setItem(PICK_KEY, key); } catch { /* The pick still holds for this visit. */ }
}

/**
 * The provider picked last time opens first the next time, in Settings and in the new-task form alike.
 * It is kept even when it stopped working: its card says what is wrong, and a silent switch would
 * make the next team on another provider's model.
 */
export function usePickedProvider(): [string | null, (key: string) => void] {
  const [picked, setPicked] = useState(() => {
    try { return localStorage.getItem(PICK_KEY); } catch { return null; }
  });
  return [picked, key => {
    setPicked(key);
    pickProvider(key);
  }];
}

/** Pick one provider; quick setup then shows only that provider's card. */
export function ProviderTabs({ routes, keys, shown, onPick, disabled }: {
  disabled?: boolean;
  routes: readonly SetupRoute[]; keys: StoredKeys; shown: string | undefined; onPick: (key: string) => void;
}): JSX.Element | null {
  const { t } = useI18n();
  if (routes.length < 2) return null;
  // One Tab stop for the whole row: arrows, Home and End move between providers.
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const last = routes.length - 1, at = routes.findIndex(route => route.key === shown);
    const to = event.key === "ArrowRight" ? (at === last ? 0 : at + 1) : event.key === "ArrowLeft" ? (at <= 0 ? last : at - 1)
      : event.key === "Home" ? 0 : event.key === "End" ? last : -1;
    if (to < 0) return;
    event.preventDefault();
    onPick(routes[to].key);
    event.currentTarget.querySelectorAll("button")[to]?.focus();
  };
  return <div className="mission-provider-tabs" role="tablist" aria-label={t("missions.settings.runtime")} onKeyDown={move}>
    {routes.map(route => {
      const ready = routeReady(route, keys);
      return <button type="button" role="tab" key={route.key} data-provider-tab={route.key} disabled={disabled}
        aria-selected={route.key === shown} tabIndex={route.key === shown ? 0 : -1}
        data-ready={ready || undefined}
        title={ready ? t(route.keyStore ? `missions.quickSetup.${route.keyStore}Key.found` : "missions.quickSetup.login.found") : undefined}
        // "Claude Code · Z.ai Coding Plan" → "Z.ai Coding Plan": the card below carries the full name.
        onClick={() => onPick(route.key)}>{route.label.split(" · ").pop()}</button>;
    })}
  </div>;
}
