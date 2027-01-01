import type {
  BookingOrder,
  BookingStatus,
  CameraItem,
  DeliveryStatus,
  HandoffMethod,
  PricingTierPreset,
  PromoCode,
  RentalType,
  SlotScheduleLike,
  StorePublicSettings,
} from '../types/pos';

export const PROVINCIAL_RETURN_CUTOFF_RULE =
  'ต้องส่งพัสดุก่อน 15:30 น. ที่ขนส่งใกล้บ้าน หรือถามรอบพนักงานที่ทันรอบวันนั้น ถ้าไม่ทันควรแจ้งทางร้านทันที';

export const IXUS_HOURLY_PACKAGES: Record<string, number> = {
  '3': 100,
  '4': 120,
  '5': 150,
  '6': 180,
  '7': 200,
};

export const IXY_HOURLY_PACKAGES: Record<string, number> = {
  '3': 155,
  '4': 169,
  '5': 179,
  '6': 215,
  '7': 250,
};

export const STANDARD_DAILY_PACKAGES: Record<string, number> = {
  '1': 270,
  '2': 390,
  '3': 490,
  '4': 570,
  '5': 650,
  '6': 700,
  '7': 750,
};

export const IXY430F_DAILY_PACKAGES: Record<string, number> = {
  '1': 350,
  '2': 470,
  '3': 600,
  '4': 650,
  '5': 700,
  '6': 750,
  '7': 800,
};

export const PHONE_HOURLY_PACKAGES: Record<string, number> = {
  '1': 49,
  '2': 79,
  '3': 89,
  '4': 100,
  '5': 130,
  '6': 150,
  '7': 180,
};

export const PHONE_DAILY_PACKAGES: Record<string, number> = {
  '1': 189,
  '2': 229,
  '3': 299,
  '4': 350,
  '5': 389,
  '6': 399,
  '7': 450,
};

export const HOURLY_PACKAGE_DURATIONS = [3, 4, 5, 6, 7];
export const DAILY_PACKAGE_DURATIONS = [1, 2, 3, 4, 5, 6, 7];

export function getCameraHourlyDurations(cam?: CameraItem | null): number[] {
  if (!cam) return HOURLY_PACKAGE_DURATIONS;
  const pkgs = getCameraHourlyPackages(cam);
  const keys = Object.keys(pkgs)
    .map(Number)
    .filter((n) => Number.isFinite(n) && n > 0 && pkgs[String(n)] > 0)
    .sort((a, b) => a - b);
  return keys.length > 0 ? keys : HOURLY_PACKAGE_DURATIONS;
}

