import { useEffect, useState } from "react";

/**
 * Phones get the single-pane layout: narrow screens, and touch screens too short
 * for three panes (a phone held sideways). CSS keys off the `.is-mobile` class
 * that App sets from this, so the breakpoint lives only here.
 */
const PHONE_QUERY = "(max-width: 760px), (max-height: 500px) and (pointer: coarse)";

/** Below these widths a desktop window opens without the panel, so the chat keeps a usable width. */
const SIDEBAR_MIN_WIDTH = 900;
const DRAWER_MIN_WIDTH = 1200;

export function defaultPanelsOpen(): { sidebar: boolean; drawer: boolean } {
  if (typeof window === "undefined") return { sidebar: true, drawer: true };
  if (isPhoneViewport()) return { sidebar: false, drawer: false };
  return { sidebar: window.innerWidth >= SIDEBAR_MIN_WIDTH, drawer: window.innerWidth >= DRAWER_MIN_WIDTH };
}

export function isPhoneViewport(): boolean {
  return typeof window !== "undefined" && window.matchMedia(PHONE_QUERY).matches;
}

export function useIsMobile(): boolean {
  const [isMobile, setIsMobile] = useState(isPhoneViewport);

  useEffect(() => {
    const mq = window.matchMedia(PHONE_QUERY);
    const onChange = () => setIsMobile(mq.matches);
    onChange();
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  return isMobile;
}

/**
 * Publish the height left above the on-screen keyboard as `--vvh`. Chrome on
 * Android resizes the layout itself (see the viewport meta tag); Safari on iOS
 * only shrinks the visual viewport, so the shell follows this value instead.
 * The height is multiplied by the zoom scale so that pinch-zoom does not
 * shrink the layout.
 */
export function useVisualViewportHeight(enabled: boolean): void {
  useEffect(() => {
    const vv = window.visualViewport;
    const root = document.documentElement;
    if (!enabled || !vv) return;
    const apply = () => {
      root.style.setProperty("--vvh", `${Math.round(vv.height * vv.scale)}px`);
    };
    apply();
    vv.addEventListener("resize", apply);
    return () => {
      vv.removeEventListener("resize", apply);
      root.style.removeProperty("--vvh");
    };
  }, [enabled]);
}
