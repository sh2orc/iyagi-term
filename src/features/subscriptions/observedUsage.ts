import { create } from "zustand";
import type { ProviderUsage } from "./types";

// Share only the last accepted indicator sample. Opening a picker never polls a CLI.
export const useObservedUsage = create<{ providers: ProviderUsage[] }>(() => ({ providers: [] }));
