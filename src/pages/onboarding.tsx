import { useState } from "react";
import { ArrowRight, Check, Compass, MapPin, Radio, Users } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, SectionHead, SportChip, WarningNote } from "@/components/pieces";
import { PageLoading } from "@/components/shell";
import { describeError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { SPORT_LABEL } from "@/lib/format";
import { useGeo, writeCachedLocation } from "@/lib/hooks";
import { navigate, useQueryParam } from "@/lib/router";
import { cn } from "@/lib/utils";
import type { LivePrivacy, Profile, Units } from "@/lib/types";

/**
 * Only reachable when the account has not been completed yet (a demo or legacy
 * sign-in). It captures the same personal details signup asks for, plus the one
 * decision that affects other riders: who may follow a position.
 */

const PRIVACY: Array<{ id: LivePrivacy; title: string; body: string }> = [
  { id: "group", title: "Everyone on the ride", body: "Recommended. RSVP’d attendees and your club organisers can see you while a ride is live." },
  { id: "organizers", title: "Only organisers", body: "Other riders see that you are sharing, but not where you are." },
  { id: "off", title: "Nobody", body: "Sharing is blocked. Your last position stays with the organiser for safety." },
];

export default function OnboardingPage() {
  const auth = useAuth();
  const geo = useGeo();
  const next = useQueryParam("next") || "/";
  const profile = auth.me?.profile;

  const [displayName, setDisplayName] = useState(profile?.display_name ?? "");
  const [city, setCity] = useState(profile?.home_city ?? "");
  const [sport, setSport] = useState<Profile["sport"]>(profile?.sport ?? "cycling");
  const [units, setUnits] = useState<Units>(profile?.units ?? "km");
  const [experience, setExperience] = useState<Profile["experience"]>(profile?.experience ?? "regular");
  const [livePrivacy, setLivePrivacy] = useState<LivePrivacy>(profile?.live_privacy ?? "group");
  const [busy, setBusy] = useState(false);

  if (!profile) return <PageLoading label="Setting up your profile" />;

  const finish = async () => {
    setBusy(true);
    try {
      await auth.patchProfile({
        display_name: displayName.trim() || profile.display_name,
        home_city: city.trim(),
        sport,
        units,
        experience,
        live_privacy: livePrivacy,
        onboarded: true,
      });
      toast.success("You are all set");
      navigate(next, { replace: true });
    } catch (cause) {
      toast.error(describeError(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto flex max-w-[760px] flex-col gap-6">
      <header>
        <span className="cb-label">Step 2 of 2 · your account</span>
        <h1 className="mt-1 cb-display" data-page-heading>
          Who are you to the people riding with you?
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Your name, city and sport appear on RSVP lists and the live map. Everything here stays editable from your profile.
        </p>
      </header>

      <section className="cb-card flex flex-col gap-4 p-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Riding name" htmlFor="name" hint="A name people can recognise at a café stop.">
            <Input id="name" className="cb-hit" maxLength={80} value={displayName} onChange={(event) => setDisplayName(event.target.value)} />
          </Field>
          <Field label="Home city" htmlFor="city" hint="Sorts “near you” on your home feed.">
            <Input id="city" className="cb-hit" maxLength={80} value={city} onChange={(event) => setCity(event.target.value)} placeholder="Bengaluru" />
          </Field>
          <Field label="Main sport" htmlFor="sport">
            <span className="cb-select-wrap">
              <select id="sport" className="cb-select" value={sport} onChange={(event) => setSport(event.target.value as Profile["sport"])}>
                {(["cycling", "running", "other"] as const).map((item) => (
                  <option key={item} value={item}>
                    {SPORT_LABEL[item]}
                  </option>
                ))}
              </select>
            </span>
          </Field>
          <Field label="Units" htmlFor="units">
            <span className="cb-select-wrap">
              <select id="units" className="cb-select" value={units} onChange={(event) => setUnits(event.target.value as Units)}>
                <option value="km">Kilometres</option>
                <option value="mi">Miles</option>
              </select>
            </span>
          </Field>
          <Field label="Experience" htmlFor="experience" hint="Clubs use this to suggest the right group.">
            <span className="cb-select-wrap">
              <select id="experience" className="cb-select" value={experience} onChange={(event) => setExperience(event.target.value as Profile["experience"])}>
                <option value="new">New to this</option>
                <option value="regular">Regular</option>
                <option value="experienced">Experienced</option>
              </select>
            </span>
          </Field>
          <div className="flex items-end gap-2">
            <SportChip sport={sport} />
            <span className="cb-num text-sm text-muted-foreground">{city || "no city yet"}</span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            className="cb-hit"
            disabled={geo.status === "requesting" || geo.status === "unsupported"}
            onClick={async () => {
              const point = await geo.request();
              if (point) {
                writeCachedLocation(point);
                toast.success("Location saved for “near you”", { description: `${point.lat.toFixed(4)}, ${point.lng.toFixed(4)}` });
              } else toast.error("No position from your device. You can still set a city above.");
            }}
          >
            <MapPin className="size-4" aria-hidden="true" />
            {geo.status === "requesting" ? "Getting position…" : "Use my current location"}
          </Button>
          <span className="text-xs text-muted-foreground">Optional. Only used to sort events by distance to you.</span>
        </div>
      </section>

      <section className="cb-card flex flex-col gap-3 p-4">
        <SectionHead
          title="Live position default"
          hint="You can turn sharing on or off per ride, from the ride page. This is what happens by default."
          action={null}
        />
        <ul className="flex flex-col gap-2">
          {PRIVACY.map((option) => (
            <li key={option.id}>
              <label
                className={cn(
                  "cb-row cb-card cursor-pointer gap-3",
                  livePrivacy === option.id && "border-[color-mix(in_oklab,var(--site-accent)_60%,var(--site-border))] bg-[color-mix(in_oklab,var(--site-accent)_10%,var(--site-surface))]",
                )}
              >
                <input type="radio" name="live_privacy" className="size-4 accent-[var(--site-accent)]" value={option.id} checked={livePrivacy === option.id} onChange={() => setLivePrivacy(option.id)} />
                <span className="min-w-0">
                  <span className="flex items-center gap-2 text-sm font-bold">
                    <Radio className="size-4 text-muted-foreground" aria-hidden="true" />
                    {option.title}
                  </span>
                  <span className="block text-xs text-muted-foreground">{option.body}</span>
                </span>
              </label>
            </li>
          ))}
        </ul>
      </section>

      <div className="flex flex-wrap items-center gap-2">
        <Button className="cb-hit bg-[var(--site-accent)] text-[var(--site-on-accent)]" disabled={busy} onClick={finish}>
          {busy ? "Saving…" : "Finish setup"}
          {!busy && <Check className="size-4" aria-hidden="true" />}
        </Button>
        <Button variant="ghost" className="cb-hit" onClick={finish}>
          Skip for now
        </Button>
      </div>

      <WarningNote tone="info">
        Next: find a club, or post your own ride. Both take under a minute.
      </WarningNote>

      <div className="flex flex-wrap gap-2">
        <Button variant="outline" className="cb-hit" onClick={() => navigate("/groups")}>
          <Users className="size-4" aria-hidden="true" />
          Browse clubs
        </Button>
        <Button variant="outline" className="cb-hit" onClick={() => navigate("/discover")}>
          <Compass className="size-4" aria-hidden="true" />
          Find a ride
          <ArrowRight className="size-4" aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}
