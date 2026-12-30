import { supportsTextLinks } from "../utils/uiLimits.ts";
import { mongo, QueryFilter } from "mongoose";
import User from "../models/User.ts";
import { askFollowUpQuestion } from "../entities/FollowUpManager.ts";
import { ISession, MessageApp, IUser } from "../types.ts";
import { Keyboard, KEYBOARD_KEYS } from "../entities/Keyboard.ts";
import { IPublication, Publication } from "../models/Publication.ts";
import {
  fuzzyIncludesNormalized,
  levenshteinDistance,
  normalizeFrenchText,
  normalizeFrenchTextWithStopwords,
  parsePublicationTitle
} from "../utils/text.utils.ts";
import { getJORFTextLink } from "../utils/JORFSearch.utils.ts";
import { logError } from "../utils/debugLogger.ts";
import { dateToString } from "../utils/date.utils.ts";
import {
  buildNearMatchFilter,
  buildTextAlertFilter,
  isEmptyQuery,
  parseTextAlertQuery,
  TextAlertQuery
} from "../utils/textAlertSearch.utils.ts";
import {
  askBatchConfirmation,
  BATCH_INSTRUCTIONS,
  BATCH_MAX_ITEMS,
  mapWithConcurrency,
  parseBatchLines,
  plural
} from "../utils/batch.utils.ts";

const TEXT_ALERT_PROMPT =
  "Quel texte souhaitez-vous rechercher ? Renseignez un mot ou une expression.\n" +
  "Tous les mots doivent figurer dans le titre du texte, dans n'importe quel ordre.\n\n" +
  "Pour créer plusieurs alertes d'un coup, écrivez une expression par ligne.";

const TEXT_ALERT_BATCH_SEARCH_CONCURRENCY = 3;

const TEXT_RESULT_DISPLAY_LIMIT = 10;
// Count shown, as "plus de", when the exact one takes too long
const TEXT_RESULT_FALLBACK_COUNT = 100;
const TEXT_NEAR_CANDIDATE_LIMIT = 1000;
const TEXT_SEARCH_TIMEOUT_MS = 30_000;
const TEXT_COUNT_TIMEOUT_MS = 2_000;
const MONGO_MAX_TIME_EXPIRED = 50;
const PREVIEW_PROJECTION = {
  title: 1,
  id: 1,
  date: 1,
  date_obj: 1,
  _id: 0
} as const;
// Monthly matches above which the user is advised to narrow the expression
const TEXT_ALERT_FREQUENT_PER_MONTH = 30;

// Configurable number of years to search back (default: 2 years)
// Can be overridden via TEXT_SEARCH_YEARS_BACK environment variable
function getYearsBackSearch(): number {
  const envValue = process.env.TEXT_SEARCH_YEARS_BACK;
  if (envValue) {
    const parsed = parseInt(envValue, 10);
    if (!isNaN(parsed) && parsed > 0 && parsed <= 50) {
      return parsed;
    }
  }
  return 2; // Default to 2 years
}

function findFollowedAlertString(
  user: IUser,
  alertString: string
): { existingFollow?: string; compatibleFollow?: string } {
  const normalizedQuery = normalizeFrenchText(alertString);
  if (normalizedQuery.length === 0) return {};

  const compatibleCandidates: string[] = [];

  for (const follow of user.followedMeta) {
    const normalizedFollow = normalizeFrenchText(follow.alertString);
    if (normalizedFollow === normalizedQuery) {
      return { existingFollow: follow.alertString };
    }

    const distance = levenshteinDistance(normalizedFollow, normalizedQuery);
    const maxLength = Math.max(normalizedFollow.length, normalizedQuery.length);
    const allowedDistance = Math.max(1, Math.round(maxLength * 0.2));

    if (
      normalizedFollow.includes(normalizedQuery) ||
      normalizedQuery.includes(normalizedFollow) ||
      distance <= allowedDistance
    ) {
      compatibleCandidates.push(follow.alertString);
    }
  }

  return { compatibleFollow: compatibleCandidates[0] };
}

