import { useRef, useState } from "react";
import { Crown, Info, Medal, Share2, Trophy } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Avatar, RollingNumber, SectionHead, WarningNote, sportRail } from "@/components/pieces";
import { EmptyState, PageError, PageLoading } from "@/components/shell";
import { useAuth } from "@/lib/auth";
import { endpoints } from "@/lib/endpoints";
import { formatDistance } from "@/lib/format";
import { useBarRise } from "@/lib/motion";
import { useAsync } from "@/lib/hooks";
import { navigate, shareUrl, useRoute } from "@/lib/router";
import { cn } from "@/lib/utils";
import type { LeaderboardRow, Profile, Sport } from "@/lib/types";

/**
 * Boards are a ranking of showing up, not of speed: points come from attendance
 * and hosting, which is the behaviour a club actually wants to encourage. The
 * scoring rule is printed on the page so nobody is guessing how to move up.
 */

const SPORTS: Sport[] = ["cycling", "running", "other"];

function monthKey(offset = 0): string {
  const date = new Date();
  date.setMonth(date.getMonth() - offset, 1);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

export default function LeaderboardPage() {
  const auth = useAuth();
  const route = useRoute();
  const units = auth.me?.profile.units ?? "km";
  // The board is meant to be pasted into a club chat, so the filters live in the
  // URL: a shared link must reproduce exactly this view for someone else.
  const [period, setPeriodState] = useState<string>(route.query.get("period") ?? monthKey());
  const [sport, setSportState] = useState<Sport | "">((route.query.get("sport") as Sport) ?? "");
  const [groupId, setGroupIdState] = useState(route.query.get("group") ?? "");

  function setPeriod(value: string) {
    setPeriodState(value);
    sync(value, sport, groupId);
  }
  function setSport(value: Sport | "") {
    setSportState(value);
    sync(period, value, groupId);
  }
  function setGroupId(value: string) {
    setGroupIdState(value);
    sync(period, sport, value);
  }
  function sync(nextPeriod: string, nextSport: Sport | "", nextGroup: string) {
    const params = new URLSearchParams();
    if (nextPeriod !== monthKey()) params.set("period", nextPeriod);
    if (nextSport) params.set("sport", nextSport);
    if (nextGroup) params.set("group", nextGroup);
    navigate(`/leaderboard${params.size ? `?${params}` : ""}`, { replace: true });
  }

  async function share() {
    // Built from the route, not from the address bar: a board link is meant to be pasted into a
    // club chat, and `shareUrl` is what makes that pasted link openable cold.
    const url = shareUrl(`/leaderboard${route.query.size ? `?${route.query}` : ""}`);
    if (navigator.share) {
      await navigator.share({ title: board.data ? `${board.data.scope_label} ${board.data.period_label}` : "Cyclebook boards", url }).catch(() => undefined);
      return;
    }
    await navigator.clipboard?.writeText(url);
    toast.success("Board link copied", { description: url });
  }

  const clubs = useAsync(() => (auth.status === "signed-in" ? endpoints.groups.mine() : Promise.resolve([])), [auth.status]);
  const board = useAsync(() => endpoints.leaderboard.read({ period, sport: sport || undefined, group_id: groupId || undefined }), [period, sport, groupId]);

  const rows = board.data?.rows ?? [];
  const top3 = rows.slice(0, 3);
  const rest = rows.slice(3);
  /* Bar heights are a share of the leader's points, so the podium is a chart of the same
     numbers the table below prints. A zero-point leader cannot happen (rows exist only with
     points), but the division is guarded anyway so the column falls back to equal height. */
  const leaderPoints = top3[0]?.points || 0;

  return (
    <div className="flex flex-col gap-6">
      {/*
        * The board opens on *you*: rank and points first, because that is the reason a
        * person checks a leaderboard, and the ranking below answers the second question.
        */}
      <header className="cb-hero">
        <span className="cb-hero-sweep" data-sweep aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="cb-hero-eyebrow">
            <Trophy className="size-3.5" aria-hidden="true" />
            Boards
          </p>
          <h1 className="cb-hero-title mt-2" data-page-heading>
            {board.data ? board.data.scope_label : "Who has been turning up"}
          </h1>
          <p className="cb-hero-sub mt-2">
            {board.data
              ? `${board.data.period_label} · attendance and hosting, ranked by points.`
              : "Attendance and hosting, club by club."}
          </p>
        </div>

        {board.data?.me && (
          <div className="flex items-center gap-4 sm:gap-5">
            <div className="flex flex-col gap-1">
              <span className="cb-hero-num">
                #<RollingNumber text={String(board.data.me.rank)} />
              </span>
              <span className="cb-hero-sub text-[11px] font-semibold uppercase tracking-[0.12em]">Your rank</span>
            </div>
            <span className="cb-hero-div" aria-hidden="true" />
            <div className="flex flex-col gap-1">
              <span className="cb-hero-num">
                <RollingNumber text={String(board.data.me.points)} />
                <span className="cb-hero-num-unit">pts</span>
              </span>
              <span className="cb-hero-sub text-[11px] font-semibold uppercase tracking-[0.12em]">
                Level {board.data.me.level}
              </span>
            </div>
          </div>
        )}

        <div className="flex w-full flex-wrap items-center gap-2 pt-1">
          <Button variant="outline" className="cb-hit cb-cta cb-ghost-btn" onClick={share}>
            <Share2 className="size-4" aria-hidden="true" />
            Share board
          </Button>
          {auth.me?.stats && (
            <span className="cb-num text-sm text-[var(--cb-chalk)] sm:hidden">
              {auth.me.stats.points} pts · level {auth.me.stats.level}
            </span>
          )}
        </div>
      </header>

      <section className="cb-card flex flex-wrap items-center gap-2 p-3" aria-label="Board filters">
        <div className="cb-seg" role="group" aria-label="Period">
          {[
            { id: monthKey(0), label: "This month" },
            { id: monthKey(1), label: "Last month" },
            { id: "all", label: "All time" },
          ].map((item) => (
            <button key={item.id} type="button" className={cn("cb-seg-item", period === item.id && "cb-seg-active")} aria-pressed={period === item.id} onClick={() => setPeriod(item.id)}>
              {item.label}
            </button>
          ))}
        </div>

        <div className="cb-seg" role="group" aria-label="Sport">
          <button type="button" className={cn("cb-seg-item", sport === "" && "cb-seg-active")} aria-pressed={sport === ""} onClick={() => setSport("")}>
            All sports
          </button>
          {SPORTS.map((item) => (
            <button key={item} type="button" className={cn("cb-seg-item", sport === item && "cb-seg-active")} aria-pressed={sport === item} onClick={() => setSport(item)}>
              {item}
            </button>
          ))}
        </div>

        <span className="cb-select-wrap min-w-[180px] flex-1">
          <select id="scope" className="cb-select" value={groupId} onChange={(event) => setGroupId(event.target.value)} aria-label="Board scope">
            <option value="">All of Cyclebook</option>
            {(clubs.data ?? []).map((club) => (
              <option key={club.id} value={club.id}>
                {club.name}
              </option>
            ))}
          </select>
        </span>
      </section>

      {board.error && !board.data ? (
        <PageError message={board.error} onRetry={board.reload} />
      ) : board.loading && rows.length === 0 ? (
        <PageLoading label="Building the board" />
      ) : rows.length === 0 ? (
        <EmptyState
          title="No scores for that combination yet"
          body="A board fills up as people check in to events. Try “All time”, or clear the sport filter."
          action={
            <Button
              variant="outline"
              className="cb-hit"
              onClick={() => {
                setPeriod("all");
                setSport("");
                setGroupId("");
              }}
            >
              Show everything
            </Button>
          }
        />
      ) : (
        <>
          <section aria-label="Top three" className="cb-podium grid grid-cols-3 items-end gap-2 sm:gap-3">
            {top3.map((row) => (
              <PodiumColumn key={row.user_id} row={row} share={leaderPoints ? row.points / leaderPoints : 1} units={units} />
            ))}
          </section>

          {rest.length > 0 && (
            <section aria-labelledby="full-board">
              <SectionHead id="full-board" title="Full board" hint={`${rows.length} ranked riders. Ties are broken by events attended.`} />
              <div className="cb-card overflow-x-auto">
                <table className="cb-table">
                  <caption className="sr-only">Ranking by points for {board.data?.period_label}</caption>
                  <thead>
                    <tr>
                      <th scope="col">#</th>
                      <th scope="col">Rider</th>
                      <th scope="col" className="text-right">Events</th>
                      <th scope="col" className="text-right">Distance</th>
                      <th scope="col" className="text-right">Level</th>
                      <th scope="col" className="text-right">Points</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rest.map((row) => (
                      <tr key={row.user_id} className={cn(row.is_me && "cb-table-me")}>
                        <td className="cb-num w-10 text-muted-foreground">{row.rank}</td>
                        <td>
                          <span className="flex items-center gap-2.5">
                            <Avatar name={row.display_name} seed={row.user_id} size="sm" />
                            <span className="min-w-0">
                              <span className="block truncate font-semibold">
                                {row.display_name}
                                {row.is_me && <span className="ml-1 text-xs font-normal text-muted-foreground">(you)</span>}
                              </span>
                              <span className="cb-num block text-xs text-muted-foreground">
                                {row.home_city || "—"} · {row.sport}
                              </span>
                            </span>
                          </span>
                        </td>
                        <td className="cb-num text-right">{row.events_attended}</td>
                        <td className="cb-num text-right">{formatDistance(row.distance_km, units)}</td>
                        <td className="cb-num text-right">{row.level}</td>
                        <td className="cb-num text-right font-bold">{row.points}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <WarningNote tone="info">
          <Info className="size-4 shrink-0" aria-hidden="true" />
          <span>Points are 20 for turning up, up to 60 more for distance covered, and 15 for hosting — counted once per event, from the check-in record.</span>
        </WarningNote>
      </div>
    </div>
  );
}

/**
 * One podium column.
 *
 * The rank is printed as a number and carried by the height, so the ordering never depends on the
 * medal icon or the lime; the sport rail is the same rail the ride cards use. `useBarRise` grows the
 * column once, which is what makes a 300-point lead look like a 300-point lead.
 */
function PodiumColumn({ row, share, units }: { row: LeaderboardRow; share: number; units: Profile["units"] }) {
  const bar = useRef<HTMLDivElement | null>(null);
  useBarRise(bar, true, "y");
  const height = Math.round(104 + 108 * Math.max(0.2, Math.min(1, share)));
  return (
    <div ref={bar} className={cn("cb-podium-bar", sportRail(row.sport), row.is_me && "cb-podium-me")} style={{ height }}>
      <span className="cb-podium-place">{row.rank}</span>
      <span className="flex items-center gap-2">
        <Avatar name={row.display_name} seed={row.user_id} size="sm" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] font-bold text-white">
            {row.display_name}
            {row.is_me && <span className="ml-1 text-[11px] font-normal text-[var(--cb-chalk)]">(you)</span>}
          </span>
          <span className="cb-hero-sub block truncate text-[11px]">
            {row.rank === 1 ? <Crown className="size-3" aria-hidden="true" /> : <Medal className="size-3" aria-hidden="true" />}
            {row.home_city || "—"}
          </span>
        </span>
      </span>
      <span className="cb-hero-num mt-1.5">
        <RollingNumber text={String(row.points)} />
        <span className="cb-hero-num-unit">pts</span>
      </span>
      <span className="cb-num mt-0.5 text-[11px] text-[var(--cb-chalk)]">
        {row.events_attended} ev · {formatDistance(row.distance_km, units)}
      </span>
    </div>
  );
}

