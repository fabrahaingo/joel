import { formatSearchResult } from "../utils/formatSearchResult.ts";
import {
  callJORFSearchPeople,
  cleanPeopleName,
  keepTypingWhileRetrying
} from "../utils/JORFSearch.utils.ts";
import { JORFSEARCH_UNAVAILABLE_TEXT } from "../utils/jorfSearchHealth.ts";
import { IPeople, ISession } from "../types.ts";
import { Types } from "mongoose";
import User from "../models/User.ts";
import People from "../models/People.ts";
import { JORFSearchItem } from "../entities/JORFSearchResponse.ts";
import {
  containsNumber,
  removeSpecialCharacters
} from "../utils/text.utils.ts";
import {
  cloneKeyboard,
  Keyboard,
  KEYBOARD_KEYS
} from "../entities/Keyboard.ts";
import { askFollowUpQuestion } from "../entities/FollowUpManager.ts";
import { handleReferenceAnswer } from "./ena.ts";
import { logError } from "../utils/debugLogger.ts";
import {
  askBatchConfirmation,
  BATCH_INSTRUCTIONS,
  BATCH_MAX_ITEMS,
  mapWithConcurrency,
  parseBatchLines,
  plural
} from "../utils/batch.utils.ts";

const isPersonAlreadyFollowed = (
  person: IPeople,
  followedPeople: { peopleId: Types.ObjectId; lastUpdate: Date }[]
) => {
  return followedPeople.some((followedPerson) => {
    return followedPerson.peopleId.toString() === person._id.toString();
  });
};

const SEARCH_PROMPT_TEXT = `Entrez le nom de la personne à rechercher, ou la référence du texte à parcourir.\\split
Exemples:
- *Edouard Philippe*
- *JORFTEXT000052060473*

Pour suivre plusieurs personnes d'un coup, écrivez un nom par ligne.`;

// Each batch line is one JORFSearch API call.
const PEOPLE_BATCH_SEARCH_CONCURRENCY = 2;

const SEARCH_PROMPT_KEYBOARD: Keyboard = [
  [KEYBOARD_KEYS.PEOPLE_SEARCH_NEW.key],
  [KEYBOARD_KEYS.MAIN_MENU.key]
];

const SEARCH_RESULT_BASE_KEYBOARD: Keyboard = [
  [KEYBOARD_KEYS.PEOPLE_SEARCH_NEW.key],
  [KEYBOARD_KEYS.MAIN_MENU.key]
];

export async function askSearchQuestion(session: ISession): Promise<void> {
  await askFollowUpQuestion(session, SEARCH_PROMPT_TEXT, handleSearchAnswer, {
    messageOptions: {
      keyboard: [[KEYBOARD_KEYS.MAIN_MENU.key]]
    },
    multiline: true
  });
}

async function handleSearchAnswer(
  session: ISession,
  answer: string
): Promise<boolean> {
  const trimmedAnswer = answer.trim();

  if (trimmedAnswer.length === 0) {
    await session.sendMessage(
      `Votre réponse n'a pas été reconnue. 👎\n\nVeuillez essayer de nouveau la commande.`,
      { keyboard: SEARCH_PROMPT_KEYBOARD }
    );
    await askSearchQuestion(session);
    return true;
  }

  if (trimmedAnswer.startsWith("/")) {
    return false;
  }

  if (trimmedAnswer.includes("\n")) {
    const batch = parseBatchLines(trimmedAnswer);
    if (batch.items.length > 1) {
      await handlePeopleBatch(session, batch.items, batch.overflow);
      return true;
    }
    return await handleSearchAnswer(
      session,
      batch.items[0] ?? trimmedAnswer.replace(/\n+/g, " ")
    );
  }

  if (containsNumber(trimmedAnswer))
    return await handleReferenceAnswer(session, trimmedAnswer);

  switch (trimmedAnswer) {
    case KEYBOARD_KEYS.FOLLOW_UP_FOLLOW.key.text:
    case KEYBOARD_KEYS.FOLLOW_UP_HISTORY.key.text:
    case KEYBOARD_KEYS.FOLLOW_UP_FOLLOW_MANUAL.key.text:
      return false;
  }

  if (trimmedAnswer.split(" ").length < 2) {
    await session.sendMessage(
      "Saisie incorrecte. Veuillez réessayer:\nFormat : *Prénom Nom*",
      { keyboard: SEARCH_PROMPT_KEYBOARD }
    );
    return true;
  }

  await searchPersonHistory(session, "Historique " + trimmedAnswer, "latest");

  return true;
}

