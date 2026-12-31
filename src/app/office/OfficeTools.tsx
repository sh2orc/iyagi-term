import { createContext, useContext, useId, useRef, useState, type ReactNode, type KeyboardEvent } from "react";

const ToolContext = createContext<{
  active: string | null;
  select: (id: string | null) => void;
} | null>(null);

// Keep the controls in place while a single panel expands below the toolbar.
export function OfficeTools({ children }: { children: ReactNode }) {
  const [active, select] = useState<string | null>(null);
  return <ToolContext.Provider value={{ active, select }}>{children}</ToolContext.Provider>;
}

export function useOfficeTool() {
  const tools = useContext(ToolContext);
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const open = tools?.active === id;
  function close() {
    tools?.select(null);
    button.current?.focus();
  }
  function onKeyDown(event: KeyboardEvent) {
    if (!open || event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing ||
      event.target instanceof HTMLSelectElement) return;
    event.stopPropagation();
    event.preventDefault();
    close();
  }
  return {
    open,
    close,
    trigger: {
      ref: button, type: "button" as const, "aria-controls": id, "aria-expanded": open,
      className: "office-tool-toggle", onKeyDown,
      onClick: () => tools?.select(open ? null : id),
    },
    panel: { id, hidden: !open, className: "office-tools-panel", onKeyDown },
  };
}
