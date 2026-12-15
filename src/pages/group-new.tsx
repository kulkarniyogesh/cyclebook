import { useState, type FormEvent } from "react";
import { ShieldCheck, Users } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Field, SportChip, WarningNote } from "@/components/pieces";
import { ApiError, describeError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { endpoints, type GroupInput } from "@/lib/endpoints";
import { SPORT_LABEL } from "@/lib/format";
import { navigate } from "@/lib/router";
import { cn } from "@/lib/utils";
import type { Sport } from "@/lib/types";

/**
 * Starting a club is the highest-stakes form in the app: everything the club
 * does later (private events, chat, live sharing) inherits this privacy choice,
 * so the two options are spelled out in consequence rather than in jargon.
 */

const SPORTS: Sport[] = ["cycling", "running", "other"];

export default function GroupNewPage() {
  const auth = useAuth();
  const [name, setName] = useState("");
  const [city, setCity] = useState(auth.me?.profile.home_city ?? "");
  const [sport, setSport] = useState<Sport>(auth.me?.profile.sport ?? "cycling");
  const [privacy, setPrivacy] = useState<GroupInput["privacy"]>("public");
  const [description, setDescription] = useState("");
  const [fields, setFields] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setFields({});
    try {
      const group = await endpoints.groups.create({
        name: name.trim(),
        description: description.trim(),
        sport,
        city: city.trim(),
        privacy,
      });
      toast.success(`${group.name} is created`, { description: "You are the owner. Post the first ride now." });
      navigate(`/groups/${group.id}`);
    } catch (cause) {
      if (cause instanceof ApiError && Object.keys(cause.fields).length > 0) {
        setFields(cause.fields);
        toast.error("Check the highlighted answers");
      } else toast.error(describeError(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto flex max-w-[720px] flex-col gap-6">
      <header>
        <h1 className="cb-display" data-page-heading>
          Start a club
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          A club is a shared calendar with a member list and a chat. You become the owner, and you can promote anyone to organiser later.
        </p>
      </header>

      <form className="cb-card flex flex-col gap-4 p-4" onSubmit={submit} noValidate>
        <Field label="Club name" htmlFor="name" error={fields.name} hint="“Nandi Sunday Spinners”, not “My group”.">
          <Input
            id="name"
            className="cb-hit"
            value={name}
            maxLength={80}
            onChange={(e) => setName(e.target.value)}
            aria-invalid={Boolean(fields.name)}
            placeholder="Cubbon Dawn Runners"
            required
          />
        </Field>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Where you meet" htmlFor="city" error={fields.city}>
            <Input id="city" className="cb-hit" value={city} maxLength={80} onChange={(e) => setCity(e.target.value)} aria-invalid={Boolean(fields.city)} placeholder="Bengaluru" required />
          </Field>
          <Field label="Main sport" htmlFor="sport" error={fields.sport} hint="Members of any sport can still join.">
            <span className="cb-select-wrap">
              <select id="sport" className="cb-select" value={sport} onChange={(e) => setSport(e.target.value as Sport)}>
                {SPORTS.map((item) => (
                  <option key={item} value={item}>
                    {SPORT_LABEL[item]}
                  </option>
                ))}
              </select>
            </span>
          </Field>
        </div>

        <Field label="What the club is about" htmlFor="description" error={fields.description} counter={`${description.length}/800`} hint="Pace, distance, how often you meet, who is welcome.">
          <Textarea id="description" rows={4} className="text-[15px]" value={description} maxLength={800} onChange={(e) => setDescription(e.target.value)} />
        </Field>

        <fieldset className="flex flex-col gap-2">
          <legend className="cb-label">Who can find it</legend>
          <div className="flex flex-col gap-2">
            {(["public", "private"] as const).map((item) => (
              <label
                key={item}
                className={cn(
                  "cb-row cb-card cursor-pointer gap-3",
                  privacy === item && "border-[color-mix(in_oklab,var(--site-accent)_60%,var(--site-border))] bg-[color-mix(in_oklab,var(--site-accent)_10%,var(--site-surface))]",
                )}
              >
                <input type="radio" name="privacy" className="size-4 accent-[var(--site-accent)]" value={item} checked={privacy === item} onChange={() => setPrivacy(item)} />
                <span className="min-w-0">
                  <span className="flex items-center gap-2 text-sm font-bold">
                    {item === "public" ? <Users className="size-4" aria-hidden="true" /> : <ShieldCheck className="size-4" aria-hidden="true" />}
                    {item === "public" ? "Public — anyone can find and join" : "Private — hidden, join by invite only"}
                  </span>
                  <span className="block text-xs text-muted-foreground">
                    {item === "public"
                      ? "Listed on the Clubs page and in search. Your events can still be restricted to members."
                      : "Never listed or searchable. You add members by sending them the club link once they have an account."}
                  </span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" className="cb-hit" disabled={busy}>
            {busy ? "Creating…" : "Create club"}
          </Button>
          <Button type="button" variant="ghost" className="cb-hit" onClick={() => navigate("/groups")}>
            Cancel
          </Button>
        </div>
      </form>

      <WarningNote tone="info">
        You can change the name, description and privacy later. Members keep their attendance record on events they came to even if they leave the club.
      </WarningNote>

      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        Preview: <SportChip sport={sport} /> <span className="cb-num">{name || "club name"}</span> · {city || "city"}
      </div>
    </div>
  );
}
