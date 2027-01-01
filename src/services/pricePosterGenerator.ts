import type { CameraItem, StorePublicSettings } from '../types/pos';
import {
  computeCameraRentalPrice,
  getCameraDisplayImage,
  IXUS_HOURLY_PACKAGES,
  IXY_HOURLY_PACKAGES,
  PHONE_HOURLY_PACKAGES,
} from '../ui/helpers';

export interface GeneratedPosterSheet {
  sheetNumber: number;
  totalSheets: number;
  title: string;
  filename: string;
  dataUrl: string;
}

const POSTER_W = 1240;
const POSTER_H = 1754;
const THAI_FONT = '"Noto Sans Thai", "Outfit", sans-serif';

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function loadImageSafe(src: string): Promise<HTMLImageElement | null> {
  if (!src) return Promise.resolve(null);
  return new Promise((resolve) => {
    const img = new Image();
    if (/^https?:\/\//i.test(src)) {
      img.crossOrigin = 'anonymous';
    }
    const timer = window.setTimeout(() => resolve(null), 6000);
    img.onload = () => {
      window.clearTimeout(timer);
      resolve(img);
    };
    img.onerror = () => {
      window.clearTimeout(timer);
      resolve(null);
    };
    img.src = src;
  });
}

function drawPosterBackground(ctx: CanvasRenderingContext2D) {
  const grad = ctx.createLinearGradient(0, 0, 0, POSTER_H);
  grad.addColorStop(0, '#FFD4E6');
  grad.addColorStop(0.28, '#FFF0F6');
  grad.addColorStop(0.75, '#FCE4EE');
  grad.addColorStop(1, '#FFD6E8');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, POSTER_W, POSTER_H);

  // Soft decorative radial glows
  const glow1 = ctx.createRadialGradient(220, 180, 20, 220, 180, 320);
  glow1.addColorStop(0, 'rgba(255, 255, 255, 0.72)');
  glow1.addColorStop(1, 'rgba(255, 255, 255, 0)');
  ctx.fillStyle = glow1;
  ctx.fillRect(0, 0, POSTER_W, POSTER_H);

  const glow2 = ctx.createRadialGradient(1040, 240, 20, 1040, 240, 340);
  glow2.addColorStop(0, 'rgba(255, 195, 220, 0.55)');
  glow2.addColorStop(1, 'rgba(255, 195, 220, 0)');
  ctx.fillStyle = glow2;
  ctx.fillRect(0, 0, POSTER_W, POSTER_H);

  // Outer scalloped-feel white & pink frame
  ctx.save();
  roundRect(ctx, 26, 26, POSTER_W - 52, POSTER_H - 52, 42);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.92)';
  ctx.lineWidth = 10;
  ctx.stroke();

  roundRect(ctx, 36, 36, POSTER_W - 72, POSTER_H - 72, 36);
  ctx.strokeStyle = '#F79AC0';
  ctx.lineWidth = 3;
  ctx.stroke();
  ctx.restore();
}

