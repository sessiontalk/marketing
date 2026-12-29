/**
 * Inbound lead magnet intake — CRM upsert + optional transactional kit email.
 * Pure validation / builders are unit-testable; processInboundLead takes an
 * injectable store so DB + SES stay out of unit tests.
 */
import { AD_ATTRIBUTION_KEYS, sanitizeAdAttribution, type AdAttribution } from "./adAttribution";
import { isPlausibleEmail, normalizeEmail, type SuppressionStore } from "./suppression";
import {
  NEWSLETTER_FROM_EMAIL,
  NEWSLETTER_REPLY_TO,
  type SendEmailParams,
} from "./email";

export const INBOUND_LEAD_FROM = NEWSLETTER_FROM_EMAIL; // SessionTalk <support@sessiontalk.co.uk>
export const INBOUND_LEAD_REPLY_TO = NEWSLETTER_REPLY_TO; // support@sessiontalk.co.uk
/** @deprecated Prefer LEAD_MAGNET_BY_ASSET[asset].emailSubject — kept for Enterprise byte-for-byte checks. */
export const INBOUND_LEAD_EMAIL_SUBJECT = "Your Enterprise Softphone Rollout & Security Kit";
export const INBOUND_LEAD_PERFORMED_BY = "website-lead-magnet";
export const INBOUND_LEAD_CONSENT = "kit_and_product_updates";

export const ENTERPRISE_SOFTPHONE_ASSET = "enterprise-softphone-rollout-security-kit";
export const CONTACT_CENTER_LAUNCH_ASSET = "contact-center-launch-kit";

export type LeadMagnetAssetId =
  | typeof ENTERPRISE_SOFTPHONE_ASSET
  | typeof CONTACT_CENTER_LAUNCH_ASSET;

export interface LeadMagnetAssetConfig {
  asset: LeadMagnetAssetId;
  /** Canonical kit display name used for Opportunity / activity labels. */
  kitName: string;
  emailSubject: string;
  text: (downloadUrl: string) => string;
  html: (downloadUrl: string) => string;
}

const WEBMAIL_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "msn.com",
  "yahoo.com",
  "ymail.com",
  "icloud.com",
  "me.com",
  "mac.com",
  "proton.me",
  "protonmail.com",
  "aol.com",
]);

const DOWNLOAD_HOST = "sessiontalk.io";
const DOWNLOAD_PATH = "/api/lead-magnet/download";

export type InboundLeadAttribution = Partial<
  Record<(typeof AD_ATTRIBUTION_KEYS)[number], string>
>;

export interface InboundLeadInput {
  email: string;
  kitName: string;
  asset: string;
  sourcePage: string;
  attribution?: InboundLeadAttribution | null;
  downloadUrl?: string | null;
  sendEmail?: boolean;
}

export interface ParsedInboundLead {
  email: string;
  /** Canonical kit name from the server-side asset map (not the client string). */
  kitName: string;
  asset: LeadMagnetAssetId;
  sourcePage: string;
  attribution: AdAttribution | null;
  downloadUrl: string | null;
  sendEmail: boolean;
}

export type ParseInboundLeadError =
  | { field: string; message: string };

/** Strict allowlist: https://sessiontalk.io/api/lead-magnet/download?token=... only. */
export function isAllowedKitDownloadUrl(url: unknown): url is string {
  if (typeof url !== "string" || !url.trim()) return false;
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  // host includes non-default ports (e.g. :8443); default :443 normalizes away.
  if (parsed.host !== DOWNLOAD_HOST) return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.pathname !== DOWNLOAD_PATH) return false;
  const token = parsed.searchParams.get("token");
  if (!token || !token.trim()) return false;
  // Reject unexpected path tricks / fragments used as open-relay bait.
  if (parsed.hash) return false;
  // Only the token query param is expected (others are ignored but host/path stay locked).
  return true;
}

export function accountNameForEmail(email: string): string {
  const n = normalizeEmail(email);
  const at = n.lastIndexOf("@");
  if (at < 0) return n;
  const domain = n.slice(at + 1);
  if (WEBMAIL_DOMAINS.has(domain)) return n;
  return domain;
}

