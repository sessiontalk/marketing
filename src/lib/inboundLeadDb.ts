/**
 * Drizzle-backed InboundLeadStore over accounts / contacts / opportunities / activities.
 */
import { and, eq, notInArray, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { accounts, activities, contacts, opportunities } from "@/db/schema";
import type { InboundLeadStore } from "./inboundLead";

const CLOSED_STAGES = ["won", "lost"] as const;

export const dbInboundLeadStore: InboundLeadStore = {
  async findAccountByNameOrWebsite(name) {
    const [row] = await db
      .select({ id: accounts.id, name: accounts.name, website: accounts.website })
      .from(accounts)
      .where(or(eq(accounts.name, name), eq(accounts.website, name)))
      .limit(1);
    return row ?? null;
  },

  async createAccount(input) {
    const [row] = await db
      .insert(accounts)
      .values({
        name: input.name,
        website: input.website ?? null,
        notes: input.notes,
      })
      .returning({ id: accounts.id, name: accounts.name, website: accounts.website });
    return row;
  },

  async findContactByEmail(email) {
    const [row] = await db
      .select({
        id: contacts.id,
        email: contacts.email,
        accountId: contacts.accountId,
        signupSourcePage: contacts.signupSourcePage,
        signupMethod: contacts.signupMethod,
        adAttribution: contacts.adAttribution,
        unsubscribed: contacts.unsubscribed,
      })
      .from(contacts)
      .where(eq(contacts.email, email))
      .limit(1);
    return row ?? null;
  },

  async createContact(input) {
    const [row] = await db
      .insert(contacts)
      .values({
        email: input.email,
        username: input.email,
        source: input.source,
        accountId: input.accountId,
        signupSourcePage: input.signupSourcePage,
        signupMethod: input.signupMethod,
        adAttribution: input.adAttribution,
      })
      .returning({
        id: contacts.id,
        email: contacts.email,
        accountId: contacts.accountId,
        signupSourcePage: contacts.signupSourcePage,
        signupMethod: contacts.signupMethod,
        adAttribution: contacts.adAttribution,
        unsubscribed: contacts.unsubscribed,
      });
    return row;
  },

  async updateContact(id, patch) {
    const set: Record<string, unknown> = { updatedAt: patch.updatedAt };
    if (patch.accountId !== undefined) set.accountId = patch.accountId;
    if (patch.signupSourcePage !== undefined) set.signupSourcePage = patch.signupSourcePage;
    if (patch.adAttribution !== undefined) set.adAttribution = patch.adAttribution;

    const [row] = await db
      .update(contacts)
      .set(set)
      .where(eq(contacts.id, id))
      .returning({
        id: contacts.id,
        email: contacts.email,
        accountId: contacts.accountId,
        signupSourcePage: contacts.signupSourcePage,
        signupMethod: contacts.signupMethod,
        adAttribution: contacts.adAttribution,
        unsubscribed: contacts.unsubscribed,
      });
    return row;
  },

  async findOpenInboundOpportunity({ accountId, primaryContactId, namePrefix }) {
    // Match open (not won/lost) opportunities whose name starts with the kit prefix.
    // ESCAPE so kit names containing %/_ cannot broaden the match.
    const pattern = `${escapeLike(namePrefix)}%`;
    const [row] = await db
      .select({
        id: opportunities.id,
        accountId: opportunities.accountId,
        primaryContactId: opportunities.primaryContactId,
        name: opportunities.name,
        stage: opportunities.stage,
      })
      .from(opportunities)
      .where(
        and(
          eq(opportunities.accountId, accountId),
          eq(opportunities.primaryContactId, primaryContactId),
          notInArray(opportunities.stage, [...CLOSED_STAGES]),
          sql`${opportunities.name} ILIKE ${pattern} ESCAPE '\\'`
        )
      )
      .limit(1);
    return row ?? null;
  },

  async createOpportunity(input) {
    const [row] = await db
      .insert(opportunities)
      .values({
        accountId: input.accountId,
        primaryContactId: input.primaryContactId,
        name: input.name,
        stage: input.stage,
      })
      .returning({
        id: opportunities.id,
        accountId: opportunities.accountId,
        primaryContactId: opportunities.primaryContactId,
        name: opportunities.name,
        stage: opportunities.stage,
      });
    return row;
  },

  async createActivity(input) {
    const [row] = await db
      .insert(activities)
      .values({
        contactId: input.contactId,
        type: input.type,
        subject: input.subject,
        body: input.body,
        performedBy: input.performedBy,
        performedAt: new Date(),
      })
      .returning({ id: activities.id });
    return row;
  },
};

function escapeLike(s: string): string {
  return s.replace(/([\\%_])/g, "\\$1");
}
