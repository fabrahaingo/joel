import {
  cleanJORFItems,
  JORFSearchItem,
  JORFSearchItemCleaningStats,
  JORFSearchResponse,
  mergeJORFSearchItemCleaningStats
} from "../entities/JORFSearchResponse.ts";
import { ISession, MessageApp, WikidataId } from "../types.ts";
import axios, { AxiosResponse, InternalAxiosRequestConfig } from "axios";
import umami from "./umami.ts";
import {
  JORFSearchPublication,
  saveMetaPublications
} from "../entities/JORFSearchResponseMeta.ts";
import { FunctionTags } from "../entities/FunctionTags.ts";
import { dateToString, JORFtoDate } from "./date.utils.ts";
import { logError, logErrorForApps, logWarning } from "./debugLogger.ts";
import { IPublication, Publication } from "../models/Publication.ts";
import {
  assertJsonPayload,
  INTERACTIVE_REQUEST_TIMEOUT_MS,
  INTERACTIVE_RETRY_MAX,
  REQUEST_TIMEOUT_MS,
  RETRY_MAX,
  shouldRetry,
  waitBeforeRetry
} from "./httpRetry.utils.ts";
import { fetchLegifranceMetaDay } from "./legifrance.utils.ts";
import { jorfSearchHealth } from "./jorfSearchHealth.ts";
import { stripMarkdown } from "./text.utils.ts";

// Per Wikimedia policy, provide a descriptive agent with contact info.
const USER_AGENT = "JOEL/1.0 (contact@joel-officiel.fr)";

const JORFSEARCH_CALLS_CONCURRENCY = 1;

/**
 * Consecutive fully-failed chunks before the remaining days of a range are
 * abandoned. One failed day is a routine hiccup, and with a chunk of
 * {@link JORFSEARCH_CALLS_CONCURRENCY} day it must not condemn a whole
 * backfill; a run of them means the source is down and each further day would
 * burn `RETRY_MAX + 1` attempts against it for nothing.
 */
const CONSECUTIVE_FAILED_CHUNKS_BEFORE_ABANDON = 3;

const jorfAxios = axios.create({
  timeout: REQUEST_TIMEOUT_MS,
  headers: { "User-Agent": USER_AGENT }
});

// Extend the InternalAxiosRequestConfig with the res field
interface CustomInternalAxiosRequestConfig extends InternalAxiosRequestConfig {
  res?: {
    responseUrl?: string;
  };
  responseURL?: string;
}

type JORFSearchRequestKind =
  | "people"
  | "organisation"
  | "function_tag"
  | "date"
  | "wikidata"
  | "reference"
  | "meta";

function logJORFSearchError(
  errorType: JORFSearchRequestKind,
  messageApp?: MessageApp
) {
  umami.log({
    event: "/jorfsearch-error",
    messageApp,
    payload: { [errorType]: true }
  });
}

export interface JORFSearchRequestOptions {
  /** Called before each retry, e.g. to keep a typing indicator alive. */
  onRetry?: () => void;
  /**
   * A user is waiting on the answer: use the interactive budget, with fewer
   * retries ({@link INTERACTIVE_RETRY_MAX}, {@link INTERACTIVE_REQUEST_TIMEOUT_MS}).
   */
  interactive?: boolean;
  /**
   * Serve and store the answer in the short-lived people cache (see
   * {@link callJORFSearchPeople}). Only for lookups shown to a user: the
   * notification pipeline must always see fresh data.
   */
  cache?: boolean;
}

/**
 * Options for a lookup made on behalf of a user waiting in a chat: the short
 * interactive retry budget, and the typing indicator re-sent on each retry
 * (it lapses after a few seconds).
 */
export const keepTypingWhileRetrying = (
  session: Pick<ISession, "sendTypingAction">
): JORFSearchRequestOptions => ({
  interactive: true,
  onRetry: () => {
    session.sendTypingAction();
  }
});

