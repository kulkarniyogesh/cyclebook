import { useEffect, useState, type ReactNode } from "react";
import {
  BarChart3,
  CalendarPlus,
  Compass,
  Home,
  Radio,
  User,
  Users,
} from "lucide-react";
import { Link, navigate, useRoute } from "@/lib/router";
import { useAuth } from "@/lib/auth";
import { apiDiagnostics } from "@/lib/api";
import { useOnline } from "@/lib/hooks";
import { mountPageReveal, useTapPop } from "@/lib/motion";
import { cn } from "@/lib/utils";
import { Avatar } from "./pieces";

/**
 * Application chrome: landmarks, navigation and the two banners that tell the
 * truth about the data on screen.
 *
 * Mobile gets a bottom bar because every primary action is reachable with a
 * thumb while the page is being read one-handed; desktop gets a sidebar. The
 * banner states ("offline", "demo data") are never hidden, because a rider who
 * acts on stale or sample data is the failure mode this app cannot have.
 *
 * The shell is also where page motion is installed (`mountPageReveal` on `#main`), because it is
 * the one component that outlives every route and therefore sees markup arrive whenever a lazy
 * chunk or a pending request resolves.
 */

interface NavItem {
  to: string;
  label: string;
  icon: typeof Home;
  match?: (path: string) => boolean;
}

const NAV: NavItem[] = [
  { to: "/", label: "Home", icon: Home, match: (path) => path === "/" },
  { to: "/discover", label: "Discover", icon: Compass, match: (path) => path.startsWith("/discover") },
  { to: "/groups", label: "Clubs", icon: Users, match: (path) => path.startsWith("/groups") },
  { to: "/leaderboard", label: "Boards", icon: BarChart3, match: (path) => path.startsWith("/leaderboard") },
  // Recorded rides group under the profile instead of taking a sixth tab. The bottom bar stays at the
  // five sections a thumb can choose between at a meeting point, and a ride is read from the profile
  // or from a pasted link — it is a record, not a place to browse.
  { to: "/me", label: "Profile", icon: User, match: (path) => path.startsWith("/me") || path.startsWith("/onboarding") || path.startsWith("/activities") },
];