function drawPosterHeader(
  ctx: CanvasRenderingContext2D,
  sheetNumber: number,
  totalSheets: number,
  lineId: string,
  subtitle: string,
) {
  // Center banner pill
  const bx = 220;
  const by = 52;
  const bw = POSTER_W - 440;
  const bh = 205;

  ctx.save();
  ctx.shadowColor = 'rgba(217, 68, 128, 0.22)';
  ctx.shadowBlur = 24;
  ctx.shadowOffsetY = 8;
  roundRect(ctx, bx, by, bw, bh, 48);
  const bgGrad = ctx.createLinearGradient(bx, by, bx, by + bh);
  bgGrad.addColorStop(0, '#FFFFFF');
  bgGrad.addColorStop(1, '#FFE8F2');
  ctx.fillStyle = bgGrad;
  ctx.fill();
  ctx.restore();

  roundRect(ctx, bx, by, bw, bh, 48);
  ctx.strokeStyle = '#F58BB7';
  ctx.lineWidth = 6;
  ctx.stroke();

  // Shop name
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `700 32px ${THAI_FONT}`;
  ctx.fillStyle = '#0EA5E9';
  ctx.fillText('yada', POSTER_W / 2, by + 40);

  ctx.font = `700 54px ${THAI_FONT}`;
  ctx.lineWidth = 10;
  ctx.strokeStyle = '#FFFFFF';
  ctx.strokeText('THE BUNNY CAMMY', POSTER_W / 2, by + 98);
  ctx.fillStyle = '#D63372';
  ctx.fillText('THE BUNNY CAMMY', POSTER_W / 2, by + 98);

  // Price subtitle ribbon
  roundRect(ctx, POSTER_W / 2 - 230, by + 136, 460, 50, 25);
  ctx.fillStyle = '#E14A86';
  ctx.fill();
  ctx.font = `700 28px ${THAI_FONT}`;
  ctx.fillStyle = '#FFFFFF';
  ctx.fillText(subtitle, POSTER_W / 2, by + 162);

  // Left badge (Sheet indicator)
  roundRect(ctx, 56, 86, 146, 118, 26);
  ctx.fillStyle = '#FFFFFF';
  ctx.fill();
  ctx.strokeStyle = '#F58BB7';
  ctx.lineWidth = 4;
  ctx.stroke();
  ctx.font = `600 18px ${THAI_FONT}`;
  ctx.fillStyle = '#9E2B4D';
  ctx.fillText('ตารางราคา', 129, 120);
  ctx.font = `700 36px ${THAI_FONT}`;
  ctx.fillStyle = '#D63372';
  ctx.fillText(`${sheetNumber}/${totalSheets}`, 129, 164);

  // Right badge (LINE OA)
  roundRect(ctx, POSTER_W - 202, 86, 146, 118, 26);
  ctx.fillStyle = '#FFFFFF';
  ctx.fill();
  ctx.strokeStyle = '#06C755';
  ctx.lineWidth = 4;
  ctx.stroke();
  ctx.font = `700 20px ${THAI_FONT}`;
  ctx.fillStyle = '#06C755';
  ctx.fillText('LINE จองคิว', POSTER_W - 129, 122);
  ctx.font = `700 22px ${THAI_FONT}`;
  ctx.fillStyle = '#23191E';
  ctx.fillText(lineId || '@960njzha', POSTER_W - 129, 164);
}

function drawHourlySummaryBox(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  title: string,
  badgeText: string,
  accentColor: string,
  rows: Array<[string, string]>,
  footerText: string,
) {
  ctx.save();
  ctx.shadowColor = 'rgba(185, 55, 94, 0.12)';
  ctx.shadowBlur = 16;
  ctx.shadowOffsetY = 5;
  roundRect(ctx, x, y, w, h, 28);
  ctx.fillStyle = '#FFFFFF';
  ctx.fill();
  ctx.restore();

  roundRect(ctx, x, y, w, h, 28);
  ctx.strokeStyle = accentColor;
  ctx.lineWidth = 4;
  ctx.stroke();

  // Header ribbon
  roundRect(ctx, x + 16, y + 14, w - 32, 48, 22);
  ctx.fillStyle = accentColor;
  ctx.fill();
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.font = `700 23px ${THAI_FONT}`;
  ctx.fillStyle = '#FFFFFF';
  ctx.fillText(title, x + 36, y + 39);

  roundRect(ctx, x + w - 150, y + 21, 124, 34, 17);
  ctx.fillStyle = '#FFFFFF';
  ctx.fill();
  ctx.textAlign = 'center';
  ctx.font = `700 18px ${THAI_FONT}`;
  ctx.fillStyle = accentColor;
  ctx.fillText(badgeText, x + w - 88, y + 39);

  // Price rows
  const isCompact = rows.length > 5;
  const rowStartY = y + 82;
  const rowAreaH = h - 122;
  const rowStep = rowAreaH / rows.length;

  rows.forEach(([label, price], idx) => {
    const cy = rowStartY + idx * rowStep + rowStep / 2;
    if (idx > 0) {
      ctx.strokeStyle = 'rgba(245, 139, 183, 0.28)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(x + 28, rowStartY + idx * rowStep);
      ctx.lineTo(x + w - 28, rowStartY + idx * rowStep);
      ctx.stroke();
    }
    ctx.textAlign = 'left';
    ctx.font = `700 ${isCompact ? 22 : 27}px ${THAI_FONT}`;
    ctx.fillStyle = '#4A353F';
    ctx.fillText(label, x + 34, cy);

    ctx.textAlign = 'right';
    ctx.font = `700 ${isCompact ? 26 : 33}px ${THAI_FONT}`;
    ctx.fillStyle = accentColor;
    ctx.fillText(price, x + w - 34, cy);
  });

  if (footerText) {
    ctx.textAlign = 'center';
    ctx.font = `600 17px ${THAI_FONT}`;
    ctx.fillStyle = '#6E5660';
    ctx.fillText(footerText, x + w / 2, y + h - 22);
  }
}