interface RequestWithRetryParams<T> {
  kind: JORFSearchRequestKind;
  messageApps: MessageApp[];
  /** Alert raised for an error that is not worth retrying. */
  errorLabel: string;
  /** Sends one attempt, bounded by `timeoutMs`. */
  request: (timeoutMs: number) => Promise<T>;
  options?: JORFSearchRequestOptions;
  /** Upstream named in the alert; anything but JORFSearch leaves its health alone. */
  upstream?: "JORFSearch" | "Wikidata";
}

/**
 * Runs `request` with the retry budget its options ask for (interactive or
 * full) and reports its outcome to {@link jorfSearchHealth}.
 *
 * Once an outage is known, a request gets a single attempt: it doubles as the
 * probe that detects the recovery, and spares the user the full back-off
 * against a host that is already known to be down. A request that runs out of
 * attempts is reported through the health tracker, which alerts once per
 * outage; an error that is not worth retrying is a bug and is alerted as is.
 */
async function requestWithRetry<T>({
  kind,
  messageApps,
  errorLabel,
  request,
  options,
  upstream = "JORFSearch"
}: RequestWithRetryParams<T>): Promise<T | null> {
  const tracksHealth = upstream === "JORFSearch";
  const interactive = options?.interactive === true;
  const timeoutMs = interactive
    ? INTERACTIVE_REQUEST_TIMEOUT_MS
    : REQUEST_TIMEOUT_MS;
  const maxAttempts =
    tracksHealth && !jorfSearchHealth.isHealthy()
      ? 1
      : (interactive ? INTERACTIVE_RETRY_MAX : RETRY_MAX) + 1;

  for (let attempt = 1; ; attempt++) {
    let result: T;
    try {
      result = await request(timeoutMs);
    } catch (error) {
      if (!shouldRetry(error)) {
        await logErrorForApps(messageApps, errorLabel, error);
        return null;
      }
      if (attempt < maxAttempts) {
        options?.onRetry?.();
        await waitBeforeRetry(attempt - 1);
        continue;
      }

      logJORFSearchError(
        kind,
        messageApps.length === 1 ? messageApps[0] : undefined
      );
      const description = `request failed after ${String(attempt)} attempt${attempt > 1 ? "s" : ""}`;
      if (tracksHealth) {
        await jorfSearchHealth.recordFailure(
          messageApps,
          `${kind} ${description}`,
          error
        );
      } else {
        await logErrorForApps(messageApps, `${upstream} ${description}`, error);
      }
      return null;
    }
    if (tracksHealth) await jorfSearchHealth.recordSuccess();
    return result;
  }
}

/**
 * People lookups shown to users, keyed by {@link peopleCacheKey}. A search
 * followed by "Suivre" or "Historique complet" asks for the same name within
 * seconds; each upstream call takes 0.3 to 2 s.
 */
const PEOPLE_CACHE_TTL_MS = 5 * 60 * 1000;
const PEOPLE_CACHE_MAX_ENTRIES = 500;
// Map order is the eviction order: a hit moves its entry to the end.
const peopleCache = new Map<
  string,
  { items: JORFSearchItem[]; storedAt: number }
>();
const peopleInFlight = new Map<string, Promise<PeopleLookup | null>>();

interface PeopleLookup {
  items: JORFSearchItem[];
  /** JORFSearch redirected the name to the person's canonical spelling. */
  redirected: boolean;
}

/** Test seam: empties the people cache. */
export function resetJORFSearchPeopleCache(): void {
  peopleCache.clear();
  peopleInFlight.clear();
}

/**
 * The path of the request URL itself: two names share an entry only when they
 * fetch the same URL, so no spelling can store its answer under another one.
 */
function peopleCacheKey(peopleName: string): string {
  return new URL(getJORFSearchLinkPeople(peopleName)).pathname;
}

