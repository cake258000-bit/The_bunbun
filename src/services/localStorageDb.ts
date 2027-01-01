import {
  DEFAULT_CAMERAS,
  DEFAULT_PROMOS,
  DEFAULT_RULES_LIST,
  DEFAULT_STORE_SETTINGS,
  STORE_MAP_URL,
} from '../storeConfig';
import {
  DATE_KEY_PATTERN,
  type AdminSecuritySettings,
  type AvailabilitySlot,
  type BookingOrder,
  type BookingUnitPhotos,
  type BunnyBackupBundleV1,
  type CameraItem,
  type LocalStorageUsageStats,
  type MemberKycRecord,
  type MemberProfile,
  type OwnerReport,
  type PromoCode,
  type StorePublicSettings,
} from '../types/pos';
import { isLegacyPlaceholderCameraImage, upgradeLegacyDefaultDailyPackages } from '../ui/helpers';

const INDIVIDUAL_IMG_MIGRATION_KEY = 'bunny_individual_cam_imgs_v2';
const NEW_ARRIVAL_MIGRATION_KEY = 'bunny_new_cams_v5_iphone_rates';
const NEW_ARRIVAL_CAMERA_IDS = [
  'cam_canon_ixy_digital_500',
  'cam_canon_ixus_160_gray',
  'cam_canon_a2300_is_white',
  'cam_iphone_xr_white',
  'cam_iphone_7_rosegold',
] as const;
const REMOVED_CAMERA_IDS = new Set(['cam_canon_ixy_25_is']);
const LEGACY_WRONG_MAP_URL_PART = 'k6BPnhK1JED1MDhF7';

export function sanitizeStoreMapUrl(rawUrl?: string): string {
  const clean = (rawUrl || '').trim();
  if (!clean || clean.includes(LEGACY_WRONG_MAP_URL_PART)) {
    return STORE_MAP_URL;
  }
  return clean;
}

export const LS_KEYS = {
  CAMERAS: 'bunny_pos_cameras_v1',
  SLOTS: 'bunny_pos_slots_v1',
  ORDERS: 'bunny_pos_orders_v1',
  UNIT_PHOTOS: 'bunny_pos_unit_photos_v1',
  MEMBERS: 'bunny_pos_members_v1',
  MEMBER_KYC: 'bunny_pos_member_kyc_v1',
  PROMOS: 'bunny_pos_promos_v1',
  SETTINGS: 'bunny_pos_settings_v1',
  ADMIN_SEC: 'bunny_pos_admin_sec_v1',
  REPORTS: 'bunny_pos_reports_v1',
} as const;

const APPROX_STORAGE_QUOTA_BYTES = 5 * 1024 * 1024; // ~5 MB standard browser quota
const CUTOFF_RULE_MARKER = '15:30';
const CUTOFF_RULE_TEXT =
  'กรณีส่งคืนพัสดุต่างจังหวัด: ต้องส่งพัสดุก่อน 15:30 น. ที่ขนส่งใกล้บ้าน หรือถามรอบพนักงานที่ทันรอบวันนั้น ถ้าไม่ทันควรแจ้งทางร้านทันที';

const memoryFallback = new Map<string, string>();

function canUseLocalStorage(): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return false;
    const probeKey = '__bunny_probe__';
    window.localStorage.setItem(probeKey, '1');
    window.localStorage.removeItem(probeKey);
    return true;
  } catch {
    return false;
  }
}

export function isLocalStorageQuotaError(err: unknown): boolean {
  if (!err) return false;
  if (typeof DOMException !== 'undefined' && err instanceof DOMException) {
    if (
      err.name === 'QuotaExceededError' ||
      err.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
      err.code === 22 ||
      err.code === 1014
    ) {
      return true;
    }
  }
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes('quotaexceedederror') ||
    msg.includes('ns_error_dom_quota_reached') ||
    msg.includes('exceeded the quota') ||
    msg.includes('storage full')
  );
}

function rawGetItem(key: string): string | null {
  if (canUseLocalStorage()) {
    try {
      return window.localStorage.getItem(key);
    } catch {
      return memoryFallback.get(key) ?? null;
    }
  }
  return memoryFallback.get(key) ?? null;
}

