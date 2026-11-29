import { PostgreSqlContainer } from "@testcontainers/postgresql";
import type { TestProject } from "vitest/node";

/** The PostgreSQL version the platform runs on. Change it here and in docs/02 together. */
export const POSTGRES_IMAGE = "postgres:18.7-alpine";

/** Starts one real PostgreSQL in Docker for the whole test run. Each test file makes its own database inside it. */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const container = await new PostgreSqlContainer(POSTGRES_IMAGE).start();
  project.provide("postgresUri", container.getConnectionUri());
  return async () => {
    await container.stop();
  };
}

declare module "vitest" {
  export interface ProvidedContext {
    postgresUri: string;
  }
}
