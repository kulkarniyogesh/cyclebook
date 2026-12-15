import { useEffect, useState, type FormEvent } from "react";
import { ArrowLeft, ArrowRight, Check, Crosshair, MapPin, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Field, SportChip, WarningNote } from "@/components/pieces";
import { CycleMap, type MapMarker } from "@/components/cycle-map";
import { PageLoading } from "@/components/shell";
import { ApiError, describeError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { endpoints, type EventInput } from "@/lib/endpoints";
import { formatDateInputValue, parseDateTimeInputValue, SPORT_LABEL } from "@/lib/format";
import { useAsync, useGeo } from "@/lib/hooks";
import { type PlaceResult } from "@/lib/places";
import { PlaceSuggest } from "@/components/place-suggest";
import { navigate, useQueryParam } from "@/lib/router";
import { cn } from "@/lib/utils";
import type { Difficulty, GeoPoint, Sport, Visibility } from "@/lib/types";

/**
 * Creating a ride is a form, not a wizard marathon: four steps, each one screen,
 * with the map doing the talking about where people meet. Every label states the
 * consequence of the choice, because "visibility: group" means nothing to a first
 * time organiser until you say who can see it.
 */

const STEPS = ["What", "When", "Where", "Who"] as const;
const SPORTS: Sport[] = ["cycling", "running", "other"];
const DIFFICULTIES: Difficulty[] = ["easy", "moderate", "hard"];
const VISIBILITIES: Visibility[] = ["public", "group", "invite"];
const RADII = [200, 500, 1000, 2000];

function defaultForm(): EventInput & { start_local: string; end_local: string } {
  const start = new Date();
  start.setHours(start.getHours() + (start.getHours() > 19 ? 12 : 2), 0, 0, 0);
  return {
    title: "",
    sport: "cycling",
    description: "",
    instructions: "",
    meeting_point: "",
    lat: null,
    lng: null,
    radius_m: 500,
    route_points: [],
    start_at: start.toISOString(),
    end_at: null,
    distance_km: null,
    pace_label: "",
    difficulty: "moderate",
    visibility: "public",
    capacity: null,
    group_id: null,
    start_local: formatDateInputValue(start),
    end_local: "",
  };
}

export default function EventFormPage({ eventId }: { eventId?: string }) {
  const auth = useAuth();
  const geo = useGeo();
  const presetGroup = useQueryParam("group");
  const [step, setStep] = useState(0);
  const [form, setForm] = useState(defaultForm);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [drawing, setDrawing] = useState(false);
  const [loaded, setLoaded] = useState(!eventId);
  // The edit route needs the row's current version; optimistic concurrency is
  // refused without it, so a second organiser's edit surfaces as a conflict
  // instead of silently overwriting.
  const [version, setVersion] = useState(1);
  // Place search sits beside the map because an organiser describes a meet point in words, and the
  // words only become a meet point once something on earth is attached to them. `PlaceSuggest` owns the
  // typing, the debounced asking and the recovery from an empty answer; this page owns what a chosen
  // place does to the event.
  const [placeNotice, setPlaceNotice] = useState<{ text: string } | null>(null);

  const myClubs = useAsync(() => (auth.status === "signed-in" ? endpoints.groups.mine() : Promise.resolve([])), [auth.status]);

  // Prefill from the server when editing, and honour ?group= when creating.
  useEffect(() => {
    if (!eventId) {
      if (presetGroup) setForm((current) => ({ ...current, group_id: presetGroup, visibility: "group" }));
      return;
    }
    let cancelled = false;
    void endpoints.events
      .read(eventId)
      .then((event) => {
        if (cancelled) return;
        setForm({
          title: event.title,
          sport: event.sport,
          description: event.description ?? "",
          instructions: event.instructions ?? "",
          meeting_point: event.meeting_point ?? "",
          lat: event.lat,
          lng: event.lng,
          radius_m: event.radius_m || 500,
          route_points: event.route_points ?? [],
          start_at: event.start_at,
          end_at: event.end_at,
          distance_km: event.distance_km,
          pace_label: event.pace_label ?? "",
          difficulty: event.difficulty,
          visibility: event.visibility,
          capacity: event.capacity,
          group_id: event.group_id,
          start_local: formatDateInputValue(new Date(event.start_at)),
          end_local: event.end_at ? formatDateInputValue(new Date(event.end_at)) : "",
        });
        setVersion(Number(event.version ?? 1));
        setLoaded(true);
      })
      .catch((cause) => toast.error(describeError(cause)));
    return () => {
      cancelled = true;
    };
  }, [eventId, presetGroup]);

  const clubs = myClubs.data ?? [];

  function patch<K extends keyof typeof form>(key: K, value: (typeof form)[K]) {
    setForm((current) => ({ ...current, [key]: value }));
    setFields((current) => {
      if (!current[key as string]) return current;
      const next = { ...current };
      delete next[key as string];
      return next;
    });
  }

  const center: GeoPoint = form.lat !== null && form.lng !== null ? { lat: form.lat, lng: form.lng } : (geo.point ?? { lat: 12.9716, lng: 77.5946 });

  const markers: MapMarker[] = [
    ...(form.lat !== null && form.lng !== null
      ? [{ id: "meet", lat: form.lat, lng: form.lng, kind: "meeting" as const, title: "Meeting point" }]
      : []),
    ...(geo.point ? [{ id: "me", lat: geo.point.lat, lng: geo.point.lng, kind: "self" as const, title: "You" }] : []),
  ];

  /**
   * Turn a chosen place into the meet point. The map follows `center`, so this moves the viewport too.
   *
   * The name field is only filled when the organiser has not written one yet: what people read on the
   * event card is what the group agreed to, and a geocoder's label is a guess about what a gate is
   * called. Everything about asking for places — the debounce, the cancellation, the relaxed retry when
   * the typed name is not an official one — lives in `PlaceSuggest` and `lib/places.ts`.
   */
  function pinPlace(place: PlaceResult) {
    patch("lat", +place.lat.toFixed(6));
    patch("lng", +place.lng.toFixed(6));
    if (!form.meeting_point.trim()) patch("meeting_point", place.label);
    setPlaceNotice({ text: `${place.label} is the meeting point. Tap the map again if the gate you want is a few metres off.` });
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const startAt = parseDateTimeInputValue(form.start_local);
    const endAt = form.end_local ? parseDateTimeInputValue(form.end_local) : null;
    if (!startAt) {
      setFields({ start_at: "Pick a start date and time." });
      setStep(1);
      return;
    }
    if (form.group_id && form.visibility === "group" && !clubs.some((club) => club.id === form.group_id)) {
      setFields({ group_id: "You are not a member of that club." });
      setStep(3);
      return;
    }

    const payload: EventInput = {
      title: form.title.trim(),
      sport: form.sport,
      description: form.description.trim(),
      instructions: form.instructions.trim(),
      meeting_point: form.meeting_point.trim(),
      lat: form.lat,
      lng: form.lng,
      radius_m: form.radius_m,
      route_points: form.route_points,
      start_at: startAt,
      end_at: endAt,
      distance_km: form.distance_km,
      pace_label: form.pace_label.trim(),
      difficulty: form.difficulty,
      visibility: form.group_id ? form.visibility : form.visibility === "group" ? "public" : form.visibility,
      capacity: form.capacity,
      group_id: form.group_id,
    };

    setBusy(true);
    setFields({});
    try {
      if (eventId) {
        await endpoints.events.update(eventId, { ...payload, version });
        toast.success("Event updated");
        navigate(`/events/${eventId}`);
      } else {
        const created = await endpoints.events.create(payload);
        toast.success("Your event is live on Cyclebook", { description: "Send the link to whoever you want; the club sees it too." });
        navigate(`/events/${created.id}`);
      }
    } catch (cause) {
      if (cause instanceof ApiError && Object.keys(cause.fields).length > 0) {
        setFields(cause.fields);
        setStep(guessStep(Object.keys(cause.fields)));
        toast.error("Some answers need fixing");
      } else if (cause instanceof ApiError && cause.code === "write_conflict") {
        toast.error(describeError(cause));
        setStep(0);
      } else {
        toast.error(describeError(cause));
        if (cause instanceof ApiError && cause.uncertain) {
          // The write may or may not have landed. Say so instead of inviting a
          // second submit that could publish the ride twice.
          toast.warning("We could not confirm the save. Check your events list before trying again.", { duration: 7000 });
          navigate("/me?tab=hosting");
        }
      }
    } finally {
      setBusy(false);
    }
  }

  if (!loaded) return <PageLoading label="Loading event" />;

  return (
    <form className="flex flex-col gap-6" onSubmit={submit} noValidate>
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="cb-display" data-page-heading>
            {eventId ? "Edit event" : "New event"}
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Step {step + 1} of {STEPS.length}: {STEPS[step]}. Your ride is visible to the audience you pick in the last step.
          </p>
        </div>
        <ol className="flex items-center gap-1.5" aria-label="Progress">
          {STEPS.map((label, index) => (
            <li key={label} className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setStep(index)}
                aria-current={index === step ? "step" : undefined}
                className={cn(
                  "cb-hit inline-flex items-center gap-1.5 rounded-full border px-3 text-sm font-semibold",
                  index === step ? "border-transparent bg-[var(--site-accent)] text-[var(--site-on-accent)]" : "border-[var(--site-border)]",
                  index < step && "text-[var(--site-fg)]",
                )}
              >
                {index < step ? <Check className="size-3.5" aria-hidden="true" /> : <span className="cb-num">{index + 1}</span>}
                {label}
              </button>
            </li>
          ))}
        </ol>
      </header>

      <section className="cb-card flex flex-col gap-4 p-4">
        {step === 0 && (
          <>
            <Field label="Title" htmlFor="title" error={fields.title} hint="Riders scan a list of titles. Say what it is: “Saturday 45K flat tempo loop”.">
              <Input
                id="title"
                className="cb-hit"
                value={form.title}
                maxLength={120}
                onChange={(e) => patch("title", e.target.value)}
                aria-invalid={Boolean(fields.title)}
                placeholder="Sunday 60K café ride, no drops"
                required
              />
            </Field>

            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Sport" htmlFor="sport" error={fields.sport}>
                <span className="cb-select-wrap">
                  <select id="sport" className="cb-select" value={form.sport} onChange={(e) => patch("sport", e.target.value as Sport)}>
                    {SPORTS.map((item) => (
                      <option key={item} value={item}>
                        {SPORT_LABEL[item]}
                      </option>
                    ))}
                  </select>
                </span>
              </Field>

              <Field label="Club" htmlFor="group_id" error={fields.group_id} hint={clubs.length ? "Posting as a club puts it on their page." : "Join a club first, or host it yourself."}>
                <span className="cb-select-wrap">
                  <select id="group_id" className="cb-select" value={form.group_id ?? ""} onChange={(e) => patch("group_id", e.target.value || null)}>
                    <option value="">No club — just me</option>
                    {clubs.map((club) => (
                      <option key={club.id} value={club.id}>
                        {club.name}
                      </option>
                    ))}
                  </select>
                </span>
              </Field>
            </div>

            <Field label="Description" htmlFor="description" error={fields.description} hint="Who it suits, what to bring, what happens after." counter={`${form.description.length}/4000`}>
              <Textarea id="description" rows={4} className="text-[15px]" value={form.description} maxLength={4000} onChange={(e) => patch("description", e.target.value)} />
            </Field>
          </>
        )}

        {step === 1 && (
          <>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Starts" htmlFor="start_local" error={fields.start_at}>
                <Input
                  id="start_local"
                  type="datetime-local"
                  className="cb-hit"
                  value={form.start_local}
                  onChange={(e) => patch("start_local", e.target.value)}
                  aria-invalid={Boolean(fields.start_at)}
                  required
                />
              </Field>
              <Field label="Ends (optional)" htmlFor="end_local" error={fields.end_at} hint="Used for the live tracking window.">
                <Input id="end_local" type="datetime-local" className="cb-hit" value={form.end_local} onChange={(e) => patch("end_local", e.target.value)} />
              </Field>
            </div>

            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="Length (km)" htmlFor="distance_km" hint="Feeds your stats and the pace board.">
                <Input
                  id="distance_km"
                  type="number"
                  inputMode="decimal"
                  min={0}
                  max={2000}
                  step={0.5}
                  className="cb-hit"
                  value={form.distance_km ?? ""}
                  onChange={(e) => patch("distance_km", e.target.value === "" ? null : Number(e.target.value))}
                />
              </Field>
              <Field label="Pace label" htmlFor="pace_label" hint="“28–31 km/h”, “conversational”.">
                <Input id="pace_label" className="cb-hit" maxLength={40} value={form.pace_label} onChange={(e) => patch("pace_label", e.target.value)} placeholder="no drop, 28 km/h" />
              </Field>
              <Field label="Difficulty" htmlFor="difficulty">
                <span className="cb-select-wrap">
                  <select id="difficulty" className="cb-select" value={form.difficulty} onChange={(e) => patch("difficulty", e.target.value as Difficulty)}>
                    {DIFFICULTIES.map((item) => (
                      <option key={item} value={item}>
                        {item}
                      </option>
                    ))}
                  </select>
                </span>
              </Field>
            </div>

            <p className="cb-num text-sm text-muted-foreground">
              Starts {new Date(form.start_local).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })} on your device clock — attendees see
              that in their own timezone.
            </p>
          </>
        )}

        {step === 2 && (
          <>
            <Field label="Meeting point" htmlFor="meeting_point" error={fields.meeting_point} hint="A name people can read off a screenshot: “Cubbon Park, North gate”.">
              <Input
                id="meeting_point"
                className="cb-hit"
                value={form.meeting_point}
                maxLength={160}
                onChange={(e) => patch("meeting_point", e.target.value)}
                aria-invalid={Boolean(fields.meeting_point)}
                required
              />
            </Field>

            {/* Bias toward what the map is actually showing — the pin, else the rider's own location, else
                the default view — so a relaxed answer can be ranked by distance before anyone taps anything. */}
            <PlaceSuggest near={center} onPick={pinPlace} placeholder="Search the place by name" />

            {placeNotice && (
              <p role="status" className="text-sm text-muted-foreground">
                {placeNotice.text}
              </p>
            )}

            <div className="cb-card overflow-hidden">
              <CycleMap
                className="h-[320px] w-full"
                center={center}
                zoom={form.lat !== null ? 15 : 12}
                markers={markers}
                route={form.route_points}
                onPick={(point) => {
                  if (drawing) patch("route_points", [...form.route_points, point]);
                  else {
                    patch("lat", point.lat);
                    patch("lng", point.lng);
                  }
                }}
              />
              <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border)] p-3">
                <Button
                  type="button"
                  variant={drawing ? "default" : "outline"}
                  className={cn("cb-hit", drawing && "bg-[var(--site-accent)] text-[var(--site-on-accent)]")}
                  onClick={() => setDrawing((value) => !value)}
                >
                  <Plus className="size-4" aria-hidden="true" />
                  {drawing ? "Tap map to add points" : "Draw the route"}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  className="cb-hit"
                  onClick={async () => {
                    const point = await geo.request();
                    if (point) {
                      patch("lat", point.lat);
                      patch("lng", point.lng);
                      toast.success("Meeting point set to where you are");
                    } else toast.error("No position from your device. Pick the spot on the map instead.");
                  }}
                >
                  <Crosshair className="size-4" aria-hidden="true" />
                  Meet here
                </Button>
                {form.route_points.length > 0 && (
                  <Button type="button" variant="ghost" className="cb-hit" onClick={() => patch("route_points", [])}>
                    <Trash2 className="size-4" aria-hidden="true" />
                    Clear route ({form.route_points.length})
                  </Button>
                )}
                <span className="cb-num ml-auto text-xs text-muted-foreground">
                  {form.lat !== null && form.lng !== null ? `${form.lat.toFixed(5)}, ${form.lng.toFixed(5)}` : "no pin yet"}
                </span>
              </div>
            </div>

            {fields.location && <WarningNote tone="danger">{fields.location}</WarningNote>}

            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Arrival radius" htmlFor="radius_m" hint="How close the check-in has to be.">
                <span className="cb-select-wrap">
                  <select id="radius_m" className="cb-select" value={form.radius_m} onChange={(e) => patch("radius_m", Number(e.target.value))}>
                    {RADII.map((value) => (
                      <option key={value} value={value}>
                        {value >= 1000 ? `${value / 1000} km` : `${value} m`}
                      </option>
                    ))}
                  </select>
                </span>
              </Field>
              <Field label="Written instructions" htmlFor="instructions" hint="Parking, gate codes, who to call, what happens if it rains." counter={`${form.instructions.length}/2500`}>
                <Textarea id="instructions" rows={3} className="text-[15px]" value={form.instructions} maxLength={2500} onChange={(e) => patch("instructions", e.target.value)} />
              </Field>
            </div>
          </>
        )}

        {step === 3 && (
          <>
            <Field label="Who can see and join" htmlFor="visibility" error={fields.visibility}>
              <ul className="flex flex-col gap-2">
                {VISIBILITIES.map((item) => {
                  const disabled = item === "group" && !form.group_id;
                  return (
                    <li key={item}>
                      <label
                        className={cn(
                          "cb-row cb-card cursor-pointer gap-3",
                          form.visibility === item && "border-[color-mix(in_oklab,var(--site-accent)_60%,var(--site-border))] bg-[color-mix(in_oklab,var(--site-accent)_10%,var(--site-surface))]",
                          disabled && "cursor-not-allowed opacity-50",
                        )}
                      >
                        <input
                          type="radio"
                          name="visibility"
                          className="size-4 accent-[var(--site-accent)]"
                          value={item}
                          disabled={disabled}
                          checked={form.visibility === item}
                          onChange={() => patch("visibility", item)}
                        />
                        <span className="min-w-0">
                          <span className="block text-sm font-bold">
                            {item === "public" ? "Anyone on Cyclebook" : item === "group" ? "Club members only" : "Invite link only"}
                          </span>
                          <span className="block text-xs text-muted-foreground">
                            {item === "public"
                              ? "Appears in Discover and near-you lists. Live positions still stay inside the attendee group."
                              : item === "group"
                                ? disabled
                                  ? "Pick a club in step 1 first."
                                  : "Listed on the club page; nobody outside the club can open it."
                                : "Hidden from every list. Only people holding the link can open and RSVP."}
                          </span>
                        </span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            </Field>

            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Capacity (optional)" htmlFor="capacity" hint="Leaving it blank means no limit. Up to 1 000 — the app only enforces what it can count.">
                <Input
                  id="capacity"
                  type="number"
                  inputMode="numeric"
                  min={1}
                  // Mirrors MAX_CAPACITY in functions/routes.mjs: capacity is enforced by enumerating
                  // the going list, and one query cannot read past the deployed row window.
                  max={1000}
                  className="cb-hit"
                  value={form.capacity ?? ""}
                  onChange={(e) => patch("capacity", e.target.value === "" ? null : Number(e.target.value))}
                  placeholder="e.g. 20"
                />
              </Field>
              <div className="flex items-end">
                <p className="text-sm text-muted-foreground">
                  Your own RSVP holds one of those seats, and the organiser is always allowed on their own ride.
                </p>
              </div>
            </div>

            <div className="cb-card flex flex-col gap-2 p-4" aria-label="Preview">
              <span className="cb-label">Preview</span>
              <p className="text-[17px] font-bold">{form.title || "Untitled event"}</p>
              <p className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
                <SportChip sport={form.sport} />
                <span className="cb-num">{form.meeting_point || "no meeting point yet"}</span>
                <span className="cb-num">
                  {form.distance_km ? `${form.distance_km} km` : "length not set"} · {form.difficulty}
                </span>
              </p>
              <p className="cb-num flex items-center gap-1.5 text-xs text-muted-foreground">
                <MapPin className="size-3.5" aria-hidden="true" />
                {new Date(form.start_local || Date.now()).toLocaleString(undefined, { dateStyle: "full", timeStyle: "short" })}
                {form.route_points.length > 1 ? ` · ${form.route_points.length}-point route` : ""}
              </p>
            </div>
          </>
        )}
      </section>

      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" className="cb-hit" disabled={step === 0} onClick={() => setStep((value) => Math.max(0, value - 1))}>
          <ArrowLeft className="size-4" aria-hidden="true" />
          Back
        </Button>
        {step < STEPS.length - 1 ? (
          <Button type="button" className={cn("cb-hit", "bg-[var(--site-accent)] text-[var(--site-on-accent)]")} onClick={() => setStep((value) => Math.min(STEPS.length - 1, value + 1))}>
            Next: {STEPS[step + 1]}
            <ArrowRight className="size-4" aria-hidden="true" />
          </Button>
        ) : (
          <Button type="submit" className="cb-hit" disabled={busy}>
            {busy ? "Saving…" : eventId ? "Save changes" : "Publish event"}
            {!busy && <Check className="size-4" aria-hidden="true" />}
          </Button>
        )}
        <Button type="button" variant="ghost" className="cb-hit" onClick={() => navigate(eventId ? `/events/${eventId}` : "/")}>
          Cancel
        </Button>
        {Object.keys(fields).length > 0 && (
          <span className="text-sm font-semibold" style={{ color: "var(--cb-danger)" }}>
            {Object.keys(fields).length} field{Object.keys(fields).length === 1 ? "" : "s"} need attention
          </span>
        )}
      </div>
    </form>
  );
}

/** Put the person on the step that owns the field the server rejected. */
function guessStep(keys: string[]): number {
  if (keys.some((key) => ["title", "sport", "description", "group_id"].includes(key))) return 0;
  if (keys.some((key) => ["start_at", "end_at"].includes(key))) return 1;
  if (keys.some((key) => ["meeting_point", "location", "radius_m", "instructions"].includes(key))) return 2;
  return 3;
}
