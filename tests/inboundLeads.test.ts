import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import { requireApiKey } from "../src/lib/api-auth";
import { buildSendEmailInput, NEWSLETTER_FROM_EMAIL, NEWSLETTER_REPLY_TO } from "../src/lib/email";
import { normalizeEmail, type SuppressionStore } from "../src/lib/suppression";
import {
  INBOUND_LEAD_FROM,
  INBOUND_LEAD_REPLY_TO,
  INBOUND_LEAD_EMAIL_SUBJECT,
  INBOUND_LEAD_PERFORMED_BY,
  accountNameForEmail,
  activityBody,
  activitySubject,
  buildKitDeliveryEmail,
  isAllowedKitDownloadUrl,
  opportunityMatchPrefix,
  opportunityName,
  parseInboundLeadBody,
  processInboundLead,
  type InboundLeadStore,
  type InboundLeadAccount,
  type InboundLeadContact,
  type InboundLeadOpportunity,
} from "../src/lib/inboundLead";

const KIT = "The Enterprise Softphone Rollout & Security Kit";
const GOOD_URL =
  "https://sessiontalk.io/api/lead-magnet/download?token=abc123def456";

// ─── Auth ───────────────────────────────────────────────────────────

test("requireApiKey rejects missing/wrong key; accepts Bearer and x-api-key", () => {
  const prev = process.env.CRM_API_KEY;
  process.env.CRM_API_KEY = "test-crm-key-xyz";
  try {
    const noKey = new NextRequest("http://localhost/api/crm/inbound-leads", { method: "POST" });
    assert.equal(requireApiKey(noKey)?.status, 401);

    const bad = new NextRequest("http://localhost/api/crm/inbound-leads", {
      method: "POST",
      headers: { authorization: "Bearer wrong" },
    });
    assert.equal(requireApiKey(bad)?.status, 401);

    const bearer = new NextRequest("http://localhost/api/crm/inbound-leads", {
      method: "POST",
      headers: { authorization: "Bearer test-crm-key-xyz" },
    });
    assert.equal(requireApiKey(bearer), null);

    const header = new NextRequest("http://localhost/api/crm/inbound-leads", {
      method: "POST",
      headers: { "x-api-key": "test-crm-key-xyz" },
    });
    assert.equal(requireApiKey(header), null);
  } finally {
    if (prev === undefined) delete process.env.CRM_API_KEY;
    else process.env.CRM_API_KEY = prev;
  }
});