function drawPhoneHourlyWideBox(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  packages: Record<string, number>,
) {
  ctx.save();
  ctx.shadowColor = 'rgba(14, 116, 144, 0.14)';
  ctx.shadowBlur = 16;
  ctx.shadowOffsetY = 5;
  roundRect(ctx, x, y, w, h, 28);
  ctx.fillStyle = '#FFFFFF';
  ctx.fill();
  ctx.restore();

  roundRect(ctx, x, y, w, h, 28);
  ctx.strokeStyle = '#0284C7';
  ctx.lineWidth = 4;
  ctx.stroke();

  roundRect(ctx, x + 16, y + 14, w - 32, 48, 22);
  ctx.fillStyle = '#0284C7';
  ctx.fill();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `700 24px ${THAI_FONT}`;
  ctx.fillStyle = '#FFFFFF';
  ctx.fillText('ราคาเช่ากล้องโทรศัพท์ iPhone — รายชั่วโมง (1–7 ชม.)', x + w / 2, y + 39);

  const durations = [1, 2, 3, 4, 5, 6, 7];
  const gap = 14;
  const innerW = w - 48;
  const tileW = (innerW - gap * (durations.length - 1)) / durations.length;
  const tileY = y + 80;
  const tileH = h - 104;

  durations.forEach((hr, idx) => {
    const tx = x + 24 + idx * (tileW + gap);
    roundRect(ctx, tx, tileY, tileW, tileH, 20);
    ctx.fillStyle = '#F0F9FF';
    ctx.fill();
    ctx.strokeStyle = '#BAE6FD';
    ctx.lineWidth = 2.5;
    ctx.stroke();

    ctx.textAlign = 'center';
    ctx.font = `700 24px ${THAI_FONT}`;
    ctx.fillStyle = '#0C4A6E';
    ctx.fillText(`${hr} ชม.`, tx + tileW / 2, tileY + tileH * 0.34);

    const price = packages[String(hr)] ?? 0;
    ctx.font = `700 38px ${THAI_FONT}`;
    ctx.fillStyle = '#0284C7';
    ctx.fillText(`${price}.-`, tx + tileW / 2, tileY + tileH * 0.72);
  });
}