export const searchCommand = async (session: ISession): Promise<void> => {
  session.log({ event: "/search" });
  await askSearchQuestion(session);
};

export const fullHistoryCommand = async (
  session: ISession,
  msg?: string
): Promise<void> => {
  session.log({ event: "/history" });

  if (msg == undefined) {
    await logError("Telegram", "/history command called without msg argument");
    return;
  }

  const personName = msg.split(" ").slice(1).join(" ");

  if (personName.length == 0) {
    await session.sendMessage(
      "Saisie incorrecte. Veuillez réessayer:\nFormat : *Rechercher Prénom Nom*",
      { keyboard: SEARCH_PROMPT_KEYBOARD }
    );
    return;
  }
  await searchPersonHistory(session, "Historique " + personName, "full");
};

// returns whether the person exists
export async function searchPersonHistory(
  session: ISession,
  message: string,
  historyType: "full" | "latest" = "latest",
  noSearch = false,
  fromFollow = false
): Promise<void> {
  try {
    const personName = message.split(" ").slice(1).join(" ");

    let JORFRes_data: JORFSearchItem[] | null = [];
    if (!noSearch)
      JORFRes_data = await callJORFSearchPeople(
        personName,
        session.messageApp,
        keepTypingWhileRetrying(session)
      );
    const nbRecords = JORFRes_data?.length ?? 0;

    if (nbRecords == 0 || JORFRes_data == null) {
      const tempKeyboard: Keyboard = cloneKeyboard(SEARCH_RESULT_BASE_KEYBOARD);

      const personNameSplit = personName.split(" ");
      if (personNameSplit.length < 2) {
        // Minimum is two words: Prénom + Nom
        await session.sendMessage(
          "Saisie incorrecte. Veuillez réessayer:\nFormat : *Rechercher Prénom Nom*",
          { keyboard: tempKeyboard }
        );
        return;
      }
      const prenomNom = personNameSplit.join(" ");
      const nomPrenom = `${personNameSplit.slice(1).join(" ")} ${personNameSplit[0]}`;

      if (session.user?.checkFollowedName(nomPrenom)) {
        const text = `Vous suivez manuellement *${prenomNom}* ✅`;
        await session.sendMessage(text);
        return;
      }

      let text: string;
      if (JORFRes_data == null) {
        text = `${JORFSEARCH_UNAVAILABLE_TEXT}\n\nVous pouvez utiliser le bouton ci-dessous pour forcer un suivi manuel.`;
      } else {
        text = `*${personName}* est introuvable au JO !\n\nAssurez vous d'avoir bien tapé le prénom et le nom correctement !\\splitSi votre saisie est correcte, il est possible que la personne ne soit pas encore apparue au JO.\n\nUtilisez le bouton ci-dessous pour forcer le suivi sur les nominations à venir.`;
      }

      tempKeyboard.unshift([KEYBOARD_KEYS.FOLLOW_UP_FOLLOW_MANUAL.key]);

      await askFollowUpQuestion(session, text, handleSearchFollowUp, {
        context: {
          prenomNom,
          JORFOffline: JORFRes_data == null
        },
        messageOptions: {
          keyboard: tempKeyboard
        }
      });
      return;
    }
    const tempKeyboard: Keyboard = [];

    let peopleFromDB: IPeople | null = null;

    const nomPrenom = JORFRes_data[0].nom + " " + JORFRes_data[0].prenom;
    const prenomNom = JORFRes_data[0].prenom + " " + JORFRes_data[0].nom;

    // Transform manual follow into strong follow
    if (session.user?.checkFollowedName(nomPrenom)) {
      const text = `Vous suivez manuellement *${prenomNom}* ✅`;
      await session.sendMessage(text);

      peopleFromDB = await People.findOrCreate({
        nom: JORFRes_data[0].nom,
        prenom: JORFRes_data[0].prenom
      });
      await session.user.addFollowedPeople(peopleFromDB);
      await session.user.removeFollowedName(nomPrenom);

      await session.sendMessage(
        `*${prenomNom}* a été ajouté vos suivis manuels`,
        { forceNoKeyboard: true }
      );
    }
    let numberFollowers: number | undefined;

    peopleFromDB ??= await People.findOne({
      nom: JORFRes_data[0].nom,
      prenom: JORFRes_data[0].prenom
    });
    if (peopleFromDB != null) {
      numberFollowers = await User.countDocuments({
        followedPeople: { $elemMatch: { peopleId: peopleFromDB._id } }
      });
    }

    let text = "";
    if (historyType === "latest") {
      text += formatSearchResult(
        JORFRes_data.slice(0, 2),
        session.messageApp !== "WhatsApp",
        {
          isConfirmation: true,
          numberUserFollowing: numberFollowers
        }
      );
    } else {
      text += formatSearchResult(
        JORFRes_data,
        session.messageApp !== "WhatsApp",
        {
          numberUserFollowing: numberFollowers
        }
      );
    }

    // Check if the user has an account and follows the person
    let isUserFollowingPerson: boolean | null;
    if (session.user == null) {
      isUserFollowingPerson = false;
    } else {
      const people: IPeople | null = await People.findOne({
        nom: JORFRes_data[0].nom,
        prenom: JORFRes_data[0].prenom
      })
        .collation({ locale: "fr", strength: 2 }) // case-insensitive, no regex
        .lean();

      isUserFollowingPerson = !(
        people === null ||
        !isPersonAlreadyFollowed(people, session.user.followedPeople)
      );
    }

    if (nbRecords > 2 || !isUserFollowingPerson) {
      if (historyType === "latest" && nbRecords > 2) {
        text += `\n${String(nbRecords - 2)} autres mentions au JORF non affichées.\n`;
        if (session.messageApp === "Signal")
          text += `\nPour voir l'historique complet, utilisez la commande: *Historique ${prenomNom}*.\n`;

        tempKeyboard.push([KEYBOARD_KEYS.FOLLOW_UP_HISTORY.key]);
      }
      if (!isUserFollowingPerson) {
        tempKeyboard.unshift([KEYBOARD_KEYS.FOLLOW_UP_FOLLOW.key]);
      }
    }

    if (!fromFollow) {
      if (isUserFollowingPerson) {
        text += `\nVous suivez *${prenomNom}* ✅`;
      } else {
        text += `\nVous ne suivez pas *${prenomNom}* 🙅‍♂️\n\n`;
        if (session.messageApp === "Signal")
          text += `Pour suivre, utilisez la commande:\n*Suivre ${prenomNom}*`;
      }
    }
    if (tempKeyboard.length < 2)
      tempKeyboard.push([KEYBOARD_KEYS.PEOPLE_SEARCH_NEW.key]);
    tempKeyboard.push([KEYBOARD_KEYS.MAIN_MENU.key]);

    await askFollowUpQuestion(session, text, handleSearchFollowUp, {
      context: {
        prenomNom
      },
      messageOptions: {
        keyboard: tempKeyboard
      }
    });

    return;
  } catch (error) {
    await logError(session.messageApp, "Error in search command", error);
  }
  return;
}

