import { useEffect, useState, useSyncExternalStore } from "react";
import { getMissionClient, subscribeMissionClient } from "./clientAccess";
import type { OfficeBinding } from "./officeAssignment";

type BindingName = OfficeBinding & { label: string };

// 한 계획에서 여러 연결을 비교할 때도 카탈로그는 한 번만 읽고 표시용 필드만 남긴다.
export function usePendingBindings(ids: readonly string[]) {
  const client = useSyncExternalStore(subscribeMissionClient, getMissionClient, getMissionClient);
  const key = ids.length ? JSON.stringify([...new Set(ids)].sort()) : "";
  const [pending, setPending] = useState<{ client: typeof client; key: string; names: Map<string, BindingName> }>();
  useEffect(() => {
    setPending(undefined);
    if (!client || !key) return;
    const wanted = new Set<string>(JSON.parse(key));
    let active = true;
    void client.bindingList().then(({ bindings }) => {
      if (!active) return;
      const names = new Map<string, BindingName>();
      for (const { id, label, model_id, runtime } of bindings) {
        if (wanted.has(id)) names.set(id, { id, label, model_id, runtime });
      }
      setPending({ client, key, names });
    }, () => { /* Never fall back to the previous run's model. */ });
    return () => { active = false; };
  }, [client, key]);
  return pending?.client === client && pending?.key === key ? pending.names : undefined;
}

export function usePendingBinding(id: string | null) {
  const names = usePendingBindings(id ? [id] : []);
  return id ? names?.get(id) : undefined;
}