function readPeopleCache(key: string): JORFSearchItem[] | null {
  const entry = peopleCache.get(key);
  if (entry === undefined) return null;
  peopleCache.delete(key);
  if (Date.now() - entry.storedAt >= PEOPLE_CACHE_TTL_MS) return null;
  peopleCache.set(key, entry);
  return [...entry.items];
}

function writePeopleCache(key: string, items: JORFSearchItem[]): void {
  peopleCache.delete(key);
  peopleCache.set(key, { items, storedAt: Date.now() });
  while (peopleCache.size > PEOPLE_CACHE_MAX_ENTRIES) {
    const oldest = peopleCache.keys().next().value;
    if (oldest === undefined) break;
    peopleCache.delete(oldest);
  }
}

/**
 * Fetches the JORFSearch records of a person.
 *
 * With `options.cache`, an answer less than {@link PEOPLE_CACHE_TTL_MS} old is
 * served from memory, and concurrent lookups of the same name share one
 * request. Failures (`null`) are never stored. When JORFSearch redirects the
 * name to the person's canonical spelling, the answer is stored under that
 * spelling too, since the follow-up commands use it.
 */
export async function callJORFSearchPeople(
  peopleName: string,
  messageApp: MessageApp,
  options?: JORFSearchRequestOptions
): Promise<JORFSearchItem[] | null> {
  if (options?.cache !== true) {
    return (
      (await fetchJORFSearchPeople(peopleName, messageApp, options))?.items ??
      null
    );
  }

  // One spelling for both the request and the key: any whitespace (including
  // the invisible kinds a URL keeps percent-encoded) becomes a single space.
  const name = peopleName.replace(/\s+/g, " ");
  const key = peopleCacheKey(name);
  const cached = readPeopleCache(key);
  if (cached !== null) return cached;

  let pending = peopleInFlight.get(key);
  if (pending === undefined) {
    pending = fetchJORFSearchPeople(name, messageApp, options);
    peopleInFlight.set(key, pending);
    try {
      const lookup = await pending;
      if (lookup !== null) {
        writePeopleCache(key, lookup.items);
        if (lookup.redirected && lookup.items.length > 0) {
          const { prenom, nom } = lookup.items[0];
          writePeopleCache(peopleCacheKey(`${prenom} ${nom}`), lookup.items);
        }
      }
    } finally {
      peopleInFlight.delete(key);
    }
  }
  const lookup = await pending;
  return lookup === null ? null : [...lookup.items];
}

async function fetchJORFSearchPeople(
  peopleName: string,
  messageApp: MessageApp,
  options?: JORFSearchRequestOptions
): Promise<PeopleLookup | null> {
  return await requestWithRetry<PeopleLookup | null>({
    kind: "people",
    messageApps: [messageApp],
    errorLabel: "Error in callJORFSearchPeople",
    options,
    request: (timeout) =>
      jorfAxios
        .get<JORFSearchResponse>(getJORFSearchLinkPeople(peopleName, true), {
          timeout
        })
        .then(async (res1: AxiosResponse<JORFSearchResponse>) => {
          if (res1.data === null) {
            logJORFSearchError("people", messageApp);
            console.log("JORFSearch request for people returned null");
            return null;
          } // If an error occurred
          if (typeof res1.data !== "string") {
            const cleanedItems = cleanJORFItems(res1.data);
            umami.log({
              event: "/jorfsearch-request-people",
              messageApp,
              payload: { ...cleanedItems.processingStats }
            });
            return { items: cleanedItems.cleanItems, redirected: false };
          } // If it worked

          // If the peopleName had nom/prenom inverted or bad formatting:
          // we need to call JORFSearch again with the response url in the correct format

          const request = res1.request as CustomInternalAxiosRequestConfig;
          const responseUrl = request.res?.responseUrl ?? request.responseURL; // Node (follow-redirects) // Browser

          if (typeof responseUrl === "string" && responseUrl.length) {
            // ensure ?format=JSON is present idempotently
            const url = responseUrl.includes("?")
              ? `${responseUrl}${/([?&])format=JSON\b/.test(responseUrl) ? "" : "&format=JSON"}`
              : `${responseUrl}?format=JSON`;

            umami.log({
              event: "/jorfsearch-request-people-formatted",
              messageApp
            });
            const res2 = await jorfAxios.get<JORFSearchResponse>(url, {
              timeout
            });
            if (res2.data && typeof res2.data !== "string") {
              const cleanedItems = cleanJORFItems(res2.data);
              umami.log({
                event: "/jorfsearch-request-people",
                messageApp,
                payload: { ...cleanedItems.processingStats }
              });
              return { items: cleanedItems.cleanItems, redirected: true };
            }
            logJORFSearchError("people", messageApp);
            return null;
          }
          return null;
        })
  });
}

