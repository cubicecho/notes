/**
 * Wiring for the GraphQL-as-MCP endpoint.
 *
 * The handler this returns serves every GraphQL root field as an MCP tool via
 * @cubicecho/graphql-mcp. Two things make it safe by construction:
 *
 * - It builds the *permission-wrapped* schema (`buildAppSchema`) itself, so the
 *   unwrapped (CASL-free) schema can never be exposed over MCP by a miswiring.
 * - It derives per-request GraphQL context from the same `createContext` as
 *   `/graphql`, so dual auth (user session or org-scoped API token) and every
 *   CASL rule apply to MCP tool calls identically — an MCP caller can do exactly
 *   what it could over `/graphql`, no more.
 */

import {
  type BuildToolsOptions,
  type McpHttpHandler,
  NameCase,
  createHttpHandler,
} from '@cubicecho/graphql-mcp';
import type { DB } from '@cubicecho/notes-db';
import { createContext } from './context.ts';
import { buildAppSchema } from './schema/index.ts';

/**
 * How the schema's root fields become tools. Tool names stay the GraphQL field
 * names (`createNote`), as they were before graphql-mcp 4 made snake_case the
 * default.
 */
export const MCP_TOOL_OPTIONS: Readonly<BuildToolsOptions> = Object.freeze({
  nameCase: NameCase.preserve,
});

/**
 * Builds the Express/Node request handler for the `/mcp` endpoint. Tool
 * descriptors are built once; each request gets a fresh server and a context
 * derived from its `Authorization` header. It serves both MCP protocol eras
 * on one URL (2025-era clients statelessly). Call `close()` on it once, at
 * shutdown.
 *
 * @param opts - The database the permission-wrapped schema runs against.
 * @returns The handler, to mount with `app.all('/mcp', ...)`.
 */
export function createMcpHttpHandler(opts: {
  db: DB;
}): McpHttpHandler {
  return createHttpHandler({
    schema: buildAppSchema(opts.db),
    ...MCP_TOOL_OPTIONS,
    contextFromRequest: (req) =>
      createContext({
        db: opts.db,
        authHeader: req.headers.authorization,
      }),
  });
}