test("inbound-leads route wires requireApiKey and does not weaken middleware", () => {
  const route = readFileSync("src/app/api/crm/inbound-leads/route.ts", "utf8");
  assert.match(route, /requireApiKey\(req\)/);
  assert.match(route, /parseInboundLeadBody/);
  assert.match(route, /processInboundLead/);
  assert.match(route, /dbInboundLeadStore/);
  assert.match(route, /dbSuppressionStore/);

  const mw = readFileSync("src/middleware.ts", "utf8");
  assert.match(mw, /\/api\/crm\//);
  // Cookie skip only — API key still enforced in handlers.
  assert.match(mw, /API key checked in route handlers via requireApiKey/);
});

// ─── Download URL allowlist ─────────────────────────────────────────

test("isAllowedKitDownloadUrl accepts only sessiontalk.io lead-magnet download URLs", () => {
  assert.equal(isAllowedKitDownloadUrl(GOOD_URL), true);
  assert.equal(
    isAllowedKitDownloadUrl("https://sessiontalk.io/api/lead-magnet/download?token=x&utm=1"),
    true
  );

  for (const bad of [
    "http://sessiontalk.io/api/lead-magnet/download?token=x",
    "https://evil.com/api/lead-magnet/download?token=x",
    "https://sessiontalk.io.evil.com/api/lead-magnet/download?token=x",
    "https://sessiontalk.io/api/other?token=x",
    "https://sessiontalk.io/api/lead-magnet/download", // no token
    "https://sessiontalk.io/api/lead-magnet/download?token=",
    "https://user:pass@sessiontalk.io/api/lead-magnet/download?token=x",
    "https://sessiontalk.io:8443/api/lead-magnet/download?token=x",
    "https://sessiontalk.io/api/lead-magnet/download/../admin?token=x",
    "https://sessiontalk.io/api/lead-magnet/download?token=x#phish",
    "javascript:alert(1)",
    "//sessiontalk.io/api/lead-magnet/download?token=x",
    "",
    null,
    42,
  ]) {
    assert.equal(isAllowedKitDownloadUrl(bad as never), false, String(bad));
  }
});

test("parseInboundLeadBody rejects phishing downloadUrl hosts/paths", () => {
  const base = {
    email: "it@acme.com",
    kitName: KIT,
    sourcePage: "/enterprise-softphone-sso",
  };
  const bad = parseInboundLeadBody({
    ...base,
    downloadUrl: "https://phish.example/steal?token=x",
  });
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.equal(bad.error.field, "downloadUrl");

  const good = parseInboundLeadBody({ ...base, downloadUrl: GOOD_URL });
  assert.equal(good.ok, true);
  if (good.ok) {
    assert.equal(good.value.email, "it@acme.com");
    assert.equal(good.value.sendEmail, true);
    assert.equal(good.value.downloadUrl, GOOD_URL);
  }
});

test("parseInboundLeadBody normalizes email, validates required fields, defaults sendEmail", () => {
  assert.equal(parseInboundLeadBody({ kitName: KIT, sourcePage: "/x" }).ok, false);
  assert.equal(parseInboundLeadBody({ email: "bad", kitName: KIT, sourcePage: "/x" }).ok, false);
  assert.equal(parseInboundLeadBody({ email: "a@b.com", sourcePage: "/x" }).ok, false);
  assert.equal(parseInboundLeadBody({ email: "a@b.com", kitName: KIT }).ok, false);
  assert.equal(
    parseInboundLeadBody({ email: "a@b.com", kitName: KIT, sourcePage: "https://evil/" }).ok,
    false
  );

  const r = parseInboundLeadBody({
    email: "  IT@Acme.COM ",
    kitName: ` ${KIT} `,
    sourcePage: "/lp/enterprise-softphone-sso",
    asset: "enterprise-softphone-rollout-security-kit",
    attribution: { gclid: "G123", utm_source: "google", junk: "drop" },
    sendEmail: false,
  });
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.value.email, "it@acme.com");
    assert.equal(r.value.kitName, KIT);
    assert.equal(r.value.sendEmail, false);
    assert.deepEqual(r.value.attribution, { gclid: "G123", utm_source: "google" });
  }
});

// ─── Account naming ─────────────────────────────────────────────────

test("accountNameForEmail uses domain for corporate, full email for webmail", () => {
  assert.equal(accountNameForEmail("it@Acme.COM"), "acme.com");
  assert.equal(accountNameForEmail("jane@gmail.com"), "jane@gmail.com");
  assert.equal(accountNameForEmail("jane@outlook.com"), "jane@outlook.com");
  assert.equal(accountNameForEmail("jane@hotmail.com"), "jane@hotmail.com");
  assert.equal(accountNameForEmail("jane@yahoo.com"), "jane@yahoo.com");
  assert.equal(accountNameForEmail("jane@icloud.com"), "jane@icloud.com");
  assert.equal(accountNameForEmail("jane@proton.me"), "jane@proton.me");
});

// ─── Email payload ──────────────────────────────────────────────────

