/**
 * Lightweight CBS (למ"ס) metadata, verified unisex reference set, and country-keyed
 * lazy dataset loader so Home screen and Israel sessions never pull bundled name
 * datasets (or U.S. SSA assets) into the initial bundle.
 */

import { type CountryCode, DEFAULT_COUNTRY_CODE } from "@/types";

export { USA_UNISEX_NAMES, USA_UNISEX_NAMES_COUNT } from "./usaUnisexNames";
export { type CountryCode, DEFAULT_COUNTRY_CODE };

export const UNISEX_NAMES: ReadonlySet<string> = new Set<string>([
  "דניאל",
  "אורי",
  "נועם",
  "עומר",
  "אריאל",
  "עדי",
  "יובל",
  "עמית",
  "טל",
  "ליאור",
  "שי",
  "אור",
  "רוני",
  "עדן",
  "שחר",
  "מעיין",
  "גל",
  "אליה",
  "אופיר",
  "שרון",
  "שני",
  "רון",
  "חן",
  "הדר",
  "רותם",
  "אביב",
  "שיר",
  "הלל",
  "בר",
  "מאור",
  "אלי",
  "נטע",
  "אורן",
  "נור",
  "שקד",
  "אוריה",
  "גיל",
  "מלאק",
  "אימאן",
  "ליאל",
  "יהלי",
  "נגה",
  "ליאם",
  "זוהר",
  "רומי",
  "לירון",
  "ירדן",
  "אגם",
  "דור",
  "מורן",
  "נהוראי",
  "מור",
  "זיו",
  "ורד",
  "דורון",
  "שמחה",
  "אופק",
  "אמל",
  "ירין",
  "אוראל",
  "תהל",
  "עופרי",
  "טוהר",
  "ניצן",
  "ענבר",
  "דרור",
  "אלמוג",
  "רז",
  "ניב",
  "אביה",
  "גפן",
  "נוי",
  "עמנואל",
  "סמר",
  "אושר",
  "תום",
  "לירן",
  "גילי",
  "סתיו",
  "מישל",
  "מג'ד",
  "אסיל",
  "נריה",
  "כרם",
  "ארבל",
  "גלי",
  "יהב",
  "כרמל",
  "רום",
  "סהר",
  "שוהם",
  "שילה",
  "אורין",
  "דני",
  "ריאן",
  "ליעד",
  "לי",
  "בארי",
  "עינב",
  "תאיר",
  "ג'וד",
  "שלו",
  "יונה",
  "יהל",
  "רני",
  "וסאם",
  "לידור",
  "ביאן",
  "לירז",
  "ליאב",
  "אוריאן",
  "ריף",
  "אושרי",
  "אנוור",
  "אדר",
  "איליי",
  "לני",
  "ראם",
  "שובל",
  "שליו",
  "פלג",
  "בראאה",
  "אסלאם",
  "ים",
  "אליאור",
  "דין",
  "חנן",
  "יולי",
  "פרח",
  "זיין",
  "אלכס",
  "סימון",
  "שחף",
  "לורן",
  "אלן",
  "ג'יהאד",
  "ולרי",
  "עאטף",
  "רביע",
  "דולב",
  "מיאל",
  "אליאן",
  "סער",
  "עדיאל",
  "סול",
  "דניס",
  "סלאם",
  "פריאל",
  "ענאן",
  "ניל",
  "טום",
  "קורן",
  "ליב",
  "ריי",
  "מיתר",
  "סאלי",
  "רנה",
  "רביד",
  "צליל",
  "שמס",
  "מרסל",
  "יוני",
  "דקל",
  "סלאמה",
  "לוטם",
  "עוביידה",
  "לירי",
  "פז",
  "צור",
  "מרטין",
  "איאן",
  "קים",
  "גוד",
  "עברי",
  "אראל",
  "סאהר",
  "אילי",
  "זוהיר",
  "שגב",
  "גוני",
  "איב",
  "כרמי",
  "טומי",
  "גבי",
  "חמאדה",
  "פאר",
  "תבל",
  "הוד",
  "דיאא",
  "בדר",
  "גבע",
  "ברי",
  "אפיק",
  "ויקי",
  "מנור",
  "ויאם",
  "מרום",
  "דורי",
  "סיני",
  "מאורי",
  "ג'ואן",
  "מוריאל",
  "טוני",
  "אפק",
  "ימאן",
  "עדיה",
  "אופל",
  "מריאן",
  "אסי",
  "אסיף",
  "חושן",
  "מילאן",
  "מירון",
  "קאי",
  "אדריאן",
  "דר",
  "אייר",
  "סאן",
  "קרול",
  "כליל",
  "מיקי",
  "שביט",
  "רובין",
  "איחסאן",
  "שנהב",
  "קיאן",
  "אלירז",
  "תבור",
  "נרי",
  "תם",
  "רובי",
  "רדא",
  "ג'ון",
  "מטר",
  "לורנס",
  "נהאד",
  "מתי",
  "רימון",
  "אראם",
  "טובי",
  "קסם",
  "ליר",
  "אמור",
  "קדם",
  "להב",
  "ג'ולאן",
  "אל",
  "אוליביה",
  "טהר",
  "קשת",
  "ריין",
  "שרלי",
  "לישי",
  "רג'א",
  "סעדיה",
  "טלאור",
  "עהד",
  "צוף",
  "תימור",
  "ליפז",
  "נג'ואן",
  "קלוד",
  "מיטב",
  "פרי",
  "לוטן",
  "איילין",
  "איליא",
  "ארקאן",
  "ג'ואל",
  "תכלת",
  "אבבה",
  "לידר",
  "רמאח",
  "נורי",
  "סשה",
  "שלוה",
  "דיאן",
  "יער",
  "כארם",
  "דוראל",
  "מולו",
  "הני",
  "כיאן",
  "מירן",
  "נתי",
  "סולי",
  "אופרי",
  "אריאן",
  "פרנסיס",
  "דוריאן",
  "נוהאד",
  "לשם",
  "ניהאד",
  "דומיניק",
  "פביאן",
  "שיאל",
  "לאל",
  "יהלום",
  "לי-אור",
  "ריימונד",
  "וטן",
  "תאי",
  "ניראל",
  "סאני",
  "רימונד",
  "מנדי",
  "כוכב",
  "אדנה",
  "טאי",
  "ג'סי",
  "ספי",
  "קמיל",
  "רגא",
  "מילן",
  "טדלה",
  "אילאן",
  "שי-אל",
  "אשל",
  "סוף",
  "פוראת",
  "שר",
  "שושן",
  "אור אל",
  "נהר",
  "ארכאן",
  "מיראן",
  "דיאר",
  "לאור",
  "פסקל",
  "לי-ים",
  "אור-אל",
  "שלווה",
  "ג'יל",
]);

