import { lazy, Suspense } from "react";
import { Compass, Plus } from "lucide-react";
import { Toaster } from "sonner";
import { AppShell, PageLoading, RequireAuth } from "@/components/shell";
import { AuthProvider, useAuth } from "@/lib/auth";
import { Button } from "@/components/ui/button";
import { Link, Router, navigate, type RouteDefinition } from "@/lib/router";

/**
 * Route table. Order is load-bearing because the matcher is first-wins on
 * literal-vs-param siblings (`/events/new` before `/events/:id`, `/groups/new`
 * before `/groups/:id`).
 *
 * Browsing is deliberately open: an event, club or board must be readable before
 * someone decides whether it is worth making an account for. Everything that
 * writes — RSVP, posting, sharing a position — sits behind RequireAuth, which
 * sends the visitor to /auth with ?next= so they land back where they were.
 *
 * Pages are separate chunks because this app is opened on a phone at a meeting
 * point: the landing route should not drag Leaflet, the event form and the club
 * chat down the same connection.
 */

const AuthPage = lazy(() => import("./pages/auth"));
const ActivitiesPage = lazy(() => import("./pages/activities"));
const ActivityPage = lazy(() => import("./pages/activity"));
const DiscoverPage = lazy(() => import("./pages/discover"));
const EventFormPage = lazy(() => import("./pages/event-new"));
const EventPage = lazy(() => import("./pages/event"));
const GroupNewPage = lazy(() => import("./pages/group-new"));
const GroupPage = lazy(() => import("./pages/group"));
const GroupsPage = lazy(() => import("./pages/groups"));
const HomePage = lazy(() => import("./pages/home"));
const LeaderboardPage = lazy(() => import("./pages/leaderboard"));
const LivePage = lazy(() => import("./pages/live"));
const MePage = lazy(() => import("./pages/me"));
const OnboardingPage = lazy(() => import("./pages/onboarding"));

/**
 * Route table. Order is load-bearing because the matcher is first-wins on
 * literal-vs-param siblings (`/events/new` before `/events/:id`, `/groups/new`
 * before `/groups/:id`).
 *
 * Browsing is deliberately open: an event, club or board must be readable before
 * someone decides whether it is worth making an account for. Everything that
 * writes — RSVP, posting, sharing a position — sits behind RequireAuth, which
 * sends the visitor to /auth with ?next= so they land back where they were.
 */

const routes: RouteDefinition[] = [
  { pattern: "/", render: () => <HomePage /> },
  { pattern: "/auth", render: () => <AuthPage /> },
  // The list is a rider's own rides, so it needs a session; a single ride does not, because a ride
  // its owner opened to anyone must open from a pasted link without asking for an account first.
  { pattern: "/activities", render: () => <RequireAuth><ActivitiesPage /></RequireAuth> },
  { pattern: "/activities/:id", render: (params) => <ActivityPage id={params.id} /> },
  { pattern: "/discover", render: () => <DiscoverPage /> },
  { pattern: "/groups", render: () => <GroupsPage /> },
  { pattern: "/groups/new", render: () => <RequireAuth><GroupNewPage /></RequireAuth> },
  { pattern: "/groups/:id", render: (params) => <GroupPage id={params.id} /> },
  { pattern: "/events/new", render: () => <RequireAuth><EventFormPage /></RequireAuth> },
  { pattern: "/events/:id/edit", render: (params) => <RequireAuth><EventFormPage eventId={params.id} /></RequireAuth> },
  { pattern: "/events/:id/live", render: (params) => <RequireAuth><LivePage id={params.id} /></RequireAuth> },
  { pattern: "/events/:id", render: (params) => <EventPage id={params.id} /> },
  { pattern: "/leaderboard", render: () => <LeaderboardPage /> },
  { pattern: "/me", render: () => <RequireAuth><MePage /></RequireAuth> },
  { pattern: "/onboarding", render: () => <RequireAuth><OnboardingPage /></RequireAuth> },
];

function NotFound() {
  const auth = useAuth();
  return (
    <div className="mx-auto flex max-w-[560px] flex-col items-start gap-3">
      <span className="cb-label">Page not found</span>
      <h1 className="cb-display" data-page-heading>
        There is no ride at this address
      </h1>
      <p className="text-sm text-muted-foreground">
        The link may be from an event that was cancelled or deleted. Check the calendar instead, or find something happening near you.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" className="cb-hit" onClick={() => navigate("/discover")}>
          <Compass className="size-4" aria-hidden="true" />
          Find a ride
        </Button>
        {auth.status === "signed-in" && (
          <Button className="cb-hit bg-[var(--site-accent)] text-[var(--site-on-accent)]" onClick={() => navigate("/events/new")}>
            <Plus className="size-4" aria-hidden="true" />
            Post an event
          </Button>
        )}
        <Link to="/" className="cb-hit inline-flex items-center rounded-[var(--site-radius)] px-2 text-sm font-semibold underline">
          Back to your feed
        </Link>
      </div>
    </div>
  );
}

export default function App() {
  return (
    <AuthProvider>
      <AppShell>
        <Suspense fallback={<PageLoading label="Loading page" />}>
          <Router routes={routes} notFound={() => <NotFound />} />
        </Suspense>
      </AppShell>
      <Toaster
        position="bottom-center"
        gap={10}
        closeButton
        mobileOffset={{ bottom: "calc(70px + env(safe-area-inset-bottom, 0px))" }}
        offset={{ bottom: 22 }}
        toastOptions={{
          style: {
            background: "var(--site-surface)",
            color: "var(--site-fg)",
            border: "1px solid var(--site-border)",
            borderRadius: "var(--site-radius)",
            fontSize: "calc(0.95rem * var(--site-type))",
          },
        }}
      />
    </AuthProvider>
  );
}
