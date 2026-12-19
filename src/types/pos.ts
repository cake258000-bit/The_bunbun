export type CameraCategory =
  | 'Compact Vlog'
  | 'Retro Film-Look'
  | 'Creator 4K'
  | 'Street Pocket';

export type RentalType = 'hourly' | 'daily';
export type SocialPlatform = 'IG' | 'FB' | 'LINE';
export type HandoffMethod = 'pending' | 'grab' | 'pickup' | 'shipping';
export type DeliveryStatus = 'preparing' | 'shipped' | 'delivered';
export type PromoDiscountType = 'fixed' | 'percent';
export type BookingStatus =
  | 'pending'
  | 'confirmed'
  | 'active'
  | 'returned'
  | 'cancelled';
export type DepositStatus = 'pending_verify' | 'paid_held' | 'refunded';
export type MemberTier = 'Bunny Member' | 'Pink VIP' | 'Black Studio';
export type PricingTierPreset = 'ixus' | 'ixy430f' | 'custom';

export const ID_PATTERN = /^[a-zA-Z0-9_\-]+$/;
export const DATE_KEY_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;

export const BLUEPRINT_LIMITS = {
  idMax: 128,
  nameMax: 100,
  brandMax: 50,
  descriptionMax: 1000,
  specsMax: 300,
  toneNoteMax: 400,
  blemishNoteMax: 300,
  toneImageMax: 180000,
  toneImagesMaxCount: 4,
  realCameraImageMax: 180000,
  realCameraImagesMaxCount: 3,
  imageUrlMax: 220000,
  phoneMin: 8,
  phoneMax: 20,
  customerAddressMax: 300,
  socialHandleMax: 120,
  emailMax: 150,
  adminNoteMax: 300,
  promoCodeMax: 30,
  promoLabelMax: 100,
  rulesTextMax: 3000,
  pickupAddressMax: 250,
  blueprintNoteMax: 300,
  imageDataMax: 350000,
  summaryTextMax: 2000,
  extraBatteriesMax: 10,
  durationMax: 365,
  courierNameMax: 60,
  trackingNumberMax: 80,
  grabTrackingUrlMax: 400,
} as const;

export interface CameraItem {
  id: string;
  name: string;
  brand: string;
  category: CameraCategory;
  description: string;
  specs: string;
  toneNote?: string;
  blemishNote?: string;
  toneImages?: string[];
  realCameraImages?: string[];
  imageUrl: string;
  hourlyRate: number;
  dailyRate: number;
  hourlyPackages?: Record<string, number>;
  dailyPackages?: Record<string, number>;
  depositAmount: number;
  totalUnits: number;
  availableUnits: number;
  batteriesTotal: number;
  batteriesAvailable: number;
  lowBatteryThreshold: number;
  isActive: boolean;
  updatedAt?: unknown;
}

export interface AvailabilitySlot {
  id: string;
  cameraId: string;
  cameraName: string;
  bookingId: string;
  rentalType: RentalType;
  dateKey: string;
  startIso: string;
  endIso: string;
  status: 'reserved' | 'active' | 'completed' | 'cancelled';
  customerUid: string;
  createdAt?: unknown;
}

export interface PromoCode {
  id: string;
  code: string;
  discountType?: PromoDiscountType;
  discountAmount: number;
  label?: string;
  isActive: boolean;
  updatedAt?: unknown;
}