async function askTextAlertQuestion(session: ISession): Promise<void> {
  await askFollowUpQuestion(session, TEXT_ALERT_PROMPT, handleTextAlertAnswer, {
    messageOptions: { keyboard: [[KEYBOARD_KEYS.MAIN_MENU.key]] },
    multiline: true
  });
}

const TEXT_ALERT_CONFIRMATION_PROMPT = (alertString: string) =>
  `Confirmez-vous vouloir ajouter une alerte pour *« ${alertString} »* ? (Oui/Non)`;

const CONFIRM_YES = /^(?:✅\s*)?oui(?=$|[\s,.!])/i;
const CONFIRM_NO = /^(?:❌\s*)?non(?=$|[\s,.!])/i;

function confirmationKeyboard(session: ISession): Keyboard {
  const lastRow = [KEYBOARD_KEYS.TEXT_SEARCH_NEW.key];
  // WhatsApp accepts at most 3 buttons
  if (session.messageApp !== "WhatsApp")
    lastRow.push(KEYBOARD_KEYS.MAIN_MENU.key);
  return [
    [KEYBOARD_KEYS.CONFIRM_YES.key, KEYBOARD_KEYS.CONFIRM_NO.key],
    lastRow
  ];
}

type TextCount = Omit<TextSearchResult, "publications">;

function describeCount({ total, hasMore }: TextCount): string {
  const count = `${total.toLocaleString("fr-FR")} ${total > 1 ? "textes" : "texte"}`;
  return hasMore ? `Plus de ${count}` : count;
}

function describePace({ perMonth }: TextCount): string {
  const pace = Math.round(perMonth);
  return pace < 1
    ? "moins d'un par mois"
    : `environ ${pace.toLocaleString("fr-FR")} par mois`;
}

function isTooFrequent({ perMonth }: TextCount): boolean {
  return perMonth > TEXT_ALERT_FREQUENT_PER_MONTH;
}

function formatPublications(
  session: ISession,
  publications: PublicationPreview[]
): string {
  let text = "";
  for (const publication of publications) {
    const publicationLink = getJORFTextLink(publication.id);
    const { type, cleanedTitle } = parsePublicationTitle(publication.title);

    text += `*${publication.date.replaceAll("-", "/")}* - *${type}*`;
    text += supportsTextLinks(session.messageApp)
      ? ` - [Cliquer ici](${publicationLink})\n`
      : ` - ${publicationLink}\n`;
    text += cleanedTitle ? `... ${cleanedTitle}\n\n` : "\n\n";
  }
  return text;
}

async function handleTextAlertAnswer(
  session: ISession,
  answer: string
): Promise<boolean> {
  const trimmedAnswer = answer.trim();

  if (trimmedAnswer.length === 0) {
    await session.sendMessage(
      "Votre texte n'a pas été reconnu. Merci d'entrer un mot ou une expression.",
      { keyboard: [[KEYBOARD_KEYS.MAIN_MENU.key]] }
    );
    await askTextAlertQuestion(session);
    return true;
  }

  if (trimmedAnswer.startsWith("/")) {
    return false;
  }

  const batch = parseBatchLines(trimmedAnswer);
  if (batch.items.length > 1) {
    await handleTextAlertBatch(session, batch.items, batch.overflow);
    return true;
  }
  const alertString = batch.items[0] ?? trimmedAnswer;
  return await handleSingleTextAlert(session, alertString);
}

