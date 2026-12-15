import { useState, type FormEvent } from "react";
import { ArrowRight, Compass, Eye, EyeOff, Radio, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, SportChip, WarningNote } from "@/components/pieces";
import { ApiError, describeError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { SPORT_LABEL } from "@/lib/format";
import { Link, navigate, useQueryParam } from "@/lib/router";
import { cn } from "@/lib/utils";
import type { Sport, Units } from "@/lib/types";

/**
 * The only gate in the app: everything useful (RSVP, clubs, live position)
 * needs an account, so signing up has to be fast, legible in sunlight, and
 * honest about what the personal details are for.
 *
 * The server validates every field in one pass, so the form shows all problems
 * at once instead of one at a time — the difference between two seconds and six
 * attempts on a phone held in one hand.
 */

const SPORTS: Sport[] = ["cycling", "running", "other"];

export default function AuthPage() {
  const auth = useAuth();
  const next = useQueryParam("next") || "/";
  const [mode, setMode] = useState<"signin" | "signup">("signup");
  const [busy, setBusy] = useState(false);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [showPassword, setShowPassword] = useState(false);

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [homeCity, setHomeCity] = useState("");
  const [sport, setSport] = useState<Sport>("cycling");
  const [units, setUnits] = useState<Units>("km");

  const alreadySignedIn = auth.status === "signed-in";

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setFields({});
    try {
      const me =
        mode === "signup"
          ? await auth.signup({ email, password, display_name: displayName, home_city: homeCity, sport, units })
          : await auth.signin(email, password);
      toast.success(mode === "signup" ? `Welcome, ${me.profile.display_name.split(" ")[0]}` : `Signed in as ${me.profile.display_name}`);
      navigate(me.onboarded ? next : "/onboarding", { replace: true });
    } catch (cause) {
      if (cause instanceof ApiError && Object.keys(cause.fields).length > 0) {
        setFields(cause.fields);
        toast.error("Check the highlighted answers");
      } else if (cause instanceof ApiError && cause.code === "email_taken") {
        setFields({ email: cause.message });
        setMode("signin");
      } else {
        toast.error(describeError(cause));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_420px] lg:items-start lg:gap-12">
      {/* The pitch sits on ink like a start-line banner; the form stays on light ground because
          typed text on a dark panel is the one place a sporty look costs legibility. */}
      <section className="cb-hero">
        <span className="cb-hero-sweep" data-sweep aria-hidden="true" />
        <p className="cb-hero-eyebrow">
          <Radio className="cb-breathe size-3.5" aria-hidden="true" />
          Cyclebook &middot; Ride &middot; Run &middot; Meet
        </p>
        <h1 className="cb-hero-title mt-2 max-w-[22ch]" data-page-heading>
          Find who is riding, running and rolling near you right now.
        </h1>
        <p className="cb-hero-sub mt-2 max-w-[54ch] text-[15px] leading-relaxed">
          Clubs post their weekly rides with a meeting point, a route and written instructions. Say you are going, and once the ride starts your
          club can see where everyone is — so nobody waits at the wrong corner and nobody has to call around.
        </p>
        <ol className="mt-1 flex w-full flex-col gap-2">
          {[
            "RSVP once, get the meeting point and the organiser's instructions",
            "Live positions during a ride, visible only to the people on that ride",
            "Points, levels and boards for showing up and hosting",
          ].map((line, index) => (
            <li key={line} className="cb-pitch-lane">
              <span className="cb-pitch-num" aria-hidden="true">
                {String(index + 1).padStart(2, "0")}
              </span>
              <span>{line}</span>
            </li>
          ))}
        </ol>
        <div className="cb-hero-sub flex flex-wrap items-center gap-2 text-sm">
          <Compass className="size-4" aria-hidden="true" />
          <span>Sports on Cyclebook:</span>
          {SPORTS.map((item) => (
            <SportChip key={item} sport={item} />
          ))}
        </div>
      </section>

      <section className="cb-card flex flex-col gap-4 p-5">
        {alreadySignedIn && (
          <WarningNote tone="info">You are already signed in as {auth.me?.profile.display_name}. Continuing replaces that session on this device.</WarningNote>
        )}

        <div className="cb-seg" role="tablist" aria-label="Account">
          {(["signup", "signin"] as const).map((item) => (
            <button
              key={item}
              type="button"
              role="tab"
              aria-selected={mode === item}
              className={cn("cb-seg-item", mode === item && "cb-seg-active")}
              onClick={() => {
                setMode(item);
                setFields({});
              }}
            >
              {item === "signup" ? "Create account" : "Sign in"}
            </button>
          ))}
        </div>

        <form className="flex flex-col gap-4" onSubmit={submit} noValidate>
          {mode === "signup" && (
            <Field label="Riding name" htmlFor="display_name" error={fields.display_name} hint="Shown on RSVPs, clubs and the boards.">
              <Input
                id="display_name"
                name="display_name"
                autoComplete="name"
                className="cb-hit"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                aria-invalid={Boolean(fields.display_name)}
                aria-describedby={fields.display_name ? "display_name-error" : "display_name-hint"}
                placeholder="Meera Iyer"
                required
              />
            </Field>
          )}

          <Field label="Email" htmlFor="email" error={fields.email} hint="Used for sign-in only. Never published.">
            <Input
              id="email"
              name="email"
              type="email"
              inputMode="email"
              autoComplete="email"
              className="cb-hit"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              aria-invalid={Boolean(fields.email)}
              aria-describedby={fields.email ? "email-error" : "email-hint"}
              placeholder="you@example.com"
              required
            />
          </Field>

          <Field
            label="Password"
            htmlFor="password"
            error={fields.password}
            hint="At least 10 characters, with a letter and a number."
            counter={
              <button
                type="button"
                className="cb-link inline-flex min-h-11 items-center px-1 text-xs"
                onClick={() => setShowPassword((v) => !v)}
                aria-pressed={showPassword}
              >
                {showPassword ? "Hide" : "Show"}
              </button>
            }
          >
            <div className="relative">
              <Input
                id="password"
                name="password"
                type={showPassword ? "text" : "password"}
                autoComplete={mode === "signup" ? "new-password" : "current-password"}
                className="cb-hit pr-11"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                aria-invalid={Boolean(fields.password)}
                aria-describedby={fields.password ? "password-error" : "password-hint"}
                required
              />
              <span className="pointer-events-none absolute inset-y-0 right-3 grid place-content-center text-muted-foreground" aria-hidden="true">
                {showPassword ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
              </span>
            </div>
          </Field>

          {mode === "signup" && (
            <>
              <Field label="Where you usually ride" htmlFor="home_city" error={fields.home_city} hint="Powers “rides near you”. You can change it later.">
                <Input
                  id="home_city"
                  name="home_city"
                  autoComplete="address-level2"
                  className="cb-hit"
                  value={homeCity}
                  onChange={(e) => setHomeCity(e.target.value)}
                  aria-invalid={Boolean(fields.home_city)}
                  aria-describedby={fields.home_city ? "home_city-error" : "home_city-hint"}
                  placeholder="Bengaluru"
                  required
                />
              </Field>

              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Main sport" htmlFor="sport" error={fields.sport}>
                  <span className="cb-select-wrap">
                    <select id="sport" name="sport" className="cb-select" value={sport} onChange={(e) => setSport(e.target.value as Sport)}>
                      {SPORTS.map((item) => (
                        <option key={item} value={item}>
                          {SPORT_LABEL[item]}
                        </option>
                      ))}
                    </select>
                    <span className="cb-select-chevron" aria-hidden="true">
                      <ArrowRight className="size-4 rotate-90" />
                    </span>
                  </span>
                </Field>

                <Field label="Distance units" htmlFor="units" error={fields.units}>
                  <span className="cb-select-wrap">
                    <select id="units" name="units" className="cb-select" value={units} onChange={(e) => setUnits(e.target.value as Units)}>
                      <option value="km">Kilometres</option>
                      <option value="mi">Miles</option>
                    </select>
                    <span className="cb-select-chevron" aria-hidden="true">
                      <ArrowRight className="size-4 rotate-90" />
                    </span>
                  </span>
                </Field>
              </div>
            </>
          )}

          <Button type="submit" className="cb-hit cb-cta w-full justify-center text-[15px]" disabled={busy}>
            {busy ? "Working…" : mode === "signup" ? "Create my account" : "Sign in"}
            {!busy && <ArrowRight className="size-4" aria-hidden="true" />}
          </Button>

          <p className="text-xs leading-relaxed text-muted-foreground">
            <ShieldCheck className="mr-1 inline size-3.5 -translate-y-px" aria-hidden="true" />
            Your password is hashed on Cyclebook&rsquo;s servers. Live position is only shared while you choose to share it, and you can stop in one
            tap from the ride page.
          </p>
        </form>

        <p className="text-sm text-muted-foreground">
          Just looking?{" "}
          <Link to="/discover" className="cb-link">
            Browse public rides
          </Link>
        </p>
      </section>
    </div>
  );
}