test("kit delivery email uses SessionTalk <support@…> From and support@ Reply-To", () => {
  assert.equal(INBOUND_LEAD_FROM, "SessionTalk <support@sessiontalk.co.uk>");
  assert.equal(INBOUND_LEAD_REPLY_TO, "support@sessiontalk.co.uk");
  assert.equal(INBOUND_LEAD_FROM, NEWSLETTER_FROM_EMAIL);
  assert.equal(INBOUND_LEAD_REPLY_TO, NEWSLETTER_REPLY_TO);

  const params = buildKitDeliveryEmail("it@acme.com", GOOD_URL);
  assert.equal(params.from, "SessionTalk <support@sessiontalk.co.uk>");
  assert.equal(params.replyTo, "support@sessiontalk.co.uk");
  assert.equal(params.subject, INBOUND_LEAD_EMAIL_SUBJECT);
  assert.equal(params.to, "it@acme.com");
  assert.match(params.text || "", /Download your PDF here/);
  assert.ok((params.text || "").includes(GOOD_URL));
  assert.doesNotMatch(params.text || "", /hello@/);
  assert.doesNotMatch(params.from || "", /hello@|noreply@/);

  const input = buildSendEmailInput(params);
  assert.equal(input.FromEmailAddress, "SessionTalk <support@sessiontalk.co.uk>");
  assert.deepEqual(input.ReplyToAddresses, ["support@sessiontalk.co.uk"]);
  assert.equal(input.Content?.Simple?.Subject?.Data, "Your Enterprise Softphone Rollout & Security Kit");
  assert.match(input.Content?.Simple?.Body?.Text?.Data || "", /10-step pilot test plan/);
  assert.match(input.Content?.Simple?.Body?.Html?.Data || "", /book-a-demo/);
});

// ─── In-memory store for processInboundLead ─────────────────────────

function memSuppression(initial: string[] = []) {
  const set = new Set(initial.map(normalizeEmail));
  const store: SuppressionStore = {
    async suppressed(emails) {
      return new Set(emails.map(normalizeEmail).filter((e) => set.has(e)));
    },
    async suppress(email) {
      const n = normalizeEmail(email);
      const created = !set.has(n);
      set.add(n);
      return { created };
    },
  };
  return { store, set };
}

function memInboundStore() {
  let seq = 0;
  const id = (p: string) => `${p}-${++seq}`;
  const accounts = new Map<string, InboundLeadAccount>();
  const contacts = new Map<string, InboundLeadContact>();
  const opportunities: InboundLeadOpportunity[] = [];
  const activities: Array<{
    contactId: string;
    type: string;
    subject: string;
    body: string;
    performedBy: string;
  }> = [];

  const store: InboundLeadStore = {
    async findAccountByNameOrWebsite(name) {
      for (const a of accounts.values()) {
        if (a.name === name || a.website === name) return a;
      }
      return null;
    },
    async createAccount(input) {
      const a = { id: id("acct"), name: input.name, website: input.website ?? null };
      accounts.set(a.id, a);
      return a;
    },
    async findContactByEmail(email) {
      return contacts.get(normalizeEmail(email)) ?? null;
    },
    async createContact(input) {
      const c: InboundLeadContact = {
        id: id("ct"),
        email: input.email,
        accountId: input.accountId,
        signupSourcePage: input.signupSourcePage,
        signupMethod: input.signupMethod,
        adAttribution: input.adAttribution,
        unsubscribed: false,
      };
      contacts.set(c.email, c);
      return c;
    },
    async updateContact(contactId, patch) {
      const c = [...contacts.values()].find((x) => x.id === contactId);
      if (!c) throw new Error("missing contact");
      if (patch.accountId !== undefined) c.accountId = patch.accountId;
      if (patch.signupSourcePage !== undefined) c.signupSourcePage = patch.signupSourcePage;
      if (patch.adAttribution !== undefined) c.adAttribution = patch.adAttribution;
      return c;
    },
    async findOpenInboundOpportunity({ accountId, primaryContactId, namePrefix }) {
      return (
        opportunities.find(
          (o) =>
            o.accountId === accountId &&
            o.primaryContactId === primaryContactId &&
            !["won", "lost"].includes(o.stage) &&
            o.name.startsWith(namePrefix)
        ) ?? null
      );
    },
    async createOpportunity(input) {
      const o: InboundLeadOpportunity = {
        id: id("opp"),
        accountId: input.accountId,
        primaryContactId: input.primaryContactId,
        name: input.name,
        stage: input.stage,
      };
      opportunities.push(o);
      return o;
    },
    async createActivity(input) {
      activities.push(input);
      return { id: id("act") };
    },
  };

  return { store, accounts, contacts, opportunities, activities };
}