export interface JORFSearchDayResult {
  items: JORFSearchItem[];
  stats: JORFSearchItemCleaningStats;
}

async function callJORFSearchDay(
  day: Date,
  messageApps: MessageApp[]
): Promise<JORFSearchDayResult | null> {
  const dateDMY = dateToString(day, "DMY");
  const dateYMD = dateToString(day, "YMD");

  return await requestWithRetry({
    kind: "date",
    messageApps,
    errorLabel: "Error in callJORFSearchDay",
    request: (timeout) =>
      jorfAxios
        .get<JORFSearchResponse>(
          encodeURI(
            `https://jorfsearch.steinertriples.ch/${
              dateDMY // format day = "18-02-2024";
            }?format=JSON`
          ),
          { timeout }
        )
        .then((res) => {
          const data = assertJsonPayload(res.data, "JORFSearch (day records)");
          const rawItems = data.filter((m) => m.source_date === dateYMD);
          const cleanedItems = cleanJORFItems(rawItems);
          return {
            items: cleanedItems.cleanItems,
            stats: cleanedItems.processingStats
          };
        })
  });
}

/**
 * A day range fetched from JORFSearch. `failedDates` lists the days (YMD) whose
 * fetch never succeeded, so callers can tell "nothing was published" apart from
 * "we could not find out".
 */
export interface JORFRangeResult<T> {
  items: T[];
  requestedDays: number;
  failedDates: string[];
}

/**
 * Builds the descending list of days from `startDate` up to today, without
 * mutating the caller's `startDate`.
 */
function buildDayRange(startDate: Date): Date[] {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const from = new Date(startDate);
  from.setHours(0, 0, 0, 0);

  const dayCount =
    Math.floor((today.getTime() - from.getTime()) / 86_400_000) + 1;
  return Array.from({ length: dayCount }, (_, i) => {
    const d = new Date(today);
    d.setDate(today.getDate() - i);
    return d;
  });
}

/**
 * Walks `days` in chunks of {@link JORFSEARCH_CALLS_CONCURRENCY}, recording the
 * days that came back empty-handed.
 *
 * After {@link CONSECUTIVE_FAILED_CHUNKS_BEFORE_ABANDON} chunks fail back to
 * back, the source is treated as down and the remaining days are marked failed
 * without being requested: each day already burns `RETRY_MAX + 1` attempts, so
 * a multi-day backfill against a dead host would otherwise spend minutes
 * hammering it before reaching the notification stage. Isolated failures do not
 * trip it, so one bad day no longer condemns the days behind it.
 */
async function fetchDayRange<T>(
  days: Date[],
  fetchDay: (day: Date) => Promise<T | null>
): Promise<{ results: T[]; failedDates: string[] }> {
  const results: T[] = [];
  const failedDates: string[] = [];
  let consecutiveFailedChunks = 0;

  const limit = JORFSEARCH_CALLS_CONCURRENCY;
  for (let i = 0; i < days.length; i += limit) {
    const sub = days.slice(i, i + limit);
    const subResults = await Promise.all(sub.map(fetchDay));

    subResults.forEach((result, j) => {
      if (result == null) failedDates.push(dateToString(sub[j], "YMD"));
      else results.push(result);
    });

    if (subResults.every((result) => result == null)) {
      consecutiveFailedChunks += 1;
    } else {
      consecutiveFailedChunks = 0;
    }

    if (consecutiveFailedChunks >= CONSECUTIVE_FAILED_CHUNKS_BEFORE_ABANDON) {
      for (const day of days.slice(i + limit)) {
        failedDates.push(dateToString(day, "YMD"));
      }
      break;
    }
  }

  return { results, failedDates };
}