export function sanitizePackageMap(
  raw?: Record<string, number>,
): Record<string, number> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const cleaned: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) {
    const keyNum = Math.round(Number(k));
    const valNum = Math.round(Number(v));
    if (Number.isFinite(keyNum) && keyNum > 0 && keyNum <= 365 && Number.isFinite(valNum) && valNum > 0 && valNum <= 200000) {
      cleaned[String(keyNum)] = valNum;
    }
    if (Object.keys(cleaned).length >= 12) break;
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

export function getCameraHourlyPackages(cam: CameraItem): Record<string, number> {
  const explicit = sanitizePackageMap(cam.hourlyPackages);
  if (explicit) return explicit;
  const lower = cam.name.toLowerCase();
  if (lower.includes('430') || cam.hourlyRate === 155) {
    return { ...IXY_HOURLY_PACKAGES };
  }
  if (
    cam.hourlyRate === 100 ||
    lower.includes('ixus') ||
    lower.includes('a2400') ||
    lower.includes('a495') ||
    lower.includes('ixy 25') ||
    lower.includes('750')
  ) {
    return { ...IXUS_HOURLY_PACKAGES };
  }
  if (lower.includes('iphone')) {
    return { ...PHONE_HOURLY_PACKAGES };
  }
  return {};
}

export function getCameraDailyPackages(cam: CameraItem): Record<string, number> {
  const explicit = sanitizePackageMap(cam.dailyPackages);
  if (explicit) return explicit;
  const lower = cam.name.toLowerCase();
  if (lower.includes('430') || cam.dailyRate === 350) {
    return { ...IXY430F_DAILY_PACKAGES };
  }
  if (lower.includes('iphone') || cam.dailyRate === 189) {
    return { ...PHONE_DAILY_PACKAGES };
  }
  if (
    cam.dailyRate === 270 ||
    lower.includes('ixus') ||
    lower.includes('a2400') ||
    lower.includes('a495') ||
    lower.includes('ixy 25') ||
    lower.includes('750')
  ) {
    return { ...STANDARD_DAILY_PACKAGES };
  }
  return {};
}

export function computeCameraRentalPrice(
  cam: CameraItem,
  rentalType: RentalType,
  durationCount: number,
): number {
  const count = Math.max(1, Math.round(durationCount));
  const pkgs = rentalType === 'hourly' ? getCameraHourlyPackages(cam) : getCameraDailyPackages(cam);
  const direct = pkgs[String(count)];
  if (typeof direct === 'number' && direct > 0) {
    return direct;
  }

  const tiers = Object.keys(pkgs)
    .map(Number)
    .filter((n) => Number.isFinite(n) && n > 0 && pkgs[String(n)] > 0)
    .sort((a, b) => a - b);

  if (tiers.length === 0) {
    const baseRate = rentalType === 'hourly' ? cam.hourlyRate : cam.dailyRate;
    return Math.max(0, Math.round(baseRate * count));
  }

  const minTier = tiers[0];
  const maxTier = tiers[tiers.length - 1];
  if (count < minTier) {
    return Math.max(1, Math.round((pkgs[String(minTier)] / minTier) * count));
  }
  if (count > maxTier) {
    if (tiers.length >= 2) {
      const prevTier = tiers[tiers.length - 2];
      const stepPerUnit = Math.max(
        1,
        (pkgs[String(maxTier)] - pkgs[String(prevTier)]) / Math.max(1, maxTier - prevTier),
      );
      return Math.round(pkgs[String(maxTier)] + (count - maxTier) * stepPerUnit);
    }
    return Math.round((pkgs[String(maxTier)] / maxTier) * count);
  }

  for (let i = 0; i < tiers.length - 1; i++) {
    const low = tiers[i];
    const high = tiers[i + 1];
    if (count > low && count < high) {
      const ratio = (count - low) / (high - low);
      return Math.round(pkgs[String(low)] + (pkgs[String(high)] - pkgs[String(low)]) * ratio);
    }
  }

  return pkgs[String(minTier)];
}

export function getCameraRateSummary(cam: CameraItem): {
  minHourlyPrice: number;
  minHourlyLabel: string;
  maxHourlyPrice: number;
  oneDayPrice: number;
  sevenDayPrice: number;
} {
  const hPkgs = getCameraHourlyPackages(cam);
  const dPkgs = getCameraDailyPackages(cam);
  const hKeys = Object.keys(hPkgs).map(Number).sort((a, b) => a - b);
  const dKeys = Object.keys(dPkgs).map(Number).sort((a, b) => a - b);

  const minH = hKeys.length > 0 ? hKeys[0] : 1;
  const maxH = hKeys.length > 0 ? hKeys[hKeys.length - 1] : 1;
  const minHourlyPrice = hKeys.length > 0 ? hPkgs[String(minH)] : cam.hourlyRate;
  const maxHourlyPrice = hKeys.length > 0 ? hPkgs[String(maxH)] : cam.hourlyRate;
  const oneDayPrice = dPkgs['1'] ?? (dKeys.length > 0 ? dPkgs[String(dKeys[0])] : cam.dailyRate);
  const sevenDayPrice = dPkgs['7'] ?? (dKeys.length > 0 ? dPkgs[String(dKeys[dKeys.length - 1])] : cam.dailyRate * 7);

  return {
    minHourlyPrice,
    minHourlyLabel: hKeys.length > 0 ? `${minH} ชม.` : 'ชม.',
    maxHourlyPrice,
    oneDayPrice,
    sevenDayPrice,
  };
}

export function detectCameraTierPreset(cam?: CameraItem | null): PricingTierPreset {
  if (!cam) return 'ixus';
  const h = getCameraHourlyPackages(cam);
  const d = getCameraDailyPackages(cam);
  if (h['3'] === 155 && d['1'] === 350) return 'ixy430f';
  if (h['3'] === 100 && d['1'] === 270) return 'ixus';
  return 'custom';
}

export function escapeHtml(raw: string): string {
  return String(raw)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatTHB(amount: number): string {
  return `฿${Math.round(amount).toLocaleString('th-TH')}`;
}

export function computePromoDiscount(
  promo: PromoCode | null | undefined,
  subtotal: number,
): number {
  if (!promo || !promo.isActive || subtotal <= 0) return 0;
  if (promo.discountType === 'percent') {
    const pct = Math.max(0, Math.min(100, promo.discountAmount));
    return Math.min(subtotal, Math.round((subtotal * pct) / 100));
  }
  return Math.min(subtotal, Math.max(0, promo.discountAmount));
}

export function formatPromoBadge(promo: PromoCode): string {
  if (promo.discountType === 'percent') {
    return `ลด ${promo.discountAmount}%`;
  }
  return `ลด ${formatTHB(promo.discountAmount)}`;
}

export function qualifiesOver2DaysBonus(
  rentalType: RentalType,
  durationCount: number,
): boolean {
  return rentalType === 'daily' && Math.round(durationCount) > 2;
}

export function computeReflexRentalFee(
  rentReflex: boolean,
  rentalType: RentalType,
  durationCount: number,
): number {
  const count = Math.max(1, Math.round(durationCount));
  if (qualifiesOver2DaysBonus(rentalType, count)) return 0;
  if (!rentReflex) return 0;
  if (rentalType === 'hourly') {
    return 30;
  }
  return count >= 2 ? 0 : 49;
}

export function upgradeLegacyDefaultDailyPackages(cam: CameraItem): CameraItem {
  const pkgs = cam.dailyPackages;
  if (!pkgs) return cam;
  const lower = cam.name.toLowerCase();
  const isLegacyIxus =
    pkgs['1'] === 270 &&
    ((pkgs['2'] === 370 && pkgs['5'] === 620) ||
      (pkgs['2'] === 390 && pkgs['4'] === undefined && pkgs['6'] === undefined));
  if (isLegacyIxus) {
    return {
      ...cam,
      dailyPackages: { ...STANDARD_DAILY_PACKAGES },
    };
  }
  const isLegacyIxy430 =
    (lower.includes('430') || cam.dailyRate === 350) &&
    pkgs['1'] === 350 &&
    pkgs['2'] === 470 &&
    pkgs['3'] === 600 &&
    pkgs['4'] === undefined &&
    pkgs['6'] === undefined;
  if (isLegacyIxy430) {
    return {
      ...cam,
      dailyPackages: { ...IXY430F_DAILY_PACKAGES },
    };
  }
  return cam;
}

export function getTodayDateKey(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function addDaysToDateKey(dateKey: string, days: number): string {
  const [y, m, d] = dateKey.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() + days);
  const yy = dt.getFullYear();
  const mm = String(dt.getMonth() + 1).padStart(2, '0');
  const dd = String(dt.getDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

export function computeReturnDateTime(
  dateKey: string,
  startHour: number,
  rentalType: RentalType,
  durationCount: number,
  startMinute = 0,
): { returnDateKey: string; returnHourLabel: string; startIso: string; endIso: string } {
  const safeHour = Math.max(0, Math.min(23, Math.round(startHour)));
  const safeMin = Math.max(0, Math.min(59, Math.round(startMinute)));
  const startLabel = `${String(safeHour).padStart(2, '0')}:${String(safeMin).padStart(2, '0')}`;
  const startIso = `${dateKey}T${startLabel}:00`;
  if (rentalType === 'hourly') {
    const [y, m, d] = dateKey.split('-').map(Number);
    const dt = new Date(y, m - 1, d, safeHour, safeMin, 0);
    dt.setHours(dt.getHours() + durationCount);
    const yy = dt.getFullYear();
    const mm = String(dt.getMonth() + 1).padStart(2, '0');
    const dd = String(dt.getDate()).padStart(2, '0');
    const hh = String(dt.getHours()).padStart(2, '0');
    const min = String(dt.getMinutes()).padStart(2, '0');
    const returnDateKey = `${yy}-${mm}-${dd}`;
    const returnHourLabel = `${hh}:${min}`;
    return {
      returnDateKey,
      returnHourLabel,
      startIso,
      endIso: `${returnDateKey}T${returnHourLabel}:00`,
    };
  }
  const returnDateKey = addDaysToDateKey(dateKey, durationCount);
  const returnHourLabel = startLabel;
  return {
    returnDateKey,
    returnHourLabel,
    startIso,
    endIso: `${returnDateKey}T${returnHourLabel}:00`,
  };
}

export interface ShippingTransitSchedule {
  shipOutDateKey: string;
  receiveDateKey: string;
  returnShipDateKey: string;
  storeArriveDateKey: string;
  queueStartIso: string;
  queueEndIso: string;
}

export function computeShippingTransitDates(
  dateKey: string,
  returnDateKey: string,
): ShippingTransitSchedule {
  const shipOutDateKey = addDaysToDateKey(dateKey, -1);
  const receiveDateKey = dateKey;
  const returnShipDateKey = returnDateKey;
  const storeArriveDateKey = addDaysToDateKey(returnDateKey, 1);
  return {
    shipOutDateKey,
    receiveDateKey,
    returnShipDateKey,
    storeArriveDateKey,
    queueStartIso: `${shipOutDateKey}T00:00:00`,
    queueEndIso: `${storeArriveDateKey}T23:59:59`,
  };
}

const THAI_WEEKDAYS = [
  'วันอาทิตย์',
  'วันจันทร์',
  'วันอังคาร',
  'วันพุธ',
  'วันพฤหัสบดี',
  'วันศุกร์',
  'วันเสาร์',
];
const THAI_WEEKDAYS_SHORT = ['อา.', 'จ.', 'อ.', 'พ.', 'พฤ.', 'ศ.', 'ส.'];
const THAI_MONTHS_SHORT = [
  'ม.ค.',
  'ก.พ.',
  'มี.ค.',
  'เม.ย.',
  'พ.ค.',
  'มิ.ย.',
  'ก.ค.',
  'ส.ค.',
  'ก.ย.',
  'ต.ค.',
  'พ.ย.',
  'ธ.ค.',
];

export function formatThaiBookingDate(dateKey: string): {
  weekday: string;
  weekdayShort: string;
  dateText: string;
  fullText: string;
  compactText: string;
} {
  const parts = String(dateKey || '').split('-').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
    return {
      weekday: '',
      weekdayShort: '',
      dateText: dateKey,
      fullText: dateKey,
      compactText: dateKey,
    };
  }
  const [y, m, d] = parts;
  const dt = new Date(y, m - 1, d);
  const dow = dt.getDay();
  const weekday = THAI_WEEKDAYS[dow] || '';
  const weekdayShort = THAI_WEEKDAYS_SHORT[dow] || '';
  const monthShort = THAI_MONTHS_SHORT[m - 1] || String(m);
  const beYear = y + 543;
  const dateText = `${d} ${monthShort} ${beYear}`;
  return {
    weekday,
    weekdayShort,
    dateText,
    fullText: `${weekday} ${dateText}`,
    compactText: `${weekdayShort} ${d} ${monthShort}`,
  };
}

export function formatThaiTimestamp(isoOrDate?: string | Date | null): string {
  if (!isoOrDate) return '';
  const dt = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
  if (Number.isNaN(dt.getTime())) {
    return typeof isoOrDate === 'string' ? isoOrDate.replace('T', ' ').slice(0, 16) : '';
  }
  const d = dt.getDate();
  const monthShort = THAI_MONTHS_SHORT[dt.getMonth()] || String(dt.getMonth() + 1);
  const beYear = dt.getFullYear() + 543;
  const hh = String(dt.getHours()).padStart(2, '0');
  const mm = String(dt.getMinutes()).padStart(2, '0');
  return `${d} ${monthShort} ${beYear} · ${hh}:${mm} น.`;
}

export function getStatusLabel(status: BookingStatus): string {
  switch (status) {
    case 'pending':
      return 'รอแอดมินตรวจสอบเอกสาร';
    case 'confirmed':
      return 'ยืนยันคิวแล้ว';
    case 'active':
      return 'กำลังเช่าใช้งาน';
    case 'returned':
      return 'คืนกล้องแล้ว · รับแต้มแล้ว';
    case 'cancelled':
      return 'ยกเลิกคิว';
  }
}

export function getHandoffLabel(method?: HandoffMethod): string {
  switch (method) {
    case 'grab':
      return 'เรียก Grab มารับ-ส่งกล้อง';
    case 'pickup':
      return 'มารับกล้องเองฟรีที่จุดนัดรับ (ดูแผนที่ Google Maps)';
    case 'shipping':
      return 'ส่งขนส่งต่างจังหวัด';
    default:
      return 'ยังไม่เลือกวิธีรับกล้อง';
  }
}

export function getBookingNetRentalPrice(o: BookingOrder): number {
  const includedDep = o.depositIncludedInTotal ? Math.max(0, o.depositAmount || 0) : 0;
  return Math.max(0, o.totalPrice - includedDep);
}

const LEGACY_PLACEHOLDER_PATTERNS = [
  'cam_canon_g7x_',
  'cam_sony_zv1_',
  'cam_fujifilm_x100_',
  'cam_ricoh_gr3_',
  'hero_bunny_cammy_',
  'store_canon_group',
  'cam_a2400_is',
  'cam_ixy_430f',
  'cam_ixy_25_is',
  'cam_ixus_115_hs',
  'cam_ixus_80_is',
  'cam_ixus_900_ti',
  'cam_ixus_750_is',
  'cam_ixus_970_is',
  'cam_ixus_950_is',
  'cam_a495',
  'cam_ixus_470f_',
  'cam_studio_',
];

export function isLegacyPlaceholderCameraImage(url?: string): boolean {
  const raw = (url || '').trim();
  if (!raw) return true;
  return LEGACY_PLACEHOLDER_PATTERNS.some((pat) => raw.includes(pat));
}

export function getCameraDisplayImage(cam?: CameraItem | null): string {
  if (!cam || !cam.imageUrl) return '';
  return isLegacyPlaceholderCameraImage(cam.imageUrl) ? '' : cam.imageUrl.trim();
}

export function renderCameraImageOrBlank(
  cam: CameraItem,
  opts?: { imgClass?: string; boxClass?: string; hint?: string },
): string {
  const src = getCameraDisplayImage(cam);
  const imgClass = opts?.imgClass || 'h-full w-full object-cover object-center';
  const boxClass = opts?.boxClass || 'h-full w-full';
  const hint = opts?.hint || `รอรูปเฉพาะรุ่น ${cam.name}`;
  if (src) {
    return `<img src="${escapeHtml(src)}" alt="${escapeHtml(cam.name)}" referrerPolicy="no-referrer" class="${imgClass}" />`;
  }
  return `
    <div class="${boxClass} flex flex-col items-center justify-center bg-gradient-to-br from-[#FBF1F4] to-[#F5E2EA] text-[#9E2B4D]/80 p-3 text-center select-none">
      <svg viewBox="0 0 24 24" class="h-7 w-7 opacity-60" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M4 7h3l2-2h6l2 2h3a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2Z" />
        <circle cx="12" cy="13" r="3.5" />
      </svg>
      <span class="mt-1.5 text-[11px] font-medium leading-tight">${escapeHtml(hint)}</span>
    </div>
  `;
}

export function getDepositStatusMeta(o: BookingOrder): {
  depositAmount: number;
  hasPickupPhoto: boolean;
  hasReturnPhoto: boolean;
  photosComplete: boolean;
  isPaid: boolean;
  isRefunded: boolean;
  needsDepositPayment: boolean;
  needsDepositRefund: boolean;
  readyToRefund: boolean;
  shortLabel: string;
  customerShortLabel: string;
  customerMessage: string;
  adminBadgeClass: string;
  customerBadgeClass: string;
} {
  const depositAmount = Math.max(0, o.depositAmount || 100);
  const hasPickupPhoto = Boolean(o.pickupPhotoUrl && o.pickupPhotoUrl.length >= 20);
  const hasReturnPhoto = Boolean(o.returnPhotoUrl && o.returnPhotoUrl.length >= 20);
  const photosComplete = hasPickupPhoto && hasReturnPhoto;
  const isRefunded = o.depositStatus === 'refunded' || o.status === 'returned';
  const isPaid =
    isRefunded ||
    Boolean(o.depositPaid) ||
    o.depositStatus === 'paid_held' ||
    o.status === 'confirmed' ||
    o.status === 'active';
  const isCancelled = o.status === 'cancelled';
  const needsDepositPayment = !isCancelled && !isPaid;
  const needsDepositRefund = !isCancelled && !isRefunded;
  const readyToRefund = !isCancelled && !isRefunded && photosComplete;

  if (isCancelled) {
    return {
      depositAmount,
      hasPickupPhoto,
      hasReturnPhoto,
      photosComplete,
      isPaid: false,
      isRefunded,
      needsDepositPayment: false,
      needsDepositRefund: false,
      readyToRefund: false,
      shortLabel: 'คิวถูกยกเลิก',
      customerShortLabel: 'คิวถูกยกเลิก',
      customerMessage: 'คำสั่งจองถูกยกเลิก',
      adminBadgeClass: 'border-zinc-700 bg-zinc-800/40 text-zinc-400',
      customerBadgeClass: 'border-stone-300 bg-stone-100 text-stone-600',
    };
  }

  if (isRefunded) {
    return {
      depositAmount,
      hasPickupPhoto,
      hasReturnPhoto,
      photosComplete,
      isPaid: true,
      isRefunded: true,
      needsDepositPayment: false,
      needsDepositRefund: false,
      readyToRefund: false,
      shortLabel: `คืนมัดจำ ${formatTHB(depositAmount)} แล้ว (จบงาน)`,
      customerShortLabel: `คืนมัดจำ ${formatTHB(depositAmount)} แล้ว`,
      customerMessage: `ทางร้านโอนมัดจำ ${formatTHB(depositAmount)} คืนเรียบร้อยแล้ว`,
      adminBadgeClass: 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300',
      customerBadgeClass: 'border-emerald-300 bg-emerald-50 text-emerald-800',
    };
  }

  if (readyToRefund) {
    return {
      depositAmount,
      hasPickupPhoto,
      hasReturnPhoto,
      photosComplete: true,
      isPaid,
      isRefunded: false,
      needsDepositPayment,
      needsDepositRefund: true,
      readyToRefund: true,
      shortLabel: `รูปรับ-คืนครบ 2 รูป · พร้อมเช็กกล้อง & โอนมัดจำคืน`,
      customerShortLabel: `แนบรูปครบ 2 รูป · รอเช็กกล้อง & คืนมัดจำ`,
      customerMessage: `แนบรูปตอนรับและตอนคืนครบ 2 รูปแล้ว รอแอดมินเช็กกล้องและโอนมัดจำ ${formatTHB(depositAmount)} คืน`,
      adminBadgeClass: 'border-rose-500/60 bg-rose-500/20 text-rose-300',
      customerBadgeClass: 'border-[#B9375E]/40 bg-[#FDF1F5] text-[#9E2B4D]',
    };
  }

  if (isPaid) {
    return {
      depositAmount,
      hasPickupPhoto,
      hasReturnPhoto,
      photosComplete: false,
      isPaid: true,
      isRefunded: false,
      needsDepositPayment: false,
      needsDepositRefund: true,
      readyToRefund: false,
      shortLabel: `โอนมัดจำ ${formatTHB(depositAmount)} แล้ว`,
      customerShortLabel: `โอนมัดจำ ${formatTHB(depositAmount)} แล้ว`,
      customerMessage: `ยอดมัดจำ ${formatTHB(depositAmount)} ได้รับยืนยันแล้ว (ส่งรูปหลักฐานและเช็กสภาพกล้องทาง LINE @960njzha เท่านั้น)`,
      adminBadgeClass: 'border-sky-500/35 bg-sky-500/15 text-sky-300',
      customerBadgeClass: 'border-sky-300 bg-sky-50 text-sky-800',
    };
  }

  return {
    depositAmount,
    hasPickupPhoto,
    hasReturnPhoto,
    photosComplete: false,
    isPaid: false,
    isRefunded: false,
    needsDepositPayment: true,
    needsDepositRefund: true,
    readyToRefund: false,
    shortLabel: `ยังไม่โอนมัดจำ`,
    customerShortLabel: `รอตรวจสลิปมัดจำ ${formatTHB(depositAmount)}`,
    customerMessage: `ต้องส่งรูปหลักฐาน (บัตรประชาชน, เซลฟี่คู่บัตร, สลิป) ใน LINE @960njzha เท่านั้น`,
    adminBadgeClass: 'border-rose-500/70 bg-rose-500/20 text-rose-300',
    customerBadgeClass: 'border-amber-300 bg-amber-50 text-amber-800',
  };
}

export function getDeliveryStatusLabel(status?: DeliveryStatus): string {
  switch (status) {
    case 'shipped':
      return 'ส่งออกแล้ว / กำลังจัดส่ง';
    case 'delivered':
      return 'ส่งถึงผู้รับเรียบร้อย';
    case 'preparing':
    default:
      return 'กำลังเตรียมกล้อง';
  }
}

export function isSafeHttpUrl(url?: string): boolean {
  return /^https?:\/\/\S+$/i.test((url || '').trim());
}

export function getStatusClasses(status: BookingStatus): string {
  switch (status) {
    case 'pending':
      return 'text-amber-300 border-amber-500/30 bg-amber-500/10';
    case 'confirmed':
      return 'text-[#FF4D8D] border-[#FF4D8D]/40 bg-[#FF4D8D]/10';
    case 'active':
      return 'text-sky-300 border-sky-500/30 bg-sky-500/10';
    case 'returned':
      return 'text-emerald-300 border-emerald-500/30 bg-emerald-500/10';
    case 'cancelled':
      return 'text-zinc-400 border-zinc-700 bg-zinc-800/40';
  }
}

export function getCustomerTicketStatusClasses(status: BookingStatus): string {
  switch (status) {
    case 'pending':
      return 'text-amber-800 border-amber-300 bg-amber-50';
    case 'confirmed':
      return 'text-[#9E2B4D] border-[#E8B4C6] bg-[#FDF1F5]';
    case 'active':
      return 'text-sky-800 border-sky-300 bg-sky-50';
    case 'returned':
      return 'text-emerald-800 border-emerald-300 bg-emerald-50';
    case 'cancelled':
      return 'text-stone-600 border-stone-300 bg-stone-100';
  }
}

export const OPERATING_HOURS = Array.from({ length: 24 }, (_, i) => i);
export const OPERATING_MINUTES = [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55];

export function countUnreturnedActiveUnits(
  cameraId: string,
  slots: readonly SlotScheduleLike[],
): number {
  let count = 0;
  for (const s of slots) {
    if (s.cameraId !== cameraId) continue;
    if (s.status === 'active') {
      count += 1;
    }
  }
  return count;
}

export function isCameraLockedUntilReturned(
  cam: CameraItem,
  slots: readonly SlotScheduleLike[],
): boolean {
  if (!cam.isActive || cam.availableUnits <= 0 || cam.totalUnits <= 0) return true;
  return countUnreturnedActiveUnits(cam.id, slots) >= cam.totalUnits;
}

export function countBookedUnitsAtHour(
  cameraId: string,
  dateKey: string,
  hour: number,
  slots: readonly SlotScheduleLike[],
): number {
  const slotStart = new Date(`${dateKey}T${String(hour).padStart(2, '0')}:00:00`).getTime();
  const slotEnd = slotStart + 60 * 60 * 1000;

  let count = 0;
  for (const s of slots) {
    if (s.cameraId !== cameraId) continue;
    if (s.status === 'cancelled' || s.status === 'completed') continue;
    const sStart = new Date(s.startIso).getTime();
    const sEnd = new Date(s.endIso).getTime();
    if (Number.isNaN(sStart) || Number.isNaN(sEnd)) continue;
    // Active unreturned rentals keep the camera locked from their start time until admin marks returned
    if (s.status === 'active' && sStart < slotEnd) {
      count += 1;
      continue;
    }
    if (sStart < slotEnd && sEnd > slotStart) {
      count += 1;
    }
  }
  return count;
}

export function countBookedUnitsForRange(
  cameraId: string,
  startIso: string,
  endIso: string,
  slots: readonly SlotScheduleLike[],
): number {
  const reqStart = new Date(startIso).getTime();
  const reqEnd = new Date(endIso).getTime();
  let count = 0;
  for (const s of slots) {
    if (s.cameraId !== cameraId) continue;
    if (s.status === 'cancelled' || s.status === 'completed') continue;
    const sStart = new Date(s.startIso).getTime();
    const sEnd = new Date(s.endIso).getTime();
    if (Number.isNaN(sStart) || Number.isNaN(sEnd)) continue;
    if (s.status === 'active' && sStart < reqEnd) {
      count += 1;
      continue;
    }
    if (sStart < reqEnd && sEnd > reqStart) {
      count += 1;
    }
  }
  return count;
}

export interface CameraBookedInterval {
  slotId: string;
  bookingId?: string;
  startIso: string;
  endIso: string;
  rentalType: RentalType;
  status: SlotScheduleLike['status'];
  label: string;
}

export interface CameraDailyScheduleSummary {
  dateKey: string;
  totalUnits: number;
  bookedIntervals: CameraBookedInterval[];
  freeHours: number[];
  bookedFullHours: number[];
  freeRangesLabel: string;
  bookedRangesLabel: string;
}

export interface UpcomingQueueDay {
  dateKey: string;
  shortLabel: string;
  status: 'free' | 'partial' | 'full';
  freeHoursCount: number;
  bookedCount: number;
}

function formatHourRangeEnd(endHour: number): string {
  return endHour >= 24 ? '00:00 น. (เที่ยงคืนอีกวัน)' : `${String(endHour).padStart(2, '0')}:00 น.`;
}

function groupConsecutiveHourRanges(hours: number[]): string {
  if (hours.length === 0) return 'ไม่มีช่วงว่าง';
  const sorted = [...hours].sort((a, b) => a - b);
  const ranges: string[] = [];
  let start = sorted[0];
  let prev = sorted[0];

  for (let i = 1; i < sorted.length; i++) {
    const h = sorted[i];
    if (h === prev + 1) {
      prev = h;
    } else {
      ranges.push(`${String(start).padStart(2, '0')}:00–${formatHourRangeEnd(prev + 1)}`);
      start = h;
      prev = h;
    }
  }
  ranges.push(`${String(start).padStart(2, '0')}:00–${formatHourRangeEnd(prev + 1)}`);
  return ranges.join(', ');
}

export function getCameraDailyScheduleSummary(
  cam: CameraItem,
  dateKey: string,
  slots: readonly SlotScheduleLike[],
): CameraDailyScheduleSummary {
  const dayStartMs = new Date(`${dateKey}T00:00:00`).getTime();
  const dayEndMs = new Date(`${dateKey}T23:59:59`).getTime();
  const lockedOut = isCameraLockedUntilReturned(cam, slots);

  const bookedIntervals: CameraBookedInterval[] = [];
  for (const s of slots) {
    if (s.cameraId !== cam.id) continue;
    if (s.status === 'cancelled' || s.status === 'completed') continue;
    const sStart = new Date(s.startIso).getTime();
    const sEnd = new Date(s.endIso).getTime();
    if (Number.isNaN(sStart) || Number.isNaN(sEnd)) continue;
    if ((s.status === 'active' && sStart <= dayEndMs) || (sStart <= dayEndMs && sEnd > dayStartMs)) {
      const startDay = s.startIso.slice(0, 10);
      const startHm = s.startIso.slice(11, 16);
      const endDay = s.endIso.slice(0, 10);
      const endHm = s.endIso.slice(11, 16);
      const baseLabel =
        startDay === dateKey && endDay === dateKey
          ? `${startHm}–${endHm} น.`
          : `${startDay} ${startHm} → ${endDay} ${endHm}`;
      const label = s.status === 'active' ? `${baseLabel} (กำลังเช่า · รอร้านอัปเดตคืน)` : baseLabel;
      const bookingId = 'bookingId' in s ? s.bookingId : undefined;
      bookedIntervals.push({
        slotId: s.id,
        ...(bookingId ? { bookingId } : {}),
        startIso: s.startIso,
        endIso: s.endIso,
        rentalType: s.rentalType,
        status: s.status,
        label,
      });
    }
  }

  const freeHours: number[] = [];
  const bookedFullHours: number[] = [];
  for (const h of OPERATING_HOURS) {
    const booked = countBookedUnitsAtHour(cam.id, dateKey, h, slots);
    if (lockedOut || booked >= cam.totalUnits) {
      bookedFullHours.push(h);
    } else {
      freeHours.push(h);
    }
  }

  const freeRangesLabel =
    lockedOut
      ? 'เต็ม (อยู่ระหว่างการเช่า รอร้านอัปเดตคืนกล้อง)'
      : freeHours.length === OPERATING_HOURS.length
        ? 'ว่างทั้งวัน (00:00 – เที่ยงคืนอีกวัน · รับได้ทุกเวลา 24 ชม.)'
        : groupConsecutiveHourRanges(freeHours);

  const bookedRangesLabel =
    bookedIntervals.length > 0
      ? bookedIntervals.map((b) => b.label).join(' · ')
      : lockedOut
        ? 'อยู่ระหว่างการเช่า รอร้านอัปเดตคืนกล้อง'
        : 'ยังไม่มีคิวจองในวันนี้';

  return {
    dateKey,
    totalUnits: cam.totalUnits,
    bookedIntervals,
    freeHours,
    bookedFullHours,
    freeRangesLabel,
    bookedRangesLabel,
  };
}

export function getUpcomingQueueDays(
  cam: CameraItem,
  fromDateKey: string,
  slots: readonly SlotScheduleLike[],
  days = 7,
): UpcomingQueueDay[] {
  const lockedOut = isCameraLockedUntilReturned(cam, slots);
  const result: UpcomingQueueDay[] = [];
  for (let i = 0; i < days; i++) {
    const dk = addDaysToDateKey(fromDateKey, i);
    const sched = getCameraDailyScheduleSummary(cam, dk, slots);
    const [, mm, dd] = dk.split('-');
    const thaiDay = formatThaiBookingDate(dk);
    const shortLabel = thaiDay.weekdayShort ? `${thaiDay.weekdayShort} ${dd}/${mm}` : `${dd}/${mm}`;
    const status: UpcomingQueueDay['status'] =
      lockedOut || sched.freeHours.length === 0
        ? 'full'
        : sched.bookedIntervals.length > 0
          ? 'partial'
          : 'free';
    result.push({
      dateKey: dk,
      shortLabel,
      status,
      freeHoursCount: sched.freeHours.length,
      bookedCount: sched.bookedIntervals.length,
    });
  }
  return result;
}

export function buildLineTicketMessage(
  booking: BookingOrder,
  settings: StorePublicSettings,
): string {
  const shippingTransit =
    booking.handoffMethod === 'shipping'
      ? computeShippingTransitDates(booking.dateKey, booking.endIso.slice(0, 10))
      : null;
  const lines = [
    `[ตั๋วจองกล้อง ${settings.shopName}]`,
    `รหัสตั๋ว: #${booking.id.toUpperCase()}`,
    `━━━━━━━━━━━━`,
    `รุ่นกล้อง: ${booking.cameraName}`,
    `แพ็กเกจ: ${booking.durationCount} ${booking.rentalType === 'hourly' ? 'ชั่วโมง' : 'วัน'}${booking.extraBatteries > 0 ? ` + แบตเสริม ${booking.extraBatteries} ก้อน` : ''}${booking.rentReflex ? ` + เช่า Reflex${(booking.reflexFee ?? 0) === 0 ? ' ฟรี (คืนพร้อมกล้อง)' : ''}` : ''}${booking.freeKeychainGift ? ' + แถมพวงกุญแจสุ่มฟรี' : ''}`,
    `รับกล้อง: ${booking.startIso.replace('T', ' ').slice(0, 16)} น.`,
    `กำหนดคืน: ${booking.endIso.replace('T', ' ').slice(0, 16)} น.`,
    `วิธีรับ-ส่ง: ${getHandoffLabel(booking.handoffMethod)}`,
    shippingTransit
      ? `ไทม์ไลน์ส่งต่างจังหวัด (+${formatTHB(booking.shippingFee ?? 85)}): ร้านส่งให้ ${shippingTransit.shipOutDateKey} (ถึงลูกค้า ${shippingTransit.receiveDateKey}) · ส่งคืน ${shippingTransit.returnShipDateKey} (ของถึงร้าน ${shippingTransit.storeArriveDateKey})`
      : '',
    shippingTransit ? `⚠️ เงื่อนไขส่งคืน: ${PROVINCIAL_RETURN_CUTOFF_RULE}` : '',
    `━━━━━━━━━━━━`,
    `ชื่อผู้เช่า: ${booking.customerName}`,
    `เบอร์โทร: ${booking.phone}`,
    booking.guardianPhone ? `เบอร์ผู้ปกครอง: ${booking.guardianPhone}` : '',
    `IG: ${booking.socialHandle}`,
    booking.facebookHandle ? `Facebook: ${booking.facebookHandle}` : '',
    `━━━━━━━━━━━━`,
    `ยอดโอนรวม (รวมมัดจำ ฿${booking.depositAmount}): ${formatTHB(booking.totalPrice)}`,
    ``,
    `⚠️ ต้องส่งรูปหลักฐาน (บัตรประชาชน, เซลฟี่คู่บัตร, สลิป) ใน LINE @960njzha เท่านั้น`,
  ];
  return lines.filter((line) => line !== undefined && (line === '' || line.trim().length > 0)).join('\n');
}

export function buildLineTicketUrl(
  lineId: string,
  booking: BookingOrder,
  settings: StorePublicSettings,
): string {
  const cleanId = (lineId || '@960njzha').trim();
  const msg = buildLineTicketMessage(booking, settings);
  return `https://line.me/R/oaMessage/${encodeURIComponent(cleanId)}/?${encodeURIComponent(msg)}`;
}

export function buildLineUrlFromMessage(lineId: string, message: string): string {
  const cleanId = (lineId || '@960njzha').trim();
  return `https://line.me/R/oaMessage/${encodeURIComponent(cleanId)}/?${encodeURIComponent(message)}`;
}

export function isCameraLowBattery(cam: CameraItem): boolean {
  return cam.batteriesAvailable <= cam.lowBatteryThreshold;
}

let audioCtx: AudioContext | null = null;
export function playBunnyAlertChime(): void {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    if (!audioCtx) audioCtx = new AudioCtx();
    if (audioCtx.state === 'suspended') {
      void audioCtx.resume();
    }
    const now = audioCtx.currentTime;
    const notes = [659.25, 880];
    notes.forEach((freq, idx) => {
      if (!audioCtx) return;
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + idx * 0.12);
      gain.gain.setValueAtTime(0.08, now + idx * 0.12);
      gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.12 + 0.25);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(now + idx * 0.12);
      osc.stop(now + idx * 0.12 + 0.26);
    });
  } catch {
    // Ignore audio context autoplay blocks
  }
}