test("processInboundLead creates account/contact/opportunity/activity and sends email", async () => {
  const { store, accounts, contacts, opportunities, activities } = memInboundStore();
  const { store: suppression } = memSuppression();
  const sent: unknown[] = [];

  const parsed = parseInboundLeadBody({
    email: "IT@Acme.com",
    kitName: KIT,
    asset: "enterprise-softphone-rollout-security-kit",
    sourcePage: "/enterprise-softphone-sso",
    attribution: { gclid: "Cj0", utm_campaign: "sso-kit", utm_source: "google" },
    downloadUrl: GOOD_URL,
  });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;

  const out = await processInboundLead(parsed.value, {
    store,
    suppression,
    sendEmail: async (p) => {
      sent.push(p);
      return { id: "msg-1" };
    },
  });

  assert.equal(out.ok, true);
  if (!out.ok) return;
  assert.equal(out.result.emailSent, true);
  assert.equal(accounts.size, 1);
  const acct = [...accounts.values()][0];
  assert.equal(acct.name, "acme.com");
  assert.equal(contacts.get("it@acme.com")?.signupMethod, "lead_magnet");
  assert.equal(contacts.get("it@acme.com")?.signupSourcePage, "/enterprise-softphone-sso");
  assert.equal(contacts.get("it@acme.com")?.accountId, acct.id);
  assert.deepEqual(contacts.get("it@acme.com")?.adAttribution, {
    gclid: "Cj0",
    utm_campaign: "sso-kit",
    utm_source: "google",
  });
  assert.equal(opportunities.length, 1);
  assert.equal(opportunities[0].stage, "new");
  assert.equal(opportunities[0].name, opportunityName(KIT, "it@acme.com"));
  assert.equal(activities.length, 1);
  assert.equal(activities[0].type, "note");
  assert.equal(activities[0].performedBy, INBOUND_LEAD_PERFORMED_BY);
  assert.equal(activities[0].subject, activitySubject(KIT, "/enterprise-softphone-sso"));
  assert.match(activities[0].body, /"gclid": "Cj0"/);
  assert.match(activities[0].body, /kit_and_product_updates/);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], buildKitDeliveryEmail("it@acme.com", GOOD_URL));
});

test("processInboundLead dedupes account and open opportunity on repeat download", async () => {
  const mem = memInboundStore();
  const { store: suppression } = memSuppression();
  const sendEmail = async () => ({ id: "m" });

  const body = {
    email: "ops@contoso.com",
    kitName: KIT,
    sourcePage: "/mdm-softphone-deployment",
    downloadUrl: GOOD_URL,
    attribution: { gclid: "G1" },
  };
  const p1 = parseInboundLeadBody(body);
  assert.ok(p1.ok);
  if (!p1.ok) return;
  const first = await processInboundLead(p1.value, { store: mem.store, suppression, sendEmail });
  assert.ok(first.ok);

  const p2 = parseInboundLeadBody({
    ...body,
    sourcePage: "/softphone-provisioning",
    attribution: { gclid: "G2", utm_medium: "cpc" },
  });
  assert.ok(p2.ok);
  if (!p2.ok) return;
  const second = await processInboundLead(p2.value, { store: mem.store, suppression, sendEmail });
  assert.ok(second.ok);
  if (!first.ok || !second.ok) return;

  assert.equal(mem.accounts.size, 1);
  assert.equal(mem.opportunities.length, 1);
  assert.equal(first.result.opportunityId, second.result.opportunityId);
  assert.equal(first.result.accountId, second.result.accountId);
  // Activity always logged (two notes).
  assert.equal(mem.activities.length, 2);
  assert.match(mem.activities[1].body, /"gclid": "G2"/);
  assert.match(mem.activities[1].subject, /\/softphone-provisioning/);
  // Existing contact keeps original attribution (not overwritten).
  assert.deepEqual(mem.contacts.get("ops@contoso.com")?.adAttribution, { gclid: "G1" });
});