function rawSetItem(key: string, value: string): void {
  if (canUseLocalStorage()) {
    try {
      window.localStorage.setItem(key, value);
      return;
    } catch (err) {
      if (isLocalStorageQuotaError(err)) {
        throw new Error(
          'พื้นที่จัดเก็บในเบราว์เซอร์ (LocalStorage) เต็ม กรุณาไปที่หน้าแอดมิน > ตั้งค่าร้าน > กด "สำรองข้อมูล (Export JSON)" แล้วลบออเดอร์ที่จบงานแล้วออกก่อนนะคะ',
        );
      }
      memoryFallback.set(key, value);
      return;
    }
  }
  memoryFallback.set(key, value);
}

function readJson<T>(key: string, fallback: T): T {
  const raw = rawGetItem(key);
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw) as T;
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function writeJson<T>(key: string, data: T): void {
  const serialized = JSON.stringify(data);
  rawSetItem(key, serialized);
}

function cloneDefaultCameras(): CameraItem[] {
  return DEFAULT_CAMERAS.map((c) => ({
    ...c,
    toneImages: c.toneImages ? [...c.toneImages] : [],
    hourlyPackages: c.hourlyPackages ? { ...c.hourlyPackages } : undefined,
    dailyPackages: c.dailyPackages ? { ...c.dailyPackages } : undefined,
  }));
}

function cloneDefaultPromos(): PromoCode[] {
  return DEFAULT_PROMOS.map((p) => ({ ...p }));
}

function cloneDefaultSettings(): StorePublicSettings {
  return { ...DEFAULT_STORE_SETTINGS };
}

function upgradeRulesTextWith1530Notice(rulesText?: string): string {
  const base = (rulesText || '').trim();
  if (!base) return DEFAULT_RULES_LIST.join('\n');
  if (base.includes(CUTOFF_RULE_MARKER)) return base;
  return `${base}\n${CUTOFF_RULE_TEXT}`;
}

export function ensureLocalDbSeeded(): void {
  if (!rawGetItem(LS_KEYS.CAMERAS)) {
    writeJson(LS_KEYS.CAMERAS, cloneDefaultCameras());
  }
  if (!rawGetItem(LS_KEYS.SLOTS)) {
    writeJson(LS_KEYS.SLOTS, [] as AvailabilitySlot[]);
  }
  if (!rawGetItem(LS_KEYS.ORDERS)) {
    writeJson(LS_KEYS.ORDERS, [] as BookingOrder[]);
  }
  if (!rawGetItem(LS_KEYS.MEMBERS)) {
    writeJson(LS_KEYS.MEMBERS, [] as MemberProfile[]);
  }
  if (!rawGetItem(LS_KEYS.PROMOS)) {
    writeJson(LS_KEYS.PROMOS, cloneDefaultPromos());
  }
  if (!rawGetItem(LS_KEYS.SETTINGS)) {
    writeJson(LS_KEYS.SETTINGS, cloneDefaultSettings());
  }
  if (!rawGetItem(LS_KEYS.REPORTS)) {
    writeJson(LS_KEYS.REPORTS, [] as OwnerReport[]);
  }
}

// ============================================================================
// Typed Readers & Writers
// ============================================================================