async function handleSingleTextAlert(
  session: ISession,
  trimmedAnswer: string
): Promise<boolean> {
  const query = parseTextAlertQuery(trimmedAnswer);
  if (isEmptyQuery(query)) {
    await session.sendMessage(
      `*« ${trimmedAnswer} »* ne contient aucun mot utilisable pour une recherche ou une alerte. Merci d'indiquer au moins un mot significatif.`,
      { forceNoKeyboard: true }
    );
    await askTextAlertQuestion(session);
    return true;
  }

  void session.sendMessage("Recherche en cours ...", {
    forceNoKeyboard: true
  });
  session.sendTypingAction();

  const yearsBack = getYearsBackSearch();
  const startDate = new Date();
  startDate.setFullYear(startDate.getFullYear() - yearsBack);

  const searchResult = await searchRecentPublications(
    session.messageApp,
    query,
    startDate
  );
  if (searchResult == null) {
    await session.sendMessage(
      "Une erreur est survenue lors de la recherche. Notre équipe a été prévenue."
    );
    return true;
  }

  const { publications, total } = searchResult;
  const sinceText = `depuis ${plural(yearsBack, "an", "ans")} (${dateToString(startDate, "DMY").replaceAll("-", "/")})`;

  let text = "";
  if (total === 0) {
    text += `Aucun texte ne correspond à *« ${trimmedAnswer} »* ${sinceText}.\n\n`;
    const nearPublications = await searchNearPublications(
      session.messageApp,
      query,
      startDate
    );
    if (nearPublications.length > 0) {
      text +=
        "Textes proches, pour lesquels l'alerte ne se déclencherait pas :\n\n" +
        formatPublications(session, nearPublications);
    } else {
      text += "Vérifiez l'orthographe si vous attendiez des résultats.\n\n";
    }
  } else {
    const pace = describePace(searchResult);
    text +=
      `${describeCount(searchResult)} ${total > 1 ? "correspondent" : "correspond"} à *« ${trimmedAnswer} »* ${sinceText}` +
      `, ${searchResult.hasMore ? "au rythme récent d'" : "soit "}${pace}.`;
    if (isTooFrequent(searchResult)) {
      text += `\n\n⚠️ L'alerte sera très fréquente. Pour la préciser, choisissez « ${KEYBOARD_KEYS.TEXT_SEARCH_NEW.key.text} » et ajoutez un mot à l'expression.`;
    }
    text +=
      total > publications.length
        ? `\\splitVoici les ${String(publications.length)} textes les plus récents :\n\n`
        : "\n\n";
    text += formatPublications(session, publications);
  }
  text += "\\split";

  let foundFollow: string | undefined = undefined;
  if (session.user != null) {
    const { existingFollow, compatibleFollow } = findFollowedAlertString(
      session.user,
      trimmedAnswer
    );
    foundFollow = compatibleFollow;
    if (existingFollow != null) {
      text += `Vous suivez déjà l'expression *« ${existingFollow} »*. ✅`;
      await session.sendMessage(text, {
        keyboard: [
          [KEYBOARD_KEYS.TEXT_SEARCH_NEW.key],
          [KEYBOARD_KEYS.MAIN_MENU.key]
        ]
      });
      return true;
    }
  }
  if (foundFollow != undefined) {
    text += `Vous suivez une expression proche : *« ${foundFollow} »*.\n\n`;
  }

  text += TEXT_ALERT_CONFIRMATION_PROMPT(trimmedAnswer);

  const res = await askFollowUpQuestion(
    session,
    text,
    handleTextAlertConfirmation,
    {
      context: { alertString: trimmedAnswer },
      messageOptions: {
        keyboard: confirmationKeyboard(session)
      }
    }
  );

  if (!res) {
    await session.sendMessage(
      "Une erreur est survenue. Veuillez réessayer ultérieurement."
    );
    await logError(
      session.messageApp,
      "Erreur dans textAlert pendant la recherche de l'expression"
    );
  }

  return true;
}

