import { chromium } from "playwright";

const PROJECT_ID = "thawork-79ed7";
const COLLECTION = "shipment_tracking";

// สามารถส่งเลขพัสดุเพิ่มผ่าน env EXTRA_TRACKING_NOS="TH...,TH..." ได้โดยไม่ต้องแก้โค้ดซ้ำ
const ENV_EXTRA_NOS = String(process.env.EXTRA_TRACKING_NOS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const FALLBACK_TRACKING_NUMBERS = [
  "TH01169E8YVP7A1",
  ...ENV_EXTRA_NOS
];

function extractTrackingCandidatesFromText(text) {
  const matches = String(text || "")
    .toUpperCase()
    .match(/\b(?:TH|JD|SCON|DHL|KEX|SPX)[A-Z0-9]{5,}\b/g);
  return matches ? matches.map((m) => m.trim()) : [];
}

async function fetchTrackingNumbersFromFirestore() {
  const list = [...FALLBACK_TRACKING_NUMBERS];

  for (const colName of [COLLECTION, "shipments", "deliveries", "tracking_orders"]) {
    try {
      const url = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/${colName}?pageSize=200`;
      const res = await fetch(url);
      if (!res.ok) continue;

      const data = await res.json();
      const docs = Array.isArray(data.documents) ? data.documents : [];

      for (const doc of docs) {
        const fields = doc.fields || {};
        const status = String(fields.status?.stringValue || "");
        if (colName === COLLECTION && /เซ็นรับแล้ว|จัดส่งสำเร็จ|ลงนามรับแล้ว/i.test(status)) {
          continue;
        }

        const directNo = String(
          fields.trackingNo?.stringValue ||
          fields.tracking_no?.stringValue ||
          fields.trackNo?.stringValue ||
          fields.parcelNo?.stringValue ||
          ""
        ).trim();

        if (directNo && !list.includes(directNo)) {
          list.push(directNo);
        }

        for (const found of extractTrackingCandidatesFromText(JSON.stringify(fields))) {
          if (!list.includes(found)) {
            list.push(found);
          }
        }
      }
    } catch (_) {
      // ข้ามคอลเลกชันที่ไม่มีหรืออ่านไม่ได้
    }
  }

  return list;
}

async function fetchFlashStatus(page, trackingNo) {
  await page.goto("https://www.flashexpress.co.th/fle/tracking", {
    waitUntil: "domcontentloaded",
    timeout: 60000
  });
  await page.waitForTimeout(2500);

  const input = page
    .locator('input[placeholder*="พัสดุ"], input[placeholder*="เลข"], input[placeholder*="track" i], input[type="text"], input')
    .first();

  await input.click();
  await input.fill("");
  await input.fill(trackingNo);

  const searchBtn = page
    .locator('button:has-text("ค้นหา"), button:has-text("ตรวจสอบ"), button[type="submit"]')
    .first();

  if (await searchBtn.count()) {
    await searchBtn.click();
  } else {
    await input.press("Enter");
  }

  // รอให้ผลลัพธ์ของเลขพัสดุนี้ปรากฏบนหน้า
  try {
    await page.waitForFunction(
      (no) => document.body && document.body.innerText.includes(no),
      trackingNo,
      { timeout: 10000 }
    );
  } catch (_) {}

  await page.waitForTimeout(6000);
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
  console.log(`พบเลขพัสดุสำหรับตรวจสอบทั้งหมด ${trackingNumbers.length} รายการ`);

  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  try {
    for (const no of trackingNumbers) {
      const cleanNo = String(no || "").trim().toUpperCase();
      if (!cleanNo) continue;

      const info = await fetchFlashStatus(page, cleanNo);
      if (info.status) {
        const ok = await upsertFirestore(cleanNo, info.status, info.detail);
        console.log(`${cleanNo} => ${info.status} | Firestore: ${ok ? "OK" : "FAIL"}`);
      } else {
        console.log(`${cleanNo} => ไม่พบสถานะ (ข้าม ไม่ทับค่า)`);
      }

      await page.waitForTimeout(1500);
    }
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