export const NAMES_DB_COUNT = 19734 as const;

export const UNISEX_NAMES_COUNT = 333 as const;

export const NAMES_DB_META = Object.freeze({
  count: 19734,
  unisexCount: 333,
  minCount: 5,
  maxCount: 130529,
});
const loadedNamesDbByCountry = new Map<CountryCode, Readonly<Record<string, number>>>();
const pendingNamesDbByCountry = new Map<CountryCode, Promise<Readonly<Record<string, number>>>>();

async function fetchCountryNamesDb(
  country: CountryCode,
): Promise<Readonly<Record<string, number>>> {
  if (country === "US") {
    const mod = await import("./usa/loadUsaNamesDb");
    return mod.loadUsaNamesDbData();
  }
  const mod = await import("./namesDbData.json");
  const raw = (mod.default ?? mod) as Record<string, number>;
  return Object.freeze(raw);
}

/**
 * Registers an already-loaded bundled names dataset for a country
 * (defaults to `"IL"` for backward compatibility, e.g. from `namesDb.ts`).
 */
export function registerLoadedNamesDb(data: Readonly<Record<string, number>>): void;
export function registerLoadedNamesDb(
  country: CountryCode,
  data: Readonly<Record<string, number>>,
): void;
export function registerLoadedNamesDb(
  countryOrData: CountryCode | Readonly<Record<string, number>>,
  maybeData?: Readonly<Record<string, number>>,
): void {
  if (typeof countryOrData === "string") {
    if (!maybeData) {
      throw new Error(`Missing dataset for country "${countryOrData}"`);
    }
    loadedNamesDbByCountry.set(countryOrData, maybeData);
    return;
  }
  loadedNamesDbByCountry.set(DEFAULT_COUNTRY_CODE, countryOrData);
}

/**
 * Returns the cached bundled names dataset for `country` (defaults to `"IL"`)
 * if it has already been loaded.
 */
export function getLoadedNamesDb(
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): Readonly<Record<string, number>> | null {
  return loadedNamesDbByCountry.get(country) ?? null;
}

/**
 * Lazily loads the bundled names dataset for `country` (defaults to `"IL"`) via
 * dynamic `import()` so each country's dataset stays in its own isolated async chunk.
 */
export async function loadNamesDb(
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): Promise<Readonly<Record<string, number>>> {
  const cached = loadedNamesDbByCountry.get(country);
  if (cached) {
    return cached;
  }
  let pending = pendingNamesDbByCountry.get(country);
  if (!pending) {
    pending = fetchCountryNamesDb(country)
      .then((frozen) => {
        loadedNamesDbByCountry.set(country, frozen);
        return frozen;
      })
      .catch((err) => {
        if (pendingNamesDbByCountry.get(country) === pending) {
          pendingNamesDbByCountry.delete(country);
        }
        throw err;
      });
    pendingNamesDbByCountry.set(country, pending);
  }
  return pending;
}

/**
 * Test-only helper to clear cached country datasets and in-flight promises.
 */
export function __resetLoadedNamesDbForTests(country?: CountryCode): void {
  if (country !== undefined) {
    loadedNamesDbByCountry.delete(country);
    pendingNamesDbByCountry.delete(country);
    return;
  }
  loadedNamesDbByCountry.clear();
  pendingNamesDbByCountry.clear();
}