export function opportunityName(kitName: string, email: string): string {
  const raw = `Inbound lead – ${kitName} – ${email}`;
  return raw.length <= 255 ? raw : raw.slice(0, 255);
}

/** Prefix used to dedupe open inbound-lead opportunities for the same kit. */
export function opportunityMatchPrefix(kitName: string): string {
  return `Inbound lead – ${kitName}`;
}

export function activitySubject(kitName: string, sourcePage: string): string {
  return `Inbound lead: ${kitName} (${sourcePage})`;
}

export function activityBody(params: {
  kitName: string;
  asset: string;
  sourcePage: string;
  attribution: AdAttribution | null;
}): string {
  const summary = [
    `Lead magnet request for "${params.kitName}".`,
    `Source page: ${params.sourcePage}`,
    params.asset ? `Asset: ${params.asset}` : null,
    `Consent: ${INBOUND_LEAD_CONSENT}`,
  ]
    .filter(Boolean)
    .join("\n");

  const payload = {
    kitName: params.kitName,
    asset: params.asset,
    sourcePage: params.sourcePage,
    attribution: params.attribution,
    consent: INBOUND_LEAD_CONSENT,
  };

  return `${summary}\n\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\``;
}

function escapeHtmlAttr(url: string): string {
  return url
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Enterprise Softphone kit — keep byte-for-byte stable. */
export function kitDeliveryEmailText(downloadUrl: string): string {
  return `Hello,

Thank you for requesting The Enterprise Softphone Rollout & Security Kit.

Download your PDF here (this link is valid for 48 hours):
${downloadUrl}

Inside the kit:
- IT & Security Readiness Checklist (Enterprise SSO, SCIM 2.0, SIP TLS/SRTP, optional TURN relay, audit export)
- Copy-paste MDM templates for Microsoft Intune, Jamf Pro and Managed Google Play
- 10-step pilot test plan

If you have any questions or would like to walk through a rollout with our team, reply to this email or visit https://sessiontalk.io/book-a-demo.

SessionTalk Support
https://sessiontalk.io`;
}

/** Enterprise Softphone kit — keep byte-for-byte stable. */
export function kitDeliveryEmailHtml(downloadUrl: string): string {
  const safeUrl = escapeHtmlAttr(downloadUrl);
  return `<p>Hello,</p>
<p>Thank you for requesting The Enterprise Softphone Rollout &amp; Security Kit.</p>
<p>Download your PDF here (this link is valid for 48 hours):<br>
<a href="${safeUrl}">${safeUrl}</a></p>
<p>Inside the kit:</p>
<ul>
<li>IT &amp; Security Readiness Checklist (Enterprise SSO, SCIM 2.0, SIP TLS/SRTP, optional TURN relay, audit export)</li>
<li>Copy-paste MDM templates for Microsoft Intune, Jamf Pro and Managed Google Play</li>
<li>10-step pilot test plan</li>
</ul>
<p>If you have any questions or would like to walk through a rollout with our team, reply to this email or visit <a href="https://sessiontalk.io/book-a-demo">https://sessiontalk.io/book-a-demo</a>.</p>
<p>SessionTalk Support<br>
<a href="https://sessiontalk.io">https://sessiontalk.io</a></p>`;
}

export function contactCenterKitDeliveryEmailText(downloadUrl: string): string {
  return `Hello,

Thank you for requesting The Contact Center Launch Kit.

Download your PDF here (this link is valid for 48 hours):
${downloadUrl}

Inside the kit:
- Planning and setup checklist
- Queue and agent setup
- A go-live test plan

If you have any questions or would like help getting started, reply to this email or visit https://sessiontalk.io/book-a-demo.

SessionTalk Support
https://sessiontalk.io`;
}

export function contactCenterKitDeliveryEmailHtml(downloadUrl: string): string {
  const safeUrl = escapeHtmlAttr(downloadUrl);
  return `<p>Hello,</p>
<p>Thank you for requesting The Contact Center Launch Kit.</p>
<p>Download your PDF here (this link is valid for 48 hours):<br>
<a href="${safeUrl}">${safeUrl}</a></p>
<p>Inside the kit:</p>
<ul>
<li>Planning and setup checklist</li>
<li>Queue and agent setup</li>
<li>A go-live test plan</li>
</ul>
<p>If you have any questions or would like help getting started, reply to this email or visit <a href="https://sessiontalk.io/book-a-demo">https://sessiontalk.io/book-a-demo</a>.</p>
<p>SessionTalk Support<br>
<a href="https://sessiontalk.io">https://sessiontalk.io</a></p>`;
}

/** Server-side map: asset id → kit label + transactional email copy. */
export const LEAD_MAGNET_BY_ASSET: Record<LeadMagnetAssetId, LeadMagnetAssetConfig> = {
  [ENTERPRISE_SOFTPHONE_ASSET]: {
    asset: ENTERPRISE_SOFTPHONE_ASSET,
    kitName: "The Enterprise Softphone Rollout & Security Kit",
    emailSubject: INBOUND_LEAD_EMAIL_SUBJECT,
    text: kitDeliveryEmailText,
    html: kitDeliveryEmailHtml,
  },
  [CONTACT_CENTER_LAUNCH_ASSET]: {
    asset: CONTACT_CENTER_LAUNCH_ASSET,
    kitName: "The Contact Center Launch Kit",
    emailSubject: "Your Contact Center Launch Kit",
    text: contactCenterKitDeliveryEmailText,
    html: contactCenterKitDeliveryEmailHtml,
  },
};

export function isKnownLeadMagnetAsset(asset: string): asset is LeadMagnetAssetId {
  return Object.prototype.hasOwnProperty.call(LEAD_MAGNET_BY_ASSET, asset);
}

export function leadMagnetForAsset(asset: LeadMagnetAssetId): LeadMagnetAssetConfig {
  return LEAD_MAGNET_BY_ASSET[asset];
}

export function buildKitDeliveryEmail(
  to: string,
  downloadUrl: string,
  asset: LeadMagnetAssetId = ENTERPRISE_SOFTPHONE_ASSET
): SendEmailParams {
  const magnet = leadMagnetForAsset(asset);
  return {
    to,
    subject: magnet.emailSubject,
    text: magnet.text(downloadUrl),
    html: magnet.html(downloadUrl),
    from: INBOUND_LEAD_FROM,
    replyTo: INBOUND_LEAD_REPLY_TO,
  };
}

export function parseInboundLeadBody(
  body: unknown
): { ok: true; value: ParsedInboundLead } | { ok: false; error: ParseInboundLeadError } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: { field: "body", message: "Invalid JSON object" } };
  }
  const raw = body as Record<string, unknown>;

  const emailRaw = typeof raw.email === "string" ? raw.email : "";
  const email = normalizeEmail(emailRaw);
  if (!email || !isPlausibleEmail(email)) {
    return { ok: false, error: { field: "email", message: "email is required and must be a valid address" } };
  }

  const kitNameRaw = typeof raw.kitName === "string" ? raw.kitName.trim() : "";
  if (!kitNameRaw) {
    return { ok: false, error: { field: "kitName", message: "kitName is required" } };
  }

  const sourcePage = typeof raw.sourcePage === "string" ? raw.sourcePage.trim() : "";
  if (!sourcePage) {
    return { ok: false, error: { field: "sourcePage", message: "sourcePage is required" } };
  }
  // Allow bare site paths (with optional /lp/ prefix); reject absolute URLs / query strings.
  if (!/^\/[a-z0-9\-/]{0,254}$/i.test(sourcePage)) {
    return { ok: false, error: { field: "sourcePage", message: "sourcePage must be a site path like /enterprise-softphone-sso" } };
  }

  if (raw.asset === undefined || raw.asset === null || typeof raw.asset !== "string" || !raw.asset.trim()) {
    return {
      ok: false,
      error: {
        field: "asset",
        message: "asset is required and must be a known lead-magnet id",
      },
    };
  }
  const assetRaw = raw.asset.trim();
  if (!isKnownLeadMagnetAsset(assetRaw)) {
    return {
      ok: false,
      error: {
        field: "asset",
        message: `unknown asset "${assetRaw}"`,
      },
    };
  }
  const asset = assetRaw;
  // Canonical kit label from the server-side map (client kitName is accepted but not trusted for CRM labels).
  const kitName = leadMagnetForAsset(asset).kitName;

  let attribution: AdAttribution | null = null;
  if (raw.attribution !== undefined && raw.attribution !== null) {
    attribution = sanitizeAdAttribution(raw.attribution);
    // If they sent a non-object, reject rather than silently drop.
    if (typeof raw.attribution !== "object" || Array.isArray(raw.attribution)) {
      return { ok: false, error: { field: "attribution", message: "attribution must be an object" } };
    }
  }

  let downloadUrl: string | null = null;
  if (raw.downloadUrl !== undefined && raw.downloadUrl !== null && raw.downloadUrl !== "") {
    if (!isAllowedKitDownloadUrl(raw.downloadUrl)) {
      return {
        ok: false,
        error: {
          field: "downloadUrl",
          message: "downloadUrl must be an https://sessiontalk.io/api/lead-magnet/download?token=... URL",
        },
      };
    }
    downloadUrl = String(raw.downloadUrl).trim();
  }

  let sendEmail = downloadUrl != null;
  if (raw.sendEmail !== undefined) {
    if (typeof raw.sendEmail !== "boolean") {
      return { ok: false, error: { field: "sendEmail", message: "sendEmail must be a boolean" } };
    }
    sendEmail = raw.sendEmail;
  }

  return {
    ok: true,
    value: { email, kitName, asset, sourcePage, attribution, downloadUrl, sendEmail },
  };
}

