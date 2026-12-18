import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { clearMemo, DataCache } from "../src/cache";
import { EspnClient, espnCheckAvailability, espnLeagueContext, espnOptimizeLineup, type EspnDeps } from "../src/espn";

// Anonymized, slimmed responses from a private ESPN league captured on 2026-10-06 (week 5).
// The owner's SWID is replaced with a fake one; other teams are renamed.
const fx = (name: string) => readFileSync(join(__dirname, "fixtures", name), "utf8");
const SWID = "{00000000-0000-0000-0000-000000000007}";
const bulk = new Map<string, string>(JSON.parse(fx("cache_bulk.json")).map((e: any) => [e.key, e.value]));

const POOL: Record<string, { onTeamId: number; status: string }> = {
  "4430807": { onTeamId: 3, status: "ONTEAM" }, // Bijan Robinson
  "4426348": { onTeamId: 7, status: "ONTEAM" }, // Jayden Daniels
  "4431452": { onTeamId: 0, status: "WAIVERS" }, // Drake Maye
};

function makeDeps(opts: { status?: number; now?: string } = {}) {
  const calls: Array<{ url: string; filter?: any; cookie?: string }> = [];
  const fetcher = async (url: string, init: RequestInit) => {
    const h = init.headers as Record<string, string>;
    const filter = h["x-fantasy-filter"] ? JSON.parse(h["x-fantasy-filter"]) : undefined;
    calls.push({ url, filter, cookie: h.Cookie });
    if (opts.status) return new Response("{}", { status: opts.status });
    const views = new URL(url).searchParams.getAll("view");
    if (views.includes("mSettings")) return new Response(fx("espn/base.json"));
    if (views.includes("mRoster")) return new Response(fx("espn/roster_7.json"));
    if (views.includes("mMatchupScore")) return new Response(fx("espn/matchups.json"));
    if (views.includes("mPendingTransactions")) return new Response(fx("espn/pending.json"));
    if (views.includes("kona_player_info")) {
      const ids: number[] = filter.players.filterIds.value;
      const players = JSON.parse(bulk.get("espn:players")!).data;
      return new Response(JSON.stringify({
        players: ids.map((id) => ({
          id, ...POOL[String(id)],
          player: { id, fullName: players[String(id)][0], defaultPositionId: 1, proTeamId: 0, eligibleSlots: [0], stats: [] },
        })),
      }));
    }
    return new Response("not found", { status: 404 });
  };
  const cfg = { s2: "fake-s2", swid: SWID, leagues: ["2077966273"] };
  const deps: EspnDeps = {
    espn: new EspnClient(cfg, fetcher),
    cfg,
    cache: new DataCache({ get: async (k: string) => bulk.get(k) ?? null }),
    now: () => new Date(opts.now ?? "2026-10-06T20:00:00Z"),
  };
  return { deps, calls };
}

beforeEach(() => clearMemo());