export async function getJORFRecordsFromDate(
  startDate: Date,
  messageApps: MessageApp[]
): Promise<JORFRangeResult<JORFSearchItem>> {
  const days = buildDayRange(startDate);

  const { results, failedDates } = await fetchDayRange(days, (day) =>
    callJORFSearchDay(day, messageApps)
  );

  const allResults: JORFSearchDayResult = {
    items: results.flatMap((r) => r.items),
    stats: mergeJORFSearchItemCleaningStats(results.flatMap((r) => r.stats))
  };

  // Log aggregated statistics once per app
  for (const messageApp of messageApps) {
    umami.log({
      event: "/jorfsearch-request-date",
      messageApp,
      payload: {
        ...allResults.stats,
        day_nb: days.length,
        failed_day_nb: failedDates.length
      }
    });
  }

  return {
    items: allResults.items.sort(
      (a, b) =>
        JORFtoDate(a.source_date).getTime() -
        JORFtoDate(b.source_date).getTime()
    ),
    requestedDays: days.length,
    failedDates
  };
}

export async function getJORFMetaRecordsFromDate(
  startDate: Date,
  messageApps: MessageApp[]
): Promise<JORFRangeResult<JORFSearchPublication>> {
  const days = buildDayRange(startDate);

  const { results, failedDates } = await fetchDayRange(days, (day) =>
    fetchLegifranceMetaDay(day, messageApps)
  );

  const allItems: JORFSearchPublication[] = [];
  let totalRawItems = 0;
  let totalCleanItems = 0;
  let totalDroppedItems = 0;

  for (const result of results) {
    allItems.push(...result.items);
    totalRawItems += result.stats.raw_item_nb;
    totalCleanItems += result.stats.clean_item_nb;
    totalDroppedItems += result.stats.dropped_item_nb;
  }

  // Log aggregated statistics once per app
  for (const messageApp of messageApps) {
    umami.log({
      event: "/jorfsearch-request-meta",
      messageApp,
      payload: {
        raw_item_nb: totalRawItems,
        clean_item_nb: totalCleanItems,
        dropped_item_nb: totalDroppedItems,
        day_nb: days.length,
        failed_day_nb: failedDates.length
      }
    });
  }

  // A text belongs to a single edition: keep its earliest sighting so an
  // overlap between days can never notify it twice.
  const byId = new Map<string, JORFSearchPublication>();
  for (const item of allItems) {
    const seen = byId.get(item.id);
    if (seen == null || item.date < seen.date) byId.set(item.id, item);
  }
  const items = [...byId.values()].sort(
    (a, b) => new Date(a.date).getTime() - new Date(b.date).getTime()
  );

  await saveMetaPublications(items, messageApps);

  return { items, requestedDays: days.length, failedDates };
}

export async function callJORFSearchTag(
  tag: FunctionTags,
  messageApp: MessageApp,
  tagValue?: string,
  options?: JORFSearchRequestOptions
): Promise<JORFSearchItem[] | null> {
  return await requestWithRetry({
    kind: "function_tag",
    messageApps: [messageApp],
    errorLabel: "Error in callJORFSearchTag",
    options,
    request: (timeout) =>
      jorfAxios
        .get<JORFSearchResponse>(
          getJORFSearchLinkFunctionTag(tag, true, tagValue),
          { timeout }
        )
        .then((res) => {
          const data = assertJsonPayload(res.data, "JORFSearch (function tag)");
          const cleanedItems = cleanJORFItems(data);
          umami.log({
            event: "/jorfsearch-request-tag",
            messageApp,
            payload: { ...cleanedItems.processingStats }
          });
          return cleanedItems.cleanItems;
        })
  });
}

