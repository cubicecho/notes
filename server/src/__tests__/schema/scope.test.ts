import assert from 'node:assert/strict';
import { before, beforeEach, describe, it } from 'node:test';
import {
  apiTokens,
  magicLinks,
  notes,
  orgMembers,
  orgs,
  provisionUser,
} from '@cubicecho/notes-db';
import { eq } from 'drizzle-orm';
import {
  GraphQLObjectType,
  GraphQLSchema,
  graphql,
  printSchema,
} from 'graphql';
import { type Context, createContext } from '../../context.ts';
import { generateApiToken } from '../../lib/api-token.ts';
import {
  assertEveryRootFieldHasRule,
  buildBaseSchema,
} from '../../schema/index.ts';
import { narrowWhere, scopeQueries } from '../../schema/scope.ts';
import { cleanDb, createTestContext, first } from '../helpers/db.ts';

type Rows = Record<string, unknown>[];

describe('what a caller can reach', () => {
  let ctx: Awaited<ReturnType<typeof createTestContext>>;
  let alice: { id: string; personalOrgId: string; orgId: string };
  let bob: { id: string; personalOrgId: string; orgId: string };

  async function addUser(name: string) {
    const { user, personalOrgId } = await provisionUser(ctx.db, {
      email: `${name}@example.com`,
    });
    const org = first(
      await ctx.db
        .insert(orgs)
        .values({ name: `${name} org` })
        .returning(),
    );
    await ctx.db
      .insert(orgMembers)
      .values({ orgId: org.id, userId: user.id, role: 'owner' });
    await ctx.db.insert(notes).values([
      { userId: user.id, orgId: personalOrgId, title: `${name} personal` },
      { userId: user.id, orgId: org.id, title: `${name} shared` },
    ]);
    return { id: user.id, personalOrgId, orgId: org.id };
  }

  async function run(source: string, contextValue: Context) {
    const result = await graphql({ schema: ctx.schema, source, contextValue });
    // graphql's objects have no prototype, which deepEqual counts as a difference.
    return { ...result, data: JSON.parse(JSON.stringify(result.data ?? null)) };
  }

  async function rows(source: string, context: Context): Promise<Rows> {
    const result = await run(source, context);
    assert.equal(result.errors, undefined);
    return first(Object.values(result.data ?? {})) as Rows;
  }

  async function refusal(source: string, context: Context): Promise<string> {
    const result = await run(source, context);
    return first(result.errors ?? []).message;
  }

  before(async () => {
    ctx = await createTestContext();
  });

  beforeEach(async () => {
    await cleanDb(ctx.db);
    await ctx.db.delete(magicLinks);
    alice = await addUser('alice');
    bob = await addUser('bob');
  });

  describe('reads', () => {
    it("lists only notes in the caller's orgs", async () => {
      const found = await rows('{ note { title } }', ctx.makeContext(bob.id));
      const titles = found.map((note) => note.title).sort();
      assert.deepEqual(titles, ['bob personal', 'bob shared']);
    });

    it("hides another org's rows from every list", async () => {
      const bobs = ctx.makeContext(bob.id);
      assert.equal((await rows('{ org { id } }', bobs)).length, 2);
      assert.equal((await rows('{ orgMember { orgId } }', bobs)).length, 2);
      assert.deepEqual(await rows('{ user { email } }', bobs), [
        { email: 'bob@example.com' },
      ]);
    });

    it('cannot be widened by what the client filters on', async () => {
      const bobs = ctx.makeContext(bob.id);
      const filters = [
        `{ orgId: { eq: "${alice.orgId}" } }`,
        `{ orgId: { inArray: ["${alice.orgId}"] } }`,
        `{ orgId: { OR: [{ eq: "${alice.orgId}" }, { isNotNull: true }] }, title: { like: "alice%" } }`,
        '{ OR: [{ title: { like: "alice%" } }, { title: { eq: "alice personal" } }] }',
        '{ orgId: null, title: { like: "alice%" } }',
      ];
      for (const where of filters) {
        const found = await rows(`{ note(where: ${where}) { title } }`, bobs);
        assert.deepEqual(found, [], where);
      }
    });

    it("hides another org's row from single queries", async () => {
      const result = await run(
        '{ noteSingle(where: { title: { like: "alice%" } }) { title } }',
        ctx.makeContext(bob.id),
      );
      assert.equal(result.errors, undefined);
      assert.equal(result.data?.noteSingle, null);
    });

    it('answers nothing to a caller in no org', async () => {
      await ctx.db.delete(orgMembers).where(eq(orgMembers.userId, bob.id));
      const bobs = ctx.makeContext(bob.id);
      assert.deepEqual(await rows('{ note { title } }', bobs), []);
    });

    it('shows the members of a shared org, and not their other orgs', async () => {
      await ctx.db
        .insert(orgMembers)
        .values({ orgId: alice.orgId, userId: bob.id, role: 'member' });
      const bobs = ctx.makeContext(bob.id);
      const found = await rows(
        `{ org(where: { id: { eq: "${alice.orgId}" } }) { notes { title user { email } } members { userId } } }`,
        bobs,
      );
      assert.deepEqual(first(found).notes, [
        { title: 'alice shared', user: { email: 'alice@example.com' } },
      ]);
      const mine = await rows('{ note { title } }', bobs);
      assert.equal(
        mine.some((note) => note.title === 'alice personal'),
        false,
      );
    });

    it('keeps an API token inside its org', async () => {
      const { token, tokenHash, tokenPrefix } = generateApiToken();
      await ctx.db.insert(apiTokens).values({
        orgId: bob.orgId,
        createdByUserId: bob.id,
        name: 'ci',
        tokenPrefix,
        tokenHash,
      });
      const context = await createContext({
        db: ctx.db,
        authHeader: `Bearer ${token}`,
      });
      assert.deepEqual(await rows('{ note { title } }', context), [
        { title: 'bob shared' },
      ]);
      const me = await run('{ me { personalOrg { id } } }', context);
      assert.deepEqual(me.data?.me, { personalOrg: null });
    });

    it("answers the caller's own personal org", async () => {
      const me = await run(
        '{ me { personalOrg { id } } }',
        ctx.makeContext(bob.id),
      );
      assert.deepEqual(me.data?.me, { personalOrg: { id: bob.personalOrgId } });
    });
  });

  describe('sign-in links', () => {
    it('are not served at all', () => {
      assert.doesNotMatch(printSchema(ctx.schema), /type MagicLink\b/);
      const names = [ctx.schema.getQueryType(), ctx.schema.getMutationType()]
        .flatMap((type) => Object.keys(type?.getFields() ?? {}))
        .filter((name) => /magicLink/i.test(name));
      assert.deepEqual(names, ['requestMagicLink', 'verifyMagicLink']);
    });

    it('still sign their holder in, once', async () => {
      await ctx.db.insert(magicLinks).values({
        email: 'bob@example.com',
        token: 'link',
        expiresAt: new Date(Date.now() + 60_000),
      });
      const verify =
        'mutation { verifyMagicLink(token: "link") { user { email } } }';
      const anonymous = ctx.makeContext(undefined);
      const result = await run(verify, anonymous);
      assert.deepEqual(result.data?.verifyMagicLink, {
        user: { email: 'bob@example.com' },
      });
      assert.match(await refusal(verify, anonymous), /already been used/);
    });
  });

  describe('writes', () => {
    it('cannot move a membership into another org', async () => {
      const message = await refusal(
        `mutation { updateOrgMembers(set: { orgId: "${alice.orgId}" }, where: { orgId: { eq: "${bob.orgId}" } }) { orgId } }`,
        ctx.makeContext(bob.id),
      );
      assert.equal(message, 'Forbidden');
    });

    it('cannot move a note into another org', async () => {
      const message = await refusal(
        `mutation { updateNotes(set: { title: "x", orgId: "${alice.orgId}" }, where: { orgId: { eq: "${bob.orgId}" } }) { id } }`,
        ctx.makeContext(bob.id),
      );
      assert.equal(message, 'Forbidden');
    });

    it('cannot change ids or owners', async () => {
      const bobs = ctx.makeContext(bob.id);
      const updates = [
        `updateUsers(set: { id: "${alice.id}" }, where: { id: { eq: "${bob.id}" } })`,
        `updateOrgs(set: { personalForUserId: "${alice.id}" }, where: { id: { eq: "${bob.orgId}" } })`,
        `updateNotes(set: { userId: "${alice.id}" }, where: { orgId: { eq: "${bob.orgId}" } })`,
      ];
      for (const update of updates) {
        const source = `mutation { ${update} { id } }`;
        assert.equal(await refusal(source, bobs), 'Forbidden', update);
      }
    });

    it('cannot create a note as someone else', async () => {
      const message = await refusal(
        `mutation { createNote(values: { userId: "${alice.id}", orgId: "${bob.orgId}" }) { id } }`,
        ctx.makeContext(bob.id),
      );
      assert.equal(message, 'Forbidden');
    });

    it('can still create a note as themselves', async () => {
      const result = await run(
        `mutation { createNote(values: { userId: "${bob.id}", orgId: "${bob.personalOrgId}", title: "mine" }) { title } }`,
        ctx.makeContext(bob.id),
      );
      assert.equal(result.errors, undefined);
      assert.deepEqual(result.data?.createNote, { title: 'mine' });
    });

    it('can still edit a note', async () => {
      const found = await rows(
        `mutation { updateNotes(set: { title: "new", content: "c" }, where: { orgId: { eq: "${bob.orgId}" } }) { title } }`,
        ctx.makeContext(bob.id),
      );
      assert.deepEqual(found, [{ title: 'new' }]);
    });
  });
});

