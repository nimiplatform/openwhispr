import { useEffect } from "react";
import { useSettings } from "./useSettings";

export function useTheme() {
  const { theme, setTheme } = useSettings();

  useEffect(() => {
    const system = theme === "auto" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
    const apply = () => {
      const dark = system ? system.matches : theme === "dark";
      const root = document.documentElement;
      root.dataset.nimiScheme = dark ? "dark" : "light";
      root.classList.toggle("dark", dark);
      document.body.classList.toggle("dark", dark);
    };

    apply();
    system?.addEventListener("change", apply);
    return () => system?.removeEventListener("change", apply);
  }, [theme]);

  return { theme, setTheme };
}
