import { useEffect, useState } from "react";
import type { Drill } from "./runApi";

export const pages = ["Runs", "Analytics", "Connect", "Settings"] as const;
export type Page = typeof pages[number];
const prefix = "tracelocal.navigation.";
export const sessionName = "tracelocal.session";

export function clearRunFilters() {
  for (const name of ["search", "status", "agent", "selected"]) sessionStorage.removeItem(prefix + name);
}

export function clearNavigation() {
  for (const key of Object.keys(sessionStorage)) {
    if (key.startsWith(prefix)) sessionStorage.removeItem(key);
  }
}

// Only page names go into links. Filters and selections belong to the current tab.
export function useTabState<T>(name: string | null, initial: T) {
  const key = prefix + name;
  const [value, setValue] = useState<T>(() => {
    const saved = name && sessionStorage.getItem(key);
    if (!saved) return initial;
    try { return JSON.parse(saved) as T; } catch { return initial; }
  });
  useEffect(() => {
    if (name && sessionStorage.getItem(sessionName)) {
      sessionStorage.setItem(key, JSON.stringify(value));
    }
  }, [key, name, value]);
  return [value, setValue] as const;
}

function currentRoute() {
  const page = pages.find(p => location.hash === `#${p.toLowerCase()}`) ?? "Runs";
  const match = location.hash === "#matches" && history.state?.match;
  return { page, match: typeof match === "string" ? match : "" };
}

export function useNavigation() {
  const [{ page, match }, setRoute] = useState(currentRoute);
  const [matches, setMatches] = useTabState<{ id: string; drill: Drill }[]>("matches", []);
  const drill = matches.find(m => m.id === match)?.drill;
  useEffect(() => {
    const restore = () => setRoute(currentRoute());
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, []);
  function navigate(next: Page, where?: Drill) {
    const target = where ? "#matches" : next === "Runs" ? "" : `#${next.toLowerCase()}`;
    const id = where ? crypto.randomUUID() : "";
    // History carries an opaque reference, not an agent name or error description.
    if (where) setMatches(old => [{ id, drill: where }, ...old].slice(0, 20));
    if (where || target !== location.hash) history.pushState({ match: id }, "", location.pathname + target);
    setRoute(currentRoute());
    scrollTo(0, 0);
  }
  function setDrill(next: Drill) {
    setMatches(old => old.map(m => m.id === match ? { ...m, drill: next } : m));
  }
  return { page, drill, setDrill, navigate };
}