describe('narrowWhere', () => {
  it('keeps only the asked-for ids that are in scope', () => {
    const where = narrowWhere({ orgId: { inArray: ['a', 'b'] } }, 'orgId', [
      'b',
      'c',
    ]);
    assert.deepEqual(where, { orgId: { inArray: ['b'] } });
  });

  it('narrows every variant of an OR', () => {
    const where = narrowWhere({ OR: [{ title: 't' }, {}] }, 'orgId', ['a']);
    assert.deepEqual(where, {
      OR: [
        { title: 't', orgId: { inArray: ['a'] } },
        { orgId: { inArray: ['a'] } },
      ],
    });
  });
});

describe('a schema that forgets access control', () => {
  it('is refused when a generated query has no scope', async () => {
    const { db } = await createTestContext();
    // The hand-written queries are added after scoping, so they stand for a new table's.
    const schema = buildBaseSchema(db);
    assert.throws(() => scopeQueries(schema), /has no read scope/);
  });

  it('is refused when a root field has no rule', () => {
    const schema = new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: {
          unguarded: { type: new GraphQLObjectType({ name: 'T', fields: {} }) },
        },
      }),
    });
    assert.throws(
      () => assertEveryRootFieldHasRule(schema),
      /Query\.unguarded has no permission rule/,
    );
  });
});