export async function callJORFSearchOrganisation(
  wikiId: WikidataId,
  messageApp: MessageApp,
  options?: JORFSearchRequestOptions
): Promise<JORFSearchItem[] | null> {
  return await requestWithRetry({
    kind: "organisation",
    messageApps: [messageApp],
    errorLabel: "Error in callJORFSearchOrganisation",
    options,
    request: (timeout) =>
      jorfAxios
        .get<JORFSearchResponse>(
          encodeURI(
            `https://jorfsearch.steinertriples.ch/${wikiId.toUpperCase()}?format=JSON`
          ),
          { timeout }
        )
        .then((res) => {
          const data = assertJsonPayload(res.data, "JORFSearch (organisation)");
          const cleanedItems = cleanJORFItems(data);
          umami.log({
            event: "/jorfsearch-request-organisation",
            messageApp,
            payload: { ...cleanedItems.processingStats }
          });
          return cleanedItems.cleanItems;
        })
  });
}

/** An organisation lookup that could not be answered, naming the culprit. */
export interface UpstreamUnavailable {
  unavailable: "JORFSearch" | "Wikidata";
}

interface WikiDataAPIResponse {
  success: number;
  search: {
    id: WikidataId;
    // A search by id matches with type "entityId" and has no language.
    match: { type?: string; language?: string; text?: string };
  }[];
}

export async function searchOrganisationWikidataId(
  org_name: string,
  messageApp: MessageApp,
  options?: JORFSearchRequestOptions
): Promise<{ nom: string; wikidataId: WikidataId }[] | UpstreamUnavailable> {
  if (org_name.length == 0) throw new Error("Empty org_name");

  umami.log({
    event: "/jorfsearch-request-wikidata-names",
    messageApp
  });

  const wikidataUrl = `https://www.wikidata.org/w/api.php?${new URLSearchParams(
    {
      action: "wbsearchentities",
      search: org_name,
      language: "fr",
      origin: "*",
      format: "json",
      limit: "50"
    }
  ).toString()}`;

  const wikidataIds_raw = await requestWithRetry({
    kind: "wikidata",
    messageApps: [messageApp],
    upstream: "Wikidata",
    errorLabel: "Error in searchOrganisationWikidataId when searching Wikidata",
    options,
    request: (timeout) =>
      jorfAxios
        .get<string | null | WikiDataAPIResponse>(wikidataUrl, { timeout })
        .then(async (r) => {
          if (r.data === null || typeof r.data === "string") {
            await logError(
              messageApp,
              `Wikidata API error when fetching organisation: ${org_name}`
            );
            return null;
          }
          return r.data.search.reduce<{ nom: string; id: WikidataId }[]>(
            (acc, entry) => {
              const isMatch =
                entry.match.language === "fr" ||
                entry.match.type === "entityId";
              if (isMatch && entry.match.text != null) {
                acc.push({ nom: entry.match.text, id: entry.id });
              }
              return acc;
            },
            []
          );
        })
  });

  if (wikidataIds_raw === null) return { unavailable: "Wikidata" };
  if (wikidataIds_raw.length == 0) return []; // prevents unnecessary jorf event

  const jorfQuery = new URLSearchParams();
  for (const { id } of wikidataIds_raw) jorfQuery.append("ids[]", id);
  const jorfUrl = `https://jorfsearch.steinertriples.ch/wikidata/contains?${jorfQuery.toString()}`;
  const organisations = await requestWithRetry({
    kind: "wikidata",
    messageApps: [messageApp],
    errorLabel: `Error in searchOrganisationWikidataId when fetching url ${jorfUrl}`,
    options,
    request: (timeout) =>
      jorfAxios
        .get<{ name: string; id: WikidataId }[] | null>(jorfUrl, { timeout })
        .then((res) => {
          const data = assertJsonPayload(res.data, "JORFSearch (wikidata)");
          // Names come from Wikidata labels, which anyone can edit, and are
          // shown inside formatted messages.
          return data.map((o) => ({
            nom: stripMarkdown(o.name),
            wikidataId: o.id
          }));
        })
  });
  return organisations ?? { unavailable: "JORFSearch" };
}

