import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { safeStorage } from "./utils";
import { UNITS_STORAGE_KEY, type Units } from "./units";

export type ThemePreference = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";
export const THEME_STORAGE_KEY = "roomfit.theme";

interface Preferences {
  units: Units;
  setUnits: (u: Units, opts?: { silent?: boolean }) => void;
  theme: ThemePreference;
  resolvedTheme: ResolvedTheme;
  setTheme: (t: ThemePreference) => void;
}

const PreferencesContext = createContext<Preferences | null>(null);

function readUnits(): Units {
  const v = safeStorage.get(UNITS_STORAGE_KEY);
  return v === "metric" ? "metric" : "imperial";
}

function readTheme(): ThemePreference {
  const v = safeStorage.get(THEME_STORAGE_KEY);
  return v === "light" || v === "dark" ? v : "system";
}

function systemDark(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-color-scheme: dark)").matches
    : false;
}

/**
 * Units and theme preferences, persisted in localStorage. `onUnitsChange` runs after a user-made units change
 * (the app syncs it to the account); `setUnits(u, { silent: true })` applies a value without reporting it.
 */
export function PreferencesProvider({ children, onUnitsChange }: { children: ReactNode; onUnitsChange?: (u: Units) => void }) {
  const onUnitsChangeRef = useRef(onUnitsChange);
  onUnitsChangeRef.current = onUnitsChange;
  const [units, setUnitsState] = useState<Units>(readUnits);
  const [theme, setThemeState] = useState<ThemePreference>(readTheme);
  const [isSystemDark, setSystemDark] = useState(systemDark);

  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => setSystemDark(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  const resolvedTheme: ResolvedTheme = theme === "system" ? (isSystemDark ? "dark" : "light") : theme;

  useEffect(() => {
    document.documentElement.classList.toggle("dark", resolvedTheme === "dark");
  }, [resolvedTheme]);

  const setUnits = useCallback((u: Units, opts?: { silent?: boolean }) => {
    setUnitsState(u);
    safeStorage.set(UNITS_STORAGE_KEY, u);
    if (!opts?.silent) onUnitsChangeRef.current?.(u);
  }, []);

  const setTheme = useCallback((t: ThemePreference) => {
    setThemeState(t);
    safeStorage.set(THEME_STORAGE_KEY, t);
  }, []);

  const value = useMemo(
    () => ({ units, setUnits, theme, resolvedTheme, setTheme }),
    [units, setUnits, theme, resolvedTheme, setTheme],
  );
  return <PreferencesContext.Provider value={value}>{children}</PreferencesContext.Provider>;
}

export function usePreferences(): Preferences {
  const ctx = useContext(PreferencesContext);
  if (!ctx) throw new Error("usePreferences must be used inside <PreferencesProvider>");
  return ctx;
}

/** Shorthand for components that only need the unit system. */
export function useUnits(): Units {
  return usePreferences().units;
}

/** True when the viewport matches the media query (re-renders on change). */
export function useMediaQuery(query: string): boolean {
  const get = () => (typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(query).matches : false);
  const [matches, setMatches] = useState(get);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia(query);
    const onChange = () => setMatches(mq.matches);
    onChange();
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [query]);
  return matches;
}