function drawCameraCard(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  cam: CameraItem,
  img: HTMLImageElement | null,
) {
  const isPhone = cam.brand.toLowerCase() === 'apple' || cam.name.toLowerCase().includes('iphone');
  const is430f = cam.id === 'cam_canon_ixy_430f' || cam.name.toLowerCase().includes('430');
  const accent = isPhone ? '#0284C7' : is430f ? '#B9375E' : '#E14A86';
  const cardBorder = isPhone ? '#7DD3FC' : '#F69DC2';

  ctx.save();
  ctx.shadowColor = 'rgba(185, 55, 94, 0.14)';
  ctx.shadowBlur = 14;
  ctx.shadowOffsetY = 5;
  roundRect(ctx, x, y, w, h, 26);
  ctx.fillStyle = '#FFFFFF';
  ctx.fill();
  ctx.restore();

  roundRect(ctx, x, y, w, h, 26);
  ctx.strokeStyle = cardBorder;
  ctx.lineWidth = 3.5;
  ctx.stroke();

  // Top title pill
  const ribbonH = 44;
  roundRect(ctx, x + 12, y + 12, w - 24, ribbonH, 20);
  ctx.fillStyle = accent;
  ctx.fill();

  const shortName = cam.name.replace(/^Canon\s+/i, 'Canon ');
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `700 ${shortName.length > 22 ? 18 : 21}px ${THAI_FONT}`;
  ctx.fillStyle = '#FFFFFF';
  ctx.fillText(shortName, x + w / 2, y + 12 + ribbonH / 2 + 1, w - 42);

  // Content area: image left, daily prices right
  const bodyY = y + 66;
  const bodyH = h - 78;
  const imgBoxX = x + 12;
  const imgBoxW = Math.round((w - 30) * 0.52);

  roundRect(ctx, imgBoxX, bodyY, imgBoxW, bodyH, 18);
  ctx.fillStyle = isPhone ? '#F0F9FF' : '#FAF0F4';
  ctx.fill();

  if (img) {
    ctx.save();
    roundRect(ctx, imgBoxX + 2, bodyY + 2, imgBoxW - 4, bodyH - 4, 16);
    ctx.clip();
    const scale = Math.min((imgBoxW - 10) / img.naturalWidth, (bodyH - 10) / img.naturalHeight);
    const dw = img.naturalWidth * scale;
    const dh = img.naturalHeight * scale;
    ctx.drawImage(img, imgBoxX + (imgBoxW - dw) / 2, bodyY + (bodyH - dh) / 2, dw, dh);
    ctx.restore();
  }

  // Daily prices column on the right
  const priceX = imgBoxX + imgBoxW + 10;
  const priceW = x + w - 12 - priceX;
  const dayTiers = isPhone ? [1, 2, 3, 4, 5, 6, 7] : [1, 2, 3, 5, 7];
  const stepH = bodyH / dayTiers.length;

  dayTiers.forEach((d, idx) => {
    const cy = bodyY + idx * stepH + stepH / 2;
    const p = computeCameraRentalPrice(cam, 'daily', d);
    ctx.textAlign = 'left';
    ctx.font = `600 ${isPhone ? 16 : 19}px ${THAI_FONT}`;
    ctx.fillStyle = '#4A353F';
    ctx.fillText(`${d} วัน`, priceX + 2, cy);

    ctx.textAlign = 'right';
    ctx.font = `700 ${isPhone ? 19 : 22}px ${THAI_FONT}`;
    ctx.fillStyle = accent;
    ctx.fillText(`${p}.-`, priceX + priceW - 2, cy);
  });
}

function drawFooter(ctx: CanvasRenderingContext2D, lineId: string, igHandle: string) {
  const fy = POSTER_H - 122;
  roundRect(ctx, 56, fy, POSTER_W - 112, 74, 24);
  ctx.fillStyle = '#23191E';
  ctx.fill();

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `600 21px ${THAI_FONT}`;
  ctx.fillStyle = '#FFE4EF';
  ctx.fillText(
    `มัดจำ ฿100 (คืนเมื่อส่งครบ) · เช่า 2 วันขึ้นไปฟรีรีเฟล็ก · เกิน 2 วันแถมพวงกุญแจสุ่ม · ส่งต่างจังหวัด +฿85`,
    POSTER_W / 2,
    fy + 25,
  );
  ctx.font = `700 20px ${THAI_FONT}`;
  ctx.fillStyle = '#FFFFFF';
  ctx.fillText(
    `จองคิว LINE ${lineId || '@960njzha'}   ·   IG ${igHandle || '@thebunny_cammy'}   ·   ส่งหลักฐานใน LINE เท่านั้น`,
    POSTER_W / 2,
    fy + 53,
  );
}

