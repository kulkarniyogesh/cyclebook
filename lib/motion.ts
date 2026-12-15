import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { gsap } from "gsap";
import { touchesMap } from "@/lib/map-boundary";

/**
 * The motion layer.
 *
 * Two rules shape everything here. First: motion is information, not decoration — a page assembles
 * itself top-down because that is the order a rider reads it, a stat rolls because a number that
 * arrives is worth noticing, a meter grows because progress is the thing being communicated. Second:
 * nothing may depend on it. Every helper bails out under `prefers-reduced-motion`, leaves the element
 * exactly as CSS has it, and is killed on unmount, so a rider with the OS setting on sees a static
 * page with zero invisible content, and a route change mid-tween cannot leave a stale transform
 * behind.
 *
 * One deliberate exclusion: anything that touches a map. Leaflet positions its panes and tiles with
 * inline transforms and measures its container to place them, so an animated transform — or an
 * opacity-triggered layout change — on the host, on an element the library mounted *inside* the host,
 * or on an ancestor of it leaves the map holding tiles that are stacked at the origin and invisible.
 * The observer is what makes the inside case matter: Leaflet adds those nodes while the page is live,
 * and they arrive looking exactly like new page content. `touchesMap` answers all three cases.
 *
 * On the leftovers: `clearProps` is given a list rather than `"all"` on purpose. Several animated
 * elements carry an inline size that React owns — the level meter's width, a podium column's height —
 * and `"all"` runs `style.cssText = ""`, which would erase those too. A tween that reaches its end
 * clears everything it wrote; a tween that is merely killed can leave `translate/rotate/scale: none`
 * behind, which is why the teardown settles rather than kills (and why nothing in the stylesheet uses
 * those longhands anyway).
 *
 * The case `prefers-reduced-motion` does not cover is a tab that is not being looked at. GSAP ticks on
 * `requestAnimationFrame`, and a hidden, prerendered or heavily throttled document never fires one, so
 * a `from()` tween sits on its start value indefinitely — a page whose blocks are still `visibility:
 * hidden`, a podium column at zero height, a counter still showing the previous figure. That is motion
 * being load-bearing, which the second rule forbids. Every tween therefore also gets a wall-clock
 * deadline (`settle`), because timers do still run in a hidden document: anyone watching sees the
 * animation, anyone not watching is never shown an unfinished one.
 */

gsap.defaults({ duration: 0.5, ease: "power3.out" });

export function reduceMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Nudge's `--site-motion` multiplies every duration in the stylesheet, and GSAP durations are not
 * CSS — so they are read here instead. Clamped because a slider that reaches 0 would make a tween
 * infinite rather than instant, and the value is re-read per call so a theme change takes effect on
 * the next page rather than needing a reload.
 */
function motionScale(): number {
  if (typeof window === "undefined") return 1;
  const raw = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--site-motion"));
  return Number.isFinite(raw) ? Math.min(2, Math.max(0.25, raw)) : 1;
}

/**
 * A wall-clock backstop for a tween that `requestAnimationFrame` may never advance — a hidden or
 * prerendered tab, a throttled background page, a device in low-power mode. Forcing `progress(1)`
 * renders the end state synchronously and runs `onComplete`, which is where `clearProps` and the
 * final figure land, so the element ends exactly as CSS and React would have left it. The grace
 * period keeps this off the happy path: a visible tab finishes on its own and never sees it.
 */
function settle(tween: gsap.core.Tween, endsAtMs: number): number {
  return window.setTimeout(() => {
    if (tween.progress() < 1) tween.progress(1);
  }, endsAtMs + 350);
}

/** Settle a tween that is being torn down, then drop it, so no from-state outlives the component. */
function finish(tween: gsap.core.Tween, guard: number): void {
  window.clearTimeout(guard);
  if (tween.progress() < 1) tween.progress(1);
  tween.kill();
}

/** Direct children are the blocks a page is made of; a lone child gets animated on its own. */
function blocksOf(el: HTMLElement): HTMLElement[] {
  const kids = Array.from(el.children).filter((child): child is HTMLElement => child instanceof HTMLElement);
  if (kids.length === 1) return [kids[0]];
  return kids.slice(0, 7);
}

/**
 * Assemble every page body as it enters: the shell installs this once on `#main`, and the observer
 * catches each route's markup whenever it actually lands — including lazy chunks that resolve after
 * the navigation, and lists whose rows appear when their request returns.
 *
 * Returns the teardown. Each element is animated once (a WeakSet), so polling a live page cannot
 * make its content re-play the entrance.
 */