describe("ESPN prototype", () => {
  it("independent review: keeps a lock-unknown excluded ESPN starter", async () => {
    const { deps } = makeDeps();
    const get = deps.cache.kv.get.bind(deps.cache.kv);
    deps.cache.kv.get = async (key, type) => key === "schedule:2026" ? null : get(key, type);
    const r: any = await espnOptimizeLineup(deps, "", ["Jonathan Taylor"]);
    expect(r.changes.bench.map((p: any) => p.name)).not.toContain("Jonathan Taylor");
    expect(r.locked_exclusions.map((p: any) => p.name)).toContain("Jonathan Taylor");
  });
  it("independent review: surfaces cache warnings and missing kickoffs for ESPN", async () => {
    const { deps } = makeDeps();
    const get = deps.cache.kv.get.bind(deps.cache.kv);
    deps.cache.kv.get = async (key, type) => {
      const text = await get(key, type);
      if (!text) return text;
      const c = JSON.parse(text);
      if (key === "meta") c.warnings = ["ESPN week 5: test failed refresh"];
      if (key === "schedule:2026") c.data = c.data.map((g: any) => g.week === 5 ? {...g, kickoff: null} : g);
      return JSON.stringify(c);
    };
    const r: any = await espnLeagueContext(deps, "");
    expect(r.data_gaps.join(" ")).toMatch(/test failed refresh/);
    expect(r.data_gaps.join(" ")).toMatch(/no kickoff time/);
  });
  it("independent review: gain is unknown if an unprojected excluded ESPN starter is replaced", async () => {
    const { deps } = makeDeps();
    const league = deps.espn.league.bind(deps.espn);
    deps.espn.league = async (...args) => {
      const data = await league(...args);
      if (args[1].includes("mRoster")) {
        for (const team of data.teams) for (const e of team.roster?.entries ?? []) {
          const p = e.playerPoolEntry.player;
          if (p.fullName === "Jonathan Taylor") p.stats = p.stats.filter((s: any) => !(s.statSourceId === 1 && s.statSplitTypeId === 1 && s.seasonId === 2026));
        }
      }
      return data;
    };
    const r: any = await espnOptimizeLineup(deps, "", ["Jonathan Taylor"]);
    expect(r.current_projected).toBeNull();
    expect(r.gain).toBeNull();
  });
  it("finds my team by SWID and names pending waiver claims", async () => {
    const { deps, calls } = makeDeps();
    const r: any = await espnLeagueContext(deps, "");
    expect(r.my_team).toMatchObject({ team_id: 7, team_name: "Let Him Cook", record: "2-2" });
    expect(r.matchup).toMatchObject({ bye: false, opponent: "League Mate 2", opponent_team_id: 2 });
    expect(r.rules).toMatchObject({ teams: 8, reception_points: 1, acquisition_type: "WAIVERS_TRADITIONAL" });
    const items = r.my_pending_transactions.flatMap((t: any) => t.items.map((i: any) => `${i.type} ${i.player}`));
    expect(items).toEqual(expect.arrayContaining(["ADD Cowboys D/ST", "DROP Ravens D/ST", "ADD Drake Maye", "DROP Bryce Young"]));
    expect(calls.every((c) => c.cookie === `espn_s2=fake-s2; SWID=${SWID}`)).toBe(true);
  });

  it("handles a playoff bye, where ESPN's matchup has no away side", async () => {
    const { deps } = makeDeps();
    const league = deps.espn.league.bind(deps.espn);
    deps.espn.league = async (...args) => {
      const data = await league(...args);
      if (args[1].includes("mMatchupScore")) {
        const mine = data.schedule.find((g: any) => g.matchupPeriodId === 5 && g.home.teamId === 7);
        delete mine.away;
        mine.playoffTierType = "WINNERS_BRACKET";
      }
      return data;
    };
    const r: any = await espnLeagueContext(deps, "");
    expect(r.matchup).toMatchObject({ bye: true, opponent: null, opponent_team_id: null, opponent_points: null });
    expect(r.my_team.team_id).toBe(7);
  });

  it("benches a bye-week QB for the healthy bench QB", async () => {
    const { deps } = makeDeps();
    const r: any = await espnOptimizeLineup(deps, "");
    expect(r.changes.start.map((p: any) => p.name)).toEqual(["Jayden Daniels"]);
    expect(r.changes.bench.map((p: any) => p.name)).toEqual(["Bryce Young"]);
    expect(r.gain).toBeCloseTo(20.48, 2);
    const young = r.flagged_players.find((p: any) => p.name === "Bryce Young");
    expect(young).toMatchObject({ team: "CAR", bye: true });
  });

  it("reads this season's projection, not an earlier season's", async () => {
    const r: any = await espnLeagueContext(makeDeps().deps, "");
    // The fixture lists Jonathan Taylor's 2025 season projection (288.8) before 2026's.
    expect(r.my_team.roster.find((p: any) => p.name === "Jonathan Taylor").season_proj).toBe(246.7);
  });

  it("keeps an excluded starter whose game has started, and reports unmatched names", async () => {
    const { deps } = makeDeps({ now: "2026-10-13T18:00:00Z" });
    const r: any = await espnOptimizeLineup(deps, "", ["Jonathan Taylor", "Not A Player"]);
    expect(r.changes.bench.map((p: any) => p.name)).not.toContain("Jonathan Taylor");
    expect(r.locked_exclusions.map((p: any) => p.name)).toEqual(["Jonathan Taylor"]);
    expect(r.unresolved_exclusions).toEqual(["Not A Player"]);
  });

  it("benches an excluded starter whose game has not started", async () => {
    const r: any = await espnOptimizeLineup(makeDeps().deps, "", ["jonathan taylor"]);
    expect(r.changes.bench.map((p: any) => p.name)).toContain("Jonathan Taylor");
    expect(r.unresolved_exclusions).toEqual([]);
  });

  it("flags a stale schedule only once it is stale", async () => {
    const fresh: any = await espnLeagueContext(makeDeps().deps, "");
    expect(fresh.data_gaps.join(" ")).not.toMatch(/stale/);
    clearMemo();
    const stale: any = await espnLeagueContext(makeDeps({ now: "2026-10-13T18:00:00Z" }).deps, "");
    expect(stale.data_gaps).toContain("schedule cache is stale (fetched 2026-10-06T21:29:21.532Z).");
  });

  it("resolves names from the cached ESPN index and queries status by id", async () => {
    const { deps, calls } = makeDeps();
    const r: any = await espnCheckAvailability(deps, "", ["Bijan Robinson", "Drake Maye", "Jayden Daniels", "Robinson"]);
    const byQuery = Object.fromEntries(r.results.map((x: any) => [x.query, x]));
    expect(byQuery["Bijan Robinson"]).toMatchObject({ status: "ok", available: false, rostered_by: "League Mate 3" });
    expect(byQuery["Drake Maye"]).toMatchObject({ status: "ok", available: true, on_waivers: true });
    expect(byQuery["Jayden Daniels"].rostered_by).toBe("me");
    expect(byQuery["Robinson"].status).toBe("ambiguous");
    const kona = calls.find((c) => c.url.includes("kona_player_info"))!;
    expect(kona.filter.players.filterIds.value.sort()).toEqual([4426348, 4430807, 4431452]);
  });

  it("explains expired cookies", async () => {
    const { deps } = makeDeps({ status: 401 });
    await expect(espnLeagueContext(deps, "")).rejects.toThrow(/session cookies/);
  });
});