export interface BookingOrder {
  id: string;
  customerUid: string;
  customerEmail: string;
  customerName: string;
  phone: string;
  phoneHash?: string;
  customerAddress?: string;
  guardianPhone?: string;
  socialPlatform: SocialPlatform;
  socialHandle: string;
  facebookHandle?: string;
  lineContacted: boolean;
  cameraId: string;
  cameraName: string;
  rentalType: RentalType;
  dateKey: string;
  startIso: string;
  endIso: string;
  durationCount: number;
  extraBatteries: number;
  rentReflex?: boolean;
  reflexFee?: number;
  freeKeychainGift?: boolean;
  isManualOfflineBooking?: boolean;
  pointsRedeemed: number;
  returningDiscountAmount?: number;
  promoCode?: string;
  usedFreeSixth?: boolean;
  handoffMethod?: HandoffMethod;
  shippingFee?: number;
  deliveryStatus?: DeliveryStatus;
  courierName?: string;
  trackingNumber?: string;
  grabTrackingUrl?: string;
  rulesAccepted?: boolean;
  damageLiabilityAccepted?: boolean;
  socialVerifiedAccepted?: boolean;
  pdpaConsentAccepted?: boolean;
  subtotal: number;
  discountAmount: number;
  totalPrice: number;
  depositAmount: number;
  depositIncludedInTotal?: boolean;
  depositPaid?: boolean;
  depositStatus?: DepositStatus;
  depositPaidAt?: string;
  depositRefundedAt?: string;
  pickupPhotoUrl?: string;
  pickupPhotoAt?: string;
  returnPhotoUrl?: string;
  returnPhotoAt?: string;
  unitPhotoUrls?: string[];
  unitPhotoCapturedAt?: string;
  idCardImage: string;
  selfieWithIdImage: string;
  kycReused?: boolean;
  paymentSlipImage: string;
  receiptToken?: string;
  status: BookingStatus;
  pointsEarned: number;
  pointsAwarded: boolean;
  adminNote?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface BookingUnitPhotos {
  id: string;
  bookingId: string;
  cameraId: string;
  cameraName: string;
  photoUrls: string[];
  capturedAtIso: string;
  updatedAt?: unknown;
}

export interface MemberProfile {
  uid: string;
  displayName: string;
  email: string;
  phone?: string;
  phoneHash?: string;
  socialHandle?: string;
  points: number;
  stamps?: number;
  totalOrders: number;
  totalSpent: number;
  tier: MemberTier;
  kycVerified?: boolean;
  kycUpdatedAt?: string;
  updatedAt?: unknown;
}

export interface LoyaltyPass {
  id: string;
  points: number;
  stamps: number;
  totalOrders: number;
  tier: MemberTier;
  claimedByUid: string;
  kycVerified?: boolean;
  updatedAt?: unknown;
}

export interface MemberKycRecord {
  id: string;
  phoneHash: string;
  customerName: string;
  phone: string;
  socialHandle?: string;
  facebookHandle?: string;
  idCardImage: string;
  selfieWithIdImage: string;
  verifiedAtIso: string;
  updatedAt?: unknown;
}

export interface StorePublicSettings {
  shopName: string;
  lineId: string;
  igHandle: string;
  bankName?: string;
  promptPayId: string;
  promptPayName: string;
  qrImageUrl?: string;
  reflexImageUrl?: string;
  storeGroupImageUrl?: string;
  pickupMapImageUrl?: string;
  pickupLocation: string;
  pickupAddress?: string;
  mapUrl?: string;
  blueprintNote?: string;
  rulesText?: string;
  openHours: string;
  dailyPointsEarned?: number;
  pointValueThb?: number;
  stampsForFreeRental?: number;
  provincialShippingFee?: number;
  bookingDepositAmount?: number;
  updatedAt?: unknown;
}

export interface AdminSecuritySettings {
  pinSalt: string;
  pinHash: string;
  ownerEmail: string;
  updatedAt?: unknown;
}

export interface OwnerReport {
  id: string;
  periodLabel: string;
  totalRevenue: number;
  totalDeposits: number;
  completedOrders: number;
  pendingOrders: number;
  lowBatteryAlerts: number;
  topCamera: string;
  summaryText: string;
  sentByEmail: string;
  createdAt?: unknown;
}

/**
 * Sanitized public availability projection exposed to CustomerView.
 * Strictly strips bookingId, customerUid, names, phones, addresses, and slips.
 */
export interface PublicAvailabilitySlot {
  id: string;
  cameraId: string;
  rentalType: RentalType;
  dateKey: string;
  startIso: string;
  endIso: string;
  status: 'reserved' | 'active' | 'completed' | 'cancelled';
}

export type SlotScheduleLike = PublicAvailabilitySlot | AvailabilitySlot;

/**
 * Ephemeral receipt ticket returned ONLY in-memory for the booking just created
 * during the active customer checkout session (never persisted in public customer DOM/storage).
 */
export interface CustomerReceiptTicket {
  id: string;
  receiptToken: string;
  cameraId: string;
  cameraName: string;
  rentalType: RentalType;
  dateKey: string;
  startIso: string;
  endIso: string;
  durationCount: number;
  extraBatteries: number;
  rentReflex: boolean;
  reflexFee: number;
  freeKeychainGift: boolean;
  handoffMethod: HandoffMethod;
  shippingFee: number;
  subtotal: number;
  discountAmount: number;
  totalPrice: number;
  depositAmount: number;
  depositIncludedInTotal: boolean;
  status: BookingStatus;
  realCameraImages?: string[];
  adminUnitPhotoUrls?: string[];
  adminUnitPhotoCapturedAt?: string;
  pickupPhotoUrl?: string;
  pickupPhotoAt?: string;
  returnPhotoUrl?: string;
  returnPhotoAt?: string;
  lineTicketMessage: string;
  lineTicketUrl: string;
  createdAtIso: string;
  createdSlot?: PublicAvailabilitySlot;
}

/**
 * Privacy-safe loyalty summary (never returns customer name, phone, or order history).
 */
export interface PublicLoyaltySummary {
  found: boolean;
  points: number;
  stamps: number;
  totalOrders: number;
  tier: MemberTier;
  kycVerified?: boolean;
}

export interface PromoValidationResult {
  valid: boolean;
  code: string;
  discountType?: PromoDiscountType;
  discountAmount: number;
  label?: string;
}

export interface LocalStorageUsageStats {
  totalBytes: number;
  quotaBytesEstimate: number;
  percentUsed: number;
  breakdown: Record<string, number>;
}

export interface BunnyBackupBundleV1 {
  app: 'thebunny-cammy-pos';
  schemaVersion: 1;
  exportedAt: string;
  data: {
    cameras: CameraItem[];
    slots: AvailabilitySlot[];
    orders: BookingOrder[];
    members: MemberProfile[];
    promos: PromoCode[];
    settings: StorePublicSettings;
    reports?: OwnerReport[];
  };
}