interface SearchFollowUpContext {
  prenomNom: string;
  JORFOffline?: boolean;
}

async function handleSearchFollowUp(
  session: ISession,
  answer: string,
  context: SearchFollowUpContext
): Promise<boolean> {
  const trimmedAnswer = answer.trim();

  switch (trimmedAnswer) {
    case KEYBOARD_KEYS.FOLLOW_UP_FOLLOW.key.text:
      await followCommand(session, "Suivre " + context.prenomNom);
      return true;
    case KEYBOARD_KEYS.FOLLOW_UP_HISTORY.key.text:
      await searchPersonHistory(
        session,
        "Historique " + context.prenomNom,
        "full"
      );
      return true;
    case KEYBOARD_KEYS.FOLLOW_UP_FOLLOW_MANUAL.key.text:
      await manualFollowCommand(session, "SuivreN " + context.prenomNom);
      return true;
  }
  return false;
}

export const followCommand = async (
  session: ISession,
  msg: string
): Promise<void> => {
  try {
    session.log({ event: "/follow" });

    const msgSplit = msg.split(" ");

    if (msgSplit.length < 3) {
      await session.sendMessage(
        "Saisie incorrecte. Veuillez réessayer:\nFormat : *Suivre Prénom Nom*"
      );
      return;
    }

    const personName = msgSplit.slice(1).join(" ");

    const JORFRes = await callJORFSearchPeople(
      personName,
      session.messageApp,
      keepTypingWhileRetrying(session)
    );
    if (JORFRes == null || JORFRes.length == 0) {
      // redirect to manual follow
      await searchPersonHistory(
        session,
        "Historique " + personName,
        "latest",
        false,
        true
      );
      return;
    }

    // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
    if (session.user == null) {
      session.user = await User.findOrCreate(session);
    }

    const people = await People.findOrCreate({
      nom: JORFRes[0].nom,
      prenom: JORFRes[0].prenom
    });

    let text = "";
    if (await session.user.addFollowedPeople(people)) {
      text += `Vous suivez maintenant *${JORFRes[0].prenom} ${JORFRes[0].nom}* ✅`;
    } else {
      // With the search/follow flow this would happen only if the user types the "Suivre **" manually
      text += `Vous suivez déjà *${JORFRes[0].prenom} ${JORFRes[0].nom}* ✅`;
    }

    await session.sendMessage(text, { keyboard: SEARCH_PROMPT_KEYBOARD });
  } catch (error) {
    await logError(session.messageApp, "Error in /search command", error);
  }
};
export const manualFollowCommand = async (
  session: ISession,
  msg?: string
): Promise<void> => {
  session.log({ event: "/follow-name" });

  const personNameSplit = cleanPeopleName(
    removeSpecialCharacters(msg ?? "")
      .trim()
      .replaceAll("  ", " ")
  )
    .split(" ")
    .slice(1);

  if (personNameSplit.length < 2) {
    await session.sendMessage(
      "Saisie incorrecte. Veuillez réessayer:\nFormat : *SuivreN Prénom Nom*"
    );
    return;
  }

  const prenomNom = personNameSplit.join(" ");
  const nomPrenom = `${personNameSplit.slice(1).join(" ")} ${personNameSplit[0]}`;

  const JORFResult = await callJORFSearchPeople(
    prenomNom,
    session.messageApp,
    keepTypingWhileRetrying(session)
  );
  if (JORFResult == null) {
    await session.sendMessage(JORFSEARCH_UNAVAILABLE_TEXT);
    return;
  }
  if (JORFResult.length > 0) {
    await followCommand(session, "Suivre " + prenomNom);
    return;
  }

  if (session.user?.checkFollowedName(nomPrenom)) {
    await session.sendMessage(
      `Vous suivez déjà *${prenomNom}* (ou orthographe alternative prise en compte) ✅`
    );
    return;
  }

  session.user = await User.findOrCreate(session);
  await session.user.addFollowedName(nomPrenom);

  await session.sendMessage(
    `Le suivi manuel a été ajouté à votre profil en tant que *${nomPrenom}* ✅`
  );
};

