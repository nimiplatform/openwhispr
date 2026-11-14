import { useCallback, useEffect, useRef, useState } from "react";
import { isRemoteWorkspace } from "../remote/context";

const PEEK_CLOSE_DELAY_MS = 120;

export function useCollapsibleSidebar() {
  const [compact, setCompact] = useState(() => isRemoteWorkspace && window.innerWidth < 640);
  const [collapsed, setCollapsed] = useState(
    () =>
      localStorage.getItem("sidebarCollapsed") === "true" ||
      (isRemoteWorkspace && window.innerWidth < 640)
  );
  const [peek, setPeek] = useState(false);
  const peekTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const suppressPeek = useRef(false);

  const toggle = useCallback(() => {
    clearTimeout(peekTimer.current);
    setPeek(false);
    const next = !collapsed;
    suppressPeek.current = next;
    if (!compact) localStorage.setItem("sidebarCollapsed", String(next));
    setCollapsed(next);
  }, [collapsed, compact]);

  const showPeek = useCallback(() => {
    if (suppressPeek.current || compact) return;
    clearTimeout(peekTimer.current);
    setPeek(true);
  }, [compact]);

  const hidePeek = useCallback(() => {
    clearTimeout(peekTimer.current);
    peekTimer.current = setTimeout(() => setPeek(false), PEEK_CLOSE_DELAY_MS);
  }, []);

  const leaveToggle = useCallback(() => {
    suppressPeek.current = false;
    hidePeek();
  }, [hidePeek]);

  useEffect(() => () => clearTimeout(peekTimer.current), []);
  useEffect(() => {
    if (!isRemoteWorkspace) return;
    const query = window.matchMedia("(max-width: 639px)");
    const resize = () => {
      clearTimeout(peekTimer.current);
      setPeek(false);
      setCompact(query.matches);
      setCollapsed(query.matches || localStorage.getItem("sidebarCollapsed") === "true");
    };
    query.addEventListener("change", resize);
    return () => query.removeEventListener("change", resize);
  }, []);

  return { collapsed, compact, peek, toggle, showPeek, hidePeek, leaveToggle };
}
