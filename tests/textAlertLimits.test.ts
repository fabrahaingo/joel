import { describe, expect, it } from "vitest";
import {
  alertMatchesTitle,
  buildTextAlertFilter,
  parseTextAlertQuery,
  prepareAlertTitle
} from "../utils/textAlertSearch.utils.ts";

const matches = (alert: string, title: string) =>
  alertMatchesTitle(parseTextAlertQuery(alert), prepareAlertTitle(title));

describe("text alert query", () => {
  it("keeps distinct meaningful words in singular form", () => {
    expect(
      parseTextAlertQuery(
        "Décrets relatifs à l'éducation, décret"
      ).keywords.map(({ singular }) => singular)
    ).toEqual(["decret", "relatif", "education"]);
  });

  it("keeps every word of a long expression", () => {
    const words = "alpha beta gamma delta epsilon zeta eta theta iota kappa";
    expect(parseTextAlertQuery(words).keywords).toHaveLength(10);
  });

  it("sets apart the words the index leaves out", () => {
    const query = parseTextAlertQuery("article 49 de décembre 2026");
    expect(query.keywords).toEqual([
      { singular: "article", prefix: "article" },
      { singular: "2026", prefix: null }
    ]);
    expect(query.unindexedWords).toEqual(["49", "decembre"]);
  });

  it("has no filter without a usable word", () => {
    for (const expression of ["   ", "de la et ou", "l'", "!!!"])
      expect(
        buildTextAlertFilter(parseTextAlertQuery(expression), new Date())
      ).toBeNull();
  });
});

describe("text alert match on a title", () => {
  it.each([
    ["budgets", "Arrêté portant budget annexe"],
    ["nomination arrêté", "Arrêté portant nomination"],
    ["ingénieurs armement", "Corps des ingénieurs de l'armement"],
    ["ENA", "Élèves de l'ENA"],
    ["sous-préfet", "Nomination d'un sous-préfet"],
    ["article 49", "Application de l'article 49 de la Constitution"],
    ["L. 214-1", "Application de l'article L. 214-1 du code"],
    ["8 mars", "Arrêté du 8 mars 2026 fixant"],
    ["S.N.C.F.", "Statut du personnel de la S.N.C.F."],
    ["maïs", "Semences de maïs"],
    ["Environnement", "Performance économique et environnementale"],
    ["cyber", "Agence de la cybersécurité"],
    ["travaux", "Ouverture de travaux publics"]
  ])("%s matches %s", (alert, title) => {
    expect(matches(alert, title)).toBe(true);
  });

  it.each([
    ["ENA", "Arrêté portant nomination en conseil d'administration"],
    ["IRA", "Département de la Miranda"],
    ["Finistère", "Ministère de l'intérieur"],
    ["budget social", "Arrêté portant budget annexe"],
    ["sous-préfet", "Nomination d'un préfet"],
    ["article 49", "Application de l'article 16 de la Constitution"],
    ["de la", "Décret de la Miranda"],
    ["Air", "Nomination d'une notaire salariée"],
    ["Air", "Aire urbaine"],
    ["Ozone", "Radio diffusée sur la zone de Confolens"],
    ["Environnement", "Aménagement et microenvironnement"],
    ["12345", "Décision 123456"],
    ["Nantes", "Tribunal de Nanterre"],
    ["procès", "Code de procédure pénale"],
    ["S.N.C.F.", "Nomination de M. Dupont (F.) au tribunal"],
    ["E.N.A.", "Permis de conduire de catégorie B + E"],
    ["Mme Son", "Nomination de Mme Durand"],
    ["8 mars", "Arrêté du 18 mars 2026 fixant"]
  ])("%s does not match %s", (alert, title) => {
    expect(matches(alert, title)).toBe(false);
  });
});