export function isQuotaExceededError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err || '')).toLowerCase();
  return (
    msg.includes('quotaexceedederror') ||
    msg.includes('ns_error_dom_quota_reached') ||
    msg.includes('exceeded the quota') ||
    msg.includes('localstorage') ||
    msg.includes('quota limit exceeded') ||
    msg.includes('quota exceeded') ||
    msg.includes('resource-exhausted') ||
    msg.includes('resource_exhausted')
  );
}

export function formatFriendlyError(
  err: unknown,
  fallback = 'เกิดข้อผิดพลาด กรุณาลองใหม่อีกครั้ง',
): string {
  const raw = err instanceof Error ? err.message : String(err || '');
  if (!raw) return fallback;
  if (isQuotaExceededError(raw)) {
    return raw.includes('LocalStorage')
      ? raw
      : 'พื้นที่จัดเก็บในเบราว์เซอร์เต็ม กรุณาสำรองข้อมูล (Export JSON) แล้วลบออเดอร์เก่าที่จบงานแล้วในหน้าแอดมิน';
  }
  let msg = raw;
  let opType = '';
  let pathCol = '';
  if (raw.startsWith('{') && raw.includes('"error"')) {
    try {
      const parsed = JSON.parse(raw) as {
        error?: string;
        operationType?: string;
        path?: string | null;
      };
      if (parsed.error) msg = parsed.error;
      if (parsed.operationType) opType = String(parsed.operationType);
      if (parsed.path) pathCol = String(parsed.path).split('/')[0] || '';
    } catch {
      // Fall through to raw string
    }
  }
  // Never leak any email address in customer-visible error toasts
  msg = msg.replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[email]');
  const lower = msg.toLowerCase();
  const hasExplicitDetail =
    msg.includes('code=') ||
    msg.includes('[write/') ||
    msg.includes('รายละเอียด:');
  if (
    !hasExplicitDetail &&
    (lower.includes('missing or insufficient permissions') ||
      lower.includes('permission-denied') ||
      lower.includes('permission_denied'))
  ) {
    if (pathCol === 'condition_submissions') {
      return 'ไม่พบรหัสตั๋วนี้ในระบบ กรุณากรอกรหัสตั๋วให้ถูกต้อง (เช่น BK_...) แล้วลองใหม่อีกครั้งนะคะ';
    }
    if (pathCol === 'promos') {
      return 'ไม่สามารถตรวจสอบโค้ดส่วนลดได้ในขณะนี้ กรุณาลองใหม่อีกครั้งนะคะ';
    }
    if (pathCol === 'loyalty_passes') {
      return 'ไม่สามารถตรวจสอบแต้มสะสมได้ในขณะนี้ กรุณาตรวจสอบเบอร์โทรแล้วลองใหม่อีกครั้งนะคะ';
    }
    const diagCode = opType || pathCol ? ` [${[opType, pathCol].filter(Boolean).join('/')}]` : '';
    return `ไม่สามารถบันทึกหรือเข้าถึงข้อมูลได้ในขณะนี้${diagCode} — กรุณารีเฟรชหน้าเว็บแล้วลองใหม่อีกครั้ง หากยังไม่ได้กรุณาทัก LINE ร้านเพื่อจองคิวให้ทันทีค่ะ`;
  }
  return msg;
}

