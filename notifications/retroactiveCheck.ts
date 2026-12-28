import pLimit from "p-limit";
import { JORFSearchItem } from "../entities/JORFSearchResponse.ts";
import { ExternalMessageOptions } from "../entities/Session.ts";
import People from "../models/People.ts";
import RetroactiveCheck, {
  IRetroactiveCheck,
  RetroactiveCheckKind
} from "../models/RetroactiveCheck.ts";
import User from "../models/User.ts";
import { MessageApp } from "../types.ts";
import { JORFtoDate } from "../utils/date.utils.ts";
import { logWarningForApps } from "../utils/debugLogger.ts";
import {
  callJORFSearchOrganisation,
  callJORFSearchPeople
} from "../utils/JORFSearch.utils.ts";
import { jorfSearchHealth } from "../utils/jorfSearchHealth.ts";
import umami from "../utils/umami.ts";
import { notifyOrganisationsUpdates } from "./organisationNotifications.ts";
import { notifyPeopleUpdates } from "./peopleNotifications.ts";

/*
 * JORFSearch edits records after publication (mostly to fix a defective name)
 * without any signal, and the daily run only fetches records by publication
 * day, so such a record never reaches the followers of the entity it now
 * belongs to. Each run re-reads the full JORFSearch history of a small,
 * rotating share of the followed people and organisations and notifies the
 * records that appeared since that app's previous check.
 */

const DEFAULT_DAILY_SHARE = 0.01;
const DEFAULT_MAX_PER_RUN = 200;
const DEFAULT_MAX_DURATION_MS = 3 * 60 * 1000;

// Lookups run after the daily sends, so the records they find reach WhatsApp
// users minutes after the run started. A user with less than this left of
// their 24h window is routed to the pending path rather than sent a free
// message the send guard could still skip.
const RETROACTIVE_WINDOW_HEADROOM_MS = 10 * 60 * 1000;

// JORFSearch lookups in flight at once for one app's check.
const LOOKUP_CONCURRENCY = 2;

// The capped-rotation warning describes a standing configuration choice, so it
// is repeated only when the lookups it calls for change, or after this delay.
const CAP_WARNING_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
const capWarnings = new Map<string, { wanted: number; at: number }>();

export function resetRetroactiveCheckWarnings(): void {
  capWarnings.clear();
}

function shouldWarnAboutCap(
  app: MessageApp,
  kind: RetroactiveCheckKind,
  wanted: number,
  now: number
): boolean {
  const key = `${app}:${kind}`;
  const last = capWarnings.get(key);
  if (last?.wanted === wanted && now - last.at < CAP_WARNING_INTERVAL_MS) {
    return false;
  }
  capWarnings.set(key, { wanted, at: now });
  return true;
}

export interface RetroactiveCheckSettings {
  // Share of the followed entities of each kind checked per run: 0.01 rotates
  // through all of them in 100 runs. 0 disables the check.
  dailyShare: number;
  // Upper bound on JORFSearch lookups per kind and per run.
  maxPerRun: number;
  // Wall-clock budget for the lookups of one app, both kinds together. Entities
  // left unchecked when it runs out stay first in line for the next run.
  maxDurationMs: number;
}

