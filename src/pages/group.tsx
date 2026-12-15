import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ArrowRight, CalendarPlus, Crown, MapPin, Send, Share2, ShieldCheck, UserMinus, Users } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Avatar, EventCard, RollingNumber, SectionHead, SportChip, WarningNote } from "@/components/pieces";
import { EmptyState, PageError, PageLoading } from "@/components/shell";
import { describeError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { endpoints } from "@/lib/endpoints";
import { formatAgo, formatDayLabel, formatDistance } from "@/lib/format";
import { useAsync, usePoll } from "@/lib/hooks";
import { Link, navigate, shareUrl, useRoute } from "@/lib/router";
import { cn } from "@/lib/utils";
import type { Group, GroupMember, GroupMessage, GroupRole } from "@/lib/types";

/**
 * One club, four jobs: what it is running, who is in it, what they are saying,
 * and what it is about. Tabs rather than one long scroll because chat is read
 * daily and the member list is read rarely — they should not fight for position.
 */

const TABS = ["events", "members", "chat", "about"] as const;
type Tab = (typeof TABS)[number];
const CHAT_POLL_MS = 15_000;

export default function GroupPage({ id }: { id: string }) {
  const auth = useAuth();
  const route = useRoute();
  const units = auth.me?.profile.units ?? "km";
  const [group, setGroup] = useState<Group | null>(null);
  const [tab, setTab] = useState<Tab>("events");
  const [busy, setBusy] = useState(false);

  const load = useAsync(() => endpoints.groups.read(id), [id]);
  useEffect(() => {
    if (load.data) setGroup(load.data);
  }, [load.data]);
  useEffect(() => {
    // The URL is the source of truth for a shared or reopened link: `?tab=chat` must land on chat.
    const wanted = route.query.get("tab");
    if (wanted && (TABS as readonly string[]).includes(wanted)) setTab(wanted as Tab);
  }, [id, route.query]);

  const events = useAsync(() => endpoints.groups.events(id).catch(() => null), [id, group?.my_role]);
  const members = useAsync(() => (group?.my_role ? endpoints.groups.members(id).catch(() => null) : Promise.resolve(null)), [id, group?.my_role]);

  if (load.loading && !group) return <PageLoading label="Loading club" />;
  if (load.error && !group) return <PageError title="This club is not here" message={load.error} onRetry={load.reload} />;
  if (!group) return null;

  const role = group.my_role ?? null;
  const isOrganizer = role === "owner" || role === "organizer";
  const list = events.data ?? [];
  const now = Date.now();
  const upcoming = list.filter((event) => event.status === "live" || new Date(event.start_at).getTime() >= now);
  const past = list.filter((event) => event.status !== "live" && new Date(event.start_at).getTime() < now).reverse();

  const toggleMembership = async () => {
    setBusy(true);
    try {
      if (role) {
        await endpoints.groups.leave(id);
        setGroup({ ...group, my_role: null, member_count: Math.max(0, group.member_count - 1) });
        toast.success(`Left ${group.name}`, { description: "You keep the history of events you attended." });
      } else {
        const next = await endpoints.groups.join(id);
        setGroup({ ...next, my_role: next.my_role ?? "member" });
        toast.success(`Joined ${group.name}`);
      }
      events.reload();
      members.reload();
    } catch (cause) {
      toast.error(describeError(cause));
      load.reload();
    } finally {
      setBusy(false);
    }
  };

  const shareClub = async () => {
    const url = shareUrl(`/groups/${id}`);
    if (navigator.share) {
      await navigator.share({ title: group.name, url }).catch(() => undefined);
      return;
    }
    await navigator.clipboard?.writeText(url);
    toast.success("Club link copied", { description: url });
  }

  return (
    <div className="flex flex-col gap-6">
      {/* Club crest, what it is, and the two things a visitor decides on: join or leave. */}
      <header className="cb-hero">
        <span className="cb-hero-sweep" data-sweep aria-hidden="true" />
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-3">
          <span
            className="grid size-14 shrink-0 place-items-center rounded-[14px] text-xl font-bold text-[var(--site-on-accent)]"
            style={{ background: group.privacy === "private" ? "var(--cb-safe)" : "var(--cb-route)" }}
            aria-hidden="true"
          >
            {group.name.slice(0, 1).toUpperCase()}
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <SportChip sport={group.sport} />
              {group.privacy === "private" && (
                <span className="cb-chip cb-chip-quiet">
                  <ShieldCheck className="size-3.5" aria-hidden="true" />
                  Private club
                </span>
              )}
              {role && <span className="cb-chip cb-chip-accent">{role}</span>}
            </div>
            <h1 className="cb-hero-title mt-1" data-page-heading>
              {group.name}
            </h1>
            <p className="cb-hero-sub mt-1.5 max-w-[58ch]">{group.description || "No description yet — the members have not written it."}</p>
          </div>
        </div>
        <div className="flex items-center gap-4 sm:gap-5">
          <div className="flex flex-col gap-1">
            <span className="cb-hero-num">
              <RollingNumber text={String(group.member_count)} />
            </span>
            <span className="cb-hero-sub text-[11px] font-semibold uppercase tracking-[0.12em]">Members</span>
          </div>
          <span className="cb-hero-div" aria-hidden="true" />
          <div className="flex flex-col gap-1">
            <span className="cb-hero-num">
              <RollingNumber text={String(upcoming.length)} />
            </span>
            <span className="cb-hero-sub text-[11px] font-semibold uppercase tracking-[0.12em]">Upcoming</span>
          </div>
        </div>
        <p className="cb-hero-sub flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]">
          <span className="inline-flex items-center gap-1.5">
            <MapPin className="size-4" aria-hidden="true" />
            {group.city || "anywhere"}
          </span>
        </p>
        <div className="flex w-full flex-wrap items-center gap-2 pt-1">
          {auth.status === "signed-in" ? (
            <>
              <Button
                variant={role ? "outline" : "default"}
                className={cn("cb-hit", role ? "cb-ghost-btn" : "cb-cta bg-[var(--site-accent)] text-[var(--site-on-accent)]")}
                disabled={busy}
                onClick={toggleMembership}
              >
                {role ? <UserMinus className="size-4" aria-hidden="true" /> : <Users className="size-4" aria-hidden="true" />}
                {busy ? "Working…" : role ? "Leave club" : "Join club"}
              </Button>
              {role && (
                <Button variant="outline" className="cb-hit cb-ghost-btn" onClick={() => navigate(`/events/new?group=${id}`)}>
                  <CalendarPlus className="size-4" aria-hidden="true" />
                  Post a ride
                </Button>
              )}
            </>
          ) : (
            <Button className="cb-hit cb-cta bg-[var(--site-accent)] text-[var(--site-on-accent)]" onClick={() => navigate(`/auth?next=${encodeURIComponent(`/groups/${id}`)}`)}>
              Sign in to join
            </Button>
          )}
          <Button variant="ghost" className="cb-hit cb-ghost-btn" onClick={shareClub}>
            <Share2 className="size-4" aria-hidden="true" />
            Share
          </Button>
        </div>
      </header>

      <nav className="cb-seg" aria-label="Club sections">
        {TABS.map((item) => (
          <button key={item} type="button" className={cn("cb-seg-item", tab === item && "cb-seg-active")} aria-current={tab === item ? "true" : undefined} onClick={() => setTab(item)}>
            {item === "events" ? `Events (${list.length})` : item === "members" ? "Members" : item === "chat" ? "Chat" : "About"}
          </button>
        ))}
      </nav>

      {tab === "events" && (
        <section className="flex flex-col gap-6" aria-label="Club events">
          {!auth.me && auth.status !== "signed-in" && null}
          {events.data === null && !events.loading ? (
            <WarningNote tone="info">The club&rsquo;s event list is only visible to signed-in members for private clubs.</WarningNote>
          ) : upcoming.length === 0 ? (
            <EmptyState
              title="No ride posted yet"
              body={role ? "Post the weekly session and it appears here for every member." : "Nobody has posted an upcoming session for this club."}
              action={
                role ? (
                  <Button className="cb-hit" onClick={() => navigate(`/events/new?group=${id}`)}>
                    <CalendarPlus className="size-4" aria-hidden="true" />
                    Post a ride
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <div className="flex flex-col gap-3" data-rise>
              {upcoming.map((event) => (
                <EventCard key={event.id} event={event} units={units} />
              ))}
            </div>
          )}

          {past.length > 0 && (
            <div>
              <SectionHead title="Past sessions" hint={`${past.length} saved records. Attendance and trails stay available to members.`} />
              <div className="flex flex-col gap-3" data-rise>
                {past.slice(0, 8).map((event) => (
                  <EventCard key={event.id} event={event} units={units} compact showDistance={false} />
                ))}
              </div>
            </div>
          )}
        </section>
      )}

      {tab === "members" && (
        <section aria-label="Members">
          {!role ? (
            <WarningNote tone="info">Join {group.name} to see who is in it. Membership is the only gate — there is nothing else to unlock.</WarningNote>
          ) : members.loading && !members.data ? (
            <div className="cb-skeleton h-40 w-full" />
          ) : members.error ? (
            <PageError message={members.error} onRetry={members.reload} />
          ) : (
            <MemberTable members={members.data ?? []} isOrganizer={isOrganizer} groupId={id} units={units} onChanged={members.reload} />
          )}
        </section>
      )}

      {tab === "chat" && <ClubChat groupId={id} role={role} meId={auth.me?.user.id} onJoin={() => navigate(`/groups/${id}?tab=events`)} />}

      {tab === "about" && (
        <section className="cb-card flex flex-col gap-4 p-4" aria-label="About the club">
          <div>
            <span className="cb-label">Description</span>
            <p className="mt-1 whitespace-pre-line text-[15px] leading-relaxed">{group.description || "The organisers have not written one yet."}</p>
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            <div className="cb-kv">
              <span className="cb-label">City</span>
              <span className="text-sm">{group.city || "—"}</span>
            </div>
            <div className="cb-kv">
              <span className="cb-label">Main sport</span>
              <SportChip sport={group.sport} />
            </div>
            <div className="cb-kv">
              <span className="cb-label">Privacy</span>
              <span className="text-sm">{group.privacy === "private" ? "Members only" : "Listed publicly"}</span>
            </div>
            <div className="cb-kv">
              <span className="cb-label">Members</span>
              <span className="cb-num text-sm">{group.member_count}</span>
            </div>
            {group.created_at && (
              <div className="cb-kv">
                <span className="cb-label">Founded</span>
                <span className="cb-num text-sm">{formatDayLabel(group.created_at)}</span>
              </div>
            )}
            <div className="cb-kv">
              <span className="cb-label">Link</span>
              <span className="cb-num text-sm">/groups/{group.slug}</span>
            </div>
          </div>
          <p className="text-xs text-muted-foreground">
            Only owners and organisers can change club settings or promote members. Every event posted here inherits the club&rsquo;s privacy unless
            the organiser opens it.
          </p>
        </section>
      )}
    </div>
  );
}

function MemberTable({
  members,
  isOrganizer,
  groupId,
  units,
  onChanged,
}: {
  members: GroupMember[];
  isOrganizer: boolean;
  groupId: string;
  units: "km" | "mi";
  onChanged: () => void;
}) {
  async function promote(member: GroupMember, role: GroupRole) {
    try {
      await endpoints.groups.setRole(groupId, member.user_id, role);
      toast.success(`${member.display_name} is now ${role}`);
      onChanged();
    } catch (cause) {
      toast.error(describeError(cause));
    }
  }

  return (
    <div className="cb-card overflow-x-auto">
      <table className="cb-table">
        <caption className="sr-only">Club members with their attendance, distance and points</caption>
        <thead>
          <tr>
            <th scope="col">Member</th>
            <th scope="col">Role</th>
            <th scope="col" className="text-right">Events</th>
            <th scope="col" className="text-right">Distance</th>
            <th scope="col" className="text-right">Points</th>
            {isOrganizer && <th scope="col"><span className="sr-only">Organiser actions</span></th>}
          </tr>
        </thead>
        <tbody>
          {members.map((member) => (
            <tr key={member.user_id}>
              <td>
                <span className="flex items-center gap-2.5">
                  <Avatar name={member.display_name} seed={member.user_id} size="sm" />
                  <span className="min-w-0">
                    <span className="block truncate font-semibold">{member.display_name}</span>
                    <span className="cb-num block text-xs text-muted-foreground">{member.home_city || "—"}</span>
                  </span>
                </span>
              </td>
              <td>
                <span className={cn("cb-chip", member.role === "member" ? "cb-chip-quiet" : "cb-chip-accent")}>
                  {member.role === "owner" && <Crown className="size-3.5" aria-hidden="true" />}
                  {member.role}
                </span>
              </td>
              <td className="cb-num text-right">{member.events_attended}</td>
              <td className="cb-num text-right">{formatDistance(member.distance_km, units)}</td>
              <td className="cb-num text-right font-semibold">{member.points}</td>
              {isOrganizer && (
                <td className="text-right">
                  {member.role === "member" ? (
                    <Button size="sm" variant="outline" className="cb-hit" onClick={() => promote(member, "organizer")}>
                      Make organiser
                    </Button>
                  ) : member.role === "organizer" ? (
                    <Button size="sm" variant="outline" className="cb-hit" onClick={() => promote(member, "member")}>
                      Remove organiser
                    </Button>
                  ) : null}
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ClubChat({ groupId, role, meId, onJoin }: { groupId: string; role: GroupRole | null; meId?: string; onJoin: () => void }) {
  const [messages, setMessages] = useState<GroupMessage[] | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const listEnd = useRef<HTMLDivElement | null>(null);
  const seen = useRef<string | null>(null);

  const pull = useCallback(async () => {
    try {
      const next = await endpoints.groups.messages(groupId, seen.current ?? undefined);
      setMessages((current) => {
        if (!current) return next;
        const known = new Set(current.map((message) => message.id));
        const added = next.filter((message) => !known.has(message.id));
        if (added.length === 0) return current;
        return [...current, ...added].slice(-200);
      });
      const newest = next.reduce<string | null>((latest, message) => (!latest || message.created_at > latest ? message.created_at : latest), null);
      if (newest) seen.current = newest;
      setError(null);
    } catch (cause) {
      setError(describeError(cause));
    }
  }, [groupId]);

  useEffect(() => {
    if (!role) return;
    seen.current = null;
    setMessages(null);
    void pull();
  }, [role, pull]);

  usePoll(pull, CHAT_POLL_MS, Boolean(role));

  useEffect(() => {
    listEnd.current?.scrollIntoView({ block: "nearest" });
  }, [messages?.length]);

  const sorted = useMemo(() => messages ?? [], [messages]);

  async function send(event: FormEvent) {
    event.preventDefault();
    const body = text.trim();
    if (!body || busy) return;
    setBusy(true);
    try {
      const created = await endpoints.groups.sendMessage(groupId, body);
      setMessages((current) => [...(current ?? []), created]);
      seen.current = created.created_at;
      setText("");
    } catch (cause) {
      toast.error(describeError(cause));
    } finally {
      setBusy(false);
    }
  }

  if (!role) {
    return (
      <EmptyState
        title="Club chat is for members"
        body="Internal messages stay inside the club — that is what makes it usable for a training group. Join to read and post."
        action={
          <Button className="cb-hit" onClick={onJoin}>
            Back to club events
            <ArrowRight className="size-4" aria-hidden="true" />
          </Button>
        }
      />
    );
  }

  return (
    <section className="cb-card flex flex-col gap-3 p-4" aria-label="Club chat">
      {error && !messages && <p className="text-sm" style={{ color: "var(--cb-danger)" }}>{error}</p>}
      {!messages ? (
        <div className="flex flex-col gap-2" aria-hidden="true">
          <div className="cb-skeleton h-12 w-2/3" />
          <div className="cb-skeleton h-12 w-1/2" />
          <div className="cb-skeleton h-12 w-3/5" />
        </div>
      ) : sorted.length === 0 ? (
        <p className="text-sm text-muted-foreground">No messages yet. Say something about Saturday&rsquo;s pace and the route.</p>
      ) : (
        <ul className="flex max-h-[52vh] flex-col gap-2 overflow-y-auto pr-1">
          {sorted.map((message) => {
            const mine = message.user_id === meId;
            return (
              <li key={message.id} className={cn("flex flex-col gap-1", mine && "items-end")}>
                <span className="cb-label px-1">{mine ? "You" : message.display_name}</span>
                <p className={cn("cb-bubble text-[15px] leading-relaxed", mine && "cb-bubble-me")}>
                  <span className="whitespace-pre-line">{message.body}</span>
                </p>
                <span className="cb-num px-1 text-[11px] text-muted-foreground">{formatAgo(message.created_at)}</span>
              </li>
            );
          })}
        </ul>
      )}
      <div ref={listEnd} />
      <form className="flex items-end gap-2" onSubmit={send}>
        <label className="sr-only" htmlFor="chat-body">
          Message the club
        </label>
        <Textarea
          id="chat-body"
          rows={2}
          className="min-h-[52px] flex-1 text-[15px]"
          placeholder="Message the club…"
          value={text}
          maxLength={1200}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              void send(event);
            }
          }}
        />
        <Button type="submit" className="cb-hit shrink-0" disabled={busy || !text.trim()}>
          <Send className="size-4" aria-hidden="true" />
          {busy ? "…" : "Send"}
        </Button>
      </form>
      <p className="text-xs text-muted-foreground">Messages load automatically every {Math.round(CHAT_POLL_MS / 1000)} seconds while this tab is open.</p>
    </section>
  );
}