test("processInboundLead preserves unsubscribed and skips email when suppressed", async () => {
  const mem = memInboundStore();
  const acct = await mem.store.createAccount({
    name: "bob@gmail.com",
    notes: "pre",
  });
  await mem.store.createContact({
    email: "bob@gmail.com",
    accountId: acct.id,
    source: "csv_import",
    signupSourcePage: "/old",
    signupMethod: "website_inline",
    adAttribution: null,
  });
  // Mark unsubscribed on the in-memory contact
  const c = mem.contacts.get("bob@gmail.com")!;
  c.unsubscribed = true;

  const { store: suppression } = memSuppression(["bob@gmail.com"]);
  let sendCalls = 0;
  const parsed = parseInboundLeadBody({
    email: "bob@gmail.com",
    kitName: KIT,
    sourcePage: "/lp/enterprise-softphone-sso",
    downloadUrl: GOOD_URL,
    attribution: { utm_source: "newsletter" },
  });
  assert.ok(parsed.ok);
  if (!parsed.ok) return;

  const out = await processInboundLead(parsed.value, {
    store: mem.store,
    suppression,
    sendEmail: async () => {
      sendCalls++;
      return { id: "x" };
    },
  });
  assert.ok(out.ok);
  if (!out.ok) return;
  assert.equal(out.result.emailSent, false);
  assert.equal(out.result.emailSkippedReason, "suppressed");
  assert.equal(sendCalls, 0);
  assert.equal(mem.contacts.get("bob@gmail.com")?.unsubscribed, true);
  // Backfill null adAttribution only
  assert.deepEqual(mem.contacts.get("bob@gmail.com")?.adAttribution, { utm_source: "newsletter" });
  // Do not overwrite existing signupSourcePage
  assert.equal(mem.contacts.get("bob@gmail.com")?.signupSourcePage, "/old");
});

test("processInboundLead returns 502 shape when SES send throws", async () => {
  const mem = memInboundStore();
  const { store: suppression } = memSuppression();
  const parsed = parseInboundLeadBody({
    email: "lead@corp.io",
    kitName: KIT,
    sourcePage: "/enterprise-softphone-sso",
    downloadUrl: GOOD_URL,
  });
  assert.ok(parsed.ok);
  if (!parsed.ok) return;

  const out = await processInboundLead(parsed.value, {
    store: mem.store,
    suppression,
    sendEmail: async () => {
      throw new Error("SES boom");
    },
  });
  assert.equal(out.ok, false);
  if (out.ok) return;
  assert.equal(out.status, 502);
  assert.match(out.error, /SES boom/);
  assert.equal(out.result.emailSent, false);
  assert.ok(out.result.contactId);
  assert.ok(out.result.opportunityId);
  // CRM side effects still happened.
  assert.equal(mem.opportunities.length, 1);
  assert.equal(mem.activities.length, 1);
});

test("activity body includes kit/asset/sourcePage/attribution JSON block", () => {
  const body = activityBody({
    kitName: KIT,
    asset: "enterprise-softphone-rollout-security-kit",
    sourcePage: "/enterprise-softphone-sso",
    attribution: { gclid: "G", utm_campaign: "kit" },
  });
  assert.match(body, /Lead magnet request/);
  assert.match(body, /```json/);
  assert.match(body, /"kitName"/);
  assert.match(body, /"asset": "enterprise-softphone-rollout-security-kit"/);
  assert.match(body, /"gclid": "G"/);
  assert.match(body, /"consent": "kit_and_product_updates"/);
});

test("opportunity name truncates to 255 and match prefix is stable", () => {
  const longKit = "K".repeat(300);
  const name = opportunityName(longKit, "a@b.com");
  assert.equal(name.length, 255);
  assert.ok(opportunityMatchPrefix(KIT).startsWith("Inbound lead – "));
  assert.ok(opportunityName(KIT, "a@b.co").startsWith(opportunityMatchPrefix(KIT)));
});

test("webmail account uses email as name; corporate uses domain", async () => {
  const mem = memInboundStore();
  const { store: suppression } = memSuppression();
  const p = parseInboundLeadBody({
    email: "sam@gmail.com",
    kitName: KIT,
    sourcePage: "/enterprise-softphone-sso",
    sendEmail: false,
  });
  assert.ok(p.ok);
  if (!p.ok) return;
  await processInboundLead(p.value, {
    store: mem.store,
    suppression,
    sendEmail: async () => ({ id: "n" }),
  });
  assert.equal([...mem.accounts.values()][0].name, "sam@gmail.com");
});
