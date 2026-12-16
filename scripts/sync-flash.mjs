import { chromium } from "playwright";

const GAS_URL = "https://script.google.com/macros/s/AKfycbyOWoOhZJqTxDARtthJ1DzTttjZdgX_p8br36muGRRh43DpoIPQyJsswi7x8B7XbcQ0/exec";

function extractRealStatusAndTime(rawBody) {
  const lines = String(rawBody || "")
    .split(/\r?\n/)
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter((s) => s.length >= 3 && s.length <= 220);

  let realStatus = "";
  let realDateTime = "";

  // 1. ค้นหาบรรทัดที่มีวันที่/เวลาจริงจากหน้าเว็บขนส่ง
  const dateLineIdx = lines.findIndex((l) =>
    /(?:การอัปเดตล่าสุด|วัน(?:จันทร์|อังคาร|พุธ|พฤหัสบดี|ศุกร์|เสาร์|อาทิตย์)ที่|\d{1,2}\s+(?:มกราคม|กุมภาพันธ์|มีนาคม|เมษายน|พฤษภาคม|มิถุนายน|กรกฎาคม|สิงหาคม|กันยายน|ตุลาคม|พฤศจิกายน|ธันวาคม|ม\.ค\.|ก\.พ\.|มี\.ค\.|เม\.ย\.|พ\.ค\.|มิ\.ย\.|ก\.ค\.|ส\.ค\.|ก\.ย\.|ต\.ค\.|พ\.ย\.|ธ\.ค\.)\s+\d{2,4}|\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}|\d{1,2}\/\d{1,2}\/\d{2,4}\s+\d{2}:\d{2})/i.test(l)
  );

  if (dateLineIdx !== -1) {
    realDateTime = lines[dateLineIdx].replace(/^การอัปเดตล่าสุด\s*:\s*/i, "").trim();
    for (let back = 1; back <= 3; back++) {
      const prev = lines[dateLineIdx - back];
      if (!prev) continue;
      if (/รหัสติดตาม|จัดการโดย|ฝ่ายบริการ|พิมพ์|ที่มา:|ปลายทาง:|หมายเลขพัสดุ|คัดลอก/i.test(prev)) continue;
      realStatus = prev;
      break;
    }
  }

  // 2. ค้นหาจากคำสำคัญสถานะจริงบนหน้าเว็บทุกค่าย
  if (!realStatus) {
    const statusLine = lines.find((l) =>
      /Successfully delivered|Out for delivery|In transit|Shipment picked up|Delivered|นำส่งสำเร็จ|นำจ่ายสำเร็จ|เซ็นรับแล้ว|จัดส่งสำเร็จ|ออกไปนำจ่าย|กำลังนำส่ง|กำลังจัดส่ง|พัสดุถึงศูนย์คัดแยก|เข้ารับพัสดุแล้ว|รับเข้าระบบ/i.test(l)
    );
    if (statusLine) realStatus = statusLine;
  }

  // 3. หาบรรทัดถัดไปที่มีตัวเลขเวลา HH:mm หากยังไม่มีวันเวลา
  if (realStatus && !realDateTime) {
    const sIdx = lines.indexOf(realStatus);
    if (sIdx !== -1) {
      for (let fwd = 1; fwd <= 3; fwd++) {
        const nxt = lines[sIdx + fwd];
        if (nxt && /\d{1,2}:\d{2}/.test(nxt)) {
          realDateTime = nxt;
          break;
        }
      }
    }
  }

  return {
    status: realStatus.slice(0, 120),
    detail: realDateTime.slice(0, 200)
  };
}

async function main() {
  const res = await fetch(GAS_URL + "?action=getPendingList");
  const json = await res.json();
  const items = json.items || [];
  console.log("พบรายการที่ต้องดึงสถานะจริงจากเว็บขนส่งทุกค่าย:", items.length, "รายการ");
  if (!items.length) return;

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    locale: "th-TH",
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
  });
  const page = await context.newPage();

  const updates = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const no = String(it.trackingNo || "").trim();
    const c = String(it.carrier || "").toLowerCase();

    let url = "https://www.flashexpress.co.th/fle/tracking?se=" + encodeURIComponent(no);
    let needManualFill = true;

    if (c.includes("dhl")) {
      url = "https://www.dhl.com/th-th/home/tracking.html?tracking-id=" + encodeURIComponent(no);
      needManualFill = false;
    } else if (c.includes("kex") || c.includes("kerry") || /^SCON/i.test(no)) {
      url = "https://th.kex-express.com/th/track/";
      needManualFill = true;
    } else if (c.includes("ไปรษณีย์") || c.includes("ems") || /^[A-Z]{2}\d{9}[A-Z]{2}$/.test(no)) {
      url = "https://track.thailandpost.co.th/";
      needManualFill = true;
    } else if (c.includes("j&t") || c.includes("jt")) {
      url = "https://www.jtexpress.co.th/trajectoryQuery";
      needManualFill = true;
    } else if (c.includes("spx") || c.includes("shopee")) {
      url = "https://spx.co.th/";
      needManualFill = true;
    }

    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
      await page.waitForTimeout(2500);

      try {
        const cookieBtn = page.locator('#onetrust-accept-btn-handler, button:has-text("ยอมรับ"), button:has-text("Accept")').first();
        if (await cookieBtn.count()) await cookieBtn.click({ timeout: 1500 });
      } catch (_) {}

      if (needManualFill) {
        const inputs = page.locator("input:visible, textarea:visible");
        const cnt = Math.min(await inputs.count(), 4);
        for (let k = 0; k < cnt; k++) {
          const inp = inputs.nth(k);
          const t = (await inp.getAttribute("type")) || "";
          if (/hidden|checkbox|radio|password|email/i.test(t)) continue;
          await inp.fill(no);
          await inp.press("Enter");
          break;
        }
      }

      await page.waitForTimeout(7000);
      const bodyText = await page.locator("body").innerText();
      const extracted = extractRealStatusAndTime(bodyText);

      if (extracted.status) {
        updates.push({
          trackingNo: no,
          carrier: it.carrier || "",
          status: extracted.status,
          detail: extracted.detail || "อัปเดตจากหน้าเว็บขนส่ง"
        });
        console.log(`[${i + 1}/${items.length}] ${no} (${it.carrier || "-"}) => ${extracted.status} | ${extracted.detail}`);
      } else {
        console.log(`[${i + 1}/${items.length}] ${no} (${it.carrier || "-"}) => ยังไม่พบข้อมูลบนหน้าเว็บ`);
      }
    } catch (err) {
      console.log(`[${i + 1}/${items.length}] ${no} => ข้าม (${err.message})`);
    }
  }

  await browser.close();

  if (updates.length) {
    const postRes = await fetch(GAS_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ action: "bulkUpdateTrackingStatus", items: updates })
    });
    console.log("ผลบันทึกเข้า Google Sheet & Firestore:", await postRes.text());
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
