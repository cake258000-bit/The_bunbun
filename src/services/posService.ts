import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  orderBy,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type Unsubscribe,
} from 'firebase/firestore';
import {
  activeFirebaseInfo,
  ADMIN_OWNER_EMAIL,
  auth,
  db,
  handleFirestoreError,
  isOptionalFirebaseConfigured,
  OperationType,
  waitForAuthReady,
} from '../firebase/config';
import {
  DEFAULT_CAMERAS,
  DEFAULT_PROMOS,
  DEFAULT_REFLEX_IMAGE_URL,
  DEFAULT_RULES_LIST,
  DEFAULT_STORE_GROUP_CAMERA_IMAGE,
  DEFAULT_STORE_SETTINGS,
  HERO_IMAGE_PATH,
  PICKUP_MAP_IMAGE_PATH,
  POSTER_IMAGE_PATH,
  STORE_MAP_URL,
} from '../storeConfig';
import {
  BLUEPRINT_LIMITS,
  DATE_KEY_PATTERN,
  ID_PATTERN,
  type AdminSecuritySettings,
  type AvailabilitySlot,
  type BookingOrder,
  type BookingStatus,
  type BookingUnitPhotos,
  type BunnyBackupBundleV1,
  type CameraItem,
  type CustomerReceiptTicket,
  type DeliveryStatus,
  type HandoffMethod,
  type LocalStorageUsageStats,
  type LoyaltyPass,
  type MemberKycRecord,
  type MemberProfile,
  type MemberTier,
  type PromoCode,
  type PromoValidationResult,
  type PublicAvailabilitySlot,
  type PublicLoyaltySummary,
  type RentalType,
  type StorePublicSettings,
} from '../types/pos';
import {
  buildLineTicketMessage,
  buildLineUrlFromMessage,
  computeCameraRentalPrice,
  computePromoDiscount,
  computeReflexRentalFee,
  computeReturnDateTime,
  computeShippingTransitDates,
  getBookingNetRentalPrice,
  isLegacyPlaceholderCameraImage,
  qualifiesOver2DaysBonus,
  sanitizePackageMap,
} from '../ui/helpers';
import {
  buildFullBackupBundle,
  clearTransientBrowserCaches,
  ensureLocalDbSeeded,
  getLocalStorageUsageStats,
  readAdminSecurityDb,
  readCamerasDb,
  readMemberKycDb,
  readMembersDb,
  readOrdersDb,
  readPromosDb,
  readSettingsDb,
  readSlotsDb,
  readUnitPhotosDb,
  restoreFullBackupFromJson,
  sanitizeStoreMapUrl,
  writeAdminSecurityDb,
  writeCamerasDb,
  writeMemberKycDb,
  writeMembersDb,
  writeOrdersDb,
  writePromosDb,
  writeSettingsDb,
  writeSlotsDb,
  writeUnitPhotosDb,
} from './localStorageDb';

export {
  DEFAULT_CAMERAS,
  DEFAULT_PROMOS,
  DEFAULT_REFLEX_IMAGE_URL,
  DEFAULT_RULES_LIST,
  DEFAULT_STORE_GROUP_CAMERA_IMAGE,
  DEFAULT_STORE_SETTINGS,
  HERO_IMAGE_PATH,
  PICKUP_MAP_IMAGE_PATH,
  POSTER_IMAGE_PATH,
  STORE_MAP_URL,
};

// Ephemeral in-memory session states (never written to public customer storage)
let adminSessionUnlocked = false;
const activeReceiptTokens = new Map<string, string>(); // bookingId -> one-time token
const activeReceiptPhoneHashes = new Map<string, string>(); // bookingId -> SHA-256 phoneHash

export function isCloudFirestoreEnabled(): boolean {
  return Boolean(db && isOptionalFirebaseConfigured());
}

export function isFirebaseAdminAuthenticated(): boolean {
  const user = auth?.currentUser;
  if (!user || !user.emailVerified || !user.email) return false;
  return user.email.trim().toLowerCase() === ADMIN_OWNER_EMAIL.trim().toLowerCase();
}

export function setAdminSessionUnlocked(unlocked: boolean): void {
  adminSessionUnlocked = Boolean(unlocked);
}

export function isAdminSessionUnlocked(): boolean {
  if (!adminSessionUnlocked) return false;
  if (isCloudFirestoreEnabled()) {
    return isFirebaseAdminAuthenticated();
  }
  return true;
}

function assertAdminUnlocked(): void {
  if (!adminSessionUnlocked) {
    throw new Error('กรุณาปลดล็อกรหัสผ่านแอดมินก่อนเข้าถึงข้อมูล');
  }
  if (isCloudFirestoreEnabled() && !isFirebaseAdminAuthenticated()) {
    throw new Error(`กรุณาเข้าสู่ระบบด้วยบัญชีเจ้าของร้าน (${ADMIN_OWNER_EMAIL}) ก่อนดำเนินการ`);
  }
}

export function clampStr(val: string, maxLen: number): string {
  return String(val || '').trim().slice(0, maxLen);
}

export function sanitizeId(raw: string): string {
  const cleaned = String(raw || '')
    .replace(/[^a-zA-Z0-9_\-]/g, '_')
    .slice(0, BLUEPRINT_LIMITS.idMax);
  return cleaned || `id_${Date.now()}`;
}

export function isValidImageSource(url: string): boolean {
  return (
    url.startsWith('/assets/') ||
    url.startsWith('/src/assets/') ||
    url.startsWith('data:image/') ||
    url.startsWith('https://')
  );
}

export function normalizeThaiPhone(raw: string): string {
  const digits = String(raw || '').replace(/[^0-9]/g, '');
  if (digits.startsWith('66') && digits.length === 11) {
    return `0${digits.slice(2)}`;
  }
  return digits.slice(0, BLUEPRINT_LIMITS.phoneMax);
}

export function clearTransientCachesSafe(): void {
  clearTransientBrowserCaches();
}

function tsToIso(val: unknown): string {
  if (!val) return new Date().toISOString();
  if (typeof val === 'string') return val;
  if (typeof val === 'object' && val !== null && 'toDate' in val && typeof (val as { toDate: () => Date }).toDate === 'function') {
    try {
      return (val as { toDate: () => Date }).toDate().toISOString();
    } catch {
      return new Date().toISOString();
    }
  }
  return new Date().toISOString();
}

function stripUndefined<T extends Record<string, unknown>>(obj: T): T {
  const out = {} as Record<string, unknown>;
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      out[k] = v;
    }
  }
  return out as T;
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export async function sha256Hex(raw: string): Promise<string> {
  const normalized = String(raw || '');
  if (typeof crypto !== 'undefined' && crypto.subtle && typeof TextEncoder !== 'undefined') {
    const encoded = new TextEncoder().encode(normalized);
    const digest = await crypto.subtle.digest('SHA-256', encoded);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + (i << 3);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const part1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const part2 = (h2 >>> 0).toString(16).padStart(8, '0');
  return `${part1}${part2}`.repeat(4).slice(0, 64);
}

const DEFAULT_CAMERA_MAP = new Map(DEFAULT_CAMERAS.map((c) => [c.id, c]));

const LEGACY_PAIR_IMAGE_FALLBACK_ID: Record<string, string> = {
  cam_canon_ixus_115_hs: 'cam_canon_ixus_115_hs_blue',
  cam_canon_ixus_80_is: 'cam_canon_ixus_80_is_pink',
};

function sanitizeRealCameraImages(images?: unknown): string[] {
  if (!Array.isArray(images)) return [];
  return images
    .filter((img): img is string => typeof img === 'string' && img.trim().length > 0)
    .map((img) => clampStr(img, BLUEPRINT_LIMITS.realCameraImageMax))
    .slice(0, BLUEPRINT_LIMITS.realCameraImagesMaxCount);
}

function normalizeCameraFromCloud(raw: Partial<CameraItem> & { id: string }): CameraItem {
  const def =
    DEFAULT_CAMERA_MAP.get(raw.id) ??
    (LEGACY_PAIR_IMAGE_FALLBACK_ID[raw.id]
      ? DEFAULT_CAMERA_MAP.get(LEGACY_PAIR_IMAGE_FALLBACK_ID[raw.id])
      : undefined);
  const rawImg = (raw.imageUrl || '').trim();
  const useCustomImg =
    rawImg.startsWith('data:image/') ||
    rawImg.startsWith('https://') ||
    (def && rawImg === def.imageUrl);
  const resolvedImageUrl = useCustomImg
    ? isLegacyPlaceholderCameraImage(rawImg)
      ? def?.imageUrl || ''
      : rawImg
    : def?.imageUrl || '';

  const totalUnits = Math.max(0, Math.min(500, Math.round(raw.totalUnits ?? def?.totalUnits ?? 1)));
  const availableUnits = Math.max(0, Math.min(totalUnits, Math.round(raw.availableUnits ?? totalUnits)));
  const batteriesTotal = Math.max(0, Math.min(1000, Math.round(raw.batteriesTotal ?? def?.batteriesTotal ?? 2)));
  const batteriesAvailable = Math.max(0, Math.min(batteriesTotal, Math.round(raw.batteriesAvailable ?? batteriesTotal)));

  return {
    id: raw.id,
    name: clampStr(raw.name || def?.name || raw.id, BLUEPRINT_LIMITS.nameMax),
    brand: clampStr(raw.brand || def?.brand || 'Canon', BLUEPRINT_LIMITS.brandMax),
    category: raw.category || def?.category || 'Compact Vlog',
    description: clampStr(raw.description || def?.description || '-', BLUEPRINT_LIMITS.descriptionMax),
    specs: clampStr(raw.specs || def?.specs || '-', BLUEPRINT_LIMITS.specsMax),
    toneNote: clampStr(raw.toneNote ?? def?.toneNote ?? '', BLUEPRINT_LIMITS.toneNoteMax),
    blemishNote: clampStr(raw.blemishNote || '', BLUEPRINT_LIMITS.blemishNoteMax),
    toneImages: Array.isArray(raw.toneImages) ? raw.toneImages.slice(0, BLUEPRINT_LIMITS.toneImagesMaxCount) : [],
    realCameraImages: sanitizeRealCameraImages(raw.realCameraImages),
    imageUrl: resolvedImageUrl,
    hourlyRate: Math.max(1, Math.min(50000, Number(raw.hourlyRate ?? def?.hourlyRate ?? 100))),
    dailyRate: Math.max(1, Math.min(200000, Number(raw.dailyRate ?? def?.dailyRate ?? 270))),
    hourlyPackages: sanitizePackageMap(raw.hourlyPackages) ?? def?.hourlyPackages,
    dailyPackages: sanitizePackageMap(raw.dailyPackages) ?? def?.dailyPackages,
    depositAmount: Math.max(0, Math.min(200000, Number(raw.depositAmount ?? def?.depositAmount ?? 100))),
    totalUnits,
    availableUnits,
    batteriesTotal,
    batteriesAvailable,
    lowBatteryThreshold: Math.max(0, Math.min(100, Math.round(raw.lowBatteryThreshold ?? def?.lowBatteryThreshold ?? 1))),
    isActive: typeof raw.isActive === 'boolean' ? raw.isActive : true,
    updatedAt: tsToIso(raw.updatedAt),
  };
}

function sortCamerasCatalog(list: CameraItem[]): CameraItem[] {
  const orderMap = new Map(DEFAULT_CAMERAS.map((c, idx) => [c.id, idx]));
  return [...list].sort((a, b) => {
    const idxA = orderMap.get(a.id);
    const idxB = orderMap.get(b.id);
    if (idxA !== undefined && idxB !== undefined) return idxA - idxB;
    if (idxA !== undefined) return -1;
    if (idxB !== undefined) return 1;
    return a.name.localeCompare(b.name);
  });
}

function serializeCameraForCloud(cam: CameraItem): Record<string, unknown> {
  const totalUnits = Math.max(0, Math.min(500, Math.round(cam.totalUnits || 0)));
  const availableUnits = Math.max(0, Math.min(totalUnits, Math.round(cam.availableUnits ?? totalUnits)));
  const batteriesTotal = Math.max(0, Math.min(1000, Math.round(cam.batteriesTotal || 0)));
  const batteriesAvailable = Math.max(0, Math.min(batteriesTotal, Math.round(cam.batteriesAvailable ?? batteriesTotal)));
  const cleanImg = clampStr(cam.imageUrl || '', BLUEPRINT_LIMITS.imageUrlMax);
  const toneImages = Array.isArray(cam.toneImages)
    ? cam.toneImages
        .map((img) => clampStr(img, BLUEPRINT_LIMITS.toneImageMax))
        .filter(Boolean)
        .slice(0, BLUEPRINT_LIMITS.toneImagesMaxCount)
    : [];
  const realCameraImages = sanitizeRealCameraImages(cam.realCameraImages);

  const docData: Record<string, unknown> = {
    id: sanitizeId(cam.id),
    name: clampStr(cam.name || 'Camera', BLUEPRINT_LIMITS.nameMax),
    brand: clampStr(cam.brand || 'Canon', BLUEPRINT_LIMITS.brandMax),
    category: cam.category || 'Compact Vlog',
    description: clampStr(cam.description || '-', BLUEPRINT_LIMITS.descriptionMax),
    specs: clampStr(cam.specs || '-', BLUEPRINT_LIMITS.specsMax),
    toneNote: clampStr(cam.toneNote || '', BLUEPRINT_LIMITS.toneNoteMax),
    blemishNote: clampStr(cam.blemishNote || '', BLUEPRINT_LIMITS.blemishNoteMax),
    toneImages,
    realCameraImages,
    imageUrl: cleanImg,
    hourlyRate: Math.max(1, Math.min(50000, Number(cam.hourlyRate || 100))),
    dailyRate: Math.max(1, Math.min(200000, Number(cam.dailyRate || 270))),
    depositAmount: Math.max(0, Math.min(200000, Number(cam.depositAmount ?? 100))),
    totalUnits,
    availableUnits,
    batteriesTotal,
    batteriesAvailable,
    lowBatteryThreshold: Math.max(0, Math.min(100, Math.round(cam.lowBatteryThreshold ?? 1))),
    isActive: typeof cam.isActive === 'boolean' ? cam.isActive : true,
    updatedAt: serverTimestamp(),
  };

  const hp = sanitizePackageMap(cam.hourlyPackages);
  if (hp) docData.hourlyPackages = hp;
  const dp = sanitizePackageMap(cam.dailyPackages);
  if (dp) docData.dailyPackages = dp;

  return docData;
}

function serializeBookingForCloud(
  o: BookingOrder,
  oid: string,
  phoneHash: string,
): Record<string, unknown> {
  const cleanPhone = normalizeThaiPhone(o.phone || '0000000000');
  const safePhone = cleanPhone.length >= 8 ? cleanPhone : '0000000000';
  const docData: Record<string, unknown> = {
    id: oid,
    customerUid: clampStr(o.customerUid || `admin_${oid}`, 128) || `admin_${oid}`,
    customerEmail: clampStr(o.customerEmail || '', BLUEPRINT_LIMITS.emailMax),
    customerName: clampStr(o.customerName || 'ลูกค้าหน้าร้าน', BLUEPRINT_LIMITS.nameMax) || 'ลูกค้าหน้าร้าน',
    phone: safePhone,
    phoneHash,
    customerAddress: clampStr(o.customerAddress || '', BLUEPRINT_LIMITS.customerAddressMax),
    guardianPhone: clampStr(o.guardianPhone || '', BLUEPRINT_LIMITS.phoneMax),
    socialPlatform: o.socialPlatform === 'FB' || o.socialPlatform === 'LINE' ? o.socialPlatform : 'IG',
    socialHandle: clampStr(o.socialHandle || '-', BLUEPRINT_LIMITS.socialHandleMax) || '-',
    facebookHandle: clampStr(o.facebookHandle || '', BLUEPRINT_LIMITS.socialHandleMax),
    lineContacted: Boolean(o.lineContacted),
    cameraId: sanitizeId(o.cameraId),
    cameraName: clampStr(o.cameraName || 'Canon', BLUEPRINT_LIMITS.nameMax) || 'Canon',
    rentalType: o.rentalType === 'hourly' ? 'hourly' : 'daily',
    dateKey: DATE_KEY_PATTERN.test(o.dateKey) ? o.dateKey : new Date().toISOString().slice(0, 10),
    startIso: clampStr(o.startIso || `${new Date().toISOString().slice(0, 10)}T10:00:00`, 40),
    endIso: clampStr(o.endIso || `${new Date().toISOString().slice(0, 10)}T13:00:00`, 40),
    durationCount: Math.max(1, Math.min(BLUEPRINT_LIMITS.durationMax, Math.round(o.durationCount || 1))),
    extraBatteries: Math.max(0, Math.min(BLUEPRINT_LIMITS.extraBatteriesMax, Math.round(o.extraBatteries || 0))),
    rentReflex: Boolean(o.rentReflex),
    reflexFee: Math.max(0, Number(o.reflexFee || 0)),
    freeKeychainGift: Boolean(o.freeKeychainGift),
    isManualOfflineBooking: Boolean(o.isManualOfflineBooking),
    pointsRedeemed: Math.max(0, Math.min(1000, Math.round(o.pointsRedeemed || 0))),
    usedFreeSixth: Boolean(o.usedFreeSixth),
    handoffMethod: o.handoffMethod || 'pending',
    shippingFee: Math.max(0, Number(o.shippingFee || 0)),
    deliveryStatus: o.deliveryStatus || 'preparing',
    rulesAccepted: Boolean(o.rulesAccepted ?? true),
    damageLiabilityAccepted: Boolean(o.damageLiabilityAccepted ?? true),
    socialVerifiedAccepted: Boolean(o.socialVerifiedAccepted ?? true),
    pdpaConsentAccepted: Boolean(o.pdpaConsentAccepted ?? true),
    subtotal: Math.max(0, Number(o.subtotal || 0)),
    discountAmount: Math.max(0, Number(o.discountAmount || 0)),
    totalPrice: Math.max(0, Number(o.totalPrice || 0)),
    depositAmount: Math.max(0, Number(o.depositAmount ?? 100)),
    depositIncludedInTotal: Boolean(o.depositIncludedInTotal ?? true),
    depositPaid: Boolean(o.depositPaid),
    depositStatus: o.depositStatus || 'pending_verify',
    idCardImage: clampStr(o.idCardImage || '', BLUEPRINT_LIMITS.imageDataMax),
    selfieWithIdImage: clampStr(o.selfieWithIdImage || '', BLUEPRINT_LIMITS.imageDataMax),
    paymentSlipImage: clampStr(o.paymentSlipImage || '', BLUEPRINT_LIMITS.imageDataMax),
    status: o.status || 'pending',
    pointsEarned: Math.max(0, Math.min(100000, Math.round(o.pointsEarned || 0))),
    pointsAwarded: Boolean(o.pointsAwarded),
    adminNote: clampStr(o.adminNote || '', BLUEPRINT_LIMITS.adminNoteMax),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  if (o.promoCode) docData.promoCode = clampStr(o.promoCode, BLUEPRINT_LIMITS.promoCodeMax);
  if (o.pickupPhotoUrl && o.pickupPhotoUrl.length >= 20) {
    docData.pickupPhotoUrl = clampStr(o.pickupPhotoUrl, BLUEPRINT_LIMITS.imageDataMax);
  }
  if (o.returnPhotoUrl && o.returnPhotoUrl.length >= 20) {
    docData.returnPhotoUrl = clampStr(o.returnPhotoUrl, BLUEPRINT_LIMITS.imageDataMax);
  }
  if (o.pickupPhotoAt) docData.pickupPhotoAt = clampStr(o.pickupPhotoAt, 40);
  if (o.returnPhotoAt) docData.returnPhotoAt = clampStr(o.returnPhotoAt, 40);
  if (o.depositPaidAt) docData.depositPaidAt = clampStr(o.depositPaidAt, 40);
  if (o.depositRefundedAt) docData.depositRefundedAt = clampStr(o.depositRefundedAt, 40);
  if (o.courierName) docData.courierName = clampStr(o.courierName, BLUEPRINT_LIMITS.courierNameMax);
  if (o.trackingNumber) docData.trackingNumber = clampStr(o.trackingNumber, BLUEPRINT_LIMITS.trackingNumberMax);
  if (o.grabTrackingUrl) docData.grabTrackingUrl = clampStr(o.grabTrackingUrl, BLUEPRINT_LIMITS.grabTrackingUrlMax);
  if (o.receiptToken) docData.receiptToken = clampStr(o.receiptToken, 64);
  return docData;
}

function normalizeStoreSettingsFromCloud(raw: Partial<StorePublicSettings> | null | undefined): StorePublicSettings {
  const merged = {
    ...DEFAULT_STORE_SETTINGS,
    ...(raw || {}),
  };
  return {
    ...merged,
    shopName: clampStr(merged.shopName || 'thebunny cammy', 80),
    lineId: clampStr(merged.lineId || '@960njzha', 40),
    igHandle: clampStr(merged.igHandle || '@thebunny_cammy', 60),
    bankName: clampStr(merged.bankName || '', 80),
    promptPayId: clampStr(merged.promptPayId || '020459334940', 30),
    promptPayName: clampStr(merged.promptPayName || 'นางสาวญาดา ปีจัตุรัส', 100),
    qrImageUrl: clampStr(merged.qrImageUrl || '', BLUEPRINT_LIMITS.imageUrlMax),
    reflexImageUrl: clampStr(merged.reflexImageUrl || '', BLUEPRINT_LIMITS.imageUrlMax),
    storeGroupImageUrl: clampStr(merged.storeGroupImageUrl || '', BLUEPRINT_LIMITS.imageUrlMax),
    pickupMapImageUrl: clampStr(merged.pickupMapImageUrl || '', BLUEPRINT_LIMITS.imageUrlMax),
    pickupLocation: clampStr(merged.pickupLocation || DEFAULT_STORE_SETTINGS.pickupLocation, 200),
    pickupAddress: clampStr(merged.pickupAddress || DEFAULT_STORE_SETTINGS.pickupAddress || '', BLUEPRINT_LIMITS.pickupAddressMax),
    mapUrl: sanitizeStoreMapUrl(merged.mapUrl),
    blueprintNote: clampStr(merged.blueprintNote || '', BLUEPRINT_LIMITS.blueprintNoteMax),
    rulesText: clampStr(merged.rulesText || DEFAULT_RULES_LIST.join('\n'), BLUEPRINT_LIMITS.rulesTextMax),
    openHours: clampStr(merged.openHours || DEFAULT_STORE_SETTINGS.openHours, 100),
    dailyPointsEarned: Math.max(1, Math.round(merged.dailyPointsEarned ?? 1)),
    pointValueThb: Math.max(1, Number(merged.pointValueThb ?? 270)),
    stampsForFreeRental: Math.max(1, Math.round(merged.stampsForFreeRental ?? 5)),
    provincialShippingFee: Math.max(0, Number(merged.provincialShippingFee ?? 85)),
    bookingDepositAmount: Math.max(0, Number(merged.bookingDepositAmount ?? 100)),
    updatedAt: tsToIso(raw?.updatedAt),
  };
}

function serializeStoreSettingsForCloud(settings: StorePublicSettings): Record<string, unknown> {
  const n = normalizeStoreSettingsFromCloud(settings);
  return {
    shopName: clampStr(n.shopName, 80),
    lineId: clampStr(n.lineId, 40),
    igHandle: clampStr(n.igHandle, 60),
    bankName: clampStr(n.bankName || '', 80),
    promptPayId: clampStr(n.promptPayId, 30),
    promptPayName: clampStr(n.promptPayName, 100),
    qrImageUrl: clampStr(n.qrImageUrl || '', BLUEPRINT_LIMITS.imageUrlMax),
    reflexImageUrl: clampStr(n.reflexImageUrl || '', BLUEPRINT_LIMITS.imageUrlMax),
    storeGroupImageUrl: clampStr(n.storeGroupImageUrl || '', BLUEPRINT_LIMITS.imageUrlMax),
    pickupMapImageUrl: clampStr(n.pickupMapImageUrl || '', BLUEPRINT_LIMITS.imageUrlMax),
    pickupLocation: clampStr(n.pickupLocation, 200),
    pickupAddress: clampStr(n.pickupAddress || '', BLUEPRINT_LIMITS.pickupAddressMax),
    mapUrl: clampStr(sanitizeStoreMapUrl(n.mapUrl), 300),
    blueprintNote: clampStr(n.blueprintNote || '', BLUEPRINT_LIMITS.blueprintNoteMax),
    rulesText: clampStr(n.rulesText || DEFAULT_RULES_LIST.join('\n'), BLUEPRINT_LIMITS.rulesTextMax),
    openHours: clampStr(n.openHours, 100),
    dailyPointsEarned: n.dailyPointsEarned ?? 1,
    pointValueThb: n.pointValueThb ?? 270,
    stampsForFreeRental: n.stampsForFreeRental ?? 5,
    provincialShippingFee: n.provincialShippingFee ?? 85,
    bookingDepositAmount: n.bookingDepositAmount ?? 100,
    updatedAt: serverTimestamp(),
  };
}

// ============================================================================
// Image Compression (Hardware-Accelerated Fast Path)
// ============================================================================

function canvasToJpegDataUrlAsync(
  canvas: HTMLCanvasElement,
  quality: number,
): Promise<string> {
  const fallbackToDataUrl = (resolve: (val: string) => void, reject: (err: Error) => void) => {
    try {
      const out = canvas.toDataURL('image/jpeg', quality);
      if (out && out.startsWith('data:image/') && out.length >= 20) {
        resolve(out);
      } else {
        reject(new Error('ไม่สามารถแปลงรูปภาพได้ กรุณาลองเลือกไฟล์ JPG หรือ PNG ใหม่ค่ะ'));
      }
    } catch (err) {
      reject(err instanceof Error ? err : new Error('ไม่สามารถแปลงรูปภาพได้'));
    }
  };

  return new Promise((resolve, reject) => {
    if (typeof canvas.toBlob === 'function') {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        fallbackToDataUrl(resolve, reject);
      }, 4000);

      try {
        canvas.toBlob(
          (blob) => {
            if (settled) return;
            if (!blob) {
              settled = true;
              clearTimeout(timer);
              fallbackToDataUrl(resolve, reject);
              return;
            }
            const reader = new FileReader();
            reader.onload = () => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              if (typeof reader.result === 'string' && reader.result.startsWith('data:image/')) {
                resolve(reader.result);
              } else {
                fallbackToDataUrl(resolve, reject);
              }
            };
            reader.onerror = () => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              fallbackToDataUrl(resolve, reject);
            };
            reader.readAsDataURL(blob);
          },
          'image/jpeg',
          quality,
        );
      } catch {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          fallbackToDataUrl(resolve, reject);
        }
      }
      return;
    }
    fallbackToDataUrl(resolve, reject);
  });
}