export function readCamerasDb(): CameraItem[] {
  ensureLocalDbSeeded();
  const list = readJson<unknown>(LS_KEYS.CAMERAS, []);
  if (!Array.isArray(list) || list.length === 0) {
    const defaults = cloneDefaultCameras();
    writeJson(LS_KEYS.CAMERAS, defaults);
    rawSetItem(INDIVIDUAL_IMG_MIGRATION_KEY, '1');
    return defaults;
  }
  const defaultImgMap = new Map(DEFAULT_CAMERAS.map((d) => [d.id, d.imageUrl]));
  const needsIndividualImgMigration = rawGetItem(INDIVIDUAL_IMG_MIGRATION_KEY) !== '1';
  let migrated = false;

  const parsed = list
    .filter((item): item is CameraItem => Boolean(item && typeof item === 'object' && typeof (item as CameraItem).id === 'string'))
    .map((cam) => {
      const upgraded = upgradeLegacyDefaultDailyPackages(cam);
      const indImg = defaultImgMap.get(upgraded.id);
      const isCustomUserPhoto =
        upgraded.imageUrl.startsWith('data:image/') || upgraded.imageUrl.startsWith('https://');
      if (
        indImg &&
        ((needsIndividualImgMigration && isLegacyPlaceholderCameraImage(upgraded.imageUrl)) ||
          (!isCustomUserPhoto && upgraded.imageUrl !== indImg))
      ) {
        migrated = true;
        return { ...upgraded, imageUrl: indImg };
      }
      return upgraded;
    });

  if (rawGetItem(NEW_ARRIVAL_MIGRATION_KEY) !== '1') {
    const existingIds = new Set(parsed.map((c) => c.id));
    for (const newId of NEW_ARRIVAL_CAMERA_IDS) {
      if (!existingIds.has(newId)) {
        const def = DEFAULT_CAMERAS.find((d) => d.id === newId);
        if (def) {
          parsed.push({
            ...def,
            toneImages: def.toneImages ? [...def.toneImages] : [],
            hourlyPackages: def.hourlyPackages ? { ...def.hourlyPackages } : undefined,
            dailyPackages: def.dailyPackages ? { ...def.dailyPackages } : undefined,
          });
          migrated = true;
        }
      }
    }
    for (let i = 0; i < parsed.length; i++) {
      const item = parsed[i];
      if (item.id === 'cam_canon_ixus_115_hs_black' && item.name === 'Canon IXUS 115 HS (ดำ)') {
        const def = DEFAULT_CAMERAS.find((d) => d.id === item.id);
        if (def) {
          parsed[i] = { ...item, name: def.name, description: def.description, specs: def.specs };
          migrated = true;
        }
      } else if (item.id === 'cam_canon_ixus_160_gray' && item.name === 'Canon IXUS 160 (เทาเข้ม)') {
        const def = DEFAULT_CAMERAS.find((d) => d.id === item.id);
        if (def) {
          parsed[i] = { ...item, name: def.name, description: def.description, specs: def.specs };
          migrated = true;
        }
      } else if ((item.id === 'cam_iphone_xr_white' || item.id === 'cam_iphone_7_rosegold') && item.hourlyRate === 67) {
        const def = DEFAULT_CAMERAS.find((d) => d.id === item.id);
        if (def) {
          parsed[i] = {
            ...item,
            hourlyRate: def.hourlyRate,
            dailyRate: def.dailyRate,
            hourlyPackages: def.hourlyPackages ? { ...def.hourlyPackages } : item.hourlyPackages,
            dailyPackages: def.dailyPackages ? { ...def.dailyPackages } : item.dailyPackages,
            toneNote: def.toneNote,
          };
          migrated = true;
        }
      }
    }
    const beforeLen = parsed.length;
    const filtered = parsed.filter((item) => !REMOVED_CAMERA_IDS.has(item.id));
    if (filtered.length !== beforeLen) {
      parsed.length = 0;
      parsed.push(...filtered);
      migrated = true;
    }
    rawSetItem(NEW_ARRIVAL_MIGRATION_KEY, '1');
  }

  if (migrated) {
    writeJson(LS_KEYS.CAMERAS, parsed);
  }
  if (needsIndividualImgMigration) {
    rawSetItem(INDIVIDUAL_IMG_MIGRATION_KEY, '1');
  }
  return parsed;
}

export function writeCamerasDb(cameras: CameraItem[]): void {
  writeJson(LS_KEYS.CAMERAS, cameras);
}

export function readSlotsDb(): AvailabilitySlot[] {
  ensureLocalDbSeeded();
  const list = readJson<unknown>(LS_KEYS.SLOTS, []);
  if (!Array.isArray(list)) return [];
  return list.filter(
    (item): item is AvailabilitySlot =>
      Boolean(item && typeof item === 'object' && typeof (item as AvailabilitySlot).id === 'string'),
  );
}

export function writeSlotsDb(slots: AvailabilitySlot[]): void {
  writeJson(LS_KEYS.SLOTS, slots);
}

export function readOrdersDb(): BookingOrder[] {
  ensureLocalDbSeeded();
  const list = readJson<unknown>(LS_KEYS.ORDERS, []);
  if (!Array.isArray(list)) return [];
  return list.filter(
    (item): item is BookingOrder =>
      Boolean(item && typeof item === 'object' && typeof (item as BookingOrder).id === 'string'),
  );
}

export function writeOrdersDb(orders: BookingOrder[]): void {
  writeJson(LS_KEYS.ORDERS, orders);
}

export function readUnitPhotosDb(): Record<string, BookingUnitPhotos> {
  const raw = readJson<unknown>(LS_KEYS.UNIT_PHOTOS, {});
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return raw as Record<string, BookingUnitPhotos>;
}

export function writeUnitPhotosDb(map: Record<string, BookingUnitPhotos>): void {
  writeJson(LS_KEYS.UNIT_PHOTOS, map);
}

