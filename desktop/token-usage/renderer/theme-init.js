// 在样式渲染前同步恢复上次主题，避免暗色模式冷启动白闪（符合 script-src 'self' CSP）。
(() => {
  const valid = new Set(["system", "light", "dark"]);
  let mode = "system";
  try {
    const saved = localStorage.getItem("clubUsageTheme");
    if (valid.has(saved)) mode = saved;
  } catch {
    /* Ignore unavailable storage. */
  }
  const dark =
    mode === "dark" ||
    (mode === "system" &&
      Boolean(window.matchMedia?.("(prefers-color-scheme: dark)").matches));
  const root = document.documentElement;
  root.dataset.theme = mode;
  root.dataset.resolvedTheme = dark ? "dark" : "light";
})();