function loadImageFromSrc(src: string, timeoutMs: number): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('ใช้เวลาอ่านไฟล์รูปนานเกินไป'));
    }, timeoutMs);
    img.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error('ไม่สามารถอ่านไฟล์รูปภาพได้'));
    };
    img.onload = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if ((img.naturalWidth || img.width) <= 0 || (img.naturalHeight || img.height) <= 0) {
        reject(new Error('ขนาดรูปภาพไม่ถูกต้อง'));
        return;
      }
      resolve(img);
    };
    img.src = src;
  });
}

function readFileAsDataUrl(file: File, timeoutMs = 8000): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        reader.abort();
      } catch {
        // Ignore abort errors
      }
      reject(new Error('ใช้เวลาอ่านไฟล์รูปนานเกินไป'));
    }, timeoutMs);
    reader.onload = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (typeof reader.result === 'string' && reader.result.length > 0) {
        resolve(reader.result);
      } else {
        reject(new Error('ไม่สามารถอ่านข้อมูลรูปภาพได้'));
      }
    };
    reader.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error('ไม่สามารถอ่านไฟล์รูปภาพได้'));
    };
    reader.readAsDataURL(file);
  });
}

async function loadImageElement(file: File, timeoutMs = 12000): Promise<HTMLImageElement> {
  const perAttemptMs = Math.max(4000, Math.round(timeoutMs * 0.6));
  // Attempt 1: object URL (fast, low memory)
  if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    let objectUrl = '';
    try {
      objectUrl = URL.createObjectURL(file);
      const img = await loadImageFromSrc(objectUrl, perAttemptMs);
      return img;
    } catch {
      // Fall through to FileReader fallback for LINE / Instagram / Android WebViews
    } finally {
      if (objectUrl) {
        try {
          URL.revokeObjectURL(objectUrl);
        } catch {
          // Ignore revoke errors
        }
      }
    }
  }

  // Attempt 2: FileReader data URL fallback (works on WebViews that block blob: image decoding)
  try {
    const dataUrl = await readFileAsDataUrl(file, perAttemptMs);
    return await loadImageFromSrc(dataUrl, perAttemptMs);
  } catch {
    const isHeic =
      /heic|heif/i.test(file.type || '') || /\.(heic|heif)$/i.test(file.name || '');
    throw new Error(
      isHeic
        ? 'มือถือส่งไฟล์รูป HEIC ซึ่งเบราว์เซอร์นี้อ่านตรงๆ ไม่ได้ กรุณาแคปหน้าจอรูปภาพ (Screenshot) แล้วแนบใหม่ค่ะ'
        : 'ไม่สามารถอ่านไฟล์รูปภาพนี้ได้ กรุณาแคปหน้าจอรูปแล้วเลือกใหม่อีกครั้งค่ะ',
    );
  }
}