export function readMembersDb(): MemberProfile[] {
  ensureLocalDbSeeded();
  const list = readJson<unknown>(LS_KEYS.MEMBERS, []);
  if (!Array.isArray(list)) return [];
  return list.filter(
    (item): item is MemberProfile =>
      Boolean(item && typeof item === 'object' && typeof (item as MemberProfile).uid === 'string'),
  );
}

export function writeMembersDb(members: MemberProfile[]): void {
  writeJson(LS_KEYS.MEMBERS, members);
}

export function readMemberKycDb(): Record<string, MemberKycRecord> {
  const raw = readJson<unknown>(LS_KEYS.MEMBER_KYC, {});
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return raw as Record<string, MemberKycRecord>;
}

export function writeMemberKycDb(map: Record<string, MemberKycRecord>): void {
  writeJson(LS_KEYS.MEMBER_KYC, map);
}

export function readPromosDb(): PromoCode[] {
  ensureLocalDbSeeded();
  const list = readJson<unknown>(LS_KEYS.PROMOS, []);
  if (!Array.isArray(list)) return cloneDefaultPromos();
  return list.filter(
    (item): item is PromoCode =>
      Boolean(item && typeof item === 'object' && typeof (item as PromoCode).id === 'string'),
  );
}

export function writePromosDb(promos: PromoCode[]): void {
  writeJson(LS_KEYS.PROMOS, promos);
}

export function readSettingsDb(): StorePublicSettings {
  ensureLocalDbSeeded();
  const raw = readJson<Partial<StorePublicSettings> | null>(LS_KEYS.SETTINGS, null);
  const merged: StorePublicSettings = {
    ...DEFAULT_STORE_SETTINGS,
    ...(raw && typeof raw === 'object' ? raw : {}),
  };
  merged.rulesText = upgradeRulesTextWith1530Notice(merged.rulesText);
  merged.openHours = DEFAULT_STORE_SETTINGS.openHours;
  merged.mapUrl = sanitizeStoreMapUrl(merged.mapUrl);
  merged.provincialShippingFee =
    typeof merged.provincialShippingFee === 'number' && merged.provincialShippingFee >= 0
      ? merged.provincialShippingFee
      : 85;
  merged.bookingDepositAmount =
    typeof merged.bookingDepositAmount === 'number' && merged.bookingDepositAmount >= 0
      ? merged.bookingDepositAmount
      : 100;
  return merged;
}

export function writeSettingsDb(settings: StorePublicSettings): void {
  writeJson(LS_KEYS.SETTINGS, settings);
}

export function readAdminSecurityDb(): AdminSecuritySettings | null {
  const raw = readJson<AdminSecuritySettings | null>(LS_KEYS.ADMIN_SEC, null);
  if (!raw || typeof raw !== 'object' || !raw.pinHash || !raw.pinSalt) return null;
  return raw;
}

export function writeAdminSecurityDb(sec: AdminSecuritySettings): void {
  writeJson(LS_KEYS.ADMIN_SEC, sec);
}

export function readReportsDb(): OwnerReport[] {
  ensureLocalDbSeeded();
  const list = readJson<unknown>(LS_KEYS.REPORTS, []);
  if (!Array.isArray(list)) return [];
  return list.filter(
    (item): item is OwnerReport =>
      Boolean(item && typeof item === 'object' && typeof (item as OwnerReport).id === 'string'),
  );
}

export function writeReportsDb(reports: OwnerReport[]): void {
  writeJson(LS_KEYS.REPORTS, reports);
}

export function clearTransientBrowserCaches(): void {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      window.sessionStorage.clear();
    }
  } catch {
    // Ignore sessionStorage restrictions
  }
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      // Remove only legacy/stale non-primary cache entries while keeping core POS DB intact
      const toDelete: string[] = [];
      for (let i = 0; i < window.localStorage.length; i += 1) {
        const k = window.localStorage.key(i);
        if (k && (k.startsWith('bunny_cache_') || k === 'bunny_customer_phone_v1' || k === 'bunny_conn_ok_ts')) {
          toDelete.push(k);
        }
      }
      toDelete.forEach((k) => window.localStorage.removeItem(k));
    }
  } catch {
    // Ignore localStorage restrictions
  }
}

