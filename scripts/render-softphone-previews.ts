import { writeFileSync, mkdirSync } from "fs";
import { GENERIC_SOFTPHONE_COPY } from "../src/lib/trialNurture/copyGenericSoftphone";
import { render, renderSubject } from "../src/lib/trialNurture/schedule";
import { renderNurtureHtml, escapeHtml } from "../src/lib/trialNurture/htmlTemplate";

const outDir = process.argv[2] || "/opt/cursor/artifacts/softphone-v3-previews";
mkdirSync(outDir, { recursive: true });
const ends = new Date("2026-12-31T12:00:00Z");
const fields = { accountName: "acme", trialEndsAt: ends, product: "generic_softphone" as const };

for (const c of GENERIC_SOFTPHONE_COPY) {
  const f = { ...fields, step: c.step };
  const text = render(c.body, "Alex", f);
  const subject = renderSubject(c.subject, "Alex", f);
  const htmlBody = c.html ? render(c.html, escapeHtml("Alex"), f) : undefined;
  const html = renderNurtureHtml({
    textBody: text,
    unsubscribeUrl: "https://marketing.sessiontalk.co.uk/api/unsubscribe?token=preview",
    subject,
    htmlBody,
  });
  const pad = String(c.step).padStart(2, "0");
  writeFileSync(`${outDir}/${pad}-subject.txt`, subject);
  writeFileSync(`${outDir}/${pad}.txt`, text);
  writeFileSync(`${outDir}/${pad}.html`, html);
  console.log(pad, subject);
}
console.log("wrote", outDir);
