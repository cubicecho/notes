import type { DB } from '@cubicecho/notes-db';
import { applyPermissions } from '@vantreeseba/graphql-casl';
import type { GraphQLSchema } from 'graphql';
import type { Resolvers } from '../__generated__/resolvers.ts';
import { permissions } from '../middleware/permissions/index.ts';
import { buildBaseSchema } from './base.ts';

export { buildBaseSchema };

/**
 * Refuses a schema with a root field the permissions map does not name.
 * graphql-casl runs an unlisted field with no check at all.
 *
 * @param schema - The schema about to be served.
 * @throws Naming the first field with no rule.
 */
export function assertEveryRootFieldHasRule(schema: GraphQLSchema): void {
  const rules = permissions as Record<string, Record<string, unknown>>;
  for (const type of [schema.getQueryType(), schema.getMutationType()]) {
    for (const name of Object.keys(type?.getFields() ?? {})) {
      if (type && rules[type.name]?.[name] === undefined) {
        throw new Error(`${type.name}.${name} has no permission rule.`);
      }
    }
  }
}

export function buildAppSchema(db: DB): GraphQLSchema {
  const schema = buildBaseSchema(db);
  assertEveryRootFieldHasRule(schema);
  return applyPermissions<Resolvers>(schema, permissions);
}
