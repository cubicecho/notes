import type { GraphQLFieldResolver, GraphQLSchema } from 'graphql';
import type { Context } from '../context.ts';

/** Operators on one column, as drizzle-graphql's filter inputs send them. */
type ColumnFilter = {
  inArray?: string[] | null;
  OR?: ColumnFilter[] | null;
  [operator: string]: unknown;
};

/** A table's `where` argument. */
type TableFilter = {
  OR?: TableFilter[] | null;
  [column: string]: unknown;
};

/** Arguments of a generated query. */
type QueryArgs = { where?: TableFilter | null; [arg: string]: unknown };

/** Which rows of a table a caller may read: those whose `column` is one of `ids`. */
interface ReadScope {
  column: string;
  ids: (context: Context) => Promise<string[]>;
}

/** No row has it. drizzle-graphql refuses an empty `inArray`, so this stands for one. */
const NO_ROW_ID = '00000000-0000-0000-0000-000000000000';

/**
 * Lists the orgs the caller's credential reaches.
 *
 * @param context - The request.
 * @returns Their ids.
 */
async function memberOrgIds(context: Context): Promise<string[]> {
  const memberships = await context.getUserMemberships();
  return memberships.map((membership) => membership.orgId);
}

/**
 * Lists the caller and everyone they share an org with.
 *
 * @param context - The request.
 * @returns Their user ids.
 */
async function visibleUserIds(context: Context): Promise<string[]> {
  const orgIds = await memberOrgIds(context);
  const members: { userId: string }[] =
    orgIds.length === 0
      ? []
      : await context.db.query.orgMembers.findMany({
          where: { orgId: { in: orgIds } },
        });
  const self = context.userId === undefined ? [] : [context.userId];
  return [...new Set([...self, ...members.map((member) => member.userId)])];
}

/** The read scope of each generated table, by its query name. */
const SCOPES: Record<string, ReadScope> = {
  user: { column: 'id', ids: visibleUserIds },
  note: { column: 'orgId', ids: memberOrgIds },
  org: { column: 'id', ids: memberOrgIds },
  orgMember: { column: 'orgId', ids: memberOrgIds },
};

/**
 * Narrows one column's operators to a set of ids.
 *
 * @param filter - What the client asked for on the column.
 * @param ids - The ids it may read.
 * @returns Operators that match only ids in both.
 */
function narrowColumn(
  filter: ColumnFilter | null | undefined,
  ids: string[],
): ColumnFilter {
  if (filter?.OR?.length) {
    return {
      ...filter,
      OR: filter.OR.map((variant) => narrowColumn(variant, ids)),
    };
  }
  const asked = filter?.inArray;
  const allowed = asked ? ids.filter((id) => asked.includes(id)) : ids;
  return { ...filter, inArray: allowed.length > 0 ? allowed : [NO_ROW_ID] };
}

/**
 * Narrows a `where` so that it can only match rows in scope. Every variant of an
 * `OR` is narrowed, because drizzle-graphql refuses `OR` beside other fields.
 *
 * @param where - What the client asked for.
 * @param column - The scope's column.
 * @param ids - The ids the caller may read.
 * @returns The narrowed filter.
 */
export function narrowWhere(
  where: TableFilter | null | undefined,
  column: string,
  ids: string[],
): TableFilter {
  if (where?.OR?.length) {
    return {
      ...where,
      OR: where.OR.map((variant) => narrowWhere(variant, column, ids)),
    };
  }
  const filter = where?.[column] as ColumnFilter | null | undefined;
  return { ...where, [column]: narrowColumn(filter, ids) };
}

/**
 * Restricts a generated query's rows to its table's scope.
 *
 * @param resolve - The generated resolver.
 * @param scope - The table's scope.
 * @returns The scoped resolver.
 */
function scoped(
  resolve: GraphQLFieldResolver<unknown, Context, QueryArgs>,
  { column, ids }: ReadScope,
): GraphQLFieldResolver<unknown, Context, QueryArgs> {
  return async (parent, args, context, info) => {
    const where = narrowWhere(args.where, column, await ids(context));
    return resolve(parent, { ...args, where }, context, info);
  };
}

/**
 * Scopes every query drizzle-graphql generated to what the caller may read.
 *
 * Relations are not scoped, so `relations.ts` may only have ones that stay inside
 * a row the caller already reaches (a note's org, an org's members).
 *
 * @param schema - The generated schema, changed in place.
 * @throws For a generated query with no scope: a new table needs one here.
 */
export function scopeQueries(schema: GraphQLSchema): void {
  const fields = schema.getQueryType()?.getFields() ?? {};
  for (const field of Object.values(fields)) {
    const scope = SCOPES[field.name.replace(/Single$/, '')];
    if (scope === undefined || field.resolve === undefined) {
      throw new Error(
        `Query.${field.name} has no read scope (schema/scope.ts).`,
      );
    }
    field.resolve = scoped(field.resolve, scope);
  }
}