async function handleTextAlertConfirmation(
  session: ISession,
  answer: string,
  context: { alertString: string }
): Promise<boolean> {
  const trimmedAnswer = answer.trim();

  if (trimmedAnswer.length === 0) {
    await session.sendMessage(
      "Votre réponse n'a pas été reconnue. Merci de répondre par Oui ou Non.",
      { keyboard: [[KEYBOARD_KEYS.MAIN_MENU.key]] }
    );
    await askFollowUpQuestion(
      session,
      TEXT_ALERT_CONFIRMATION_PROMPT(context.alertString),
      handleTextAlertConfirmation,
      {
        context,
        messageOptions: {
          keyboard: confirmationKeyboard(session)
        }
      }
    );
    return true;
  }

  if (trimmedAnswer.startsWith("/")) {
    return false;
  }

  if (CONFIRM_YES.test(trimmedAnswer)) {
    // Explicit guard (rather than `??=`) so both branches are individually
    // covered; the awaited `??=` form also confuses v8 statement coverage.
    // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
    if (session.user == null) {
      session.user = await User.findOrCreate(session);
    }

    const alreadyFollowed = session.user.checkFollowedAlertString(
      context.alertString
    );
    await session.user.addFollowedAlertString(context.alertString);
    let responseText = `Vous suivez déjà une alerte pour *« ${context.alertString} »*. ✅`;
    if (!alreadyFollowed) {
      responseText = `Alerte enregistrée pour *« ${context.alertString} »* ✅`;
      session.log({ event: "/follow-meta" });
    }

    await session.sendMessage(responseText, {
      keyboard: [[KEYBOARD_KEYS.TEXT_SEARCH.key], [KEYBOARD_KEYS.MAIN_MENU.key]]
    });
    return true;
  }

  if (CONFIRM_NO.test(trimmedAnswer)) {
    await session.sendMessage("Ok, aucune alerte n'a été enregistrée. 👌", {
      keyboard: [[KEYBOARD_KEYS.MAIN_MENU.key]]
    });
    return true;
  }

  await session.sendMessage(
    "Votre réponse n'a pas été reconnue. Merci de répondre par Oui ou Non.",
    { keyboard: [[KEYBOARD_KEYS.MAIN_MENU.key]] }
  );
  await askFollowUpQuestion(
    session,
    TEXT_ALERT_CONFIRMATION_PROMPT(context.alertString),
    handleTextAlertConfirmation,
    {
      context,
      messageOptions: {
        keyboard: confirmationKeyboard(session)
      }
    }
  );
  return true;
}

interface BatchAlertCandidate {
  alertString: string;
  search: TextCount | null;
  similarFollow?: string;
}

function describeBatchAlertCandidate(candidate: BatchAlertCandidate): string {
  let text = `*${candidate.alertString}* : `;
  const { search } = candidate;
  if (search == null) text += "recherche indisponible";
  else if (search.total === 0)
    text += "⚠️ aucun texte (vérifiez l'orthographe)";
  else {
    text += `${describeCount(search).toLowerCase()}, ${describePace(search)}`;
    if (isTooFrequent(search)) text += " (⚠️ très fréquent)";
  }
  if (candidate.similarFollow != null)
    text += `, proche de votre alerte « ${candidate.similarFollow} »`;
  return text;
}

async function handleTextAlertBatch(
  session: ISession,
  alertStrings: string[],
  overflow: string[]
): Promise<void> {
  void session.sendMessage("Recherche en cours ...", {
    forceNoKeyboard: true
  });
  session.sendTypingAction();

  const yearsBack = getYearsBackSearch();
  const startDate = new Date();
  startDate.setFullYear(startDate.getFullYear() - yearsBack);

  const alreadyFollowed: string[] = [];
  const withoutUsableWord: string[] = [];
  const pending: {
    alertString: string;
    query: TextAlertQuery;
    similarFollow?: string;
  }[] = [];
  for (const alertString of alertStrings) {
    const { existingFollow, compatibleFollow } =
      session.user == null
        ? {}
        : findFollowedAlertString(session.user, alertString);
    if (existingFollow != null) alreadyFollowed.push(existingFollow);
    else {
      const query = parseTextAlertQuery(alertString);
      if (isEmptyQuery(query)) withoutUsableWord.push(alertString);
      else
        pending.push({ alertString, query, similarFollow: compatibleFollow });
    }
  }

  const candidates: BatchAlertCandidate[] = await mapWithConcurrency(
    pending,
    TEXT_ALERT_BATCH_SEARCH_CONCURRENCY,
    async ({ alertString, query, similarFollow }) => ({
      alertString,
      similarFollow,
      search: await searchRecentPublications(
        session.messageApp,
        query,
        startDate
      )
    })
  );

  let text = "";
  if (candidates.length > 0) {
    text +=
      `Voici les alertes à créer, avec le nombre de textes correspondants publiés depuis ${String(yearsBack)} an${yearsBack > 1 ? "s" : ""} :\n\n` +
      candidates
        .map(
          (candidate, i) =>
            `${String(i + 1)}. ${describeBatchAlertCandidate(candidate)}`
        )
        .join("\n");
  }
  if (alreadyFollowed.length > 0) {
    text +=
      (text === "" ? "" : "\n\n") +
      "Déjà suivies (ignorées) :" +
      alreadyFollowed.map((a) => `\n- *${a}* ✅`).join("");
  }
  if (withoutUsableWord.length > 0) {
    text +=
      (text === "" ? "" : "\n\n") +
      "Sans mot utilisable (ignorées) :" +
      withoutUsableWord.map((a) => `\n- *${a}*`).join("");
  }
  if (overflow.length > 0) {
    text +=
      `\n\nAu-delà de ${String(BATCH_MAX_ITEMS)} expressions par envoi, les suivantes n'ont pas été prises en compte :` +
      overflow.map((a) => `\n- *${a}*`).join("") +
      "\nRenvoyez-les dans un second message.";
  }

  if (candidates.length === 0) {
    await session.sendMessage(text, {
      keyboard: [[KEYBOARD_KEYS.TEXT_SEARCH.key], [KEYBOARD_KEYS.MAIN_MENU.key]]
    });
    return;
  }

  text += `\\split${BATCH_INSTRUCTIONS}`;

  const sent = await askBatchConfirmation(
    session,
    text,
    candidates.length,
    async (s, indexes) => {
      await addBatchTextAlerts(
        s,
        indexes.map((i) => candidates[i].alertString)
      );
    }
  );
  if (!sent) {
    await logError(
      session.messageApp,
      "Erreur dans textAlert en envoyant le récapitulatif d'un ajout groupé"
    );
  }
}