// ─── Injectable CRM store ───────────────────────────────────────────

export interface InboundLeadAccount {
  id: string;
  name: string;
  website: string | null;
}

export interface InboundLeadContact {
  id: string;
  email: string;
  accountId: string | null;
  signupSourcePage: string | null;
  signupMethod: string | null;
  adAttribution: unknown;
  unsubscribed: boolean | null;
}

export interface InboundLeadOpportunity {
  id: string;
  accountId: string;
  primaryContactId: string | null;
  name: string;
  stage: string;
}

export interface InboundLeadStore {
  findAccountByNameOrWebsite(name: string): Promise<InboundLeadAccount | null>;
  createAccount(input: { name: string; website?: string | null; notes: string }): Promise<InboundLeadAccount>;
  findContactByEmail(email: string): Promise<InboundLeadContact | null>;
  createContact(input: {
    email: string;
    accountId: string;
    source: string;
    signupSourcePage: string;
    signupMethod: string;
    adAttribution: AdAttribution | null;
  }): Promise<InboundLeadContact>;
  updateContact(
    id: string,
    patch: {
      accountId?: string;
      signupSourcePage?: string;
      adAttribution?: AdAttribution | null;
      updatedAt: Date;
    }
  ): Promise<InboundLeadContact>;
  findOpenInboundOpportunity(input: {
    accountId: string;
    primaryContactId: string;
    namePrefix: string;
  }): Promise<InboundLeadOpportunity | null>;
  createOpportunity(input: {
    accountId: string;
    primaryContactId: string;
    name: string;
    stage: string;
  }): Promise<InboundLeadOpportunity>;
  createActivity(input: {
    contactId: string;
    type: string;
    subject: string;
    body: string;
    performedBy: string;
  }): Promise<{ id: string }>;
}