/**
 * References that are absent from the JO summary of their own publication day.
 * Bulletins officiels (BOMI, BOEN, BOSanté and the others) are legitimate
 * sources that are never published at the JO, so they can never be resolved.
 * Without this, every message from every user re-fetches the same whole day for
 * the same doomed reference.
 */
const missingReferenceCache = new Map<string, number>();
const MISSING_REFERENCE_TTL_MS = 60 * 60 * 1000;

/** Test seam: drops the memo of references known to be absent from the JO. */
export function resetMissingReferenceCache(): void {
  missingReferenceCache.clear();
}

function isKnownMissingReference(reference: string): boolean {
  const seenAt = missingReferenceCache.get(reference);
  if (seenAt === undefined) return false;
  if (Date.now() - seenAt < MISSING_REFERENCE_TTL_MS) return true;
  missingReferenceCache.delete(reference);
  return false;
}

/**
 * Ensures the JO publication carrying `reference` is stored locally, fetching
 * the summary of each day the reference was seen on until one of them holds it.
 *
 * A reference can carry several dates when a document spans more than one JO
 * edition, and only the day that actually lists it resolves the lookup.
 */
async function checkReferenceInDb(
  reference: string,
  dateYMDs: string[],
  messageApp: MessageApp
): Promise<void> {
  try {
    const res: IPublication | null = await Publication.findOne({
      id: reference
    });
    if (res != null) return;

    if (isKnownMissingReference(reference)) return;

    const validDates = dateYMDs.filter(
      (dateYMD) => !dateYMD.split("-").map(Number).some(isNaN)
    );
    if (validDates.length === 0) {
      await logError(
        messageApp,
        `Error parsing dates ${dateYMDs.join(", ")} in items from reference ${reference}`
      );
      return;
    }

    let anyDayFetched = false;
    for (const dateYMD of validDates) {
      const publicationDay = await fetchLegifranceMetaDay(JORFtoDate(dateYMD), [
        messageApp
      ]);
      if (publicationDay == null) continue;
      anyDayFetched = true;

      // Persist the whole day regardless: the other texts of that edition are
      // very likely to be looked up next.
      await saveMetaPublications(publicationDay.items, [messageApp]);

      if (publicationDay.items.some((item) => item.id === reference)) return;
    }

    if (!anyDayFetched) {
      await logError(
        messageApp,
        `Could not fetch the JO summary for reference ${reference} on ${validDates.join(", ")}`
      );
      return;
    }

    missingReferenceCache.set(reference, Date.now());
    await logWarning(
      messageApp,
      `Reference ${reference} is absent from the JO summary of ${validDates.join(", ")}; it is likely published in a bulletin officiel rather than at the JO`
    );
  } catch (error) {
    await logError(
      messageApp,
      `Error in checkReferenceInDb for reference ${reference} on ${dateYMDs.join(", ")}`,
      error
    );
  }
}

export async function callJORFSearchReference(
  reference: string,
  messageApp: MessageApp,
  options?: JORFSearchRequestOptions
): Promise<JORFSearchItem[] | null> {
  return await requestWithRetry({
    kind: "reference",
    messageApps: [messageApp],
    errorLabel: "Error in callJORFSearchReference",
    options,
    request: (timeout) =>
      jorfAxios
        .get<JORFSearchResponse>(
          encodeURI(
            `https://jorfsearch.steinertriples.ch/doc/${reference.toUpperCase()}?format=JSON`
          ),
          { timeout }
        )
        .then((res) => {
          const data = assertJsonPayload(res.data, "JORFSearch (reference)");
          const cleanedItems = cleanJORFItems(data);
          umami.log({
            event: "/jorfsearch-request-reference",
            messageApp,
            payload: { ...cleanedItems.processingStats }
          });
          if (cleanedItems.cleanItems.length == 0) return [];

          void checkReferenceInDb(
            reference,
            [...new Set(cleanedItems.cleanItems.map((i) => i.source_date))],
            messageApp
          ); // check db in the background
          return cleanedItems.cleanItems;
        })
  });
}

