import { type KeyboardEvent, type RefObject, useId, useLayoutEffect, useRef, useState } from "react";

export const searchText = (text: string) => text.normalize("NFC").toLowerCase();

/** Inline team and model pickers share focus, IME and single-result selection behavior. */
export function usePickerSearch(open: boolean, setOpen: (open: boolean) => void, returnFocus?: RefObject<HTMLElement | null>) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);
  // Arrow keys may reach recovery actions. Enter in the input only picks a real result.
  const alternatives = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  useLayoutEffect(() => {
    if (!open) {
      setQuery("");
      return;
    }
    // Show the list above the fixed action bar without opening a touch keyboard.
    if (!window.matchMedia?.("(any-pointer: coarse)")?.matches) input.current?.focus({ preventScroll: true });
    results.current?.parentElement?.scrollIntoView?.({ block: "nearest" });
  }, [open]);
  const close = () => {
    setOpen(false);
    (returnFocus?.current ?? trigger.current)?.focus();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!open || event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) close();
      return;
    }
    if (event.target === input.current && event.key === "Enter") {
      event.preventDefault();
      const buttons = results.current?.querySelectorAll("button");
      if (!event.repeat && buttons?.length === 1 && !buttons[0].disabled) buttons[0].click();
      return;
    }
    if ((event.key !== "ArrowDown" && event.key !== "ArrowUp") || event.altKey || event.ctrlKey ||
        event.metaKey || event.shiftKey || !results.current) return;
    const list = alternatives.current ?? results.current;
    const choices = Array.from(list.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
    if (event.target === trigger.current || event.target === input.current) {
      if (event.key !== "ArrowDown") return;
      event.preventDefault();
      (event.target === trigger.current && input.current ? input.current : choices[0])?.focus();
      return;
    }
    const index = choices.findIndex(button => button === event.target);
    if (index < 0) return;
    event.preventDefault();
    if (event.key === "ArrowUp" && index === 0) (input.current ?? trigger.current)?.focus();
    else choices[index + (event.key === "ArrowUp" ? -1 : 1)]?.focus();
  };
  const terms = searchText(query).trim().split(/\s+/);
  const changeQuery = (value: string) => {
    setQuery(value);
    if (results.current) results.current.scrollTop = 0;
  };
  return { id, trigger, input, results, alternatives, query, changeQuery, terms, close, onKeyDown };
}