export function getLocalStorageUsageStats(): LocalStorageUsageStats {
  const breakdown: Record<string, number> = {};
  let totalBytes = 0;

  for (const [label, key] of Object.entries(LS_KEYS)) {
    const raw = rawGetItem(key) || '';
    const bytes = new Blob([raw]).size;
    breakdown[label] = bytes;
    totalBytes += bytes;
  }

  return {
    totalBytes,
    quotaBytesEstimate: APPROX_STORAGE_QUOTA_BYTES,
    percentUsed: Math.min(100, Math.round((totalBytes / APPROX_STORAGE_QUOTA_BYTES) * 100)),
    breakdown,
  };
}

// ============================================================================
// Backup (Export JSON) & Validated Restore (Import JSON) with Rollback
// ============================================================================

export function buildFullBackupBundle(): BunnyBackupBundleV1 {
  ensureLocalDbSeeded();
  return {
    app: 'thebunny-cammy-pos',
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    data: {
      cameras: readCamerasDb(),
      slots: readSlotsDb(),
      orders: readOrdersDb(),
      members: readMembersDb(),
      promos: readPromosDb(),
      settings: readSettingsDb(),
      reports: readReportsDb(),
    },
  };
}

function assertRecordArray(val: unknown, fieldName: string): Record<string, unknown>[] {
  if (!Array.isArray(val)) {
    throw new Error(`ข้อมูลไฟล์สำรองไม่ถูกต้อง: "${fieldName}" ต้องเป็นรายการ Array`);
  }
  for (let i = 0; i < val.length; i += 1) {
    if (!val[i] || typeof val[i] !== 'object' || Array.isArray(val[i])) {
      throw new Error(`ข้อมูลไฟล์สำรองเสียหายใน "${fieldName}" ลำดับที่ ${i + 1}`);
    }
  }
  return val as Record<string, unknown>[];
}

export function validateBackupBundle(rawJsonText: string): BunnyBackupBundleV1 {
  if (!rawJsonText || !rawJsonText.trim()) {
    throw new Error('ไฟล์ว่างเปล่า ไม่สามารถนำเข้าได้');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJsonText);
  } catch {
    throw new Error('ไฟล์ไม่ใช่ JSON ที่ถูกต้อง กรุณาเลือกไฟล์ .json ที่ส่งออกจากระบบนี้เท่านั้น');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('โครงสร้างไฟล์สำรองไม่ถูกต้อง');
  }

  const obj = parsed as Partial<BunnyBackupBundleV1>;
  if (obj.app !== 'thebunny-cammy-pos' || obj.schemaVersion !== 1 || !obj.data || typeof obj.data !== 'object') {
    throw new Error('ไฟล์นี้ไม่ใช่ไฟล์สำรองของระบบ thebunny cammy POS (v1)');
  }

  const d = obj.data;
  const camerasRaw = assertRecordArray(d.cameras, 'cameras');
  const slotsRaw = assertRecordArray(d.slots, 'slots');
  const ordersRaw = assertRecordArray(d.orders, 'orders');
  const membersRaw = assertRecordArray(d.members, 'members');
  const promosRaw = assertRecordArray(d.promos, 'promos');
  const reportsRaw = d.reports !== undefined ? assertRecordArray(d.reports, 'reports') : [];

  if (camerasRaw.length === 0) {
    throw new Error('ไฟล์สำรองไม่มีรายการกล้อง (cameras ต้องมีอย่างน้อย 1 รุ่น)');
  }

  for (const c of camerasRaw) {
    if (typeof c.id !== 'string' || !c.id.trim() || typeof c.name !== 'string' || !c.name.trim()) {
      throw new Error('ข้อมูลกล้องในไฟล์สำรองไม่สมบูรณ์ (ขาด id หรือ name)');
    }
    if (!Number.isFinite(Number(c.hourlyRate)) || !Number.isFinite(Number(c.dailyRate))) {
      throw new Error(`ราคาของกล้อง "${String(c.name)}" ในไฟล์สำรองไม่ถูกต้อง`);
    }
  }

  for (const s of slotsRaw) {
    if (
      typeof s.id !== 'string' ||
      typeof s.cameraId !== 'string' ||
      typeof s.startIso !== 'string' ||
      typeof s.endIso !== 'string'
    ) {
      throw new Error('ข้อมูลตารางคิว (slots) ในไฟล์สำรองไม่สมบูรณ์');
    }
    if (typeof s.dateKey === 'string' && !DATE_KEY_PATTERN.test(s.dateKey)) {
      throw new Error(`รูปแบบวันที่ในคิว "${s.id}" ไม่ถูกต้อง`);
    }
  }

  for (const o of ordersRaw) {
    if (
      typeof o.id !== 'string' ||
      typeof o.cameraId !== 'string' ||
      typeof o.customerName !== 'string' ||
      typeof o.phone !== 'string'
    ) {
      throw new Error('ข้อมูลออเดอร์ (orders) ในไฟล์สำรองไม่สมบูรณ์');
    }
  }

  for (const m of membersRaw) {
    if (typeof m.uid !== 'string' || typeof m.displayName !== 'string') {
      throw new Error('ข้อมูลลูกค้าสมาชิก (members) ในไฟล์สำรองไม่สมบูรณ์');
    }
  }

  for (const p of promosRaw) {
    if (typeof p.id !== 'string' || typeof p.code !== 'string') {
      throw new Error('ข้อมูลโค้ดส่วนลด (promos) ในไฟล์สำรองไม่สมบูรณ์');
    }
  }

  if (!d.settings || typeof d.settings !== 'object' || Array.isArray(d.settings)) {
    throw new Error('ข้อมูลตั้งค่าร้าน (settings) ในไฟล์สำรองไม่ถูกต้อง');
  }

  return {
    app: 'thebunny-cammy-pos',
    schemaVersion: 1,
    exportedAt: typeof obj.exportedAt === 'string' ? obj.exportedAt : new Date().toISOString(),
    data: {
      cameras: (camerasRaw as unknown as CameraItem[]).map((c) => upgradeLegacyDefaultDailyPackages(c)),
      slots: slotsRaw as unknown as AvailabilitySlot[],
      orders: ordersRaw as unknown as BookingOrder[],
      members: membersRaw as unknown as MemberProfile[],
      promos: promosRaw as unknown as PromoCode[],
      settings: {
        ...DEFAULT_STORE_SETTINGS,
        ...(d.settings as StorePublicSettings),
        mapUrl: sanitizeStoreMapUrl((d.settings as StorePublicSettings).mapUrl),
        rulesText: upgradeRulesTextWith1530Notice((d.settings as StorePublicSettings).rulesText),
      },
      reports: reportsRaw as unknown as OwnerReport[],
    },
  };
}

