export const THEMES = Object.freeze(["system", "light", "dark"]);
export const DEFAULT_THEME = "system";
const STORAGE_KEY = "clubUsageTheme";

const listeners = new Set();
let currentMode = DEFAULT_THEME;
let mediaQuery = null;
let mediaBound = false;

export function normalizeTheme(value) {
  return THEMES.includes(value) ? value : DEFAULT_THEME;
}

export function systemPrefersDark() {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function")
    return false;
  if (!mediaQuery) mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
  return Boolean(mediaQuery.matches);
}

export function resolveTheme(mode = currentMode) {
  const normalized = normalizeTheme(mode);
  if (normalized === "dark") return "dark";
  if (normalized === "light") return "light";
  return systemPrefersDark() ? "dark" : "light";
}

export function isDarkTheme() {
  if (typeof document !== "undefined" && document.documentElement?.dataset?.resolvedTheme)
    return document.documentElement.dataset.resolvedTheme === "dark";
  return resolveTheme(currentMode) === "dark";
}

export function cssVar(name, fallback) {
  if (typeof document === "undefined" || typeof getComputedStyle !== "function")
    return fallback;
  const value = getComputedStyle(document.documentElement)
    .getPropertyValue(name)
    .trim();
  return value || fallback;
}

function notify(resolved, mode) {
  for (const fn of listeners) {
    try {
      fn(resolved, mode);
    } catch {
      /* Keep theme application resilient. */
    }
  }
}

export function applyTheme(mode) {
  const normalized = normalizeTheme(mode);
  currentMode = normalized;
  const resolved = resolveTheme(normalized);
  if (typeof document !== "undefined" && document.documentElement) {
    const prev = document.documentElement.dataset.resolvedTheme;
    document.documentElement.dataset.theme = normalized;
    document.documentElement.dataset.resolvedTheme = resolved;
    try {
      localStorage.setItem(STORAGE_KEY, normalized);
    } catch {
      /* Ignore storage restrictions. */
    }
    if (prev !== resolved) notify(resolved, normalized);
  }
  return resolved;
}

export function initTheme(onChange) {
  if (typeof onChange === "function") listeners.add(onChange);
  if (typeof document !== "undefined" && document.documentElement?.dataset?.theme)
    currentMode = normalizeTheme(document.documentElement.dataset.theme);
  if (
    !mediaBound &&
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function"
  ) {
    mediaBound = true;
    mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
    const handle = () => {
      if (currentMode === "system") applyTheme("system");
    };
    if (typeof mediaQuery.addEventListener === "function")
      mediaQuery.addEventListener("change", handle);
    else if (typeof mediaQuery.addListener === "function")
      mediaQuery.addListener(handle);
  }
  return applyTheme(currentMode);
}
