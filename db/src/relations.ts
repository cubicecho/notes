import { defineRelations } from 'drizzle-orm';
import { notes } from './models/notes.ts';
import { orgMembers } from './models/org_members.ts';
import { orgs } from './models/orgs.ts';
import { users } from './models/users.ts';

// drizzle-graphql generates CRUD for every table listed here, so a table that
// holds secrets is left out: `magicLinks` (its tokens sign people in) and
// `apiTokens`.
export const relations = defineRelations(
  { users, notes, orgs, orgMembers },
  (r) => ({
    // No relations from a user. They would reach past the orgs the caller shares
    // with that user, and generated relation fields cannot be scoped.
    // `User.personalOrg` is hand-written in the server.
    users: {},
    notes: {
      user: r.one.users({ from: r.notes.userId, to: r.users.id }),
      org: r.one.orgs({ from: r.notes.orgId, to: r.orgs.id }),
    },
    orgs: {
      notes: r.many.notes({ from: r.orgs.id, to: r.notes.orgId }),
      members: r.many.orgMembers({ from: r.orgs.id, to: r.orgMembers.orgId }),
    },
    orgMembers: {
      org: r.one.orgs({ from: r.orgMembers.orgId, to: r.orgs.id }),
      user: r.one.users({ from: r.orgMembers.userId, to: r.users.id }),
    },
  }),
);