type PeopleBatchEntry =
  | { kind: "invalid"; input: string }
  | { kind: "unavailable"; input: string }
  | {
      kind: "found";
      input: string;
      nom: string;
      prenom: string;
      mentions: number;
      alreadyFollowed: boolean;
    }
  | {
      kind: "manual";
      input: string;
      prenomNom: string;
      nomPrenom: string;
      alreadyFollowed: boolean;
    };

type AddablePeopleEntry = Extract<
  PeopleBatchEntry,
  { kind: "found" | "manual" }
>;

async function resolvePeopleBatchEntry(
  session: ISession,
  input: string
): Promise<PeopleBatchEntry> {
  const nameSplit = cleanPeopleName(removeSpecialCharacters(input))
    .split(" ")
    .filter(Boolean);
  if (containsNumber(input) || nameSplit.length < 2)
    return { kind: "invalid", input };

  const prenomNom = nameSplit.join(" ");
  const JORFRes = await callJORFSearchPeople(
    prenomNom,
    session.messageApp,
    keepTypingWhileRetrying(session)
  );
  if (JORFRes == null) return { kind: "unavailable", input };

  if (JORFRes.length === 0) {
    const nomPrenom = `${nameSplit.slice(1).join(" ")} ${nameSplit[0]}`;
    return {
      kind: "manual",
      input,
      prenomNom,
      nomPrenom,
      alreadyFollowed: session.user?.checkFollowedName(nomPrenom) ?? false
    };
  }

  const { nom, prenom } = JORFRes[0];
  let alreadyFollowed = false;
  if (session.user != null) {
    const people: IPeople | null = await People.findOne({ nom, prenom })
      .collation({ locale: "fr", strength: 2 })
      .lean();
    alreadyFollowed =
      people != null &&
      isPersonAlreadyFollowed(people, session.user.followedPeople);
  }
  return {
    kind: "found",
    input,
    nom,
    prenom,
    mentions: JORFRes.length,
    alreadyFollowed
  };
}

function peopleBatchEntryName(entry: AddablePeopleEntry): string {
  return entry.kind === "found"
    ? `${entry.prenom} ${entry.nom}`
    : entry.prenomNom;
}

