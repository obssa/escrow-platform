import { fileURLToPath } from "node:url";
import { loadMigrations, type Migration } from "@escrow/ledger";

export const API_MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations", import.meta.url));

/** Every migration of the system, in the order they run: the ledger's, then the application's. */
export function allMigrations(): Migration[] {
  return [...loadMigrations(), ...loadMigrations(API_MIGRATIONS_DIR)];
}