export async function generatePricePosterSheets(
  cameras: CameraItem[],
  settings: StorePublicSettings,
): Promise<GeneratedPosterSheet[]> {
  if (typeof document !== 'undefined' && document.fonts?.ready) {
    try {
      await document.fonts.ready;
    } catch {
      // Ignore font load errors and fall back to system Thai font
    }
  }

  const active = cameras.filter((c) => c.isActive !== false);
  const isPhoneCam = (c: CameraItem) =>
    c.brand.toLowerCase() === 'apple' || c.name.toLowerCase().includes('iphone');

  const canonCams = active.filter((c) => !isPhoneCam(c));
  const phoneCams = active.filter((c) => isPhoneCam(c));

  // Preload all unique camera images once
  const imgEntries = await Promise.all(
    active.map(async (c) => [c.id, await loadImageSafe(getCameraDisplayImage(c))] as const),
  );
  const imgMap = new Map<string, HTMLImageElement | null>(imgEntries);

  const sheet1Cams = canonCams.slice(0, 9);
  const sheet2Cams = [...canonCams.slice(9), ...phoneCams];
  const needsTwoSheets = sheet2Cams.length > 0;
  const totalSheets = needsTwoSheets ? 2 : 1;

  const sheets: GeneratedPosterSheet[] = [];

  // ── Sheet 1: Canon Hourly Summary + First 9 Canon Models ──
  const c1 = document.createElement('canvas');
  c1.width = POSTER_W;
  c1.height = POSTER_H;
  const ctx1 = c1.getContext('2d');
  if (!ctx1) throw new Error('ไม่สามารถสร้างรูปโปสเตอร์ได้');

  drawPosterBackground(ctx1);
  drawPosterHeader(ctx1, 1, totalSheets, settings.lineId, 'ราคาเช่ากล้อง Canon');

  const cam430f = canonCams.find(
    (c) => c.id === 'cam_canon_ixy_430f' || c.name.toLowerCase().includes('430'),
  );
  const stdCanonSample = canonCams.find(
    (c) => c.id !== 'cam_canon_ixy_430f' && !c.name.toLowerCase().includes('430'),
  );
  const ixyHourlyPrice = (hr: number) =>
    cam430f ? computeCameraRentalPrice(cam430f, 'hourly', hr) : (IXY_HOURLY_PACKAGES[String(hr)] ?? 0);
  const ixusHourlyPrice = (hr: number) =>
    stdCanonSample
      ? computeCameraRentalPrice(stdCanonSample, 'hourly', hr)
      : (IXUS_HOURLY_PACKAGES[String(hr)] ?? 0);

  drawHourlySummaryBox(
    ctx1,
    56,
    290,
    548,
    380,
    'ราคาเช่ารายชั่วโมง',
    'IXY 430F',
    '#B9375E',
    [
      ['3 ชม.', `${ixyHourlyPrice(3)}.-`],
      ['4 ชม.', `${ixyHourlyPrice(4)}.-`],
      ['5 ชม.', `${ixyHourlyPrice(5)}.-`],
      ['6 ชม.', `${ixyHourlyPrice(6)}.-`],
      ['7 ชม.', `${ixyHourlyPrice(7)}.-`],
    ],
    'Canon IXY 430F (สีชมพู · Wi-Fi)',
  );

  drawHourlySummaryBox(
    ctx1,
    636,
    290,
    548,
    380,
    'ราคาเช่ารายชั่วโมง',
    'IXUS / A',
    '#E14A86',
    [
      ['3 ชม.', `${ixusHourlyPrice(3)}.-`],
      ['4 ชม.', `${ixusHourlyPrice(4)}.-`],
      ['5 ชม.', `${ixusHourlyPrice(5)}.-`],
      ['6 ชม.', `${ixusHourlyPrice(6)}.-`],
      ['7 ชม.', `${ixusHourlyPrice(7)}.-`],
    ],
    'ใช้ได้กับกล้องกลุ่ม IXUS / A-Series ทุกรุ่น',
  );

  // 3×3 grid for Sheet 1 cameras
  const gridX = 56;
  const gridY = 702;
  const gridW = POSTER_W - 112;
  const gridGapX = 22;
  const gridGapY = 22;
  const cols = 3;
  const cardW = (gridW - gridGapX * (cols - 1)) / cols;
  const s1Rows = Math.max(1, Math.ceil(sheet1Cams.length / cols));
  const availH1 = POSTER_H - 146 - gridY;
  const cardH1 = Math.min(295, (availH1 - gridGapY * (s1Rows - 1)) / s1Rows);

  sheet1Cams.forEach((cam, idx) => {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    drawCameraCard(
      ctx1,
      gridX + col * (cardW + gridGapX),
      gridY + row * (cardH1 + gridGapY),
      cardW,
      cardH1,
      cam,
      imgMap.get(cam.id) ?? null,
    );
  });

  drawFooter(ctx1, settings.lineId, settings.igHandle);
  sheets.push({
    sheetNumber: 1,
    totalSheets,
    title: 'แผ่นที่ 1: เรทรายชั่วโมง & กล้อง Canon',
    filename: 'thebunny-cammy-price-sheet-1.png',
    dataUrl: c1.toDataURL('image/png'),
  });

  // ── Sheet 2: Remaining Canon Models + iPhone Hourly & Models ──
  if (needsTwoSheets) {
    const c2 = document.createElement('canvas');
    c2.width = POSTER_W;
    c2.height = POSTER_H;
    const ctx2 = c2.getContext('2d');
    if (!ctx2) throw new Error('ไม่สามารถสร้างรูปโปสเตอร์แผ่นที่ 2 ได้');

    drawPosterBackground(ctx2);
    drawPosterHeader(ctx2, 2, totalSheets, settings.lineId, 'กล้อง Canon เพิ่มเติม & iPhone');

    const phoneHourlySrc = phoneCams[0]?.hourlyPackages || PHONE_HOURLY_PACKAGES;
    drawPhoneHourlyWideBox(ctx2, 56, 290, POSTER_W - 112, 232, phoneHourlySrc);

    const gridY2 = 556;
    const s2Rows = Math.max(1, Math.ceil(sheet2Cams.length / cols));
    const availH2 = POSTER_H - 146 - gridY2;
    const cardH2 = Math.min(315, (availH2 - gridGapY * (s2Rows - 1)) / s2Rows);

    sheet2Cams.forEach((cam, idx) => {
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      drawCameraCard(
        ctx2,
        gridX + col * (cardW + gridGapX),
        gridY2 + row * (cardH2 + gridGapY),
        cardW,
        cardH2,
        cam,
        imgMap.get(cam.id) ?? null,
      );
    });

    // If there are only 2 items on the last row, fill the visual balance with a cute booking card
    if (sheet2Cams.length % cols === 2) {
      const lastIdx = sheet2Cams.length;
      const col = lastIdx % cols;
      const row = Math.floor(lastIdx / cols);
      const cx = gridX + col * (cardW + gridGapX);
      const cy = gridY2 + row * (cardH2 + gridGapY);

      roundRect(ctx2, cx, cy, cardW, cardH2, 26);
      const tipGrad = ctx2.createLinearGradient(cx, cy, cx, cy + cardH2);
      tipGrad.addColorStop(0, '#FFFFFF');
      tipGrad.addColorStop(1, '#FFE6F0');
      ctx2.fillStyle = tipGrad;
      ctx2.fill();
      ctx2.strokeStyle = '#F58BB7';
      ctx2.lineWidth = 3.5;
      ctx2.setLineDash([10, 8]);
      ctx2.stroke();
      ctx2.setLineDash([]);

      ctx2.textAlign = 'center';
      ctx2.textBaseline = 'middle';
      ctx2.font = `700 26px ${THAI_FONT}`;
      ctx2.fillStyle = '#D63372';
      ctx2.fillText('พร้อมเช่าทุกวัน', cx + cardW / 2, cy + cardH2 * 0.28);

      ctx2.font = `600 20px ${THAI_FONT}`;
      ctx2.fillStyle = '#4A353F';
      ctx2.fillText('เปิดรับ-คืนกล้อง 24 ชม.', cx + cardW / 2, cy + cardH2 * 0.45);
      ctx2.fillText('ส่ง Grab / รับเอง มทร. โคราช', cx + cardW / 2, cy + cardH2 * 0.57);

      roundRect(ctx2, cx + 36, cy + cardH2 * 0.68, cardW - 72, 50, 25);
      ctx2.fillStyle = '#06C755';
      ctx2.fill();
      ctx2.font = `700 22px ${THAI_FONT}`;
      ctx2.fillStyle = '#FFFFFF';
      ctx2.fillText(`LINE ${settings.lineId || '@960njzha'}`, cx + cardW / 2, cy + cardH2 * 0.68 + 26);
    }

    drawFooter(ctx2, settings.lineId, settings.igHandle);
    sheets.push({
      sheetNumber: 2,
      totalSheets,
      title: 'แผ่นที่ 2: กล้อง Canon เพิ่มเติม & iPhone',
      filename: 'thebunny-cammy-price-sheet-2.png',
      dataUrl: c2.toDataURL('image/png'),
    });
  }

  return sheets;
}

export function downloadPosterDataUrl(dataUrl: string, filename: string): void {
  const link = document.createElement('a');
  link.href = dataUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}
