import { useEffect, useState } from "react";
import { BadgeCheck, CalendarDays, LogOut, MapPin, Radio, Route as RouteIcon, Settings, ShieldCheck, Trophy } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Avatar, EventCard, Field, LevelMeter, SectionHead, SportChip, StatTile, WarningNote } from "@/components/pieces";
import { EmptyState, PageError, PageLoading } from "@/components/shell";
import { apiDiagnostics, describeError, type Diagnostics } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { endpoints } from "@/lib/endpoints";
import { SPORT_LABEL, formatDistance, levelProgress } from "@/lib/format";
import { clearCachedLocation, useAsync } from "@/lib/hooks";
import { navigate, useQueryParam, useRoute } from "@/lib/router";
import { cn } from "@/lib/utils";
import type { LivePrivacy, Profile, Units } from "@/lib/types";

type Experience = Profile["experience"];

/**
 * Profile: the record a rider has built (points, badges, history) plus the two
 * settings that change other people's experience — units and live privacy. Both
 * are labelled with their consequence, because "live_privacy: organizers" is
 * meaningless until you read who that hides you from.
 */

const SCOPES = ["upcoming", "past", "hosting"] as const;
type Scope = (typeof SCOPES)[number];

export default function MePage() {
  const auth = useAuth();
  const route = useRoute();
  const [scope, setScope] = useState<Scope>(pickScope(route.query.get("tab")));
  const [diag, setDiag] = useState<Diagnostics | null>(null);

  useEffect(() => {
    apiDiagnostics()
      .then(setDiag)
      .catch(() => setDiag(null));
  }, []);

  const events = useAsync(() => endpoints.me.events(scope), [scope, auth.me?.user.id]);
  const badges = useAsync(() => endpoints.badges(), []);
  const rides = useAsync(() => endpoints.activities.list(60), [auth.me?.user.id]);

  if (auth.status === "loading") return <PageLoading label="Loading profile" />;
  if (!auth.me) return <PageError title="Your profile could not load" message="Your session ended. Sign in again." onRetry={auth.refresh} />;

  const { profile, stats, user } = auth.me;
  const progress = levelProgress(stats.points);
  const earned = new Set(stats.badges ?? []);
  const catalogue = badges.data ?? [];

  // Rides are counted here rather than taken from `stats`, because the profile figures are what the
  // club recorded at events. A journey measured alone is a different fact and is labelled as one.
  const rideList = rides.data ?? [];
  const recordingRide = rideList.find((activity) => activity.status === "recording") ?? null;
  const ridesDone = rideList.filter((activity) => activity.status === "completed");
  const rideDistance = ridesDone.reduce((total, activity) => total + Number(activity.distance_km ?? 0), 0);

  async function signOut() {
    try {
      await auth.signout();
      clearCachedLocation();
      toast.success("Signed out on this device");
      navigate("/");
    } catch (cause) {
      toast.error(describeError(cause));
    }
  }

  return (
    <div className="flex flex-col gap-6">
      {/* The member's own bib: name, sport, and how far the showing-up has got them. */}
      <header className="cb-hero cb-hero-bib">
        <span className="cb-hero-sweep" data-sweep aria-hidden="true" />
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-3">
          <Avatar name={profile.display_name} seed={user.id} size="lg" />
          <div className="min-w-0">
            <h1 className="cb-hero-title text-[calc(1.55rem*var(--site-type))]" data-page-heading>
              {profile.display_name}
            </h1>
            <p className="cb-hero-sub mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="inline-flex items-center gap-1.5">
                <MapPin className="size-4" aria-hidden="true" />
                {profile.home_city || "No city set"}
              </span>
              <SportChip sport={profile.sport} />
              <span className="cb-num">{user.email}</span>
            </p>
          </div>
        </div>
        {profile.bio && <p className="cb-hero-sub max-w-[60ch] text-[15px]">{profile.bio}</p>}
        <div className="w-full max-w-[280px]">
          <LevelMeter points={stats.points} level={stats.level} percent={progress.percent} />
          <p className="cb-num mt-1 text-xs text-[var(--cb-chalk)]">
            {progress.next - stats.points} points to level {progress.level + 1}
          </p>
        </div>
      </header>

      <section className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6" aria-label="Your numbers">
        <StatTile label="Attended" value={String(stats.events_attended)} icon={Trophy} />
        <StatTile label="Hosted" value={String(stats.events_hosted)} icon={CalendarDays} />
        <StatTile label="Clubs" value={String(stats.groups_joined)} />
        <StatTile label="Distance" value={formatDistance(stats.distance_km, profile.units)} />
        <StatTile label="Streak" value={`${stats.streak_days}d`} hint="days in a row" />
        <StatTile label="Badges" value={`${earned.size}/${catalogue.length || "—"}`} icon={BadgeCheck} />
      </section>

      <section aria-labelledby="rides-head">
        <SectionHead id="rides-head" title="Your rides" hint="Journeys you measured yourself, kept apart from the events you attended." />
        <div className="cb-card flex flex-wrap items-center gap-3 p-4">
          <span className="min-w-0 flex-1">
            <span className="cb-num block text-[15px] font-bold">
              {rides.error ? "Your rides did not load" : `${ridesDone.length} recorded · ${formatDistance(rideDistance, profile.units)}`}
            </span>
            <span className="block text-xs text-muted-foreground">
              {recordingRide
                ? "A ride is recording right now, and it keeps going while this page is closed."
                : "Every ride keeps its own track and downloads as a GPX file. Private until you open it."}
            </span>
          </span>
          <Button variant="outline" className="cb-hit" onClick={() => navigate(recordingRide ? `/activities/${recordingRide.id}` : "/activities")}>
            <RouteIcon className="size-4" aria-hidden="true" />
            {recordingRide ? "Open the recording" : "Open your rides"}
          </Button>
        </div>
      </section>

      <section aria-labelledby="history-head">
        <SectionHead id="history-head" title="Your events" hint="Everything you RSVPd to or hosted, kept as a record." />
        <div className="cb-seg mb-3" role="group" aria-label="Event scope">
          {SCOPES.map((item) => (
            <button key={item} type="button" className={cn("cb-seg-item", scope === item && "cb-seg-active")} aria-pressed={scope === item} onClick={() => setScope(item)}>
              {item === "upcoming" ? "Upcoming" : item === "past" ? "Attended & past" : "Hosting"}
            </button>
          ))}
        </div>
        {events.error ? (
          <PageError message={events.error} onRetry={events.reload} />
        ) : events.loading ? (
          <div className="flex flex-col gap-3">
            <div className="cb-skeleton h-28 w-full" />
            <div className="cb-skeleton h-28 w-full" />
          </div>
        ) : (events.data ?? []).length === 0 ? (
          <EmptyState
            title={scope === "hosting" ? "You have not hosted anything yet" : scope === "past" ? "No finished events yet" : "Nothing on your calendar"}
            body={
              scope === "hosting"
                ? "Hosting earns extra points per attendee — a club ride is the easiest way to start."
                : scope === "past"
                  ? "Check in on a ride and it lands here with its distance and your trail."
                  : "Discover a ride near you, or post one yourself."
            }
            action={
              <Button className="cb-hit" onClick={() => navigate(scope === "hosting" ? "/events/new" : "/discover")}>
                {scope === "hosting" ? "Create an event" : "Find a ride"}
              </Button>
            }
          />
        ) : (
          <div className="flex flex-col gap-3" data-rise>
            {(events.data ?? []).map((event) => (
              <EventCard key={event.id} event={event} units={profile.units} showDistance={scope !== "past"} compact={scope === "past"} />
            ))}
          </div>
        )}
      </section>

      {catalogue.length > 0 && (
        <section aria-labelledby="badges-head">
          <SectionHead id="badges-head" title="Badges" hint="Awarded by the server when the underlying record qualifies — they cannot be given out by hand." />
          <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {catalogue.map((badge) => {
              const have = earned.has(badge.key);
              return (
                <li key={badge.key} className={cn("cb-card flex items-start gap-3 p-3", !have && "opacity-60")}>
                  <span
                    className="grid size-9 shrink-0 place-items-center rounded-[10px] text-base"
                    style={{ background: have ? "var(--site-accent)" : "color-mix(in oklab, var(--site-fg) 8%, transparent)" }}
                    aria-hidden="true"
                  >
                    {badge.icon || "★"}
                  </span>
                  <span className="min-w-0">
                    <span className="block text-sm font-bold">{badge.title}</span>
                    <span className="block text-xs text-muted-foreground">{badge.description}</span>
                    {have && <span className="cb-label mt-1 block text-[var(--site-fg)]">earned</span>}
                  </span>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      <ProfileSettings
        displayName={profile.display_name}
        units={profile.units}
        sport={profile.sport}
        homeCity={profile.home_city}
        experience={profile.experience}
        livePrivacy={profile.live_privacy}
        paceLabel={profile.pace_label}
        bio={profile.bio}
        onSaved={() => void auth.refresh()}
      />

      <section className="cb-card flex flex-col gap-3 p-4" aria-label="Account">
        <span className="cb-label flex items-center gap-2">
          <Settings className="size-4" aria-hidden="true" />
          Session
        </span>
        <p className="cb-num text-xs text-muted-foreground">
          {diag
            ? `API runtime: ${diag.runtime} · cookie channel: ${diag.sees_cookie ? "seen" : "not seen"} · header channel: ${diag.sees_session_header ? "seen" : "not seen"}`
            : "Checking the API channel…"}
        </p>
        <p className="text-sm text-muted-foreground">
          {diag && diag.runtime !== "edge"
            ? "This build is talking to a local fixture server with sample clubs, events and positions."
            : "Signed in with a Cyclebook account. Your password is stored only as a salted hash."}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" className="cb-hit" onClick={signOut}>
            <LogOut className="size-4" aria-hidden="true" />
            Sign out
          </Button>
          <Button variant="outline" className="cb-hit" onClick={() => navigate("/leaderboard")}>
            <Trophy className="size-4" aria-hidden="true" />
            Leaderboards
          </Button>
        </div>
      </section>
    </div>
  );
}

function ProfileSettings({
  displayName,
  units,
  sport,
  homeCity,
  experience,
  livePrivacy,
  paceLabel,
  bio,
  onSaved,
}: {
  displayName: string;
  units: Units;
  sport: Profile["sport"];
  homeCity: string;
  experience: Experience;
  livePrivacy: LivePrivacy;
  paceLabel: string;
  bio: string;
  onSaved: () => void;
}) {
  const auth = useAuth();
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState({ displayName, units, sport, homeCity, experience, livePrivacy, paceLabel, bio });

  async function save() {
    setBusy(true);
    try {
      await auth.patchProfile({
        display_name: draft.displayName.trim() || displayName,
        units: draft.units,
        sport: draft.sport,
        home_city: draft.homeCity.trim(),
        experience: draft.experience,
        live_privacy: draft.livePrivacy,
        pace_label: draft.paceLabel.trim(),
        bio: draft.bio.trim(),
      });
      toast.success("Profile saved");
      onSaved();
    } catch (cause) {
      toast.error(describeError(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="cb-card flex flex-col gap-4 p-4" aria-labelledby="settings-head">
      <div>
        <h2 id="settings-head" className="text-[17px] font-bold tracking-[-0.02em]">
          Your details
        </h2>
        <p className="mt-0.5 text-sm text-muted-foreground">These are what other riders see, apart from your email.</p>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Display name" htmlFor="display_name" hint="Shown on RSVP lists, the boards and the live map.">
          <Input id="display_name" className="cb-hit" maxLength={80} value={draft.displayName} onChange={(e) => setDraft({ ...draft, displayName: e.target.value })} />
        </Field>
        <Field label="Home city" htmlFor="home_city">
          <Input id="home_city" className="cb-hit" value={draft.homeCity} maxLength={80} onChange={(e) => setDraft({ ...draft, homeCity: e.target.value })} />
        </Field>
        <Field label="Main sport" htmlFor="my_sport">
          <span className="cb-select-wrap">
            <select id="my_sport" className="cb-select" value={draft.sport} onChange={(e) => setDraft({ ...draft, sport: e.target.value as Profile["sport"] })}>
              {(["cycling", "running", "other"] as const).map((item) => (
                <option key={item} value={item}>
                  {SPORT_LABEL[item]}
                </option>
              ))}
            </select>
          </span>
        </Field>
        <Field label="Distance units" htmlFor="my_units" hint="Changes every distance in the app, including the boards.">
          <span className="cb-select-wrap">
            <select id="my_units" className="cb-select" value={draft.units} onChange={(e) => setDraft({ ...draft, units: e.target.value as Units })}>
              <option value="km">Kilometres</option>
              <option value="mi">Miles</option>
            </select>
          </span>
        </Field>
        <Field label="Experience" htmlFor="my_experience">
          <span className="cb-select-wrap">
            <select id="my_experience" className="cb-select" value={draft.experience} onChange={(e) => setDraft({ ...draft, experience: e.target.value as Experience })}>
              <option value="new">New to this</option>
              <option value="regular">Regular</option>
              <option value="experienced">Experienced</option>
            </select>
          </span>
        </Field>
        <Field label="Usual pace" htmlFor="pace_label" hint="“28–31 km/h”, “6:00/km conversational”.">
          <Input id="pace_label" className="cb-hit" maxLength={40} value={draft.paceLabel} onChange={(e) => setDraft({ ...draft, paceLabel: e.target.value })} />
        </Field>
      </div>

      <Field label="About you" htmlFor="bio" counter={`${draft.bio.length}/400`}>
        <Textarea id="bio" rows={3} className="text-[15px]" maxLength={400} value={draft.bio} onChange={(e) => setDraft({ ...draft, bio: e.target.value })} />
      </Field>

      <div>
        <span className="cb-label flex items-center gap-2">
          <Radio className="size-4" aria-hidden="true" />
          Who can see my live position during a ride
        </span>
        <ul className="mt-2 flex flex-col gap-2">
          {(
            [
              { id: "group", title: "Everyone on that ride", body: "The default. People who RSVP’d going or maybe, plus club members and organisers." },
              { id: "organizers", title: "Only the organisers", body: "Your club’s organisers can follow you; other riders see that you are sharing, not where." },
              { id: "off", title: "Nobody — stop sharing", body: "The share switch is blocked on every live page. Your last position stays with the organiser for safety." },
            ] as Array<{ id: LivePrivacy; title: string; body: string }>
          ).map((option) => (
            <li key={option.id}>
              <label
                className={cn(
                  "cb-row cb-card cursor-pointer gap-3",
                  draft.livePrivacy === option.id && "border-[color-mix(in_oklab,var(--site-accent)_60%,var(--site-border))] bg-[color-mix(in_oklab,var(--site-accent)_10%,var(--site-surface))]",
                )}
              >
                <input
                  type="radio"
                  name="live_privacy"
                  className="size-4 accent-[var(--site-accent)]"
                  value={option.id}
                  checked={draft.livePrivacy === option.id}
                  onChange={() => setDraft({ ...draft, livePrivacy: option.id })}
                />
                <span className="min-w-0">
                  <span className="block text-sm font-bold">{option.title}</span>
                  <span className="block text-xs text-muted-foreground">{option.body}</span>
                </span>
              </label>
            </li>
          ))}
        </ul>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button className={cn("cb-hit", "bg-[var(--site-accent)] text-[var(--site-on-accent)]")} disabled={busy} onClick={save}>
          {busy ? "Saving…" : "Save details"}
        </Button>
        <Button variant="outline" className="cb-hit" onClick={() => setDraft({ displayName, units, sport, homeCity, experience, livePrivacy, paceLabel, bio })}>
          Reset
        </Button>
      </div>

      <WarningNote tone="info">
        <ShieldCheck className="size-4 shrink-0" aria-hidden="true" />
        <span>Location is only read while you allow it, and only sent when a live page is open with sharing on. Clearing it is one tap away.</span>
      </WarningNote>
    </section>
  );
}

function pickScope(value: string | null): Scope {
  return value && (SCOPES as readonly string[]).includes(value) ? (value as Scope) : "upcoming";
}