// Format a string to match the expected search format on JORFSearch: first letter capitalised and no accent
/**
 * Normalises diacritics, trims/lowers the string, and
 * title-cases every segment separated by space, hyphen, or apostrophe.
 */
export function cleanPeopleName(input: string): string {
  if (!input) return "";

  // 1. Trim & lowercase
  let out = input.trim().toLowerCase();

  // 2. Strip common Western diacritics in one shot
  out = out
    .normalize("NFD") // decompose e.g. "é" → "é"
    .replace(/[\u0300-\u036f]/g, ""); // remove combining marks

  // 3. Capitalise first letter after start, space, hyphen or apostrophe
  //    - keeps the delimiter (p1) and upper-cases the following char (p2)
  out = out.replace(/(^|[\s\-'])\p{L}/gu, (m) => m.toUpperCase());

  return out;
}

export function cleanPeopleNameJORFURL(input: string): string {
  if (!input) return "";
  let out = input.trim().toLowerCase();
  out = out.normalize("NFD").replace(/[\u0300-\u036f]/g, ""); // add normalize
  out = out.replace(/(^|[\s\-'])\p{L}/gu, (m) => m.toUpperCase());
  out = out.replace(/[()]/g, "");
  return out;
}

export function getJORFSearchLinkPeople(
  prenomNom: string,
  json = false
): string {
  const u = new URL(
    "https://jorfsearch.steinertriples.ch/name/" +
      cleanPeopleNameJORFURL(prenomNom)
  );
  if (json) u.searchParams.set("format", "JSON");
  return u.toString();
}
export function getJORFSearchLinkFunctionTag(
  fctTag: FunctionTags,
  json = false,
  tagValue?: string
): string {
  // JORF expects /tag/<tag>="<value>" exactly in the PATH.
  // Safely percent-encode the value and quotes.
  const base = `https://jorfsearch.steinertriples.ch/tag/${encodeURIComponent(fctTag)}`;
  const path =
    tagValue !== undefined
      ? `${base}=%22${encodeURIComponent(tagValue)}%22`
      : base;

  const u = new URL(path);
  if (json) u.searchParams.set("format", "JSON");
  return u.toString();
}

export function getJORFSearchLinkOrganisation(
  wikidataId: string,
  json = false
): string {
  const u = new URL(
    `https://jorfsearch.steinertriples.ch/${encodeURIComponent(wikidataId)}`
  );
  if (json) u.searchParams.set("format", "JSON");
  return u.toString();
}

export function getJORFTextLink(source_id: string) {
  return `https://bodata.steinertriples.ch/${encodeURIComponent(source_id)}/redirect`;
}

export function extractJORFTextId(url: string): string {
  const parts = url.split("?");
  const path = parts[0];
  const queryString = parts[1];

  if (!queryString) {
    const pathParts = path.split("/");
    const lastNonEmptyPart = pathParts.filter((part) => part !== "").pop();
    return lastNonEmptyPart ?? "";
  }

  const queryParams = queryString.split("&");
  for (const param of queryParams) {
    const [key, value] = param.split("=");
    if (key === "cidTexte") {
      return value;
    }
  }

  // Fallback in case 'cidTexte' is not found in the query string
  const pathParts = path.split("/");
  const lastNonEmptyPart = pathParts.filter((part) => part !== "").pop();
  return lastNonEmptyPart ?? "";
}