export function showToast(
  message: string,
  variant: 'pink' | 'success' | 'error' | 'warning' = 'pink',
  durationMs = 4800,
): void {
  const displayMessage =
    variant === 'error' || (message.startsWith('{') && message.includes('"error"'))
      ? formatFriendlyError(message, message)
      : message;

  let container = document.getElementById('bunny-toast-container');
  if (!container) {
    container = document.createElement('div');
    container.id = 'bunny-toast-container';
    container.className =
      'fixed bottom-4 left-4 right-4 sm:left-auto sm:right-5 sm:bottom-5 z-[100] flex flex-col gap-2 sm:max-w-sm pointer-events-none';
    document.body.appendChild(container);
  }

  const toast = document.createElement('div');
  const borderClass =
    variant === 'success'
      ? 'border-emerald-300 bg-[#F2FBF7] text-emerald-900'
      : variant === 'error'
        ? 'border-rose-300 bg-[#FFF1F3] text-rose-900'
        : variant === 'warning'
          ? 'border-amber-300 bg-[#FFF9ED] text-amber-900'
          : 'border-[#E6B8C8] bg-[#FFF8FA] text-[#5C1A33]';

  toast.className = `pointer-events-auto rounded-xl border px-4 py-3 text-sm font-medium shadow-lg transition-all duration-200 break-words ${borderClass}`;
  toast.textContent = displayMessage;
  container.appendChild(toast);

  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(6px)';
    setTimeout(() => toast.remove(), 220);
  }, Math.max(2000, durationMs));
}