async function addBatchTextAlerts(
  session: ISession,
  alertStrings: string[]
): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
  if (session.user == null) {
    session.user = await User.findOrCreate(session);
  }

  const added: string[] = [];
  for (const alertString of alertStrings) {
    if (await session.user.addFollowedAlertString(alertString)) {
      added.push(alertString);
      session.log({ event: "/follow-meta" });
    }
  }

  let text =
    added.length > 0
      ? `${plural(added.length, "alerte enregistrée", "alertes enregistrées")} ✅` +
        added.map((a) => `\n- *${a}*`).join("")
      : "Aucune nouvelle alerte enregistrée.";
  const skipped = alertStrings.length - added.length;
  if (skipped > 0)
    text += `\n\n${plural(skipped, "alerte était déjà suivie", "alertes étaient déjà suivies")}.`;

  await session.sendMessage(text, {
    keyboard: [[KEYBOARD_KEYS.TEXT_SEARCH.key], [KEYBOARD_KEYS.MAIN_MENU.key]]
  });
}

export const textAlertCommand = async (session: ISession): Promise<void> => {
  session.log({ event: "/text-alert" });
  try {
    session.sendTypingAction();
    await askTextAlertQuestion(session);
  } catch (error) {
    await logError(session.messageApp, "Error in textAlertCommand", error);
  }
};

type PublicationPreview = Pick<IPublication, "title" | "date" | "id">;

export interface TextSearchResult {
  // Latest matches first, at most TEXT_RESULT_DISPLAY_LIMIT
  publications: PublicationPreview[];
  total: number;
  // The exact count is unavailable: there are more than `total` matches
  hasMore: boolean;
  // Average matches per month, over the latest ones when `hasMore`
  perMonth: number;
}

async function logSearchError(messageApp: MessageApp, error: unknown) {
  await logError(
    messageApp,
    "Failed to search publications by indexed keywords",
    error
  );
}

/**
 * Publications since `startDate` that an alert on this query would have
 * reported. Returns null when the search failed.
 */
