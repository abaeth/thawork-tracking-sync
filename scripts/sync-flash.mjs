import { chromium } from "playwright";

const PROJECT_ID = "thawork-79ed7";
const COLLECTION = "shipment_tracking";

const FALLBACK_TRACKING_NUMBERS = [
  "TH01169E8YVP7A1"
];

async function fetchTrackingNumbersFromFirestore() {
  const url = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/${COLLECTION}?pageSize=100`;
  const res = await fetch(url);
  if (!res.ok) return FALLBACK_TRACKING_NUMBERS;

  const data = await res.json();
  const docs = Array.isArray(data.documents) ? data.documents : [];
  const list = [];

  for (const doc of docs) {
    const fields = doc.fields || {};
    const status = String(fields.status?.stringValue || "");
    if (/เซ็นรับแล้ว|จัดส่งสำเร็จ|ลงนามรับแล้ว/i.test(status)) continue;

    const no = String(fields.trackingNo?.stringValue || "").trim();
    if (no && !list.includes(no)) {
      list.push(no);
    }
  }

  return list.length ? list : FALLBACK_TRACKING_NUMBERS;
}

async function fetchFlashStatus(page, trackingNo) {
  await page.goto("https://www.flashexpress.co.th/fle/tracking", {
    waitUntil: "networkidle",
    timeout: 60000
  });

  const input = page
    .locator('input[placeholder*="พัสดุ"], input[placeholder*="เลข"], input[type="text"], input')
    .first();
  await input.click();
  await input.fill(trackingNo);

  const searchBtn = page
    .locator('button:has-text("ค้นหา"), button:has-text("ตรวจสอบ"), button[type="submit"]')
    .first();

  if (await searchBtn.count()) {
    await searchBtn.click();
  } else {
    await input.press("Enter");
  }

  await page.waitForTimeout(7000);
  const bodyText = await page.locator("body").innerText();

  if (/เซ็นรับแล้ว|จัดส่งสำเร็จ|ลงนามรับแล้ว|delivered|signed/i.test(bodyText)) {
    return { status: "เซ็นรับแล้ว", detail: "ดึงสถานะจาก Flash Express อัตโนมัติ" };
  }
  if (/ระหว่างการจัดส่ง|นำส่งสำเร็จ|กำลังจัดส่ง|กำลังนำส่ง|พัสดุถึงสาขา|รับพัสดุแล้ว|in transit/i.test(bodyText)) {
    return { status: "กำลังจัดส่ง", detail: "ดึงสถานะจาก Flash Express อัตโนมัติ" };
  }
  return { status: "", detail: "" };
}

async function upsertFirestore(trackingNo, status, detail) {
  if (!status) return false;
  const docId = encodeURIComponent(trackingNo.trim().replace(/[\/\\]/g, "_"));
  const url = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/${COLLECTION}/${docId}`;

  const payload = {
    fields: {
      trackingNo: { stringValue: trackingNo.trim() },
      carrier: { stringValue: "Flash Express" },
      status: { stringValue: status },
      detail: { stringValue: detail },
      sourceSheet: { stringValue: "GitHubActions" },
      updatedAt: { stringValue: new Date().toISOString() }
    }
  };

  const res = await fetch(url, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  return res.ok;
}

async function main() {
  const trackingNumbers = await fetchTrackingNumbersFromFirestore();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  try {
    for (const no of trackingNumbers) {
      const cleanNo = String(no || "").trim();
      if (!cleanNo) continue;

      const info = await fetchFlashStatus(page, cleanNo);
      if (info.status) {
        const ok = await upsertFirestore(cleanNo, info.status, info.detail);
        console.log(`${cleanNo} => ${info.status} | Firestore: ${ok ? "OK" : "FAIL"}`);
      } else {
        console.log(`${cleanNo} => ไม่พบสถานะ (ข้าม ไม่ทับค่า)`);
      }
    }
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