async function handlePeopleBatch(
  session: ISession,
  names: string[],
  overflow: string[]
): Promise<void> {
  void session.sendMessage("Recherche en cours ...", {
    forceNoKeyboard: true
  });
  session.sendTypingAction();

  const entries = await mapWithConcurrency(
    names,
    PEOPLE_BATCH_SEARCH_CONCURRENCY,
    (name) => resolvePeopleBatchEntry(session, name)
  );

  const addable: AddablePeopleEntry[] = [];
  const alreadyFollowed: string[] = [];
  const skipped: string[] = [];
  for (const entry of entries) {
    switch (entry.kind) {
      case "invalid":
        skipped.push(`*${entry.input}* : format invalide (Prénom Nom attendu)`);
        break;
      case "unavailable":
        skipped.push(
          `*${entry.input}* : recherche indisponible, réessayez plus tard`
        );
        break;
      default:
        if (entry.alreadyFollowed)
          alreadyFollowed.push(peopleBatchEntryName(entry));
        else addable.push(entry);
    }
  }

  let text = "";
  if (addable.length > 0) {
    text +=
      "Voici les personnes à suivre :\n\n" +
      addable
        .map((entry, i) => {
          const detail =
            entry.kind === "found"
              ? plural(entry.mentions, "mention au JO", "mentions au JO")
              : "introuvable au JO, suivi manuel des nominations à venir";
          return `${String(i + 1)}. *${peopleBatchEntryName(entry)}* : ${detail}`;
        })
        .join("\n");
  }
  if (alreadyFollowed.length > 0) {
    text +=
      (text === "" ? "" : "\n\n") +
      "Déjà suivies (ignorées) :" +
      alreadyFollowed.map((name) => `\n- *${name}* ✅`).join("");
  }
  if (skipped.length > 0) {
    text +=
      (text === "" ? "" : "\n\n") +
      "Non traitées :" +
      skipped.map((line) => `\n- ${line}`).join("");
  }
  if (overflow.length > 0) {
    text +=
      `\n\nAu-delà de ${String(BATCH_MAX_ITEMS)} noms par envoi, les suivants n'ont pas été pris en compte :` +
      overflow.map((name) => `\n- *${name}*`).join("") +
      "\nRenvoyez-les dans un second message.";
  }

  if (addable.length === 0) {
    await session.sendMessage(text, { keyboard: SEARCH_PROMPT_KEYBOARD });
    return;
  }

  text += `\\split${BATCH_INSTRUCTIONS}`;

  const sent = await askBatchConfirmation(
    session,
    text,
    addable.length,
    async (s, indexes) => {
      await addBatchPeople(
        s,
        indexes.map((i) => addable[i])
      );
    }
  );
  if (!sent) {
    await logError(
      session.messageApp,
      "Erreur dans search en envoyant le récapitulatif d'un suivi groupé"
    );
  }
}

async function addBatchPeople(
  session: ISession,
  entries: AddablePeopleEntry[]
): Promise<void> {
  try {
    // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
    if (session.user == null) {
      session.user = await User.findOrCreate(session);
    }

    const added: string[] = [];
    for (const entry of entries) {
      if (entry.kind === "found") {
        const people = await People.findOrCreate({
          nom: entry.nom,
          prenom: entry.prenom
        });
        const isNew = await session.user.addFollowedPeople(people);
        // A manual follow of the same person becomes a regular follow.
        const nomPrenom = `${entry.nom} ${entry.prenom}`;
        if (session.user.checkFollowedName(nomPrenom))
          await session.user.removeFollowedName(nomPrenom);
        if (isNew) {
          added.push(`*${peopleBatchEntryName(entry)}*`);
          session.log({ event: "/follow" });
        }
      } else if (await session.user.addFollowedName(entry.nomPrenom)) {
        added.push(`*${entry.prenomNom}* (suivi manuel)`);
        session.log({ event: "/follow-name" });
      }
    }

    let text =
      added.length > 0
        ? `${plural(added.length, "personne suivie", "personnes suivies")} ✅` +
          added.map((line) => `\n- ${line}`).join("")
        : "Aucun nouveau suivi ajouté.";
    const skippedCount = entries.length - added.length;
    if (skippedCount > 0)
      text += `\n\n${plural(skippedCount, "personne était déjà suivie", "personnes étaient déjà suivies")}.`;

    await session.sendMessage(text, { keyboard: SEARCH_PROMPT_KEYBOARD });
  } catch (error) {
    await logError(session.messageApp, "Error in people batch follow", error);
  }
}