export async function searchRecentPublications(
  messageApp: MessageApp,
  query: TextAlertQuery,
  startDate: Date
): Promise<TextSearchResult | null> {
  const filter = buildTextAlertFilter(query, startDate);
  if (filter == null)
    return { publications: [], total: 0, hasMore: false, perMonth: 0 };

  const exactResult = (publications: PublicationPreview[], total: number) => ({
    publications,
    total,
    hasMore: false,
    perMonth: total / monthsSince(startDate)
  });

  try {
    // The index alone sorts and counts the matches of a single keyword. Any
    // other query reads each candidate document, so it does both in one pass.
    const readsDocuments =
      query.keywords.length !== 1 || query.unindexedWords.length > 0;
    if (readsDocuments) {
      const result = await countOrNull(messageApp, () => listAndCount(filter));
      if (result != null) return exactResult(result.latest, result.total);
    }

    const latest = await Publication.find(filter, PREVIEW_PROJECTION)
      .sort({ date_obj: -1 })
      // One extra record tells whether a separate count is needed
      .limit(TEXT_RESULT_FALLBACK_COUNT + 1)
      .maxTimeMS(TEXT_SEARCH_TIMEOUT_MS)
      .lean();
    const publications = latest.slice(0, TEXT_RESULT_DISPLAY_LIMIT);
    if (latest.length <= TEXT_RESULT_FALLBACK_COUNT)
      return exactResult(publications, latest.length);

    const total = readsDocuments
      ? null
      : await countOrNull(messageApp, () =>
          Publication.countDocuments(filter).maxTimeMS(TEXT_COUNT_TIMEOUT_MS)
        );
    if (total != null) return exactResult(publications, total);

    return {
      publications,
      total: TEXT_RESULT_FALLBACK_COUNT,
      hasMore: true,
      perMonth: latest.length / monthsSince(latest[latest.length - 1].date_obj)
    };
  } catch (error) {
    await logSearchError(messageApp, error);
    return null;
  }
}

async function listAndCount(
  filter: QueryFilter<IPublication>
): Promise<{ latest: PublicationPreview[]; total: number }> {
  const [{ latest, count }] = await Publication.aggregate<{
    latest: PublicationPreview[];
    count: { total: number }[];
  }>([
    { $match: filter },
    { $project: PREVIEW_PROJECTION },
    {
      $facet: {
        latest: [
          { $sort: { date_obj: -1 } },
          { $limit: TEXT_RESULT_DISPLAY_LIMIT }
        ],
        count: [{ $count: "total" }]
      }
    }
  ]).option({ maxTimeMS: TEXT_COUNT_TIMEOUT_MS });
  // $count yields no document when nothing matches
  return { latest, total: count.length > 0 ? count[0].total : 0 };
}

/** Result of a counting query, or null when it timed out or failed. */
async function countOrNull<T>(
  messageApp: MessageApp,
  runQuery: () => PromiseLike<T>
): Promise<T | null> {
  try {
    return await runQuery();
  } catch (error) {
    if (!isMongoTimeout(error)) await logSearchError(messageApp, error);
    return null;
  }
}

// At least a day, so that a burst of matches today has a finite pace
function monthsSince(date: Date): number {
  const days = Math.max(1, (Date.now() - date.getTime()) / 86_400_000);
  return days / (365.25 / 12);
}

function isMongoTimeout(error: unknown): boolean {
  return (
    error instanceof mongo.MongoServerError &&
    error.code === MONGO_MAX_TIME_EXPIRED
  );
}

/**
 * Latest publications whose title resembles the query (typo, other word form)
 * without matching it. Candidates share an indexed keyword with the query, so
 * a query with a single one is not searched.
 */
export async function searchNearPublications(
  messageApp: MessageApp,
  query: TextAlertQuery,
  startDate: Date
): Promise<PublicationPreview[]> {
  if (query.keywords.length < 2) return [];
  try {
    const candidates = await Publication.find(
      buildNearMatchFilter(query, startDate),
      PREVIEW_PROJECTION
    )
      .sort({ date_obj: -1 })
      .limit(TEXT_NEAR_CANDIDATE_LIMIT)
      .maxTimeMS(TEXT_SEARCH_TIMEOUT_MS)
      .lean();
    return candidates
      .filter((publication) =>
        fuzzyIncludesNormalized(
          normalizeFrenchTextWithStopwords(publication.title),
          query.normalizedQuery
        )
      )
      .slice(0, TEXT_RESULT_DISPLAY_LIMIT);
  } catch (error) {
    await logSearchError(messageApp, error);
    return [];
  }
}