async function createImageBitmapWithTimeout(
  file: File,
  resizeWidth: number,
  timeoutMs = 4000,
): Promise<ImageBitmap> {
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const bitmapPromise = createImageBitmap(file, {
    resizeWidth,
    resizeQuality: 'medium',
  });
  try {
    const bitmap = await Promise.race([
      bitmapPromise,
      new Promise<ImageBitmap>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error('createImageBitmap timeout'));
        }, timeoutMs);
      }),
    ]);
    if (bitmap.width <= 0 || bitmap.height <= 0) {
      try {
        bitmap.close();
      } catch {
        // Ignore close errors
      }
      throw new Error('createImageBitmap returned empty dimensions');
    }
    return bitmap;
  } catch (err) {
    if (timedOut) {
      void bitmapPromise
        .then((lateBitmap) => {
          try {
            lateBitmap.close();
          } catch {
            // Ignore late close errors
          }
        })
        .catch(() => {});
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function compressImageToDataUrl(
  file: File,
  maxDim = 420,
  quality = 0.44,
  maxDataUrlLen = 68000,
  stampText?: string,
): Promise<string> {
  let bitmap: ImageBitmap | null = null;
  let source: CanvasImageSource;
  let srcWidth = 0;
  let srcHeight = 0;

  if (typeof createImageBitmap === 'function') {
    try {
      const preTarget = Math.max(maxDim, 480);
      bitmap = await createImageBitmapWithTimeout(file, preTarget, 4000);
      source = bitmap;
      srcWidth = bitmap.width;
      srcHeight = bitmap.height;
    } catch {
      bitmap = null;
      const img = await loadImageElement(file);
      source = img;
      srcWidth = img.naturalWidth || img.width;
      srcHeight = img.naturalHeight || img.height;
    }
  } else {
    const img = await loadImageElement(file);
    source = img;
    srcWidth = img.naturalWidth || img.width;
    srcHeight = img.naturalHeight || img.height;
  }

  if (srcWidth <= 0 || srcHeight <= 0) {
    try {
      bitmap?.close();
    } catch {
      // Ignore bitmap close errors
    }
    throw new Error('ไม่สามารถอ่านขนาดรูปภาพได้ กรุณาแคปหน้าจอรูปแล้วเลือกใหม่อีกครั้งค่ะ');
  }

  try {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('เบราว์เซอร์ไม่รองรับการบีบอัดรูปภาพ');
    }

    let dim = maxDim;
    let q = quality;

    for (let attempt = 0; attempt < 6; attempt += 1) {
      let width = srcWidth;
      let height = srcHeight;
      if (width > dim || height > dim) {
        if (width >= height) {
          height = Math.max(1, Math.round((height * dim) / width));
          width = dim;
        } else {
          width = Math.max(1, Math.round((width * dim) / height));
          height = dim;
        }
      }
      canvas.width = Math.max(1, width);
      canvas.height = Math.max(1, height);
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(source, 0, 0, canvas.width, canvas.height);

      if (stampText && stampText.trim()) {
        const fontSize = Math.max(11, Math.min(18, Math.round(canvas.width * 0.032)));
        ctx.font = `600 ${fontSize}px sans-serif`;
        const text = stampText.trim();
        const metrics = ctx.measureText(text);
        const padX = Math.round(fontSize * 0.65);
        const padY = Math.round(fontSize * 0.42);
        const boxW = Math.min(canvas.width - 12, Math.ceil(metrics.width) + padX * 2);
        const boxH = fontSize + padY * 2;
        const boxX = Math.max(6, canvas.width - boxW - 8);
        const boxY = Math.max(6, canvas.height - boxH - 8);
        ctx.fillStyle = 'rgba(20, 14, 18, 0.80)';
        ctx.fillRect(boxX, boxY, boxW, boxH);
        ctx.fillStyle = '#FFFFFF';
        ctx.textBaseline = 'middle';
        ctx.fillText(text, boxX + padX, boxY + boxH / 2, boxW - padX * 2);
      }

      const out = await canvasToJpegDataUrlAsync(canvas, q);
      if (!out || !out.startsWith('data:image/') || out.length < 20) {
        throw new Error('ไฟล์รูปภาพไม่สมบูรณ์ กรุณาแคปหน้าจอรูปภาพแล้วแนบใหม่อีกครั้งค่ะ');
      }
      if (out.length <= maxDataUrlLen) {
        return out;
      }
      if (attempt === 5) {
        const safeCap = maxDataUrlLen <= 100000 ? 200000 : BLUEPRINT_LIMITS.imageDataMax;
        if (out.length <= safeCap) {
          return out;
        }
        throw new Error('ไฟล์รูปภาพมีขนาดใหญ่เกินไป กรุณาแคปหน้าจอรูปภาพแล้วแนบใหม่อีกครั้งค่ะ');
      }
      dim = Math.max(180, Math.round(dim * 0.72));
      q = Math.max(0.2, q - 0.08);
    }

    throw new Error('ไม่สามารถย่อขนาดรูปภาพได้');
  } finally {
    try {
      bitmap?.close();
    } catch {
      // Ignore bitmap close errors
    }
  }
}

export async function compressConditionPhotoWithTimestamp(
  file: File,
  kind: 'pickup' | 'return',
  maxDim = 560,
  quality = 0.48,
  maxDataUrlLen = 90000,
): Promise<{ dataUrl: string; capturedAtIso: string }> {
  const now = new Date();
  const capturedAtIso = now.toISOString();
  const dd = String(now.getDate()).padStart(2, '0');
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const beYear = now.getFullYear() + 543;
  const hh = String(now.getHours()).padStart(2, '0');
  const min = String(now.getMinutes()).padStart(2, '0');
  const kindLabel = kind === 'pickup' ? 'ก่อนใช้' : 'หลังใช้';
  const stampText = `${kindLabel} · ${dd}/${mm}/${beYear} ${hh}:${min}`;
  const dataUrl = await compressImageToDataUrl(file, maxDim, quality, maxDataUrlLen, stampText);
  return { dataUrl, capturedAtIso };
}

export async function compressAdminUnitPhotoWithTimestamp(
  file: File,
  maxDim = 540,
  quality = 0.48,
  maxDataUrlLen = 85000,
): Promise<{ dataUrl: string; capturedAtIso: string }> {
  const now = new Date();
  const capturedAtIso = now.toISOString();
  const dd = String(now.getDate()).padStart(2, '0');
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const beYear = now.getFullYear() + 543;
  const hh = String(now.getHours()).padStart(2, '0');
  const min = String(now.getMinutes()).padStart(2, '0');
  const stampText = `รูปกล้องจริง · ${dd}/${mm}/${beYear} ${hh}:${min}`;
  const dataUrl = await compressImageToDataUrl(file, maxDim, quality, maxDataUrlLen, stampText);
  return { dataUrl, capturedAtIso };
}

// ============================================================================
// Crypto / Salted PIN Utilities (Firestore Admin Security + Local Mirror)
// ============================================================================

function randomSaltHex(byteLen = 16): string {
  const bytes = new Uint8Array(byteLen);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < byteLen; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function hashPinSalted(pin: string, salt: string): Promise<string> {
  const payload = `${salt}:${pin}:thebunny-cammy-pos-v1`;
  if (typeof crypto !== 'undefined' && crypto.subtle && typeof TextEncoder !== 'undefined') {
    const encoded = new TextEncoder().encode(payload);
    const digest = await crypto.subtle.digest('SHA-256', encoded);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < payload.length; i += 1) {
    const ch = payload.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + (i << 3);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `fb_${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

export async function hasAdminPinConfigured(): Promise<boolean> {
  await waitForAuthReady();
  if (db && isFirebaseAdminAuthenticated()) {
    try {
      const snap = await getDoc(doc(db, 'settings', 'admin_security'));
      if (snap.exists()) {
        const data = snap.data() as Partial<AdminSecuritySettings>;
        if (data?.pinHash) return true;
      }
      return false;
    } catch (err) {
      handleFirestoreError(err, OperationType.GET, 'settings/admin_security');
    }
  }
  if (isCloudFirestoreEnabled()) {
    return false;
  }
  return Boolean(readAdminSecurityDb()?.pinHash);
}

export async function getAdminSecuritySettings(): Promise<AdminSecuritySettings | null> {
  await waitForAuthReady();
  if (db && isFirebaseAdminAuthenticated()) {
    try {
      const snap = await getDoc(doc(db, 'settings', 'admin_security'));
      if (!snap.exists()) return null;
      const d = snap.data() as AdminSecuritySettings;
      return { ...d, updatedAt: tsToIso(d.updatedAt) };
    } catch (err) {
      handleFirestoreError(err, OperationType.GET, 'settings/admin_security');
    }
  }
  if (isCloudFirestoreEnabled()) {
    return null;
  }
  return readAdminSecurityDb();
}

export async function setAdminPin(pin: string, ownerEmail = ADMIN_OWNER_EMAIL): Promise<void> {
  const cleanPin = pin.trim();
  if (cleanPin.length < 4 || cleanPin.length > 32) {
    throw new Error('รหัสผ่านแอดมินต้องมีความยาว 4–32 ตัวอักษร');
  }
  const pinSalt = randomSaltHex(16);
  const pinHash = await hashPinSalted(cleanPin, pinSalt);
  const resolvedEmail = clampStr(ownerEmail || ADMIN_OWNER_EMAIL, BLUEPRINT_LIMITS.emailMax);

  if (db) {
    if (!isFirebaseAdminAuthenticated()) {
      throw new Error(`กรุณาเข้าสู่ระบบด้วยบัญชีเจ้าของร้าน (${ADMIN_OWNER_EMAIL}) ก่อนตั้งรหัส PIN`);
    }
    try {
      await setDoc(doc(db, 'settings', 'admin_security'), {
        pinSalt,
        pinHash,
        ownerEmail: ADMIN_OWNER_EMAIL,
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'settings/admin_security');
    }
  }

  writeAdminSecurityDb({
    pinSalt,
    pinHash,
    ownerEmail: resolvedEmail,
    updatedAt: new Date().toISOString(),
  });
}

export async function verifyAdminPin(pin: string): Promise<boolean> {
  const sec = await getAdminSecuritySettings();
  if (!sec || !sec.pinSalt || !sec.pinHash) return false;
  const candidateHash = await hashPinSalted(pin.trim(), sec.pinSalt);
  return candidateHash === sec.pinHash;
}

// ============================================================================
// Privacy-Preserving Public Readers & Real-Time Listeners
// ============================================================================

function filterPublicSlots(slots: AvailabilitySlot[]): PublicAvailabilitySlot[] {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - 14);
  const cutoffMs = cutoff.getTime();

  return slots
    .filter((s) => {
      if (s.status === 'cancelled' || s.status === 'completed') return false;
      if (s.status === 'active') return true;
      const endMs = new Date(s.endIso).getTime();
      return Number.isNaN(endMs) || endMs >= cutoffMs;
    })
    .map((s) => ({
      id: s.id,
      cameraId: s.cameraId,
      rentalType: s.rentalType,
      dateKey: s.dateKey,
      startIso: s.startIso,
      endIso: s.endIso,
      status: s.status,
    }));
}

export async function fetchCamerasOnce(): Promise<{ cameras: CameraItem[]; seeded: boolean }> {
  if (db) {
    try {
      const snap = await getDocs(query(collection(db, 'cameras'), limit(60)));
      if (snap.empty) {
        return { cameras: DEFAULT_CAMERAS, seeded: false };
      }
      const list = sortCamerasCatalog(
        snap.docs.map((d) => normalizeCameraFromCloud({ ...(d.data() as CameraItem), id: d.id })),
      );
      return { cameras: list, seeded: true };
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'cameras');
    }
  }
  ensureLocalDbSeeded();
  return { cameras: readCamerasDb(), seeded: true };
}

export function subscribePublicCameras(
  onData: (res: { cameras: CameraItem[]; seeded: boolean }) => void,
  onError?: (err: unknown) => void,
): Unsubscribe {
  if (!db) {
    ensureLocalDbSeeded();
    onData({ cameras: readCamerasDb(), seeded: true });
    return () => {};
  }
  const q = query(collection(db, 'cameras'), limit(60));
  return onSnapshot(
    q,
    (snap) => {
      if (snap.empty) {
        onData({ cameras: DEFAULT_CAMERAS, seeded: false });
        return;
      }
      const list = sortCamerasCatalog(
        snap.docs.map((d) => normalizeCameraFromCloud({ ...(d.data() as CameraItem), id: d.id })),
      );
      onData({ cameras: list, seeded: true });
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, 'cameras');
      } catch (wrapped) {
        onError?.(wrapped);
      }
    },
  );
}

export async function fetchPublicAvailabilitySlots(): Promise<PublicAvailabilitySlot[]> {
  if (db) {
    try {
      const snap = await getDocs(
        query(collection(db, 'availability'), orderBy('createdAt', 'desc'), limit(250)),
      );
      const slots = snap.docs.map((d) => {
        const data = d.data() as AvailabilitySlot;
        return { ...data, id: d.id, createdAt: tsToIso(data.createdAt) };
      });
      return filterPublicSlots(slots);
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'availability');
    }
  }
  ensureLocalDbSeeded();
  return filterPublicSlots(readSlotsDb());
}

export function subscribePublicAvailabilitySlots(
  onData: (slots: PublicAvailabilitySlot[], rawSlots: AvailabilitySlot[]) => void,
  onError?: (err: unknown) => void,
): Unsubscribe {
  if (!db) {
    ensureLocalDbSeeded();
    const raw = readSlotsDb();
    onData(filterPublicSlots(raw), raw);
    return () => {};
  }
  const q = query(collection(db, 'availability'), orderBy('createdAt', 'desc'), limit(250));
  return onSnapshot(
    q,
    (snap) => {
      const raw = snap.docs.map((d) => {
        const data = d.data() as AvailabilitySlot;
        return { ...data, id: d.id, createdAt: tsToIso(data.createdAt) };
      });
      onData(filterPublicSlots(raw), raw);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, 'availability');
      } catch (wrapped) {
        onError?.(wrapped);
      }
    },
  );
}

export async function fetchStoreSettingsOnce(): Promise<StorePublicSettings> {
  if (db) {
    try {
      const snap = await getDoc(doc(db, 'settings', 'store_public'));
      if (!snap.exists()) return DEFAULT_STORE_SETTINGS;
      return normalizeStoreSettingsFromCloud(snap.data() as Partial<StorePublicSettings>);
    } catch (err) {
      handleFirestoreError(err, OperationType.GET, 'settings/store_public');
    }
  }
  ensureLocalDbSeeded();
  return readSettingsDb();
}

export function subscribePublicSettings(
  onData: (settings: StorePublicSettings) => void,
  onError?: (err: unknown) => void,
): Unsubscribe {
  if (!db) {
    ensureLocalDbSeeded();
    onData(readSettingsDb());
    return () => {};
  }
  return onSnapshot(
    doc(db, 'settings', 'store_public'),
    (snap) => {
      if (!snap.exists()) {
        onData(DEFAULT_STORE_SETTINGS);
        return;
      }
      onData(normalizeStoreSettingsFromCloud(snap.data() as Partial<StorePublicSettings>));
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.GET, 'settings/store_public');
      } catch (wrapped) {
        onError?.(wrapped);
      }
    },
  );
}

export async function validatePromoCodePublic(rawCode: string): Promise<PromoValidationResult> {
  const cleanCode = clampStr(rawCode.toUpperCase(), BLUEPRINT_LIMITS.promoCodeMax);
  if (!cleanCode) {
    return { valid: false, code: '', discountAmount: 0 };
  }
  if (db) {
    const promoDocId = sanitizeId(`promo_${cleanCode.toLowerCase()}`);
    try {
      const snap = await getDoc(doc(db, 'promos', promoDocId));
      if (!snap.exists()) {
        return { valid: false, code: cleanCode, discountAmount: 0 };
      }
      const matched = snap.data() as PromoCode;
      if (!matched.isActive) {
        return { valid: false, code: cleanCode, discountAmount: 0 };
      }
      return {
        valid: true,
        code: matched.code,
        discountType: matched.discountType || 'fixed',
        discountAmount: matched.discountAmount,
        label: matched.label || '',
      };
    } catch (err) {
      handleFirestoreError(err, OperationType.GET, `promos/${promoDocId}`);
    }
  }
  const promos = readPromosDb();
  const matched = promos.find((p) => p.isActive && p.code.toUpperCase() === cleanCode);
  if (!matched) {
    return { valid: false, code: cleanCode, discountAmount: 0 };
  }
  return {
    valid: true,
    code: matched.code,
    discountType: matched.discountType || 'fixed',
    discountAmount: matched.discountAmount,
    label: matched.label || '',
  };
}

export async function lookupLoyaltyPublicByPhone(rawPhone: string): Promise<PublicLoyaltySummary> {
  const cleanPhone = normalizeThaiPhone(rawPhone);
  if (cleanPhone.length < BLUEPRINT_LIMITS.phoneMin) {
    return {
      found: false,
      points: 0,
      stamps: 0,
      totalOrders: 0,
      tier: 'Bunny Member',
      kycVerified: false,
    };
  }
  if (db) {
    const phoneHash = await sha256Hex(cleanPhone);
    try {
      const snap = await getDoc(doc(db, 'loyalty_passes', phoneHash));
      if (!snap.exists()) {
        return {
          found: false,
          points: 0,
          stamps: 0,
          totalOrders: 0,
          tier: 'Bunny Member',
          kycVerified: false,
        };
      }
      const found = snap.data() as LoyaltyPass;
      return {
        found: true,
        points: Math.max(0, found.points || 0),
        stamps: Math.max(0, found.stamps || 0),
        totalOrders: Math.max(0, found.totalOrders || 0),
        tier: found.tier || 'Bunny Member',
        kycVerified: Boolean(found.kycVerified),
      };
    } catch (err) {
      handleFirestoreError(err, OperationType.GET, `loyalty_passes/${phoneHash}`);
    }
  }
  const members = readMembersDb();
  const found = members.find((m) => normalizeThaiPhone(m.phone || '') === cleanPhone);
  const kycMap = readMemberKycDb();
  const phoneHash = await sha256Hex(cleanPhone);
  const hasLocalKyc = Boolean(kycMap[phoneHash]?.idCardImage && kycMap[phoneHash]?.selfieWithIdImage);
  if (!found) {
    return {
      found: hasLocalKyc,
      points: 0,
      stamps: 0,
      totalOrders: 0,
      tier: 'Bunny Member',
      kycVerified: hasLocalKyc,
    };
  }
  return {
    found: true,
    points: Math.max(0, found.points || 0),
    stamps: Math.max(0, found.stamps || 0),
    totalOrders: Math.max(0, found.totalOrders || 0),
    tier: found.tier || 'Bunny Member',
    kycVerified: Boolean(found.kycVerified || hasLocalKyc),
  };
}

// ============================================================================
// Schedule Overlap / Double-Booking Protection
// ============================================================================

function findCameraByIdOrThrow(cameraId: string, cameras: CameraItem[]): CameraItem {
  const cam = cameras.find((c) => c.id === cameraId);
  if (!cam) {
    throw new Error('ไม่พบรุ่นกล้องที่เลือกในระบบ');
  }
  return cam;
}

export function assertNoSlotOverlap(params: {
  cameraId: string;
  startIso: string;
  endIso: string;
  slots: AvailabilitySlot[];
  cameras: CameraItem[];
  excludeSlotIds?: string[];
  excludeBookingId?: string;
  allowInactiveCamera?: boolean;
}): void {
  const cam = findCameraByIdOrThrow(params.cameraId, params.cameras);
  if (!params.allowInactiveCamera && (!cam.isActive || cam.totalUnits <= 0)) {
    throw new Error(`กล้อง ${cam.name} ปิดรับจองชั่วคราวหรือไม่มีเครื่องพร้อมปล่อยเช่า`);
  }

  const reqStart = new Date(params.startIso).getTime();
  const reqEnd = new Date(params.endIso).getTime();
  if (Number.isNaN(reqStart) || Number.isNaN(reqEnd) || reqEnd <= reqStart) {
    throw new Error('ช่วงวัน-เวลารับและคืนกล้องไม่ถูกต้อง กรุณาตรวจสอบอีกครั้ง');
  }

  const excludedSlots = new Set(params.excludeSlotIds || []);
  let overlappingCount = 0;

  for (const s of params.slots) {
    if (s.cameraId !== params.cameraId) continue;
    if (s.status === 'cancelled' || s.status === 'completed') continue;
    if (excludedSlots.has(s.id)) continue;
    if (params.excludeBookingId && s.bookingId === params.excludeBookingId) continue;

    const sStart = new Date(s.startIso).getTime();
    const sEnd = new Date(s.endIso).getTime();
    if (Number.isNaN(sStart) || Number.isNaN(sEnd)) continue;

    if (s.status === 'active' && sStart < reqEnd) {
      overlappingCount += 1;
      continue;
    }

    if (sStart < reqEnd && sEnd > reqStart) {
      overlappingCount += 1;
    }
  }

  if (!params.allowInactiveCamera && overlappingCount >= cam.totalUnits) {
    throw new Error(
      `ช่วงวันและเวลาที่เลือก (${params.startIso.slice(0, 10)} ${params.startIso.slice(11, 16)}–${params.endIso.slice(11, 16)}) ของรุ่น ${cam.name} คิวเต็มหรือซ้อนกับคิวอื่นแล้ว ไม่สามารถจองซ้ำได้ค่ะ`,
    );
  }
  if (params.allowInactiveCamera && cam.totalUnits > 0 && overlappingCount >= cam.totalUnits) {
    throw new Error(
      `ช่วงวันและเวลาที่เลือก (${params.startIso.slice(0, 10)} ${params.startIso.slice(11, 16)}–${params.endIso.slice(11, 16)}) ของรุ่น ${cam.name} มีคิวซ้อนกันเต็มแล้ว กรุณาเลือกเวลาอื่นหรือแก้ไขคิวเดิมค่ะ`,
    );
  }
}

// ============================================================================
// Tier & Loyalty Helpers
// ============================================================================

function computeMemberTier(totalSpent: number): MemberTier {
  if (totalSpent >= 5000) return 'Black Studio';
  if (totalSpent >= 1500) return 'Pink VIP';
  return 'Bunny Member';
}

function buildSanitizedReceiptTicket(
  order: BookingOrder,
  receiptToken: string,
  settings: StorePublicSettings,
  realCameraImages?: string[],
  createdSlot?: PublicAvailabilitySlot,
): CustomerReceiptTicket {
  const lineMsg = buildLineTicketMessage(order, settings);
  return {
    id: order.id,
    receiptToken,
    cameraId: order.cameraId,
    cameraName: order.cameraName,
    rentalType: order.rentalType,
    dateKey: order.dateKey,
    startIso: order.startIso,
    endIso: order.endIso,
    durationCount: order.durationCount,
    extraBatteries: order.extraBatteries,
    rentReflex: Boolean(order.rentReflex),
    reflexFee: order.reflexFee ?? 0,
    freeKeychainGift: Boolean(order.freeKeychainGift),
    handoffMethod: order.handoffMethod || 'pending',
    shippingFee: order.shippingFee ?? 0,
    subtotal: order.subtotal,
    discountAmount: order.discountAmount,
    totalPrice: order.totalPrice,
    depositAmount: order.depositAmount,
    depositIncludedInTotal: Boolean(order.depositIncludedInTotal),
    status: order.status,
    realCameraImages: sanitizeRealCameraImages(realCameraImages),
    adminUnitPhotoUrls: sanitizeRealCameraImages(order.unitPhotoUrls),
    adminUnitPhotoCapturedAt: order.unitPhotoCapturedAt,
    pickupPhotoUrl: order.pickupPhotoUrl,
    pickupPhotoAt: order.pickupPhotoAt,
    returnPhotoUrl: order.returnPhotoUrl,
    returnPhotoAt: order.returnPhotoAt,
    lineTicketMessage: lineMsg,
    lineTicketUrl: buildLineUrlFromMessage(settings.lineId, lineMsg),
    createdAtIso: tsToIso(order.createdAt),
    ...(createdSlot ? { createdSlot } : {}),
  };
}

/**
 * Normalize customer-entered Ticket ID (#BK_... or bk_...) to exact Firestore document ID.
 */
export function normalizePublicTicketId(rawBookingId: string): string {
  return String(rawBookingId || '')
    .trim()
    .replace(/^#/, '')
    .toLowerCase();
}

function normalizeBookingUnitPhotos(
  raw: Partial<BookingUnitPhotos>,
  docId: string,
): BookingUnitPhotos | null {
  const photoUrls = sanitizeRealCameraImages(raw.photoUrls);
  return {
    id: docId,
    bookingId: raw.bookingId || docId,
    cameraId: raw.cameraId || '',
    cameraName: raw.cameraName || 'กล้องดิจิตอล',
    photoUrls,
    capturedAtIso: typeof raw.capturedAtIso === 'string' ? raw.capturedAtIso : '',
    updatedAt: tsToIso(raw.updatedAt),
  };
}

/**
 * Fetch admin-attached real camera photos by exact Ticket ID (non-PII single-doc get).
 */
export async function fetchBookingUnitPhotosPublic(
  rawBookingId: string,
): Promise<BookingUnitPhotos | null> {
  const cleanId = normalizePublicTicketId(rawBookingId);
  if (!cleanId || !ID_PATTERN.test(cleanId)) {
    throw new Error('กรุณากรอกรหัสตั๋วให้ถูกต้อง (เช่น BK_...)');
  }
  if (db) {
    try {
      const snap = await getDoc(doc(db, 'booking_unit_photos', cleanId));
      if (!snap.exists()) return null;
      return normalizeBookingUnitPhotos(snap.data() as Partial<BookingUnitPhotos>, snap.id);
    } catch (err) {
      handleFirestoreError(err, OperationType.GET, `booking_unit_photos/${cleanId}`);
    }
  }
  const map = readUnitPhotosDb();
  return map[cleanId] || null;
}

/**
 * Real-time single-doc listener for admin-attached real camera photos right after booking.
 */
export function subscribeBookingUnitPhotosPublic(
  rawBookingId: string,
  onData: (data: BookingUnitPhotos | null) => void,
  onError?: (err: unknown) => void,
): Unsubscribe {
  const cleanId = normalizePublicTicketId(rawBookingId);
  if (!cleanId || !ID_PATTERN.test(cleanId)) {
    onData(null);
    return () => {};
  }
  if (db) {
    return onSnapshot(
      doc(db, 'booking_unit_photos', cleanId),
      (snap) => {
        if (!snap.exists()) {
          onData(null);
          return;
        }
        onData(normalizeBookingUnitPhotos(snap.data() as Partial<BookingUnitPhotos>, snap.id));
      },
      (err) => {
        onError?.(err);
      },
    );
  }
  const map = readUnitPhotosDb();
  onData(map[cleanId] || null);
  return () => {};
}

// ============================================================================
// Customer Booking & Write-Only Condition Photo Submission
// ============================================================================

export interface CreateBookingInput {
  cameraId: string;
  customerName: string;
  phone: string;
  guardianPhone: string;
  customerAddress: string;
  socialHandle: string;
  facebookHandle: string;
  rentalType: RentalType;
  dateKey: string;
  startHour: number;
  startMinute?: number;
  durationCount: number;
  extraBatteries: number;
  rentReflex?: boolean;
  handoffMethod: HandoffMethod;
  pointsToRedeem: number;
  useFreeSixth?: boolean;
  promoCode?: string;
  lineContacted: boolean;
  socialVerifiedAccepted: boolean;
  damageLiabilityAccepted: boolean;
  rulesAccepted: boolean;
  pdpaConsentAccepted: boolean;
  idCardImage: string;
  selfieWithIdImage: string;
  reuseSavedKyc?: boolean;
  paymentSlipImage: string;
}

export interface BookingErrorDetails {
  step: string;
  code: string;
  rawMessage: string;
  imageSummary: string;
  projectId: string;
  databaseId: string;
  extra?: string;
}

export class BookingDiagnosticError extends Error {
  readonly step: string;
  readonly code: string;
  readonly rawMessage: string;
  readonly imageSummary: string;
  readonly projectId: string;
  readonly databaseId: string;
  readonly extra?: string;

  constructor(details: BookingErrorDetails) {
    super(
      `[${details.step}] code=${details.code} | message=${details.rawMessage} | projectId=${details.projectId} | databaseId=${details.databaseId} | images=${details.imageSummary}${details.extra ? ` | extra=${details.extra}` : ''}`,
    );
    this.name = 'BookingDiagnosticError';
    this.step = details.step;
    this.code = details.code;
    this.rawMessage = details.rawMessage;
    this.imageSummary = details.imageSummary;
    this.projectId = details.projectId;
    this.databaseId = details.databaseId;
    this.extra = details.extra;
  }
}

export class BookingApiFallbackError extends Error {
  readonly status: number;
  readonly reason: string;
  readonly bookingId: string;
  readonly lineId: string;

  constructor(params: { status: number; reason: string; bookingId: string; lineId?: string }) {
    super(params.reason);
    this.name = 'BookingApiFallbackError';
    this.status = params.status;
    this.reason = params.reason;
    this.bookingId = params.bookingId;
    this.lineId = params.lineId || '@960njzha';
  }
}

async function getAdminAuthHeaders(): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  const currentUser = auth?.currentUser;
  if (currentUser && typeof currentUser.getIdToken === 'function') {
    try {
      const token = await currentUser.getIdToken();
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
    } catch {
      // Leave Authorization unset if token retrieval fails
    }
  }
  return headers;
}

async function fetchJsonApi<T>(
  url: string,
  init: RequestInit,
  timeoutMs = 15000,
): Promise<
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; reason: string; unavailable: boolean }
> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetch(url, {
      ...init,
      signal: controller?.signal,
    });
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    const isJson = ct.includes('application/json');
    if (!isJson) {
      return {
        ok: false,
        status: res.status,
        reason:
          res.status === 404
            ? 'API /api/bookings ยังไม่ได้เปิดใช้งาน (404)'
            : `API /api/bookings ตอบกลับไม่ใช่ JSON (HTTP ${res.status})`,
        unavailable: true,
      };
    }
    const payload = (await res.json()) as unknown;
    if (!res.ok) {
      const msg =
        payload && typeof payload === 'object' && 'error' in payload
          ? String((payload as { error?: unknown }).error || '').trim()
          : payload && typeof payload === 'object' && 'message' in payload
            ? String((payload as { message?: unknown }).message || '').trim()
            : '';
      return {
        ok: false,
        status: res.status,
        reason: msg || `HTTP ${res.status}`,
        unavailable: res.status === 404 || res.status === 405 || res.status === 501 || res.status >= 502,
      };
    }
    return { ok: true, status: res.status, data: payload as T };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    return {
      ok: false,
      status: 0,
      reason: isAbort
        ? `เชื่อมต่อ /api/bookings เกินเวลา (${Math.round(timeoutMs / 1000)} วินาที)`
        : err instanceof Error
          ? err.message
          : String(err),
      unavailable: true,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function formatBytesSummary(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export function getBookingImageSizesSummary(
  idCardImage: string,
  selfieWithIdImage: string,
  paymentSlipImage: string,
  reuseSavedKyc = false,
): {
  idBytes: number;
  selfieBytes: number;
  slipBytes: number;
  totalBytes: number;
  summary: string;
} {
  const idBytes = reuseSavedKyc ? 0 : (idCardImage || '').length;
  const selfieBytes = reuseSavedKyc ? 0 : (selfieWithIdImage || '').length;
  const slipBytes = (paymentSlipImage || '').length;
  const totalBytes = idBytes + selfieBytes + slipBytes;
  const idLabel = reuseSavedKyc ? 'ใช้KYCเดิม' : formatBytesSummary(idBytes);
  const selfieLabel = reuseSavedKyc ? 'ใช้KYCเดิม' : formatBytesSummary(selfieBytes);
  const slipLabel = formatBytesSummary(slipBytes);
  const summary = `รวม ${formatBytesSummary(totalBytes)} (บัตร: ${idLabel} / คู่บัตร: ${selfieLabel} / สลิป: ${slipLabel})`;
  return { idBytes, selfieBytes, slipBytes, totalBytes, summary };
}

function extractRawErrorCodeAndMessage(err: unknown): { code: string; message: string } {
  if (err instanceof BookingDiagnosticError) {
    return { code: err.code, message: err.rawMessage };
  }
  if (err && typeof err === 'object') {
    const rawCode =
      'code' in err && (err as { code?: unknown }).code != null
        ? String((err as { code?: unknown }).code).trim()
        : '';
    const code = rawCode || (err instanceof Error ? err.name || 'Error' : 'unknown');
    const message =
      err instanceof Error
        ? (err.message || err.name || String(err)).trim()
        : String(err).trim();
    return { code, message: message || '(empty error message)' };
  }
  return {
    code: 'unknown',
    message: String(err ?? '(unknown error)').trim() || '(empty error message)',
  };
}

export async function createBookingOrder(
  input: CreateBookingInput,
  onProgress?: (label: string) => void,
): Promise<CustomerReceiptTicket> {
  const projectId = activeFirebaseInfo.projectId || '(empty)';
  const databaseId = activeFirebaseInfo.firestoreDatabaseId || '(default)';
  let imgSummary = getBookingImageSizesSummary(
    input.idCardImage,
    input.selfieWithIdImage,
    input.paymentSlipImage,
    Boolean(input.reuseSavedKyc),
  ).summary;

  const STEP1 = 'Step 1: ตรวจสอบข้อมูล/รูป 3 ช่อง';
  const STEP2 = 'Step 2: บีบอัด/เตรียมไฟล์รูปและเช็กคิว';
  const STEP3 = 'Step 3: เขียนข้อมูลลง Firestore';

  const makeDiag = (step: string, code: string, rawMessage: string, extra?: string) =>
    new BookingDiagnosticError({
      step,
      code,
      rawMessage,
      imageSummary: imgSummary,
      projectId,
      databaseId,
      extra,
    });

  // ── Step 1: Validate inputs & 3-photo requirements ──
  onProgress?.('Step 1/3 ตรวจสอบข้อมูล...');
  let cleanPhone = '';
  let cleanGuardian = '';
  let hasValidIdPair = false;
  try {
    if (!DATE_KEY_PATTERN.test(input.dateKey)) {
      throw makeDiag(STEP1, 'invalid-date', `รูปแบบวันที่เช่าไม่ถูกต้อง (${input.dateKey || '-'})`);
    }
    cleanPhone = normalizeThaiPhone(input.phone);
    cleanGuardian = normalizeThaiPhone(input.guardianPhone);
    if (cleanPhone.length < BLUEPRINT_LIMITS.phoneMin) {
      throw makeDiag(STEP1, 'invalid-phone', `กรุณากรอกเบอร์โทรผู้เช่าให้ถูกต้อง (8 หลักขึ้นไป, ปัจจุบัน ${cleanPhone.length} หลัก)`);
    }
    if (cleanGuardian.length < BLUEPRINT_LIMITS.phoneMin) {
      throw makeDiag(STEP1, 'invalid-guardian-phone', `กรุณากรอกเบอร์ผู้ปกครองให้ถูกต้อง (8 หลักขึ้นไป, ปัจจุบัน ${cleanGuardian.length} หลัก)`);
    }
    if (!input.customerName.trim()) {
      throw makeDiag(STEP1, 'missing-name', 'กรุณากรอกชื่อ-นามสกุลผู้เช่า');
    }
    if (!input.socialHandle.trim() || !input.facebookHandle.trim()) {
      throw makeDiag(STEP1, 'missing-social', 'กรุณากรอกชื่อบัญชี IG และ Facebook จริง');
    }
    if (!input.damageLiabilityAccepted || !input.rulesAccepted || !input.pdpaConsentAccepted || !input.socialVerifiedAccepted) {
      throw makeDiag(STEP1, 'missing-consent', 'กรุณายอมรับเงื่อนไขการเช่า ความรับผิดชอบความเสียหาย และนโยบาย PDPA ให้ครบถ้วน');
    }
    const hasValidSlip = Boolean(input.paymentSlipImage && input.paymentSlipImage.length >= 20);
    hasValidIdPair = Boolean(
      input.idCardImage &&
        input.idCardImage.length >= 20 &&
        input.selfieWithIdImage &&
        input.selfieWithIdImage.length >= 20,
    );
    if (!hasValidSlip) {
      throw makeDiag(STEP1, 'missing-slip', 'กรุณาแนบสลิปโอนเงินให้ครบถ้วนก่อนกดยืนยันคิวค่ะ');
    }
    if (!input.reuseSavedKyc && !hasValidIdPair) {
      throw makeDiag(STEP1, 'missing-id-photos', 'กรุณาแนบรูปบัตรประชาชนและรูปเซลฟี่คู่บัตรให้ครบถ้วนค่ะ');
    }
  } catch (err) {
    if (err instanceof BookingDiagnosticError) throw err;
    const raw = extractRawErrorCodeAndMessage(err);
    throw makeDiag(STEP1, raw.code, raw.message);
  }

  const safeRawDuration = Number.isFinite(Number(input.durationCount)) ? Number(input.durationCount) : 1;
  const safeRawBat = Number.isFinite(Number(input.extraBatteries)) ? Number(input.extraBatteries) : 0;
  const durationCount = Math.max(1, Math.min(BLUEPRINT_LIMITS.durationMax, Math.round(safeRawDuration)));
  const extraBatteries = Math.max(0, Math.min(BLUEPRINT_LIMITS.extraBatteriesMax, Math.round(safeRawBat)));

  const dt = computeReturnDateTime(
    input.dateKey,
    input.startHour,
    input.rentalType,
    durationCount,
    input.startMinute ?? 0,
  );
  const isShipping = input.handoffMethod === 'shipping';
  const transit = isShipping ? computeShippingTransitDates(input.dateKey, dt.returnDateKey) : null;
  const queueStartIso = transit ? transit.queueStartIso : dt.startIso;
  const queueEndIso = transit ? transit.queueEndIso : dt.endIso;

  let phoneHash = '';
  try {
    phoneHash = await sha256Hex(cleanPhone);
  } catch (err) {
    const raw = extractRawErrorCodeAndMessage(err);
    throw makeDiag(STEP2, raw.code, `สร้าง phoneHash ไม่สำเร็จ: ${raw.message}`);
  }

  if (db) {
    // ── Step 2: Pre-flight Firestore reads & image size/format preparation ──
    onProgress?.('Step 2/3 เตรียมรูปและเช็กคิว...');
    const timeoutMsg =
      'การเชื่อมต่ออินเทอร์เน็ตช้าหรือขาดหาย กรุณาตรวจสอบสัญญาณแล้วกดยืนยันใหม่อีกครั้งค่ะ';
    const needsLoyaltyCheck = Boolean(
      (input.pointsToRedeem || 0) > 0 || input.useFreeSixth || input.reuseSavedKyc,
    );
    const hasPromoCode = Boolean(input.promoCode && input.promoCode.trim());

    const [camResult, slotResult, settingsResult, lpResult, promoResult] = await Promise.allSettled([
      withTimeout(getDoc(doc(db, 'cameras', input.cameraId)), 15000, timeoutMsg),
      withTimeout(
        getDocs(
          query(collection(db, 'availability'), where('cameraId', '==', input.cameraId), limit(300)),
        ),
        15000,
        timeoutMsg,
      ),
      withTimeout(fetchStoreSettingsOnce(), 12000, timeoutMsg),
      needsLoyaltyCheck
        ? withTimeout(getDoc(doc(db, 'loyalty_passes', phoneHash)), 12000, timeoutMsg)
        : Promise.resolve(null),
      hasPromoCode
        ? withTimeout(validatePromoCodePublic(input.promoCode!), 10000, 'promo timeout')
        : Promise.resolve(null),
    ]);

    let cam: CameraItem;
    let rawCamActive = true;
    if (camResult.status === 'rejected') {
      const raw = extractRawErrorCodeAndMessage(camResult.reason);
      if (raw.code.toLowerCase().includes('permission') || raw.message.toLowerCase().includes('permission')) {
        throw new BookingApiFallbackError({
          status: 403,
          reason: 'ระบบคิวออนไลน์ไม่พร้อมใช้งานชั่วคราว กรุณาส่งสรุปคิวทาง LINE @960njzha ค่ะ',
          bookingId: `bk_${Date.now().toString(36)}`,
          lineId: '@960njzha',
        });
      }
      throw makeDiag(`${STEP2} (อ่าน cameras/${input.cameraId})`, raw.code, raw.message);
    }
    const camSnap = camResult.value;
    if (!camSnap.exists()) {
      throw makeDiag(
        `${STEP2} (อ่าน cameras/${input.cameraId})`,
        'not-found',
        'รุ่นกล้องนี้อาจถูกลบหรือปิดให้บริการแล้ว กรุณารีเฟรชหน้าเว็บเพื่อเลือกรุ่นอื่นนะคะ',
      );
    }
    const rawCamData = camSnap.data() as Partial<CameraItem>;
    rawCamActive = rawCamData.isActive === true;
    cam = normalizeCameraFromCloud({ ...(rawCamData as CameraItem), id: camSnap.id });

    if (!rawCamActive || !cam.isActive || cam.totalUnits <= 0) {
      throw makeDiag(
        STEP2,
        'camera-inactive',
        `กล้อง ${cam.name} ปิดรับคิวชั่วคราว (isActive=${String(rawCamActive)}, totalUnits=${cam.totalUnits})`,
      );
    }

    if (extraBatteries > Math.max(0, cam.batteriesAvailable - 1)) {
      throw makeDiag(STEP2, 'invalid-batteries', 'แบตเตอรี่เสริมไม่เพียงพอสำหรับจำนวนที่เลือก');
    }

    if (slotResult.status === 'rejected') {
      const raw = extractRawErrorCodeAndMessage(slotResult.reason);
      if (raw.code.toLowerCase().includes('permission') || raw.message.toLowerCase().includes('permission')) {
        throw new BookingApiFallbackError({
          status: 403,
          reason: 'ระบบคิวออนไลน์ไม่พร้อมใช้งานชั่วคราว กรุณาส่งสรุปคิวทาง LINE @960njzha ค่ะ',
          bookingId: `bk_${Date.now().toString(36)}`,
          lineId: '@960njzha',
        });
      }
      throw makeDiag(`${STEP2} (อ่าน availability)`, raw.code, raw.message);
    }
    const camSlots: AvailabilitySlot[] = slotResult.value.docs.map((d) => {
      const s = d.data() as AvailabilitySlot;
      return { ...s, id: d.id, createdAt: tsToIso(s.createdAt) };
    });

    try {
      assertNoSlotOverlap({
        cameraId: cam.id,
        startIso: queueStartIso,
        endIso: queueEndIso,
        slots: camSlots,
        cameras: [cam],
      });
    } catch (err) {
      const raw = extractRawErrorCodeAndMessage(err);
      throw makeDiag(`${STEP2} (ตรวจคิวชน)`, 'slot-overlap', raw.message);
    }

    const settings =
      settingsResult.status === 'fulfilled' ? settingsResult.value : DEFAULT_STORE_SETTINGS;

    let loyaltyPass: LoyaltyPass | null = null;
    if (needsLoyaltyCheck) {
      if (lpResult.status === 'fulfilled') {
        const lpSnap = lpResult.value;
        if (lpSnap && lpSnap.exists()) {
          loyaltyPass = lpSnap.data() as LoyaltyPass;
        }
      }
    }
    const canReuseSavedKyc = Boolean(input.reuseSavedKyc && loyaltyPass?.kycVerified === true);

    const baseRentalPrice = Math.max(0, Number(computeCameraRentalPrice(cam, input.rentalType, durationCount)) || 0);
    const batteryFee = extraBatteries * 50;
    const over2DaysBonus = qualifiesOver2DaysBonus(input.rentalType, durationCount);
    const rentReflex = over2DaysBonus || Boolean(input.rentReflex);
    const reflexFee = Math.max(0, Number(computeReflexRentalFee(rentReflex, input.rentalType, durationCount)) || 0);
    const freeKeychainGift = over2DaysBonus;
    const shippingFee = isShipping ? Math.max(0, Number(settings.provincialShippingFee ?? 85) || 0) : 0;
    const rentalSubtotal = Math.max(0, baseRentalPrice + batteryFee + reflexFee + shippingFee);

    const stampsRequired = Math.max(1, Math.round(Number(settings.stampsForFreeRental ?? 5) || 5));
    const canUseFreeSixth = Boolean(
      input.useFreeSixth &&
        loyaltyPass &&
        (loyaltyPass.stamps || 0) >= stampsRequired &&
        input.rentalType === 'daily' &&
        durationCount === 1,
    );
    const freeSixthDiscount = canUseFreeSixth ? baseRentalPrice : 0;

    const pointValueThb = Math.max(1, Number(settings.pointValueThb ?? 270) || 270);
    const availablePoints = loyaltyPass ? Math.max(0, Math.round(loyaltyPass.points || 0)) : 0;
    const requestedPts = Math.max(0, Math.min(availablePoints, 1000, Math.round(input.pointsToRedeem || 0)));
    const remainingAfterSixth = Math.max(0, rentalSubtotal - freeSixthDiscount);
    const maxUsablePts = Math.min(requestedPts, 1000, Math.floor(remainingAfterSixth / pointValueThb));
    const pointsDiscount = maxUsablePts * pointValueThb;

    let promoDiscount = 0;
    let appliedPromoCode = '';
    if (hasPromoCode && promoResult.status === 'fulfilled' && promoResult.value?.valid) {
      const promoCheck = promoResult.value;
      const rem = Math.max(0, rentalSubtotal - freeSixthDiscount - pointsDiscount);
      promoDiscount = computePromoDiscount(
        {
          id: `promo_${promoCheck.code.toLowerCase()}`,
          code: promoCheck.code,
          discountType: promoCheck.discountType,
          discountAmount: promoCheck.discountAmount,
          label: promoCheck.label,
          isActive: true,
        },
        rem,
      );
      appliedPromoCode = promoCheck.code;
    }

    const totalDiscount = Math.max(0, Math.min(rentalSubtotal, freeSixthDiscount + pointsDiscount + promoDiscount));
    const depositAmount = Math.max(0, Number(cam.depositAmount ?? settings.bookingDepositAmount ?? 100) || 0);
    const totalPrice = Math.max(0, rentalSubtotal - totalDiscount) + depositAmount;

    const kycReusedFlag = Boolean(canReuseSavedKyc && !hasValidIdPair);
    if (!kycReusedFlag && !hasValidIdPair) {
      throw makeDiag(
        STEP1,
        'kyc-not-verified',
        'ไม่พบสถานะยืนยันบัตรเดิมของเบอร์นี้ กรุณาแนบรูปบัตรประชาชนและรูปคู่บัตรอีกครั้งนะคะ',
      );
    }
    const rawIdCard = kycReusedFlag ? '' : String(input.idCardImage || '').trim();
    const rawSelfie = kycReusedFlag ? '' : String(input.selfieWithIdImage || '').trim();
    const rawSlip = String(input.paymentSlipImage || '').trim();
    const preparedImgs = getBookingImageSizesSummary(rawIdCard, rawSelfie, rawSlip, kycReusedFlag);
    imgSummary = preparedImgs.summary;

    const perFieldMax = Math.min(340000, BLUEPRINT_LIMITS.imageDataMax);
    if (rawIdCard.length > perFieldMax) {
      throw makeDiag(
        STEP2,
        'image-too-large',
        `รูปบัตรประชาชนมีขนาดใหญ่เกินกำหนด (${formatBytesSummary(rawIdCard.length)} > ${formatBytesSummary(perFieldMax)})`,
      );
    }
    if (rawSelfie.length > perFieldMax) {
      throw makeDiag(
        STEP2,
        'image-too-large',
        `รูปเซลฟี่คู่บัตรมีขนาดใหญ่เกินกำหนด (${formatBytesSummary(rawSelfie.length)} > ${formatBytesSummary(perFieldMax)})`,
      );
    }
    if (rawSlip.length > perFieldMax) {
      throw makeDiag(
        STEP2,
        'image-too-large',
        `รูปสลิปโอนเงินมีขนาดใหญ่เกินกำหนด (${formatBytesSummary(rawSlip.length)} > ${formatBytesSummary(perFieldMax)})`,
      );
    }
    const cleanIdCard = rawIdCard;
    const cleanSelfie = rawSelfie;
    const cleanSlip = rawSlip;
    const totalCharsPreCheck = cleanIdCard.length + cleanSelfie.length + cleanSlip.length;
    if (totalCharsPreCheck > 750000) {
      throw makeDiag(
        STEP2,
        'image-total-too-large',
        `ขนาดไฟล์รูปภาพรวมกันใหญ่เกินกำหนด (${formatBytesSummary(totalCharsPreCheck)} > 732.4 KB)`,
      );
    }

    const bookingId = `bk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const slotId = `slot_${bookingId}`;
    const receiptToken = randomSaltHex(16);
    const nowIso = new Date().toISOString();
    const pointsEarned =
      input.rentalType === 'daily'
        ? Math.min(100000, Math.round(Math.max(1, Number(settings.dailyPointsEarned ?? 1) || 1)))
        : 0;
    const customerUid = `guest_${phoneHash.slice(0, 20)}`;

    const safeCamName =
      clampStr(cam.name || '', BLUEPRINT_LIMITS.nameMax) ||
      clampStr(cam.id || '', BLUEPRINT_LIMITS.nameMax) ||
      'Camera';

    const safeSocialHandle = clampStr(input.socialHandle, BLUEPRINT_LIMITS.socialHandleMax);
    const safeFacebookHandle = clampStr(input.facebookHandle, BLUEPRINT_LIMITS.socialHandleMax);
    const safeCustomerName = clampStr(input.customerName, BLUEPRINT_LIMITS.nameMax);
    const safePointsRedeemed = Number.isFinite(maxUsablePts)
      ? Math.max(0, Math.min(1000, Math.round(maxUsablePts)))
      : 0;
    const safePointsEarned = Number.isFinite(pointsEarned)
      ? Math.max(0, Math.min(100000, Math.round(pointsEarned)))
      : 0;

    const firestoreBookingDoc = stripUndefined({
      id: bookingId,
      customerUid,
      customerEmail: '',
      customerName: safeCustomerName,
      phone: cleanPhone,
      phoneHash,
      customerAddress: clampStr(input.customerAddress || '', BLUEPRINT_LIMITS.customerAddressMax),
      guardianPhone: cleanGuardian,
      socialPlatform: 'IG' as const,
      socialHandle: safeSocialHandle,
      facebookHandle: safeFacebookHandle,
      lineContacted: Boolean(input.lineContacted),
      cameraId: cam.id,
      cameraName: safeCamName,
      rentalType: input.rentalType,
      dateKey: input.dateKey,
      startIso: dt.startIso,
      endIso: dt.endIso,
      durationCount: Math.max(1, Math.min(BLUEPRINT_LIMITS.durationMax, Math.round(durationCount))),
      extraBatteries: Math.max(0, Math.min(BLUEPRINT_LIMITS.extraBatteriesMax, Math.round(extraBatteries))),
      rentReflex,
      reflexFee: Number.isFinite(reflexFee) ? Math.max(0, reflexFee) : 0,
      freeKeychainGift: freeKeychainGift ? true : undefined,
      pointsRedeemed: safePointsRedeemed,
      promoCode: appliedPromoCode ? clampStr(appliedPromoCode, BLUEPRINT_LIMITS.promoCodeMax) : undefined,
      usedFreeSixth: canUseFreeSixth ? true : undefined,
      handoffMethod: input.handoffMethod,
      shippingFee: Number.isFinite(shippingFee) ? Math.max(0, shippingFee) : 0,
      deliveryStatus: 'preparing' as const,
      rulesAccepted: true,
      damageLiabilityAccepted: true,
      socialVerifiedAccepted: true,
      pdpaConsentAccepted: true,
      subtotal: Number.isFinite(rentalSubtotal) ? Math.max(0, rentalSubtotal) : 0,
      discountAmount: Number.isFinite(totalDiscount) ? Math.max(0, totalDiscount) : 0,
      totalPrice: Number.isFinite(totalPrice) ? Math.max(0, totalPrice) : 0,
      depositAmount: Number.isFinite(depositAmount) ? Math.max(0, depositAmount) : 0,
      depositIncludedInTotal: true,
      depositPaid: false,
      depositStatus: 'pending_verify' as const,
      idCardImage: cleanIdCard,
      selfieWithIdImage: cleanSelfie,
      kycReused: kycReusedFlag ? true : undefined,
      paymentSlipImage: cleanSlip,
      receiptToken,
      status: 'pending' as const,
      pointsEarned: safePointsEarned,
      pointsAwarded: false,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    const apiBookingPayload = stripUndefined({
      ...firestoreBookingDoc,
      freeKeychainGift,
      usedFreeSixth: Boolean(canUseFreeSixth),
      kycReused: kycReusedFlag,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const apiSlotPayload = {
      id: slotId,
      cameraId: cam.id,
      cameraName: safeCamName,
      bookingId,
      rentalType: input.rentalType,
      dateKey: input.dateKey,
      startIso: queueStartIso,
      endIso: queueEndIso,
      status: 'reserved' as const,
      customerUid,
      createdAt: nowIso,
    };

    // ── Step 3: Submit booking via POST /api/bookings (no direct Firestore addDoc/setDoc from client) ──
    onProgress?.('Step 3/3 กำลังส่งคิวไปที่ /api/bookings...');
    const apiRes = await fetchJsonApi<{
      ok?: boolean;
      id?: string;
      booking?: Partial<BookingOrder>;
      ticket?: CustomerReceiptTicket;
      createdSlot?: PublicAvailabilitySlot;
    }>(
      '/api/bookings',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          booking: apiBookingPayload,
          slot: apiSlotPayload,
        }),
      },
      20000,
    );

    if (!apiRes.ok) {
      throw new BookingApiFallbackError({
        status: apiRes.status,
        reason: apiRes.reason,
        bookingId,
        lineId: settings.lineId || '@960njzha',
      });
    }

    if (apiRes.data?.ticket && apiRes.data.ticket.id) {
      const returnedTicket = apiRes.data.ticket;
      activeReceiptTokens.set(returnedTicket.id, returnedTicket.receiptToken || receiptToken);
      activeReceiptPhoneHashes.set(returnedTicket.id, phoneHash);
      return returnedTicket;
    }

    const serverBooking = apiRes.data?.booking;
    const finalBookingId = serverBooking?.id || apiRes.data?.id || bookingId;
    const finalReceiptToken = serverBooking?.receiptToken || receiptToken;
    const orderForTicket: BookingOrder = {
      ...(apiBookingPayload as unknown as BookingOrder),
      ...(serverBooking || {}),
      id: finalBookingId,
      receiptToken: finalReceiptToken,
      freeKeychainGift,
      usedFreeSixth: Boolean(canUseFreeSixth),
      kycReused: kycReusedFlag,
      createdAt: serverBooking?.createdAt || nowIso,
      updatedAt: serverBooking?.updatedAt || nowIso,
    };

    const createdPublicSlot: PublicAvailabilitySlot = apiRes.data?.createdSlot || {
      id: slotId,
      cameraId: cam.id,
      rentalType: input.rentalType,
      dateKey: input.dateKey,
      startIso: queueStartIso,
      endIso: queueEndIso,
      status: 'reserved',
    };

    activeReceiptTokens.set(finalBookingId, finalReceiptToken);
    activeReceiptPhoneHashes.set(finalBookingId, phoneHash);
    return buildSanitizedReceiptTicket(orderForTicket, finalReceiptToken, settings, cam.realCameraImages, createdPublicSlot);
  }

  // Offline LocalStorage fallback when Firebase is unconfigured
  ensureLocalDbSeeded();
  const cameras = readCamerasDb();
  const slots = readSlotsDb();
  const orders = readOrdersDb();
  const members = readMembersDb();
  const promos = readPromosDb();
  const settings = readSettingsDb();

  const cam = findCameraByIdOrThrow(input.cameraId, cameras);
  if (extraBatteries > Math.max(0, cam.batteriesAvailable - 1)) {
    throw new Error('แบตเตอรี่เสริมไม่เพียงพอสำหรับจำนวนที่เลือก');
  }

  assertNoSlotOverlap({
    cameraId: cam.id,
    startIso: queueStartIso,
    endIso: queueEndIso,
    slots,
    cameras,
  });

  const memberIdx = members.findIndex((m) => normalizeThaiPhone(m.phone || '') === cleanPhone);
  let member = memberIdx >= 0 ? { ...members[memberIdx] } : null;

  const baseRentalPrice = computeCameraRentalPrice(cam, input.rentalType, durationCount);
  const batteryFee = extraBatteries * 50;
  const over2DaysBonus = qualifiesOver2DaysBonus(input.rentalType, durationCount);
  const rentReflex = over2DaysBonus || Boolean(input.rentReflex);
  const reflexFee = computeReflexRentalFee(rentReflex, input.rentalType, durationCount);
  const freeKeychainGift = over2DaysBonus;
  const shippingFee = isShipping ? Math.max(0, settings.provincialShippingFee ?? 85) : 0;
  const rentalSubtotal = baseRentalPrice + batteryFee + reflexFee + shippingFee;

  const stampsRequired = Math.max(1, settings.stampsForFreeRental ?? 5);
  const canUseFreeSixth = Boolean(
    input.useFreeSixth && member && (member.stamps || 0) >= stampsRequired && input.rentalType === 'daily' && durationCount === 1,
  );
  const freeSixthDiscount = canUseFreeSixth ? baseRentalPrice : 0;

  const pointValueThb = Math.max(1, settings.pointValueThb ?? 270);
  const availablePoints = member ? Math.max(0, member.points || 0) : 0;
  const requestedPts = Math.max(0, Math.min(availablePoints, Math.round(input.pointsToRedeem || 0)));
  const remainingAfterSixth = Math.max(0, rentalSubtotal - freeSixthDiscount);
  const maxUsablePts = Math.min(requestedPts, Math.floor(remainingAfterSixth / pointValueThb));
  const pointsDiscount = maxUsablePts * pointValueThb;

  let promoDiscount = 0;
  let appliedPromoCode = '';
  if (input.promoCode && input.promoCode.trim()) {
    const cleanCode = clampStr(input.promoCode.toUpperCase(), BLUEPRINT_LIMITS.promoCodeMax);
    const matchedPromo = promos.find((p) => p.isActive && p.code.toUpperCase() === cleanCode);
    if (matchedPromo) {
      const rem = Math.max(0, rentalSubtotal - freeSixthDiscount - pointsDiscount);
      promoDiscount = computePromoDiscount(matchedPromo, rem);
      appliedPromoCode = matchedPromo.code;
    }
  }

  const totalDiscount = Math.min(rentalSubtotal, freeSixthDiscount + pointsDiscount + promoDiscount);
  const depositAmount = Math.max(0, cam.depositAmount ?? settings.bookingDepositAmount ?? 100);
  const totalPrice = Math.max(0, rentalSubtotal - totalDiscount) + depositAmount;

  const bookingId = `bk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const slotId = `slot_${bookingId}`;
  const nowIso = new Date().toISOString();
  const pointsEarned = input.rentalType === 'daily' ? Math.max(1, settings.dailyPointsEarned ?? 1) : 0;
  const customerUid = member?.uid || `guest_${cleanPhone}`;

  const order: BookingOrder = {
    id: bookingId,
    customerUid,
    customerEmail: '',
    customerName: clampStr(input.customerName, BLUEPRINT_LIMITS.nameMax),
    phone: cleanPhone,
    customerAddress: clampStr(input.customerAddress || '', BLUEPRINT_LIMITS.customerAddressMax),
    guardianPhone: cleanGuardian,
    socialPlatform: 'IG',
    socialHandle: clampStr(input.socialHandle, BLUEPRINT_LIMITS.socialHandleMax),
    facebookHandle: clampStr(input.facebookHandle, BLUEPRINT_LIMITS.socialHandleMax),
    lineContacted: Boolean(input.lineContacted),
    cameraId: cam.id,
    cameraName: cam.name,
    rentalType: input.rentalType,
    dateKey: input.dateKey,
    startIso: dt.startIso,
    endIso: dt.endIso,
    durationCount,
    extraBatteries,
    rentReflex,
    reflexFee,
    freeKeychainGift,
    pointsRedeemed: maxUsablePts,
    promoCode: appliedPromoCode,
    usedFreeSixth: canUseFreeSixth,
    handoffMethod: input.handoffMethod,
    shippingFee,
    deliveryStatus: 'preparing',
    rulesAccepted: true,
    damageLiabilityAccepted: true,
    socialVerifiedAccepted: true,
    pdpaConsentAccepted: true,
    subtotal: rentalSubtotal,
    discountAmount: totalDiscount,
    totalPrice,
    depositAmount,
    depositIncludedInTotal: true,
    depositPaid: false,
    depositStatus: 'pending_verify',
    idCardImage: input.reuseSavedKyc && !hasValidIdPair ? '' : clampStr(input.idCardImage || '', BLUEPRINT_LIMITS.imageDataMax),
    selfieWithIdImage: input.reuseSavedKyc && !hasValidIdPair ? '' : clampStr(input.selfieWithIdImage || '', BLUEPRINT_LIMITS.imageDataMax),
    kycReused: Boolean(input.reuseSavedKyc && !hasValidIdPair),
    paymentSlipImage: clampStr(input.paymentSlipImage || '', BLUEPRINT_LIMITS.imageDataMax),
    status: 'pending',
    pointsEarned,
    pointsAwarded: false,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const slot: AvailabilitySlot = {
    id: slotId,
    cameraId: cam.id,
    cameraName: cam.name,
    bookingId,
    rentalType: input.rentalType,
    dateKey: input.dateKey,
    startIso: queueStartIso,
    endIso: queueEndIso,
    status: 'reserved',
    customerUid,
    createdAt: nowIso,
  };

  const netRevenue = getBookingNetRentalPrice(order);
  if (!member) {
    member = {
      uid: customerUid,
      displayName: order.customerName,
      email: '',
      phone: cleanPhone,
      socialHandle: order.socialHandle,
      points: 0,
      stamps: 0,
      totalOrders: 1,
      totalSpent: netRevenue,
      tier: computeMemberTier(netRevenue),
      updatedAt: nowIso,
    };
    members.unshift(member);
  } else {
    member.displayName = order.customerName || member.displayName;
    member.socialHandle = order.socialHandle || member.socialHandle;
    member.points = Math.max(0, (member.points || 0) - maxUsablePts);
    if (canUseFreeSixth) {
      member.stamps = Math.max(0, (member.stamps || 0) - stampsRequired);
    }
    member.totalOrders = (member.totalOrders || 0) + 1;
    member.totalSpent = (member.totalSpent || 0) + netRevenue;
    member.tier = computeMemberTier(member.totalSpent);
    member.updatedAt = nowIso;
    members[memberIdx] = member;
  }

  writeOrdersDb([order, ...orders]);
  writeSlotsDb([slot, ...slots]);
  writeMembersDb(members);

  const receiptToken = randomSaltHex(16);
  activeReceiptTokens.set(bookingId, receiptToken);
  activeReceiptPhoneHashes.set(bookingId, phoneHash);

  const createdPublicSlot: PublicAvailabilitySlot = {
    id: slot.id,
    cameraId: slot.cameraId,
    rentalType: slot.rentalType,
    dateKey: slot.dateKey,
    startIso: slot.startIso,
    endIso: slot.endIso,
    status: slot.status,
  };

  return buildSanitizedReceiptTicket(order, receiptToken, settings, cam.realCameraImages, createdPublicSlot);
}

export async function updateReceiptHandoffCustomer(
  bookingId: string,
  receiptToken: string,
  method: HandoffMethod,
  currentTicket?: CustomerReceiptTicket,
): Promise<CustomerReceiptTicket> {
  const expected = activeReceiptTokens.get(bookingId);
  if (!expected || expected !== receiptToken) {
    throw new Error('เซสชันตั๋วหมดอายุ กรุณาติดต่อร้านทาง LINE @960njzha เพื่อเปลี่ยนวิธีรับ-ส่ง');
  }

  if (db) {
    if (method !== 'grab' && method !== 'pickup') {
      throw new Error('การเปลี่ยนเป็นส่งพัสดุต่างจังหวัด กรุณาติดต่อร้านทาง LINE @960njzha ค่ะ');
    }
    try {
      await updateDoc(doc(db, 'bookings', bookingId), {
        handoffMethod: method,
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `bookings/${bookingId}`);
    }
    const settings = await fetchStoreSettingsOnce();
    if (currentTicket) {
      const updatedOrderLike = {
        ...currentTicket,
        handoffMethod: method,
        createdAt: currentTicket.createdAtIso,
      } as unknown as BookingOrder;
      return buildSanitizedReceiptTicket(updatedOrderLike, receiptToken, settings);
    }
    throw new Error('เปลี่ยนวิธีรับกล้องสำเร็จแล้ว');
  }

  const orders = readOrdersDb();
  const slots = readSlotsDb();
  const cameras = readCamerasDb();
  const settings = readSettingsDb();

  const idx = orders.findIndex((o) => o.id === bookingId);
  if (idx < 0) throw new Error('ไม่พบคำสั่งจองนี้ในระบบ');

  const current = { ...orders[idx] };
  const wasShipping = current.handoffMethod === 'shipping';
  const nowShipping = method === 'shipping';
  const feeAmount = Math.max(0, settings.provincialShippingFee ?? 85);

  if (!wasShipping && nowShipping) {
    current.shippingFee = feeAmount;
    current.subtotal += feeAmount;
    current.totalPrice += feeAmount;
  } else if (wasShipping && !nowShipping) {
    const oldFee = current.shippingFee ?? feeAmount;
    current.shippingFee = 0;
    current.subtotal = Math.max(0, current.subtotal - oldFee);
    current.totalPrice = Math.max(0, current.totalPrice - oldFee);
  }
  current.handoffMethod = method;
  current.updatedAt = new Date().toISOString();

  const slotIdx = slots.findIndex((s) => s.bookingId === bookingId);
  if (slotIdx >= 0) {
    const returnDateKey = current.endIso.slice(0, 10);
    const transit = nowShipping ? computeShippingTransitDates(current.dateKey, returnDateKey) : null;
    const nextStart = transit ? transit.queueStartIso : current.startIso;
    const nextEnd = transit ? transit.queueEndIso : current.endIso;
    assertNoSlotOverlap({
      cameraId: current.cameraId,
      startIso: nextStart,
      endIso: nextEnd,
      slots,
      cameras,
      excludeSlotIds: [slots[slotIdx].id],
      excludeBookingId: bookingId,
    });
    slots[slotIdx] = {
      ...slots[slotIdx],
      startIso: nextStart,
      endIso: nextEnd,
    };
    writeSlotsDb(slots);
  }

  orders[idx] = current;
  writeOrdersDb(orders);
  return buildSanitizedReceiptTicket(current, receiptToken, settings);
}

export async function uploadReceiptConditionPhotoCustomer(
  bookingId: string,
  receiptToken: string,
  kind: 'pickup' | 'return',
  dataUrl: string,
  currentTicket?: CustomerReceiptTicket,
): Promise<CustomerReceiptTicket> {
  const expected = activeReceiptTokens.get(bookingId);
  if (!expected || expected !== receiptToken) {
    throw new Error('กรุณาใช้ฟอร์มกรอก "รหัสตั๋ว + เบอร์โทรผู้จอง" ด้านล่างเพื่อแนบรูปสภาพกล้องค่ะ');
  }
  if (!isValidImageSource(dataUrl)) {
    throw new Error('ไฟล์รูปภาพไม่ถูกต้อง');
  }

  const nowIso = new Date().toISOString();

  if (db) {
    const phoneHash = activeReceiptPhoneHashes.get(bookingId);
    if (!phoneHash) {
      throw new Error('กรุณาใช้ฟอร์มกรอก "รหัสตั๋ว + เบอร์โทรผู้จอง" ด้านล่างเพื่อแนบรูปสภาพกล้องค่ะ');
    }
    const subId = sanitizeId(`cond_${bookingId}_${kind}_${Date.now().toString(36)}`);
    try {
      await setDoc(doc(db, 'condition_submissions', subId), {
        id: subId,
        bookingId,
        phoneHash,
        kind,
        photoUrl: clampStr(dataUrl, BLUEPRINT_LIMITS.imageDataMax),
        createdAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `condition_submissions/${subId}`);
    }
    const settings = await fetchStoreSettingsOnce();
    if (currentTicket) {
      const updated = {
        ...currentTicket,
        pickupPhotoUrl: kind === 'pickup' ? dataUrl : currentTicket.pickupPhotoUrl,
        pickupPhotoAt: kind === 'pickup' ? nowIso : currentTicket.pickupPhotoAt,
        returnPhotoUrl: kind === 'return' ? dataUrl : currentTicket.returnPhotoUrl,
        returnPhotoAt: kind === 'return' ? nowIso : currentTicket.returnPhotoAt,
      };
      return {
        ...updated,
        lineTicketMessage: buildLineTicketMessage(
          { ...updated, createdAt: updated.createdAtIso } as unknown as BookingOrder,
          settings,
        ),
      };
    }
    throw new Error('บันทึกรูปสภาพกล้องเรียบร้อยแล้ว');
  }

  const orders = readOrdersDb();
  const settings = readSettingsDb();
  const idx = orders.findIndex((o) => o.id === bookingId);
  if (idx < 0) throw new Error('ไม่พบคำสั่งจองนี้ในระบบ');

  const next = { ...orders[idx], updatedAt: nowIso };
  if (kind === 'pickup') {
    next.pickupPhotoUrl = dataUrl;
    next.pickupPhotoAt = nowIso;
  } else {
    next.returnPhotoUrl = dataUrl;
    next.returnPhotoAt = nowIso;
  }
  orders[idx] = next;
  writeOrdersDb(orders);
  return buildSanitizedReceiptTicket(next, receiptToken, settings);
}

/**
 * Write-only condition photo upload verified by BOTH Ticket ID and Customer Phone.
 * Strictly NEVER returns customer name, phone, address, or booking PII.
 */
export async function submitConditionPhotoByTicketAndPhone(
  rawTicketId: string,
  rawPhone: string,
  kind: 'pickup' | 'return',
  dataUrl: string,
): Promise<{
  ok: true;
  kind: 'pickup' | 'return';
  hasPickupPhoto: boolean;
  hasReturnPhoto: boolean;
  submittedAtIso: string;
}> {
  const cleanTicket = rawTicketId.trim().replace(/^#/, '').toLowerCase();
  const cleanPhone = normalizeThaiPhone(rawPhone);
  if (!cleanTicket || cleanPhone.length < BLUEPRINT_LIMITS.phoneMin) {
    throw new Error('กรุณากรอกทั้งรหัสตั๋ว และเบอร์โทรที่ใช้จองให้ถูกต้องครบถ้วน');
  }
  if (!isValidImageSource(dataUrl)) {
    throw new Error('ไฟล์รูปภาพไม่ถูกต้อง');
  }
  const nowIso = new Date().toISOString();

  if (db) {
    if (!ID_PATTERN.test(cleanTicket)) {
      throw new Error('รูปแบบรหัสตั๋วไม่ถูกต้อง กรุณากรอกรหัสตั๋วเต็ม เช่น BK_...');
    }
    const phoneHash = await sha256Hex(cleanPhone);
    const subId = sanitizeId(`cond_${cleanTicket}_${kind}_${Date.now().toString(36)}`);
    try {
      await setDoc(doc(db, 'condition_submissions', subId), {
        id: subId,
        bookingId: cleanTicket,
        phoneHash,
        kind,
        photoUrl: clampStr(dataUrl, BLUEPRINT_LIMITS.imageDataMax),
        createdAt: serverTimestamp(),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('permission-denied') || msg.includes('PERMISSION_DENIED')) {
        throw new Error('ไม่พบรหัสตั๋วนี้ในระบบ กรุณากรอกรหัสตั๋วเต็ม (เช่น bk_...) ให้ถูกต้องแล้วลองใหม่นะคะ');
      }
      handleFirestoreError(err, OperationType.CREATE, `condition_submissions/${subId}`);
    }
    return {
      ok: true,
      kind,
      hasPickupPhoto: kind === 'pickup',
      hasReturnPhoto: kind === 'return',
      submittedAtIso: nowIso,
    };
  }

  const orders = readOrdersDb();
  const idx = orders.findIndex(
    (o) =>
      (o.id.toLowerCase() === cleanTicket || o.id.toLowerCase().endsWith(cleanTicket)) &&
      normalizeThaiPhone(o.phone) === cleanPhone,
  );
  if (idx < 0) {
    throw new Error('ไม่พบตั๋วที่ตรงกับรหัสและเบอร์โทรนี้ กรุณาตรวจสอบอีกครั้ง');
  }

  const next = { ...orders[idx], updatedAt: nowIso };
  if (kind === 'pickup') {
    next.pickupPhotoUrl = dataUrl;
    next.pickupPhotoAt = nowIso;
  } else {
    next.returnPhotoUrl = dataUrl;
    next.returnPhotoAt = nowIso;
  }
  orders[idx] = next;
  writeOrdersDb(orders);

  return {
    ok: true,
    kind,
    hasPickupPhoto: Boolean(next.pickupPhotoUrl),
    hasReturnPhoto: Boolean(next.returnPhotoUrl),
    submittedAtIso: nowIso,
  };
}

// ============================================================================
// Admin-Gated Readers & Cloud Seed / Sync
// ============================================================================

async function syncMemberAndPassCloud(member: MemberProfile): Promise<void> {
  if (!db) return;
  const cleanPhone = normalizeThaiPhone(member.phone || '');
  const phoneHash = member.phoneHash || (cleanPhone.length >= BLUEPRINT_LIMITS.phoneMin ? await sha256Hex(cleanPhone) : '');
  let resolvedKycVerified = member.kycVerified;
  if (resolvedKycVerified === undefined && phoneHash && /^[0-9a-f]{64}$/.test(phoneHash)) {
    try {
      const existingPassSnap = await getDoc(doc(db, 'loyalty_passes', phoneHash));
      if (existingPassSnap.exists()) {
        const passData = existingPassSnap.data() as Partial<LoyaltyPass>;
        if (typeof passData.kycVerified === 'boolean') {
          resolvedKycVerified = passData.kycVerified;
        }
      }
    } catch {
      // Leave undefined if lookup fails
    }
  }
  const memberDoc = stripUndefined({
    uid: sanitizeId(member.uid),
    displayName: clampStr(member.displayName || 'สมาชิก', BLUEPRINT_LIMITS.nameMax),
    email: clampStr(member.email || '', BLUEPRINT_LIMITS.emailMax),
    phone: cleanPhone || undefined,
    phoneHash: phoneHash || undefined,
    socialHandle: member.socialHandle ? clampStr(member.socialHandle, BLUEPRINT_LIMITS.socialHandleMax) : undefined,
    points: Math.max(0, Math.round(member.points || 0)),
    stamps: Math.max(0, Math.min(20, Math.round(member.stamps ?? 0))),
    totalOrders: Math.max(0, Math.round(member.totalOrders || 0)),
    totalSpent: Math.max(0, Number(member.totalSpent || 0)),
    tier: member.tier || 'Bunny Member',
    kycVerified: resolvedKycVerified !== undefined ? Boolean(resolvedKycVerified) : undefined,
    kycUpdatedAt: member.kycUpdatedAt ? clampStr(member.kycUpdatedAt, 40) : undefined,
    updatedAt: serverTimestamp(),
  });

  try {
    const batch = writeBatch(db);
    batch.set(doc(db, 'members', memberDoc.uid), memberDoc);
    if (phoneHash && /^[0-9a-f]{64}$/.test(phoneHash)) {
      batch.set(
        doc(db, 'loyalty_passes', phoneHash),
        stripUndefined({
          id: phoneHash,
          points: memberDoc.points,
          stamps: memberDoc.stamps,
          totalOrders: memberDoc.totalOrders,
          tier: memberDoc.tier,
          claimedByUid: memberDoc.uid,
          kycVerified: resolvedKycVerified !== undefined ? Boolean(resolvedKycVerified) : undefined,
          updatedAt: serverTimestamp(),
        }),
      );
    }
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `members/${memberDoc.uid}`);
  }
}

// ============================================================================
// Admin-Only Returning Customer KYC Vault (ID Card + Selfie with ID)
// ============================================================================

export async function fetchMemberKycAdmin(phoneOrHash: string): Promise<MemberKycRecord | null> {
  assertAdminUnlocked();
  const raw = String(phoneOrHash || '').trim();
  if (!raw) return null;
  const phoneHash = /^[0-9a-f]{64}$/.test(raw) ? raw : await sha256Hex(normalizeThaiPhone(raw));
  if (!/^[0-9a-f]{64}$/.test(phoneHash)) return null;
  if (db) {
    try {
      const snap = await getDoc(doc(db, 'member_kyc', phoneHash));
      if (!snap.exists()) return null;
      const d = snap.data() as MemberKycRecord;
      return { ...d, id: snap.id, updatedAt: tsToIso(d.updatedAt) };
    } catch (err) {
      handleFirestoreError(err, OperationType.GET, `member_kyc/${phoneHash}`);
    }
  }
  const map = readMemberKycDb();
  return map[phoneHash] || null;
}

export async function saveMemberKycAdmin(input: {
  phone: string;
  customerName: string;
  socialHandle?: string;
  facebookHandle?: string;
  idCardImage: string;
  selfieWithIdImage: string;
  memberUid?: string;
}): Promise<{ phoneHash: string; verifiedAtIso: string; member: MemberProfile }> {
  assertAdminUnlocked();
  const cleanPhone = normalizeThaiPhone(input.phone);
  if (cleanPhone.length < BLUEPRINT_LIMITS.phoneMin) {
    throw new Error('กรุณากรอกเบอร์โทรลูกค้าให้ถูกต้อง (อย่างน้อย 8 หลัก)');
  }
  const idImg = String(input.idCardImage || '').trim();
  const selfieImg = String(input.selfieWithIdImage || '').trim();
  if (idImg.length < 20 || idImg.length > BLUEPRINT_LIMITS.imageDataMax || !isValidImageSource(idImg)) {
    throw new Error('กรุณาแนบรูปบัตรประชาชนให้ถูกต้อง');
  }
  if (selfieImg.length < 20 || selfieImg.length > BLUEPRINT_LIMITS.imageDataMax || !isValidImageSource(selfieImg)) {
    throw new Error('กรุณาแนบรูปคู่บัตรประชาชนให้ถูกต้อง');
  }
  const phoneHash = await sha256Hex(cleanPhone);
  const nowIso = new Date().toISOString();
  const safeName = clampStr(input.customerName || `ลูกค้า ${cleanPhone}`, BLUEPRINT_LIMITS.nameMax) || `ลูกค้า ${cleanPhone}`;
  const safeSocial = clampStr(input.socialHandle || '', BLUEPRINT_LIMITS.socialHandleMax);
  const safeFb = clampStr(input.facebookHandle || '', BLUEPRINT_LIMITS.socialHandleMax);

  if (db) {
    try {
      let existingMember: MemberProfile | null = null;
      if (input.memberUid) {
        const mSnap = await getDoc(doc(db, 'members', input.memberUid));
        if (mSnap.exists()) existingMember = { ...(mSnap.data() as MemberProfile), uid: mSnap.id };
      }
      if (!existingMember) {
        const qSnap = await getDocs(query(collection(db, 'members'), where('phone', '==', cleanPhone), limit(1)));
        if (!qSnap.empty) {
          existingMember = { ...(qSnap.docs[0].data() as MemberProfile), uid: qSnap.docs[0].id };
        }
      }
      const nextMember: MemberProfile = existingMember
        ? {
            ...existingMember,
            displayName: safeName || existingMember.displayName,
            phone: cleanPhone,
            phoneHash,
            socialHandle: safeSocial || existingMember.socialHandle,
            kycVerified: true,
            kycUpdatedAt: nowIso,
            updatedAt: nowIso,
          }
        : {
            uid: sanitizeId(`mem_${cleanPhone}`),
            displayName: safeName,
            email: '',
            phone: cleanPhone,
            phoneHash,
            socialHandle: safeSocial || undefined,
            points: 0,
            stamps: 0,
            totalOrders: 0,
            totalSpent: 0,
            tier: 'Bunny Member',
            kycVerified: true,
            kycUpdatedAt: nowIso,
            updatedAt: nowIso,
          };

      const kycDoc = stripUndefined({
        id: phoneHash,
        phoneHash,
        customerName: safeName,
        phone: cleanPhone,
        socialHandle: safeSocial || undefined,
        facebookHandle: safeFb || undefined,
        idCardImage: idImg,
        selfieWithIdImage: selfieImg,
        verifiedAtIso: nowIso,
        updatedAt: serverTimestamp(),
      });
      await setDoc(doc(db, 'member_kyc', phoneHash), kycDoc);
      await syncMemberAndPassCloud(nextMember);
      return { phoneHash, verifiedAtIso: nowIso, member: nextMember };
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `member_kyc/${phoneHash}`);
    }
  }

  const kycMap = readMemberKycDb();
  kycMap[phoneHash] = {
    id: phoneHash,
    phoneHash,
    customerName: safeName,
    phone: cleanPhone,
    socialHandle: safeSocial || undefined,
    facebookHandle: safeFb || undefined,
    idCardImage: idImg,
    selfieWithIdImage: selfieImg,
    verifiedAtIso: nowIso,
    updatedAt: nowIso,
  };
  writeMemberKycDb(kycMap);

  const members = readMembersDb();
  const idx = members.findIndex((m) => (input.memberUid && m.uid === input.memberUid) || normalizeThaiPhone(m.phone || '') === cleanPhone);
  let nextMember: MemberProfile;
  if (idx >= 0) {
    nextMember = { ...members[idx], phone: cleanPhone, phoneHash, kycVerified: true, kycUpdatedAt: nowIso, updatedAt: nowIso };
    members[idx] = nextMember;
  } else {
    nextMember = {
      uid: sanitizeId(`mem_${cleanPhone}`),
      displayName: safeName,
      email: '',
      phone: cleanPhone,
      phoneHash,
      socialHandle: safeSocial || undefined,
      points: 0,
      stamps: 0,
      totalOrders: 0,
      totalSpent: 0,
      tier: 'Bunny Member',
      kycVerified: true,
      kycUpdatedAt: nowIso,
      updatedAt: nowIso,
    };
    members.unshift(nextMember);
  }
  writeMembersDb(members);
  return { phoneHash, verifiedAtIso: nowIso, member: nextMember };
}

export async function saveOrderKycToArchiveAdmin(order: BookingOrder): Promise<{
  phoneHash: string;
  verifiedAtIso: string;
  member: MemberProfile;
}> {
  return saveMemberKycAdmin({
    phone: order.phone,
    customerName: order.customerName,
    socialHandle: order.socialHandle,
    facebookHandle: order.facebookHandle,
    idCardImage: order.idCardImage,
    selfieWithIdImage: order.selfieWithIdImage,
  });
}

export async function deleteMemberKycAdmin(phoneOrHash: string, memberUid?: string): Promise<void> {
  assertAdminUnlocked();
  const raw = String(phoneOrHash || '').trim();
  const phoneHash = /^[0-9a-f]{64}$/.test(raw) ? raw : await sha256Hex(normalizeThaiPhone(raw));
  if (!/^[0-9a-f]{64}$/.test(phoneHash)) {
    throw new Error('ไม่พบรหัสยืนยันตัวตนของลูกค้า');
  }
  if (db) {
    try {
      await deleteDoc(doc(db, 'member_kyc', phoneHash));
      let mDoc: MemberProfile | null = null;
      if (memberUid) {
        const snap = await getDoc(doc(db, 'members', memberUid));
        if (snap.exists()) mDoc = { ...(snap.data() as MemberProfile), uid: snap.id };
      }
      if (!mDoc) {
        const qSnap = await getDocs(query(collection(db, 'members'), where('phoneHash', '==', phoneHash), limit(1)));
        if (!qSnap.empty) {
          mDoc = { ...(qSnap.docs[0].data() as MemberProfile), uid: qSnap.docs[0].id };
        }
      }
      if (mDoc) {
        await syncMemberAndPassCloud({ ...mDoc, kycVerified: false, kycUpdatedAt: '' });
      } else {
        const lpSnap = await getDoc(doc(db, 'loyalty_passes', phoneHash));
        if (lpSnap.exists()) {
          const lp = lpSnap.data() as LoyaltyPass;
          await setDoc(doc(db, 'loyalty_passes', phoneHash), {
            ...lp,
            id: phoneHash,
            kycVerified: false,
            updatedAt: serverTimestamp(),
          });
        }
      }
      return;
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `member_kyc/${phoneHash}`);
    }
  }
  const map = readMemberKycDb();
  delete map[phoneHash];
  writeMemberKycDb(map);
  const members = readMembersDb();
  const idx = members.findIndex((m) => (memberUid && m.uid === memberUid) || m.phoneHash === phoneHash);
  if (idx >= 0) {
    members[idx] = { ...members[idx], kycVerified: false, kycUpdatedAt: '', updatedAt: new Date().toISOString() };
    writeMembersDb(members);
  }
}

export async function ensureCloudSeededOnAdminLogin(): Promise<{
  seededCameras: number;
  migratedOrders: number;
}> {
  assertAdminUnlocked();
  if (!db) return { seededCameras: 0, migratedOrders: 0 };

  let seededCameras = 0;
  const migratedOrders = 0;

  try {
    ensureLocalDbSeeded();
    const [camSnap, settingsSnap, promoSnap, slotSnap] = await Promise.all([
      getDocs(query(collection(db, 'cameras'), limit(60))),
      getDoc(doc(db, 'settings', 'store_public')),
      getDocs(query(collection(db, 'promos'), limit(60))),
      getDocs(query(collection(db, 'availability'), limit(200))),
    ]);

    const existingCamMap = new Map<string, CameraItem>(
      camSnap.docs.map((d) => [d.id, normalizeCameraFromCloud({ ...(d.data() as CameraItem), id: d.id })]),
    );
    const openLegacyCamIds = new Set<string>();
    for (const d of slotSnap.docs) {
      const s = d.data() as AvailabilitySlot;
      if (s.status !== 'cancelled' && s.status !== 'completed') {
        openLegacyCamIds.add(s.cameraId);
      }
    }

    const legacy115 = existingCamMap.get('cam_canon_ixus_115_hs');
    const legacy80 = existingCamMap.get('cam_canon_ixus_80_is');

    const batch = writeBatch(db);
    let batchWrites = 0;

    if (existingCamMap.size === 0) {
      for (const def of DEFAULT_CAMERAS) {
        const seededItem: CameraItem = { ...def };
        batch.set(doc(db, 'cameras', sanitizeId(def.id)), serializeCameraForCloud(seededItem));
        existingCamMap.set(def.id, seededItem);
        seededCameras += 1;
        batchWrites += 1;
      }
    } else {
      if (legacy115) {
        for (const pairId of ['cam_canon_ixus_115_hs_blue', 'cam_canon_ixus_115_hs_black']) {
          const def = DEFAULT_CAMERA_MAP.get(pairId);
          if (def && !existingCamMap.has(pairId)) {
            const seededItem: CameraItem = {
              ...def,
              isActive: legacy115.isActive,
              blemishNote: legacy115.blemishNote || '',
              realCameraImages: sanitizeRealCameraImages(legacy115.realCameraImages),
            };
            batch.set(doc(db, 'cameras', sanitizeId(def.id)), serializeCameraForCloud(seededItem));
            existingCamMap.set(def.id, seededItem);
            seededCameras += 1;
            batchWrites += 1;
          }
        }
        if (!openLegacyCamIds.has('cam_canon_ixus_115_hs')) {
          batch.delete(doc(db, 'cameras', 'cam_canon_ixus_115_hs'));
          existingCamMap.delete('cam_canon_ixus_115_hs');
          batchWrites += 1;
        }
      }
      if (legacy80) {
        for (const pairId of ['cam_canon_ixus_80_is_pink', 'cam_canon_ixus_80_is_blue']) {
          const def = DEFAULT_CAMERA_MAP.get(pairId);
          if (def && !existingCamMap.has(pairId)) {
            const seededItem: CameraItem = {
              ...def,
              isActive: legacy80.isActive,
              blemishNote: legacy80.blemishNote || '',
              realCameraImages: sanitizeRealCameraImages(legacy80.realCameraImages),
            };
            batch.set(doc(db, 'cameras', sanitizeId(def.id)), serializeCameraForCloud(seededItem));
            existingCamMap.set(def.id, seededItem);
            seededCameras += 1;
            batchWrites += 1;
          }
        }
        if (!openLegacyCamIds.has('cam_canon_ixus_80_is')) {
          batch.delete(doc(db, 'cameras', 'cam_canon_ixus_80_is'));
          existingCamMap.delete('cam_canon_ixus_80_is');
          batchWrites += 1;
        }
      }
    }

    if (!settingsSnap.exists()) {
      batch.set(doc(db, 'settings', 'store_public'), serializeStoreSettingsForCloud(readSettingsDb()));
      batchWrites += 1;
    }

    const existingPromoIds = new Set(promoSnap.docs.map((d) => d.id));
    for (const promo of readPromosDb()) {
      const pid = sanitizeId(promo.id || `promo_${promo.code.toLowerCase()}`);
      if (!existingPromoIds.has(pid)) {
        batch.set(doc(db, 'promos', pid), {
          id: pid,
          code: clampStr(promo.code.toUpperCase(), BLUEPRINT_LIMITS.promoCodeMax),
          discountType: promo.discountType === 'percent' ? 'percent' : 'fixed',
          discountAmount: Math.max(1, Math.round(promo.discountAmount || 1)),
          label: clampStr(promo.label || '', BLUEPRINT_LIMITS.promoLabelMax),
          isActive: Boolean(promo.isActive),
          updatedAt: serverTimestamp(),
        });
        batchWrites += 1;
      }
    }

    if (batchWrites > 0) {
      await batch.commit();
    }
    writeCamerasDb(sortCamerasCatalog(Array.from(existingCamMap.values())));
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, 'cameras');
  }

  return { seededCameras, migratedOrders };
}

export async function pushLocalDataToCloudAdmin(): Promise<{
  camerasCount: number;
  slotsCount: number;
  ordersCount: number;
  membersCount: number;
}> {
  assertAdminUnlocked();
  if (!db) {
    throw new Error('ยังไม่ได้เชื่อมต่อ Firebase Firestore');
  }
  ensureLocalDbSeeded();
  const localCams = readCamerasDb();
  const localSettings = readSettingsDb();
  const localPromos = readPromosDb();
  const localMembers = readMembersDb();
  const localSlots = readSlotsDb();
  const localOrders = readOrdersDb();

  try {
    const batch = writeBatch(db);
    for (const cam of localCams) {
      batch.set(doc(db, 'cameras', sanitizeId(cam.id)), serializeCameraForCloud(cam));
    }
    batch.set(doc(db, 'settings', 'store_public'), serializeStoreSettingsForCloud(localSettings));
    for (const promo of localPromos) {
      const pid = sanitizeId(promo.id || `promo_${promo.code.toLowerCase()}`);
      batch.set(doc(db, 'promos', pid), {
        id: pid,
        code: clampStr(promo.code.toUpperCase(), BLUEPRINT_LIMITS.promoCodeMax),
        discountType: promo.discountType === 'percent' ? 'percent' : 'fixed',
        discountAmount: Math.max(1, Math.round(promo.discountAmount || 1)),
        label: clampStr(promo.label || '', BLUEPRINT_LIMITS.promoLabelMax),
        isActive: Boolean(promo.isActive),
        updatedAt: serverTimestamp(),
      });
    }
    for (const slot of localSlots) {
      const sid = sanitizeId(slot.id);
      batch.set(doc(db, 'availability', sid), {
        id: sid,
        cameraId: sanitizeId(slot.cameraId),
        cameraName: clampStr(slot.cameraName, BLUEPRINT_LIMITS.nameMax),
        bookingId: sanitizeId(slot.bookingId),
        rentalType: slot.rentalType,
        dateKey: slot.dateKey,
        startIso: slot.startIso,
        endIso: slot.endIso,
        status: slot.status,
        customerUid: clampStr(slot.customerUid || 'admin', 128),
        createdAt: serverTimestamp(),
      });
    }
    for (const o of localOrders) {
      const oid = sanitizeId(o.id);
      const cleanPhone = normalizeThaiPhone(o.phone || '0000000000') || '0000000000';
      const phoneHash = await sha256Hex(cleanPhone);
      batch.set(doc(db, 'bookings', oid), serializeBookingForCloud(o, oid, phoneHash));
    }
    await batch.commit();

    for (const m of localMembers) {
      await syncMemberAndPassCloud(m);
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, 'cameras');
  }

  return {
    camerasCount: localCams.length,
    slotsCount: localSlots.length,
    ordersCount: localOrders.length,
    membersCount: localMembers.length,
  };
}

export async function fetchBookingsPageAdmin(): Promise<{
  orders: BookingOrder[];
  lastDoc: null;
  hasMore: boolean;
}> {
  assertAdminUnlocked();
  const authHeaders = await getAdminAuthHeaders();
  const apiRes = await fetchJsonApi<{ orders?: BookingOrder[] } | BookingOrder[]>(
    '/api/bookings',
    { method: 'GET', headers: authHeaders },
    12000,
  );
  if (apiRes.ok) {
    const rawList = Array.isArray(apiRes.data)
      ? apiRes.data
      : Array.isArray(apiRes.data?.orders)
        ? apiRes.data.orders
        : [];
    const orders = rawList
      .map((raw) => ({
        ...raw,
        createdAt: tsToIso(raw.createdAt),
        updatedAt: tsToIso(raw.updatedAt),
      }))
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    return { orders, lastDoc: null, hasMore: false };
  }
  if (!apiRes.unavailable) {
    throw new Error(`ดึงรายการคิวจาก /api/bookings ไม่สำเร็จ (${apiRes.reason})`);
  }
  if (db) {
    try {
      const [bookSnap, condSnap, unitPhotoSnap] = await Promise.all([
        getDocs(query(collection(db, 'bookings'), orderBy('createdAt', 'desc'), limit(120))),
        getDocs(query(collection(db, 'condition_submissions'), limit(200))),
        getDocs(query(collection(db, 'booking_unit_photos'), limit(120))),
      ]);

      interface CondItem {
        bookingId: string;
        phoneHash: string;
        kind: 'pickup' | 'return';
        photoUrl: string;
        createdAt: string;
      }
      const subsByBooking = new Map<string, CondItem[]>();
      for (const d of condSnap.docs) {
        const s = d.data() as CondItem;
        const arr = subsByBooking.get(s.bookingId) || [];
        arr.push({ ...s, createdAt: tsToIso(s.createdAt) });
        subsByBooking.set(s.bookingId, arr);
      }

      const unitPhotosByBooking = new Map<string, BookingUnitPhotos>();
      for (const d of unitPhotoSnap.docs) {
        const item = normalizeBookingUnitPhotos(d.data() as Partial<BookingUnitPhotos>, d.id);
        if (item) {
          unitPhotosByBooking.set(d.id, item);
        }
      }

      const orders: BookingOrder[] = [];
      for (const d of bookSnap.docs) {
        const raw = d.data() as BookingOrder;
        const unitInfo = unitPhotosByBooking.get(d.id);
        const order: BookingOrder = {
          ...raw,
          id: d.id,
          unitPhotoUrls: unitInfo?.photoUrls || [],
          unitPhotoCapturedAt: unitInfo?.capturedAtIso || '',
          createdAt: tsToIso(raw.createdAt),
          updatedAt: tsToIso(raw.updatedAt),
        };
        const matchingSubs = subsByBooking.get(order.id);
        if (matchingSubs && matchingSubs.length > 0) {
          const expectedHash = raw.phoneHash || (await sha256Hex(normalizeThaiPhone(order.phone || '')));
          for (const sub of matchingSubs) {
            if (sub.phoneHash !== expectedHash) continue;
            if (sub.kind === 'pickup' && (!order.pickupPhotoAt || sub.createdAt >= order.pickupPhotoAt)) {
              order.pickupPhotoUrl = sub.photoUrl;
              order.pickupPhotoAt = sub.createdAt;
            }
            if (sub.kind === 'return' && (!order.returnPhotoAt || sub.createdAt >= order.returnPhotoAt)) {
              order.returnPhotoUrl = sub.photoUrl;
              order.returnPhotoAt = sub.createdAt;
            }
          }
        }
        orders.push(order);
      }

      orders.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      return { orders, lastDoc: null, hasMore: false };
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'bookings');
    }
  }

  const unitMap = readUnitPhotosDb();
  const orders = readOrdersDb()
    .map((o) => {
      const unitInfo = unitMap[o.id];
      return unitInfo
        ? { ...o, unitPhotoUrls: unitInfo.photoUrls, unitPhotoCapturedAt: unitInfo.capturedAtIso }
        : o;
    })
    .sort((a, b) => {
      const tA = String(a.createdAt || '');
      const tB = String(b.createdAt || '');
      return tB.localeCompare(tA);
    });
  return { orders, lastDoc: null, hasMore: false };
}

export function subscribeBookingsAdmin(
  onUpdate: (orders: BookingOrder[]) => void,
  onError?: (err: unknown) => void,
): Unsubscribe {
  if (!db || !isAdminSessionUnlocked()) {
    return () => {};
  }
  const q = query(collection(db, 'bookings'), orderBy('createdAt', 'desc'), limit(120));
  return onSnapshot(
    q,
    (snap) => {
      const orders: BookingOrder[] = snap.docs
        .map((d) => {
          const raw = d.data() as BookingOrder;
          return {
            ...raw,
            id: d.id,
            createdAt: tsToIso(raw.createdAt),
            updatedAt: tsToIso(raw.updatedAt),
          };
        })
        .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      onUpdate(orders);
    },
    (error) => {
      if (onError) {
        onError(error);
      } else {
        handleFirestoreError(error, OperationType.LIST, 'bookings');
      }
    },
  );
}

export async function fetchAllSlotsAdmin(): Promise<AvailabilitySlot[]> {
  assertAdminUnlocked();
  if (db) {
    try {
      const snap = await getDocs(query(collection(db, 'availability'), limit(250)));
      return snap.docs.map((d) => {
        const s = d.data() as AvailabilitySlot;
        return { ...s, id: d.id, createdAt: tsToIso(s.createdAt) };
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'availability');
    }
  }
  return readSlotsDb();
}

export async function fetchMembersPageAdmin(): Promise<{
  members: MemberProfile[];
  lastDoc: null;
  hasMore: boolean;
}> {
  assertAdminUnlocked();
  if (db) {
    try {
      const snap = await getDocs(query(collection(db, 'members'), limit(150)));
      const members = snap.docs
        .map((d) => {
          const m = d.data() as MemberProfile;
          return { ...m, uid: d.id, updatedAt: tsToIso(m.updatedAt) };
        })
        .sort((a, b) => (b.totalSpent || 0) - (a.totalSpent || 0));
      return { members, lastDoc: null, hasMore: false };
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'members');
    }
  }
  const members = readMembersDb().sort((a, b) => (b.totalSpent || 0) - (a.totalSpent || 0));
  return { members, lastDoc: null, hasMore: false };
}

export async function fetchPromosAdmin(): Promise<PromoCode[]> {
  assertAdminUnlocked();
  if (db) {
    try {
      const snap = await getDocs(query(collection(db, 'promos'), limit(60)));
      return snap.docs.map((d) => {
        const p = d.data() as PromoCode;
        return { ...p, id: d.id, updatedAt: tsToIso(p.updatedAt) };
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'promos');
    }
  }
  return readPromosDb();
}

export async function uploadBookingConditionPhotoAdmin(
  orderId: string,
  kind: 'pickup' | 'return',
  dataUrl: string,
): Promise<void> {
  assertAdminUnlocked();
  if (!isValidImageSource(dataUrl)) {
    throw new Error('ไฟล์รูปภาพไม่ถูกต้อง');
  }
  const nowIso = new Date().toISOString();
  if (db) {
    try {
      await updateDoc(doc(db, 'bookings', orderId), {
        ...(kind === 'pickup'
          ? { pickupPhotoUrl: clampStr(dataUrl, BLUEPRINT_LIMITS.imageDataMax), pickupPhotoAt: nowIso }
          : { returnPhotoUrl: clampStr(dataUrl, BLUEPRINT_LIMITS.imageDataMax), returnPhotoAt: nowIso }),
        updatedAt: serverTimestamp(),
      });
      return;
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `bookings/${orderId}`);
    }
  }

  const orders = readOrdersDb();
  const idx = orders.findIndex((o) => o.id === orderId);
  if (idx < 0) throw new Error('ไม่พบออเดอร์ที่ต้องการอัปเดต');

  const next = { ...orders[idx], updatedAt: nowIso };
  if (kind === 'pickup') {
    next.pickupPhotoUrl = dataUrl;
    next.pickupPhotoAt = nowIso;
  } else {
    next.returnPhotoUrl = dataUrl;
    next.returnPhotoAt = nowIso;
  }
  orders[idx] = next;
  writeOrdersDb(orders);
}

/**
 * Admin snaps and attaches up to 3 real physical camera unit photos for a customer's order
 * AFTER the customer finishes booking. Stored in non-PII `booking_unit_photos/{orderId}`
 * so customers see the photos immediately on their ticket or when looking up their Ticket ID.
 */
export async function saveBookingUnitPhotosAdmin(
  orderId: string,
  photoUrls: string[],
  capturedAtIso?: string,
): Promise<BookingUnitPhotos> {
  assertAdminUnlocked();
  const cleanId = String(orderId || '').trim().replace(/^#/, '');
  if (!ID_PATTERN.test(cleanId)) {
    throw new Error('รหัสออเดอร์ไม่ถูกต้อง');
  }
  const cleanPhotos = photoUrls
    .filter((u) => typeof u === 'string' && isValidImageSource(u) && u.trim().length >= 20)
    .map((u) => clampStr(u, BLUEPRINT_LIMITS.realCameraImageMax))
    .slice(0, BLUEPRINT_LIMITS.realCameraImagesMaxCount);

  const nowIso = clampStr(capturedAtIso || new Date().toISOString(), 40);

  if (db) {
    try {
      const orderSnap = await getDoc(doc(db, 'bookings', cleanId));
      if (!orderSnap.exists()) {
        throw new Error('ไม่พบออเดอร์ที่ต้องการแนบรูปกล้องจริง');
      }
      const orderData = orderSnap.data() as BookingOrder;
      const payload = {
        id: cleanId,
        bookingId: cleanId,
        cameraId: sanitizeId(orderData.cameraId),
        cameraName: clampStr(orderData.cameraName || 'กล้องดิจิตอล', BLUEPRINT_LIMITS.nameMax) || 'กล้องดิจิตอล',
        photoUrls: cleanPhotos,
        capturedAtIso: cleanPhotos.length > 0 ? nowIso : '',
        updatedAt: serverTimestamp(),
      };
      const batch = writeBatch(db);
      batch.set(doc(db, 'booking_unit_photos', cleanId), payload);
      if (cleanPhotos.length > 0 && !orderData.pickupPhotoUrl) {
        batch.update(doc(db, 'bookings', cleanId), {
          pickupPhotoUrl: clampStr(cleanPhotos[0], BLUEPRINT_LIMITS.imageDataMax),
          pickupPhotoAt: nowIso,
          updatedAt: serverTimestamp(),
        });
      }
      await batch.commit();
      return {
        id: cleanId,
        bookingId: cleanId,
        cameraId: payload.cameraId,
        cameraName: payload.cameraName,
        photoUrls: cleanPhotos,
        capturedAtIso: payload.capturedAtIso,
        updatedAt: nowIso,
      };
    } catch (err) {
      if (err instanceof Error && err.message.includes('ไม่พบออเดอร์')) throw err;
      handleFirestoreError(err, OperationType.WRITE, `booking_unit_photos/${cleanId}`);
    }
  }

  const orders = readOrdersDb();
  const idx = orders.findIndex((o) => o.id === cleanId);
  if (idx < 0) throw new Error('ไม่พบออเดอร์ที่ต้องการแนบรูปกล้องจริง');
  const order = orders[idx];
  const saved: BookingUnitPhotos = {
    id: cleanId,
    bookingId: cleanId,
    cameraId: order.cameraId,
    cameraName: order.cameraName,
    photoUrls: cleanPhotos,
    capturedAtIso: cleanPhotos.length > 0 ? nowIso : '',
    updatedAt: nowIso,
  };
  const unitMap = readUnitPhotosDb();
  unitMap[cleanId] = saved;
  writeUnitPhotosDb(unitMap);
  if (cleanPhotos.length > 0 && !order.pickupPhotoUrl) {
    orders[idx] = {
      ...order,
      pickupPhotoUrl: cleanPhotos[0],
      pickupPhotoAt: nowIso,
      updatedAt: nowIso,
    };
    writeOrdersDb(orders);
  }
  return saved;
}

export async function saveCameraAdmin(cam: CameraItem): Promise<void> {
  assertAdminUnlocked();
  if (!ID_PATTERN.test(cam.id)) {
    throw new Error('รหัสกล้อง (ID) ต้องเป็นตัวอักษรภาษาอังกฤษ ตัวเลข _ หรือ - เท่านั้น');
  }
  const cleaned: CameraItem = {
    ...cam,
    name: clampStr(cam.name, BLUEPRINT_LIMITS.nameMax),
    brand: clampStr(cam.brand, BLUEPRINT_LIMITS.brandMax),
    description: clampStr(cam.description, BLUEPRINT_LIMITS.descriptionMax),
    specs: clampStr(cam.specs, BLUEPRINT_LIMITS.specsMax),
    toneNote: clampStr(cam.toneNote || '', BLUEPRINT_LIMITS.toneNoteMax),
    blemishNote: clampStr(cam.blemishNote || '', BLUEPRINT_LIMITS.blemishNoteMax),
    toneImages: (cam.toneImages || []).slice(0, BLUEPRINT_LIMITS.toneImagesMaxCount),
    realCameraImages: sanitizeRealCameraImages(cam.realCameraImages),
    hourlyPackages: sanitizePackageMap(cam.hourlyPackages),
    dailyPackages: sanitizePackageMap(cam.dailyPackages),
    updatedAt: new Date().toISOString(),
  };

  if (db) {
    try {
      await setDoc(doc(db, 'cameras', cleaned.id), serializeCameraForCloud(cleaned));
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `cameras/${cleaned.id}`);
    }
  }

  const cameras = readCamerasDb();
  const idx = cameras.findIndex((c) => c.id === cleaned.id);
  if (idx >= 0) cameras[idx] = cleaned;
  else cameras.push(cleaned);
  writeCamerasDb(cameras);
}

export async function updateCameraBlemishAdmin(
  cameraId: string,
  blemishNote: string,
): Promise<CameraItem> {
  assertAdminUnlocked();
  const cleanNote = clampStr(blemishNote, BLUEPRINT_LIMITS.blemishNoteMax);

  if (db) {
    try {
      const docId = sanitizeId(cameraId);
      const snap = await getDoc(doc(db, 'cameras', docId));
      if (!snap.exists()) throw new Error('ไม่พบรุ่นกล้องที่ต้องการบันทึกตำหนิ');
      const base = normalizeCameraFromCloud({ ...(snap.data() as CameraItem), id: docId });
      const nextCam: CameraItem = {
        ...base,
        blemishNote: cleanNote,
        updatedAt: new Date().toISOString(),
      };
      await setDoc(doc(db, 'cameras', docId), serializeCameraForCloud(nextCam));
      const localCams = readCamerasDb();
      const idx = localCams.findIndex((c) => c.id === docId);
      if (idx >= 0) localCams[idx] = nextCam;
      else localCams.push(nextCam);
      writeCamerasDb(localCams);
      return nextCam;
    } catch (err) {
      if (err instanceof Error && err.message.includes('ไม่พบรุ่นกล้อง')) throw err;
      handleFirestoreError(err, OperationType.WRITE, `cameras/${cameraId}`);
    }
  }

  const cameras = readCamerasDb();
  const idx = cameras.findIndex((c) => c.id === cameraId);
  if (idx < 0) throw new Error('ไม่พบรุ่นกล้องที่ต้องการบันทึกตำหนิ');
  const nextCam: CameraItem = {
    ...cameras[idx],
    blemishNote: cleanNote,
    updatedAt: new Date().toISOString(),
  };
  cameras[idx] = nextCam;
  writeCamerasDb(cameras);
  return nextCam;
}

export async function updateCameraRealPhotosAdmin(
  cameraId: string,
  images: string[],
): Promise<CameraItem> {
  assertAdminUnlocked();
  const cleanImages = sanitizeRealCameraImages(images);

  if (db) {
    try {
      const docId = sanitizeId(cameraId);
      const snap = await getDoc(doc(db, 'cameras', docId));
      if (!snap.exists()) throw new Error('ไม่พบรุ่นกล้องที่ต้องการแนบรูปจริง');
      const target = normalizeCameraFromCloud({ ...(snap.data() as CameraItem), id: docId });
      const nextCam: CameraItem = {
        ...target,
        realCameraImages: cleanImages,
        updatedAt: new Date().toISOString(),
      };
      await setDoc(doc(db, 'cameras', docId), serializeCameraForCloud(nextCam));
      const localCams = readCamerasDb();
      const idx = localCams.findIndex((c) => c.id === docId);
      if (idx >= 0) localCams[idx] = nextCam;
      else localCams.push(nextCam);
      writeCamerasDb(sortCamerasCatalog(localCams));
      return nextCam;
    } catch (err) {
      if (err instanceof Error && err.message.includes('ไม่พบรุ่นกล้อง')) throw err;
      handleFirestoreError(err, OperationType.WRITE, `cameras/${cameraId}`);
    }
  }

  const cameras = readCamerasDb();
  const idx = cameras.findIndex((c) => c.id === cameraId);
  if (idx < 0) throw new Error('ไม่พบรุ่นกล้องที่ต้องการแนบรูปจริง');
  const nextCam: CameraItem = {
    ...cameras[idx],
    realCameraImages: cleanImages,
    updatedAt: new Date().toISOString(),
  };
  cameras[idx] = nextCam;
  writeCamerasDb(cameras);
  return nextCam;
}

export async function toggleCameraActiveAdmin(cameraId: string): Promise<CameraItem> {
  assertAdminUnlocked();

  if (db) {
    try {
      const docId = sanitizeId(cameraId);
      const snap = await getDoc(doc(db, 'cameras', docId));
      if (!snap.exists()) throw new Error('ไม่พบรุ่นกล้องที่ต้องการอัปเดตสถานะ');
      const current = normalizeCameraFromCloud({ ...(snap.data() as CameraItem), id: docId });
      const nextActive = current.isActive === false;
      const nextCam: CameraItem = {
        ...current,
        isActive: nextActive,
        updatedAt: new Date().toISOString(),
      };
      await setDoc(doc(db, 'cameras', docId), serializeCameraForCloud(nextCam));
      const localCams = readCamerasDb();
      const idx = localCams.findIndex((c) => c.id === docId);
      if (idx >= 0) localCams[idx] = nextCam;
      else localCams.push(nextCam);
      writeCamerasDb(sortCamerasCatalog(localCams));
      return nextCam;
    } catch (err) {
      if (err instanceof Error && err.message.includes('ไม่พบรุ่นกล้อง')) throw err;
      handleFirestoreError(err, OperationType.WRITE, `cameras/${cameraId}`);
    }
  }

  const cameras = readCamerasDb();
  const idx = cameras.findIndex((c) => c.id === cameraId);
  if (idx < 0) throw new Error('ไม่พบรุ่นกล้องที่ต้องการอัปเดตสถานะ');
  const current = cameras[idx];
  const nextCam: CameraItem = {
    ...current,
    isActive: current.isActive === false,
    updatedAt: new Date().toISOString(),
  };
  cameras[idx] = nextCam;
  writeCamerasDb(cameras);
  return nextCam;
}

export async function deleteCameraAdmin(cameraId: string): Promise<void> {
  assertAdminUnlocked();
  const docId = sanitizeId(cameraId);
  if (db) {
    try {
      const snap = await getDocs(query(collection(db, 'cameras'), limit(60)));
      if (snap.size <= 1) {
        throw new Error('ไม่สามารถลบกล้องรุ่นสุดท้ายได้ ต้องมีกล้องอย่างน้อย 1 รุ่นในระบบ');
      }
      await deleteDoc(doc(db, 'cameras', docId));
      const remainingLocal = readCamerasDb().filter((c) => c.id !== cameraId && c.id !== docId);
      if (remainingLocal.length > 0) {
        writeCamerasDb(remainingLocal);
      }
      return;
    } catch (err) {
      if (err instanceof Error && err.message.includes('ไม่สามารถลบกล้องรุ่นสุดท้าย')) throw err;
      handleFirestoreError(err, OperationType.DELETE, `cameras/${cameraId}`);
    }
  }
  const cameras = readCamerasDb().filter((c) => c.id !== cameraId && c.id !== docId);
  if (cameras.length === 0) {
    throw new Error('ไม่สามารถลบกล้องรุ่นสุดท้ายได้ ต้องมีกล้องอย่างน้อย 1 รุ่นในระบบ');
  }
  writeCamerasDb(cameras);
}

export async function syncPosterCatalogAdmin(): Promise<{ updated: number; created: number }> {
  assertAdminUnlocked();
  let updated = 0;
  let created = 0;

  if (db) {
    try {
      const [snap, slotSnap] = await Promise.all([
        getDocs(query(collection(db, 'cameras'), limit(60))),
        getDocs(query(collection(db, 'availability'), limit(200))),
      ]);
      const map = new Map<string, CameraItem>(
        snap.docs.map((d) => [d.id, normalizeCameraFromCloud({ ...(d.data() as CameraItem), id: d.id })]),
      );
      const openLegacyCamIds = new Set<string>();
      for (const d of slotSnap.docs) {
        const s = d.data() as AvailabilitySlot;
        if (s.status !== 'cancelled' && s.status !== 'completed') {
          openLegacyCamIds.add(s.cameraId);
        }
      }
      const legacy115 = map.get('cam_canon_ixus_115_hs');
      const legacy80 = map.get('cam_canon_ixus_80_is');

      const batch = writeBatch(db);
      for (const def of DEFAULT_CAMERAS) {
        const prev = map.get(def.id);
        if (prev) {
          const keepCustomImg =
            prev.imageUrl &&
            (prev.imageUrl.startsWith('data:image/') || prev.imageUrl.startsWith('https://')) &&
            !isLegacyPlaceholderCameraImage(prev.imageUrl)
              ? prev.imageUrl
              : '';
          const merged: CameraItem = {
            ...prev,
            name: def.name,
            brand: def.brand,
            category: def.category,
            description: def.description,
            specs: def.specs,
            toneNote: prev.toneNote || def.toneNote,
            blemishNote: prev.blemishNote || '',
            realCameraImages: sanitizeRealCameraImages(prev.realCameraImages),
            imageUrl: keepCustomImg || def.imageUrl,
            hourlyRate: def.hourlyRate,
            dailyRate: def.dailyRate,
            hourlyPackages: def.hourlyPackages ? { ...def.hourlyPackages } : prev.hourlyPackages,
            dailyPackages: def.dailyPackages ? { ...def.dailyPackages } : prev.dailyPackages,
            depositAmount: def.depositAmount,
            isActive: typeof prev.isActive === 'boolean' ? prev.isActive : true,
          };
          batch.set(doc(db, 'cameras', def.id), serializeCameraForCloud(merged));
          map.set(def.id, merged);
          updated += 1;
        } else {
          let createdItem: CameraItem = { ...def };
          if ((def.id === 'cam_canon_ixus_115_hs_blue' || def.id === 'cam_canon_ixus_115_hs_black') && legacy115) {
            createdItem = {
              ...def,
              isActive: legacy115.isActive,
              blemishNote: legacy115.blemishNote || '',
              realCameraImages: sanitizeRealCameraImages(legacy115.realCameraImages),
            };
          } else if ((def.id === 'cam_canon_ixus_80_is_pink' || def.id === 'cam_canon_ixus_80_is_blue') && legacy80) {
            createdItem = {
              ...def,
              isActive: legacy80.isActive,
              blemishNote: legacy80.blemishNote || '',
              realCameraImages: sanitizeRealCameraImages(legacy80.realCameraImages),
            };
          }
          batch.set(doc(db, 'cameras', def.id), serializeCameraForCloud(createdItem));
          map.set(def.id, createdItem);
          created += 1;
        }
      }
      if (legacy115 && !openLegacyCamIds.has('cam_canon_ixus_115_hs')) {
        batch.delete(doc(db, 'cameras', 'cam_canon_ixus_115_hs'));
        map.delete('cam_canon_ixus_115_hs');
      }
      if (legacy80 && !openLegacyCamIds.has('cam_canon_ixus_80_is')) {
        batch.delete(doc(db, 'cameras', 'cam_canon_ixus_80_is'));
        map.delete('cam_canon_ixus_80_is');
      }
      await batch.commit();
      writeCamerasDb(sortCamerasCatalog(Array.from(map.values())));
      return { updated, created };
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'cameras');
    }
  }

  const existing = readCamerasDb();
  const map = new Map(existing.map((c) => [c.id, c]));
  const legacy115 = map.get('cam_canon_ixus_115_hs');
  const legacy80 = map.get('cam_canon_ixus_80_is');
  for (const def of DEFAULT_CAMERAS) {
    const prev = map.get(def.id);
    if (prev) {
      const keepPrevImg = prev.imageUrl && !isLegacyPlaceholderCameraImage(prev.imageUrl) ? prev.imageUrl : '';
      map.set(def.id, {
        ...prev,
        name: def.name,
        brand: def.brand,
        category: def.category,
        description: def.description,
        specs: def.specs,
        toneNote: prev.toneNote || def.toneNote,
        blemishNote: prev.blemishNote || '',
        realCameraImages: sanitizeRealCameraImages(prev.realCameraImages),
        imageUrl: keepPrevImg || def.imageUrl,
        hourlyRate: def.hourlyRate,
        dailyRate: def.dailyRate,
        hourlyPackages: def.hourlyPackages ? { ...def.hourlyPackages } : prev.hourlyPackages,
        dailyPackages: def.dailyPackages ? { ...def.dailyPackages } : prev.dailyPackages,
        depositAmount: def.depositAmount,
        isActive: typeof prev.isActive === 'boolean' ? prev.isActive : true,
        updatedAt: new Date().toISOString(),
      });
      updated += 1;
    } else {
      const fallbackPrev =
        (def.id === 'cam_canon_ixus_115_hs_blue' || def.id === 'cam_canon_ixus_115_hs_black')
          ? legacy115
          : (def.id === 'cam_canon_ixus_80_is_pink' || def.id === 'cam_canon_ixus_80_is_blue')
            ? legacy80
            : undefined;
      map.set(def.id, {
        ...def,
        isActive: fallbackPrev ? fallbackPrev.isActive : def.isActive,
        blemishNote: fallbackPrev?.blemishNote || '',
        realCameraImages: sanitizeRealCameraImages(fallbackPrev?.realCameraImages),
        updatedAt: new Date().toISOString(),
      });
      created += 1;
    }
  }
  map.delete('cam_canon_ixus_115_hs');
  map.delete('cam_canon_ixus_80_is');

  writeCamerasDb(sortCamerasCatalog(Array.from(map.values())));
  return { updated, created };
}

export async function clearAllCameraImagesAdmin(): Promise<number> {
  assertAdminUnlocked();
  if (db) {
    try {
      const snap = await getDocs(query(collection(db, 'cameras'), limit(60)));
      const batch = writeBatch(db);
      let count = 0;
      for (const d of snap.docs) {
        const cam = normalizeCameraFromCloud({ ...(d.data() as CameraItem), id: d.id });
        if (cam.imageUrl && !isLegacyPlaceholderCameraImage(cam.imageUrl)) {
          count += 1;
        }
        batch.set(doc(db, 'cameras', d.id), serializeCameraForCloud({ ...cam, imageUrl: '' }));
      }
      await batch.commit();
      return count;
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'cameras');
    }
  }
  const cameras = readCamerasDb();
  let count = 0;
  const next = cameras.map((c) => {
    const hadImg = Boolean(c.imageUrl && !isLegacyPlaceholderCameraImage(c.imageUrl));
    if (hadImg) count += 1;
    return { ...c, imageUrl: '', updatedAt: new Date().toISOString() };
  });
  writeCamerasDb(next);
  return count;
}

export async function confirmBookingDepositAdmin(orderId: string): Promise<void> {
  assertAdminUnlocked();
  const authHeaders = await getAdminAuthHeaders();
  const apiRes = await fetchJsonApi<{ ok?: boolean }>(
    `/api/bookings/${encodeURIComponent(orderId)}`,
    {
      method: 'PATCH',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'toggle_deposit' }),
    },
    12000,
  );
  if (apiRes.ok) return;
  if (!apiRes.unavailable) {
    throw new Error(`อัปเดตมัดจำผ่าน /api/bookings ไม่สำเร็จ (${apiRes.reason})`);
  }
  const nowIso = new Date().toISOString();
  if (db) {
    try {
      const snap = await getDoc(doc(db, 'bookings', orderId));
      if (!snap.exists()) throw new Error('ไม่พบออเดอร์');
      const current = snap.data() as BookingOrder;
      const nextPaid = !current.depositPaid;
      await updateDoc(doc(db, 'bookings', orderId), {
        depositPaid: nextPaid,
        depositStatus: nextPaid ? 'paid_held' : 'pending_verify',
        depositPaidAt: nextPaid ? nowIso : '',
        status: nextPaid && current.status === 'pending' ? 'confirmed' : current.status,
        updatedAt: serverTimestamp(),
      });
      return;
    } catch (err) {
      if (err instanceof Error && err.message.includes('ไม่พบออเดอร์')) throw err;
      handleFirestoreError(err, OperationType.UPDATE, `bookings/${orderId}`);
    }
  }

  const orders = readOrdersDb();
  const idx = orders.findIndex((o) => o.id === orderId);
  if (idx < 0) throw new Error('ไม่พบออเดอร์');
  orders[idx] = {
    ...orders[idx],
    depositPaid: true,
    depositStatus: 'paid_held',
    depositPaidAt: nowIso,
    status: orders[idx].status === 'pending' ? 'confirmed' : orders[idx].status,
    updatedAt: nowIso,
  };
  writeOrdersDb(orders);
}

export async function updateBookingStatusAdmin(
  orderId: string,
  nextStatus: BookingStatus,
  adminNote?: string,
): Promise<void> {
  assertAdminUnlocked();
  const authHeaders = await getAdminAuthHeaders();
  const apiRes = await fetchJsonApi<{ ok?: boolean }>(
    `/api/bookings/${encodeURIComponent(orderId)}`,
    {
      method: 'PATCH',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'status', status: nextStatus, adminNote }),
    },
    12000,
  );
  if (apiRes.ok) return;
  if (!apiRes.unavailable) {
    throw new Error(`อัปเดตสถานะคิวผ่าน /api/bookings ไม่สำเร็จ (${apiRes.reason})`);
  }
  const nowIso = new Date().toISOString();

  if (db) {
    try {
      const orderSnap = await getDoc(doc(db, 'bookings', orderId));
      if (!orderSnap.exists()) throw new Error('ไม่พบออเดอร์');
      const order = orderSnap.data() as BookingOrder;
      const prevStatus = order.status;

      const orderUpdate: Record<string, unknown> = {
        status: nextStatus,
        updatedAt: serverTimestamp(),
      };
      if (adminNote !== undefined) {
        orderUpdate.adminNote = clampStr(adminNote, BLUEPRINT_LIMITS.adminNoteMax);
      }
      if (nextStatus === 'confirmed' || nextStatus === 'active') {
        orderUpdate.depositPaid = true;
        if (order.depositStatus === 'pending_verify' || !order.depositStatus) {
          orderUpdate.depositStatus = 'paid_held';
          orderUpdate.depositPaidAt = order.depositPaidAt || nowIso;
        }
      }
      if (nextStatus === 'returned') {
        orderUpdate.depositPaid = true;
        orderUpdate.depositStatus = 'refunded';
        orderUpdate.depositRefundedAt = nowIso;
      }

      const batch = writeBatch(db);

      // Award/deduct points & stamp when returned for the first time
      if (nextStatus === 'returned' && !order.pointsAwarded) {
        const settings = await fetchStoreSettingsOnce();
        const cleanPhone = normalizeThaiPhone(order.phone || '');
        const phoneHash = order.phoneHash || (cleanPhone.length >= 8 ? await sha256Hex(cleanPhone) : '');
        const earnedPts = order.rentalType === 'daily' ? Math.max(1, order.pointsEarned || settings.dailyPointsEarned || 1) : 0;
        const earnedStamps = 1;
        const stampsReq = Math.max(1, settings.stampsForFreeRental ?? 5);

        let memberDoc: MemberProfile | null = null;
        if (cleanPhone.length >= 8) {
          const mSnap = await getDocs(
            query(collection(db, 'members'), where('phone', '==', cleanPhone), limit(1)),
          );
          if (!mSnap.empty) {
            const d = mSnap.docs[0];
            memberDoc = { ...(d.data() as MemberProfile), uid: d.id };
          }
        }
        const netRev = getBookingNetRentalPrice(order);
        if (memberDoc) {
          const prevPts = Math.max(0, memberDoc.points || 0);
          const prevStamps = Math.max(0, memberDoc.stamps || 0);
          const nextPts = Math.max(0, prevPts - (order.pointsRedeemed || 0)) + earnedPts;
          const nextStamps = Math.max(0, prevStamps - (order.usedFreeSixth ? stampsReq : 0)) + earnedStamps;
          const nextSpent = (memberDoc.totalSpent || 0) + netRev;
          memberDoc = {
            ...memberDoc,
            displayName: order.customerName || memberDoc.displayName,
            phone: cleanPhone || memberDoc.phone,
            phoneHash: phoneHash || memberDoc.phoneHash,
            socialHandle: order.socialHandle || memberDoc.socialHandle,
            points: nextPts,
            stamps: nextStamps,
            totalOrders: (memberDoc.totalOrders || 0) + 1,
            totalSpent: nextSpent,
            tier: computeMemberTier(nextSpent),
          };
        } else {
          memberDoc = {
            uid: sanitizeId(`mem_${cleanPhone || order.customerUid}`),
            displayName: clampStr(order.customerName, BLUEPRINT_LIMITS.nameMax),
            email: '',
            phone: cleanPhone,
            phoneHash,
            socialHandle: order.socialHandle,
            points: earnedPts,
            stamps: earnedStamps,
            totalOrders: 1,
            totalSpent: netRev,
            tier: computeMemberTier(netRev),
          };
        }
        await syncMemberAndPassCloud(memberDoc);
        orderUpdate.pointsAwarded = true;
      }

      // Sync camera units/batteries when activating/returning
      const camSnap = await getDoc(doc(db, 'cameras', order.cameraId));
      if (camSnap.exists()) {
        const cam = normalizeCameraFromCloud({ ...(camSnap.data() as CameraItem), id: order.cameraId });
        const battUsed = 1 + Math.max(0, order.extraBatteries || 0);
        let nextAvailUnits = cam.availableUnits;
        let nextAvailBat = cam.batteriesAvailable;
        if (nextStatus === 'active' && prevStatus !== 'active') {
          nextAvailUnits = Math.max(0, cam.availableUnits - 1);
          nextAvailBat = Math.max(0, cam.batteriesAvailable - battUsed);
        } else if ((nextStatus === 'returned' || nextStatus === 'cancelled') && prevStatus === 'active') {
          nextAvailUnits = Math.min(cam.totalUnits, cam.availableUnits + 1);
          nextAvailBat = Math.min(cam.batteriesTotal, cam.batteriesAvailable + battUsed);
        }
        if (nextAvailUnits !== cam.availableUnits || nextAvailBat !== cam.batteriesAvailable) {
          batch.set(
            doc(db, 'cameras', order.cameraId),
            serializeCameraForCloud({
              ...cam,
              availableUnits: nextAvailUnits,
              batteriesAvailable: nextAvailBat,
            }),
          );
        }
      }

      // Sync slot status
      const slotStatus: AvailabilitySlot['status'] =
        nextStatus === 'active'
          ? 'active'
          : nextStatus === 'returned'
            ? 'completed'
            : nextStatus === 'cancelled'
              ? 'cancelled'
              : 'reserved';
      const slotId = `slot_${orderId}`;
      const slotSnap = await getDoc(doc(db, 'availability', slotId));
      if (slotSnap.exists()) {
        batch.update(doc(db, 'availability', slotId), { status: slotStatus });
      }

      batch.update(doc(db, 'bookings', orderId), orderUpdate);
      await batch.commit();

      // Auto-archive verified ID card & selfie so returning customers only need to attach payment slip next time
      if (
        (nextStatus === 'confirmed' || nextStatus === 'active' || nextStatus === 'returned') &&
        order.idCardImage?.length >= 20 &&
        order.selfieWithIdImage?.length >= 20 &&
        normalizeThaiPhone(order.phone || '').length >= BLUEPRINT_LIMITS.phoneMin
      ) {
        try {
          await saveOrderKycToArchiveAdmin(order);
        } catch {
          // Non-blocking: order status update already committed
        }
      }
      return;
    } catch (err) {
      if (err instanceof Error && err.message.includes('ไม่พบออเดอร์')) throw err;
      handleFirestoreError(err, OperationType.UPDATE, `bookings/${orderId}`);
    }
  }

  const orders = readOrdersDb();
  const slots = readSlotsDb();
  const members = readMembersDb();
  const cameras = readCamerasDb();
  const settings = readSettingsDb();

  const idx = orders.findIndex((o) => o.id === orderId);
  if (idx < 0) throw new Error('ไม่พบออเดอร์');

  const order = { ...orders[idx] };
  const prevStatus = order.status;
  order.status = nextStatus;
  if (adminNote !== undefined) {
    order.adminNote = clampStr(adminNote, BLUEPRINT_LIMITS.adminNoteMax);
  }
  if (nextStatus === 'confirmed' || nextStatus === 'active') {
    order.depositPaid = true;
    if (order.depositStatus === 'pending_verify' || !order.depositStatus) {
      order.depositStatus = 'paid_held';
      order.depositPaidAt = order.depositPaidAt || nowIso;
    }
  }
  if (nextStatus === 'returned') {
    order.depositPaid = true;
    order.depositStatus = 'refunded';
    order.depositRefundedAt = nowIso;
  }

  if (nextStatus === 'returned' && !order.pointsAwarded) {
    const memberIdx = members.findIndex(
      (m) => m.uid === order.customerUid || normalizeThaiPhone(m.phone || '') === normalizeThaiPhone(order.phone),
    );
    const earnedPts = order.rentalType === 'daily' ? Math.max(1, order.pointsEarned || settings.dailyPointsEarned || 1) : 0;
    const earnedStamps = 1;
    if (memberIdx >= 0) {
      const m = { ...members[memberIdx] };
      m.points = (m.points || 0) + earnedPts;
      m.stamps = (m.stamps || 0) + earnedStamps;
      m.updatedAt = nowIso;
      members[memberIdx] = m;
    }
    order.pointsAwarded = true;
  }

  const camIdx = cameras.findIndex((c) => c.id === order.cameraId);
  if (camIdx >= 0) {
    const cam = { ...cameras[camIdx] };
    const battUsed = 1 + Math.max(0, order.extraBatteries || 0);
    if (nextStatus === 'active' && prevStatus !== 'active') {
      cam.availableUnits = Math.max(0, cam.availableUnits - 1);
      cam.batteriesAvailable = Math.max(0, cam.batteriesAvailable - battUsed);
    } else if ((nextStatus === 'returned' || nextStatus === 'cancelled') && prevStatus === 'active') {
      cam.availableUnits = Math.min(cam.totalUnits, cam.availableUnits + 1);
      cam.batteriesAvailable = Math.min(cam.batteriesTotal, cam.batteriesAvailable + battUsed);
    }
    cam.updatedAt = nowIso;
    cameras[camIdx] = cam;
  }

  const slotStatus: AvailabilitySlot['status'] =
    nextStatus === 'active'
      ? 'active'
      : nextStatus === 'returned'
        ? 'completed'
        : nextStatus === 'cancelled'
          ? 'cancelled'
          : 'reserved';

  const updatedSlots = slots.map((s) => (s.bookingId === orderId ? { ...s, status: slotStatus } : s));
  order.updatedAt = nowIso;
  orders[idx] = order;

  writeOrdersDb(orders);
  writeSlotsDb(updatedSlots);
  writeMembersDb(members);
  writeCamerasDb(cameras);
}

export async function acceptAndDeleteBookingAdmin(orderId: string): Promise<void> {
  assertAdminUnlocked();
  const authHeaders = await getAdminAuthHeaders();
  const encodedId = encodeURIComponent(orderId);

  const patchRes = await fetchJsonApi<{ ok?: boolean }>(
    `/api/bookings/${encodedId}`,
    {
      method: 'PATCH',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'status',
        status: 'confirmed',
        adminNote: 'รับคิวและลบออกจากรายการแล้ว',
      }),
    },
    12000,
  );
  if (!patchRes.ok) {
    if (!patchRes.unavailable) {
      throw new Error(`รับคิวผ่าน /api/bookings/${orderId} ไม่สำเร็จ (${patchRes.reason})`);
    }
    // Safe fallback when /api/bookings backend is not deployed yet
    await updateBookingStatusAdmin(orderId, 'confirmed', 'รับคิวและลบออกจากรายการแล้ว');
    await completeInspectionRefundAndDeleteAdmin(orderId);
    return;
  }

  const delRes = await fetchJsonApi<{ ok?: boolean }>(
    `/api/bookings/${encodedId}`,
    {
      method: 'DELETE',
      headers: authHeaders,
    },
    12000,
  );
  if (!delRes.ok) {
    throw new Error(`รับคิวสำเร็จแล้ว แต่ลบผ่าน DELETE /api/bookings/${orderId} ไม่สำเร็จ (${delRes.reason})`);
  }

  activeReceiptTokens.delete(orderId);
  activeReceiptPhoneHashes.delete(orderId);
}

export async function completeInspectionRefundAndDeleteAdmin(orderId: string): Promise<void> {
  assertAdminUnlocked();
  const authHeaders = await getAdminAuthHeaders();
  const apiRes = await fetchJsonApi<{ ok?: boolean }>(
    `/api/bookings/${encodeURIComponent(orderId)}`,
    {
      method: 'DELETE',
      headers: authHeaders,
    },
    12000,
  );
  if (apiRes.ok) {
    activeReceiptTokens.delete(orderId);
    activeReceiptPhoneHashes.delete(orderId);
    return;
  }
  if (!apiRes.unavailable) {
    throw new Error(`ลบคิวผ่าน /api/bookings ไม่สำเร็จ (${apiRes.reason})`);
  }
  if (db) {
    try {
      const snap = await getDoc(doc(db, 'bookings', orderId));
      if (!snap.exists()) throw new Error('ไม่พบออเดอร์ที่ต้องการปิดงาน');
      const order = snap.data() as BookingOrder;
      if (order.status !== 'returned') {
        await updateBookingStatusAdmin(orderId, 'returned', 'เช็กกล้องเรียบร้อย · คืนมัดจำ ฿100 และจบงานแล้ว');
      }
      // Always preserve returning customer's ID card & selfie in Admin-only archive before deleting order
      if (
        order.idCardImage?.length >= 20 &&
        order.selfieWithIdImage?.length >= 20 &&
        normalizeThaiPhone(order.phone || '').length >= BLUEPRINT_LIMITS.phoneMin
      ) {
        try {
          await saveOrderKycToArchiveAdmin(order);
        } catch {
          // Non-blocking if archive already saved or phone invalid
        }
      }
      const [slotsSnap, condSnap] = await Promise.all([
        getDocs(query(collection(db, 'availability'), where('bookingId', '==', orderId), limit(10))),
        getDocs(query(collection(db, 'condition_submissions'), where('bookingId', '==', orderId), limit(20))),
      ]);
      const batch = writeBatch(db);
      batch.delete(doc(db, 'bookings', orderId));
      batch.delete(doc(db, 'booking_unit_photos', orderId));
      slotsSnap.docs.forEach((d) => batch.delete(d.ref));
      condSnap.docs.forEach((d) => batch.delete(d.ref));
      await batch.commit();
      activeReceiptTokens.delete(orderId);
      activeReceiptPhoneHashes.delete(orderId);
      return;
    } catch (err) {
      if (err instanceof Error && err.message.includes('ไม่พบออเดอร์')) throw err;
      handleFirestoreError(err, OperationType.DELETE, `bookings/${orderId}`);
    }
  }

  const orders = readOrdersDb();
  const idx = orders.findIndex((o) => o.id === orderId);
  if (idx < 0) throw new Error('ไม่พบออเดอร์ที่ต้องการปิดงาน');

  if (orders[idx].status !== 'returned') {
    await updateBookingStatusAdmin(orderId, 'returned', 'เช็กกล้องเรียบร้อย · คืนมัดจำ ฿100 และจบงานแล้ว');
  }

  const refreshedOrders = readOrdersDb().filter((o) => o.id !== orderId);
  const refreshedSlots = readSlotsDb().filter((s) => s.bookingId !== orderId);
  const unitMap = readUnitPhotosDb();
  delete unitMap[orderId];
  activeReceiptTokens.delete(orderId);
  activeReceiptPhoneHashes.delete(orderId);
  writeOrdersDb(refreshedOrders);
  writeSlotsDb(refreshedSlots);
  writeUnitPhotosDb(unitMap);
}

export async function updateBookingTrackingAdmin(
  orderId: string,
  data: {
    handoffMethod: HandoffMethod;
    deliveryStatus: DeliveryStatus;
    courierName: string;
    trackingNumber: string;
    grabTrackingUrl: string;
  },
): Promise<void> {
  assertAdminUnlocked();
  if (db) {
    try {
      await updateDoc(doc(db, 'bookings', orderId), {
        handoffMethod: data.handoffMethod,
        deliveryStatus: data.deliveryStatus,
        courierName: clampStr(data.courierName, BLUEPRINT_LIMITS.courierNameMax),
        trackingNumber: clampStr(data.trackingNumber, BLUEPRINT_LIMITS.trackingNumberMax),
        grabTrackingUrl: clampStr(data.grabTrackingUrl, BLUEPRINT_LIMITS.grabTrackingUrlMax),
        updatedAt: serverTimestamp(),
      });
      return;
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `bookings/${orderId}`);
    }
  }
  const orders = readOrdersDb();
  const idx = orders.findIndex((o) => o.id === orderId);
  if (idx < 0) throw new Error('ไม่พบออเดอร์ที่ต้องการบันทึกเลขพัสดุ');

  orders[idx] = {
    ...orders[idx],
    handoffMethod: data.handoffMethod,
    deliveryStatus: data.deliveryStatus,
    courierName: clampStr(data.courierName, BLUEPRINT_LIMITS.courierNameMax),
    trackingNumber: clampStr(data.trackingNumber, BLUEPRINT_LIMITS.trackingNumberMax),
    grabTrackingUrl: clampStr(data.grabTrackingUrl, BLUEPRINT_LIMITS.grabTrackingUrlMax),
    updatedAt: new Date().toISOString(),
  };
  writeOrdersDb(orders);
}

export async function savePromoAdmin(promo: PromoCode): Promise<void> {
  assertAdminUnlocked();
  const cleanCode = clampStr(promo.code.toUpperCase(), BLUEPRINT_LIMITS.promoCodeMax);
  if (!cleanCode) {
    throw new Error('กรุณากรอกรหัสโค้ดส่วนลด');
  }
  const nextPromoId = sanitizeId(promo.id || `promo_${cleanCode.toLowerCase()}`);
  const amount = Math.max(1, Math.min(50000, Math.round(promo.discountAmount)));
  const dType = promo.discountType === 'percent' ? 'percent' : 'fixed';
  const label = clampStr(promo.label || '', BLUEPRINT_LIMITS.promoLabelMax);
  const isActive = Boolean(promo.isActive);

  if (db) {
    try {
      await setDoc(doc(db, 'promos', nextPromoId), {
        id: nextPromoId,
        code: cleanCode,
        discountType: dType,
        discountAmount: amount,
        label,
        isActive,
        updatedAt: serverTimestamp(),
      });
      return;
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `promos/${nextPromoId}`);
    }
  }

  const promos = readPromosDb();
  const nextPromo: PromoCode = {
    id: nextPromoId,
    code: cleanCode,
    discountType: dType,
    discountAmount: amount,
    label,
    isActive,
    updatedAt: new Date().toISOString(),
  };
  const idx = promos.findIndex((p) => p.id === nextPromo.id || p.code === nextPromo.code);
  if (idx >= 0) promos[idx] = nextPromo;
  else promos.push(nextPromo);
  writePromosDb(promos);
}

export async function deletePromoAdmin(promoId: string): Promise<void> {
  assertAdminUnlocked();
  if (db) {
    try {
      await deleteDoc(doc(db, 'promos', promoId));
      return;
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `promos/${promoId}`);
    }
  }
  writePromosDb(readPromosDb().filter((p) => p.id !== promoId));
}

export async function disableAllPromosAdmin(): Promise<number> {
  assertAdminUnlocked();
  if (db) {
    try {
      const snap = await getDocs(query(collection(db, 'promos'), limit(60)));
      const batch = writeBatch(db);
      let count = 0;
      for (const d of snap.docs) {
        const p = d.data() as PromoCode;
        if (p.isActive) {
          count += 1;
          batch.update(d.ref, { isActive: false, updatedAt: serverTimestamp() });
        }
      }
      if (count > 0) await batch.commit();
      return count;
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, 'promos');
    }
  }
  const promos = readPromosDb();
  let count = 0;
  const next = promos.map((p) => {
    if (p.isActive) count += 1;
    return { ...p, isActive: false, updatedAt: new Date().toISOString() };
  });
  writePromosDb(next);
  return count;
}

export async function saveStoreSettingsAdmin(settings: StorePublicSettings): Promise<void> {
  assertAdminUnlocked();
  const cleaned = normalizeStoreSettingsFromCloud(settings);

  if (db) {
    try {
      await setDoc(doc(db, 'settings', 'store_public'), serializeStoreSettingsForCloud(cleaned));
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'settings/store_public');
    }
  }

  writeSettingsDb(cleaned);
}

export async function upsertReturningCustomerAdmin(input: {
  displayName: string;
  phone: string;
  socialHandle: string;
  stamps: number;
  points: number;
  tier: MemberTier;
}): Promise<MemberProfile> {
  assertAdminUnlocked();
  const cleanPhone = normalizeThaiPhone(input.phone);
  if (cleanPhone.length < BLUEPRINT_LIMITS.phoneMin) {
    throw new Error('กรุณากรอกเบอร์โทรลูกค้าให้ถูกต้อง');
  }
  const phoneHash = await sha256Hex(cleanPhone);
  const nowIso = new Date().toISOString();

  if (db) {
    try {
      const existingSnap = await getDocs(
        query(collection(db, 'members'), where('phone', '==', cleanPhone), limit(1)),
      );
      let member: MemberProfile;
      if (!existingSnap.empty) {
        const d = existingSnap.docs[0];
        const prev = d.data() as MemberProfile;
        member = {
          ...prev,
          uid: d.id,
          displayName: clampStr(input.displayName, BLUEPRINT_LIMITS.nameMax) || prev.displayName,
          phone: cleanPhone,
          phoneHash,
          socialHandle: clampStr(input.socialHandle, BLUEPRINT_LIMITS.socialHandleMax) || prev.socialHandle,
          stamps: Math.max(0, Math.min(20, Math.round(input.stamps))),
          points: Math.max(0, Math.round(input.points)),
          tier: input.tier,
          updatedAt: nowIso,
        };
      } else {
        member = {
          uid: sanitizeId(`mem_${cleanPhone}`),
          displayName: clampStr(input.displayName, BLUEPRINT_LIMITS.nameMax) || `ลูกค้า ${cleanPhone}`,
          email: '',
          phone: cleanPhone,
          phoneHash,
          socialHandle: clampStr(input.socialHandle, BLUEPRINT_LIMITS.socialHandleMax),
          stamps: Math.max(0, Math.min(20, Math.round(input.stamps))),
          points: Math.max(0, Math.round(input.points)),
          totalOrders: Math.max(0, Math.round(input.stamps)),
          totalSpent: 0,
          tier: input.tier,
          updatedAt: nowIso,
        };
      }
      await syncMemberAndPassCloud(member);
      return member;
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'members');
    }
  }

  const members = readMembersDb();
  const idx = members.findIndex((m) => normalizeThaiPhone(m.phone || '') === cleanPhone);
  if (idx >= 0) {
    const updated: MemberProfile = {
      ...members[idx],
      displayName: clampStr(input.displayName, BLUEPRINT_LIMITS.nameMax) || members[idx].displayName,
      phone: cleanPhone,
      socialHandle: clampStr(input.socialHandle, BLUEPRINT_LIMITS.socialHandleMax) || members[idx].socialHandle,
      stamps: Math.max(0, Math.round(input.stamps)),
      points: Math.max(0, Math.round(input.points)),
      tier: input.tier,
      updatedAt: nowIso,
    };
    members[idx] = updated;
    writeMembersDb(members);
    return updated;
  }

  const created: MemberProfile = {
    uid: `mem_${cleanPhone}_${Date.now().toString(36)}`,
    displayName: clampStr(input.displayName, BLUEPRINT_LIMITS.nameMax) || `ลูกค้า ${cleanPhone}`,
    email: '',
    phone: cleanPhone,
    socialHandle: clampStr(input.socialHandle, BLUEPRINT_LIMITS.socialHandleMax),
    stamps: Math.max(0, Math.round(input.stamps)),
    points: Math.max(0, Math.round(input.points)),
    totalOrders: Math.max(0, Math.round(input.stamps)),
    totalSpent: 0,
    tier: input.tier,
    updatedAt: nowIso,
  };
  members.unshift(created);
  writeMembersDb(members);
  return created;
}

export async function adjustMemberPointsAdmin(uid: string, deltaPoints: number): Promise<void> {
  assertAdminUnlocked();
  if (db) {
    try {
      const snap = await getDoc(doc(db, 'members', uid));
      if (!snap.exists()) throw new Error('ไม่พบข้อมูลสมาชิกรายนี้');
      const m = snap.data() as MemberProfile;
      const updated: MemberProfile = {
        ...m,
        uid,
        points: Math.max(0, (m.points || 0) + Math.round(deltaPoints)),
      };
      await syncMemberAndPassCloud(updated);
      return;
    } catch (err) {
      if (err instanceof Error && err.message.includes('ไม่พบข้อมูลสมาชิก')) throw err;
      handleFirestoreError(err, OperationType.UPDATE, `members/${uid}`);
    }
  }
  const members = readMembersDb();
  const idx = members.findIndex((m) => m.uid === uid);
  if (idx < 0) throw new Error('ไม่พบข้อมูลสมาชิกรายนี้');
  members[idx] = {
    ...members[idx],
    points: Math.max(0, (members[idx].points || 0) + Math.round(deltaPoints)),
    updatedAt: new Date().toISOString(),
  };
  writeMembersDb(members);
}

export async function adjustMemberStampsAdmin(uid: string, deltaStamps: number): Promise<void> {
  assertAdminUnlocked();
  if (db) {
    try {
      const snap = await getDoc(doc(db, 'members', uid));
      if (!snap.exists()) throw new Error('ไม่พบข้อมูลสมาชิกรายนี้');
      const m = snap.data() as MemberProfile;
      const updated: MemberProfile = {
        ...m,
        uid,
        stamps: Math.max(0, Math.min(20, (m.stamps || 0) + Math.round(deltaStamps))),
      };
      await syncMemberAndPassCloud(updated);
      return;
    } catch (err) {
      if (err instanceof Error && err.message.includes('ไม่พบข้อมูลสมาชิก')) throw err;
      handleFirestoreError(err, OperationType.UPDATE, `members/${uid}`);
    }
  }
  const members = readMembersDb();
  const idx = members.findIndex((m) => m.uid === uid);
  if (idx < 0) throw new Error('ไม่พบข้อมูลสมาชิกรายนี้');
  members[idx] = {
    ...members[idx],
    stamps: Math.max(0, (members[idx].stamps || 0) + Math.round(deltaStamps)),
    updatedAt: new Date().toISOString(),
  };
  writeMembersDb(members);
}

export async function createManualBookingAdmin(input: {
  cameraId: string;
  customerName?: string;
  phone?: string;
  socialHandle?: string;
  rentalType: RentalType;
  dateKey: string;
  startHour: number;
  startMinute?: number;
  durationCount: number;
  totalPrice?: number;
  extraBatteries?: number;
  rentReflex?: boolean;
  status: 'confirmed' | 'active';
  handoffMethod?: HandoffMethod;
  adminNote?: string;
}): Promise<BookingOrder> {
  assertAdminUnlocked();
  if (!DATE_KEY_PATTERN.test(input.dateKey)) {
    throw new Error('กรุณาเลือกวันที่เริ่มเช่าให้ถูกต้อง');
  }
  const safeDurationCount = Math.max(
    1,
    Math.min(BLUEPRINT_LIMITS.durationMax, Math.round(Number(input.durationCount) || 1)),
  );
  const safeExtraBatteries = Math.max(
    0,
    Math.min(BLUEPRINT_LIMITS.extraBatteriesMax, Math.round(Number(input.extraBatteries) || 0)),
  );
  const safeHandoffMethod: HandoffMethod = input.handoffMethod || 'grab';
  const dt = computeReturnDateTime(
    input.dateKey,
    Number(input.startHour) || 0,
    input.rentalType === 'hourly' ? 'hourly' : 'daily',
    safeDurationCount,
    Number(input.startMinute) || 0,
  );
  const isShipping = safeHandoffMethod === 'shipping';
  const transit = isShipping ? computeShippingTransitDates(input.dateKey, dt.returnDateKey) : null;
  const queueStartIso = transit ? transit.queueStartIso : dt.startIso;
  const queueEndIso = transit ? transit.queueEndIso : dt.endIso;
  const nowIso = new Date().toISOString();
  const bookingId = `adm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
  const rawPhone = normalizeThaiPhone(input.phone || '');
  const cleanPhone = rawPhone.length >= BLUEPRINT_LIMITS.phoneMin ? rawPhone : '0000000000';
  const safeCustomerName =
    clampStr(input.customerName || '', BLUEPRINT_LIMITS.nameMax) || 'แอดมินลงคิว (หน้าร้าน / แชท)';
  const safeSocialHandle =
    clampStr(input.socialHandle || '', BLUEPRINT_LIMITS.socialHandleMax) || '-';
  const safeSubtotal = Number.isFinite(Number(input.totalPrice))
    ? Math.max(0, Math.round(Number(input.totalPrice)))
    : 0;

  if (db) {
    const [{ cameras }, slots, settings] = await Promise.all([
      fetchCamerasOnce(),
      fetchAllSlotsAdmin(),
      fetchStoreSettingsOnce(),
    ]);
    const cam = findCameraByIdOrThrow(input.cameraId, cameras);
    assertNoSlotOverlap({
      cameraId: cam.id,
      startIso: queueStartIso,
      endIso: queueEndIso,
      slots,
      cameras,
      allowInactiveCamera: true,
    });
    const safeCameraName = clampStr(cam.name || cam.id, BLUEPRINT_LIMITS.nameMax) || 'Camera';
    const shippingFee = isShipping ? Math.max(0, Number(settings.provincialShippingFee ?? 85) || 0) : 0;
    const depositAmount = Math.max(0, Number(cam.depositAmount ?? 100) || 0);
    const phoneHash = await sha256Hex(cleanPhone);

    const firestoreOrder = {
      id: bookingId,
      customerUid: `manual_${cleanPhone}`,
      customerEmail: '',
      customerName: safeCustomerName,
      phone: cleanPhone,
      phoneHash,
      socialPlatform: 'LINE' as const,
      socialHandle: safeSocialHandle,
      lineContacted: true,
      cameraId: cam.id,
      cameraName: safeCameraName,
      rentalType: input.rentalType === 'hourly' ? ('hourly' as const) : ('daily' as const),
      dateKey: input.dateKey,
      startIso: clampStr(dt.startIso, 40),
      endIso: clampStr(dt.endIso, 40),
      durationCount: safeDurationCount,
      extraBatteries: safeExtraBatteries,
      rentReflex: Boolean(input.rentReflex),
      reflexFee: 0,
      freeKeychainGift: qualifiesOver2DaysBonus(input.rentalType, safeDurationCount),
      isManualOfflineBooking: true,
      pointsRedeemed: 0,
      handoffMethod: safeHandoffMethod,
      shippingFee,
      deliveryStatus: 'preparing' as const,
      rulesAccepted: true,
      damageLiabilityAccepted: true,
      socialVerifiedAccepted: true,
      pdpaConsentAccepted: true,
      subtotal: safeSubtotal,
      discountAmount: 0,
      totalPrice: safeSubtotal + depositAmount,
      depositAmount,
      depositIncludedInTotal: true,
      depositPaid: true,
      depositStatus: 'paid_held' as const,
      depositPaidAt: nowIso,
      idCardImage: '',
      selfieWithIdImage: '',
      paymentSlipImage: '',
      status: input.status,
      pointsEarned: input.rentalType === 'daily' ? 1 : 0,
      pointsAwarded: false,
      adminNote: clampStr(input.adminNote || 'ลงคิวโดยแอดมิน', BLUEPRINT_LIMITS.adminNoteMax),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };

    const firestoreSlot = {
      id: `slot_${bookingId}`,
      cameraId: cam.id,
      cameraName: safeCameraName,
      bookingId,
      rentalType: input.rentalType === 'hourly' ? ('hourly' as const) : ('daily' as const),
      dateKey: input.dateKey,
      startIso: clampStr(queueStartIso, 40),
      endIso: clampStr(queueEndIso, 40),
      status: input.status === 'active' ? ('active' as const) : ('reserved' as const),
      customerUid: firestoreOrder.customerUid,
      createdAt: serverTimestamp(),
    };

    try {
      const batch = writeBatch(db);
      batch.set(doc(db, 'bookings', bookingId), firestoreOrder);
      batch.set(doc(db, 'availability', firestoreSlot.id), firestoreSlot);
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `bookings/${bookingId}`);
    }

    return {
      ...(firestoreOrder as unknown as BookingOrder),
      createdAt: nowIso,
      updatedAt: nowIso,
    };
  }

  const cameras = readCamerasDb();
  const slots = readSlotsDb();
  const orders = readOrdersDb();
  const settings = readSettingsDb();
  const cam = findCameraByIdOrThrow(input.cameraId, cameras);

  assertNoSlotOverlap({
    cameraId: cam.id,
    startIso: queueStartIso,
    endIso: queueEndIso,
    slots,
    cameras,
    allowInactiveCamera: true,
  });

  const safeCameraName = clampStr(cam.name || cam.id, BLUEPRINT_LIMITS.nameMax) || 'Camera';
  const shippingFee = isShipping ? Math.max(0, Number(settings.provincialShippingFee ?? 85) || 0) : 0;
  const depositAmount = Math.max(0, Number(cam.depositAmount ?? 100) || 0);

  const order: BookingOrder = {
    id: bookingId,
    customerUid: `manual_${cleanPhone}`,
    customerEmail: '',
    customerName: safeCustomerName,
    phone: cleanPhone,
    socialPlatform: 'LINE',
    socialHandle: safeSocialHandle,
    lineContacted: true,
    cameraId: cam.id,
    cameraName: safeCameraName,
    rentalType: input.rentalType === 'hourly' ? 'hourly' : 'daily',
    dateKey: input.dateKey,
    startIso: dt.startIso,
    endIso: dt.endIso,
    durationCount: safeDurationCount,
    extraBatteries: safeExtraBatteries,
    rentReflex: Boolean(input.rentReflex),
    reflexFee: 0,
    freeKeychainGift: qualifiesOver2DaysBonus(input.rentalType, safeDurationCount),
    isManualOfflineBooking: true,
    pointsRedeemed: 0,
    handoffMethod: safeHandoffMethod,
    shippingFee,
    deliveryStatus: 'preparing',
    rulesAccepted: true,
    damageLiabilityAccepted: true,
    socialVerifiedAccepted: true,
    pdpaConsentAccepted: true,
    subtotal: safeSubtotal,
    discountAmount: 0,
    totalPrice: safeSubtotal + depositAmount,
    depositAmount,
    depositIncludedInTotal: true,
    depositPaid: true,
    depositStatus: 'paid_held',
    depositPaidAt: nowIso,
    idCardImage: '',
    selfieWithIdImage: '',
    paymentSlipImage: '',
    status: input.status,
    pointsEarned: input.rentalType === 'daily' ? 1 : 0,
    pointsAwarded: false,
    adminNote: clampStr(input.adminNote || 'ลงคิวโดยแอดมิน', BLUEPRINT_LIMITS.adminNoteMax),
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const slot: AvailabilitySlot = {
    id: `slot_${bookingId}`,
    cameraId: cam.id,
    cameraName: safeCameraName,
    bookingId,
    rentalType: input.rentalType === 'hourly' ? 'hourly' : 'daily',
    dateKey: input.dateKey,
    startIso: queueStartIso,
    endIso: queueEndIso,
    status: input.status === 'active' ? 'active' : 'reserved',
    customerUid: order.customerUid,
    createdAt: nowIso,
  };

  writeOrdersDb([order, ...orders]);
  writeSlotsDb([slot, ...slots]);
  return order;
}

export async function saveQueueSlotAdmin(input: {
  slotId?: string;
  cameraId: string;
  rentalType: RentalType;
  dateKey: string;
  startHour: number;
  startMinute?: number;
  durationCount: number;
  status: AvailabilitySlot['status'];
  handoffMethod?: HandoffMethod;
}): Promise<AvailabilitySlot> {
  assertAdminUnlocked();
  const dt = computeReturnDateTime(
    input.dateKey,
    input.startHour,
    input.rentalType,
    input.durationCount,
    input.startMinute ?? 0,
  );
  const transit =
    input.handoffMethod === 'shipping'
      ? computeShippingTransitDates(input.dateKey, dt.returnDateKey)
      : null;
  const startIso = transit ? transit.queueStartIso : dt.startIso;
  const endIso = transit ? transit.queueEndIso : dt.endIso;
  const slotId = input.slotId || `slot_adm_${Date.now().toString(36)}`;

  if (db) {
    const [{ cameras }, slots] = await Promise.all([fetchCamerasOnce(), fetchAllSlotsAdmin()]);
    const cam = findCameraByIdOrThrow(input.cameraId, cameras);
    if (input.status !== 'cancelled' && input.status !== 'completed') {
      assertNoSlotOverlap({
        cameraId: cam.id,
        startIso,
        endIso,
        slots,
        cameras,
        excludeSlotIds: input.slotId ? [input.slotId] : undefined,
      });
    }
    const existing = slots.find((s) => s.id === slotId);
    try {
      if (existing) {
        await updateDoc(doc(db, 'availability', slotId), {
          cameraId: cam.id,
          cameraName: cam.name,
          rentalType: input.rentalType,
          dateKey: input.dateKey,
          startIso,
          endIso,
          status: input.status,
        });
      } else {
        await setDoc(doc(db, 'availability', slotId), {
          id: slotId,
          cameraId: cam.id,
          cameraName: cam.name,
          bookingId: `manual_${slotId}`,
          rentalType: input.rentalType,
          dateKey: input.dateKey,
          startIso,
          endIso,
          status: input.status,
          customerUid: 'admin',
          createdAt: serverTimestamp(),
        });
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `availability/${slotId}`);
    }
    return {
      id: slotId,
      cameraId: cam.id,
      cameraName: cam.name,
      bookingId: existing?.bookingId || `manual_${slotId}`,
      rentalType: input.rentalType,
      dateKey: input.dateKey,
      startIso,
      endIso,
      status: input.status,
      customerUid: existing?.customerUid || 'admin',
      createdAt: existing?.createdAt || new Date().toISOString(),
    };
  }

  const cameras = readCamerasDb();
  const slots = readSlotsDb();
  const cam = findCameraByIdOrThrow(input.cameraId, cameras);

  if (input.status !== 'cancelled' && input.status !== 'completed') {
    assertNoSlotOverlap({
      cameraId: cam.id,
      startIso,
      endIso,
      slots,
      cameras,
      excludeSlotIds: input.slotId ? [input.slotId] : undefined,
    });
  }

  const existingIdx = slots.findIndex((s) => s.id === slotId);
  const nextSlot: AvailabilitySlot = {
    id: slotId,
    cameraId: cam.id,
    cameraName: cam.name,
    bookingId: existingIdx >= 0 ? slots[existingIdx].bookingId : `manual_${slotId}`,
    rentalType: input.rentalType,
    dateKey: input.dateKey,
    startIso,
    endIso,
    status: input.status,
    customerUid: existingIdx >= 0 ? slots[existingIdx].customerUid : 'admin',
    createdAt: existingIdx >= 0 ? slots[existingIdx].createdAt : new Date().toISOString(),
  };

  if (existingIdx >= 0) slots[existingIdx] = nextSlot;
  else slots.unshift(nextSlot);
  writeSlotsDb(slots);
  return nextSlot;
}

export async function updateOrderAndQueueAdmin(input: {
  orderId: string;
  slotId?: string;
  cameraId: string;
  customerName: string;
  phone: string;
  socialHandle: string;
  rentalType: RentalType;
  dateKey: string;
  startHour: number;
  startMinute?: number;
  durationCount: number;
  totalPrice: number;
  status: BookingStatus;
  handoffMethod: HandoffMethod;
  adminNote?: string;
}): Promise<void> {
  assertAdminUnlocked();
  const dt = computeReturnDateTime(
    input.dateKey,
    input.startHour,
    input.rentalType,
    input.durationCount,
    input.startMinute ?? 0,
  );
  const transit =
    input.handoffMethod === 'shipping'
      ? computeShippingTransitDates(input.dateKey, dt.returnDateKey)
      : null;
  const queueStartIso = transit ? transit.queueStartIso : dt.startIso;
  const queueEndIso = transit ? transit.queueEndIso : dt.endIso;
  const slotStatus: AvailabilitySlot['status'] =
    input.status === 'active'
      ? 'active'
      : input.status === 'returned'
        ? 'completed'
        : input.status === 'cancelled'
          ? 'cancelled'
          : 'reserved';

  if (db) {
    const [{ cameras }, slots] = await Promise.all([fetchCamerasOnce(), fetchAllSlotsAdmin()]);
    const cam = findCameraByIdOrThrow(input.cameraId, cameras);
    if (input.status !== 'cancelled' && input.status !== 'returned') {
      assertNoSlotOverlap({
        cameraId: cam.id,
        startIso: queueStartIso,
        endIso: queueEndIso,
        slots,
        cameras,
        excludeSlotIds: input.slotId ? [input.slotId] : undefined,
        excludeBookingId: input.orderId,
      });
    }
    try {
      const batch = writeBatch(db);
      const orderSnap = await getDoc(doc(db, 'bookings', input.orderId));
      if (orderSnap.exists()) {
        const prev = orderSnap.data() as BookingOrder;
        batch.update(doc(db, 'bookings', input.orderId), {
          cameraId: cam.id,
          cameraName: cam.name,
          customerName: clampStr(input.customerName, BLUEPRINT_LIMITS.nameMax),
          phone: normalizeThaiPhone(input.phone) || prev.phone,
          socialHandle: clampStr(input.socialHandle, BLUEPRINT_LIMITS.socialHandleMax),
          rentalType: input.rentalType,
          dateKey: input.dateKey,
          startIso: dt.startIso,
          endIso: dt.endIso,
          durationCount: Math.max(1, Math.round(input.durationCount)),
          totalPrice: Math.max(0, Math.round(input.totalPrice)),
          status: input.status,
          handoffMethod: input.handoffMethod,
          adminNote: clampStr(input.adminNote || '', BLUEPRINT_LIMITS.adminNoteMax),
          updatedAt: serverTimestamp(),
        });
      }
      const targetSlot = slots.find(
        (s) => (input.slotId && s.id === input.slotId) || s.bookingId === input.orderId,
      );
      if (targetSlot) {
        batch.update(doc(db, 'availability', targetSlot.id), {
          cameraId: cam.id,
          cameraName: cam.name,
          rentalType: input.rentalType,
          dateKey: input.dateKey,
          startIso: queueStartIso,
          endIso: queueEndIso,
          status: slotStatus,
        });
      }
      await batch.commit();
      return;
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `bookings/${input.orderId}`);
    }
  }

  const cameras = readCamerasDb();
  const slots = readSlotsDb();
  const orders = readOrdersDb();
  const cam = findCameraByIdOrThrow(input.cameraId, cameras);

  if (input.status !== 'cancelled' && input.status !== 'returned') {
    assertNoSlotOverlap({
      cameraId: cam.id,
      startIso: queueStartIso,
      endIso: queueEndIso,
      slots,
      cameras,
      excludeSlotIds: input.slotId ? [input.slotId] : undefined,
      excludeBookingId: input.orderId,
    });
  }

  const nowIso = new Date().toISOString();
  const orderIdx = orders.findIndex((o) => o.id === input.orderId);
  if (orderIdx >= 0) {
    orders[orderIdx] = {
      ...orders[orderIdx],
      cameraId: cam.id,
      cameraName: cam.name,
      customerName: clampStr(input.customerName, BLUEPRINT_LIMITS.nameMax),
      phone: normalizeThaiPhone(input.phone) || orders[orderIdx].phone,
      socialHandle: clampStr(input.socialHandle, BLUEPRINT_LIMITS.socialHandleMax),
      rentalType: input.rentalType,
      dateKey: input.dateKey,
      startIso: dt.startIso,
      endIso: dt.endIso,
      durationCount: Math.max(1, Math.round(input.durationCount)),
      totalPrice: Math.max(0, Math.round(input.totalPrice)),
      status: input.status,
      handoffMethod: input.handoffMethod,
      adminNote: clampStr(input.adminNote || '', BLUEPRINT_LIMITS.adminNoteMax),
      updatedAt: nowIso,
    };
    writeOrdersDb(orders);
  }

  const slotIdx = slots.findIndex(
    (s) => (input.slotId && s.id === input.slotId) || s.bookingId === input.orderId,
  );
  if (slotIdx >= 0) {
    slots[slotIdx] = {
      ...slots[slotIdx],
      cameraId: cam.id,
      cameraName: cam.name,
      rentalType: input.rentalType,
      dateKey: input.dateKey,
      startIso: queueStartIso,
      endIso: queueEndIso,
      status: slotStatus,
    };
    writeSlotsDb(slots);
  }
}

export async function deleteQueueSlotAdmin(slotId: string): Promise<void> {
  assertAdminUnlocked();
  if (db) {
    try {
      await deleteDoc(doc(db, 'availability', slotId));
      return;
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `availability/${slotId}`);
    }
  }
  const slots = readSlotsDb();
  writeSlotsDb(slots.filter((s) => s.id !== slotId));
}

// ============================================================================
// Admin Export / Import JSON & Storage Telemetry
// ============================================================================

export function exportBackupAdmin(): BunnyBackupBundleV1 {
  assertAdminUnlocked();
  return buildFullBackupBundle();
}

export function importBackupAdmin(rawJsonText: string): {
  camerasCount: number;
  slotsCount: number;
  ordersCount: number;
  membersCount: number;
} {
  assertAdminUnlocked();
  return restoreFullBackupFromJson(rawJsonText);
}

export function getStorageStatsAdmin(): LocalStorageUsageStats {
  assertAdminUnlocked();
  return getLocalStorageUsageStats();
}