export function restoreFullBackupFromJson(rawJsonText: string): {
  camerasCount: number;
  slotsCount: number;
  ordersCount: number;
  membersCount: number;
} {
  const bundle = validateBackupBundle(rawJsonText);

  // Snapshot previous state for atomic rollback if storage quota overflows mid-write
  const prevSnapshot = {
    cameras: rawGetItem(LS_KEYS.CAMERAS),
    slots: rawGetItem(LS_KEYS.SLOTS),
    orders: rawGetItem(LS_KEYS.ORDERS),
    members: rawGetItem(LS_KEYS.MEMBERS),
    promos: rawGetItem(LS_KEYS.PROMOS),
    settings: rawGetItem(LS_KEYS.SETTINGS),
    reports: rawGetItem(LS_KEYS.REPORTS),
  };

  try {
    writeJson(LS_KEYS.CAMERAS, bundle.data.cameras);
    writeJson(LS_KEYS.SLOTS, bundle.data.slots);
    writeJson(LS_KEYS.ORDERS, bundle.data.orders);
    writeJson(LS_KEYS.MEMBERS, bundle.data.members);
    writeJson(LS_KEYS.PROMOS, bundle.data.promos);
    writeJson(LS_KEYS.SETTINGS, bundle.data.settings);
    writeJson(LS_KEYS.REPORTS, bundle.data.reports ?? []);
  } catch (err) {
    // Rollback everything so DB never stays partially restored
    const pairs: [string, string | null][] = [
      [LS_KEYS.CAMERAS, prevSnapshot.cameras],
      [LS_KEYS.SLOTS, prevSnapshot.slots],
      [LS_KEYS.ORDERS, prevSnapshot.orders],
      [LS_KEYS.MEMBERS, prevSnapshot.members],
      [LS_KEYS.PROMOS, prevSnapshot.promos],
      [LS_KEYS.SETTINGS, prevSnapshot.settings],
      [LS_KEYS.REPORTS, prevSnapshot.reports],
    ];
    for (const [key, prevVal] of pairs) {
      try {
        if (prevVal !== null) rawSetItem(key, prevVal);
      } catch {
        // Ignore secondary rollback failure
      }
    }
    throw err;
  }

  return {
    camerasCount: bundle.data.cameras.length,
    slotsCount: bundle.data.slots.length,
    ordersCount: bundle.data.orders.length,
    membersCount: bundle.data.members.length,
  };
}