export function AppShell({ children }: { children: ReactNode }) {
  const auth = useAuth();
  const route = useRoute();
  const online = useOnline();
  const [demo, setDemo] = useState(false);
  const [installable, setInstallable] = useState(false);

  useEffect(() => {
    let cancelled = false;
    apiDiagnostics()
      .then((result) => {
        if (!cancelled) setDemo(result.runtime !== "edge");
      })
      .catch(() => {
        /* A failed probe says nothing about the data; stay quiet. */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const capture = (event: Event) => {
      event.preventDefault();
      setInstallable(true);
    };
    window.addEventListener("beforeinstallprompt", capture);
    return () => window.removeEventListener("beforeinstallprompt", capture);
  }, []);

  const signedIn = auth.status === "signed-in";

  /* One effect for the whole app: reveal the page body as its blocks land. */
  useEffect(() => mountPageReveal(document.getElementById("main")), []);

  const activeKey = NAV.find((item) => item.match?.(route.path))?.to ?? route.path;
  useTapPop(activeKey, '.cb-navbtn[aria-current="page"] svg, .cb-side-active svg');

  return (
    <div className="cb-shell min-h-dvh">
      <a href="#main" className="cb-skip">
        Skip to content
      </a>

      <header className="cb-topbar sticky top-0 z-30 border-b border-[var(--site-border)] bg-[color-mix(in_srgb,var(--site-surface)_92%,transparent)] backdrop-blur-sm">
        <div className="mx-auto flex h-14 w-full max-w-[1180px] items-center gap-3 px-4">
          <Link to="/" className="cb-hit flex items-center gap-2 rounded-md" aria-label="Cyclebook home">
            <span className="cb-mark grid size-8 place-items-center rounded-[7px] bg-[var(--site-accent)] text-[var(--site-on-accent)]" aria-hidden="true">
              <Radio className="size-[18px]" strokeWidth={2.4} />
            </span>
            <span className="flex flex-col leading-none">
              <span className="text-[17px] font-extrabold tracking-[-0.045em]">Cyclebook</span>
              <span className="cb-label hidden text-[9px] sm:block">Ride &middot; Run &middot; Meet</span>
            </span>
          </Link>

          {/* No header menu on purpose: from `lg` up the sticky sidebar carries the
              five sections, and below it the bottom bar does. A third copy of the
              same list would be three landmarks to choose between. */}

          <div className="ml-auto flex items-center gap-2">
            {signedIn ? (
              <>
                {/* Icon-only below `sm`, but never absent: on a phone this was the only
                    way to post a ride from anywhere but the home page. */}
                <Link
                  to="/events/new"
                  className="cb-hit cb-cta inline-flex items-center gap-2 rounded-[var(--site-radius)] bg-[var(--site-accent)] px-2.5 text-sm font-bold text-[var(--site-on-accent)] sm:px-3"
                  aria-label="New event"
                >
                  <CalendarPlus className="size-[18px]" aria-hidden="true" />
                  <span className="hidden sm:inline">New event</span>
                </Link>
                <Link to="/me" className="cb-hit inline-flex items-center gap-2 rounded-full pl-1 pr-1" aria-label="Your profile">
                  <Avatar name={auth.me?.profile.display_name ?? "You"} seed={auth.me?.user.id ?? "you"} size="sm" />
                </Link>
              </>
            ) : (
              <Link to="/auth" className="cb-hit cb-cta inline-flex items-center gap-2 rounded-[var(--site-radius)] border border-[var(--site-border)] px-3 text-sm font-semibold">
                Sign in
              </Link>
            )}
          </div>
        </div>
      </header>

      {!online && (
        <p role="status" className="cb-banner cb-banner-warn text-sm">
          You are offline. Pages you already opened still work; anything you send waits for a connection.
        </p>
      )}
      {online && demo && (
        <p role="status" className="cb-banner cb-banner-info text-sm">
          Demo data on a local server — these clubs, events and positions are sample records, not real rides.
        </p>
      )}
      {installable && (
        <p className="cb-banner cb-banner-info text-sm">
          Cyclebook can be installed: choose &ldquo;Add to home screen&rdquo; in your browser menu to keep it one tap away on a ride.
        </p>
      )}

      <div className="mx-auto flex w-full max-w-[1180px] gap-8 px-4 pb-28 pt-6 lg:pb-10">
        <aside className="hidden w-[210px] shrink-0 lg:block" aria-label="Primary">
          <div className="sticky top-[76px] flex flex-col gap-4">
            {signedIn && (
              <Link to="/events/new" className="cb-hit cb-cta inline-flex items-center justify-center gap-2 rounded-[var(--site-radius)] bg-[var(--site-accent)] px-3 text-sm font-bold text-[var(--site-on-accent)]">
                <CalendarPlus className="size-4" aria-hidden="true" />
                New event
              </Link>
            )}
            <nav aria-label="Sections" className="flex flex-col gap-1">
              {NAV.map((item) => {
                const active = item.match?.(route.path) ?? false;
                return (
                  <Link key={item.to} to={item.to} aria-current={active ? "page" : undefined} className={cn("cb-side", active && "cb-side-active")}>
                    <item.icon className="size-[18px]" aria-hidden="true" />
                    {item.label}
                  </Link>
                );
              })}
            </nav>
            {!signedIn && (
              <p className="cb-card px-3 py-3 text-sm text-muted-foreground">
                Sign in to RSVP, join clubs and share your live position during a ride.
              </p>
            )}
          </div>
        </aside>

        <main id="main" className="min-w-0 flex-1">
          {children}
        </main>
      </div>

      <nav aria-label="Primary" className="cb-bottom-nav lg:hidden">
        {NAV.map((item) => {
          const active = item.match?.(route.path) ?? false;
          return (
            <Link
              key={item.to}
              to={item.to}
              aria-current={active ? "page" : undefined}
              className="cb-navbtn"
            >
              <span className="cb-navbtn-flag" aria-hidden="true" />
              <item.icon className="size-[21px]" aria-hidden="true" />
              <span>{item.label}</span>
            </Link>
          );
        })}
      </nav>
    </div>
  );
}

/** Full-page loading gate that never shows a signed-out flash. */
export function PageLoading({ label = "Loading" }: { label?: string }) {
  return (
    <div role="status" aria-live="polite" className="flex flex-col gap-3">
      <p className="cb-label">{label}</p>
      <div className="cb-skeleton h-24 w-full" />
      <div className="cb-skeleton h-24 w-full" />
      <div className="cb-skeleton h-24 w-full max-w-[560px]" />
    </div>
  );
}

/**
 * Error state. `title` is only for the cases where this is the whole page: the
 * router moves focus to the page heading, so a full-page error without one would
 * leave a screen-reader user on an unnamed document.
 */
export function PageError({ message, onRetry, title }: { message: string; onRetry?: () => void; title?: string }) {
  return (
    <div role="alert" className="cb-card overflow-hidden">
      {title && <h1 className="cb-display px-4 pt-4 text-[22px]" data-page-heading>{title}</h1>}
      <div className="cb-banner cb-banner-danger text-sm">Something did not load</div>
      <p className="px-4 py-3 text-sm">{message}</p>
      {onRetry && (
        <div className="px-4 pb-4">
          <button type="button" onClick={onRetry} className="cb-hit inline-flex items-center rounded-[var(--site-radius)] border border-[var(--site-border)] px-3 text-sm font-semibold">
            Try again
          </button>
        </div>
      )}
    </div>
  );
}

export function EmptyState({ title, body, action }: { title: string; body: string; action?: ReactNode }) {
  return (
    <div className="cb-card flex flex-col items-start gap-2 px-4 py-5">
      <h2 className="text-base font-bold">{title}</h2>
      <p className="text-sm text-muted-foreground">{body}</p>
      {action}
    </div>
  );
}

/** Guard used by routes that require an account. */
export function RequireAuth({ children }: { children: ReactNode }) {
  const auth = useAuth();
  const route = useRoute();
  useEffect(() => {
    if (auth.status === "signed-out") {
      navigate(`/auth?next=${encodeURIComponent(route.path)}`, { replace: true });
    }
  }, [auth.status, route.path]);
  if (auth.status === "loading") return <PageLoading label="Checking your session" />;
  if (auth.status !== "signed-in") return <PageLoading label="Taking you to sign in" />;
  return <>{children}</>;
}
