/**
 * The price file v2 prices with, as written: `models.json`, every model's
 * price in one file. The prices bot keeps it in line with the providers'
 * official pages, and the console publishes it as its `/models.json`.
 *
 * The one place the file is imported, so the gateway, the console and the
 * tests all read the same prices.
 *
 * Until v2 is released, the bot updates v1's `src/usage/models.json` on main.
 * Those updates are brought here by hand: for every model main lists, main's
 * entry replaces this file's; a model only v2 prices keeps its entry.
 */
import models from "./models.json" with { type: "json" };

export type PriceFile = Readonly<Record<string, Readonly<Record<string, Readonly<Record<string, unknown>>>>>>;

/** The whole price file. */
export const PRICE_FILE: PriceFile = models as PriceFile;
