/**
 * Shared HTML fragment builders for generic_softphone nurture bodies.
 * Matches the HoM softphone shell style used in copyHostedGeneric.ts (purple CTA, blue bullets).
 */
export function softphonePreheader(text: string): string {
  return `<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;color:#ffffff;opacity:0;">${text}</div>`;
}

export function softphoneP(html: string): string {
  return `<p style="margin:0 0 16px 0;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:24px;color:#1e293b;">${html}</p>`;
}

export function softphoneSignoffNote(html: string): string {
  return `<p style="margin:-4px 0 16px 0;font-family:Arial,Helvetica,sans-serif;font-size:13px;line-height:19px;color:#64748b;">${html}</p>`;
}

export function softphoneH2(text: string): string {
  return `<h2 style="margin:24px 0 10px 0;font-family:Arial,Helvetica,sans-serif;font-size:18px;line-height:24px;font-weight:bold;color:#5B59A2;">${text}</h2>`;
}

export function softphoneCta(label: string, href: string): string {
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 18px 0;"><tr><td align="center" bgcolor="#5B59A2" style="border-radius:6px;background:#5B59A2;"><!--[if mso]><v:roundrect xmlns:v="urn:schemas-microsoft-com:vml" href="${href}" style="height:44px;v-text-anchor:middle;width:300px;" arcsize="14%" stroke="f" fillcolor="#5B59A2"><center style="color:#ffffff;font-family:Arial,sans-serif;font-size:15px;font-weight:bold;">${label}</center></v:roundrect><![endif]--><!--[if !mso]><!--><a href="${href}" target="_blank" style="display:inline-block;padding:12px 24px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:20px;font-weight:bold;color:#ffffff;text-decoration:none;border-radius:6px;background:#5B59A2;">${label}</a><!--<![endif]--></td></tr></table>`;
}

/** Bullet rows. Each item is already-safe HTML (may include <strong>). */
export function softphoneBullets(items: string[]): string {
  const rows = items
    .map(
      (item) =>
        `<tr><td valign="top" style="padding:0 0 10px 0;width:14px;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:22px;color:#00A2E9;">&#9679;</td><td valign="top" style="padding:0 0 10px 6px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:22px;color:#1e293b;">${item}</td></tr>`,
    )
    .join("");
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:0 0 16px 0;background:#f8fafc;border-left:3px solid #00A2E9;"><tr><td style="padding:14px 16px 6px 14px;"><table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">${rows}</table></td></tr></table>`;
}

/** Numbered rows 1..n. */
export function softphoneNumbers(items: string[]): string {
  const rows = items
    .map(
      (item, i) =>
        `<tr><td valign="top" style="padding:0 0 10px 0;width:24px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:22px;font-weight:bold;color:#00A2E9;">${i + 1}.</td><td valign="top" style="padding:0 0 10px 6px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:22px;color:#1e293b;">${item}</td></tr>`,
    )
    .join("");
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:0 0 16px 0;background:#f8fafc;border-left:3px solid #00A2E9;"><tr><td style="padding:14px 16px 6px 14px;"><table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">${rows}</table></td></tr></table>`;
}

export function softphoneUsefulLinks(links: Array<{ href: string; label: string }>): string {
  const rows = links
    .map(
      (l) =>
        `<tr><td style="padding:0 0 8px 0;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:21px;"><a href="${l.href}" target="_blank" style="color:#00A2E9;text-decoration:underline;">${l.label}</a></td></tr>`,
    )
    .join("");
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:0 0 16px 0;"><tr><td style="padding:0 0 4px 0;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:16px;font-weight:bold;letter-spacing:1px;text-transform:uppercase;color:#64748b;">Useful links</td></tr>${rows}</table>`;
}

export function softphoneSignature(): string {
  return `<p style="margin:24px 0 0 0;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:24px;color:#1e293b;">Maryam Fatima<br><span style="color:#64748b;">SessionTalk</span><br><a href="mailto:maryam@sessiontalk.co.uk" style="color:#5B59A2;text-decoration:none;">maryam@sessiontalk.co.uk</a></p>`;
}
