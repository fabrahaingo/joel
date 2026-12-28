import { Schema as _Schema, model } from "mongoose";
import { IPeople, PeopleModel } from "../types.ts";
import { JORFSearchItem } from "../entities/JORFSearchResponse.ts";
import umami from "../utils/umami.ts";
const Schema = _Schema;

export interface LegacyPeople_V1 {
  nom: string;
  prenom: string;
  lastKnownPosition: JORFSearchItem;
}

// Name lookups compare names the way this collation does: case-insensitive,
// accent-sensitive. MongoDB only uses an index for a query with the same
// collation.
export const PEOPLE_NAME_COLLATION = { locale: "fr", strength: 2 } as const;

// Mirrors PEOPLE_NAME_COLLATION in memory (strength 2 is ICU's "accent"
// sensitivity).
const nameCollator = new Intl.Collator("fr", { sensitivity: "accent" });

function sameName(
  a: { nom: string; prenom: string },
  b: { nom: string; prenom: string }
): boolean {
  return (
    nameCollator.compare(a.nom, b.nom) === 0 &&
    nameCollator.compare(a.prenom, b.prenom) === 0
  );
}

const PeopleSchema = new Schema<IPeople, PeopleModel>(
  {
    nom: {
      type: String,
      required: true
    },
    prenom: {
      type: String,
      required: true
    }
  },
  { timestamps: true }
);

PeopleSchema.static(
  "findOrCreate",
  async function (peopleInfo: { nom: string; prenom: string }, lean = true) {
    const query = this.findOne({
      nom: peopleInfo.nom,
      prenom: peopleInfo.prenom
    }).collation(PEOPLE_NAME_COLLATION);
    if (lean) query.lean();

    let people: IPeople | null = await query.exec();

    if (people == null) {
      umami.log({ event: "/person-added" });
      people = await this.create({
        nom: peopleInfo.nom,
        prenom: peopleInfo.prenom
      });
    }

    return people;
  }
);

PeopleSchema.static(
  "findOrCreateMany",
  async function (
    peopleInfos: { nom: string; prenom: string }[]
  ): Promise<IPeople[]> {
    if (peopleInfos.length === 0) return [];

    // Input entries equal under the collation share one lookup and one
    // created document.
    const distinct: { nom: string; prenom: string }[] = [];
    const distinctIdx = peopleInfos.map((info) => {
      let idx = distinct.findIndex((d) => sameName(d, info));
      if (idx === -1) {
        idx = distinct.length;
        distinct.push({ nom: info.nom, prenom: info.prenom });
      }
      return idx;
    });

    const existing: IPeople[] = await this.find({
      $or: distinct.map((d) => ({ nom: d.nom, prenom: d.prenom }))
    })
      .collation(PEOPLE_NAME_COLLATION)
      .lean();

    const found = distinct.map((d) => existing.find((p) => sameName(p, d)));

    const missing = distinct.filter((_d, i) => found[i] === undefined);
    missing.forEach(() => {
      umami.log({ event: "/person-added" });
    });
    const created = missing.length > 0 ? await this.insertMany(missing) : [];

    let next = 0;
    const resolved: IPeople[] = found.map(
      (p) => p ?? (created[next++].toObject() as IPeople)
    );

    return distinctIdx.map((i) => resolved[i]);
  }
);

PeopleSchema.index(
  { prenom: 1, nom: 1 },
  { collation: PEOPLE_NAME_COLLATION, name: "prenom_1_nom_1_fr_2" }
);

export interface PeopleModelWithBatch extends PeopleModel {
  // Resolves every name with one query and one insert, creating the missing
  // People. The result is aligned with the input; entries equal under
  // PEOPLE_NAME_COLLATION resolve to the same document.
  findOrCreateMany: (
    people: { nom: string; prenom: string }[]
  ) => Promise<IPeople[]>;
}

export default model<IPeople, PeopleModelWithBatch>("People", PeopleSchema);