function parseSetting(
  raw: string | undefined,
  fallback: number,
  isValid: (n: number) => boolean
): number {
  if (raw == null || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && isValid(parsed) ? parsed : fallback;
}

export function readRetroactiveCheckSettings(
  env: NodeJS.ProcessEnv = process.env
): RetroactiveCheckSettings {
  return {
    dailyShare: parseSetting(
      env.RETROACTIVE_CHECK_DAILY_SHARE,
      DEFAULT_DAILY_SHARE,
      (n) => n >= 0 && n <= 1
    ),
    maxPerRun: parseSetting(
      env.RETROACTIVE_CHECK_MAX_PER_RUN,
      DEFAULT_MAX_PER_RUN,
      (n) => Number.isInteger(n) && n >= 0
    ),
    maxDurationMs: parseSetting(
      env.RETROACTIVE_CHECK_MAX_DURATION_MS,
      DEFAULT_MAX_DURATION_MS,
      (n) => Number.isInteger(n) && n > 0
    )
  };
}

/**
 * Number of entities to check this run. `capped` is set when `maxPerRun` is
 * what limits it, i.e. a full rotation takes longer than `1 / dailyShare` runs.
 */
export function retroactiveCheckBudget(
  followedCount: number,
  settings: RetroactiveCheckSettings
): { budget: number; wanted: number; capped: boolean } {
  if (followedCount === 0 || settings.dailyShare === 0) {
    return { budget: 0, wanted: 0, capped: false };
  }
  const wanted = Math.ceil(followedCount * settings.dailyShare);
  const budget = Math.min(wanted, settings.maxPerRun);
  return { budget, wanted, capped: budget < wanted };
}

/**
 * Splits one entity's current JORFSearch history against what is known of it.
 *
 * A record is notified when all of these hold:
 * - it was first seen after `app`'s previous check (now, or by another app),
 * - it is dated before that check, so the daily run already had its chance
 *   to fetch it and later records are left to the daily run,
 * - it is not part of this run's daily records, which notify it already.
 */
export function selectRetroactiveRecords(
  items: JORFSearchItem[],
  state: Pick<IRetroactiveCheck, "baselineAt" | "seen" | "checkedAt">,
  app: MessageApp,
  now: Date,
  dailySourceIds: ReadonlySet<string>
): { records: JORFSearchItem[]; newIds: string[] } {
  const firstSeen = new Map<string, number>();
  for (const { id, at } of state.seen) {
    const t = new Date(at).getTime();
    const known = firstSeen.get(id);
    if (known === undefined || t < known) firstSeen.set(id, t);
  }

  const previousCheck = new Date(
    state.checkedAt[app] ?? state.baselineAt
  ).getTime();

  const newIds = [...new Set(items.map((i) => i.source_id))].filter(
    (id) => !firstSeen.has(id)
  );

  const records = items.filter((item) => {
    const seenAt = firstSeen.get(item.source_id) ?? now.getTime();
    return (
      seenAt > previousCheck &&
      JORFtoDate(item.source_date).getTime() < previousCheck &&
      !dailySourceIds.has(item.source_id)
    );
  });

  return { records, newIds };
}

async function followedRefs(
  kind: RetroactiveCheckKind,
  app: MessageApp
): Promise<string[]> {
  const filter = { messageApp: app, status: "active" as const };
  const refs: unknown[] =
    kind === "people"
      ? await User.distinct("followedPeople.peopleId", filter)
      : await User.distinct("followedOrganisations.wikidataId", filter);
  return refs.map((r) => String(r));
}

/** The `budget` refs `app` checked longest ago, never-checked ones first. */
async function dueRefs(
  kind: RetroactiveCheckKind,
  app: MessageApp,
  refs: string[],
  budget: number
): Promise<string[]> {
  const states = await RetroactiveCheck.find(
    { kind, ref: { $in: refs } },
    { ref: 1, checkedAt: 1 }
  ).lean();
  const lastCheck = new Map<string, number>(
    states.map((s) => [
      s.ref,
      s.checkedAt[app] != null
        ? new Date(s.checkedAt[app]).getTime()
        : -Infinity
    ])
  );
  return [...refs]
    .sort(
      (a, b) =>
        (lastCheck.get(a) ?? -Infinity) - (lastCheck.get(b) ?? -Infinity)
    )
    .slice(0, budget);
}

interface EntityLookup {
  items: JORFSearchItem[];
  label: string;
}

interface PersonName {
  nom: string;
  prenom: string;
}

/**
 * The People names and check states of a batch of refs, loaded in one query
 * each. A ref missing from a map has no People document or no state yet.
 */
export interface PreloadedEntities {
  people: Map<string, PersonName>;
  states: Map<string, IRetroactiveCheck>;
}

async function preloadEntities(
  kind: RetroactiveCheckKind,
  refs: string[]
): Promise<PreloadedEntities> {
  const [people, states] = await Promise.all([
    kind === "people"
      ? People.find({ _id: { $in: refs } }, { nom: 1, prenom: 1 }).lean()
      : Promise.resolve([]),
    RetroactiveCheck.find({ kind, ref: { $in: refs } }).lean()
  ]);
  return {
    people: new Map(
      people.map((p) => [p._id.toString(), { nom: p.nom, prenom: p.prenom }])
    ),
    states: new Map(states.map((st) => [st.ref, st]))
  };
}

async function lookupEntity(
  kind: RetroactiveCheckKind,
  ref: string,
  app: MessageApp,
  preloaded: PreloadedEntities
): Promise<EntityLookup | null> {
  if (kind === "people") {
    const person = preloaded.people.get(ref);
    if (person == null) return null;
    const label = `${person.prenom} ${person.nom}`;
    const items = await callJORFSearchPeople(label, app);
    return items == null ? null : { items, label };
  }
  const items = await callJORFSearchOrganisation(ref, app);
  return items == null ? null : { items, label: ref };
}

export interface EntityCheck {
  records: JORFSearchItem[];
  vanished: string | null;
  // Records what was seen and when `app` checked. The caller runs it once the
  // records are delivered: an entity whose delivery failed then stays due and
  // offers the same records again on its next check.
  commit: () => Promise<void>;
}

/**
 * Checks one entity for `app`. Returns null when it could not be looked up, so
 * it stays due. `preloaded` must hold the People name and the check state of
 * `ref` when they exist.
 */
export async function checkEntity(
  kind: RetroactiveCheckKind,
  ref: string,
  app: MessageApp,
  now: Date,
  dailySourceIds: ReadonlySet<string>,
  preloaded: PreloadedEntities
): Promise<EntityCheck | null> {
  const lookup = await lookupEntity(kind, ref, app, preloaded);
  if (lookup == null) return null;

  const state = preloaded.states.get(ref) ?? null;
  if (state == null) {
    // First check ever: the whole history is the baseline, nothing is new.
    const commit = async () => {
      await RetroactiveCheck.updateOne(
        { kind, ref },
        {
          $setOnInsert: {
            baselineAt: now,
            seen: [...new Set(lookup.items.map((i) => i.source_id))].map(
              (id) => ({ id, at: now })
            )
          },
          $set: { [`checkedAt.${app}`]: now }
        },
        { upsert: true }
      );
    };
    return { records: [], vanished: null, commit };
  }

  const { records, newIds } = selectRetroactiveRecords(
    lookup.items,
    state,
    app,
    now,
    dailySourceIds
  );

  const commit = async () => {
    await RetroactiveCheck.updateOne(
      { kind, ref },
      {
        $push: { seen: { $each: newIds.map((id) => ({ id, at: now })) } },
        $set: { [`checkedAt.${app}`]: now }
      }
    );
  };

  // A person JORFSearch knew of and now returns nothing for was most likely
  // renamed: People are matched by name, so their followers stop getting
  // notifications until the follow is moved to the corrected name.
  const vanished =
    kind === "people" && lookup.items.length === 0 && state.seen.length > 0
      ? lookup.label
      : null;

  return { records, vanished, commit };
}

function dedupeRecords(records: JORFSearchItem[]): JORFSearchItem[] {
  const unique = new Map<string, JORFSearchItem>();
  for (const record of records) unique.set(JSON.stringify(record), record);
  return [...unique.values()];
}

export interface RetroactiveCheckSummary {
  kind: RetroactiveCheckKind;
  followed: number;
  checked: number;
  records: number;
  vanished: string[];
  // The duration budget ran out before every due entity was looked up.
  outOfTime: boolean;
}

async function runKind(
  kind: RetroactiveCheckKind,
  app: MessageApp,
  messageAppsOptions: ExternalMessageOptions,
  dailySourceIds: ReadonlySet<string>,
  settings: RetroactiveCheckSettings,
  deadline: number
): Promise<RetroactiveCheckSummary> {
  const refs = await followedRefs(kind, app);
  const { budget, wanted, capped } = retroactiveCheckBudget(
    refs.length,
    settings
  );
  const summary: RetroactiveCheckSummary = {
    kind,
    followed: refs.length,
    checked: 0,
    records: 0,
    vanished: [],
    outOfTime: false
  };
  if (budget === 0) return summary;

  if (capped && shouldWarnAboutCap(app, kind, wanted, Date.now())) {
    await logWarningForApps(
      [app],
      `Retroactive check: ${String(refs.length)} followed ${kind} call for ${String(wanted)} lookups per run, capped at ${String(settings.maxPerRun)} (RETROACTIVE_CHECK_MAX_PER_RUN): a full rotation takes ${String(Math.ceil(refs.length / settings.maxPerRun))} runs.`
    );
  }

  const due = await dueRefs(kind, app, refs, budget);
  const preloaded = await preloadEntities(kind, due);

  // Lookups start in `due` order. The first one refused, because JORFSearch is
  // down (each remaining lookup would fail for nothing) or the duration budget
  // is spent, stops every later one; lookups already in flight finish. A
  // lookup that throws stops the later ones too, then fails the check once
  // the in-flight ones have settled.
  let stopped = false;
  const limit = pLimit(LOOKUP_CONCURRENCY);
  const settled = await Promise.allSettled(
    due.map((ref) =>
      limit(async () => {
        if (stopped) return null;
        if (!jorfSearchHealth.isHealthy()) {
          stopped = true;
          return null;
        }
        if (Date.now() >= deadline) {
          stopped = true;
          summary.outOfTime = true;
          return null;
        }
        try {
          const result = await checkEntity(
            kind,
            ref,
            app,
            new Date(),
            dailySourceIds,
            preloaded
          );
          if (result?.records.length === 0) await result.commit();
          return result;
        } catch (error) {
          stopped = true;
          throw error;
        }
      })
    )
  );
  const failure = settled.find(
    (outcome): outcome is PromiseRejectedResult => outcome.status === "rejected"
  );
  if (failure != null) throw failure.reason;
  const results = settled.map((outcome) =>
    outcome.status === "fulfilled" ? outcome.value : null
  );

  const found: JORFSearchItem[] = [];
  const keys = new Set<string>();
  const pendingCommits: (() => Promise<void>)[] = [];
  due.forEach((ref, i) => {
    const result = results[i];
    if (result == null) return;
    summary.checked++;
    if (result.vanished != null) summary.vanished.push(result.vanished);
    if (result.records.length > 0) {
      found.push(...result.records);
      keys.add(ref);
      pendingCommits.push(result.commit);
    }
  });

  const records = dedupeRecords(found);
  summary.records = records.length;

  if (summary.vanished.length > 0) {
    await logWarningForApps(
      [app],
      `Retroactive check: JORFSearch no longer returns any record for these followed people, their name was probably corrected: ${summary.vanished.join(", ")}. Their followers get no notification until the follow is moved to the corrected name.`
    );
  }

  if (records.length > 0) {
    const notify =
      kind === "people" ? notifyPeopleUpdates : notifyOrganisationsUpdates;
    // The lookups run after the daily sends: the 24h window is judged on the
    // clock of this delivery. The handlers move no cursor on this path, so the
    // coverage argument is unused.
    const sendNow = new Date();
    await notify(
      records,
      [app],
      messageAppsOptions,
      sendNow,
      undefined,
      false,
      sendNow,
      {
        keys,
        windowHeadroomMs: RETROACTIVE_WINDOW_HEADROOM_MS
      }
    );
  }
  for (const commit of pendingCommits) await commit();

  return summary;
}

/**
 * Runs the retroactive check for one app: a rotating share of its followed
 * people, then of its followed organisations.
 *
 * `dailySourceIds` holds the source ids of this run's daily records, which the
 * regular handlers deliver already.
 */
export async function runRetroactiveCheck(
  app: MessageApp,
  messageAppsOptions: ExternalMessageOptions,
  dailySourceIds: ReadonlySet<string>,
  settings: RetroactiveCheckSettings = readRetroactiveCheckSettings()
): Promise<RetroactiveCheckSummary[]> {
  const deadline = Date.now() + settings.maxDurationMs;
  const summaries: RetroactiveCheckSummary[] = [];
  for (const kind of ["people", "organisation"] as const) {
    const summary = await runKind(
      kind,
      app,
      messageAppsOptions,
      dailySourceIds,
      settings,
      deadline
    );
    summaries.push(summary);
    if (summary.checked > 0) {
      await umami.logAsync({
        event: "/retroactive-check",
        messageApp: app,
        payload: {
          kind,
          followed_nb: summary.followed,
          checked_nb: summary.checked,
          records_nb: summary.records,
          vanished_nb: summary.vanished.length,
          out_of_time: summary.outOfTime
        }
      });
    }
  }
  return summaries;
}