export interface ProcessInboundLeadDeps {
  store: InboundLeadStore;
  suppression: SuppressionStore;
  sendEmail: (params: SendEmailParams) => Promise<{ id?: string }>;
}

export interface ProcessInboundLeadResult {
  contactId: string;
  accountId: string;
  opportunityId: string;
  emailSent: boolean;
  emailSkippedReason?: "sendEmail_false" | "no_download_url" | "suppressed";
}

/**
 * Upsert account/contact, dedupe open inbound opportunity, always log activity,
 * optionally send the kit email (never to suppressed addresses).
 */
export async function processInboundLead(
  lead: ParsedInboundLead,
  deps: ProcessInboundLeadDeps
): Promise<
  | { ok: true; result: ProcessInboundLeadResult }
  | { ok: false; status: 502; error: string; result: ProcessInboundLeadResult }
> {
  const accountName = accountNameForEmail(lead.email);
  let account = await deps.store.findAccountByNameOrWebsite(accountName);
  if (!account) {
    const isWebmail = WEBMAIL_DOMAINS.has(lead.email.split("@")[1] || "");
    account = await deps.store.createAccount({
      name: accountName,
      website: isWebmail ? null : accountName,
      notes: "Inbound lead from website lead magnet",
    });
  }

  let contact = await deps.store.findContactByEmail(lead.email);
  if (!contact) {
    contact = await deps.store.createContact({
      email: lead.email,
      accountId: account.id,
      source: "inbound",
      signupSourcePage: lead.sourcePage,
      signupMethod: "lead_magnet",
      adAttribution: lead.attribution,
    });
  } else {
    const patch: {
      accountId?: string;
      signupSourcePage?: string;
      adAttribution?: AdAttribution | null;
      updatedAt: Date;
    } = { updatedAt: new Date() };
    // Preserve unsubscribed; only backfill null attribution fields.
    if (!contact.accountId) patch.accountId = account.id;
    if (!contact.signupSourcePage) patch.signupSourcePage = lead.sourcePage;
    if (contact.adAttribution == null && lead.attribution) patch.adAttribution = lead.attribution;
    contact = await deps.store.updateContact(contact.id, patch);
  }

  // Prefer the contact's linked account when already set; otherwise the resolved one.
  const accountId = contact.accountId || account.id;
  const namePrefix = opportunityMatchPrefix(lead.kitName);
  let opportunity = await deps.store.findOpenInboundOpportunity({
    accountId,
    primaryContactId: contact.id,
    namePrefix,
  });
  if (!opportunity) {
    opportunity = await deps.store.createOpportunity({
      accountId,
      primaryContactId: contact.id,
      name: opportunityName(lead.kitName, lead.email),
      stage: "new",
    });
  }

  await deps.store.createActivity({
    contactId: contact.id,
    type: "note",
    subject: activitySubject(lead.kitName, lead.sourcePage),
    body: activityBody({
      kitName: lead.kitName,
      asset: lead.asset,
      sourcePage: lead.sourcePage,
      attribution: lead.attribution,
    }),
    performedBy: INBOUND_LEAD_PERFORMED_BY,
  });

  const wantsEmail = lead.sendEmail !== false && !!lead.downloadUrl;
  if (!wantsEmail) {
    return {
      ok: true,
      result: {
        contactId: contact.id,
        accountId,
        opportunityId: opportunity.id,
        emailSent: false,
        emailSkippedReason: lead.downloadUrl ? "sendEmail_false" : "no_download_url",
      },
    };
  }

  const suppressed = await deps.suppression.suppressed([lead.email]);
  if (suppressed.has(lead.email)) {
    return {
      ok: true,
      result: {
        contactId: contact.id,
        accountId,
        opportunityId: opportunity.id,
        emailSent: false,
        emailSkippedReason: "suppressed",
      },
    };
  }

  const ids = {
    contactId: contact.id,
    accountId,
    opportunityId: opportunity.id,
  };

  try {
    await deps.sendEmail(buildKitDeliveryEmail(lead.email, lead.downloadUrl!, lead.asset));
  } catch (err) {
    const message = err instanceof Error ? err.message : "email delivery failed";
    return {
      ok: false,
      status: 502,
      error: message,
      result: { ...ids, emailSent: false },
    };
  }

  return {
    ok: true,
    result: { ...ids, emailSent: true },
  };
}
