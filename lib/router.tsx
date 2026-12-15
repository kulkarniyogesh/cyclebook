import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

/**
 * A deliberately small client router.
 *
 * Cyclebook is published as a static export, so a route has to survive being typed, pasted or
 * tapped cold. The published host was measured, not assumed: with its `spa` option set, `/`,
 * `/index.html` and `/404.html` serve the shell, and so does any path that ends in a slash —
 * `/leaderboard/` comes back as the shell at 200 — while `/leaderboard` and `/events/<id>` answer
 * `404` with an empty body. The slash-less form is the reason the routes live in the fragment: a
 * 404 with no bytes carries no document, so no client-side code can rescue the link, and a shared
 * event URL has to be one that never depends on the server seeing the route at all. The browser
 * never sends `#...` to a server, so every deep link resolves against the document that is always
 * served. Path routing stays supported for the forms that do resolve — the host's `/route/` and
 * local dev/preview — and for URLs that were already shared in that form.
 *
 * This keeps URL parsing in one place, moves focus to the new page for screen-reader users, and
 * avoids pulling a routing dependency into the bundle.
 */

/** One switch, because the choice is about the host rather than about any route. */
const HASH_ROUTES = true;

export interface RouteState {
  path: string;
  query: URLSearchParams;
}

type Listener = (route: RouteState) => void;

const listeners = new Set<Listener>();
let current: RouteState = read();

function trim(path: string): string {
  return path.replace(/\/+$/, "") || "/";
}

/** `/events/x?a=1` or `/events/x` — the route part of anything a caller passes in. */
function split(to: string): { path: string; query: string } {
  const [rawPath = "/", ...rest] = trim(to).split("?");
  const search = rest.join("?");
  return { path: rawPath || "/", query: search ? `?${search}` : "" };
}

function same(a: RouteState, b: RouteState): boolean {
  return a.path === b.path && a.query.toString() === b.query.toString();
}

function read(): RouteState {
  const fragment = window.location.hash.replace(/^#/, "");
  if (fragment.startsWith("/")) {
    const { path, query } = split(fragment);
    return { path, query: new URLSearchParams(query.slice(1)) };
  }
  // No fragment: a fallback-capable host (or `npm run dev`) gave us a real path.
  return {
    path: trim(window.location.pathname),
    query: new URLSearchParams(window.location.search),
  };
}

function emit(): void {
  for (const listener of listeners) listener(current);
}

export function navigate(to: string, options: { replace?: boolean } = {}): void {
  const url = new URL(to, window.location.origin);
  const { path, query } = split(url.pathname + url.search);
  if (same(current, { path, query: new URLSearchParams(query.slice(1)) })) return;
  const href = HASH_ROUTES ? `#${path}${query}` : `${path}${query}`;
  if (options.replace) window.history.replaceState({}, "", href);
  else window.history.pushState({}, "", href);
  current = read();
  emit();
}

/**
 * A copy-pasteable link to a route.
 *
 * Anything the app hands to a person — a share sheet, the clipboard, a message asking them to look
 * — must be cold-openable, so it is built through here rather than from `location.pathname`.
 */
export function shareUrl(to: string): string {
  const url = new URL(to, window.location.origin);
  const { path, query } = split(url.pathname + url.search);
  if (HASH_ROUTES) return `${window.location.origin}${window.location.pathname}#${path}${query}`;
  return `${url.origin}${path}${query}`;
}

function onHistoryChange(): void {
  const next = read();
  if (same(next, current)) return;
  current = next;
  emit();
}

// Fragment-only moves reach us as `hashchange` when a person edits the address bar; `pushState`
// moves reach us as `popstate` on back/forward. Both are deduped through `same`.
window.addEventListener("popstate", onHistoryChange);
window.addEventListener("hashchange", onHistoryChange);

export function useRoute(): RouteState {
  const [route, setRoute] = useState(current);
  useEffect(() => {
    const listener = (next: RouteState) => setRoute(next);
    listeners.add(listener);
    // A route pushed while this component was unmounted must still be seen.
    if (route !== current) setRoute(current);
    return () => {
      listeners.delete(listener);
    };
  }, [route]);
  return route;
}

/** Splits `/events/:id` style patterns into a matcher. */
function matchPattern(pattern: string, path: string): Record<string, string> | null {
  const p = pattern.split("/").filter(Boolean);
  const s = path.split("/").filter(Boolean);
  if (pattern === "/") return s.length === 0 ? {} : null;
  if (p.length !== s.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < p.length; i += 1) {
    const seg = p[i];
    if (seg.startsWith(":")) {
      const value = decodeURIComponent(s[i]);
      if (!value) return null;
      params[seg.slice(1)] = value;
    } else if (seg !== s[i]) {
      return null;
    }
  }
  return params;
}

export interface RouteDefinition {
  pattern: string;
  render: (params: Record<string, string>, query: URLSearchParams) => ReactNode;
}

/** The address a real anchor should carry, so copy-link and middle-click get the same route. */
function anchorHref(to: string): string {
  const url = new URL(to, window.location.origin);
  if (url.origin !== window.location.origin) return to;
  const { path, query } = split(url.pathname + url.search);
  return HASH_ROUTES ? `#${path}${query}` : `${path}${query}`;
}

/** Anchor that stays inside the app; modifiers and new-window intent are left alone. */
export function Link({
  to,
  children,
  className,
  onNavigate,
  ...rest
}: {
  to: string;
  children: ReactNode;
  className?: string;
  onNavigate?: () => void;
} & Omit<React.AnchorHTMLAttributes<HTMLAnchorElement>, "href">) {
  const onClick = useCallback(
    (event: React.MouseEvent<HTMLAnchorElement>) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const url = new URL(to, window.location.origin);
      if (url.origin !== window.location.origin) return;
      event.preventDefault();
      onNavigate?.();
      navigate(url.pathname + url.search);
    },
    [to, onNavigate],
  );
  return (
    <a href={anchorHref(to)} className={className} onClick={onClick} {...rest}>
      {children}
    </a>
  );
}

export function Router({ routes, notFound }: { routes: RouteDefinition[]; notFound: () => ReactNode }) {
  const route = useRoute();
  const previous = useRef("");

  const match = useMemo(() => {
    for (const definition of routes) {
      const params = matchPattern(definition.pattern, route.path);
      if (params) return { definition, params };
    }
    return null;
  }, [route.path, routes]);

  // Announce the page change to assistive tech and start keyboard focus there.
  useEffect(() => {
    const key = route.path;
    if (previous.current === key) return;
    previous.current = key;
    if (window.scrollY > 0) window.scrollTo({ top: 0, behavior: "instant" as ScrollBehavior });
    const heading = document.querySelector<HTMLElement>("#main h1, #main [data-page-heading]");
    if (heading && !heading.hasAttribute("tabindex")) {
      heading.setAttribute("tabindex", "-1");
      heading.focus({ preventScroll: true });
    }
  }, [route.path]);

  return <>{match ? match.definition.render(match.params, route.query) : notFound()}</>;
}

/** Read a named query parameter from the active route. */
export function useQueryParam(name: string): string | null {
  const route = useRoute();
  return route.query.get(name);
}
