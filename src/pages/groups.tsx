import { useState, type FormEvent } from "react";
import { ArrowRight, Search, ShieldCheck, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { RollingNumber, SectionHead, SportChip } from "@/components/pieces";
import { EmptyState, PageError } from "@/components/shell";
import { useAuth } from "@/lib/auth";
import { endpoints } from "@/lib/endpoints";
import { useAsync } from "@/lib/hooks";
import { Link, navigate } from "@/lib/router";
import { cn } from "@/lib/utils";
import type { Group, Sport } from "@/lib/types";

/**
 * Clubs are the social unit of Cyclebook: RSVP lists, chat and live positions all
 * belong to one. The index therefore leads with the clubs you are already in and
 * only then offers discovery.
 */

const SPORTS: Sport[] = ["cycling", "running", "other"];

export default function GroupsPage() {
  const auth = useAuth();
  const [text, setText] = useState("");
  const [q, setQ] = useState("");
  const [sport, setSport] = useState<Sport | "">("");

  const mine = useAsync(() => (auth.status === "signed-in" ? endpoints.groups.mine() : Promise.resolve([] as Group[])), [auth.status]);
  const all = useAsync(() => endpoints.groups.list({ q: q || undefined, sport: sport || undefined, limit: 40 }), [q, sport]);

  function search(event: FormEvent) {
    event.preventDefault();
    setQ(text.trim());
  }

  const myIds = new Set((mine.data ?? []).map((group) => group.id));

  return (
    <div className="flex flex-col gap-6">
      <header className="cb-hero">
        <span className="cb-hero-sweep" data-sweep aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="cb-hero-eyebrow">
            <Users className="size-3.5" aria-hidden="true" />
            Find your pace group
          </p>
          <h1 className="cb-hero-title mt-2" data-page-heading>
            Clubs
          </h1>
          <p className="cb-hero-sub mt-2 max-w-[52ch]">
            A club posts the weekly ride, keeps the member list, holds the chat and sees who is on the road.
          </p>
        </div>
        <div className="flex items-center gap-4 sm:gap-5">
          <div className="flex flex-col gap-1">
            <span className="cb-hero-num">
              <RollingNumber text={String((all.data ?? []).length)} />
            </span>
            <span className="cb-hero-sub text-[11px] font-semibold uppercase tracking-[0.12em]">Listed</span>
          </div>
          {auth.status === "signed-in" && (
            <>
              <span className="cb-hero-div" aria-hidden="true" />
              <div className="flex flex-col gap-1">
                <span className="cb-hero-num">
                  <RollingNumber text={String((mine.data ?? []).length)} />
                </span>
                <span className="cb-hero-sub text-[11px] font-semibold uppercase tracking-[0.12em]">Joined</span>
              </div>
            </>
          )}
        </div>
        <div className="flex w-full flex-wrap items-center gap-2 pt-1">
          <Button className="cb-hit cb-cta" onClick={() => navigate(auth.status === "signed-in" ? "/groups/new" : "/auth?next=/groups/new")}>
            Start a club
          </Button>
        </div>
      </header>

      {auth.status === "signed-in" && (
        <section aria-labelledby="my-clubs">
          <SectionHead id="my-clubs" title="Your clubs" hint={mine.loading ? "Loading…" : `${(mine.data ?? []).length} joined`} />
          {mine.error ? (
            <PageError message={mine.error} onRetry={mine.reload} />
          ) : (mine.data ?? []).length === 0 && !mine.loading ? (
            <EmptyState
              title="You have not joined a club yet"
              body="Joining one is what unlocks the member list, club chat and live positions on its rides."
              action={
                <Button variant="outline" className="cb-hit" onClick={() => navigate("/groups/new")}>
                  Or start your own
                </Button>
              }
            />
          ) : (
            <div className="grid gap-3 sm:grid-cols-2" data-rise>
              {(mine.data ?? []).map((group) => (
                <GroupCard key={group.id} group={group} />
              ))}
            </div>
          )}
        </section>
      )}

      <section aria-labelledby="find-clubs">
        <SectionHead id="find-clubs" title="Find a club" hint="Public clubs. Private clubs only appear to their own members." />
        <div className="cb-card mb-3 flex flex-wrap items-center gap-2 p-3">
          <form className="flex min-w-[220px] flex-1 gap-2" onSubmit={search}>
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute inset-y-0 left-3 my-auto size-4 text-muted-foreground" aria-hidden="true" />
              <Input type="search" className="cb-hit pl-9" placeholder="Name or city" aria-label="Search clubs" value={text} onChange={(e) => setText(e.target.value)} />
            </div>
            <Button type="submit" variant="outline" className="cb-hit shrink-0">
              Search
            </Button>
          </form>
          <div className="cb-seg" role="group" aria-label="Sport">
            <button type="button" className={cn("cb-seg-item", sport === "" && "cb-seg-active")} aria-pressed={sport === ""} onClick={() => setSport("")}>
              All
            </button>
            {SPORTS.map((item) => (
              <button key={item} type="button" className={cn("cb-seg-item", sport === item && "cb-seg-active")} aria-pressed={sport === item} onClick={() => setSport(item)}>
                {item}
              </button>
            ))}
          </div>
        </div>

        {all.error && !all.data ? (
          <PageError message={all.error} onRetry={all.reload} />
        ) : (
          <>
            <div className="grid gap-3 sm:grid-cols-2" data-rise>
              {(all.data ?? []).map((group) => (
                <GroupCard key={group.id} group={group} mine={myIds.has(group.id)} />
              ))}
            </div>
            {!all.loading && (all.data ?? []).length === 0 && (
              <EmptyState
                title="No club matches that search"
                body="Plenty of rides happen without a club — try Discover. Or start the club you wish existed."
                action={
                  <Button className="cb-hit" onClick={() => navigate("/groups/new")}>
                    Start a club
                  </Button>
                }
              />
            )}
          </>
        )}
      </section>

      <p className="flex items-start gap-2 text-xs text-muted-foreground">
        <ShieldCheck className="mt-px size-3.5 shrink-0" aria-hidden="true" />
        A private club&rsquo;s name, members and chat are never listed to non-members. Invite links to its events still work for the people you send
        them to.
      </p>
    </div>
  );
}

function GroupCard({ group, mine = false }: { group: Group; mine?: boolean }) {
  return (
    <Link to={`/groups/${group.id}`} className="cb-card cb-card-hover flex items-start gap-3 p-4 no-underline">
      <span
        className="grid size-11 shrink-0 place-items-center rounded-[12px] text-base font-bold text-[var(--site-on-accent)]"
        style={{ background: group.privacy === "private" ? "var(--cb-safe)" : "var(--cb-route)" }}
        aria-hidden="true"
      >
        {group.name.slice(0, 1).toUpperCase()}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-2">
          <span className="truncate text-[15px] font-bold">{group.name}</span>
          <SportChip sport={group.sport} />
          {group.privacy === "private" && (
            <span className="cb-chip cb-chip-quiet">
              <ShieldCheck className="size-3.5" aria-hidden="true" />
              Private
            </span>
          )}
        </span>
        <span className="mt-1 line-clamp-2 block text-sm text-muted-foreground">{group.description || "No description yet."}</span>
        <span className="cb-num mt-1.5 flex items-center gap-1.5 text-xs text-muted-foreground">
          <Users className="size-3.5" aria-hidden="true" />
          {group.member_count} members · {group.city || "anywhere"}
          {(group.my_role || mine) && <span className="font-semibold text-[var(--site-fg)]">· {group.my_role ?? "member"}</span>}
        </span>
      </span>
      <ArrowRight className="mt-1 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
    </Link>
  );
}