export function mountPageReveal(root: HTMLElement | null): () => void {
  if (!root || reduceMotion()) return () => undefined;
  const done = new WeakSet<Element>();
  const live: { tween: gsap.core.Tween; guard: number }[] = [];

  function reveal(el: HTMLElement, from: number) {
    if (done.has(el) || touchesMap(el)) return;
    done.add(el);
    const k = motionScale();
    const delay = Math.min(from, 6) * 0.055 * k;
    const tween = gsap.from(el, {
      autoAlpha: 0,
      y: 14,
      duration: 0.52 * k,
      delay,
      clearProps: "transform,opacity,visibility",
    });
    live.push({ tween, guard: settle(tween, (delay + 0.52 * k) * 1000) });
    /* A hero band gets one pass of light as it lands. `[data-sweep]` opts an element in from
       markup, so no page has to hold a ref or know that GSAP exists. */
    const sweep = el.querySelector<HTMLElement>("[data-sweep]");
    if (sweep) {
      const sweepTween = gsap.fromTo(
        sweep,
        { xPercent: -120, opacity: 0 },
        { xPercent: 150, opacity: 0.5, duration: 1.5 * k, ease: "power2.inOut", delay: 0.2 * k, clearProps: "transform,opacity" },
      );
      live.push({ tween: sweepTween, guard: settle(sweepTween, 1.7 * 1000 * k) });
    }
  }

  function revealGroup(nodes: Element[]) {
    const fresh = nodes.filter((el) => !done.has(el) && !touchesMap(el));
    if (!fresh.length) return;
    fresh.forEach((el, index) => reveal(el as HTMLElement, index));
  }

  const observer = new MutationObserver((records) => {
    const batch: HTMLElement[] = [];
    for (const record of records) {
      for (const node of Array.from(record.addedNodes)) if (node instanceof HTMLElement) batch.push(node);
    }
    if (!batch.length) return;
    /*
     * A page mounts as one wrapper whose children are its sections, and a list marked
     * `data-rise` mounts as a container whose children are its rows — both want the blocks,
     * staggered. Anything else (a fragment page, one row arriving with a late response) is
     * a block itself.
     */
    const blocks = batch.flatMap((node) =>
      node.hasAttribute("data-rise") || (node.parentElement === root && root.children.length === 1)
        ? blocksOf(node)
        : [node],
    );
    revealGroup(blocks);
  });
  observer.observe(root, { childList: true, subtree: true });

  /* The shell mounts around the first render, so the page already on screen is assembled now.
     The timer is not redundant: a document that is hidden or prerendered never fires rAF, and
     without it the first page would keep its entrance queued until someone looked at it. */
  const page = root.firstElementChild;
  let started = false;
  function kick() {
    if (started) return;
    started = true;
    if (page instanceof HTMLElement) revealGroup(blocksOf(page));
  }
  const frame = window.requestAnimationFrame(kick);
  const startGuard = window.setTimeout(() => {
    window.cancelAnimationFrame(frame);
    kick();
  }, 120);

  return () => {
    window.cancelAnimationFrame(frame);
    window.clearTimeout(startGuard);
    observer.disconnect();
    for (const { tween, guard } of live) finish(tween, guard);
    gsap.killTweensOf(root.querySelectorAll<HTMLElement>("*"));
  };
}

/**
 * Tween a number into place whenever the value changes. `format` owns the output, so the same hook
 * serves points, kilometres and seconds without anybody re-implementing rounding.
 */
export function useCountUp(value: number, format: (n: number) => string = (n) => String(Math.round(n))): RefObject<HTMLSpanElement | null> {
  const ref = useRef<HTMLSpanElement | null>(null);
  const shown = useRef(0);
  /* The formatter changes identity on most renders; it must not restart the tween. */
  const render = useRef(format);
  render.current = format;

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (reduceMotion()) {
      shown.current = value;
      el.textContent = render.current(value);
      return;
    }
    const state = { n: shown.current };
    const duration = Math.min(1.1, 0.45 + Math.abs(value - state.n) * 0.012) * motionScale();
    const tween = gsap.to(state, {
      n: value,
      duration,
      ease: "power2.out",
      onUpdate: () => {
        el.textContent = render.current(state.n);
      },
      onComplete: () => {
        shown.current = value;
      },
    });
    /* Without this the figure would keep showing the previous value in a document that never ticks,
       which is a wrong number on screen rather than a missing flourish. */
    const guard = settle(tween, duration * 1000);
    return () => {
      finish(tween, guard);
    };
  }, [value]);

  return ref;
}

/**
 * Grow a bar from empty the first time it is painted — across for a meter, up for a podium column.
 * Later value changes ride the CSS transition instead of replaying the entrance.
 */
export function useBarRise(ref: RefObject<HTMLElement | null>, active: boolean, axis: "x" | "y" = "x"): void {
  const played = useRef(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || played.current || !active || reduceMotion()) return;
    played.current = true;
    const k = motionScale();
    const duration = (axis === "x" ? 0.85 : 0.9) * k;
    const tween =
      axis === "x"
        ? gsap.from(el, { scaleX: 0, transformOrigin: "left center", duration, ease: "power3.out", clearProps: "transform,transform-origin" })
        : gsap.from(el, { scaleY: 0, transformOrigin: "center bottom", duration, ease: "power3.out", clearProps: "transform,transform-origin" });
    /* The guard matters most here: a `from()` bar is scaled to zero, so a tween that never ticks
       would hide a podium column and everything printed inside it. */
    const guard = settle(tween, duration * 1000);
    return () => {
      finish(tween, guard);
    };
  }, [ref, active, axis]);
}

/**
 * One spring on the control that just became current. Called from the shell with the active key, so
 * the bottom bar and the sidebar both answer a tap without either owning an animation. Both matches
 * animate: exactly one of them is visible at a given width, and a media query cannot be read here
 * without duplicating the app's breakpoints.
 */
export function useTapPop(dep: string, selector: string): void {
  useEffect(() => {
    if (reduceMotion()) return;
    const targets = gsap.utils.toArray<HTMLElement>(selector).filter((el) => !touchesMap(el));
    if (!targets.length) return;
    const duration = 0.55 * motionScale();
    const tween = gsap.fromTo(
      targets,
      { scale: 0.84, y: 3 },
      { scale: 1, y: 0, duration, ease: "back.out(2.4)", clearProps: "transform" },
    );
    const guard = settle(tween, duration * 1000);
    return () => {
      finish(tween, guard);
    };
  }, [dep, selector]);
}
