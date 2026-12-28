import {
  activeFirebaseInfo,
  ADMIN_OWNER_EMAIL,
  auth,
  googleProvider,
  waitForAuthReady,
} from '../firebase/config';
import { reauthenticateWithPopup, signInWithPopup, signOut } from 'firebase/auth';
import {
  acceptAndDeleteBookingAdmin,
  adjustMemberPointsAdmin,
  adjustMemberStampsAdmin,
  clearAllCameraImagesAdmin,
  completeInspectionRefundAndDeleteAdmin,
  compressAdminUnitPhotoWithTimestamp,
  compressConditionPhotoWithTimestamp,
  compressImageToDataUrl,
  confirmBookingDepositAdmin,
  createManualBookingAdmin,
  DEFAULT_REFLEX_IMAGE_URL,
  DEFAULT_RULES_LIST,
  DEFAULT_STORE_GROUP_CAMERA_IMAGE,
  deleteCameraAdmin,
  deleteMemberKycAdmin,
  deletePromoAdmin,
  deleteQueueSlotAdmin,
  disableAllPromosAdmin,
  ensureCloudSeededOnAdminLogin,
  exportBackupAdmin,
  fetchBookingsPageAdmin,
  fetchMemberKycAdmin,
  fetchMembersPageAdmin,
  getStorageStatsAdmin,
  hasAdminPinConfigured,
  importBackupAdmin,
  isAdminSessionUnlocked,
  isCloudFirestoreEnabled,
  isFirebaseAdminAuthenticated,
  PICKUP_MAP_IMAGE_PATH,
  pushLocalDataToCloudAdmin,
  saveBookingUnitPhotosAdmin,
  saveCameraAdmin,
  saveMemberKycAdmin,
  saveOrderKycToArchiveAdmin,
  savePromoAdmin,
  saveQueueSlotAdmin,
  saveStoreSettingsAdmin,
  setAdminPin,
  setAdminSessionUnlocked,
  STORE_MAP_URL,
  subscribeBookingsAdmin,
  syncPosterCatalogAdmin,
  toggleCameraActiveAdmin,
  updateBookingStatusAdmin,
  updateBookingTrackingAdmin,
  updateCameraBlemishAdmin,
  updateCameraRealPhotosAdmin,
  updateOrderAndQueueAdmin,
  uploadBookingConditionPhotoAdmin,
  upsertReturningCustomerAdmin,
  verifyAdminPin,
} from '../services/posService';
import type {
  AvailabilitySlot,
  BookingOrder,
  BookingStatus,
  CameraCategory,
  CameraItem,
  DeliveryStatus,
  MemberKycRecord,
  MemberProfile,
  MemberTier,
  PromoCode,
  PromoDiscountType,
  StorePublicSettings,
} from '../types/pos';
import { BLUEPRINT_LIMITS } from '../types/pos';
import {
  computeCameraRentalPrice,
  computeReturnDateTime,
  computeShippingTransitDates,
  DAILY_PACKAGE_DURATIONS,
  escapeHtml,
  formatFriendlyError,
  formatPromoBadge,
  formatThaiTimestamp,
  formatTHB,
  getBookingNetRentalPrice,
  getCameraDailyPackages,
  getCameraDailyScheduleSummary,
  getCameraDisplayImage,
  getCameraHourlyPackages,
  getCameraRateSummary,
  getDeliveryStatusLabel,
  getDepositStatusMeta,
  getHandoffLabel,
  getStatusClasses,
  getStatusLabel,
  getTodayDateKey,
  isCameraLockedUntilReturned,
  isCameraLowBattery,
  isLegacyPlaceholderCameraImage,
  IXUS_HOURLY_PACKAGES,
  IXY430F_DAILY_PACKAGES,
  IXY_HOURLY_PACKAGES,
  OPERATING_HOURS,
  OPERATING_MINUTES,
  playBunnyAlertChime,
  qualifiesOver2DaysBonus,
  showToast,
  STANDARD_DAILY_PACKAGES,
} from './helpers';
import {
  clearGmailAccessToken,
  createGmailDraft,
  getGmailAccessToken,
  getGmailConnectedEmail,
  initGmailAuth,
  listGmailMessages,
  sendGmailMessage,
  setGmailMessageReadState,
  signInWithGoogleForGmail,
  trashGmailMessage,
  type GmailMessageSummary,
} from '../services/gmailService';

export type AdminTab = 'dashboard' | 'orders' | 'inventory' | 'members' | 'settings' | 'gmail';

interface PendingGmailConfirmation {
  action: 'send' | 'draft' | 'mark_read' | 'mark_unread' | 'trash';
  title: string;
  description: string;
  confirmLabel: string;
  to?: string;
  subject?: string;
  body?: string;
  messageId?: string;
}

export class AdminController {
  private isOpen = false;
  private gateModalOpen = false;
  private pinUnlocked = false;
  private pinExists: boolean | null = null;
  private resetPinMode = false;
  private confirmLocalResetPin = false;
  private activeTab: AdminTab = 'dashboard';
  private orderFilter: 'all' | BookingStatus = 'all';
  private editingCameraId: string | null = null;
  private uploadedCamImage: string | null = null;
  private uploadedToneImages: string[] = [];
  private uploadedRealCameraImages: string[] = [];
  private togglingCamIds = new Set<string>();
  private realPhotoBusyCamIds = new Set<string>();
  private unitPhotoBusyOrderIds = new Set<string>();
  private acceptDeleteBusyOrderIds = new Set<string>();
  private deletingCamIds = new Set<string>();
  private uploadedQrImage: string | null = null;
  private uploadedReflexImage: string | null = null;
  private uploadedStoreGroupImage: string | null = null;
  private uploadedPickupMapImage: string | null = null;
  private inspectedOrder: BookingOrder | null = null;
  private pendingRefundDeleteOrder: BookingOrder | null = null;
  private refundDeleteBusy = false;
  private zoomImageSrc: string | null = null;
  private zoomImageTitle = '';
  private queueEditDraft: {
    mode: 'create' | 'edit_slot' | 'edit_order';
    slotId?: string;
    order?: BookingOrder;
    cameraId: string;
    rentalType: 'hourly' | 'daily';
    dateKey: string;
    startHour: number;
    startMinute: number;
    durationCount: number;
    slotStatus: AvailabilitySlot['status'];
    adminNote: string;
    customerName: string;
    phone: string;
    guardianPhone: string;
    socialPlatform: 'IG' | 'FB' | 'LINE';
    socialHandle: string;
    facebookHandle: string;
    customPriceText: string;
    blockAllUnits: boolean;
  } | null = null;
  private queueEditBusy = false;

  // Gmail Workspace integration state (access token is kept strictly in memory in gmailService)
  private gmailNeedsAuth = true;
  private gmailConnecting = false;
  private gmailLoading = false;
  private gmailSearchQuery = 'in:inbox';
  private gmailMessages: GmailMessageSummary[] = [];
  private selectedGmailId: string | null = null;
  private gmailDraftTo = '';
  private gmailDraftSubject = '';
  private gmailDraftBody = '';
  private pendingGmailConfirm: PendingGmailConfirmation | null = null;
  private gmailActionBusy = false;
  private gmailAuthUnsub: (() => void) | null = null;
  private bookingsUnsub: (() => void) | null = null;

  private orders: BookingOrder[] = [];
  private ordersLastDoc: unknown | null = null;
  private ordersHasMore = false;
  private ordersLoading = false;

  private members: MemberProfile[] = [];
  private membersLoaded = false;
  private membersLastDoc: unknown | null = null;
  private membersHasMore = false;
  private membersLoading = false;
  private memberSearchQuery = '';
  private editingMemberUid: string | null = null;
  private memberFormDraft = {
    displayName: '',
    phone: '',
    socialHandle: '',
    totalOrders: 1,
    points: 1,
    stamps: 1,
  };
  private memberSaveBusy = false;

  private inspectedOrderKyc: MemberKycRecord | null = null;
  private inspectedOrderKycLoading = false;
  private savingOrderKyc = false;
  private kycModalMember: MemberProfile | null = null;
  private kycModalRecord: MemberKycRecord | null = null;
  private kycModalLoading = false;
  private kycModalBusy = false;
  private kycModalConfirmDelete = false;
  private kycDraftIdCard = '';
  private kycDraftSelfie = '';

  private knownPendingIds = new Set<string>();
  private initialOrdersLoaded = false;
  private scheduleDateKey: string = getTodayDateKey();

  constructor(
    private getCameras: () => CameraItem[],
    private getSlots: () => AvailabilitySlot[],
    private getSettings: () => StorePublicSettings,
    private getPromos: () => PromoCode[],
    private onStateChange: () => void,
    private onRefreshPublicData?: (force?: {
      cameras?: boolean;
      availability?: boolean;
      settings?: boolean;
      promos?: boolean;
    }) => Promise<void>,
  ) {}

  isAdminConsoleActive(): boolean {
    return this.isOpen && this.pinUnlocked && isAdminSessionUnlocked();
  }

  async openHiddenGate(): Promise<void> {
    this.gateModalOpen = true;
    this.resetPinMode = false;
    this.confirmLocalResetPin = false;
    this.onStateChange();
    try {
      await waitForAuthReady();
      this.pinExists = await hasAdminPinConfigured();
    } catch (err) {
      this.pinExists = false;
      showToast(formatFriendlyError(err, 'ตรวจสอบสิทธิ์แอดมินไม่สำเร็จ'), 'error');
    }
    this.onStateChange();
  }

  closeGate(): void {
    this.gateModalOpen = false;
    this.resetPinMode = false;
    this.confirmLocalResetPin = false;
    this.onStateChange();
  }

  exitAdminConsole(): void {
    this.isOpen = false;
    this.pinUnlocked = false;
    setAdminSessionUnlocked(false);
    this.stopAdminSubscriptions();
    void this.onRefreshPublicData?.({ availability: true });
    this.onStateChange();
  }

  private async loadBookingsPage(reset = false): Promise<void> {
    if (this.ordersLoading) return;
    this.ordersLoading = true;
    this.onStateChange();
    try {
      const page = await fetchBookingsPageAdmin();
      if (reset) {
        this.orders = page.orders;
      } else {
        const seen = new Set(this.orders.map((o) => o.id));
        this.orders = [...this.orders, ...page.orders.filter((o) => !seen.has(o.id))];
      }
      this.ordersLastDoc = page.lastDoc;
      this.ordersHasMore = page.hasMore;

      const currentPending = this.orders.filter((o) => o.status === 'pending');
      if (this.initialOrdersLoaded && reset) {
        const newIncoming = currentPending.filter(
          (o) => !this.knownPendingIds.has(o.id),
        );
        if (newIncoming.length > 0) {
          playBunnyAlertChime();
          showToast(
            `มีคิวใหม่เข้ามา ${newIncoming.length} รายการ! (${newIncoming[0].cameraName})`,
            'pink',
          );
        }
      }
      this.knownPendingIds = new Set(currentPending.map((o) => o.id));
      this.initialOrdersLoaded = true;
    } catch (err) {
      showToast(formatFriendlyError(err, 'โหลดรายการคิวไม่สำเร็จ'), 'error');
    } finally {
      this.ordersLoading = false;
      this.onStateChange();
    }
  }

  private async loadMembersPage(reset = false): Promise<void> {
    if (this.membersLoading) return;
    this.membersLoading = true;
    this.onStateChange();
    try {
      const page = await fetchMembersPageAdmin();
      if (reset) {
        this.members = page.members;
      } else {
        const seen = new Set(this.members.map((m) => m.uid));
        this.members = [...this.members, ...page.members.filter((m) => !seen.has(m.uid))];
      }
      this.membersLastDoc = page.lastDoc;
      this.membersHasMore = page.hasMore;
      this.membersLoaded = true;
    } catch (err) {
      showToast(formatFriendlyError(err, 'โหลดข้อมูลสมาชิกไม่สำเร็จ'), 'error');
    } finally {
      this.membersLoading = false;
      this.onStateChange();
    }
  }

  private startAdminSubscriptions(): void {
    this.gmailAuthUnsub = initGmailAuth(
      () => {
        this.gmailNeedsAuth = false;
        this.onStateChange();
      },
      () => {
        this.gmailNeedsAuth = true;
        this.gmailMessages = [];
        this.selectedGmailId = null;
        this.onStateChange();
      },
    );

    if (this.bookingsUnsub) {
      this.bookingsUnsub();
      this.bookingsUnsub = null;
    }
    this.bookingsUnsub = subscribeBookingsAdmin(
      (liveOrders) => {
        const existingById = new Map(this.orders.map((o) => [o.id, o]));
        const merged = liveOrders.map((raw) => {
          const prev = existingById.get(raw.id);
          if (!prev) return raw;
          return {
            ...raw,
            unitPhotoUrls: prev.unitPhotoUrls ?? raw.unitPhotoUrls,
            unitPhotoCapturedAt: prev.unitPhotoCapturedAt || raw.unitPhotoCapturedAt,
            pickupPhotoUrl: raw.pickupPhotoUrl || prev.pickupPhotoUrl,
            pickupPhotoAt: raw.pickupPhotoAt || prev.pickupPhotoAt,
            returnPhotoUrl: raw.returnPhotoUrl || prev.returnPhotoUrl,
            returnPhotoAt: raw.returnPhotoAt || prev.returnPhotoAt,
          };
        });
        const currentPending = merged.filter((o) => o.status === 'pending');
        if (this.initialOrdersLoaded) {
          const newIncoming = currentPending.filter((o) => !this.knownPendingIds.has(o.id));
          if (newIncoming.length > 0) {
            playBunnyAlertChime();
            const first = newIncoming[0];
            showToast(
              `🔔 มีคิวจองใหม่เข้ามา ${newIncoming.length} รายการ! (${first.cameraName} · ${first.customerName || 'ลูกค้าใหม่'})`,
              'pink',
            );
            void this.onRefreshPublicData?.({ availability: true });
          }
        }
        this.orders = merged;
        if (this.inspectedOrder) {
          const updatedInspected = merged.find((o) => o.id === this.inspectedOrder?.id);
          if (updatedInspected) {
            this.inspectedOrder = updatedInspected;
          }
        }
        this.knownPendingIds = new Set(currentPending.map((o) => o.id));
        this.initialOrdersLoaded = true;
        this.onStateChange();
      },
      (err) => {
        showToast(formatFriendlyError(err, 'ซิงก์รายการคิวแบบเรียลไทม์ไม่สำเร็จ'), 'warning');
      },
    );

    if (!this.initialOrdersLoaded) {
      void this.loadBookingsPage(true);
    }
  }

  stopAdminSubscriptions(): void {
    if (this.bookingsUnsub) {
      this.bookingsUnsub();
      this.bookingsUnsub = null;
    }
    if (this.gmailAuthUnsub) {
      this.gmailAuthUnsub();
      this.gmailAuthUnsub = null;
    }
    clearGmailAccessToken();
    this.gmailNeedsAuth = true;
    this.gmailMessages = [];
    this.selectedGmailId = null;
    this.pendingGmailConfirm = null;
    this.initialOrdersLoaded = false;
    this.knownPendingIds = new Set<string>();
    this.membersLoaded = false;
    this.ordersLastDoc = null;
    this.membersLastDoc = null;
  }

  renderGateModal(): string {
    if (!this.gateModalOpen) return '';
    const cloudMode = isCloudFirestoreEnabled();
    const currentUser = auth?.currentUser || null;
    const ownerVerified = !cloudMode || isFirebaseAdminAuthenticated();
    const isFirstSetup = this.pinExists === false || this.resetPinMode;

    return `
      <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/85 backdrop-blur-sm p-4 text-[#FAF7F9]" id="admin-gate-backdrop">
        <div class="w-full max-w-md rounded-2xl border border-[#FF4D8D]/30 bg-[#121015] p-6 shadow-2xl">
          <div class="flex items-center justify-between border-b border-white/10 pb-4">
            <div>
              <p class="text-xs text-[#FF4D8D]">${cloudMode ? 'Restricted Staff Access · Cloud Sync' : 'Restricted Staff Access · Local PIN'}</p>
              <h2 class="font-display text-xl font-semibold text-white">เข้าสู่ระบบแอดมิน thebunny cammy</h2>
            </div>
            <button id="close-admin-gate-btn" class="rounded-lg border border-white/10 px-3 py-1.5 text-xs text-zinc-400 hover:text-white">ปิด</button>
          </div>

          <div class="mt-5 space-y-4">
            ${
              cloudMode && !currentUser
                ? `
              <div class="rounded-xl border border-[#FF4D8D]/30 bg-[#FF4D8D]/10 p-3.5 text-xs text-pink-200 leading-relaxed space-y-1.5">
                <p class="font-semibold text-white">ขั้นตอนที่ 1: ยืนยันตัวตนเจ้าของร้านด้วย Google</p>
                <p>เฉพาะบัญชีเจ้าของร้าน (<span class="font-mono text-white">${escapeHtml(ADMIN_OWNER_EMAIL)}</span>) เท่านั้นที่แก้ไขข้อมูลบน Cloud และอัปเดตหน้าร้านให้ลูกค้าทุกคนได้ทันที</p>
                <p class="text-[11px] text-zinc-300">* ลูกค้าทั่วไปไม่ต้องล็อกอินใดๆ สามารถจองและดูอัปเดตหน้าร้านได้ทันที</p>
              </div>
              <button type="button" id="admin-google-signin-btn" class="w-full rounded-xl bg-[#FF4D8D] px-4 py-3 text-sm font-semibold text-[#09090B] hover:bg-[#FF6BA0]">
                เข้าสู่ระบบแอดมินด้วย Google
              </button>
            `
                : cloudMode && !ownerVerified
                  ? `
              <div class="rounded-xl border border-rose-500/40 bg-rose-500/10 p-3.5 text-xs text-rose-200 leading-relaxed space-y-1.5">
                <p class="font-semibold text-white">บัญชีนี้ไม่มีสิทธิ์แอดมิน</p>
                <p>กำลังล็อกอินเป็น: <span class="font-mono text-white">${escapeHtml(currentUser?.email || '-')}</span></p>
                <p>กรุณาสลับไปใช้บัญชีเจ้าของร้าน <span class="font-mono text-white">${escapeHtml(ADMIN_OWNER_EMAIL)}</span></p>
              </div>
              <button type="button" id="admin-switch-google-btn" class="w-full rounded-xl bg-[#FF4D8D] px-4 py-3 text-sm font-semibold text-[#09090B] hover:bg-[#FF6BA0]">
                สลับบัญชี Google เป็นเจ้าของร้าน
              </button>
            `
                  : isFirstSetup
                    ? `
              ${
                cloudMode && currentUser
                  ? `<div class="flex items-center justify-between gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-[11px] text-emerald-200">
                      <span class="truncate">Google: <span class="font-mono text-white">${escapeHtml(currentUser.email || '')}</span></span>
                      <button type="button" id="admin-switch-google-btn" class="shrink-0 underline hover:text-white">สลับบัญชี</button>
                    </div>`
                  : ''
              }
              <div class="rounded-xl border border-[#FF4D8D]/30 bg-[#FF4D8D]/10 p-3.5 text-xs text-pink-200 leading-relaxed">
                ${
                  this.resetPinMode
                    ? 'ยืนยันการรีเซ็ต PIN แล้ว กรุณาตั้งรหัส Admin PIN ใหม่ (4–20 หลัก)'
                    : 'ตั้งค่ารหัส Admin PIN ครั้งแรก (4–20 หลัก) เพื่อปลดล็อกแผงจัดการร้านและซิงก์ข้อมูลขึ้น Cloud'
                }
              </div>
              <form id="admin-setup-pin-form" class="space-y-3">
                <div>
                  <label class="block text-xs text-zinc-400 mb-1">ตั้งรหัส PIN ใหม่</label>
                  <input type="password" name="newPin" minlength="4" maxlength="20" required autofocus placeholder="อย่างน้อย 4 หลัก" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3.5 py-2.5 text-sm text-white" />
                </div>
                <div>
                  <label class="block text-xs text-zinc-400 mb-1">ยืนยันรหัส PIN</label>
                  <input type="password" name="confirmPin" minlength="4" maxlength="20" required placeholder="กรอกรหัส PIN อีกครั้ง" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3.5 py-2.5 text-sm text-white" />
                </div>
                <button type="submit" class="w-full rounded-xl bg-[#FF4D8D] px-4 py-3 text-sm font-semibold text-[#09090B] hover:bg-[#FF6BA0]">
                  บันทึกรหัส PIN และเข้าสู่ระบบแอดมิน
                </button>
              </form>
            `
                    : `
              ${
                cloudMode && currentUser
                  ? `<div class="flex items-center justify-between gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-[11px] text-emerald-200">
                      <span class="truncate">Google: <span class="font-mono text-white">${escapeHtml(currentUser.email || '')}</span></span>
                      <button type="button" id="admin-switch-google-btn" class="shrink-0 underline hover:text-white">สลับบัญชี</button>
                    </div>`
                  : ''
              }
              <form id="admin-verify-pin-form" class="space-y-3">
                <div>
                  <label class="block text-xs text-zinc-400 mb-1">รหัสผ่าน / Admin PIN</label>
                  <input type="password" name="pin" minlength="4" maxlength="20" required autofocus placeholder="กรอกรหัส PIN แอดมิน" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3.5 py-2.5 text-sm text-white" />
                </div>
                <button type="submit" class="w-full rounded-xl bg-[#FF4D8D] px-4 py-3 text-sm font-semibold text-[#09090B] hover:bg-[#FF6BA0]">
                  ปลดล็อกระบบแอดมิน
                </button>
              </form>
              ${
                this.confirmLocalResetPin
                  ? `
                <div class="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3.5 space-y-2.5 text-xs text-amber-100">
                  <p>ต้องการตั้งรหัส Admin PIN ใหม่ใช่ไหม? (ข้อมูลคิว กล้อง และลูกค้าจะยังอยู่ครบ ไม่ถูกลบ)</p>
                  <div class="flex gap-2">
                    <button type="button" id="admin-cancel-local-reset-btn" class="flex-1 rounded-lg border border-white/15 px-3 py-2 text-zinc-200 hover:bg-white/10">ยกเลิก</button>
                    <button type="button" id="admin-confirm-local-reset-btn" class="flex-1 rounded-lg bg-amber-400 px-3 py-2 font-semibold text-[#09090B] hover:bg-amber-300">ยืนยันตั้ง PIN ใหม่</button>
                  </div>
                </div>
              `
                  : `<button type="button" id="admin-forgot-pin-btn" class="w-full rounded-xl border border-white/15 bg-white/5 px-4 py-2.5 text-xs text-zinc-300 hover:border-[#FF4D8D] hover:text-white transition-colors">
                      ลืมรหัส PIN? รีเซ็ตรหัส PIN
                    </button>`
              }
            `
            }
          </div>
        </div>
      </div>
    `;
  }

  renderAdminConsole(): string {
    if (!this.isAdminConsoleActive()) return '';
    const cameras = this.getCameras();
    const settings = this.getSettings();

    const pendingOrders = this.orders.filter((o) => o.status === 'pending');
    const lowBatCams = cameras.filter(isCameraLowBattery);

    const validOrders = this.orders.filter((o) => o.status !== 'cancelled');
    const totalRevenue = validOrders.reduce((s, o) => s + getBookingNetRentalPrice(o), 0);
    const totalDeposits = validOrders
      .filter((o) => !getDepositStatusMeta(o).isRefunded)
      .reduce((s, o) => s + (o.depositAmount || 100), 0);
    const activeRentals = this.orders.filter((o) => o.status === 'active').length;
    const readyRefundOrders = validOrders.filter((o) => getDepositStatusMeta(o).readyToRefund);
    const unverifiedDepositOrders = validOrders.filter(
      (o) => getDepositStatusMeta(o).needsDepositPayment,
    );
    const unrefundedDepositOrders = validOrders.filter(
      (o) => getDepositStatusMeta(o).needsDepositRefund,
    );

    return `
      <div class="min-h-screen bg-[#09090B] text-[#FAF7F9]">
        <!-- Admin Top Bar -->
        <header class="sticky top-0 z-30 border-b border-white/10 bg-[#0E0C11]/95 backdrop-blur-md">
          <div class="mx-auto flex max-w-[1400px] items-center justify-between gap-6 px-6 py-4">
            <div class="flex items-center gap-4">
              <span class="font-display text-lg font-bold tracking-tight text-white whitespace-nowrap">
                thebunny cammy <span class="text-[#FF4D8D]">Console</span>
              </span>
              <span class="hidden md:inline text-xs text-zinc-400">
                ${escapeHtml(
                  isCloudFirestoreEnabled()
                    ? `${auth?.currentUser?.email || ADMIN_OWNER_EMAIL} · Cloud Sync`
                    : auth?.currentUser?.email || 'Local PIN Mode · ฟรี 100%',
                )}
              </span>
            </div>
            <nav class="flex items-center gap-2 overflow-x-auto">
              ${this.renderTabButton('dashboard', 'แดชบอร์ด')}
              ${this.renderTabButton('orders', `คิวลูกค้า (${pendingOrders.length})`)}
              ${this.renderTabButton('inventory', `กล้อง & แบต (${lowBatCams.length})`)}
              ${this.renderTabButton('members', `สมาชิก & โค้ด (${this.members.length})`)}
              ${this.renderTabButton('settings', 'ตั้งค่าร้าน & PIN')}
              ${this.renderTabButton('gmail', 'Gmail ร้าน')}
            </nav>
            <div class="flex items-center gap-2 shrink-0">
              ${
                isCloudFirestoreEnabled()
                  ? `<button type="button" data-push-local-cloud="1" class="rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20 whitespace-nowrap">
                      อัปขึ้น Cloud
                    </button>`
                  : ''
              }
              <button id="admin-seed-sync-btn" class="rounded-lg border border-white/15 px-3 py-2 text-xs text-zinc-300 hover:border-[#FF4D8D]/50 hover:text-white whitespace-nowrap">
                ซิงก์สต็อกเริ่มต้น
              </button>
              <button id="admin-exit-btn" class="rounded-lg bg-[#FF4D8D] px-4 py-2 text-xs font-semibold text-[#09090B] hover:bg-[#FF6BA0] whitespace-nowrap">
                กลับหน้าร้าน
              </button>
            </div>
          </div>
        </header>

        <!-- Real-Time Alert Strip -->
        ${
          pendingOrders.length > 0 ||
          lowBatCams.length > 0 ||
          readyRefundOrders.length > 0 ||
          unverifiedDepositOrders.length > 0 ||
          unrefundedDepositOrders.length > 0
            ? `
          <div class="border-b border-rose-500/30 bg-[#1B0D14]">
            <div class="mx-auto flex max-w-[1400px] flex-wrap items-center justify-between gap-3 px-6 py-3">
              <div class="flex flex-wrap items-center gap-4 text-xs">
                ${
                  pendingOrders.length > 0
                    ? `<button data-jump-tab="orders" class="flex items-center gap-2 font-medium text-[#FF85B3] hover:underline">
                        <span class="inline-block h-2 w-2 rounded-full bg-[#FF4D8D]"></span>
                        มีคิวลูกค้าใหม่เข้ามา ${pendingOrders.length} คิว รอตรวจสอบเอกสารและสลิป
                      </button>`
                    : ''
                }
                ${
                  unverifiedDepositOrders.length > 0
                    ? `<button data-jump-tab="dashboard" class="flex items-center gap-2 font-semibold text-rose-300 hover:underline">
                        <span class="inline-block h-2 w-2 rounded-full bg-rose-500"></span>
                        ยังไม่โอนมัดจำ: ${unverifiedDepositOrders.length} คน
                      </button>`
                    : ''
                }
                ${
                  unrefundedDepositOrders.length > 0
                    ? `<button data-jump-tab="dashboard" class="flex items-center gap-2 font-semibold text-rose-300 hover:underline">
                        <span class="inline-block h-2 w-2 rounded-full bg-rose-500"></span>
                        ยังไม่โอนมัดจำคืน: ${unrefundedDepositOrders.length} คน
                      </button>`
                    : ''
                }
                ${
                  readyRefundOrders.length > 0
                    ? `<button data-jump-tab="dashboard" class="flex items-center gap-2 font-medium text-emerald-300 hover:underline">
                        <span class="inline-block h-2 w-2 rounded-full bg-emerald-400"></span>
                        แนบรูปรับ-คืนครบ 2 รูป พร้อมเช็กกล้อง &amp; คืนมัดจำ: ${readyRefundOrders.length} คน
                      </button>`
                    : ''
                }
                ${
                  lowBatCams.length > 0
                    ? `<button data-jump-tab="inventory" class="flex items-center gap-2 font-medium text-amber-300 hover:underline">
                        <span class="inline-block h-2 w-2 rounded-full bg-amber-400"></span>
                        แจ้งเตือนสต็อกแบตเตอรี่ใกล้หมด: ${lowBatCams
                          .map((c) => `${escapeHtml(c.name)} (เหลือ ${c.batteriesAvailable} ก้อน)`)
                          .join(' · ')}
                      </button>`
                    : ''
                }
              </div>
              <span class="text-[11px] text-zinc-400">อัปเดตเรียลไทม์</span>
            </div>
          </div>
        `
            : ''
        }

        <!-- Main Workspace -->
        <main class="mx-auto max-w-[1400px] px-6 py-8">
          ${this.activeTab === 'dashboard' ? this.renderDashboardTab(totalRevenue, totalDeposits, activeRentals, pendingOrders.length, lowBatCams.length, cameras) : ''}
          ${this.activeTab === 'orders' ? this.renderOrdersTab() : ''}
          ${this.activeTab === 'inventory' ? this.renderInventoryTab(cameras) : ''}
          ${this.activeTab === 'members' ? this.renderMembersTab() : ''}
          ${this.activeTab === 'settings' ? this.renderSettingsTab(settings) : ''}
          ${this.activeTab === 'gmail' ? this.renderGmailTab(settings) : ''}
        </main>
      </div>

      ${this.renderInspectOrderModal()}
      ${this.renderEditQueueModal(cameras)}
      ${this.renderConfirmRefundDeleteModal()}
      ${this.renderZoomImageModal()}
      ${this.renderMemberKycModal()}
      ${this.renderGmailConfirmModal()}
    `;
  }

  private renderTabButton(tab: AdminTab, label: string): string {
    const active = this.activeTab === tab;
    return `
      <button data-admin-tab="${tab}" class="rounded-lg px-3.5 py-2 text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
        active
          ? 'bg-[#FF4D8D] text-[#09090B]'
          : 'text-zinc-300 hover:bg-white/5 hover:text-white'
      }">
        ${escapeHtml(label)}
      </button>
    `;
  }

  private renderDashboardTab(
    totalRevenue: number,
    totalDeposits: number,
    activeRentals: number,
    pendingCount: number,
    lowBatCount: number,
    cameras: CameraItem[],
  ): string {
    const validOrders = this.orders.filter((o) => o.status !== 'cancelled');
    const revByCam = cameras
      .map((cam) => {
        const camOrders = validOrders.filter((o) => o.cameraId === cam.id);
        const netRevenue = camOrders.reduce((acc, o) => acc + getBookingNetRentalPrice(o), 0);
        const hourlyCount = camOrders.filter((o) => o.rentalType === 'hourly').length;
        const dailyCount = camOrders.filter((o) => o.rentalType === 'daily').length;
        const heldDepositSum = camOrders
          .filter((o) => !getDepositStatusMeta(o).isRefunded)
          .reduce((acc, o) => acc + (o.depositAmount || 100), 0);
        return {
          id: cam.id,
          name: cam.name,
          revenue: netRevenue,
          count: camOrders.length,
          hourlyCount,
          dailyCount,
          heldDepositSum,
        };
      })
      .sort((a, b) => b.revenue - a.revenue || b.count - a.count);
    const maxRev = Math.max(1000, ...revByCam.map((r) => r.revenue));

    const hourlyCount = validOrders.filter((o) => o.rentalType === 'hourly').length;
    const dailyCount = validOrders.filter((o) => o.rentalType === 'daily').length;
    const slots = this.getSlots();
    const orderById = new Map(this.orders.map((o) => [o.id, o]));

    const paidHeldCount = validOrders.filter((o) => {
      const d = getDepositStatusMeta(o);
      return d.isPaid && !d.isRefunded;
    }).length;
    const refundedCount = validOrders.filter((o) => getDepositStatusMeta(o).isRefunded).length;
    const pendingVerifyCount = validOrders.filter(
      (o) => getDepositStatusMeta(o).needsDepositPayment,
    ).length;
    const unrefundedCount = validOrders.filter(
      (o) => getDepositStatusMeta(o).needsDepositRefund,
    ).length;

    return `
      <div class="space-y-8">
        <div class="flex flex-wrap items-end justify-between gap-4">
          <div>
            <p class="text-xs text-[#FF4D8D]">ภาพรวมร้านแบบเรียลไทม์</p>
            <h1 class="font-display text-2xl font-semibold text-white">แดชบอร์ดสรุปยอดขายแยกตัวกล้อง ตารางเวลาว่าง-จอง และมัดจำรายคน</h1>
          </div>
          <button type="button" data-jump-tab="settings" class="rounded-xl border border-white/15 bg-[#131116] px-4 py-2 text-xs font-medium text-zinc-200 hover:border-[#FF4D8D]">
            ตั้งค่าร้าน &amp; ดาวน์โหลด CSV
          </button>
        </div>

        <!-- 4-column KPI strip -->
        <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <div class="rounded-2xl border border-white/10 bg-[#131116] p-5">
            <p class="text-xs text-zinc-400">ยอดรายได้ค่าเช่าสุทธิรวม (ไม่รวมมัดจำ)</p>
            <p class="mt-2 font-display text-3xl font-semibold text-[#FF4D8D] tabular-nums">${formatTHB(totalRevenue)}</p>
            <p class="mt-1 text-xs text-zinc-500">จาก ${validOrders.length} รายการจอง (ค่าส่งรวมในบิล)</p>
          </div>
          <div class="rounded-2xl border border-white/10 bg-[#131116] p-5">
            <p class="text-xs text-zinc-400">ยอดมัดจำ ฿100 ที่ถือครองอยู่</p>
            <p class="mt-2 font-display text-3xl font-semibold text-white tabular-nums">${formatTHB(totalDeposits)}</p>
            <p class="mt-1 text-xs text-zinc-500">กำลังเช่า ${activeRentals} คิว · คืนมัดจำแล้ว ${refundedCount} คน</p>
          </div>
          <div class="rounded-2xl border border-white/10 bg-[#131116] p-5">
            <p class="text-xs text-zinc-400">คิวใหม่รอตรวจสอบ</p>
            <p class="mt-2 font-display text-3xl font-semibold ${pendingCount > 0 ? 'text-amber-300' : 'text-white'} tabular-nums">${pendingCount}</p>
            <p class="mt-1 text-xs text-zinc-500">รายชั่วโมง ${hourlyCount} · รายวัน ${dailyCount}</p>
          </div>
          <div class="rounded-2xl border border-white/10 bg-[#131116] p-5">
            <p class="text-xs text-zinc-400">แจ้งเตือนแบตเตอรี่ใกล้หมด</p>
            <p class="mt-2 font-display text-3xl font-semibold ${lowBatCount > 0 ? 'text-rose-400' : 'text-emerald-400'} tabular-nums">${lowBatCount}</p>
            <p class="mt-1 text-xs text-zinc-500">รุ่นที่แบตต่ำกว่าเกณฑ์ที่ตั้งไว้</p>
          </div>
        </div>

        <!-- Per-Camera Revenue Breakdown & Battery Status -->
        <div class="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div class="lg:col-span-2 rounded-2xl border border-white/10 bg-[#131116] p-6 space-y-5">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 class="font-display text-base font-semibold text-white">รายได้กล้องแต่ละตัว (แยกเป็นรายรุ่นชัดเจน)</h2>
                <p class="text-[11px] text-zinc-400 mt-0.5">คำนวณจากยอดค่าเช่าสุทธิไม่รวมเงินมัดจำ ฿100 เพื่อแยกกำไรค่าเช่าจริงต่อตัวกล้อง</p>
              </div>
              <span class="rounded-lg border border-white/10 bg-[#0B0A0D] px-2.5 py-1 text-[11px] text-zinc-300 tabular-nums">
                รวม ${revByCam.length} รุ่น
              </span>
            </div>

            <div class="space-y-3.5">
              ${revByCam
                .map((item) => {
                  const pct = item.revenue > 0 ? Math.max(4, Math.round((item.revenue / maxRev) * 100)) : 2;
                  return `
                    <div>
                      <div class="flex flex-wrap items-center justify-between gap-2 text-xs mb-1.5">
                        <span class="text-zinc-100 font-medium">${escapeHtml(item.name)}</span>
                        <span class="tabular-nums text-zinc-400">
                          ${item.count} คิว (ชม. ${item.hourlyCount} / วัน ${item.dailyCount}) · มัดจำถือครอง ${formatTHB(item.heldDepositSum)} · รายได้ค่าเช่า <strong class="text-[#FF4D8D]">${formatTHB(item.revenue)}</strong>
                        </span>
                      </div>
                      <div class="h-2.5 w-full rounded-full bg-white/5 overflow-hidden">
                        <div class="h-full rounded-full bg-gradient-to-r from-[#FF4D8D] to-[#F472B6]" style="width: ${pct}%"></div>
                      </div>
                    </div>
                  `;
                })
                .join('')}
            </div>

            <div class="overflow-x-auto rounded-xl border border-white/10 bg-[#0B0A0D]">
              <table class="w-full text-left text-xs">
                <thead class="border-b border-white/10 text-[11px] text-zinc-400">
                  <tr>
                    <th class="px-3.5 py-2.5">รุ่นกล้อง</th>
                    <th class="px-3.5 py-2.5 text-center">คิวทั้งหมด</th>
                    <th class="px-3.5 py-2.5 text-center">รายชม. / รายวัน</th>
                    <th class="px-3.5 py-2.5 text-right">มัดจำถือครอง</th>
                    <th class="px-3.5 py-2.5 text-right">รายได้ค่าเช่าสุทธิ</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-white/10 tabular-nums">
                  ${revByCam
                    .map(
                      (item) => `
                    <tr class="hover:bg-white/[0.02]">
                      <td class="px-3.5 py-2.5 font-medium text-white">${escapeHtml(item.name)}</td>
                      <td class="px-3.5 py-2.5 text-center text-zinc-300">${item.count}</td>
                      <td class="px-3.5 py-2.5 text-center text-zinc-400">${item.hourlyCount} / ${item.dailyCount}</td>
                      <td class="px-3.5 py-2.5 text-right text-sky-300">${formatTHB(item.heldDepositSum)}</td>
                      <td class="px-3.5 py-2.5 text-right font-semibold text-[#FF4D8D]">${formatTHB(item.revenue)}</td>
                    </tr>
                  `,
                    )
                    .join('')}
                </tbody>
              </table>
            </div>
          </div>

          <div class="rounded-2xl border border-white/10 bg-[#131116] p-6">
            <h2 class="font-display text-base font-semibold text-white">สถานะสต็อกกล้องและแบตเตอรี่</h2>
            <div class="mt-4 divide-y divide-white/10">
              ${cameras
                .map((cam) => {
                  const lowBat = isCameraLowBattery(cam);
                  return `
                    <div class="py-3 flex items-center justify-between gap-2 text-xs">
                      <div class="min-w-0">
                        <p class="truncate font-medium text-white">${escapeHtml(cam.name)}</p>
                        <p class="text-zinc-400 tabular-nums">เครื่องว่าง ${cam.availableUnits}/${cam.totalUnits}</p>
                      </div>
                      <span class="shrink-0 tabular-nums font-medium ${lowBat ? 'text-amber-300' : 'text-emerald-300'}">
                        แบต ${cam.batteriesAvailable}/${cam.batteriesTotal} ${lowBat ? '(ใกล้หมด)' : ''}
                      </span>
                    </div>
                  `;
                })
                .join('')}
            </div>
          </div>
        </div>

        <!-- Daily Camera Availability & Booked Times Schedule -->
        <div class="rounded-2xl border border-white/10 bg-[#131116] p-6 space-y-5">
          <div class="flex flex-wrap items-center justify-between gap-4">
            <div>
              <h2 class="font-display text-base font-semibold text-white">ตารางคิวกล้องรายวัน &amp; แก้ไขคิวจอง (ว่าง / เต็ม)</h2>
              <p class="text-xs text-zinc-400 mt-0.5">ลงคิวเพิ่ม แก้ไขวัน-เวลา-รุ่นกล้อง หรือปลดล็อกคิวที่ลูกค้าจองไว้ได้ทันที</p>
            </div>
            <div class="flex flex-wrap items-center gap-2">
              <label for="admin-schedule-date-input" class="text-xs text-zinc-400">ระบุวัน:</label>
              <input
                type="date"
                id="admin-schedule-date-input"
                value="${escapeHtml(this.scheduleDateKey)}"
                class="rounded-xl border border-white/15 bg-[#09090B] px-3 py-1.5 text-xs text-white tabular-nums"
              />
              <button
                type="button"
                id="admin-refresh-schedule-btn"
                class="rounded-xl border border-white/15 bg-[#0B0A0D] px-3 py-1.5 text-xs text-zinc-200 hover:border-[#FF4D8D]"
              >
                รีเฟรชตารางเวลา
              </button>
              <button
                type="button"
                id="admin-open-new-queue-btn"
                data-open-manual-queue="1"
                class="rounded-xl bg-[#FF4D8D] px-3.5 py-1.5 text-xs font-semibold text-[#09090B] hover:bg-[#FF6BA0]"
              >
                + ลงคิวหน้าร้าน / LINE (ปิดคิวเต็ม)
              </button>
            </div>
          </div>

          <div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            ${cameras
              .map((cam) => {
                const sched = getCameraDailyScheduleSummary(cam, this.scheduleDateKey, slots);
                const bookedItems = sched.bookedIntervals.map((b) => {
                  const matchedOrder = b.bookingId ? orderById.get(b.bookingId) : undefined;
                  return {
                    slotId: b.slotId,
                    bookingId: b.bookingId || '',
                    label: b.label,
                    customerName: matchedOrder?.customerName || '',
                    rentalType: b.rentalType,
                  };
                });
                const isAllBooked = isCameraLockedUntilReturned(cam, slots) || sched.freeHours.length === 0;
                return `
                  <div class="rounded-xl border ${
                    bookedItems.length > 0 ? 'border-[#FF4D8D]/30' : 'border-white/10'
                  } bg-[#0B0A0D] p-4 space-y-2.5 text-xs">
                    <div class="flex items-center justify-between gap-2">
                      <p class="font-semibold text-white truncate">${escapeHtml(cam.name)}</p>
                      <span class="shrink-0 rounded px-2 py-0.5 text-[10px] font-medium ${
                        isAllBooked
                          ? 'bg-rose-500/20 text-rose-300'
                          : bookedItems.length > 0
                            ? 'bg-amber-500/15 text-amber-300'
                            : 'bg-emerald-500/15 text-emerald-300'
                      }">
                        ${
                          isAllBooked
                            ? 'เต็มทั้งวัน'
                            : bookedItems.length > 0
                              ? `มีจอง ${bookedItems.length} คิว`
                              : 'ว่างทั้งวัน'
                        }
                      </span>
                    </div>

                    <div class="rounded-lg border border-emerald-500/20 bg-emerald-500/[0.06] px-3 py-2">
                      <p class="text-[11px] font-semibold text-emerald-300">เวลาที่กล้องว่าง (${escapeHtml(this.scheduleDateKey)})</p>
                      <p class="text-[11px] text-emerald-100 mt-0.5 leading-relaxed">${escapeHtml(sched.freeRangesLabel)}</p>
                    </div>

                    <div class="rounded-lg border ${
                      bookedItems.length > 0 ? 'border-rose-500/25 bg-rose-500/[0.06]' : 'border-white/10 bg-white/[0.02]'
                    } px-3 py-2">
                      <p class="text-[11px] font-semibold ${bookedItems.length > 0 ? 'text-rose-300' : 'text-zinc-400'}">คิวที่จองไปแล้ว (ขึ้นเต็มหน้าเว็บ)</p>
                      ${
                        bookedItems.length === 0
                          ? `<p class="text-[11px] text-zinc-500 mt-0.5">ยังไม่มีคิวจองในวันนี้</p>`
                          : `<ul class="mt-1.5 space-y-1.5">
                              ${bookedItems
                                .map(
                                  (bi) => `
                                <li class="flex items-center justify-between gap-2 text-[11px] text-rose-200 tabular-nums">
                                  <span class="min-w-0 truncate">
                                    • ${escapeHtml(bi.label)} (${bi.rentalType === 'hourly' ? 'รายชม.' : 'รายวัน'})${
                                      bi.customerName
                                        ? ` — คุณ ${escapeHtml(bi.customerName)}`
                                        : bi.bookingId.startsWith('manual_')
                                          ? ' — คิวหน้าร้าน/LINE'
                                          : ''
                                    }
                                  </span>
                                  <button type="button" data-edit-slot="${escapeHtml(bi.slotId)}" class="shrink-0 rounded border border-white/20 bg-white/10 px-2 py-0.5 text-[10px] font-medium text-white hover:border-[#FF4D8D] hover:text-[#FF85B3]">
                                    แก้ไขคิว
                                  </button>
                                </li>
                              `,
                                )
                                .join('')}
                            </ul>`
                      }
                    </div>
                  </div>
                `;
              })
              .join('')}
          </div>

          <!-- All Active & Upcoming Queues Table (Cross-Date Queue Editor) -->
          ${(() => {
            const activeSlots = [...slots]
              .filter((s) => s.status !== 'cancelled' && s.status !== 'completed')
              .sort((a, b) => a.startIso.localeCompare(b.startIso));
            return `
              <div class="space-y-2 pt-2 border-t border-white/10">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <h3 class="text-xs font-semibold text-zinc-200">รายการคิวจองที่กำลังใช้งานทั้งหมด (${activeSlots.length} คิว · แสดงเต็มหน้าเว็บ)</h3>
                  <span class="text-[11px] text-zinc-400">คลิก "แก้ไขคิว" เพื่อเปลี่ยนกล้อง เปลี่ยนวัน-เวลา หรือ "ลบคิว" เพื่อเปิดคิวว่าง</span>
                </div>
                ${
                  activeSlots.length === 0
                    ? `<p class="rounded-xl border border-white/10 bg-[#0B0A0D] px-4 py-4 text-center text-xs text-zinc-500">ยังไม่มีคิวที่จองไว้ในระบบ</p>`
                    : `<div class="overflow-x-auto rounded-xl border border-white/10 bg-[#0B0A0D]">
                        <table class="w-full text-left text-xs">
                          <thead class="border-b border-white/10 text-[11px] text-zinc-400">
                            <tr>
                              <th class="px-3.5 py-2.5">กล้อง</th>
                              <th class="px-3.5 py-2.5">ช่วงวัน-เวลาที่จอง (เต็ม)</th>
                              <th class="px-3.5 py-2.5">ที่มาคิว / ลูกค้า</th>
                              <th class="px-3.5 py-2.5">สถานะ</th>
                              <th class="px-3.5 py-2.5 text-right">แก้ไขคิว</th>
                            </tr>
                          </thead>
                          <tbody class="divide-y divide-white/10">
                            ${activeSlots
                              .map((s) => {
                                const linkedOrder = orderById.get(s.bookingId);
                                const isManual = s.bookingId.startsWith('manual_');
                                return `
                                  <tr class="hover:bg-white/[0.02]">
                                    <td class="px-3.5 py-2.5 font-medium text-white">${escapeHtml(s.cameraName)}</td>
                                    <td class="px-3.5 py-2.5 tabular-nums text-rose-200">
                                      ${escapeHtml(s.startIso.replace('T', ' ').slice(0, 16))} → ${escapeHtml(s.endIso.replace('T', ' ').slice(0, 16))} (${s.rentalType === 'hourly' ? 'รายชม.' : 'รายวัน'})
                                    </td>
                                    <td class="px-3.5 py-2.5 text-zinc-300">
                                      ${
                                        linkedOrder
                                          ? `คุณ ${escapeHtml(linkedOrder.customerName)} · #${escapeHtml(linkedOrder.id.slice(-6).toUpperCase())}`
                                          : isManual
                                            ? 'แอดมินลงคิว (หน้าร้าน / LINE)'
                                            : `ตั๋ว #${escapeHtml(s.bookingId.slice(-8).toUpperCase())}`
                                      }
                                    </td>
                                    <td class="px-3.5 py-2.5">
                                      <span class="inline-block rounded px-2 py-0.5 text-[10px] font-semibold ${
                                        s.status === 'active'
                                          ? 'bg-sky-500/20 text-sky-300'
                                          : 'bg-rose-500/20 text-rose-300'
                                      }">
                                        ${s.status === 'active' ? 'กำลังเช่า (เต็ม)' : 'จองแล้ว (เต็ม)'}
                                      </span>
                                    </td>
                                    <td class="px-3.5 py-2.5 text-right">
                                      <div class="inline-flex items-center gap-1.5">
                                        <button type="button" data-edit-slot="${escapeHtml(s.id)}" class="rounded-lg border border-[#FF4D8D]/40 bg-[#FF4D8D]/10 px-2.5 py-1 text-[11px] font-semibold text-[#FF85B3] hover:bg-[#FF4D8D]/20">
                                          แก้ไขคิว
                                        </button>
                                        <button type="button" data-delete-slot="${escapeHtml(s.id)}" class="rounded-lg border border-rose-500/35 px-2.5 py-1 text-[11px] text-rose-300 hover:bg-rose-500/15">
                                          ลบคิว
                                        </button>
                                      </div>
                                    </td>
                                  </tr>
                                `;
                              })
                              .join('')}
                          </tbody>
                        </table>
                      </div>`
                }
              </div>
            `;
          })()}
        </div>

        <!-- Per-Customer Deposit Notification Ledger -->
        <div class="rounded-2xl border border-rose-500/30 bg-[#131116] p-6 space-y-4">
          <div class="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 class="font-display text-base font-semibold text-white">แจ้งเตือนและรายการลูกค้าโอนมัดจำ ฿100 (แยกเป็นรายคน)</h2>
              <p class="text-xs text-zinc-400 mt-0.5">คิวที่กดจบงานถือว่าคืนมัดจำแล้วและระบบจะลบคิวนั้นออกทันทีเพื่อไม่ให้สับสน · คิวที่จบงานแล้วสามารถกดลบออกได้เลย</p>
            </div>
            <div class="flex flex-wrap items-center gap-2 text-[11px]">
              <span class="rounded-lg border border-rose-500/70 bg-rose-500/20 px-2.5 py-1 font-semibold text-rose-300">ยังไม่โอนมัดจำ: ${pendingVerifyCount} คน</span>
              <span class="rounded-lg border border-rose-500/70 bg-rose-500/20 px-2.5 py-1 font-semibold text-rose-300">ยังไม่โอนมัดจำคืน: ${unrefundedCount} คน</span>
              <span class="rounded-lg border border-sky-500/35 bg-sky-500/15 px-2.5 py-1 text-sky-300">โอนมัดจำแล้ว: ${paidHeldCount} คน</span>
            </div>
          </div>

          ${
            validOrders.length === 0
              ? `<p class="rounded-xl border border-white/10 bg-[#0B0A0D] p-6 text-center text-xs text-zinc-400">ยังไม่มีรายการจองจากลูกค้า</p>`
              : `<div class="overflow-x-auto rounded-xl border border-white/10 bg-[#0B0A0D]">
                  <table class="w-full text-left text-xs">
                    <thead class="border-b border-white/10 text-[11px] text-zinc-400">
                      <tr>
                        <th class="px-4 py-3">ลูกค้า</th>
                        <th class="px-4 py-3">กล้อง &amp; วันที่เช่า</th>
                        <th class="px-4 py-3 text-right">มัดจำ</th>
                        <th class="px-4 py-3">แจ้งเตือนสถานะมัดจำ (รายคน)</th>
                        <th class="px-4 py-3">รูปรับ / รูปคืนกล้อง</th>
                        <th class="px-4 py-3 text-right">เช็กกล้อง &amp; คืนมัดจำ</th>
                      </tr>
                    </thead>
                    <tbody class="divide-y divide-white/10">
                      ${validOrders
                        .map((o) => {
                          const dep = getDepositStatusMeta(o);
                          return `
                            <tr class="hover:bg-white/[0.02]">
                              <td class="px-4 py-3">
                                <p class="font-semibold text-white">คุณ ${escapeHtml(o.customerName)}</p>
                                <p class="text-[11px] text-zinc-400">${escapeHtml(o.phone)}${o.guardianPhone ? ` · ผู้ปกครอง ${escapeHtml(o.guardianPhone)}` : ''} · ${escapeHtml(o.socialPlatform)}: ${escapeHtml(o.socialHandle)}${o.facebookHandle ? ` · FB: ${escapeHtml(o.facebookHandle)}` : ''}</p>
                              </td>
                              <td class="px-4 py-3">
                                <p class="text-zinc-200">${escapeHtml(o.cameraName)}</p>
                                <p class="text-[11px] text-zinc-400 tabular-nums">${escapeHtml(o.dateKey)} · #${escapeHtml(o.id.slice(-8).toUpperCase())}</p>
                              </td>
                              <td class="px-4 py-3 text-right font-semibold text-white tabular-nums">
                                ${formatTHB(dep.depositAmount)}
                              </td>
                              <td class="px-4 py-3">
                                <div class="flex flex-wrap gap-1.5">
                                  ${
                                    dep.needsDepositPayment
                                      ? `<span class="inline-block rounded-lg border border-rose-500/70 bg-rose-500/20 px-2.5 py-1 text-[11px] font-semibold text-rose-300">ยังไม่โอนมัดจำ</span>`
                                      : `<span class="inline-block rounded-lg border border-sky-500/35 bg-sky-500/15 px-2.5 py-1 text-[11px] font-medium text-sky-300">โอนมัดจำ ${formatTHB(dep.depositAmount)} แล้ว</span>`
                                  }
                                  ${
                                    dep.needsDepositRefund
                                      ? `<span class="inline-block rounded-lg border border-rose-500/70 bg-rose-500/20 px-2.5 py-1 text-[11px] font-semibold text-rose-300">ยังไม่โอนมัดจำคืน</span>`
                                      : ''
                                  }
                                  ${
                                    dep.readyToRefund
                                      ? `<span class="inline-block rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1 text-[11px] font-medium text-emerald-300">แนบรูปครบ 2 รูป</span>`
                                      : ''
                                  }
                                </div>
                              </td>
                              <td class="px-4 py-3 text-[11px]">
                                <div class="flex flex-wrap items-center gap-1.5">
                                  ${(() => {
                                    const unitPhotos = o.unitPhotoUrls || [];
                                    const isBusy = this.unitPhotoBusyOrderIds.has(o.id);
                                    return `
                                      <span class="rounded px-2 py-0.5 ${unitPhotos.length > 0 ? 'bg-emerald-500/15 text-emerald-300 font-semibold' : 'bg-amber-500/15 text-amber-200'}">
                                        รูปกล้องจริงให้ลูกค้า: ${unitPhotos.length > 0 ? `${unitPhotos.length}/3 ✓` : 'ยังไม่ถ่ายแนบ'}
                                      </span>
                                      <label class="rounded border border-[#FF4D8D]/45 bg-[#FF4D8D]/15 px-2 py-0.5 text-[10px] font-semibold text-[#FF85B3] hover:bg-[#FF4D8D]/25 ${isBusy || unitPhotos.length >= BLUEPRINT_LIMITS.realCameraImagesMaxCount ? 'opacity-50 pointer-events-none' : 'cursor-pointer'}">
                                        ${isBusy ? 'กำลังอัปโหลด...' : unitPhotos.length >= BLUEPRINT_LIMITS.realCameraImagesMaxCount ? 'ครบ 3 รูป' : '+ ถ่าย/แนบรูปกล้องจริง'}
                                        <input type="file" accept="image/*" multiple data-upload-order-unit-photos="${escapeHtml(o.id)}" ${isBusy || unitPhotos.length >= BLUEPRINT_LIMITS.realCameraImagesMaxCount ? 'disabled' : ''} class="hidden" />
                                      </label>
                                    `;
                                  })()}
                                  <span class="rounded px-2 py-0.5 ${dep.hasPickupPhoto ? 'bg-emerald-500/15 text-emerald-300' : 'bg-zinc-800 text-zinc-400'}">
                                    รับกล้อง: ${dep.hasPickupPhoto ? 'แนบแล้ว ✓' : 'ยังไม่แนบ'}
                                  </span>
                                  <span class="rounded px-2 py-0.5 ${dep.hasReturnPhoto ? 'bg-emerald-500/15 text-emerald-300' : 'bg-zinc-800 text-zinc-400'}">
                                    คืนกล้อง: ${dep.hasReturnPhoto ? 'แนบแล้ว ✓' : 'ยังไม่แนบ'}
                                  </span>
                                </div>
                              </td>
                              <td class="px-4 py-3 text-right">
                                <div class="inline-flex flex-wrap items-center justify-end gap-1.5">
                                  ${
                                    !dep.isPaid && !dep.isRefunded
                                      ? `<button type="button" data-quick-confirm-deposit="${escapeHtml(o.id)}" class="rounded-lg border border-sky-500/40 bg-sky-500/15 px-2.5 py-1 text-[11px] font-medium text-sky-200 hover:bg-sky-500/25 whitespace-nowrap">
                                          ยืนยันโอนมัดจำแล้ว
                                        </button>`
                                      : ''
                                  }
                                  ${
                                    dep.isRefunded
                                      ? `<span class="rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1 text-[11px] font-semibold text-emerald-300">
                                          คืนมัดจำแล้ว (จบงาน) ✓
                                        </span>
                                        <button
                                          type="button"
                                          data-quick-refund-deposit="${escapeHtml(o.id)}"
                                          class="rounded-lg border border-rose-500/40 bg-rose-500/15 px-2.5 py-1 text-[11px] font-semibold text-rose-200 hover:bg-rose-500/25 whitespace-nowrap"
                                        >
                                          ลบคิวออก
                                        </button>`
                                      : `<button
                                          type="button"
                                          data-quick-refund-deposit="${escapeHtml(o.id)}"
                                          class="rounded-lg bg-emerald-400 px-2.5 py-1 text-[11px] font-semibold text-[#09090B] hover:bg-emerald-300 whitespace-nowrap"
                                          title="กดจบงาน: ถือว่าคืนมัดจำแล้วและลบคิวนี้ออกจากหน้าแอดมินทันที"
                                        >
                                          กดจบงาน · คืนมัดจำ &amp; ลบคิว
                                        </button>`
                                  }
                                  <button
                                    type="button"
                                    data-accept-delete-order="${escapeHtml(o.id)}"
                                    ${this.acceptDeleteBusyOrderIds.has(o.id) ? 'disabled' : ''}
                                    class="rounded-lg border border-cyan-400/50 bg-cyan-500/15 px-2.5 py-1 text-[11px] font-semibold text-cyan-200 hover:bg-cyan-500/25 whitespace-nowrap disabled:opacity-50"
                                    title="อนุมัติรับคิว (PATCH) แล้วลบออกจากรายการ (DELETE) ผ่าน /api/bookings/[id]"
                                  >
                                    ${this.acceptDeleteBusyOrderIds.has(o.id) ? 'กำลังรับคิว & ลบ...' : 'รับคิว &amp; ลบออก'}
                                  </button>
                                  <button type="button" data-copy-return-time="${escapeHtml(o.id)}" class="rounded-lg border border-amber-400/45 bg-amber-500/15 px-2.5 py-1 text-[11px] font-semibold text-amber-200 hover:bg-amber-500/25 whitespace-nowrap">
                                    คัดลอกเวลาคืน
                                  </button>
                                  <button type="button" data-inspect-order="${escapeHtml(o.id)}" class="rounded-lg border border-white/15 px-2.5 py-1 text-[11px] text-zinc-200 hover:border-[#FF4D8D] whitespace-nowrap">
                                    ตรวจรูป / รายละเอียด
                                  </button>
                                </div>
                              </td>
                            </tr>
                          `;
                        })
                        .join('')}
                    </tbody>
                  </table>
                </div>`
          }
        </div>
      </div>
    `;
  }

  private renderOrdersTab(): string {
    const filtered =
      this.orderFilter === 'all'
        ? this.orders
        : this.orders.filter((o) => o.status === this.orderFilter);

    return `
      <div class="space-y-6">
        <div class="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 class="font-display text-2xl font-semibold text-white">คิวจองและตรวจสอบเอกสาร KYC</h1>
            <p class="text-xs text-zinc-400 mt-1">ตรวจสอบบัตรประชาชน รูปคู่บัตร โปรไฟล์ FB/IG ที่อยู่ และสลิปโอนเงินก่อนอนุมัติคิว</p>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <button type="button" data-open-manual-queue="1" class="rounded-xl bg-[#FF4D8D] px-3.5 py-1.5 text-xs font-semibold text-[#09090B] hover:bg-[#FF6BA0] whitespace-nowrap">
              + ลงคิวจองหน้าร้าน / LINE (ปิดคิวเต็ม)
            </button>
            <button type="button" id="admin-refresh-orders-btn" class="rounded-xl border border-white/15 bg-[#131116] px-3 py-1.5 text-xs text-zinc-200 hover:border-[#FF4D8D] whitespace-nowrap">
              ${this.ordersLoading ? 'กำลังโหลด...' : 'รีเฟรชคิวล่าสุด'}
            </button>
            <div class="flex items-center gap-1 rounded-xl border border-white/10 bg-[#131116] p-1 overflow-x-auto">
              ${(['all', 'pending', 'confirmed', 'active', 'returned', 'cancelled'] as const)
                .map(
                  (f) => `
                <button data-order-filter="${f}" class="rounded-lg px-3 py-1.5 text-xs font-medium whitespace-nowrap ${
                  this.orderFilter === f
                    ? 'bg-[#FF4D8D] text-[#09090B]'
                    : 'text-zinc-400 hover:text-white'
                }">
                  ${f === 'all' ? 'ทั้งหมด' : getStatusLabel(f)}
                </button>
              `,
                )
                .join('')}
            </div>
          </div>
        </div>

        ${
          filtered.length === 0
            ? `<div class="rounded-2xl border border-white/10 bg-[#131116] p-12 text-center text-sm text-zinc-400">${this.ordersLoading ? 'กำลังโหลดรายการจอง...' : 'ยังไม่มีรายการจองในหมวดนี้'}</div>`
            : `
          <div class="overflow-x-auto rounded-2xl border border-white/10 bg-[#131116]">
            <table class="w-full text-left text-sm">
              <thead class="border-b border-white/10 text-xs text-zinc-400">
                <tr>
                  <th class="px-4 py-3.5">รหัสคิว / วันที่</th>
                  <th class="px-4 py-3.5">ลูกค้า / โซเชียล</th>
                  <th class="px-4 py-3.5">กล้อง &amp; ช่วงเช่า</th>
                  <th class="px-4 py-3.5 text-right">ยอดชำระ / มัดจำ</th>
                  <th class="px-4 py-3.5">สถานะ</th>
                  <th class="px-4 py-3.5 text-right">จัดการ</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-white/10">
                ${filtered
                  .map((o) => {
                    const dep = getDepositStatusMeta(o);
                    const netRental = getBookingNetRentalPrice(o);
                    return `
                  <tr class="hover:bg-white/[0.02]">
                    <td class="px-4 py-3.5">
                      <p class="font-mono text-xs text-[#FF4D8D]">${escapeHtml(o.id)}</p>
                      <p class="text-xs text-zinc-400 tabular-nums">${escapeHtml(o.dateKey)}</p>
                      ${o.isManualOfflineBooking ? `<span class="mt-1 inline-block rounded border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">ลงคิวโดยแอดมิน</span>` : ''}
                    </td>
                    <td class="px-4 py-3.5">
                      <p class="font-medium text-white">${escapeHtml(o.customerName)}</p>
                      <p class="text-xs text-zinc-400">${escapeHtml(o.phone)}${o.guardianPhone ? ` · ผู้ปกครอง ${escapeHtml(o.guardianPhone)}` : ''}</p>
                      <p class="text-[11px] text-[#FF85B3]">${escapeHtml(o.socialPlatform)}: ${escapeHtml(o.socialHandle)}${o.facebookHandle ? ` · FB: ${escapeHtml(o.facebookHandle)}` : ''}</p>
                      ${o.customerAddress ? `<p class="text-[11px] text-zinc-500 max-w-[260px] truncate" title="${escapeHtml(o.customerAddress)}">ที่อยู่: ${escapeHtml(o.customerAddress)}</p>` : ''}
                    </td>
                    <td class="px-4 py-3.5">
                      <p class="text-white">${escapeHtml(o.cameraName)}</p>
                      <p class="text-xs text-zinc-400">${o.rentalType === 'hourly' ? 'รายชั่วโมง' : 'รายวัน'} (${o.durationCount} ${o.rentalType === 'hourly' ? 'ชม.' : 'วัน'}) · แบตเสริม ${o.extraBatteries}${o.rentReflex ? ` · +Reflex (${(o.reflexFee ?? 0) === 0 ? 'ฟรี' : formatTHB(o.reflexFee!)})` : ''}</p>
                      ${o.freeKeychainGift ? `<p class="text-[11px] text-emerald-300 font-medium mt-0.5">🎁 เช่ารีเฟลกซ์ฟรี (คืนพร้อมกล้อง) + แถมพวงกุญแจสุ่ม</p>` : ''}
                      <p class="text-[11px] text-[#FF85B3] mt-0.5">${escapeHtml(getHandoffLabel(o.handoffMethod))}${(o.shippingFee || 0) > 0 ? ` (${formatTHB(o.shippingFee!)})` : ''}${(o.returningDiscountAmount || 0) > 0 ? ` · ลดลูกค้าเก่า 5% (-${formatTHB(o.returningDiscountAmount!)})` : ''}${o.usedFreeSixth ? ' · ฟรีครั้งที่ 6' : o.promoCode ? ` · โค้ด ${escapeHtml(o.promoCode)}` : ''}</p>
                      ${(() => {
                        if (o.handoffMethod !== 'shipping') return '';
                        const tr = computeShippingTransitDates(o.dateKey, o.endIso.slice(0, 10));
                        return `<p class="text-[11px] text-amber-300 mt-0.5 tabular-nums">ร้านส่ง ${escapeHtml(tr.shipOutDateKey)} (ถึง ${escapeHtml(tr.receiveDateKey)}) · ส่งคืน ${escapeHtml(tr.returnShipDateKey)} (ถึงร้าน ${escapeHtml(tr.storeArriveDateKey)})</p>`;
                      })()}
                      ${
                        o.grabTrackingUrl
                          ? `<p class="text-[11px] text-emerald-300 mt-0.5">Grab: แนบลิงก์ติดตามแล้ว</p>`
                          : o.trackingNumber
                            ? `<p class="text-[11px] text-sky-300 mt-0.5 tabular-nums">${o.courierName ? `${escapeHtml(o.courierName)}: ` : 'พัสดุ: '}${escapeHtml(o.trackingNumber)}</p>`
                            : ''
                      }
                    </td>
                    <td class="px-4 py-3.5 text-right tabular-nums">
                      <p class="font-semibold text-white">${formatTHB(o.totalPrice)}</p>
                      <p class="text-[11px] text-zinc-400">ค่าเช่า ${formatTHB(netRental)} + มัดจำ ${formatTHB(dep.depositAmount)}</p>
                      <div class="mt-1 flex flex-wrap justify-end gap-1">
                        ${
                          dep.needsDepositPayment
                            ? `<span class="inline-block rounded border border-rose-500/70 bg-rose-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-rose-300">ยังไม่โอนมัดจำ</span>`
                            : dep.isPaid
                              ? `<span class="inline-block rounded border border-sky-500/35 bg-sky-500/15 px-1.5 py-0.5 text-[10px] text-sky-300">โอนมัดจำแล้ว</span>`
                              : ''
                        }
                        ${
                          dep.needsDepositRefund
                            ? `<span class="inline-block rounded border border-rose-500/70 bg-rose-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-rose-300">ยังไม่โอนมัดจำคืน</span>`
                            : ''
                        }
                      </div>
                    </td>
                    <td class="px-4 py-3.5 space-y-1">
                      <span class="inline-block rounded-lg border px-2.5 py-1 text-xs ${getStatusClasses(o.status)}">
                        ${getStatusLabel(o.status)}
                      </span>
                      ${(() => {
                        const unitPhotos = o.unitPhotoUrls || [];
                        return `<p class="text-[11px] ${unitPhotos.length > 0 ? 'text-emerald-300 font-semibold' : 'text-amber-300'}">
                          รูปจริงให้ลูกค้า: ${unitPhotos.length > 0 ? `${unitPhotos.length}/3 ✓` : 'ยังไม่ถ่ายแนบ'}
                        </p>`;
                      })()}
                      <p class="text-[11px] text-zinc-400">
                        รูปรับ: <span class="${dep.hasPickupPhoto ? 'text-emerald-300' : 'text-zinc-500'}">${dep.hasPickupPhoto ? '✓' : '✗'}</span> · รูปคืน: <span class="${dep.hasReturnPhoto ? 'text-emerald-300' : 'text-zinc-500'}">${dep.hasReturnPhoto ? '✓' : '✗'}</span>
                      </p>
                      ${
                        o.deliveryStatus || o.grabTrackingUrl || o.trackingNumber
                          ? `<p class="text-[11px] text-zinc-400">${escapeHtml(getDeliveryStatusLabel(o.deliveryStatus))}</p>`
                          : ''
                      }
                    </td>
                    <td class="px-4 py-3.5 text-right">
                      <div class="inline-flex flex-wrap items-center justify-end gap-1.5">
                        ${(() => {
                          const unitPhotos = o.unitPhotoUrls || [];
                          const isBusy = this.unitPhotoBusyOrderIds.has(o.id);
                          return `<label class="rounded-lg border border-[#FF4D8D]/45 bg-[#FF4D8D]/15 px-2.5 py-1.5 text-xs font-semibold text-[#FF85B3] hover:bg-[#FF4D8D]/25 whitespace-nowrap ${isBusy || unitPhotos.length >= BLUEPRINT_LIMITS.realCameraImagesMaxCount ? 'opacity-50 pointer-events-none' : 'cursor-pointer'}">
                            ${isBusy ? 'กำลังอัปโหลด...' : unitPhotos.length >= BLUEPRINT_LIMITS.realCameraImagesMaxCount ? 'รูปจริงครบ 3/3 ✓' : `📸 แนบรูปจริง (${unitPhotos.length}/3)`}
                            <input type="file" accept="image/*" multiple data-upload-order-unit-photos="${escapeHtml(o.id)}" ${isBusy || unitPhotos.length >= BLUEPRINT_LIMITS.realCameraImagesMaxCount ? 'disabled' : ''} class="hidden" />
                          </label>`;
                        })()}
                        <button type="button" data-copy-return-time="${escapeHtml(o.id)}" class="rounded-lg border border-amber-400/45 bg-amber-500/15 px-2.5 py-1.5 text-xs font-semibold text-amber-200 hover:bg-amber-500/25 whitespace-nowrap">
                          คัดลอกเวลาคืน
                        </button>
                        <button type="button" data-edit-order-queue="${escapeHtml(o.id)}" class="rounded-lg border border-white/15 px-2.5 py-1.5 text-xs text-zinc-200 hover:border-[#FF4D8D] whitespace-nowrap">
                          แก้ไขคิว
                        </button>
                        <button data-inspect-order="${escapeHtml(o.id)}" class="rounded-lg bg-[#FF4D8D] px-3 py-1.5 text-xs font-semibold text-[#09090B] hover:bg-[#FF6BA0] whitespace-nowrap">
                          ตรวจสอบ &amp; อัปเดต
                        </button>
                        ${
                          dep.isRefunded || o.status === 'cancelled'
                            ? `<button type="button" data-quick-refund-deposit="${escapeHtml(o.id)}" class="rounded-lg border border-rose-500/40 bg-rose-500/15 px-2.5 py-1.5 text-xs font-semibold text-rose-200 hover:bg-rose-500/25 whitespace-nowrap">
                                ลบคิวออก
                              </button>`
                            : `<button type="button" data-quick-refund-deposit="${escapeHtml(o.id)}" class="rounded-lg bg-emerald-400 px-2.5 py-1.5 text-xs font-semibold text-[#09090B] hover:bg-emerald-300 whitespace-nowrap">
                                กดจบงาน &amp; ลบคิว
                              </button>`
                        }
                        <button
                          type="button"
                          data-accept-delete-order="${escapeHtml(o.id)}"
                          ${this.acceptDeleteBusyOrderIds.has(o.id) ? 'disabled' : ''}
                          class="rounded-lg border border-cyan-400/50 bg-cyan-500/15 px-2.5 py-1.5 text-xs font-semibold text-cyan-200 hover:bg-cyan-500/25 whitespace-nowrap disabled:opacity-50"
                          title="อนุมัติรับคิว (PATCH) แล้วลบออกจากรายการ (DELETE) ผ่าน /api/bookings/[id]"
                        >
                          ${this.acceptDeleteBusyOrderIds.has(o.id) ? 'กำลังดำเนินการ...' : 'รับคิว &amp; ลบออก'}
                        </button>
                      </div>
                    </td>
                  </tr>
                `;
                  })
                  .join('')}
              </tbody>
            </table>
          </div>
          ${
            this.ordersHasMore
              ? `<div class="flex justify-center pt-2">
                  <button type="button" id="admin-load-more-orders-btn" class="rounded-xl border border-white/15 bg-[#131116] px-5 py-2 text-xs font-medium text-zinc-200 hover:border-[#FF4D8D]">
                    ${this.ordersLoading ? 'กำลังโหลด...' : 'โหลดคิวเก่าเพิ่ม (+10 รายการ)'}
                  </button>
                </div>`
              : ''
          }
        `
        }
      </div>
    `;
  }

  private renderInventoryTab(cameras: CameraItem[]): string {
    const editingCam = this.editingCameraId
      ? cameras.find((c) => c.id === this.editingCameraId) || null
      : null;
    const formHourlyPkgs = editingCam ? getCameraHourlyPackages(editingCam) : IXUS_HOURLY_PACKAGES;
    const formDailyPkgs = editingCam ? getCameraDailyPackages(editingCam) : STANDARD_DAILY_PACKAGES;
    const formPreviewImg =
      this.uploadedCamImage !== null
        ? isLegacyPlaceholderCameraImage(this.uploadedCamImage)
          ? ''
          : this.uploadedCamImage.trim()
        : getCameraDisplayImage(editingCam);

    return `
      <div class="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <!-- Camera List -->
        <div class="lg:col-span-2 space-y-4">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <h1 class="font-display text-2xl font-semibold text-white">จัดการกล้อง แพ็กเกจราคา และสต็อกแบตเตอรี่</h1>
            <div class="flex flex-wrap items-center gap-2">
              <button id="clear-all-cam-images-btn" type="button" class="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3.5 py-2 text-xs font-semibold text-rose-300 hover:bg-rose-500/20">
                ล้างรูปกล้องเป็นรูปเปล่า
              </button>
              <button id="sync-poster-catalog-btn" type="button" class="rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-3.5 py-2 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/20">
                ซิงก์กล้องทั้งหมดตามใบราคา (${cameras.length} รุ่น)
              </button>
              <button id="new-camera-btn" class="rounded-xl border border-[#FF4D8D]/40 bg-[#FF4D8D]/10 px-3.5 py-2 text-xs font-semibold text-[#FF85B3] hover:bg-[#FF4D8D]/20">
                + เพิ่มกล้องใหม่
              </button>
            </div>
          </div>

          ${(() => {
            const readyRealCount = cameras.filter((c) => c.realCameraImages && c.realCameraImages.length > 0).length;
            return `
              <div class="rounded-2xl border border-[#FF4D8D]/30 bg-[#131116] px-4 py-3 text-xs space-y-1">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <span class="font-semibold text-[#FF85B3]">
                    📸 วิธีแนบรูปจริงตัวกล้องให้ลูกค้า: แอดมินถ่ายแนบรายออเดอร์หลังลูกค้าจองเสร็จในแท็บ "คิวจอง"
                  </span>
                  <span class="rounded-full bg-white/10 px-2.5 py-0.5 text-[10px] font-semibold text-zinc-300 tabular-nums">
                    รูปสำรองประจำรุ่น: ${readyRealCount}/${cameras.length} รุ่น
                  </span>
                </div>
                <p class="text-[11px] text-zinc-400">
                  รูปจริงตัวกล้องที่ลูกค้าจะได้เห็น ให้แอดมินถ่ายและกดปุ่ม "📸 แนบรูปจริง" บนคิวของลูกค้าคนนั้นหลังจองเสร็จได้เลย (ส่วนรูปในหน้านี้นำไว้เป็นรูปกลางประจำรุ่นเท่านั้น)
                </p>
              </div>
            `;
          })()}

          <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
            ${cameras
              .map((cam) => {
                const lowBat = isCameraLowBattery(cam);
                const isQueueClosed = cam.isActive === false;
                const isToggling = this.togglingCamIds.has(cam.id);
                const isRealBusy = this.realPhotoBusyCamIds.has(cam.id);
                const realPhotos = cam.realCameraImages || [];
                const summary = getCameraRateSummary(cam);
                const camImg = getCameraDisplayImage(cam);
                return `
                  <div class="rounded-2xl border ${isQueueClosed ? 'border-rose-500/45 bg-[#1B1015]' : lowBat ? 'border-amber-500/40 bg-[#131116]' : 'border-white/10 bg-[#131116]'} p-4 space-y-3">
                    <div class="flex gap-3">
                      ${
                        camImg
                          ? `<img src="${escapeHtml(camImg)}" alt="${escapeHtml(cam.name)}" class="h-20 w-[124px] rounded-xl object-contain bg-[#FAF2F5] shrink-0" />`
                          : `<div class="h-20 w-[124px] rounded-xl border border-dashed border-white/20 bg-[#0B0A0D] flex flex-col items-center justify-center text-[10px] text-zinc-500 shrink-0 text-center px-1">
                              <svg viewBox="0 0 24 24" class="h-5 w-5 mb-1 opacity-60" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                <path d="M4 7h3l2-2h6l2 2h3a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2Z" />
                                <circle cx="12" cy="13" r="3.5" />
                              </svg>
                              ยังไม่มีรูป
                            </div>`
                      }
                      <div class="min-w-0 flex-1">
                        <div class="flex flex-wrap items-center justify-between gap-1.5">
                          <p class="text-xs text-[#FF4D8D]">${escapeHtml(cam.category)} · ${escapeHtml(cam.brand)}</p>
                          <span class="rounded px-2 py-0.5 text-[10px] font-semibold ${
                            isQueueClosed
                              ? 'border border-rose-500/40 bg-rose-500/20 text-rose-200'
                              : 'border border-emerald-500/30 bg-emerald-500/15 text-emerald-300'
                          }">
                            ${isQueueClosed ? 'ปิดรับคิวหน้าเว็บอยู่' : 'เปิดรับคิวหน้าเว็บ'}
                          </span>
                        </div>
                        <h3 class="font-display text-base font-semibold text-white truncate mt-0.5">${escapeHtml(cam.name)}</h3>
                        <p class="text-xs text-zinc-300 tabular-nums mt-0.5">${summary.minHourlyLabel} ${formatTHB(summary.minHourlyPrice)}–${formatTHB(summary.maxHourlyPrice)} · 1–7 วัน ${formatTHB(summary.oneDayPrice)}–${formatTHB(summary.sevenDayPrice)}</p>
                        <p class="text-[11px] text-zinc-500 tabular-nums">มัดจำ ${formatTHB(cam.depositAmount)}</p>
                      </div>
                    </div>

                    <div class="grid grid-cols-2 gap-2 text-xs">
                      <div class="rounded-xl border border-white/10 bg-[#0B0A0D] p-2.5 flex items-center justify-between">
                        <span class="text-zinc-400">ตัวกล้องว่าง</span>
                        <div class="flex items-center gap-1.5 tabular-nums">
                          <button data-stock-cam="${escapeHtml(cam.id)}" data-field="availableUnits" data-delta="-1" class="h-6 w-6 rounded bg-white/10 text-white hover:bg-white/20">-</button>
                          <span class="font-semibold text-white">${cam.availableUnits}/${cam.totalUnits}</span>
                          <button data-stock-cam="${escapeHtml(cam.id)}" data-field="availableUnits" data-delta="1" class="h-6 w-6 rounded bg-white/10 text-white hover:bg-white/20">+</button>
                        </div>
                      </div>
                      <div class="rounded-xl border ${lowBat ? 'border-amber-500/40 bg-amber-500/10' : 'border-white/10 bg-[#0B0A0D]'} p-2.5 flex items-center justify-between">
                        <span class="${lowBat ? 'text-amber-300' : 'text-zinc-400'}">แบตพร้อมใช้</span>
                        <div class="flex items-center gap-1.5 tabular-nums">
                          <button data-stock-cam="${escapeHtml(cam.id)}" data-field="batteriesAvailable" data-delta="-1" class="h-6 w-6 rounded bg-white/10 text-white hover:bg-white/20">-</button>
                          <span class="font-semibold ${lowBat ? 'text-amber-200' : 'text-white'}">${cam.batteriesAvailable}/${cam.batteriesTotal}</span>
                          <button data-stock-cam="${escapeHtml(cam.id)}" data-field="batteriesAvailable" data-delta="1" class="h-6 w-6 rounded bg-white/10 text-white hover:bg-white/20">+</button>
                        </div>
                      </div>
                    </div>

                    <!-- Dedicated Real Camera Photos Slot (Shown to Customers Right After Booking) -->
                    <div class="rounded-xl border ${
                      realPhotos.length > 0 ? 'border-emerald-500/35 bg-[#0D1412]' : 'border-amber-500/35 bg-[#15110B]'
                    } p-2.5 space-y-2 text-xs">
                      <div class="flex flex-wrap items-center justify-between gap-1.5">
                        <div class="flex items-center gap-1.5">
                          <span class="text-[11px] font-semibold text-[#FF85B3]">📸 รูปจริงตัวกล้อง (${realPhotos.length}/${BLUEPRINT_LIMITS.realCameraImagesMaxCount})</span>
                          <span class="rounded px-1.5 py-0.5 text-[9px] font-semibold ${
                            realPhotos.length > 0 ? 'bg-emerald-500/20 text-emerald-300' : 'bg-amber-500/20 text-amber-200'
                          }">${realPhotos.length > 0 ? 'พร้อมโชว์หลังจอง ✓' : 'ยังไม่แนบรูปจริง'}</span>
                        </div>
                        <label class="rounded-lg border border-[#FF4D8D]/45 bg-[#FF4D8D]/15 px-2.5 py-1 text-[10px] font-semibold text-[#FF85B3] hover:bg-[#FF4D8D]/25 ${isRealBusy || realPhotos.length >= BLUEPRINT_LIMITS.realCameraImagesMaxCount ? 'opacity-50 pointer-events-none' : 'cursor-pointer'}">
                          ${isRealBusy ? 'กำลังอัปโหลด...' : realPhotos.length >= BLUEPRINT_LIMITS.realCameraImagesMaxCount ? 'ครบ 3 รูปแล้ว' : '+ แนบรูปจริงกล้อง (สูงสุด 3 รูป)'}
                          <input type="file" accept="image/*" multiple data-add-card-real-img="${escapeHtml(cam.id)}" ${isRealBusy || realPhotos.length >= BLUEPRINT_LIMITS.realCameraImagesMaxCount ? 'disabled' : ''} class="hidden" />
                        </label>
                      </div>
                      ${
                        realPhotos.length > 0
                          ? `<div class="grid grid-cols-3 gap-2">
                              ${realPhotos
                                .map(
                                  (imgSrc, idx) => `
                                <div class="relative rounded-lg overflow-hidden border border-white/15 bg-black">
                                  <button type="button" data-zoom-img="${escapeHtml(imgSrc)}" data-zoom-title="รูปจริง ${escapeHtml(cam.name)} #${idx + 1}" class="block w-full">
                                    <img src="${escapeHtml(imgSrc)}" alt="Real ${escapeHtml(cam.name)} ${idx + 1}" class="h-14 w-full object-cover" />
                                  </button>
                                  <button type="button" data-remove-card-real-img="${escapeHtml(cam.id)}" data-img-idx="${idx}" title="ลบรูปนี้" class="absolute top-0.5 right-0.5 h-5 w-5 rounded-full bg-black/85 text-[10px] font-bold text-rose-300 hover:bg-rose-500 hover:text-white">×</button>
                                </div>
                              `,
                                )
                                .join('')}
                            </div>`
                          : `<p class="text-[10px] text-zinc-400">แสดงให้ลูกค้าเห็นทันทีหลังจองเสร็จ (ถ่ายสภาพเครื่องจริงที่ร้านเตรียมไว้)</p>`
                      }
                    </div>

                    <div class="rounded-xl border border-white/10 bg-[#0B0A0D] p-2.5 space-y-1.5 text-xs">
                      <label class="block text-[11px] font-semibold text-zinc-300">แจ้งตำหนิกล้องตัวนี้ (แสดงเป็นตัวหนังสือเข้มหน้าเว็บ)</label>
                      <div class="flex items-center gap-1.5">
                        <input
                          type="text"
                          data-blemish-input="${escapeHtml(cam.id)}"
                          value="${escapeHtml(cam.blemishNote || '')}"
                          placeholder="เช่น มีรอยขนแมวข้างบอดี้ / ฝาแบตหลวมเล็กน้อย (เว้นว่างถ้าไม่มี)"
                          class="flex-1 min-w-0 rounded-lg border border-white/15 bg-[#131116] px-2.5 py-1.5 text-xs font-semibold text-white placeholder:font-normal placeholder:text-zinc-500"
                        />
                        <button
                          type="button"
                          data-save-blemish="${escapeHtml(cam.id)}"
                          class="rounded-lg border border-[#FF4D8D]/45 bg-[#FF4D8D]/15 px-2.5 py-1.5 text-[11px] font-semibold text-[#FF85B3] hover:bg-[#FF4D8D]/25 whitespace-nowrap shrink-0"
                        >
                          บันทึกตำหนิ
                        </button>
                      </div>
                    </div>

                    <div class="flex flex-wrap items-center justify-between gap-2 pt-1">
                      <span class="text-[11px] text-zinc-500">แบตเตือน ≤ ${cam.lowBatteryThreshold} · โทน ${cam.toneImages?.length || 0} · รูปจริง ${realPhotos.length}</span>
                      <div class="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          data-toggle-cam-active="${escapeHtml(cam.id)}"
                          ${isToggling ? 'disabled' : ''}
                          class="rounded-lg border px-2.5 py-1 text-xs font-semibold transition-colors disabled:opacity-50 ${
                            isQueueClosed
                              ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25'
                              : 'border-amber-500/50 bg-amber-500/15 text-amber-200 hover:bg-amber-500/25'
                          }"
                        >
                          ${isToggling ? 'กำลังอัปเดต...' : isQueueClosed ? 'เปิดรับคิวหน้าเว็บ' : 'ปิดรับคิวหน้าเว็บ'}
                        </button>
                        <label class="rounded-lg border border-[#FF4D8D]/40 bg-[#FF4D8D]/10 px-2.5 py-1 text-xs font-medium text-[#FF85B3] cursor-pointer hover:bg-[#FF4D8D]/20">
                          ${camImg ? 'เปลี่ยนรูป' : '+ ใส่รูป'}
                          <input type="file" accept="image/*" data-quick-cam-img="${escapeHtml(cam.id)}" class="hidden" />
                        </label>
                        <button data-edit-cam="${escapeHtml(cam.id)}" class="rounded-lg border border-white/15 px-3 py-1 text-xs text-zinc-200 hover:border-[#FF4D8D]">แก้ไข</button>
                        <button data-delete-cam="${escapeHtml(cam.id)}" class="rounded-lg border border-rose-500/30 px-3 py-1 text-xs text-rose-300 hover:bg-rose-500/10">ลบ</button>
                      </div>
                    </div>
                  </div>
                `;
              })
              .join('')}
          </div>
        </div>

        <!-- Add / Edit Camera Form (Self-service photo, tone samples, details) -->
        <div class="rounded-2xl border border-white/10 bg-[#131116] p-5 h-fit">
          <div class="flex items-center justify-between gap-2">
            <h2 class="font-display text-lg font-semibold text-white">
              ${editingCam ? `แก้ไข: ${escapeHtml(editingCam.name)}` : 'เพิ่มกล้องดิจิทัลรุ่นใหม่'}
            </h2>
            ${
              editingCam
                ? `<button type="button" id="cancel-edit-cam-btn" class="rounded-lg border border-white/15 px-2.5 py-1 text-[11px] text-zinc-300 hover:text-white">ยกเลิกแก้ไข</button>`
                : ''
            }
          </div>
          <form id="admin-camera-form" class="mt-4 space-y-3 text-xs">
            <input type="hidden" name="id" value="${escapeHtml(editingCam?.id || '')}" />
            <div>
              <label class="block text-zinc-400 mb-1">ชื่อรุ่นกล้อง</label>
              <input type="text" name="name" required value="${escapeHtml(editingCam?.name || '')}" placeholder="เช่น Canon IXY 430F" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white" />
            </div>
            <div class="grid grid-cols-2 gap-2">
              <div>
                <label class="block text-zinc-400 mb-1">แบรนด์</label>
                <input type="text" name="brand" required value="${escapeHtml(editingCam?.brand || 'Canon')}" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white" />
              </div>
              <div>
                <label class="block text-zinc-400 mb-1">หมวดหมู่</label>
                <select name="category" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white">
                  ${(['Compact Vlog', 'Retro Film-Look', 'Creator 4K', 'Street Pocket'] as CameraCategory[])
                    .map(
                      (cat) =>
                        `<option value="${cat}" ${editingCam?.category === cat ? 'selected' : ''}>${cat}</option>`,
                    )
                    .join('')}
                </select>
              </div>
            </div>
            <div class="grid grid-cols-3 gap-2">
              <div>
                <label class="block text-zinc-400 mb-1">เริ่มต้น 3 ชม. (฿)</label>
                <input type="number" name="hourlyRate" min="1" required value="${editingCam?.hourlyRate ?? 100}" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white tabular-nums" />
              </div>
              <div>
                <label class="block text-zinc-400 mb-1">เริ่มต้น 1 วัน (฿)</label>
                <input type="number" name="dailyRate" min="1" required value="${editingCam?.dailyRate ?? 270}" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white tabular-nums" />
              </div>
              <div>
                <label class="block text-zinc-400 mb-1">มัดจำ (฿)</label>
                <input type="number" name="depositAmount" min="0" required value="${editingCam?.depositAmount ?? 1000}" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white tabular-nums" />
              </div>
            </div>
            <!-- Package Tier Editor -->
            <div class="rounded-xl border border-[#FF4D8D]/25 bg-[#0B0A0D] p-3 space-y-2.5">
              <div class="flex flex-wrap items-center justify-between gap-1.5">
                <span class="font-semibold text-[#FF85B3]">แพ็กเกจราคาเช่า (รายชม. &amp; รายวัน)</span>
                <div class="flex gap-1">
                  <button type="button" data-preset-rate="ixus" class="rounded border border-white/15 px-2 py-0.5 text-[10px] text-zinc-200 hover:border-[#FF4D8D]">เรท IXUS (฿100/฿270)</button>
                  <button type="button" data-preset-rate="ixy430f" class="rounded border border-[#FF4D8D]/40 bg-[#FF4D8D]/10 px-2 py-0.5 text-[10px] text-[#FF85B3] hover:bg-[#FF4D8D]/20">เรท IXY 430F (฿155/฿350)</button>
                </div>
              </div>
              <div>
                <p class="text-[10px] text-zinc-400 mb-1">รายชั่วโมง (3–7 ชม.)</p>
                <div class="grid grid-cols-5 gap-1.5 tabular-nums">
                  ${[3, 4, 5, 6, 7]
                    .map(
                      (h) => `
                    <div>
                      <label class="block text-[10px] text-zinc-500 text-center">${h} ชม.</label>
                      <input type="number" name="pkg_h_${h}" min="1" value="${formHourlyPkgs[String(h)] ?? IXUS_HOURLY_PACKAGES[String(h)]}" class="w-full rounded-lg border border-white/15 bg-[#09090B] px-1.5 py-1 text-center text-xs text-white" />
                    </div>
                  `,
                    )
                    .join('')}
                </div>
              </div>
              <div>
                <p class="text-[10px] text-zinc-400 mb-1">รายวัน (1–7 วัน)</p>
                <div class="grid grid-cols-4 sm:grid-cols-7 gap-1.5 tabular-nums">
                  ${DAILY_PACKAGE_DURATIONS.map(
                    (d) => `
                    <div>
                      <label class="block text-[10px] text-zinc-500 text-center">${d} วัน</label>
                      <input type="number" name="pkg_d_${d}" min="1" value="${formDailyPkgs[String(d)] ?? STANDARD_DAILY_PACKAGES[String(d)]}" class="w-full rounded-lg border border-white/15 bg-[#09090B] px-1 py-1 text-center text-xs text-white" />
                    </div>
                  `,
                  ).join('')}
                </div>
              </div>
            </div>
            <div class="grid grid-cols-2 gap-2">
              <div>
                <label class="block text-zinc-400 mb-1">จำนวนเครื่องทั้งหมด</label>
                <input type="number" name="totalUnits" min="1" required value="${editingCam?.totalUnits ?? 1}" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white tabular-nums" />
              </div>
              <div>
                <label class="block text-zinc-400 mb-1">เครื่องพร้อมเช่า</label>
                <input type="number" name="availableUnits" min="0" required value="${editingCam?.availableUnits ?? 1}" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white tabular-nums" />
              </div>
            </div>
            <div class="grid grid-cols-3 gap-2">
              <div>
                <label class="block text-zinc-400 mb-1">แบตทั้งหมด</label>
                <input type="number" name="batteriesTotal" min="0" required value="${editingCam?.batteriesTotal ?? 2}" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white tabular-nums" />
              </div>
              <div>
                <label class="block text-zinc-400 mb-1">แบตพร้อมใช้</label>
                <input type="number" name="batteriesAvailable" min="0" required value="${editingCam?.batteriesAvailable ?? 2}" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white tabular-nums" />
              </div>
              <div>
                <label class="block text-zinc-400 mb-1">เตือนเมื่อแบต ≤</label>
                <input type="number" name="lowBatteryThreshold" min="0" required value="${editingCam?.lowBatteryThreshold ?? 1}" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white tabular-nums" />
              </div>
            </div>
            <div>
              <label class="block text-zinc-400 mb-1">สเปกกล้องย่อ</label>
              <input type="text" name="specs" required value="${escapeHtml(editingCam?.specs || '20MP · Built-in Flash · Wi-Fi')}" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white" />
            </div>
            <div>
              <label class="block text-zinc-400 mb-1">คำอธิบายโทนภาพ (แสดงในการ์ดและหน้าตัวอย่างโทน)</label>
              <input type="text" name="toneNote" value="${escapeHtml(editingCam?.toneNote || 'ดูตัวอย่างโทนภาพทาง IG ร้าน')}" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white" />
            </div>
            <div>
              <label class="block text-zinc-300 font-semibold mb-1">แจ้งตำหนิของกล้องตัวนี้ (แสดงตัวหนังสือเข้มให้ลูกค้าเห็น)</label>
              <input type="text" name="blemishNote" value="${escapeHtml(editingCam?.blemishNote || '')}" placeholder="เช่น มีรอยถลอกมุมซ้ายเล็กน้อย (เว้นว่างหากไม่มีตำหนิ)" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm font-semibold text-white placeholder:font-normal placeholder:text-zinc-500" />
            </div>
            <div>
              <label class="block text-zinc-400 mb-1">รายละเอียดกล้องเพิ่มเติม (อุปกรณ์ในเซ็ต / จุดเด่น)</label>
              <textarea name="description" rows="3" required class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white">${escapeHtml(editingCam?.description || 'กล้องดิจิทัลพร้อมเมมโมรีการ์ดและสายคล้องมือ')}</textarea>
            </div>

            <!-- Main Camera Photo Upload / URL (strictly per camera model) -->
            <div class="rounded-xl border border-white/10 bg-[#0B0A0D] p-3 space-y-2">
              <div class="flex items-center justify-between">
                <label class="font-semibold text-[#FF85B3]">รูปตัวกล้องเฉพาะรุ่นนี้ (แยกอิสระตัวใครตัวมัน)</label>
                ${
                  formPreviewImg
                    ? `<button type="button" id="clear-cam-image-btn" class="text-[11px] text-rose-300 hover:underline">ลบรูปกล้องรุ่นนี้</button>`
                    : ''
                }
              </div>
              <div class="flex items-center gap-3">
                ${
                  formPreviewImg
                    ? `<img src="${escapeHtml(formPreviewImg)}" alt="Camera Preview" class="h-14 w-[74px] rounded-lg object-cover border border-white/15 bg-[#F7ECE6] shrink-0" />`
                    : `<div class="h-14 w-[74px] rounded-lg border border-dashed border-white/25 bg-[#09090B] flex items-center justify-center text-[10px] text-zinc-500 text-center shrink-0 px-1">ไม่มีรูป</div>`
                }
                <div class="flex-1 space-y-1.5">
                  <label class="inline-block rounded-lg border border-[#FF4D8D]/40 bg-[#FF4D8D]/10 px-3 py-1.5 text-[11px] font-medium text-[#FF85B3] cursor-pointer hover:bg-[#FF4D8D]/20">
                    อัปโหลดรูปกล้องรุ่นนี้จากเครื่อง
                    <input type="file" id="admin-cam-image-file" accept="image/*" class="hidden" />
                  </label>
                  <input type="text" name="customImageUrl" value="${formPreviewImg && !formPreviewImg.startsWith('data:') ? escapeHtml(formPreviewImg) : ''}" placeholder="หรือวางลิงก์รูป https://..." class="w-full rounded-lg border border-white/15 bg-[#09090B] px-2.5 py-1.5 text-[11px] text-white" />
                </div>
              </div>
              <p class="text-[10px] text-zinc-500">แต่ละรุ่นใช้รูปของตัวเองแยกอิสระตัวใครตัวมัน ไม่นำรูปรวมของร้านมาทับการ์ดกล้อง</p>
            </div>

            <!-- Tone Sample Photos Upload (up to 4 photos) -->
            <div class="rounded-xl border border-[#FF4D8D]/25 bg-[#0B0A0D] p-3 space-y-2.5">
              <div class="flex items-center justify-between">
                <label class="font-semibold text-[#FF85B3]">รูปตัวอย่างโทนภาพจากกล้อง (${this.uploadedToneImages.length}/4 รูป)</label>
                <label class="rounded-lg bg-[#FF4D8D]/15 border border-[#FF4D8D]/40 px-2.5 py-1 text-[11px] font-medium text-[#FF85B3] cursor-pointer hover:bg-[#FF4D8D]/25">
                  + อัปโหลดรูปโทนภาพ
                  <input type="file" id="admin-cam-tone-files" accept="image/*" multiple class="hidden" />
                </label>
              </div>
              ${
                this.uploadedToneImages.length > 0
                  ? `<div class="grid grid-cols-4 gap-2">
                      ${this.uploadedToneImages
                        .map(
                          (imgSrc, idx) => `
                        <div class="relative group rounded-lg overflow-hidden border border-white/15 bg-black">
                          <img src="${escapeHtml(imgSrc)}" alt="Tone ${idx + 1}" class="h-14 w-full object-cover" />
                          <button type="button" data-remove-tone-img="${idx}" class="absolute top-0.5 right-0.5 h-5 w-5 rounded-full bg-black/80 text-[10px] text-rose-300 hover:bg-rose-500 hover:text-white">×</button>
                        </div>
                      `,
                        )
                        .join('')}
                    </div>`
                  : `<p class="text-[11px] text-zinc-500">ยังไม่มีรูปตัวอย่างโทนภาพ (ลูกค้าจะเห็นเฉพาะข้อความและลิงก์ IG จนกว่าจะเพิ่มรูป)</p>`
              }
              <div class="flex gap-1.5">
                <input type="text" id="admin-tone-url-input" placeholder="หรือวางลิงก์รูปโทนภาพ https://..." class="flex-1 rounded-lg border border-white/15 bg-[#09090B] px-2.5 py-1.5 text-[11px] text-white" />
                <button type="button" id="admin-add-tone-url-btn" class="rounded-lg border border-white/15 px-2.5 py-1.5 text-[11px] text-zinc-200 hover:border-[#FF4D8D]">+ เพิ่มลิงก์</button>
              </div>
            </div>

            <!-- Real Physical Camera Photos (Shown After Booking Completed) -->
            <div class="rounded-xl border border-emerald-500/30 bg-[#0B0A0D] p-3 space-y-2.5">
              <div class="flex items-center justify-between gap-2">
                <div>
                  <label class="font-semibold text-emerald-300">📸 ที่วางรูปจริงตัวกล้องของร้าน (${this.uploadedRealCameraImages.length}/${BLUEPRINT_LIMITS.realCameraImagesMaxCount} รูป)</label>
                  <p class="text-[10px] text-zinc-400">ลูกค้าจะเห็นรูปจริงตัวกล้องเหล่านี้ทันทีหลังกดจองสำเร็จ</p>
                </div>
                <label class="rounded-lg bg-emerald-500/15 border border-emerald-500/40 px-2.5 py-1 text-[11px] font-medium text-emerald-300 cursor-pointer hover:bg-emerald-500/25 shrink-0">
                  + อัปโหลดรูปจริง
                  <input type="file" id="admin-cam-real-files" accept="image/*" multiple class="hidden" />
                </label>
              </div>
              ${
                this.uploadedRealCameraImages.length > 0
                  ? `<div class="grid grid-cols-3 gap-2">
                      ${this.uploadedRealCameraImages
                        .map(
                          (imgSrc, idx) => `
                        <div class="relative rounded-lg overflow-hidden border border-white/15 bg-black">
                          <img src="${escapeHtml(imgSrc)}" alt="Real camera ${idx + 1}" class="h-14 w-full object-cover" />
                          <button type="button" data-remove-form-real-img="${idx}" class="absolute top-0.5 right-0.5 h-5 w-5 rounded-full bg-black/80 text-[10px] text-rose-300 hover:bg-rose-500 hover:text-white">×</button>
                        </div>
                      `,
                        )
                        .join('')}
                    </div>`
                  : `<p class="text-[11px] text-zinc-500">ยังไม่ได้แนบรูปจริงตัวกล้อง (แนบได้สูงสุด 3 รูป หรือแนบตรงการ์ดกล้องด้านซ้ายได้ทันที)</p>`
              }
            </div>

            <button type="submit" class="w-full rounded-xl bg-[#FF4D8D] px-4 py-2.5 text-sm font-semibold text-[#09090B] hover:bg-[#FF6BA0]">
              ${editingCam ? 'บันทึกการแก้ไขกล้อง' : 'เพิ่มกล้องเข้าสู่ระบบ'}
            </button>
          </form>
        </div>
      </div>
    `;
  }

  private renderMembersTab(): string {
    const promos = this.getPromos();
    const settings = this.getSettings();
    const pointValue = settings.pointValueThb ?? 270;
    const dailyEarn = settings.dailyPointsEarned ?? 1;
    const q = this.memberSearchQuery.trim().toLowerCase();
    const filteredMembers = q
      ? this.members.filter(
          (m) =>
            m.displayName.toLowerCase().includes(q) ||
            (m.phone || '').toLowerCase().includes(q) ||
            (m.socialHandle || '').toLowerCase().includes(q) ||
            (m.email || '').toLowerCase().includes(q),
        )
      : this.members;

    return `
      <div class="space-y-8">
        <!-- Returning Customer Manual Registration & Custom Points Editor -->
        <div class="rounded-2xl border border-[#FF4D8D]/30 bg-[#131116] p-6 space-y-4">
          <div class="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p class="text-xs font-semibold text-[#FF4D8D]">บันทึกลูกค้าเก่า &amp; ปรับแต้มสะสมด้วยตัวเอง</p>
              <h2 class="font-display text-lg font-semibold text-white">เพิ่มข้อมูลลูกค้าที่เคยเช่า &amp; เพิ่มแต้มสะสม</h2>
              <p class="text-xs text-zinc-400 mt-0.5">
                กรอกชื่อ เบอร์โทร และจำนวนครั้ง/แต้มสะสมของลูกค้าที่เคยเช่ากับร้านได้เลย เมื่อลูกค้ากรอกเบอร์โทรนี้หน้าเว็บจะเห็น <strong class="text-emerald-300">แต้มสะสมและแสตมป์ทันที</strong> (ส่วนลดเพิ่มเติมต้องขอโค้ดจากทางร้านเท่านั้น)
              </p>
            </div>
            ${
              this.editingMemberUid
                ? `<button type="button" id="admin-reset-member-form-btn" class="rounded-lg border border-white/15 px-3 py-1.5 text-xs text-zinc-300 hover:border-[#FF4D8D] hover:text-white">
                    ยกเลิกแก้ไข / เพิ่มคนใหม่
                  </button>`
                : ''
            }
          </div>

          <form id="admin-upsert-member-form" class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3 text-xs">
            <div class="lg:col-span-2">
              <label class="block text-zinc-400 mb-1">ชื่อลูกค้า *</label>
              <input
                type="text"
                name="displayName"
                required
                maxlength="${BLUEPRINT_LIMITS.nameMax}"
                value="${escapeHtml(this.memberFormDraft.displayName)}"
                placeholder="เช่น คุณมิ้นท์ / น้องบิว"
                class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white"
              />
            </div>
            <div class="lg:col-span-2">
              <label class="block text-zinc-400 mb-1">เบอร์โทรศัพท์ลูกค้า * (ใช้เช็กแต้มหน้าเว็บ)</label>
              <input
                type="tel"
                name="phone"
                required
                maxlength="${BLUEPRINT_LIMITS.phoneMax}"
                value="${escapeHtml(this.memberFormDraft.phone)}"
                placeholder="เช่น 081-234-5678"
                class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white tabular-nums"
              />
            </div>
            <div class="lg:col-span-2">
              <label class="block text-zinc-400 mb-1">โซเชียล (IG / FB / LINE)</label>
              <input
                type="text"
                name="socialHandle"
                maxlength="${BLUEPRINT_LIMITS.socialHandleMax}"
                value="${escapeHtml(this.memberFormDraft.socialHandle)}"
                placeholder="เช่น IG: @mint.cam หรือ LINE"
                class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white"
              />
            </div>
            <div>
              <label class="block text-zinc-400 mb-1">จำนวนครั้งที่เคยเช่า</label>
              <input
                type="number"
                name="totalOrders"
                min="0"
                max="100000"
                required
                value="${this.memberFormDraft.totalOrders}"
                class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white tabular-nums"
              />
            </div>
            <div>
              <label class="block text-[#FF85B3] font-medium mb-1">แต้มสะสม (แต้ม)</label>
              <input
                type="number"
                name="points"
                min="0"
                max="10000000"
                required
                value="${this.memberFormDraft.points}"
                class="w-full rounded-xl border border-[#FF4D8D]/40 bg-[#09090B] px-3 py-2 text-sm text-white tabular-nums"
              />
            </div>
            <div>
              <label class="block text-emerald-300 font-medium mb-1">แสตมป์ (0–5 ดวง)</label>
              <input
                type="number"
                name="stamps"
                min="0"
                max="20"
                required
                value="${this.memberFormDraft.stamps}"
                class="w-full rounded-xl border border-emerald-500/40 bg-[#09090B] px-3 py-2 text-sm text-white tabular-nums"
              />
            </div>
            <div class="sm:col-span-2 lg:col-span-3 flex items-end gap-2">
              <button
                type="submit"
                ${this.memberSaveBusy ? 'disabled' : ''}
                class="flex-1 rounded-xl bg-[#FF4D8D] px-4 py-2.5 text-sm font-semibold text-[#09090B] hover:bg-[#FF6BA0] disabled:opacity-60"
              >
                ${
                  this.memberSaveBusy
                    ? 'กำลังบันทึกข้อมูล...'
                    : this.editingMemberUid
                      ? 'บันทึกการแก้ไขข้อมูลลูกค้า & แต้มสะสม'
                      : '+ บันทึกลูกค้าที่เคยเช่า & เพิ่มแต้ม'
                }
              </button>
            </div>
          </form>
        </div>

        <!-- Promo Code Manager (% & Fixed THB + Birthday LINE promo) -->
        <div class="rounded-2xl border border-white/10 bg-[#131116] p-6 space-y-4">
          <div class="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 class="font-display text-lg font-semibold text-white">จัดการโปรโมชั่น &amp; โค้ดส่วนลด (% หรือ บาท)</h2>
              <p class="text-xs text-zinc-400">โค้ดทั้งหมดจะถูกซ่อนจากหน้าเว็บร้าน — ลูกค้าจะลดได้เฉพาะเมื่อทักขอโค้ดจากคุณทาง LINE ${escapeHtml(settings.lineId)} แล้วนำไปกรอกเท่านั้น</p>
            </div>
            <div class="flex flex-wrap items-center gap-2">
              ${
                promos.some((p) => p.isActive)
                  ? `<button type="button" id="disable-all-promos-btn" class="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-1.5 text-xs font-semibold text-rose-300 hover:bg-rose-500/20">
                      ปิดโค้ดทั้งหมด (${promos.filter((p) => p.isActive).length})
                    </button>`
                  : ''
              }
              <button type="button" id="quick-fill-bday-promo-btn" class="rounded-xl border border-[#FF4D8D]/40 bg-[#FF4D8D]/10 px-3 py-1.5 text-xs font-semibold text-[#FF85B3] hover:bg-[#FF4D8D]/20">
                + เติมต้นแบบโปรวันเกิด (%)
              </button>
            </div>
          </div>
          <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
            ${promos
              .map(
                (p) => `
              <div class="flex items-center justify-between gap-3 rounded-xl border ${p.isActive ? 'border-white/10 bg-[#0B0A0D]' : 'border-white/5 bg-[#09090B] opacity-60'} px-4 py-3 text-xs">
                <div class="min-w-0">
                  <div class="flex items-center gap-2">
                    <p class="font-mono text-sm font-bold text-[#FF4D8D]">${escapeHtml(p.code)}</p>
                    <span class="rounded bg-[#FF4D8D]/15 px-1.5 py-0.5 text-[10px] font-semibold text-[#FF85B3]">${escapeHtml(formatPromoBadge(p))}</span>
                  </div>
                  <p class="text-zinc-300 truncate mt-0.5">${escapeHtml(p.label || '')}</p>
                </div>
                <div class="flex items-center gap-1.5 shrink-0">
                  <button data-toggle-promo="${escapeHtml(p.id)}" class="rounded-lg border border-white/15 px-2 py-1 text-[11px] text-zinc-200 hover:border-[#FF4D8D]">
                    ${p.isActive ? 'ปิด' : 'เปิด'}
                  </button>
                  <button data-delete-promo="${escapeHtml(p.id)}" class="rounded-lg border border-rose-500/30 px-2 py-1 text-[11px] text-rose-300 hover:bg-rose-500/10">ลบ</button>
                </div>
              </div>
            `,
              )
              .join('')}
          </div>
          <form id="admin-add-promo-form" class="grid grid-cols-1 sm:grid-cols-5 gap-2 pt-2 text-xs">
            <input type="text" name="code" required placeholder="รหัสโค้ด เช่น BDAY15" class="rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white uppercase" />
            <select name="discountType" class="rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white">
              <option value="percent">ลดเป็นเปอร์เซ็นต์ (%)</option>
              <option value="fixed">ลดเป็นเงินบาท (฿)</option>
            </select>
            <input type="number" name="discountAmount" min="1" max="50000" required placeholder="ตัวเลข เช่น 15 หรือ 50" class="rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white tabular-nums" />
            <input type="text" name="label" placeholder="เช่น โปรวันเกิด ทัก LINE @960njzha" class="rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white" />
            <button type="submit" class="rounded-xl bg-[#FF4D8D] px-4 py-2 text-sm font-semibold text-[#09090B] hover:bg-[#FF6BA0]">+ เพิ่มโค้ดโปร</button>
          </form>
        </div>

        <div class="space-y-4">
          <div class="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 class="font-display text-2xl font-semibold text-white">รายชื่อสมาชิก แต้มสะสม (${dailyEarn} แต้ม = ${formatTHB(pointValue)}) &amp; แสตมป์ 1–5</h1>
              <p class="text-xs text-zinc-400 mt-1">เช่ารายวัน 1 วันขึ้นไปรับ +${dailyEarn} แต้ม (มูลค่า 1 แต้ม = ${formatTHB(pointValue)}) และ +1 ดวงแสตมป์เมื่อแอดมินอนุมัติ (ครบ ${settings.stampsForFreeRental ?? 5} ครั้งฟรีครั้งถัดไป)</p>
            </div>
            <div class="flex flex-wrap items-center gap-2">
              <form id="admin-member-search-form" class="flex items-center gap-1.5">
                <input
                  type="text"
                  name="memberQuery"
                  value="${escapeHtml(this.memberSearchQuery)}"
                  placeholder="ค้นหาชื่อ / เบอร์โทร..."
                  class="rounded-xl border border-white/15 bg-[#09090B] px-3 py-1.5 text-xs text-white w-44 sm:w-52"
                />
                <button type="submit" class="rounded-xl border border-[#FF4D8D]/40 bg-[#FF4D8D]/10 px-3 py-1.5 text-xs font-medium text-[#FF85B3] hover:bg-[#FF4D8D]/20">
                  ค้นหา
                </button>
                ${
                  this.memberSearchQuery
                    ? `<button type="button" id="admin-clear-member-search-btn" class="rounded-xl border border-white/15 px-2.5 py-1.5 text-xs text-zinc-400 hover:text-white">ล้าง</button>`
                    : ''
                }
              </form>
              <button type="button" id="admin-refresh-members-btn" class="rounded-xl border border-white/15 bg-[#131116] px-3.5 py-1.5 text-xs text-zinc-200 hover:border-[#FF4D8D] whitespace-nowrap">
                ${this.membersLoading ? 'กำลังโหลด...' : 'รีเฟรชรายชื่อสมาชิก'}
              </button>
            </div>
          </div>
          ${
            filteredMembers.length === 0
              ? `<div class="rounded-2xl border border-white/10 bg-[#131116] p-12 text-center text-sm text-zinc-400">${
                  this.membersLoading
                    ? 'กำลังโหลดข้อมูลสมาชิก...'
                    : this.memberSearchQuery
                      ? 'ไม่พบข้อมูลสมาชิกที่ตรงกับคำค้นหา'
                      : 'ยังไม่มีข้อมูลสมาชิกในระบบ สามารถเพิ่มลูกค้าเก่าได้จากฟอร์มด้านบน'
                }</div>`
              : `
            <div class="overflow-x-auto rounded-2xl border border-white/10 bg-[#131116]">
              <table class="w-full text-left text-sm">
                <thead class="border-b border-white/10 text-xs text-zinc-400">
                  <tr>
                    <th class="px-4 py-3.5">สมาชิก</th>
                    <th class="px-4 py-3.5">ติดต่อ / โซเชียล</th>
                    <th class="px-4 py-3.5">ระดับสมาชิก</th>
                    <th class="px-4 py-3.5 text-right">ประวัติเช่า</th>
                    <th class="px-4 py-3.5 text-right">แสตมป์ (0–5)</th>
                    <th class="px-4 py-3.5 text-right">แต้มส่วนลด</th>
                    <th class="px-4 py-3.5 text-right">ปรับแต้ม / แก้ไข</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-white/10">
                  ${filteredMembers
                    .map((m) => {
                      const isReturning = m.totalOrders >= 1 || (m.stamps ?? 0) >= 1 || m.points >= 1;
                      const isManualPreReg = m.uid.startsWith('manual_');
                      return `
                    <tr class="hover:bg-white/[0.02]">
                      <td class="px-4 py-3.5">
                        <div class="flex flex-wrap items-center gap-1.5">
                          <p class="font-medium text-white">${escapeHtml(m.displayName)}</p>
                          ${
                            isReturning
                              ? `<span class="rounded border border-emerald-500/40 bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-300">ลูกค้าเก่า</span>`
                              : ''
                          }
                          ${
                            isManualPreReg
                              ? `<span class="rounded border border-amber-500/35 bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-300">รอยืนยันเบอร์หน้าเว็บ</span>`
                              : ''
                          }
                          ${
                            m.kycVerified
                              ? `<span class="rounded border border-emerald-500/50 bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-300">✓ มีบัตรในคลัง</span>`
                              : ''
                          }
                        </div>
                        <p class="text-xs text-zinc-400 mt-0.5">${escapeHtml(m.email || (m.phone ? `โทร ${m.phone}` : 'ลูกค้าเบอร์โทร'))}</p>
                      </td>
                      <td class="px-4 py-3.5 text-xs text-zinc-300">
                        ${escapeHtml(m.phone || '-')} · ${escapeHtml(m.socialHandle || '-')}
                      </td>
                      <td class="px-4 py-3.5">
                        <span class="text-xs font-medium text-[#FF85B3]">${escapeHtml(m.tier)}</span>
                      </td>
                      <td class="px-4 py-3.5 text-right tabular-nums text-zinc-300">
                        ${formatTHB(m.totalSpent)} (${m.totalOrders} ครั้ง)
                      </td>
                      <td class="px-4 py-3.5 text-right tabular-nums font-semibold text-emerald-300">
                        ${m.stamps ?? 0} / 5
                      </td>
                      <td class="px-4 py-3.5 text-right tabular-nums font-semibold text-[#FF4D8D]">
                        ${m.points} แต้ม
                      </td>
                      <td class="px-4 py-3.5 text-right">
                        <div class="inline-flex flex-wrap justify-end items-center gap-1">
                          <button type="button" data-open-member-kyc="${escapeHtml(m.uid)}" class="rounded border ${
                            m.kycVerified
                              ? 'border-emerald-500/45 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25'
                              : 'border-zinc-500/40 bg-zinc-500/10 text-zinc-200 hover:border-[#FF4D8D]/50 hover:text-white'
                          } px-2 py-1 text-[11px] font-medium">
                            ${m.kycVerified ? 'ดูรูปบัตร' : 'เพิ่มรูปบัตร'}
                          </button>
                          <button data-member-stamp="${escapeHtml(m.uid)}" data-delta="-1" class="rounded border border-white/15 px-2 py-1 text-[11px] text-zinc-300 hover:text-white">-1 ดวง</button>
                          <button data-member-stamp="${escapeHtml(m.uid)}" data-delta="1" class="rounded border border-emerald-500/40 bg-emerald-500/10 px-2 py-1 text-[11px] text-emerald-300 hover:bg-emerald-500/20">+1 ดวง</button>
                          <button data-member-pts="${escapeHtml(m.uid)}" data-delta="-1" class="rounded border border-white/15 px-2 py-1 text-[11px] text-zinc-300 hover:text-white">-1 แต้ม</button>
                          <button data-member-pts="${escapeHtml(m.uid)}" data-delta="1" class="rounded border border-[#FF4D8D]/40 bg-[#FF4D8D]/10 px-2 py-1 text-[11px] text-[#FF85B3] hover:bg-[#FF4D8D]/20">+1 แต้ม</button>
                          <button data-member-pts="${escapeHtml(m.uid)}" data-delta="5" class="rounded border border-[#FF4D8D]/40 bg-[#FF4D8D]/15 px-2 py-1 text-[11px] font-semibold text-[#FF85B3] hover:bg-[#FF4D8D]/25">+5 แต้ม</button>
                          <button data-prefill-member="${escapeHtml(m.uid)}" class="rounded border border-sky-500/40 bg-sky-500/10 px-2 py-1 text-[11px] text-sky-300 hover:bg-sky-500/20">แก้ไข</button>
                        </div>
                      </td>
                    </tr>
                  `;
                    })
                    .join('')}
                </tbody>
              </table>
            </div>
            ${
              this.membersHasMore
                ? `<div class="flex justify-center pt-2">
                    <button type="button" id="admin-load-more-members-btn" class="rounded-xl border border-white/15 bg-[#131116] px-5 py-2 text-xs font-medium text-zinc-200 hover:border-[#FF4D8D]">
                      ${this.membersLoading ? 'กำลังโหลด...' : 'โหลดสมาชิกเพิ่ม (+30 คน)'}
                    </button>
                  </div>`
                : ''
            }
          `
          }
        </div>
      </div>
    `;
  }

  private renderSettingsTab(settings: StorePublicSettings): string {
    return `
      <div class="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <!-- Store Public Settings, Point Rules, Scan Pay & Rental Rules -->
        <div>
          <div class="rounded-2xl border border-white/10 bg-[#131116] p-6">
            <h2 class="font-display text-lg font-semibold text-white">ตั้งค่าข้อมูลร้าน แต้มสะสม (฿270) สแกนจ่าย &amp; กฎในการเช่า</h2>
            <form id="store-settings-form" class="mt-4 space-y-3 text-xs">
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label class="block text-zinc-400 mb-1">ชื่อร้าน</label>
                  <input type="text" name="shopName" required value="${escapeHtml(settings.shopName)}" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white" />
                </div>
                <div>
                  <label class="block text-zinc-400 mb-1">ธนาคาร / ประเภทการรับเงิน</label>
                  <input type="text" name="bankName" value="${escapeHtml(settings.bankName || 'พร้อมเพย์ / โอนบัญชีร้าน')}" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white" />
                </div>
              </div>
              <div class="grid grid-cols-2 gap-3">
                <div>
                  <label class="block text-zinc-400 mb-1">LINE OA ร้าน (โปรวันเกิด &amp; ติดต่อ)</label>
                  <input type="text" name="lineId" required value="${escapeHtml(settings.lineId)}" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white" />
                </div>
                <div>
                  <label class="block text-zinc-400 mb-1">IG ร้าน</label>
                  <input type="text" name="igHandle" required value="${escapeHtml(settings.igHandle)}" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white" />
                </div>
              </div>
              <div class="grid grid-cols-2 sm:grid-cols-5 gap-2 rounded-xl border border-[#FF4D8D]/25 bg-[#0B0A0D] p-3">
                <div>
                  <label class="block text-[#FF85B3] mb-1">เช่า 1 วัน+ ได้ (แต้ม)</label>
                  <input type="number" name="dailyPointsEarned" min="0" max="100" required value="${settings.dailyPointsEarned ?? 1}" class="w-full rounded-lg border border-white/15 bg-[#09090B] px-2.5 py-1.5 text-sm text-white tabular-nums" />
                </div>
                <div>
                  <label class="block text-[#FF85B3] mb-1">มูลค่า 1 แต้ม (บาท)</label>
                  <input type="number" name="pointValueThb" min="0" max="50000" required value="${settings.pointValueThb ?? 270}" class="w-full rounded-lg border border-white/15 bg-[#09090B] px-2.5 py-1.5 text-sm text-white tabular-nums" />
                </div>
                <div>
                  <label class="block text-[#FF85B3] mb-1">ครบกี่ครั้งฟรี</label>
                  <input type="number" name="stampsForFreeRental" min="1" max="20" required value="${settings.stampsForFreeRental ?? 5}" class="w-full rounded-lg border border-white/15 bg-[#09090B] px-2.5 py-1.5 text-sm text-white tabular-nums" />
                </div>
                <div>
                  <label class="block text-[#FF85B3] mb-1">ค่าส่งต่างจังหวัด (บาท)</label>
                  <input type="number" name="provincialShippingFee" min="0" max="5000" required value="${settings.provincialShippingFee ?? 85}" class="w-full rounded-lg border border-white/15 bg-[#09090B] px-2.5 py-1.5 text-sm text-white tabular-nums" />
                </div>
                <div>
                  <label class="block text-[#FF85B3] mb-1">ค่ามัดจำบวกในบิล (บาท)</label>
                  <input type="number" name="bookingDepositAmount" min="0" max="50000" required value="${settings.bookingDepositAmount ?? 100}" class="w-full rounded-lg border border-white/15 bg-[#09090B] px-2.5 py-1.5 text-sm text-white tabular-nums" />
                </div>
              </div>
              <div class="grid grid-cols-2 gap-3">
                <div>
                  <label class="block text-zinc-400 mb-1">เลข PromptPay / บัญชีรับเงิน</label>
                  <input type="text" name="promptPayId" required value="${escapeHtml(settings.promptPayId)}" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white" />
                </div>
                <div>
                  <label class="block text-zinc-400 mb-1">ชื่อบัญชี</label>
                  <input type="text" name="promptPayName" required value="${escapeHtml(settings.promptPayName)}" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white" />
                </div>
              </div>
              <div class="rounded-xl border border-white/10 bg-[#0B0A0D] p-3 space-y-2">
                <div class="flex items-center justify-between">
                  <label class="text-zinc-300 font-medium">รูป QR Code สแกนจ่าย (อัปโหลดรูป หรือใส่ลิงก์)</label>
                  <label class="rounded-lg border border-[#FF4D8D]/40 bg-[#FF4D8D]/10 px-2.5 py-1 text-[11px] font-medium text-[#FF85B3] cursor-pointer hover:bg-[#FF4D8D]/20">
                    อัปโหลดรูป QR
                    <input type="file" id="admin-qr-file-input" accept="image/*" class="hidden" />
                  </label>
                </div>
                ${
                  this.uploadedQrImage || settings.qrImageUrl
                    ? `<div class="flex items-center gap-3">
                        <img src="${escapeHtml(this.uploadedQrImage || settings.qrImageUrl || '')}" alt="QR Preview" class="h-14 w-14 rounded-lg bg-white p-1 object-contain" />
                        <button type="button" id="clear-qr-image-btn" class="text-[11px] text-rose-300 hover:underline">ลบรูป QR</button>
                      </div>`
                    : ''
                }
                <input type="text" name="qrImageUrl" value="${escapeHtml(this.uploadedQrImage && !this.uploadedQrImage.startsWith('data:') ? this.uploadedQrImage : settings.qrImageUrl && !settings.qrImageUrl.startsWith('data:') ? settings.qrImageUrl : '')}" placeholder="หรือวางลิงก์ https://..." class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-xs text-white" />
              </div>

              <!-- Store Group Camera Photo Upload (Replaces blue/brown camera photos) -->
              <div class="rounded-xl border border-[#FF4D8D]/25 bg-[#0B0A0D] p-3 space-y-2">
                <div class="flex items-center justify-between gap-2">
                  <label class="text-[#FF85B3] font-medium">รูปแบนเนอร์รวมกล้องหน้าแรก (ไม่ทับรูปกล้องแต่ละรุ่น)</label>
                  <label class="rounded-lg border border-[#FF4D8D]/40 bg-[#FF4D8D]/10 px-2.5 py-1 text-[11px] font-medium text-[#FF85B3] cursor-pointer hover:bg-[#FF4D8D]/20 whitespace-nowrap">
                    อัปโหลดรูปกล้องรวมร้าน
                    <input type="file" id="admin-store-group-file-input" accept="image/*" class="hidden" />
                  </label>
                </div>
                ${(() => {
                  const hasCustomGroup =
                    this.uploadedStoreGroupImage !== null
                      ? Boolean(this.uploadedStoreGroupImage)
                      : Boolean(settings.storeGroupImageUrl);
                  const previewGroup =
                    this.uploadedStoreGroupImage !== null
                      ? this.uploadedStoreGroupImage || DEFAULT_STORE_GROUP_CAMERA_IMAGE
                      : settings.storeGroupImageUrl || DEFAULT_STORE_GROUP_CAMERA_IMAGE;
                  return `<div class="flex items-center gap-3">
                      <img src="${escapeHtml(previewGroup)}" alt="Store Group Cameras Preview" class="h-14 w-16 rounded-lg border border-white/15 bg-black object-cover shrink-0" />
                      <div class="space-y-1">
                        <p class="text-[11px] text-zinc-300">${
                          hasCustomGroup
                            ? 'กำลังใช้รูปกล้องรวมของร้านที่อัปโหลดเอง'
                            : 'ใช้รูปกล้องรวมของร้านเริ่มต้นอยู่ (อัปโหลดรูปใหม่ทับได้)'
                        }</p>
                        ${hasCustomGroup ? `<button type="button" id="clear-store-group-image-btn" class="text-[11px] text-rose-300 hover:underline">กลับไปใช้รูปกล้องรวมเริ่มต้น</button>` : ''}
                      </div>
                    </div>`;
                })()}
                <input type="text" name="storeGroupImageUrl" value="${escapeHtml(this.uploadedStoreGroupImage && !this.uploadedStoreGroupImage.startsWith('data:') ? this.uploadedStoreGroupImage : settings.storeGroupImageUrl && !settings.storeGroupImageUrl.startsWith('data:') ? settings.storeGroupImageUrl : '')}" placeholder="หรือวางลิงก์รูปกล้องรวม https://..." class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-xs text-white" />
              </div>

              <!-- Dedicated Reflex Photo Upload / Placeholder Slot -->
              <div class="rounded-xl border border-[#FF4D8D]/25 bg-[#0B0A0D] p-3 space-y-2">
                <div class="flex items-center justify-between gap-2">
                  <label class="text-[#FF85B3] font-medium">รูป Reflex รีเฟลกซ์ (เว้นที่ไว้สำหรับวางรูปหน้าร้าน)</label>
                  <label class="rounded-lg border border-[#FF4D8D]/40 bg-[#FF4D8D]/10 px-2.5 py-1 text-[11px] font-medium text-[#FF85B3] cursor-pointer hover:bg-[#FF4D8D]/20 whitespace-nowrap">
                    อัปโหลดรูป Reflex
                    <input type="file" id="admin-reflex-file-input" accept="image/*" class="hidden" />
                  </label>
                </div>
                ${(() => {
                  const hasCustom =
                    this.uploadedReflexImage !== null
                      ? Boolean(this.uploadedReflexImage)
                      : Boolean(settings.reflexImageUrl);
                  const previewReflex =
                    this.uploadedReflexImage !== null
                      ? this.uploadedReflexImage || DEFAULT_REFLEX_IMAGE_URL
                      : settings.reflexImageUrl || DEFAULT_REFLEX_IMAGE_URL;
                  return `<div class="flex items-center gap-3">
                      <img src="${escapeHtml(previewReflex)}" alt="Reflex Preview" class="h-14 w-16 rounded-lg border border-white/15 bg-black object-cover shrink-0" />
                      <div class="space-y-1">
                        <p class="text-[11px] text-zinc-300">${
                          hasCustom
                            ? 'กำลังใช้รูป Reflex ที่กำหนดเอง'
                            : 'ใช้รูปรีเฟล็กสะท้อนแสงเริ่มต้นของร้านอยู่ (อัปโหลดรูปใหม่ทับได้)'
                        }</p>
                        ${hasCustom ? `<button type="button" id="clear-reflex-image-btn" class="text-[11px] text-rose-300 hover:underline">กลับไปใช้รูปเริ่มต้น</button>` : ''}
                      </div>
                    </div>`;
                })()}
                <input type="text" name="reflexImageUrl" value="${escapeHtml(this.uploadedReflexImage && !this.uploadedReflexImage.startsWith('data:') ? this.uploadedReflexImage : settings.reflexImageUrl && !settings.reflexImageUrl.startsWith('data:') ? settings.reflexImageUrl : '')}" placeholder="หรือวางลิงก์รูป Reflex https://..." class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-xs text-white" />
              </div>

              <!-- Dedicated Store Pickup Map Photo Upload / URL Slot -->
              <div class="rounded-xl border border-[#FF4D8D]/25 bg-[#0B0A0D] p-3 space-y-2">
                <div class="flex items-center justify-between gap-2">
                  <label class="text-[#FF85B3] font-medium">รูปแมพร้าน / แผนที่จุดรับกล้อง (วางรูปหรือลิงก์เพื่อแสดงหน้าร้าน)</label>
                  <label class="rounded-lg border border-[#FF4D8D]/40 bg-[#FF4D8D]/10 px-2.5 py-1 text-[11px] font-medium text-[#FF85B3] cursor-pointer hover:bg-[#FF4D8D]/20 whitespace-nowrap">
                    อัปโหลดรูปแมพร้าน
                    <input type="file" id="admin-pickup-map-file-input" accept="image/*" class="hidden" />
                  </label>
                </div>
                ${(() => {
                  const hasCustomMap =
                    this.uploadedPickupMapImage !== null
                      ? Boolean(this.uploadedPickupMapImage)
                      : Boolean(settings.pickupMapImageUrl);
                  const previewMap =
                    this.uploadedPickupMapImage !== null
                      ? this.uploadedPickupMapImage || PICKUP_MAP_IMAGE_PATH
                      : settings.pickupMapImageUrl || PICKUP_MAP_IMAGE_PATH;
                  return `<div class="flex items-center gap-3">
                      <img src="${escapeHtml(previewMap)}" alt="Pickup Map Preview" class="h-16 w-12 rounded-lg border border-white/15 bg-[#EFECE7] object-contain shrink-0" />
                      <div class="space-y-1">
                        <p class="text-[11px] text-zinc-300">${
                          hasCustomMap
                            ? 'กำลังใช้รูปแมพร้านที่อัปโหลด/กำหนดเอง'
                            : 'ใช้รูปแมพร้านเริ่มต้น (บ้านเลขที่ 90/1 ตรงข้ามร้านเคบับ) อัปโหลดทับได้'
                        }</p>
                        ${hasCustomMap ? `<button type="button" id="clear-pickup-map-btn" class="text-[11px] text-rose-300 hover:underline">กลับไปใช้รูปแมพเริ่มต้น</button>` : ''}
                      </div>
                    </div>`;
                })()}
                <input type="text" name="pickupMapImageUrl" value="${escapeHtml(this.uploadedPickupMapImage && !this.uploadedPickupMapImage.startsWith('data:') ? this.uploadedPickupMapImage : settings.pickupMapImageUrl && !settings.pickupMapImageUrl.startsWith('data:') ? settings.pickupMapImageUrl : '')}" placeholder="หรือวางลิงก์รูปแมพร้าน https://..." class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-xs text-white" />
              </div>

              <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label class="block text-zinc-400 mb-1">ชื่อจุดนัดรับร้าน</label>
                  <input type="text" name="pickupLocation" required value="${escapeHtml(settings.pickupLocation)}" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white" />
                </div>
                <div>
                  <label class="block text-zinc-400 mb-1">เวลาเปิด-ปิด</label>
                  <input type="text" name="openHours" required value="${escapeHtml(settings.openHours)}" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white" />
                </div>
              </div>
              <div>
                <label class="block text-zinc-400 mb-1">ที่อยู่ / จุดสังเกตสำหรับไรเดอร์ Grab</label>
                <input type="text" name="pickupAddress" value="${escapeHtml(settings.pickupAddress || '')}" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white" />
              </div>
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label class="block text-zinc-400 mb-1">ลิงก์ Google Maps ร้าน (พิกัดตรงของร้าน)</label>
                  <input type="text" name="mapUrl" value="${escapeHtml(settings.mapUrl || STORE_MAP_URL)}" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white" />
                  <p class="text-[10px] text-zinc-500 mt-1">พิกัดร้านหลัก: ${escapeHtml(STORE_MAP_URL)}</p>
                </div>
                <div>
                  <label class="block text-zinc-400 mb-1">คำอธิบายแผนผังเส้นทางรับ-ส่ง</label>
                  <input type="text" name="blueprintNote" value="${escapeHtml(settings.blueprintNote || '')}" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white" />
                </div>
              </div>
              <div>
                <label class="block text-zinc-400 mb-1">กฎในการเช่า (บรรทัดละ 1 ข้อ)</label>
                <textarea name="rulesText" rows="4" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-xs text-white">${escapeHtml(settings.rulesText || DEFAULT_RULES_LIST.join('\n'))}</textarea>
              </div>
              <button type="submit" class="w-full rounded-xl bg-[#FF4D8D] px-4 py-2.5 text-sm font-semibold text-[#09090B] hover:bg-[#FF6BA0]">
                บันทึกการตั้งค่าร้านทันที
              </button>
            </form>
          </div>
        </div>

        <!-- Full JSON Backup/Restore, Cloud Sync, Storage Telemetry, CSV & Change Admin PIN -->
        <div class="space-y-6">
          <div class="rounded-2xl border border-[#FF4D8D]/25 bg-[#131116] p-6 space-y-4 text-xs">
            <div>
              <h2 class="font-display text-base font-semibold text-white">ซิงก์ขึ้น Cloud และสำรองข้อมูลทั้งระบบ</h2>
              <p class="text-zinc-400 leading-relaxed mt-1">
                ${
                  isCloudFirestoreEnabled()
                    ? 'ทุกการแก้ไขในหน้าแอดมิน (ตำหนิกล้อง ปิดรับคิว รูปกล้อง ตั้งค่าร้าน และคิวจอง) จะอัปเดตไปยังมือถือลูกค้าทุกคนแบบเรียลไทม์ผ่าน Cloud Firestore ทันที หากเคยแก้ข้อมูลค้างไว้ในเครื่องนี้ก่อนอัปเดต ให้กดปุ่ม "ซิงก์ข้อมูลจากเครื่องนี้ขึ้น Cloud" 1 ครั้ง'
                    : 'ฐานข้อมูลทำงานบน LocalStorage ในเครื่อง — แนะนำให้กดสำรองข้อมูล (Export JSON) เก็บไว้เป็นประจำ'
                }
              </p>
            </div>
            ${
              isCloudFirestoreEnabled()
                ? `<div class="rounded-xl border border-emerald-500/35 bg-emerald-500/10 p-3.5 flex flex-wrap items-center justify-between gap-3">
                    <div class="space-y-0.5">
                      <p class="font-semibold text-emerald-300">ซิงก์ข้อมูลเก่าในเบราว์เซอร์นี้ขึ้น Cloud</p>
                      <p class="text-[11px] text-emerald-100/80">ส่งรายการกล้อง ตำหนิ รูปภาพ ตั้งค่าร้าน และคิวที่เคยบันทึกในเครื่องนี้ขึ้น Firestore ทันที</p>
                    </div>
                    <button type="button" data-push-local-cloud="1" class="rounded-xl bg-emerald-400 px-4 py-2 text-xs font-semibold text-[#09090B] hover:bg-emerald-300 whitespace-nowrap">
                      ซิงก์ข้อมูลจากเครื่องนี้ขึ้น Cloud
                    </button>
                  </div>`
                : ''
            }
            ${(() => {
              try {
                const stats = getStorageStatsAdmin();
                const mbUsed = (stats.totalBytes / (1024 * 1024)).toFixed(2);
                const mbQuota = (stats.quotaBytesEstimate / (1024 * 1024)).toFixed(1);
                const barTone =
                  stats.percentUsed >= 85
                    ? 'bg-rose-500'
                    : stats.percentUsed >= 65
                      ? 'bg-amber-400'
                      : 'bg-emerald-400';
                return `
                  <div class="rounded-xl border border-white/10 bg-[#0B0A0D] p-3.5 space-y-2">
                    <div class="flex items-center justify-between gap-2">
                      <span class="text-zinc-300 font-medium">แคชสำรองในเครื่อง (Local Cache)</span>
                      <span class="tabular-nums font-semibold text-white">${mbUsed} MB / ${mbQuota} MB (${stats.percentUsed}%)</span>
                    </div>
                    <div class="h-2 w-full rounded-full bg-white/10 overflow-hidden">
                      <div class="h-full ${barTone} transition-all" style="width: ${Math.min(100, stats.percentUsed)}%"></div>
                    </div>
                  </div>
                `;
              } catch {
                return '';
              }
            })()}
            <div class="flex flex-wrap gap-2">
              <button type="button" id="export-full-backup-btn" class="rounded-xl bg-[#FF4D8D] px-3.5 py-2 font-semibold text-[#09090B] hover:bg-[#FF6BA0]">
                สำรองข้อมูลทั้งหมด (Export JSON)
              </button>
              <label class="rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-3.5 py-2 font-semibold text-emerald-300 hover:bg-emerald-500/20 cursor-pointer">
                กู้คืนข้อมูล (Import JSON)
                <input type="file" id="import-full-backup-input" accept=".json,application/json" class="hidden" />
              </label>
              <button type="button" id="export-orders-csv-btn" class="rounded-xl border border-white/15 px-3.5 py-2 text-zinc-200 hover:border-[#FF4D8D]">
                ดาวน์โหลด CSV รายการจอง
              </button>
              <button type="button" id="copy-store-config-btn" class="rounded-xl border border-[#FF4D8D]/40 bg-[#FF4D8D]/10 px-3.5 py-2 font-semibold text-[#FF85B3] hover:bg-[#FF4D8D]/20">
                คัดลอกโค้ดตั้งค่า (storeConfig)
              </button>
              <button type="button" id="download-store-backup-btn" class="rounded-xl border border-white/15 px-3.5 py-2 text-zinc-200 hover:border-[#FF4D8D]">
                สำรองเฉพาะตั้งค่าร้าน (.json)
              </button>
            </div>
          </div>

          <div class="rounded-2xl border border-white/10 bg-[#131116] p-6 space-y-2.5 text-xs">
            <h2 class="font-display text-base font-semibold text-white">สถานะฐานข้อมูลและความปลอดภัยลูกค้า (Cloud Firestore Real-Time)</h2>
            <p class="text-zinc-400">สถานะ: <span class="font-semibold text-emerald-300">${
              isCloudFirestoreEnabled()
                ? `เชื่อมต่อ Cloud Firestore เรียลไทม์แล้ว (${escapeHtml(activeFirebaseInfo.projectId)} / ${escapeHtml(activeFirebaseInfo.firestoreDatabaseId)})`
                : 'โหมด LocalStorage ในเครื่อง'
            }</span></p>
            <p class="text-zinc-400">โดเมนปัจจุบัน: <span class="font-mono text-zinc-200">${escapeHtml(typeof window !== 'undefined' ? window.location.hostname : '')}</span></p>
            <p class="text-zinc-300 leading-relaxed">
              หน้าลูกค้าซิงก์กล้อง ตำหนิ สถานะเปิด/ปิดรับคิว และตารางว่างอัตโนมัติโดยไม่ต้องล็อกอิน ส่วนข้อมูลบัตรประชาชน เบอร์โทร และออเดอร์ทั้งหมดล็อกสิทธิ์ให้เฉพาะแอดมิน (${escapeHtml(ADMIN_OWNER_EMAIL)}) + Admin PIN เท่านั้น
            </p>
            <p class="text-[11px] text-amber-200/90 leading-relaxed">
              * หากนำลิงก์ไปเปิดบนโดเมน Vercel ของตัวเอง ให้เพิ่มโดเมน Vercel นั้นใน Firebase Console → Authentication → Settings → Authorized domains เพื่อให้แอดมินล็อกอิน Google ได้บน Vercel ด้วยค่ะ (ลูกค้าดู/จองได้ทันทีโดยไม่ต้องตั้งค่าเพิ่ม)
            </p>
          </div>

          <div class="rounded-2xl border border-white/10 bg-[#131116] p-6">
            <h2 class="font-display text-lg font-semibold text-white">เปลี่ยนรหัส Admin PIN</h2>
            <form id="change-admin-pin-form" class="mt-3 space-y-3 text-xs">
              <div>
                <label class="block text-zinc-400 mb-1">รหัส PIN ใหม่ (4-20 หลัก)</label>
                <input type="password" name="newPin" minlength="4" maxlength="20" required class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white" />
              </div>
              <button type="submit" class="rounded-xl border border-[#FF4D8D]/40 bg-[#FF4D8D]/10 px-4 py-2 text-xs font-semibold text-[#FF85B3] hover:bg-[#FF4D8D]/20">
                อัปเดตรหัส PIN
              </button>
            </form>
          </div>
        </div>
      </div>
    `;
  }

  private buildReturnReminderMessage(o: BookingOrder): string {
    const settings = this.getSettings();
    const fmtIso = (iso: string): string => {
      const clean = String(iso || '').trim();
      const [datePart, timePart = ''] = clean.split('T');
      const hhmm = timePart.slice(0, 5);
      const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(datePart || '');
      const dateDisplay = dateMatch ? `${dateMatch[3]}/${dateMatch[2]}/${dateMatch[1]}` : datePart;
      return hhmm ? `${dateDisplay} เวลา ${hhmm} น.` : dateDisplay;
    };
    const dep = getDepositStatusMeta(o);
    const durLabel = `${o.durationCount} ${o.rentalType === 'hourly' ? 'ชั่วโมง' : 'วัน'}`;
    const startText = fmtIso(o.startIso);
    const endText = fmtIso(o.endIso);
    const endDatePart = String(o.endIso || '').split('T')[0] || o.dateKey;
    const endDateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(endDatePart);
    const endDateDisplay = endDateMatch ? `${endDateMatch[3]}/${endDateMatch[2]}/${endDateMatch[1]}` : endDatePart;
    const lines = [
      `แจ้งกำหนดรับ–คืนกล้อง (${settings.shopName})`,
      `รหัสตั๋ว: #${o.id.toUpperCase()}`,
      `ผู้เช่า: ${o.customerName || '-'}`,
      `รุ่นกล้อง: ${o.cameraName} (${durLabel})`,
      `วิธีรับกล้อง: ${getHandoffLabel(o.handoffMethod)}`,
      `เวลารับกล้อง: ${startText}`,
      `⏰ กำหนดคืนกล้อง: ${endText}`,
      o.handoffMethod === 'shipping'
        ? `กรุณาส่งพัสดุคืนก่อน 15:30 น. วันที่ ${endDateDisplay} ที่ขนส่งใกล้บ้านนะคะ`
        : 'ต้องการต่อเวลาแจ้งล่วงหน้าอย่างน้อย 10 นาที • ส่งช้าได้ไม่เกิน 30 นาทีนะคะ',
      `ถ่ายรูปตอนรับและตอนคืนกล้องส่งในเว็บเพื่อรับมัดจำ ${formatTHB(dep.depositAmount)} คืนค่ะ`,
    ];
    return lines.join('\n');
  }

  private renderInspectOrderModal(): string {
    const o = this.inspectedOrder;
    if (!o) return '';
    const dep = getDepositStatusMeta(o);
    const netRental = getBookingNetRentalPrice(o);
    return `
      <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/85 backdrop-blur-sm p-4 overflow-y-auto">
        <div class="w-full max-w-3xl rounded-2xl border border-[#FF4D8D]/30 bg-[#131116] p-6 my-8 shadow-2xl space-y-5">
          <div class="flex items-start justify-between gap-4 border-b border-white/10 pb-4">
            <div>
              <p class="font-mono text-xs text-[#FF4D8D]">${escapeHtml(o.id)}</p>
              <h2 class="font-display text-xl font-semibold text-white">ตรวจสอบเอกสาร KYC มัดจำ รูปรับ-คืน และสถานะคิว</h2>
            </div>
            <div class="flex items-center gap-2 shrink-0">
              <button type="button" id="inspect-order-email-btn" class="rounded-lg border border-sky-500/40 bg-sky-500/10 px-3 py-1.5 text-xs font-medium text-sky-300 hover:bg-sky-500/20">
                แจ้งเตือนทาง Gmail
              </button>
              <button id="close-inspect-order-btn" class="rounded-lg border border-white/15 px-3 py-1.5 text-xs text-zinc-400 hover:text-white">ปิด</button>
            </div>
          </div>

          <div class="grid grid-cols-1 md:grid-cols-2 gap-4 text-sm">
            <div class="rounded-xl border border-white/10 bg-[#0B0A0D] p-4 space-y-1.5">
              <div class="flex items-center justify-between gap-2">
                <p class="text-xs text-zinc-400">ข้อมูลผู้เช่า${o.handoffMethod === 'shipping' ? ' / ที่อยู่ส่งพัสดุ' : ''}</p>
                ${
                  o.customerAddress
                    ? `<button type="button" data-copy-shipping-label="1" class="rounded-lg border border-[#FF4D8D]/40 bg-[#FF4D8D]/10 px-2.5 py-1 text-[11px] font-medium text-[#FF85B3] hover:bg-[#FF4D8D]/20">
                         คัดลอกชื่อ-เบอร์-ที่อยู่
                       </button>`
                    : ''
                }
              </div>
              <p class="font-semibold text-white">${escapeHtml(o.customerName)}</p>
              <p class="text-xs text-zinc-300">โทร: ${escapeHtml(o.phone)}${o.guardianPhone ? ` · <span class="text-amber-300">ผู้ปกครอง: ${escapeHtml(o.guardianPhone)}</span>` : ''}</p>
              ${o.customerAddress ? `<p class="text-xs text-zinc-300">ที่อยู่: ${escapeHtml(o.customerAddress)}</p>` : ''}
              ${
                o.customerEmail
                  ? `<p class="text-xs text-zinc-300">อีเมล: ${escapeHtml(o.customerEmail)}</p>`
                  : `<p class="text-xs text-zinc-400">บัญชีลูกค้า: เข้าใช้งานด้วยเบอร์โทรศัพท์</p>`
              }
              <p class="text-xs text-[#FF85B3]">${escapeHtml(o.socialPlatform)}: ${escapeHtml(o.socialHandle)}${o.facebookHandle ? ` · Facebook: ${escapeHtml(o.facebookHandle)}` : ''}</p>
              <p class="text-xs text-zinc-400">พร้อมส่งตั๋ว LINE: ${o.lineContacted ? 'ใช่' : 'ยังไม่ยืนยัน'} · ยอมชดใช้หากเสียหาย: <span class="${o.damageLiabilityAccepted ? 'text-emerald-300 font-semibold' : 'text-amber-300'}">${o.damageLiabilityAccepted ? 'ติ๊กยอมรับแล้ว ✓' : 'ตรวจสอบ'}</span> · กฎ/PDPA: ${o.rulesAccepted && o.pdpaConsentAccepted ? 'ครบถ้วน' : 'ตรวจสอบ'}</p>
            </div>
            <div class="rounded-xl border border-white/10 bg-[#0B0A0D] p-4 space-y-1.5">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <p class="text-xs text-zinc-400">รายละเอียดการเช่า &amp; ยอดบิลรวมมัดจำ</p>
                <div class="flex flex-wrap items-center gap-1.5">
                  <button type="button" data-copy-return-time="${escapeHtml(o.id)}" class="rounded-lg border border-amber-400/45 bg-amber-500/15 px-2.5 py-1 text-[11px] font-semibold text-amber-200 hover:bg-amber-500/25">
                    คัดลอกแจ้งเวลาคืน
                  </button>
                  <button type="button" data-edit-order-queue="${escapeHtml(o.id)}" class="rounded-lg border border-[#FF4D8D]/40 bg-[#FF4D8D]/10 px-2.5 py-1 text-[11px] font-semibold text-[#FF85B3] hover:bg-[#FF4D8D]/20">
                    แก้ไขวัน / เวลา / กล้องคิว
                  </button>
                </div>
              </div>
              <p class="font-semibold text-white">${escapeHtml(o.cameraName)}</p>
              <p class="text-xs text-zinc-300">แบบ ${o.rentalType === 'hourly' ? 'รายชั่วโมง' : 'รายวัน'} (${o.durationCount} ${o.rentalType === 'hourly' ? 'ชม.' : 'วัน'}) · แบตเสริม ${o.extraBatteries}${o.rentReflex ? ` · เช่า Reflex (${(o.reflexFee ?? 0) === 0 ? 'ฟรี 2 วัน+' : `+${formatTHB(o.reflexFee!)}`})` : ''}</p>
              ${o.freeKeychainGift ? `<p class="text-xs text-emerald-300 font-semibold">🎁 โปรเกิน 2 วัน: เช่ารีเฟลกซ์ฟรี (คืนพร้อมกล้อง) + แถมพวงกุญแจสุ่ม 1 ชิ้น</p>` : ''}
              <p class="text-xs text-zinc-300 tabular-nums">เริ่ม: ${escapeHtml(o.startIso.replace('T', ' '))} · คืน: ${escapeHtml(o.endIso.replace('T', ' '))}</p>
              <p class="text-xs text-emerald-300">วิธีรับกล้อง: ${escapeHtml(getHandoffLabel(o.handoffMethod))}${(o.shippingFee || 0) > 0 ? ` (ค่าส่ง ${formatTHB(o.shippingFee!)})` : ''}</p>
              ${(() => {
                if (o.handoffMethod !== 'shipping') return '';
                const tr = computeShippingTransitDates(o.dateKey, o.endIso.slice(0, 10));
                return `<p class="text-xs text-amber-300 tabular-nums">ไทม์ไลน์ส่งต่างจังหวัด: ร้านส่งให้ ${escapeHtml(tr.shipOutDateKey)} → ถึงลูกค้า ${escapeHtml(tr.receiveDateKey)} · ส่งคืน ${escapeHtml(tr.returnShipDateKey)} → ของถึงร้าน ${escapeHtml(tr.storeArriveDateKey)} (ล็อกคิวรวมวันส่ง)</p>`;
              })()}
              <p class="text-xs text-[#FF4D8D] font-semibold tabular-nums">
                ยอดโอนในบิล ${formatTHB(o.totalPrice)} (ค่าเช่า ${formatTHB(netRental)} + มัดจำ ${formatTHB(dep.depositAmount)}) ${(o.returningDiscountAmount || 0) > 0 ? `· ลดลูกค้าเก่า 5% (-${formatTHB(o.returningDiscountAmount!)}) ` : ''}${o.usedFreeSixth ? '· สิทธิ์ฟรีครั้งที่ 6' : o.promoCode ? `· โค้ด ${escapeHtml(o.promoCode)}` : ''}
              </p>
            </div>
          </div>

          <!-- Admin Post-Booking Real Camera Unit Photos (Customer Sees on Ticket) -->
          ${(() => {
            const unitPhotos = o.unitPhotoUrls || [];
            const isBusy = this.unitPhotoBusyOrderIds.has(o.id);
            return `
              <div class="rounded-xl border-2 border-[#FF4D8D]/45 bg-[#191117] p-4 space-y-3">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p class="text-sm font-semibold text-[#FF85B3]">📸 ถ่าย/แนบรูปตัวกล้องจริงให้ลูกค้า (หลังลูกค้าจองเสร็จ)</p>
                    <p class="text-[11px] text-zinc-300 mt-0.5">
                      รูปที่แนบตรงนี้จะไปแสดงบนหน้าตั๋วของลูกค้า (รหัสตั๋ว <strong class="font-mono text-white">#${escapeHtml(o.id.toUpperCase())}</strong>) ทันทีแบบเรียลไทม์
                    </p>
                  </div>
                  <label class="rounded-xl bg-[#FF4D8D] px-3.5 py-2 text-xs font-semibold text-[#09090B] hover:bg-[#FF6BA0] ${isBusy || unitPhotos.length >= BLUEPRINT_LIMITS.realCameraImagesMaxCount ? 'opacity-50 pointer-events-none' : 'cursor-pointer'} whitespace-nowrap shrink-0">
                    ${isBusy ? 'กำลังประทับเวลา & อัปโหลด...' : unitPhotos.length >= BLUEPRINT_LIMITS.realCameraImagesMaxCount ? 'แนบครบ 3 รูปแล้ว ✓' : `+ ถ่ายรูป / เลือกรูปกล้องจริง (${unitPhotos.length}/3)`}
                    <input type="file" accept="image/*" multiple data-upload-order-unit-photos="${escapeHtml(o.id)}" ${isBusy || unitPhotos.length >= BLUEPRINT_LIMITS.realCameraImagesMaxCount ? 'disabled' : ''} class="hidden" />
                  </label>
                </div>
                ${
                  unitPhotos.length > 0
                    ? `<div class="space-y-2">
                        <div class="grid grid-cols-3 gap-2.5">
                          ${unitPhotos
                            .map(
                              (src, idx) => `
                            <div class="relative rounded-xl overflow-hidden border border-emerald-500/35 bg-black">
                              <button type="button" data-zoom-img="${escapeHtml(src)}" data-zoom-title="รูปกล้องจริงออเดอร์ ${escapeHtml(o.id.toUpperCase())} #${idx + 1}" class="block w-full">
                                <img src="${escapeHtml(src)}" alt="Unit photo ${idx + 1}" class="h-28 w-full object-cover hover:scale-105 transition-transform" />
                              </button>
                              <button type="button" data-remove-order-unit-photo="${escapeHtml(o.id)}" data-img-idx="${idx}" title="ลบรูปนี้" class="absolute top-1.5 right-1.5 h-6 w-6 rounded-full bg-black/85 text-xs font-bold text-rose-300 hover:bg-rose-500 hover:text-white">×</button>
                            </div>
                          `,
                            )
                            .join('')}
                        </div>
                        <p class="text-[11px] text-emerald-300 tabular-nums">
                          ✓ ส่งขึ้นตั๋วลูกค้าแล้ว (${unitPhotos.length} รูป)${o.unitPhotoCapturedAt ? ` · แนบเมื่อ ${escapeHtml(formatThaiTimestamp(o.unitPhotoCapturedAt))}` : ''}
                        </p>
                      </div>`
                    : `<div class="rounded-xl border border-dashed border-[#FF4D8D]/35 bg-[#0B0A0D] px-4 py-4 text-center text-xs text-zinc-400">
                        ยังไม่ได้แนบรูปกล้องจริงให้ออเดอร์นี้ — แอดมินสามารถกดปุ่มสีชมพูด้านขวาบนเพื่อถ่ายรูปตัวกล้องจริงที่เตรียมให้ลูกค้าได้เลยค่ะ
                      </div>`
                }
              </div>
            `;
          })()}

          <!-- 3 KYC & Payment Photos -->
          ${(() => {
            const archivedId = this.inspectedOrderKyc?.idCardImage || '';
            const archivedSelfie = this.inspectedOrderKyc?.selfieWithIdImage || '';
            const displayIdCard = o.idCardImage || archivedId;
            const displaySelfie = o.selfieWithIdImage || archivedSelfie;
            const idFromArchive = !o.idCardImage && Boolean(archivedId);
            const selfieFromArchive = !o.selfieWithIdImage && Boolean(archivedSelfie);
            const hasOrderKycPair = Boolean(o.idCardImage && o.selfieWithIdImage);
            const archivedRawDate =
              this.inspectedOrderKyc?.verifiedAtIso ||
              (typeof this.inspectedOrderKyc?.updatedAt === 'string'
                ? this.inspectedOrderKyc.updatedAt
                : '');
            const archivedDate = archivedRawDate ? formatThaiTimestamp(archivedRawDate) : '';
            const emptyKycMsg = this.inspectedOrderKycLoading
              ? 'กำลังดึงรูปบัตรจากคลังลูกค้าประจำ...'
              : o.kycReused
                ? 'ไม่พบรูปบัตรในคลัง (อาจถูกลบตามคำขอ PDPA)'
                : o.isManualOfflineBooking
                  ? 'ลงคิวโดยแอดมิน (ไม่ได้แนบรูปผ่านเว็บ)'
                  : 'ยังไม่ได้แนบรูปผ่านเว็บ';
            return `
              <div class="space-y-2.5">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <div class="flex flex-wrap items-center gap-2">
                    <p class="text-xs font-semibold text-zinc-200">เอกสารยืนยันตัวตน &amp; สลิปโอนเงิน</p>
                    ${
                      o.kycReused || idFromArchive || selfieFromArchive
                        ? `<span class="rounded border border-emerald-500/45 bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
                            ดึงจากคลังลูกค้าประจำ ✓${archivedDate ? ` · อัปเดต ${escapeHtml(archivedDate)}` : ''}
                          </span>`
                        : ''
                    }
                  </div>
                  ${
                    hasOrderKycPair
                      ? `<button type="button" id="inspect-save-kyc-btn" ${
                          this.savingOrderKyc ? 'disabled' : ''
                        } class="rounded-lg border border-emerald-500/45 bg-emerald-500/15 px-3 py-1 text-[11px] font-medium text-emerald-200 hover:bg-emerald-500/25 disabled:opacity-60">
                          ${this.savingOrderKyc ? 'กำลังบันทึก...' : 'บันทึกบัตรเข้าคลังลูกค้าประจำ'}
                        </button>`
                      : ''
                  }
                </div>
                <div class="grid grid-cols-1 sm:grid-cols-3 gap-4">
                  <div class="space-y-1.5">
                    <p class="text-xs text-zinc-400">1. บัตรประชาชน${idFromArchive ? ' <span class="text-emerald-300">(จากคลัง)</span>' : ''}</p>
                    ${
                      displayIdCard
                        ? `<button data-zoom-img="${escapeHtml(displayIdCard)}" data-zoom-title="บัตรประชาชน - ${escapeHtml(o.customerName)}" class="w-full overflow-hidden rounded-xl border ${idFromArchive ? 'border-emerald-500/40' : 'border-white/15'} bg-black">
                            <img src="${escapeHtml(displayIdCard)}" alt="ID Card" class="h-40 w-full object-cover hover:scale-105 transition-transform" />
                          </button>`
                        : `<div class="flex h-40 items-center justify-center rounded-xl border border-dashed border-white/15 bg-[#0B0A0D] px-3 text-center text-xs text-zinc-400">${escapeHtml(emptyKycMsg)}</div>`
                    }
                  </div>
                  <div class="space-y-1.5">
                    <p class="text-xs text-zinc-400">2. รูปคู่บัตรประชาชน${selfieFromArchive ? ' <span class="text-emerald-300">(จากคลัง)</span>' : ''}</p>
                    ${
                      displaySelfie
                        ? `<button data-zoom-img="${escapeHtml(displaySelfie)}" data-zoom-title="รูปคู่บัตร - ${escapeHtml(o.customerName)}" class="w-full overflow-hidden rounded-xl border ${selfieFromArchive ? 'border-emerald-500/40' : 'border-white/15'} bg-black">
                            <img src="${escapeHtml(displaySelfie)}" alt="Selfie with ID" class="h-40 w-full object-cover hover:scale-105 transition-transform" />
                          </button>`
                        : `<div class="flex h-40 items-center justify-center rounded-xl border border-dashed border-white/15 bg-[#0B0A0D] px-3 text-center text-xs text-zinc-400">${escapeHtml(emptyKycMsg)}</div>`
                    }
                  </div>
                  <div class="space-y-1.5">
                    <p class="text-xs text-zinc-400">3. สลิปโอนเงิน (รวมค่าเช่า + มัดจำ ${formatTHB(dep.depositAmount)})</p>
                    ${
                      o.paymentSlipImage
                        ? `<button data-zoom-img="${escapeHtml(o.paymentSlipImage)}" data-zoom-title="สลิปโอนเงิน - ${escapeHtml(o.customerName)}" class="w-full overflow-hidden rounded-xl border border-white/15 bg-black">
                            <img src="${escapeHtml(o.paymentSlipImage)}" alt="Payment Slip" class="h-40 w-full object-cover hover:scale-105 transition-transform" />
                          </button>`
                        : `<div class="flex h-40 items-center justify-center rounded-xl border border-dashed border-white/15 bg-[#0B0A0D] px-3 text-center text-xs text-zinc-400">${o.isManualOfflineBooking ? 'ลงคิวโดยแอดมิน (ไม่ได้แนบสลิปผ่านเว็บ)' : 'ยังไม่ได้แนบสลิปผ่านเว็บ'}</div>`
                    }
                  </div>
                </div>
              </div>
            `;
          })()}

          <!-- Deposit & Pickup/Return Condition Photos Gate -->
          <div class="rounded-xl border border-rose-500/35 bg-[#0B0A0D] p-4 space-y-4">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p class="text-xs font-semibold text-[#FF85B3]">จัดการมัดจำ ${formatTHB(dep.depositAmount)} &amp; รูปตอนรับ / ตอนคืนกล้อง (รายคน)</p>
                <div class="flex flex-wrap items-center gap-1.5 text-[11px] text-zinc-300 mt-1">
                  <span>คุณ ${escapeHtml(o.customerName)}:</span>
                  ${
                    dep.needsDepositPayment
                      ? `<span class="inline-block rounded border border-rose-500/70 bg-rose-500/20 px-2 py-0.5 font-semibold text-rose-300">ยังไม่โอนมัดจำ</span>`
                      : `<span class="inline-block rounded border border-sky-500/35 bg-sky-500/15 px-2 py-0.5 text-sky-300">โอนมัดจำ ${formatTHB(dep.depositAmount)} แล้ว</span>`
                  }
                  ${
                    dep.needsDepositRefund
                      ? `<span class="inline-block rounded border border-rose-500/70 bg-rose-500/20 px-2 py-0.5 font-semibold text-rose-300">ยังไม่โอนมัดจำคืน</span>`
                      : ''
                  }
                </div>
                ${
                  o.depositPaidAt || o.depositRefundedAt
                    ? `<p class="text-[11px] text-zinc-500 mt-1 tabular-nums">
                        ${o.depositPaidAt ? `ยืนยันรับมัดจำ: ${escapeHtml(o.depositPaidAt.replace('T', ' '))}` : ''}
                        ${o.depositPaidAt && o.depositRefundedAt ? ' · ' : ''}
                        ${o.depositRefundedAt ? `คืนมัดจำแล้ว: ${escapeHtml(o.depositRefundedAt.replace('T', ' '))}` : ''}
                      </p>`
                    : ''
                }
              </div>
              <div class="flex flex-wrap items-center gap-2">
                ${
                  !dep.isRefunded
                    ? `<button type="button" id="inspect-confirm-deposit-btn" class="rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-xs font-medium text-sky-200 hover:bg-sky-500/25">
                        ${dep.isPaid ? 'ยกเลิกยืนยันมัดจำ' : `ยืนยันลูกค้าโอนมัดจำ ${formatTHB(dep.depositAmount)} แล้ว`}
                      </button>`
                    : ''
                }
                ${
                  dep.isRefunded
                    ? `<span class="rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5 text-xs font-semibold text-emerald-300">
                        คืนมัดจำแล้ว (จบงาน) ✓
                      </span>
                      <button
                        type="button"
                        id="inspect-refund-deposit-btn"
                        class="rounded-lg border border-rose-500/40 bg-rose-500/15 px-3.5 py-1.5 text-xs font-semibold text-rose-200 hover:bg-rose-500/25"
                      >
                        ลบคิวนี้ออกจากระบบ
                      </button>`
                    : `<button
                        type="button"
                        id="inspect-refund-deposit-btn"
                        class="rounded-lg bg-emerald-400 px-3.5 py-1.5 text-xs font-semibold text-[#09090B] hover:bg-emerald-300"
                      >
                        กดจบงาน (คืนมัดจำแล้ว &amp; ลบคิว)
                      </button>`
                }
              </div>
            </div>

            <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div class="rounded-xl border border-white/10 bg-[#131116] p-3 space-y-2">
                <div class="flex items-center justify-between gap-2 text-xs">
                  <span class="font-medium text-white">1. รูปจริงตัวกล้องที่ร้านเตรียมส่ง (ออเดอร์นี้) / ก่อนใช้</span>
                  <label class="rounded border border-white/15 px-2 py-0.5 text-[11px] text-zinc-300 hover:border-[#FF4D8D] cursor-pointer">
                    ${dep.hasPickupPhoto ? 'อัปโหลดแทน' : '+ แนบรูปจริง/ก่อนใช้'}
                    <input type="file" accept="image/*" data-admin-upload-condition="pickup" class="hidden" />
                  </label>
                </div>
                ${
                  dep.hasPickupPhoto && o.pickupPhotoUrl
                    ? `<button type="button" data-zoom-img="${escapeHtml(o.pickupPhotoUrl)}" data-zoom-title="เช็กสภาพกล้องก่อนใช้/ก่อนส่ง - ${escapeHtml(o.customerName)}" class="w-full overflow-hidden rounded-lg border border-emerald-500/30 bg-black">
                        <img src="${escapeHtml(o.pickupPhotoUrl)}" alt="Pickup Condition" class="h-36 w-full object-cover" />
                      </button>
                      ${o.pickupPhotoAt ? `<p class="text-[10px] text-emerald-300 tabular-nums">เวลาที่แนบ: ${escapeHtml(formatThaiTimestamp(o.pickupPhotoAt))}</p>` : ''}`
                    : `<div class="flex h-28 items-center justify-center rounded-lg border border-dashed border-white/15 text-[11px] text-zinc-500">
                        รอทางร้านแนบรูปก่อนใช้ / ก่อนส่ง
                      </div>`
                }
              </div>

              <div class="rounded-xl border border-white/10 bg-[#131116] p-3 space-y-2">
                <div class="flex items-center justify-between gap-2 text-xs">
                  <span class="font-medium text-white">2. เช็กสภาพกล้องหลังใช้ / หลังส่ง (ก่อนคืนมัดจำ)</span>
                  <label class="rounded border border-white/15 px-2 py-0.5 text-[11px] text-zinc-300 hover:border-[#FF4D8D] cursor-pointer">
                    ${dep.hasReturnPhoto ? 'อัปโหลดแทน' : '+ แนบรูปหลังใช้/ส่ง'}
                    <input type="file" accept="image/*" data-admin-upload-condition="return" class="hidden" />
                  </label>
                </div>
                ${
                  dep.hasReturnPhoto && o.returnPhotoUrl
                    ? `<button type="button" data-zoom-img="${escapeHtml(o.returnPhotoUrl)}" data-zoom-title="เช็กสภาพกล้องหลังใช้/หลังส่ง - ${escapeHtml(o.customerName)}" class="w-full overflow-hidden rounded-lg border border-emerald-500/30 bg-black">
                        <img src="${escapeHtml(o.returnPhotoUrl)}" alt="Return Condition" class="h-36 w-full object-cover" />
                      </button>
                      ${o.returnPhotoAt ? `<p class="text-[10px] text-emerald-300 tabular-nums">เวลาที่แนบ: ${escapeHtml(formatThaiTimestamp(o.returnPhotoAt))}</p>` : ''}`
                    : `<div class="flex h-28 items-center justify-center rounded-lg border border-dashed border-white/15 text-[11px] text-zinc-500">
                        รอลูกค้าเช็กสภาพกล้องหลังใช้ / หลังส่งในเว็บ (หรือแอดมินช่วยแนบ)
                      </div>`
                }
              </div>
            </div>
          </div>

          <form id="inspect-order-status-form" class="space-y-4 border-t border-white/10 pt-4">
            <div class="rounded-xl border border-emerald-500/30 bg-[#0B0A0D] p-4 space-y-3">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p class="text-xs font-semibold text-emerald-300">อัปเดตการจัดส่งให้ลูกค้าเช็กบนเว็บ (ลิงก์ Grab / เลขพัสดุต่างจังหวัด)</p>
                  <p class="text-[11px] text-zinc-400">ข้อมูลนี้จะแสดงทันทีในหน้า "การจองของฉัน &amp; ตรวจสอบการจัดส่ง" และในบิลตั๋วคิวของลูกค้า</p>
                </div>
                <button type="button" id="save-order-tracking-btn" class="rounded-lg bg-emerald-400 px-3.5 py-1.5 text-xs font-semibold text-[#09090B] hover:bg-emerald-300 whitespace-nowrap">
                  บันทึกลิงก์ Grab / เลขพัสดุขึ้นเว็บ
                </button>
              </div>

              <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                <div>
                  <label class="block text-zinc-400 mb-1">สถานะการจัดส่ง</label>
                  <select name="deliveryStatus" class="w-full rounded-xl border border-white/15 bg-[#131116] px-3 py-2 text-xs text-white">
                    <option value="preparing" ${(o.deliveryStatus || 'preparing') === 'preparing' ? 'selected' : ''}>กำลังเตรียมกล้อง / แพ็กพัสดุ</option>
                    <option value="shipped" ${o.deliveryStatus === 'shipped' ? 'selected' : ''}>กำลังจัดส่ง / ส่งออกแล้ว</option>
                    <option value="delivered" ${o.deliveryStatus === 'delivered' ? 'selected' : ''}>จัดส่งถึงผู้รับเรียบร้อย</option>
                  </select>
                </div>
                <div>
                  <label class="block text-zinc-400 mb-1">กรณี Grab: วางลิงก์ติดตามรถ Grab</label>
                  <input
                    type="url"
                    name="grabTrackingUrl"
                    maxlength="${BLUEPRINT_LIMITS.grabTrackingUrlMax}"
                    value="${escapeHtml(o.grabTrackingUrl || '')}"
                    placeholder="https://express.grab.com/..."
                    class="w-full rounded-xl border border-white/15 bg-[#131116] px-3 py-2 text-xs text-white"
                  />
                </div>
                <div>
                  <label class="block text-zinc-400 mb-1">กรณีต่างจังหวัด: ชื่อขนส่ง</label>
                  <input
                    type="text"
                    name="courierName"
                    list="thai-courier-list"
                    maxlength="${BLUEPRINT_LIMITS.courierNameMax}"
                    value="${escapeHtml(o.courierName || '')}"
                    placeholder="Flash Express, Kerry, ไปรษณีย์ EMS"
                    class="w-full rounded-xl border border-white/15 bg-[#131116] px-3 py-2 text-xs text-white"
                  />
                  <datalist id="thai-courier-list">
                    <option value="Flash Express"></option>
                    <option value="Kerry Express"></option>
                    <option value="ไปรษณีย์ไทย EMS"></option>
                    <option value="J&T Express"></option>
                    <option value="SPX Express"></option>
                  </datalist>
                </div>
                <div>
                  <label class="block text-zinc-400 mb-1">กรณีต่างจังหวัด: เลขพัสดุ (Tracking No.)</label>
                  <input
                    type="text"
                    name="trackingNumber"
                    maxlength="${BLUEPRINT_LIMITS.trackingNumberMax}"
                    value="${escapeHtml(o.trackingNumber || '')}"
                    placeholder="เช่น TH0123456789A"
                    class="w-full rounded-xl border border-white/15 bg-[#131116] px-3 py-2 text-xs text-white tabular-nums"
                  />
                </div>
              </div>
            </div>

            <div>
              <label class="block text-xs text-zinc-400 mb-1">หมายเหตุถึงลูกค้า (เช่น จุดรับเครื่อง / เหตุผล)</label>
              <input type="text" name="adminNote" value="${escapeHtml(o.adminNote || '')}" placeholder="เช่น เอกสารครบ อนุมัติคิวเรียบร้อย รอรับเครื่องที่หน้าร้าน" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3.5 py-2 text-sm text-white" />
            </div>
            <div class="flex flex-wrap gap-2">
              <button type="button" data-set-order-status="confirmed" class="rounded-xl bg-[#FF4D8D] px-4 py-2 text-xs font-semibold text-[#09090B] hover:bg-[#FF6BA0]">
                อนุมัติ &amp; ยืนยันคิว (+แจกแต้ม)
              </button>
              <button type="button" data-set-order-status="active" class="rounded-xl bg-sky-400 px-4 py-2 text-xs font-semibold text-[#09090B] hover:bg-sky-300">
                ลูกค้ามารับกล้องแล้ว (Active)
              </button>
              <button type="button" id="inspect-finish-job-btn" class="rounded-xl bg-emerald-400 px-4 py-2 text-xs font-semibold text-[#09090B] hover:bg-emerald-300">
                ตรวจกล้องครบ · กดจบงาน (คืนมัดจำ &amp; ลบคิว)
              </button>
              <button
                type="button"
                data-accept-delete-order="${escapeHtml(o.id)}"
                ${this.acceptDeleteBusyOrderIds.has(o.id) ? 'disabled' : ''}
                class="rounded-xl border border-cyan-400/50 bg-cyan-500/20 px-4 py-2 text-xs font-semibold text-cyan-200 hover:bg-cyan-500/30 disabled:opacity-50"
              >
                ${this.acceptDeleteBusyOrderIds.has(o.id) ? 'กำลังรับคิว & ลบ...' : 'รับคิว &amp; ลบออก'}
              </button>
              <button type="button" data-set-order-status="cancelled" class="rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-2 text-xs font-semibold text-rose-300 hover:bg-rose-500/20">
                ยกเลิกคิว
              </button>
            </div>
          </form>
        </div>
      </div>
    `;
  }

  private renderGmailTab(settings: StorePublicSettings): string {
    const token = getGmailAccessToken();
    const needsAuth = this.gmailNeedsAuth || !token;
    const connectedEmail = getGmailConnectedEmail();
    const selectedMsg =
      this.gmailMessages.find((m) => m.id === this.selectedGmailId) ||
      this.gmailMessages[0] ||
      null;

    if (needsAuth) {
      return `
        <div class="mx-auto max-w-xl rounded-2xl border border-white/10 bg-[#131116] p-8 text-center space-y-5">
          <div class="space-y-2">
            <p class="text-xs font-semibold text-[#FF4D8D]">Google Workspace · Gmail Integration</p>
            <h1 class="font-display text-2xl font-semibold text-white">เชื่อมต่อบัญชี Gmail ร้าน ${escapeHtml(settings.shopName)}</h1>
            <p class="text-xs text-zinc-400 leading-relaxed">
              อ่านข้อความในกล่องจดหมาย ค้นหาหลักฐานจากขนส่ง/ลูกค้า และส่งอีเมลแจ้งลิงก์ Grab หรือเลขพัสดุให้ลูกค้าได้โดยตรงจากหน้าแอดมิน
            </p>
          </div>

          <div class="flex justify-center pt-1">
            <button type="button" id="gmail-google-signin-btn" class="gsi-material-button" ${this.gmailConnecting ? 'disabled' : ''}>
              <div class="gsi-material-button-state"></div>
              <div class="gsi-material-button-content-wrapper">
                <div class="gsi-material-button-icon">
                  <svg version="1.1" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" xmlns:xlink="http://www.w3.org/1999/xlink" style="display: block;">
                    <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"></path>
                    <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"></path>
                    <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"></path>
                    <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"></path>
                    <path fill="none" d="M0 0h48v48H0z"></path>
                  </svg>
                </div>
                <span class="gsi-material-button-contents">${this.gmailConnecting ? 'กำลังเชื่อมต่อ...' : 'Sign in with Google'}</span>
                <span style="display: none;">Sign in with Google</span>
              </div>
            </button>
          </div>
        </div>
      `;
    }

    return `
      <div class="space-y-6">
        <div class="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-white/10 bg-[#131116] px-5 py-4">
          <div>
            <p class="text-xs text-emerald-300 font-medium">เชื่อมต่อ Gmail สำเร็จ: ${escapeHtml(connectedEmail || ADMIN_OWNER_EMAIL || 'thebunny cammy')}</p>
            <h1 class="font-display text-xl font-semibold text-white mt-0.5">จัดการอีเมลร้าน &amp; ส่งแจ้งเตือนคิวลูกค้า</h1>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <button type="button" id="gmail-refresh-btn" class="rounded-xl bg-[#FF4D8D] px-3.5 py-2 text-xs font-semibold text-[#09090B] hover:bg-[#FF6BA0]" ${this.gmailLoading ? 'disabled' : ''}>
              ${this.gmailLoading ? 'กำลังโหลด...' : 'รีเฟรชกล่องจดหมาย'}
            </button>
            <button type="button" id="gmail-disconnect-btn" class="rounded-xl border border-white/15 px-3.5 py-2 text-xs text-zinc-300 hover:border-rose-400 hover:text-white">
              ตัดการเชื่อมต่อชั่วคราว
            </button>
          </div>
        </div>

        <div class="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <!-- Left: Inbox Search, Message List & Reader -->
          <div class="lg:col-span-7 space-y-4">
            <div class="rounded-2xl border border-white/10 bg-[#131116] p-4 space-y-3">
              <form id="gmail-search-form" class="flex flex-wrap gap-2">
                <input
                  type="text"
                  name="gmailQuery"
                  value="${escapeHtml(this.gmailSearchQuery)}"
                  placeholder="ค้นหาอีเมล เช่น is:unread, Grab, Flash, ชื่อลูกค้า..."
                  class="flex-1 min-w-[200px] rounded-xl border border-white/15 bg-[#09090B] px-3.5 py-2 text-xs text-white"
                />
                <button type="submit" class="rounded-xl border border-[#FF4D8D]/40 bg-[#FF4D8D]/15 px-4 py-2 text-xs font-semibold text-[#FF85B3] hover:bg-[#FF4D8D]/25">
                  ค้นหา
                </button>
              </form>
              <div class="flex flex-wrap gap-1.5 text-[11px]">
                ${[
                  { label: 'กล่องจดหมายเข้า', q: 'in:inbox' },
                  { label: 'ยังไม่อ่าน', q: 'is:unread' },
                  { label: 'ส่งแล้ว', q: 'in:sent' },
                  { label: 'Grab / ขนส่ง', q: 'Grab OR Flash OR Kerry OR EMS' },
                ]
                  .map(
                    (f) => `
                  <button type="button" data-gmail-filter="${escapeHtml(f.q)}" class="rounded-lg border px-2.5 py-1 ${
                    this.gmailSearchQuery === f.q
                      ? 'border-[#FF4D8D] bg-[#FF4D8D]/15 text-[#FF85B3]'
                      : 'border-white/10 text-zinc-400 hover:text-white'
                  }">
                    ${escapeHtml(f.label)}
                  </button>
                `,
                  )
                  .join('')}
              </div>
            </div>

            <div class="grid grid-cols-1 md:grid-cols-12 gap-4">
              <div class="md:col-span-5 rounded-2xl border border-white/10 bg-[#131116] divide-y divide-white/10 max-h-[520px] overflow-y-auto">
                ${
                  this.gmailLoading && this.gmailMessages.length === 0
                    ? `<p class="p-6 text-center text-xs text-zinc-400">กำลังโหลดอีเมลจาก Gmail...</p>`
                    : this.gmailMessages.length === 0
                      ? `<p class="p-6 text-center text-xs text-zinc-400">ไม่พบอีเมลที่ตรงกับเงื่อนไข หรือกด "รีเฟรชกล่องจดหมาย"</p>`
                      : this.gmailMessages
                          .map((m) => {
                            const active = selectedMsg?.id === m.id;
                            return `
                        <button type="button" data-select-gmail="${escapeHtml(m.id)}" class="w-full text-left p-3.5 space-y-1 transition-colors ${
                          active ? 'bg-[#FF4D8D]/10 border-l-2 border-[#FF4D8D]' : 'hover:bg-white/[0.03]'
                        }">
                          <div class="flex items-center justify-between gap-2 text-[11px]">
                            <span class="truncate font-medium ${m.isUnread ? 'text-[#FF85B3]' : 'text-zinc-400'}">${escapeHtml(m.from)}</span>
                            ${m.isUnread ? '<span class="h-2 w-2 rounded-full bg-[#FF4D8D] shrink-0"></span>' : ''}
                          </div>
                          <p class="text-xs ${m.isUnread ? 'font-bold text-white' : 'font-medium text-zinc-200'} line-clamp-1">${escapeHtml(m.subject)}</p>
                          <p class="text-[11px] text-zinc-500 line-clamp-2">${escapeHtml(m.snippet)}</p>
                        </button>
                      `;
                          })
                          .join('')
                }
              </div>

              <div class="md:col-span-7 rounded-2xl border border-white/10 bg-[#131116] p-5 flex flex-col justify-between gap-4 max-h-[520px]">
                ${
                  !selectedMsg
                    ? `<p class="text-xs text-zinc-400 py-16 text-center">เลือกอีเมลทางซ้ายเพื่ออ่านรายละเอียด</p>`
                    : `
                  <div class="space-y-3 overflow-y-auto pr-1">
                    <div class="border-b border-white/10 pb-3 space-y-1">
                      <h2 class="font-display text-base font-semibold text-white">${escapeHtml(selectedMsg.subject)}</h2>
                      <p class="text-xs text-zinc-300"><strong>จาก:</strong> ${escapeHtml(selectedMsg.from)}</p>
                      <p class="text-[11px] text-zinc-400"><strong>ถึง:</strong> ${escapeHtml(selectedMsg.to)}${selectedMsg.date ? ` · ${escapeHtml(selectedMsg.date)}` : ''}</p>
                    </div>
                    <pre class="whitespace-pre-wrap font-sans text-xs text-zinc-200 leading-relaxed break-words">${escapeHtml(selectedMsg.bodyText)}</pre>
                  </div>
                  <div class="flex flex-wrap gap-2 border-t border-white/10 pt-3">
                    <button type="button" data-gmail-reply="${escapeHtml(selectedMsg.id)}" class="rounded-lg bg-[#FF4D8D] px-3 py-1.5 text-xs font-semibold text-[#09090B] hover:bg-[#FF6BA0]">
                      ตอบกลับอีเมลนี้
                    </button>
                    <button type="button" data-gmail-toggle-read="${escapeHtml(selectedMsg.id)}" class="rounded-lg border border-white/15 px-3 py-1.5 text-xs text-zinc-200 hover:border-[#FF4D8D]">
                      ${selectedMsg.isUnread ? 'ทำเครื่องหมายว่าอ่านแล้ว' : 'ทำเครื่องหมายว่ายังไม่อ่าน'}
                    </button>
                    <button type="button" data-gmail-trash="${escapeHtml(selectedMsg.id)}" class="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-1.5 text-xs text-rose-300 hover:bg-rose-500/20">
                      ย้ายไปถังขยะ
                    </button>
                  </div>
                `
                }
              </div>
            </div>
          </div>

          <!-- Right: Compose & Store Quick Templates -->
          <div class="lg:col-span-5 rounded-2xl border border-white/10 bg-[#131116] p-5 space-y-4">
            <div class="space-y-2">
              <h2 class="font-display text-lg font-semibold text-white">เขียนและส่งอีเมลผ่าน Gmail</h2>
              <div class="flex flex-wrap gap-2 text-[11px]">
                <button type="button" id="gmail-tpl-tracking-btn" class="rounded-lg border border-[#FF4D8D]/40 bg-[#FF4D8D]/10 px-2.5 py-1 text-[#FF85B3] hover:bg-[#FF4D8D]/20">
                  + เทมเพลตแจ้งลิงก์จัดส่ง / พัสดุ
                </button>
              </div>
            </div>

            <form id="gmail-compose-form" class="space-y-3 text-xs">
              <div>
                <label class="block text-zinc-400 mb-1">ถึง (อีเมลผู้รับ)</label>
                <input type="email" name="to" required value="${escapeHtml(this.gmailDraftTo)}" placeholder="customer@example.com" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3.5 py-2 text-sm text-white" />
              </div>
              <div>
                <label class="block text-zinc-400 mb-1">หัวข้ออีเมล</label>
                <input type="text" name="subject" required value="${escapeHtml(this.gmailDraftSubject)}" placeholder="เช่น แจ้งสถานะคิวเช่ากล้อง thebunny cammy" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3.5 py-2 text-sm text-white" />
              </div>
              <div>
                <label class="block text-zinc-400 mb-1">ข้อความ</label>
                <textarea name="body" rows="8" required placeholder="พิมพ์ข้อความที่ต้องการส่ง..." class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3.5 py-2 text-xs text-white leading-relaxed">${escapeHtml(this.gmailDraftBody)}</textarea>
              </div>
              <div class="flex flex-wrap gap-2 pt-1">
                <button type="button" id="gmail-open-send-confirm-btn" class="flex-1 rounded-xl bg-[#FF4D8D] px-4 py-2.5 text-xs font-semibold text-[#09090B] hover:bg-[#FF6BA0]">
                  ส่งอีเมลผ่าน Gmail
                </button>
                <button type="button" id="gmail-open-draft-confirm-btn" class="rounded-xl border border-white/15 px-4 py-2.5 text-xs font-medium text-zinc-200 hover:border-[#FF4D8D]">
                  บันทึกฉบับร่าง (Draft)
                </button>
              </div>
            </form>
          </div>
        </div>
      </div>
    `;
  }

  private renderGmailConfirmModal(): string {
    const p = this.pendingGmailConfirm;
    if (!p) return '';
    return `
      <div class="fixed inset-0 z-[70] flex items-center justify-center bg-black/85 backdrop-blur-sm p-4">
        <div class="w-full max-w-md rounded-2xl border border-[#FF4D8D]/40 bg-[#131116] p-6 space-y-4 shadow-2xl">
          <div class="space-y-1.5">
            <p class="text-xs font-semibold text-[#FF4D8D]">ยืนยันการดำเนินการบน Gmail</p>
            <h3 class="font-display text-lg font-semibold text-white">${escapeHtml(p.title)}</h3>
            <p class="text-xs text-zinc-300 leading-relaxed">${escapeHtml(p.description)}</p>
          </div>
          ${
            p.to || p.subject
              ? `<div class="rounded-xl border border-white/10 bg-[#0B0A0D] p-3.5 space-y-1.5 text-xs">
                   ${p.to ? `<p class="text-zinc-300"><strong>ผู้รับ:</strong> ${escapeHtml(p.to)}</p>` : ''}
                   ${p.subject ? `<p class="text-zinc-300"><strong>หัวข้อ:</strong> ${escapeHtml(p.subject)}</p>` : ''}
                   ${p.body ? `<p class="text-zinc-400 line-clamp-4 whitespace-pre-wrap pt-1 border-t border-white/10">${escapeHtml(p.body)}</p>` : ''}
                 </div>`
              : ''
          }
          <div class="flex items-center justify-end gap-2 pt-1">
            <button type="button" id="gmail-confirm-cancel-btn" class="rounded-xl border border-white/15 px-4 py-2 text-xs text-zinc-300 hover:text-white" ${this.gmailActionBusy ? 'disabled' : ''}>
              ยกเลิก
            </button>
            <button type="button" id="gmail-confirm-proceed-btn" class="rounded-xl ${
              p.action === 'trash' ? 'bg-rose-500 text-white hover:bg-rose-600' : 'bg-[#FF4D8D] text-[#09090B] hover:bg-[#FF6BA0]'
            } px-4 py-2 text-xs font-semibold disabled:opacity-50" ${this.gmailActionBusy ? 'disabled' : ''}>
              ${this.gmailActionBusy ? 'กำลังดำเนินการ...' : escapeHtml(p.confirmLabel)}
            </button>
          </div>
        </div>
      </div>
    `;
  }

  private renderConfirmRefundDeleteModal(): string {
    const o = this.pendingRefundDeleteOrder;
    if (!o) return '';
    const dep = getDepositStatusMeta(o);
    const isCancelled = o.status === 'cancelled';
    return `
      <div class="fixed inset-0 z-[75] flex items-center justify-center bg-black/85 backdrop-blur-sm p-4">
        <div class="w-full max-w-md rounded-2xl border border-rose-500/50 bg-[#131116] p-6 space-y-4 shadow-2xl">
          <div class="space-y-1.5">
            <p class="text-xs font-semibold text-rose-300">${isCancelled ? 'ยืนยันการลบคิวที่ยกเลิก' : 'ยืนยันการตรวจกล้อง &amp; จบงาน'}</p>
            <h3 class="font-display text-lg font-semibold text-white">
              ${
                isCancelled
                  ? 'ต้องการลบคิวที่ยกเลิกนี้ออกจากหน้าแอดมิน?'
                  : `กดจบงาน · คืนมัดจำ ${formatTHB(dep.depositAmount)} และลบคิวนี้ออก?`
              }
            </h3>
            <p class="text-xs text-zinc-300 leading-relaxed">
              ${
                isCancelled
                  ? 'ระบบจะลบคิวและช่วงเวลาที่ค้างอยู่ออกจากหน้าแอดมินทันทีเพื่อไม่ให้สับสน'
                  : 'เมื่อกดยืนยัน ระบบจะถือว่าตรวจสภาพกล้องและคืนมัดจำให้ลูกค้าเรียบร้อยแล้ว จากนั้นจะลบคิวนี้ออกจากหน้าแอดมินทันทีเพื่อไม่ให้สับสน'
              }
            </p>
          </div>
          <div class="rounded-xl border border-white/10 bg-[#0B0A0D] p-3.5 space-y-1.5 text-xs">
            <p class="text-white font-semibold">คุณ ${escapeHtml(o.customerName)} (${escapeHtml(o.phone)})</p>
            <p class="text-zinc-300">กล้อง: ${escapeHtml(o.cameraName)} · #${escapeHtml(o.id.slice(-8).toUpperCase())}</p>
            <p class="text-zinc-400 tabular-nums">วัน-เวลาเช่า: ${escapeHtml(o.startIso.replace('T', ' '))} → ${escapeHtml(o.endIso.replace('T', ' '))}</p>
          </div>
          <ul class="space-y-1 text-[11px] text-zinc-300 bg-rose-500/10 border border-rose-500/30 rounded-xl p-3">
            ${
              isCancelled
                ? '<li>• ลบคิวจองนี้และเคลียร์ตารางเวลาให้ว่างทันที</li>'
                : `<li>• ถือว่าคืนมัดจำ ${formatTHB(dep.depositAmount)} ให้ลูกค้าเรียบร้อยแล้ว</li>
                   <li>• คืนสต็อกกล้อง/แบต (หากคิวยัง Active) และปรับแต้ม/แสตมป์สมาชิกอัตโนมัติ (ถ้ายังไม่แจก)</li>
                   <li>• ลบคิวจองนี้และรูปเอกสารออกจากหน้าแอดมินและฐานข้อมูลทันที</li>`
            }
          </ul>
          <div class="flex items-center justify-end gap-2 pt-1">
            <button type="button" id="confirm-refund-delete-cancel-btn" class="rounded-xl border border-white/15 px-4 py-2 text-xs text-zinc-300 hover:text-white" ${this.refundDeleteBusy ? 'disabled' : ''}>
              ยกเลิก
            </button>
            <button type="button" id="confirm-refund-delete-proceed-btn" class="rounded-xl bg-rose-500 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-600 disabled:opacity-50" ${this.refundDeleteBusy ? 'disabled' : ''}>
              ${this.refundDeleteBusy ? 'กำลังลบข้อมูล...' : isCancelled ? 'ยืนยันลบคิวออก' : 'ยืนยันจบงาน & ลบคิวออก'}
            </button>
          </div>
        </div>
      </div>
    `;
  }

  private renderZoomImageModal(): string {
    if (!this.zoomImageSrc) return '';
    return `
      <div id="zoom-image-modal" class="fixed inset-0 z-[60] flex items-center justify-center bg-black/90 p-4">
        <div class="max-w-4xl w-full space-y-3 text-center">
          <div class="flex items-center justify-between text-sm text-white">
            <span>${escapeHtml(this.zoomImageTitle)}</span>
            <button id="close-zoom-img-btn" class="rounded-lg border border-white/20 px-3 py-1 text-xs">ปิด</button>
          </div>
          <img src="${escapeHtml(this.zoomImageSrc)}" alt="Preview" class="mx-auto max-h-[82vh] rounded-2xl border border-white/15 object-contain" />
        </div>
      </div>
    `;
  }

  private renderMemberKycModal(): string {
    const m = this.kycModalMember;
    if (!m) return '';
    const record = this.kycModalRecord;
    const previewIdCard = this.kycDraftIdCard || record?.idCardImage || '';
    const previewSelfie = this.kycDraftSelfie || record?.selfieWithIdImage || '';
    const hasDraftChanges = Boolean(this.kycDraftIdCard || this.kycDraftSelfie);
    const updatedRaw =
      record?.verifiedAtIso ||
      (typeof record?.updatedAt === 'string' ? record.updatedAt : '') ||
      m.kycUpdatedAt ||
      '';
    const updatedText = updatedRaw ? formatThaiTimestamp(updatedRaw) : '';

    return `
      <div class="fixed inset-0 z-[58] flex items-center justify-center bg-black/85 backdrop-blur-sm p-4 overflow-y-auto">
        <div class="w-full max-w-2xl rounded-2xl border border-emerald-500/35 bg-[#131116] p-6 my-8 shadow-2xl space-y-5">
          <div class="flex items-start justify-between gap-4 border-b border-white/10 pb-4">
            <div class="space-y-1">
              <div class="flex flex-wrap items-center gap-2">
                <p class="text-xs font-semibold text-emerald-300">คลังบัตรประชาชนลูกค้า (เฉพาะแอดมิน)</p>
                ${
                  record || m.kycVerified
                    ? `<span class="rounded border border-emerald-500/50 bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-300">✓ ยืนยันบัตรแล้ว</span>`
                    : `<span class="rounded border border-zinc-500/40 bg-zinc-500/15 px-1.5 py-0.5 text-[10px] text-zinc-300">ยังไม่มีรูปบัตร</span>`
                }
              </div>
              <h2 class="font-display text-lg font-semibold text-white">${escapeHtml(m.displayName)}</h2>
              <p class="text-xs text-zinc-400">
                โทร ${escapeHtml(m.phone || '-')} · ${escapeHtml(m.socialHandle || '-')}
                ${updatedText ? ` · บันทึกล่าสุด ${escapeHtml(updatedText)}` : ''}
              </p>
            </div>
            <button type="button" id="close-member-kyc-modal-btn" class="rounded-lg border border-white/15 px-3 py-1.5 text-xs text-zinc-400 hover:text-white">ปิด</button>
          </div>

          <p class="rounded-xl border border-emerald-500/25 bg-emerald-500/10 px-3.5 py-2.5 text-xs text-emerald-100 leading-relaxed">
            เมื่อลูกค้ามีรูปบัตรทั้ง 2 รูปในคลังนี้แล้ว ครั้งต่อไปลูกค้ากรอกเบอร์โทรเดิมหน้าเว็บจะไม่ต้องส่งบัตรและรูปคู่บัตรซ้ำ — แนบแค่สลิปโอนเงินอย่างเดียวได้เลยค่ะ
            (รูปบัตรถูกเก็บปลอดภัยเฉพาะแอดมินที่เข้าสู่ระบบเท่านั้น ลูกค้าทั่วไปเปิดดูไม่ได้)
          </p>

          ${
            this.kycModalLoading
              ? `<div class="rounded-xl border border-white/10 bg-[#0B0A0D] py-12 text-center text-sm text-zinc-400">กำลังโหลดรูปบัตรประชาชน...</div>`
              : `
                <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div class="space-y-2">
                    <div class="flex items-center justify-between gap-2">
                      <p class="text-xs font-medium text-zinc-200">1. บัตรประชาชน</p>
                      <label class="cursor-pointer rounded-lg border border-white/15 bg-white/5 px-2.5 py-1 text-[11px] text-zinc-200 hover:border-[#FF4D8D]/60">
                        ${previewIdCard ? 'เปลี่ยนรูป' : 'อัปโหลดรูป'}
                        <input type="file" accept="image/*" data-upload-member-kyc="idCard" class="hidden" />
                      </label>
                    </div>
                    ${
                      previewIdCard
                        ? `<button type="button" data-zoom-img="${escapeHtml(previewIdCard)}" data-zoom-title="บัตรประชาชน - ${escapeHtml(m.displayName)}" class="w-full overflow-hidden rounded-xl border border-white/15 bg-black">
                            <img src="${escapeHtml(previewIdCard)}" alt="ID Card" class="h-48 w-full object-cover hover:scale-105 transition-transform" />
                          </button>`
                        : `<div class="flex h-48 items-center justify-center rounded-xl border border-dashed border-white/20 bg-[#0B0A0D] px-4 text-center text-xs text-zinc-400">ยังไม่มีรูปบัตรประชาชน — กดอัปโหลดรูปด้านบนได้</div>`
                    }
                  </div>
                  <div class="space-y-2">
                    <div class="flex items-center justify-between gap-2">
                      <p class="text-xs font-medium text-zinc-200">2. รูปคู่บัตรประชาชน</p>
                      <label class="cursor-pointer rounded-lg border border-white/15 bg-white/5 px-2.5 py-1 text-[11px] text-zinc-200 hover:border-[#FF4D8D]/60">
                        ${previewSelfie ? 'เปลี่ยนรูป' : 'อัปโหลดรูป'}
                        <input type="file" accept="image/*" data-upload-member-kyc="selfie" class="hidden" />
                      </label>
                    </div>
                    ${
                      previewSelfie
                        ? `<button type="button" data-zoom-img="${escapeHtml(previewSelfie)}" data-zoom-title="รูปคู่บัตร - ${escapeHtml(m.displayName)}" class="w-full overflow-hidden rounded-xl border border-white/15 bg-black">
                            <img src="${escapeHtml(previewSelfie)}" alt="Selfie with ID" class="h-48 w-full object-cover hover:scale-105 transition-transform" />
                          </button>`
                        : `<div class="flex h-48 items-center justify-center rounded-xl border border-dashed border-white/20 bg-[#0B0A0D] px-4 text-center text-xs text-zinc-400">ยังไม่มีรูปคู่บัตรประชาชน — กดอัปโหลดรูปด้านบนได้</div>`
                    }
                  </div>
                </div>
              `
          }

          <div class="flex flex-wrap items-center justify-between gap-3 border-t border-white/10 pt-4">
            <div class="flex items-center gap-2">
              ${
                record || m.kycVerified
                  ? this.kycModalConfirmDelete
                    ? `<span class="text-xs text-rose-300">ยืนยันลบรูปบัตรถาวร?</span>
                       <button type="button" id="confirm-delete-member-kyc-btn" ${this.kycModalBusy ? 'disabled' : ''} class="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-60">ลบเลย</button>
                       <button type="button" id="cancel-delete-member-kyc-btn" class="rounded-lg border border-white/15 px-3 py-1.5 text-xs text-zinc-300 hover:text-white">ยกเลิก</button>`
                    : `<button type="button" id="ask-delete-member-kyc-btn" class="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-1.5 text-xs font-medium text-rose-300 hover:bg-rose-500/20">ลบรูปบัตร (PDPA)</button>`
                  : `<span class="text-[11px] text-zinc-500">ต้องอัปโหลดครบทั้ง 2 รูปจึงจะบันทึกได้</span>`
              }
            </div>
            <div class="flex items-center gap-2">
              ${
                hasDraftChanges
                  ? `<button type="button" id="save-member-kyc-btn" ${this.kycModalBusy ? 'disabled' : ''} class="rounded-xl bg-emerald-500 px-4 py-2 text-xs font-semibold text-[#09090B] hover:bg-emerald-400 disabled:opacity-60">
                      ${this.kycModalBusy ? 'กำลังบันทึก...' : 'บันทึกรูปบัตรเข้าคลัง'}
                    </button>`
                  : ''
              }
            </div>
          </div>
        </div>
      </div>
    `;
  }

  private renderEditQueueModal(cameras: CameraItem[]): string {
    const draft = this.queueEditDraft;
    if (!draft) return '';
    const pickedCam = cameras.find((c) => c.id === draft.cameraId) || cameras[0];
    const autoRentalPrice = pickedCam
      ? computeCameraRentalPrice(pickedCam, draft.rentalType, draft.durationCount)
      : 0;
    const previewRet = computeReturnDateTime(
      draft.dateKey,
      draft.startHour,
      draft.rentalType,
      draft.durationCount,
      draft.startMinute,
    );
    const over2Days = qualifiesOver2DaysBonus(draft.rentalType, draft.durationCount);

    return `
      <div class="fixed inset-0 z-[72] flex items-center justify-center bg-black/85 backdrop-blur-sm p-4 overflow-y-auto">
        <div class="w-full max-w-lg rounded-2xl border border-[#FF4D8D]/40 bg-[#131116] p-6 my-8 space-y-4 shadow-2xl">
          <div class="flex items-start justify-between gap-3 border-b border-white/10 pb-3">
            <div>
              <p class="text-xs font-semibold text-[#FF4D8D]">${draft.mode === 'create' ? 'ลงคิวด่วน · ใส่แค่รุ่นกล้องกับวัน-เวลาได้เลย' : 'จัดการและแก้ไขคิวกล้อง'}</p>
              <h3 class="font-display text-lg font-semibold text-white">
                ${
                  draft.mode === 'create'
                    ? 'ลงคิวปิดช่วงเวลาเต็ม (ไม่ต้องกรอกชื่อ)'
                    : draft.order
                      ? `แก้ไขคิวตั๋ว #${escapeHtml(draft.order.id.slice(-8).toUpperCase())} (คุณ ${escapeHtml(draft.order.customerName)})`
                      : 'แก้ไขช่วงเวลาและสถานะคิว'
                }
              </h3>
            </div>
            <button type="button" id="close-edit-queue-modal-btn" class="rounded-lg border border-white/15 px-3 py-1 text-xs text-zinc-400 hover:text-white">ปิด</button>
          </div>

          <form id="admin-edit-queue-form" novalidate class="space-y-3 text-xs">
            <div>
              <label class="block text-zinc-400 mb-1">รุ่นกล้อง</label>
              <select name="cameraId" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white">
                ${cameras
                  .map(
                    (c) =>
                      `<option value="${escapeHtml(c.id)}" ${c.id === draft.cameraId ? 'selected' : ''}>${escapeHtml(c.name)} (${c.availableUnits}/${c.totalUnits} เครื่อง)${!c.isActive ? ' · ปิดหน้าเว็บ' : ''}</option>`,
                  )
                  .join('')}
              </select>
            </div>

            <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label class="block text-zinc-400 mb-1">วันที่เริ่ม</label>
                <input type="date" name="dateKey" value="${escapeHtml(draft.dateKey)}" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white tabular-nums" />
              </div>
              <div>
                <label class="block text-zinc-400 mb-1">เวลาเริ่ม</label>
                <div class="grid grid-cols-2 gap-1.5">
                  <select name="startHour" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-2.5 py-2 text-sm text-white tabular-nums">
                    ${OPERATING_HOURS.map(
                      (h) =>
                        `<option value="${h}" ${draft.startHour === h ? 'selected' : ''}>${String(h).padStart(2, '0')} น.</option>`,
                    ).join('')}
                  </select>
                  <select name="startMinute" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-2.5 py-2 text-sm text-white tabular-nums">
                    ${OPERATING_MINUTES.map(
                      (m) =>
                        `<option value="${m}" ${draft.startMinute === m ? 'selected' : ''}>:${String(m).padStart(2, '0')}</option>`,
                    ).join('')}
                  </select>
                </div>
              </div>
              <div>
                <label class="block text-zinc-400 mb-1">จำนวน (${draft.rentalType === 'hourly' ? 'ชม.' : 'วัน'})</label>
                <input type="number" name="durationCount" min="1" max="365" value="${draft.durationCount}" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white tabular-nums" />
              </div>
            </div>

            <div class="grid grid-cols-2 gap-3">
              <div>
                <label class="block text-zinc-400 mb-1">รูปแบบการเช่า</label>
                <select name="rentalType" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white">
                  <option value="daily" ${draft.rentalType === 'daily' ? 'selected' : ''}>รายวัน</option>
                  <option value="hourly" ${draft.rentalType === 'hourly' ? 'selected' : ''}>รายชั่วโมง</option>
                </select>
              </div>
              <div>
                <label class="block text-zinc-400 mb-1">สถานะคิว</label>
                <select name="slotStatus" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white">
                  <option value="reserved" ${draft.slotStatus === 'reserved' ? 'selected' : ''}>จองแล้ว (ขึ้นว่าเต็ม)</option>
                  <option value="active" ${draft.slotStatus === 'active' ? 'selected' : ''}>กำลังเช่า (ขึ้นว่าเต็ม)</option>
                  ${
                    draft.mode !== 'create'
                      ? `<option value="completed" ${draft.slotStatus === 'completed' ? 'selected' : ''}>คืนกล้องแล้ว (เปิดคิวว่าง)</option>
                         <option value="cancelled" ${draft.slotStatus === 'cancelled' ? 'selected' : ''}>ยกเลิกคิว (เปิดคิวว่าง)</option>`
                      : ''
                  }
                </select>
              </div>
            </div>

            <!-- Live Pickup / Return Time Preview (Large & Clear) -->
            <div class="rounded-xl border border-[#FF4D8D]/30 bg-[#0B0A0D] p-3.5 space-y-2">
              <p class="text-[11px] font-medium text-zinc-400">ช่วงเวลาคิวที่จะขึ้นในระบบ:</p>
              <div class="grid grid-cols-2 gap-2.5">
                <div class="rounded-lg border border-white/10 bg-[#131116] px-3 py-2">
                  <p class="text-[10px] text-zinc-400">เริ่มรับ</p>
                  <p id="queue-edit-start-preview" class="font-display text-sm sm:text-base font-bold text-white tabular-nums leading-snug">
                    ${escapeHtml(previewRet.startIso.slice(0, 10))} · ${escapeHtml(previewRet.startIso.slice(11, 16))} น.
                  </p>
                </div>
                <div class="rounded-lg border border-[#FF4D8D]/35 bg-[#131116] px-3 py-2">
                  <p class="text-[10px] text-[#FF85B3]">กำหนดคืน</p>
                  <p id="queue-edit-end-preview" class="font-display text-sm sm:text-base font-bold text-[#FF85B3] tabular-nums leading-snug">
                    ${escapeHtml(previewRet.endIso.slice(0, 10))} · ${escapeHtml(previewRet.endIso.slice(11, 16))} น.
                  </p>
                </div>
              </div>
              ${
                over2Days
                  ? `<p class="text-[11px] font-medium text-emerald-300">🎁 เช่าเกิน 2 วัน: ระบบเพิ่มเช่ารีเฟลกซ์ฟรี + พวงกุญแจสุ่มให้อัตโนมัติ</p>`
                  : ''
              }
            </div>

            ${
              draft.mode === 'create'
                ? `<details class="rounded-xl border border-white/10 bg-[#0B0A0D] px-3.5 py-2.5" ${
                    draft.customerName || draft.phone || draft.socialHandle || draft.facebookHandle || draft.customPriceText || draft.adminNote ? 'open' : ''
                  }>
                    <summary class="cursor-pointer flex items-center justify-between text-[11px] font-semibold text-zinc-300 hover:text-white select-none list-none">
                      <span>ข้อมูลลูกค้า / ราคา / หมายเหตุ (ไม่บังคับ — เว้นว่างได้)</span>
                      <span class="text-[#FF85B3]">แตะเปิด ▾</span>
                    </summary>
                    <div class="space-y-2.5 pt-3">
                      <div class="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                        <div>
                          <label class="block text-zinc-400 mb-1">ชื่อลูกค้า (เว้นได้)</label>
                          <input type="text" name="customerName" value="${escapeHtml(draft.customerName)}" placeholder="เว้นว่าง = แอดมินลงคิว" class="w-full rounded-xl border border-white/15 bg-[#131116] px-3 py-2 text-sm text-white" />
                        </div>
                        <div>
                          <label class="block text-zinc-400 mb-1">เบอร์โทร (เว้นได้)</label>
                          <input type="tel" name="phone" value="${escapeHtml(draft.phone)}" placeholder="08x-xxx-xxxx" class="w-full rounded-xl border border-white/15 bg-[#131116] px-3 py-2 text-sm text-white tabular-nums" />
                        </div>
                        <div>
                          <label class="block text-zinc-400 mb-1">เบอร์ผู้ปกครอง (เว้นได้)</label>
                          <input type="tel" name="guardianPhone" value="${escapeHtml(draft.guardianPhone)}" placeholder="08x-xxx-xxxx" class="w-full rounded-xl border border-white/15 bg-[#131116] px-3 py-2 text-sm text-white tabular-nums" />
                        </div>
                      </div>
                      <div class="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                        <div>
                          <label class="block text-zinc-400 mb-1">ช่องทางหลัก</label>
                          <select name="socialPlatform" class="w-full rounded-xl border border-white/15 bg-[#131116] px-3 py-2 text-sm text-white">
                            <option value="LINE" ${draft.socialPlatform === 'LINE' ? 'selected' : ''}>LINE</option>
                            <option value="IG" ${draft.socialPlatform === 'IG' ? 'selected' : ''}>IG</option>
                            <option value="FB" ${draft.socialPlatform === 'FB' ? 'selected' : ''}>Facebook</option>
                          </select>
                        </div>
                        <div>
                          <label class="block text-zinc-400 mb-1">IG / LINE (เว้นได้)</label>
                          <input type="text" name="socialHandle" value="${escapeHtml(draft.socialHandle)}" placeholder="@ชื่อบัญชี" class="w-full rounded-xl border border-white/15 bg-[#131116] px-3 py-2 text-sm text-white" />
                        </div>
                        <div>
                          <label class="block text-zinc-400 mb-1">Facebook (เว้นได้)</label>
                          <input type="text" name="facebookHandle" value="${escapeHtml(draft.facebookHandle)}" placeholder="ชื่อเฟซ" class="w-full rounded-xl border border-white/15 bg-[#131116] px-3 py-2 text-sm text-white" />
                        </div>
                      </div>
                      <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                        <div>
                          <label class="block text-zinc-400 mb-1">ค่าเช่า (บาท · เว้นว่าง = ฿${autoRentalPrice})</label>
                          <input type="number" name="customPriceText" min="0" value="${escapeHtml(draft.customPriceText)}" placeholder="${autoRentalPrice}" class="w-full rounded-xl border border-white/15 bg-[#131116] px-3 py-2 text-sm text-white tabular-nums" />
                        </div>
                        <div>
                          <label class="block text-zinc-400 mb-1">หมายเหตุภายใน (เว้นได้)</label>
                          <input type="text" name="adminNote" value="${escapeHtml(draft.adminNote)}" placeholder="เช่น ลงคิวทาง LINE" class="w-full rounded-xl border border-white/15 bg-[#131116] px-3 py-2 text-sm text-white" />
                        </div>
                      </div>
                    </div>
                  </details>`
                : draft.order
                  ? `<div>
                      <label class="block text-zinc-400 mb-1">หมายเหตุคิวถึงลูกค้า</label>
                      <input type="text" name="adminNote" value="${escapeHtml(draft.adminNote)}" placeholder="เช่น แอดมินเลื่อนคิวให้ตามที่ตกลงใน LINE" class="w-full rounded-xl border border-white/15 bg-[#09090B] px-3 py-2 text-sm text-white" />
                    </div>`
                  : ''
            }

            <div class="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-white/10">
              ${
                draft.slotId
                  ? `<button type="button" id="admin-delete-queue-slot-btn" class="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3.5 py-2 text-xs font-semibold text-rose-300 hover:bg-rose-500/20" ${this.queueEditBusy ? 'disabled' : ''}>
                      ลบคิวนี้ออกจากตาราง
                    </button>`
                  : `<span></span>`
              }
              <div class="flex items-center gap-2">
                <button type="button" id="cancel-edit-queue-modal-btn" class="rounded-xl border border-white/15 px-4 py-2 text-xs text-zinc-300 hover:text-white" ${this.queueEditBusy ? 'disabled' : ''}>
                  ยกเลิก
                </button>
                <button type="submit" class="rounded-xl bg-[#FF4D8D] px-5 py-2 text-xs font-semibold text-[#09090B] hover:bg-[#FF6BA0] disabled:opacity-50" ${this.queueEditBusy ? 'disabled' : ''}>
                  ${this.queueEditBusy ? 'กำลังบันทึก...' : draft.mode === 'create' ? 'ยืนยันลงคิวทันที' : 'บันทึกคิว'}
                </button>
              </div>
            </div>
          </form>
        </div>
      </div>
    `;
  }

  bindEvents(root: HTMLElement): void {
    // Gate modal controls
    root.querySelector('#close-admin-gate-btn')?.addEventListener('click', () => {
      this.closeGate();
    });

    root.querySelector('#admin-google-signin-btn')?.addEventListener('click', async () => {
      if (!auth) {
        showToast('โหมด LocalStorage ไม่จำเป็นต้องใช้ Google Sign-In', 'warning');
        return;
      }
      try {
        await signInWithPopup(auth, googleProvider);
        await this.openHiddenGate();
      } catch (err) {
        const msg = err instanceof Error ? err.message : '';
        if (msg.includes('unauthorized-domain')) {
          showToast(
            `กรุณาเพิ่มโดเมน ${window.location.hostname} ใน Firebase Authentication → Settings → Authorized domains`,
            'error',
          );
        } else {
          showToast(formatFriendlyError(err, 'เข้าสู่ระบบไม่สำเร็จ'), 'error');
        }
      }
    });

    root.querySelector('#admin-switch-google-btn')?.addEventListener('click', async () => {
      if (!auth) return;
      await signOut(auth);
      try {
        await signInWithPopup(auth, googleProvider);
        await this.openHiddenGate();
      } catch (err) {
        const msg = err instanceof Error ? err.message : '';
        if (msg.includes('unauthorized-domain')) {
          showToast(
            `กรุณาเพิ่มโดเมน ${window.location.hostname} ใน Firebase Authentication → Settings → Authorized domains`,
            'error',
          );
        } else {
          showToast(formatFriendlyError(err, 'สลับบัญชีไม่สำเร็จ'), 'error');
        }
      }
    });

    root.querySelector('#admin-setup-pin-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget as HTMLFormElement);
      const newPin = String(fd.get('newPin') || '').trim();
      const confirmPin = String(fd.get('confirmPin') || '').trim();
      if (newPin.length < 4) {
        showToast('รหัส PIN ต้องมีอย่างน้อย 4 หลัก', 'error');
        return;
      }
      if (newPin !== confirmPin) {
        showToast('รหัส PIN ทั้งสองช่องไม่ตรงกัน', 'error');
        return;
      }
      try {
        await setAdminPin(newPin, auth?.currentUser?.email || '');
        setAdminSessionUnlocked(true);
        if (isCloudFirestoreEnabled()) {
          await ensureCloudSeededOnAdminLogin();
        }
        this.pinExists = true;
        this.resetPinMode = false;
        this.confirmLocalResetPin = false;
        this.pinUnlocked = true;
        this.gateModalOpen = false;
        this.isOpen = true;
        this.startAdminSubscriptions();
        await this.onRefreshPublicData?.({
          cameras: true,
          availability: true,
          settings: true,
          promos: true,
        });
        showToast('ตั้งรหัส PIN และเข้าสู่ระบบแอดมินสำเร็จ', 'success');
        this.onStateChange();
      } catch (err) {
        showToast(formatFriendlyError(err, 'บันทึกรหัส PIN ไม่สำเร็จ'), 'error');
        this.onStateChange();
      }
    });

    root.querySelector('#admin-forgot-pin-btn')?.addEventListener('click', async () => {
      const currentUser = auth?.currentUser;
      if (auth && currentUser && ADMIN_OWNER_EMAIL) {
        try {
          const cred = await reauthenticateWithPopup(currentUser, googleProvider);
          if (cred.user.email !== ADMIN_OWNER_EMAIL || !cred.user.emailVerified) {
            showToast(`กรุณายืนยันด้วยบัญชี ${ADMIN_OWNER_EMAIL} เท่านั้น`, 'error');
            return;
          }
          this.resetPinMode = true;
          showToast('ยืนยันบัญชีเจ้าของร้านสำเร็จ กรุณาตั้งรหัส PIN ใหม่', 'success');
          this.onStateChange();
        } catch (err) {
          showToast(formatFriendlyError(err, 'ยืนยันบัญชี Google ไม่สำเร็จ'), 'error');
        }
        return;
      }
      this.confirmLocalResetPin = true;
      this.onStateChange();
    });

    root.querySelector('#admin-cancel-local-reset-btn')?.addEventListener('click', () => {
      this.confirmLocalResetPin = false;
      this.onStateChange();
    });

    root.querySelector('#admin-confirm-local-reset-btn')?.addEventListener('click', () => {
      this.confirmLocalResetPin = false;
      this.resetPinMode = true;
      this.onStateChange();
    });

    root.querySelector('#admin-verify-pin-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget as HTMLFormElement);
      const pin = String(fd.get('pin') || '').trim();
      try {
        const valid = await verifyAdminPin(pin);
        if (!valid) {
          showToast('รหัส PIN ไม่ถูกต้อง', 'error');
          return;
        }
        setAdminSessionUnlocked(true);
        if (isCloudFirestoreEnabled()) {
          await ensureCloudSeededOnAdminLogin();
        }
        this.pinUnlocked = true;
        this.resetPinMode = false;
        this.confirmLocalResetPin = false;
        this.gateModalOpen = false;
        this.isOpen = true;
        this.startAdminSubscriptions();
        await this.onRefreshPublicData?.({
          cameras: true,
          availability: true,
          settings: true,
          promos: true,
        });
        showToast('ยินดีต้อนรับเข้าสู่ระบบแอดมิน thebunny cammy', 'success');
        this.onStateChange();
      } catch (err) {
        showToast(formatFriendlyError(err, 'ตรวจสอบรหัสไม่สำเร็จ'), 'error');
        this.onStateChange();
      }
    });

    // Admin console controls
    root.querySelector('#admin-exit-btn')?.addEventListener('click', () => {
      this.exitAdminConsole();
    });

    root.querySelectorAll<HTMLElement>('[data-push-local-cloud]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          showToast('กำลังซิงก์ข้อมูลจากเครื่องนี้ขึ้น Cloud Firestore...', 'pink');
          const res = await pushLocalDataToCloudAdmin();
          await this.onRefreshPublicData?.({
            cameras: true,
            availability: true,
            settings: true,
            promos: true,
          });
          await Promise.all([this.loadBookingsPage(true), this.loadMembersPage(true)]);
          showToast(
            `อัปขึ้น Cloud สำเร็จ! กล้อง ${res.camerasCount} · คิว ${res.slotsCount} · ออเดอร์ ${res.ordersCount} · สมาชิก ${res.membersCount} (หน้าลูกค้าอัปเดตทันที)`,
            'success',
          );
        } catch (err) {
          showToast(formatFriendlyError(err, 'ซิงก์ขึ้น Cloud ไม่สำเร็จ'), 'error');
        }
      });
    });

    root.querySelector('#admin-seed-sync-btn')?.addEventListener('click', async () => {
      try {
        await syncPosterCatalogAdmin();
        await this.onRefreshPublicData?.({
          cameras: true,
          settings: true,
          promos: true,
        });
        showToast(
          isCloudFirestoreEnabled()
            ? 'ซิงก์สต็อกกล้องเริ่มต้นขึ้น Cloud เรียบร้อย'
            : 'ซิงก์ข้อมูลกล้องเริ่มต้นในเครื่องเรียบร้อย',
          'success',
        );
      } catch (err) {
        showToast(formatFriendlyError(err, 'ซิงก์ไม่สำเร็จ'), 'error');
      }
    });

    const switchAdminTab = (tab: AdminTab) => {
      this.activeTab = tab;
      if (tab === 'members' && !this.membersLoaded) {
        void this.loadMembersPage(true);
      } else {
        this.onStateChange();
      }
    };

    root.querySelectorAll<HTMLElement>('[data-admin-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        switchAdminTab(btn.dataset.adminTab as AdminTab);
      });
    });

    root.querySelectorAll<HTMLElement>('[data-jump-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        switchAdminTab(btn.dataset.jumpTab as AdminTab);
      });
    });

    root.querySelector('#admin-refresh-orders-btn')?.addEventListener('click', () => {
      void this.loadBookingsPage(true);
    });

    root.querySelector('#admin-load-more-orders-btn')?.addEventListener('click', () => {
      void this.loadBookingsPage(false);
    });

    root.querySelector('#admin-refresh-members-btn')?.addEventListener('click', () => {
      void this.loadMembersPage(true);
    });

    root.querySelector('#admin-load-more-members-btn')?.addEventListener('click', () => {
      void this.loadMembersPage(false);
    });

    root.querySelectorAll<HTMLElement>('[data-order-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.orderFilter = btn.dataset.orderFilter as 'all' | BookingStatus;
        this.onStateChange();
      });
    });

    root.querySelector('#admin-schedule-date-input')?.addEventListener('change', (e) => {
      const val = (e.currentTarget as HTMLInputElement).value;
      if (val) {
        this.scheduleDateKey = val;
        this.onStateChange();
      }
    });

    root.querySelector('#admin-refresh-schedule-btn')?.addEventListener('click', async () => {
      await this.onRefreshPublicData?.({ availability: true });
      showToast('รีเฟรชตารางเวลาว่างและคิวจองล่าสุดแล้ว', 'success');
    });

    const openEditModalForSlot = (slot: AvailabilitySlot) => {
      const linkedOrder = this.orders.find((o) => o.id === slot.bookingId);
      const startHourParsed = Number(slot.startIso.slice(11, 13));
      const startMinuteParsed = Number(slot.startIso.slice(14, 16));
      const startMs = new Date(slot.startIso).getTime();
      const endMs = new Date(slot.endIso).getTime();
      const diffHours = Math.max(1, Math.round((endMs - startMs) / (1000 * 60 * 60)));
      const inferredDuration =
        linkedOrder?.durationCount ??
        (slot.rentalType === 'hourly' ? diffHours : Math.max(1, Math.round(diffHours / 24)));
      this.queueEditDraft = {
        mode: linkedOrder ? 'edit_order' : 'edit_slot',
        slotId: slot.id,
        order: linkedOrder,
        cameraId: slot.cameraId,
        rentalType: slot.rentalType,
        dateKey: slot.dateKey,
        startHour: Number.isNaN(startHourParsed) ? 10 : startHourParsed,
        startMinute: Number.isNaN(startMinuteParsed) ? 0 : startMinuteParsed,
        durationCount: inferredDuration,
        slotStatus: slot.status,
        adminNote: linkedOrder?.adminNote || '',
        customerName: linkedOrder?.customerName || '',
        phone: linkedOrder?.phone || '',
        guardianPhone: linkedOrder?.guardianPhone || '',
        socialPlatform: linkedOrder?.socialPlatform || 'LINE',
        socialHandle: linkedOrder?.socialHandle || '',
        facebookHandle: linkedOrder?.facebookHandle || '',
        customPriceText: '',
        blockAllUnits: false,
      };
      this.onStateChange();
    };

    const openEditModalForOrder = (order: BookingOrder) => {
      const matchedSlot = this.getSlots().find((s) => s.bookingId === order.id);
      const startHourParsed = Number(order.startIso.slice(11, 13));
      const startMinuteParsed = Number(order.startIso.slice(14, 16));
      const slotStatus: AvailabilitySlot['status'] =
        matchedSlot?.status ??
        (order.status === 'active'
          ? 'active'
          : order.status === 'returned'
            ? 'completed'
            : order.status === 'cancelled'
              ? 'cancelled'
              : 'reserved');
      this.queueEditDraft = {
        mode: 'edit_order',
        slotId: matchedSlot?.id,
        order,
        cameraId: order.cameraId,
        rentalType: order.rentalType,
        dateKey: order.dateKey,
        startHour: Number.isNaN(startHourParsed) ? 10 : startHourParsed,
        startMinute: Number.isNaN(startMinuteParsed) ? 0 : startMinuteParsed,
        durationCount: order.durationCount || 1,
        slotStatus,
        adminNote: order.adminNote || '',
        customerName: order.customerName || '',
        phone: order.phone || '',
        guardianPhone: order.guardianPhone || '',
        socialPlatform: order.socialPlatform || 'LINE',
        socialHandle: order.socialHandle || '',
        facebookHandle: order.facebookHandle || '',
        customPriceText: '',
        blockAllUnits: false,
      };
      this.onStateChange();
    };

    root.querySelectorAll<HTMLElement>('[data-open-manual-queue]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const firstCam = this.getCameras()[0];
        if (!firstCam) return;
        this.queueEditDraft = {
          mode: 'create',
          cameraId: firstCam.id,
          rentalType: 'daily',
          dateKey: this.scheduleDateKey || getTodayDateKey(),
          startHour: 10,
          startMinute: 0,
          durationCount: 1,
          slotStatus: 'reserved',
          adminNote: '',
          customerName: '',
          phone: '',
          guardianPhone: '',
          socialPlatform: 'LINE',
          socialHandle: '',
          facebookHandle: '',
          customPriceText: '',
          blockAllUnits: true,
        };
        this.onStateChange();
      });
    });

    root.querySelectorAll<HTMLElement>('[data-edit-slot]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const slot = this.getSlots().find((s) => s.id === btn.dataset.editSlot);
        if (slot) openEditModalForSlot(slot);
      });
    });

    root.querySelectorAll<HTMLElement>('[data-edit-order-queue]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const ord = this.orders.find((o) => o.id === btn.dataset.editOrderQueue);
        if (ord) openEditModalForOrder(ord);
      });
    });

    root.querySelectorAll<HTMLElement>('[data-delete-slot]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const slotId = btn.dataset.deleteSlot;
        if (!slotId) return;
        const matchedSlot = this.getSlots().find((s) => s.id === slotId);
        const linkedBookingId = matchedSlot?.bookingId;
        try {
          await deleteQueueSlotAdmin(slotId);
          if (linkedBookingId && this.orders.some((o) => o.id === linkedBookingId)) {
            await updateBookingStatusAdmin(linkedBookingId, 'cancelled', 'ลบคิวจากตาราง');
            this.orders = this.orders.map((o) =>
              o.id === linkedBookingId ? { ...o, status: 'cancelled', adminNote: 'ลบคิวจากตาราง' } : o,
            );
          }
          await this.onRefreshPublicData?.({ cameras: true, availability: true });
          showToast('ลบคิวออกจากตารางเรียบร้อยแล้ว (ช่วงเวลากลับมาว่าง)', 'success');
          this.onStateChange();
        } catch (err) {
          showToast(formatFriendlyError(err, 'ลบคิวไม่สำเร็จ'), 'error');
        }
      });
    });

    const closeEditQueueModal = () => {
      if (this.queueEditBusy) return;
      this.queueEditDraft = null;
      this.onStateChange();
    };

    root.querySelector('#close-edit-queue-modal-btn')?.addEventListener('click', closeEditQueueModal);
    root.querySelector('#cancel-edit-queue-modal-btn')?.addEventListener('click', closeEditQueueModal);

    const editQueueForm = root.querySelector('#admin-edit-queue-form') as HTMLFormElement | null;
    if (editQueueForm && this.queueEditDraft) {
      const updateQueuePreview = () => {
        const fd = new FormData(editQueueForm);
        const rentalType = (String(fd.get('rentalType') || 'daily') === 'hourly' ? 'hourly' : 'daily') as 'hourly' | 'daily';
        const dateKey = String(fd.get('dateKey') || getTodayDateKey());
        const startHour = Number(fd.get('startHour') ?? 10);
        const startMinute = Number(fd.get('startMinute') ?? 0);
        const durationCount = Math.max(1, Number(fd.get('durationCount') ?? 1));
        if (this.queueEditDraft) {
          this.queueEditDraft.cameraId = String(fd.get('cameraId') || this.queueEditDraft.cameraId);
          this.queueEditDraft.rentalType = rentalType;
          this.queueEditDraft.dateKey = dateKey;
          this.queueEditDraft.startHour = startHour;
          this.queueEditDraft.startMinute = startMinute;
          this.queueEditDraft.durationCount = durationCount;
          this.queueEditDraft.slotStatus = String(fd.get('slotStatus') || 'reserved') as AvailabilitySlot['status'];
          this.queueEditDraft.adminNote = String(fd.get('adminNote') ?? this.queueEditDraft.adminNote);
          if (this.queueEditDraft.mode === 'create') {
            this.queueEditDraft.customerName = String(fd.get('customerName') ?? this.queueEditDraft.customerName);
            this.queueEditDraft.phone = String(fd.get('phone') ?? this.queueEditDraft.phone);
            this.queueEditDraft.guardianPhone = String(fd.get('guardianPhone') ?? this.queueEditDraft.guardianPhone);
            const rawPlat = String(fd.get('socialPlatform') || 'LINE');
            this.queueEditDraft.socialPlatform =
              rawPlat === 'IG' || rawPlat === 'FB' ? rawPlat : 'LINE';
            this.queueEditDraft.socialHandle = String(fd.get('socialHandle') ?? this.queueEditDraft.socialHandle);
            this.queueEditDraft.facebookHandle = String(fd.get('facebookHandle') ?? this.queueEditDraft.facebookHandle);
            this.queueEditDraft.customPriceText = String(fd.get('customPriceText') ?? this.queueEditDraft.customPriceText);
            this.queueEditDraft.blockAllUnits = Boolean(fd.get('blockAllUnits'));
          }
        }
        const startPreviewEl = root.querySelector('#queue-edit-start-preview');
        const endPreviewEl = root.querySelector('#queue-edit-end-preview');
        if (startPreviewEl || endPreviewEl) {
          const ret = computeReturnDateTime(dateKey, startHour, rentalType, durationCount, startMinute);
          if (startPreviewEl) {
            startPreviewEl.textContent = `${ret.startIso.slice(0, 10)} · ${ret.startIso.slice(11, 16)} น.`;
          }
          if (endPreviewEl) {
            endPreviewEl.textContent = `${ret.endIso.slice(0, 10)} · ${ret.endIso.slice(11, 16)} น.`;
          }
        }
      };

      editQueueForm.addEventListener('change', updateQueuePreview);
      editQueueForm.addEventListener('input', updateQueuePreview);

      root.querySelector('#admin-delete-queue-slot-btn')?.addEventListener('click', async () => {
        const draft = this.queueEditDraft;
        if (!draft?.slotId || this.queueEditBusy) return;
        const matchedSlot = this.getSlots().find((s) => s.id === draft.slotId);
        const linkedBookingId = matchedSlot?.bookingId || draft.order?.id;
        this.queueEditBusy = true;
        this.onStateChange();
        try {
          await deleteQueueSlotAdmin(draft.slotId);
          if (linkedBookingId && this.orders.some((o) => o.id === linkedBookingId)) {
            await updateBookingStatusAdmin(linkedBookingId, 'cancelled', 'ลบคิวจากตาราง');
            this.orders = this.orders.map((o) =>
              o.id === linkedBookingId ? { ...o, status: 'cancelled', adminNote: 'ลบคิวจากตาราง' } : o,
            );
          }
          await this.onRefreshPublicData?.({ cameras: true, availability: true });
          this.queueEditDraft = null;
          showToast('ลบคิวออกจากตารางเรียบร้อยแล้ว', 'success');
        } catch (err) {
          showToast(formatFriendlyError(err, 'ลบคิวไม่สำเร็จ'), 'error');
        } finally {
          this.queueEditBusy = false;
          this.onStateChange();
        }
      });

      editQueueForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const draft = this.queueEditDraft;
        if (!draft || this.queueEditBusy) return;
        updateQueuePreview();
        const cam = this.getCameras().find((c) => c.id === draft.cameraId);
        if (!cam) {
          showToast('ไม่พบรุ่นกล้องที่เลือก', 'error');
          return;
        }
        if (!/^\d{4}-\d{2}-\d{2}$/.test(draft.dateKey)) {
          showToast('กรุณาเลือกวันที่เริ่มเช่าให้ถูกต้อง', 'error');
          return;
        }
        const ret = computeReturnDateTime(
          draft.dateKey,
          draft.startHour,
          draft.rentalType,
          draft.durationCount,
          draft.startMinute,
        );
        this.queueEditBusy = true;
        this.onStateChange();
        try {
          if (draft.mode === 'create') {
            const parsedPrice = draft.customPriceText.trim() !== ''
              ? Number(draft.customPriceText.trim())
              : undefined;
            const totalPrice =
              parsedPrice !== undefined && Number.isFinite(parsedPrice)
                ? parsedPrice
                : computeCameraRentalPrice(cam, draft.rentalType, draft.durationCount);
            const booking = await createManualBookingAdmin({
              cameraId: cam.id,
              customerName: draft.customerName.trim() || 'แอดมินลงคิว (หน้าร้าน / แชท)',
              phone: draft.phone.trim(),
              socialHandle: draft.socialHandle.trim() || draft.facebookHandle.trim() || '-',
              rentalType: draft.rentalType,
              dateKey: draft.dateKey,
              startHour: draft.startHour,
              startMinute: draft.startMinute,
              durationCount: draft.durationCount,
              totalPrice,
              extraBatteries: 0,
              rentReflex: qualifiesOver2DaysBonus(draft.rentalType, draft.durationCount),
              status: draft.slotStatus === 'active' ? 'active' : 'confirmed',
              handoffMethod: 'grab',
              adminNote: draft.adminNote.trim(),
            });
            this.orders = [booking, ...this.orders];
            await this.onRefreshPublicData?.({ cameras: true, availability: true });
            this.scheduleDateKey = draft.dateKey;
            this.queueEditDraft = null;
            showToast(
              draft.customerName.trim()
                ? `ลงคิวคุณ "${booking.customerName}" สำเร็จ! หน้าร้านขึ้นว่า "เต็ม" แล้ว`
                : `ลงคิวปิดช่วงเวลาสำเร็จ! หน้าร้านขึ้นว่า "เต็ม" แล้ว`,
              'success',
            );
          } else if (draft.order) {
            const nextStatus: BookingStatus =
              draft.slotStatus === 'active'
                ? 'active'
                : draft.slotStatus === 'completed'
                  ? 'returned'
                  : draft.slotStatus === 'cancelled'
                    ? 'cancelled'
                    : draft.order.status === 'pending'
                      ? 'confirmed'
                      : draft.order.status;
            await updateOrderAndQueueAdmin({
              orderId: draft.order.id,
              slotId: draft.slotId,
              cameraId: cam.id,
              customerName: draft.customerName || draft.order.customerName,
              phone: draft.phone || draft.order.phone,
              socialHandle: draft.socialHandle || draft.order.socialHandle,
              rentalType: draft.rentalType,
              dateKey: draft.dateKey,
              startHour: draft.startHour,
              startMinute: draft.startMinute,
              durationCount: draft.durationCount,
              totalPrice: draft.order.totalPrice,
              status: nextStatus,
              handoffMethod: draft.order.handoffMethod || 'grab',
              adminNote: draft.adminNote,
            });
            const updatedOrder: BookingOrder = {
              ...draft.order,
              cameraId: cam.id,
              cameraName: cam.name,
              rentalType: draft.rentalType,
              dateKey: draft.dateKey,
              startIso: ret.startIso,
              endIso: ret.endIso,
              durationCount: draft.durationCount,
              status: nextStatus,
              adminNote: draft.adminNote,
            };
            this.orders = this.orders.map((o) => (o.id === updatedOrder.id ? updatedOrder : o));
            if (this.inspectedOrder?.id === updatedOrder.id) {
              this.inspectedOrder = updatedOrder;
            }
            await this.onRefreshPublicData?.({ cameras: true, availability: true });
            this.scheduleDateKey = draft.dateKey;
            this.queueEditDraft = null;
            showToast('บันทึกการแก้ไขคิวกล้องเรียบร้อยแล้ว', 'success');
          } else {
            await saveQueueSlotAdmin({
              slotId: draft.slotId,
              cameraId: cam.id,
              rentalType: draft.rentalType,
              dateKey: draft.dateKey,
              startHour: draft.startHour,
              startMinute: draft.startMinute,
              durationCount: draft.durationCount,
              status: draft.slotStatus,
            });
            await this.onRefreshPublicData?.({ cameras: true, availability: true });
            this.scheduleDateKey = draft.dateKey;
            this.queueEditDraft = null;
            showToast('บันทึกการแก้ไขคิวกล้องเรียบร้อยแล้ว', 'success');
          }
        } catch (err) {
          showToast(formatFriendlyError(err, 'บันทึกคิวไม่สำเร็จ'), 'error');
        } finally {
          this.queueEditBusy = false;
          this.onStateChange();
        }
      });
    }

    root.querySelectorAll<HTMLElement>('[data-quick-confirm-deposit]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.quickConfirmDeposit;
        const order = this.orders.find((o) => o.id === id);
        if (!order) return;
        try {
          await confirmBookingDepositAdmin(order.id);
          const patch: Partial<BookingOrder> = {
            depositPaid: true,
            depositStatus: 'paid_held',
            depositPaidAt: new Date().toISOString(),
            status: order.status === 'pending' ? 'confirmed' : order.status,
          };
          this.orders = this.orders.map((o) => (o.id === order.id ? { ...o, ...patch } : o));
          if (this.inspectedOrder?.id === order.id) {
            this.inspectedOrder = { ...this.inspectedOrder, ...patch };
          }
          showToast(`ยืนยันลูกค้าคุณ ${order.customerName} โอนมัดจำแล้ว`, 'success');
          this.onStateChange();
        } catch (err) {
          showToast(formatFriendlyError(err, 'บันทึกการยืนยันมัดจำไม่สำเร็จ'), 'error');
        }
      });
    });

    root.querySelectorAll<HTMLElement>('[data-quick-refund-deposit]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.quickRefundDeposit;
        const order = this.orders.find((o) => o.id === id);
        if (!order) return;
        this.pendingRefundDeleteOrder = order;
        this.onStateChange();
      });
    });

    root.querySelectorAll<HTMLElement>('[data-accept-delete-order]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.acceptDeleteOrder;
        if (!id || this.acceptDeleteBusyOrderIds.has(id)) return;
        const order = this.orders.find((o) => o.id === id);
        const displayName = order?.customerName || id;
        this.acceptDeleteBusyOrderIds.add(id);
        this.onStateChange();
        try {
          await acceptAndDeleteBookingAdmin(id);
          this.orders = this.orders.filter((item) => item.id !== id);
          this.knownPendingIds.delete(id);
          if (this.inspectedOrder?.id === id) {
            this.inspectedOrder = null;
          }
          await this.onRefreshPublicData?.({ cameras: true, availability: true });
          showToast(`รับคิวคุณ ${displayName} และลบออกจากรายการแล้ว`, 'success');
        } catch (err) {
          showToast(formatFriendlyError(err, 'รับคิว & ลบออกไม่สำเร็จ กรุณาลองใหม่'), 'error');
        } finally {
          this.acceptDeleteBusyOrderIds.delete(id);
          this.onStateChange();
        }
      });
    });

    root.querySelectorAll<HTMLElement>('[data-inspect-order]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.inspectOrder;
        const order = this.orders.find((o) => o.id === id) || null;
        this.inspectedOrder = order;
        this.inspectedOrderKyc = null;
        this.inspectedOrderKycLoading = false;
        if (
          order &&
          (order.kycReused || !order.idCardImage || !order.selfieWithIdImage) &&
          (order.phoneHash || order.phone)
        ) {
          this.inspectedOrderKycLoading = true;
          const targetId = order.id;
          const lookupKey = order.phoneHash || order.phone;
          void fetchMemberKycAdmin(lookupKey)
            .then((rec) => {
              if (this.inspectedOrder?.id !== targetId) return;
              this.inspectedOrderKyc = rec;
            })
            .catch(() => {
              if (this.inspectedOrder?.id !== targetId) return;
              this.inspectedOrderKyc = null;
            })
            .finally(() => {
              if (this.inspectedOrder?.id !== targetId) return;
              this.inspectedOrderKycLoading = false;
              this.onStateChange();
            });
        }
        this.onStateChange();
      });
    });

    root.querySelector('#close-inspect-order-btn')?.addEventListener('click', () => {
      this.inspectedOrder = null;
      this.inspectedOrderKyc = null;
      this.inspectedOrderKycLoading = false;
      this.onStateChange();
    });

    root.querySelector('#inspect-save-kyc-btn')?.addEventListener('click', async () => {
      const o = this.inspectedOrder;
      if (!o || this.savingOrderKyc) return;
      if (!o.idCardImage || !o.selfieWithIdImage) {
        showToast('ออเดอร์นี้ไม่มีรูปบัตรประชาชนครบทั้ง 2 รูป', 'error');
        return;
      }
      this.savingOrderKyc = true;
      this.onStateChange();
      try {
        const result = await saveOrderKycToArchiveAdmin(o);
        const existsIdx = this.members.findIndex((m) => m.uid === result.member.uid);
        if (existsIdx >= 0) {
          this.members = this.members.map((m, idx) => (idx === existsIdx ? result.member : m));
        } else {
          this.members = [result.member, ...this.members];
        }
        this.inspectedOrderKyc = {
          id: result.phoneHash,
          phoneHash: result.phoneHash,
          phone: o.phone,
          customerName: o.customerName,
          socialHandle: o.socialHandle || '',
          facebookHandle: o.facebookHandle || '',
          idCardImage: o.idCardImage,
          selfieWithIdImage: o.selfieWithIdImage,
          verifiedAtIso: result.verifiedAtIso,
          updatedAt: result.verifiedAtIso,
        };
        showToast(
          `บันทึกรูปบัตรของคุณ ${o.customerName} เข้าคลังลูกค้าประจำแล้ว — รอบหน้าแนบแค่สลิปได้เลย`,
          'success',
        );
      } catch (err) {
        showToast(formatFriendlyError(err, 'บันทึกรูปบัตรเข้าคลังไม่สำเร็จ'), 'error');
      } finally {
        this.savingOrderKyc = false;
        this.onStateChange();
      }
    });

    root.querySelector('#inspect-order-email-btn')?.addEventListener('click', () => {
      const o = this.inspectedOrder;
      if (!o) return;
      const trackingLine =
        o.handoffMethod === 'grab' && o.grabTrackingUrl
          ? `ลิงก์ติดตามรถ Grab: ${o.grabTrackingUrl}`
          : o.handoffMethod === 'shipping' && o.trackingNumber
            ? `ขนส่ง ${o.courierName || '-'} · เลขพัสดุ: ${o.trackingNumber}`
            : `วิธีรับกล้อง: ${getHandoffLabel(o.handoffMethod)}`;
      this.gmailDraftTo = o.customerEmail || '';
      this.gmailDraftSubject = `[thebunny cammy] แจ้งอัปเดตคิวเช่า #${o.id.toUpperCase()} (${o.cameraName})`;
      this.gmailDraftBody = [
        `สวัสดีคุณ ${o.customerName}`,
        '',
        `อัปเดตรายการเช่ากล้อง ${o.cameraName} (รหัสตั๋ว #${o.id.toUpperCase()})`,
        `วัน-เวลารับกล้อง: ${o.startIso.replace('T', ' ')} → คืน ${o.endIso.replace('T', ' ')}`,
        `สถานะคิว: ${getStatusLabel(o.status)}`,
        `สถานะจัดส่ง: ${getDeliveryStatusLabel(o.deliveryStatus)}`,
        trackingLine,
        o.adminNote ? `หมายเหตุจากร้าน: ${o.adminNote}` : '',
        '',
        `สามารถตรวจสอบสถานะจัดส่งได้ตลอดเวลาทางหน้าเว็บ หรือติดต่อ LINE ${this.getSettings().lineId}`,
      ]
        .filter(Boolean)
        .join('\n');
      this.inspectedOrder = null;
      this.activeTab = 'gmail';
      showToast('เตรียมข้อความแจ้งคิวเข้าสู่หน้าเขียนอีเมล Gmail แล้ว', 'success');
      this.onStateChange();
    });

    root.querySelectorAll<HTMLElement>('[data-copy-shipping-label]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const o = this.inspectedOrder;
        if (!o) return;
        const labelText = `ผู้รับ: ${o.customerName}\nโทร: ${o.phone}\nที่อยู่: ${o.customerAddress || '-'}`;
        await navigator.clipboard.writeText(labelText);
        showToast('คัดลอกชื่อ-เบอร์-ที่อยู่สำหรับจ่าหน้าพัสดุเรียบร้อย', 'success');
      });
    });

    root.querySelectorAll<HTMLElement>('[data-copy-return-time]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const orderId = btn.dataset.copyReturnTime || '';
        const o =
          this.orders.find((item) => item.id === orderId) ||
          (this.inspectedOrder && this.inspectedOrder.id === orderId ? this.inspectedOrder : null);
        if (!o) return;
        const msg = this.buildReturnReminderMessage(o);
        try {
          if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(msg);
          } else {
            throw new Error('clipboard unavailable');
          }
          showToast(`คัดลอกแจ้งเวลาคืนกล้อง (${o.cameraName}) เรียบร้อยแล้ว`, 'success');
        } catch {
          const ta = document.createElement('textarea');
          ta.value = msg;
          ta.style.position = 'fixed';
          ta.style.left = '-9999px';
          document.body.appendChild(ta);
          ta.select();
          try {
            document.execCommand('copy');
            showToast(`คัดลอกแจ้งเวลาคืนกล้อง (${o.cameraName}) เรียบร้อยแล้ว`, 'success');
          } catch {
            showToast('คัดลอกไม่สำเร็จ กรุณาลองอีกครั้ง', 'error');
          } finally {
            ta.remove();
          }
        }
      });
    });

    root.querySelectorAll<HTMLElement>('[data-zoom-img]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.zoomImageSrc = btn.dataset.zoomImg || null;
        this.zoomImageTitle = btn.dataset.zoomTitle || '';
        this.onStateChange();
      });
    });

    root.querySelector('#close-zoom-img-btn')?.addEventListener('click', () => {
      this.zoomImageSrc = null;
      this.onStateChange();
    });

    const extractOrderTrackingForm = (form: HTMLFormElement | null) => {
      if (!form) {
        return {
          note: '',
          tracking: {} as {
            deliveryStatus?: DeliveryStatus;
            grabTrackingUrl?: string;
            courierName?: string;
            trackingNumber?: string;
          },
        };
      }
      const fd = new FormData(form);
      const rawStatus = String(fd.get('deliveryStatus') || 'preparing');
      const deliveryStatus: DeliveryStatus =
        rawStatus === 'shipped' || rawStatus === 'delivered' ? rawStatus : 'preparing';
      return {
        note: String(fd.get('adminNote') || ''),
        tracking: {
          deliveryStatus,
          grabTrackingUrl: String(fd.get('grabTrackingUrl') || '').trim(),
          courierName: String(fd.get('courierName') || '').trim(),
          trackingNumber: String(fd.get('trackingNumber') || '').trim(),
        },
      };
    };

    root.querySelector('#save-order-tracking-btn')?.addEventListener('click', async () => {
      if (!this.inspectedOrder) return;
      const form = root.querySelector('#inspect-order-status-form') as HTMLFormElement | null;
      const { note, tracking } = extractOrderTrackingForm(form);
      try {
        await updateBookingTrackingAdmin(this.inspectedOrder.id, {
          handoffMethod: this.inspectedOrder.handoffMethod || 'grab',
          deliveryStatus: tracking.deliveryStatus || 'preparing',
          courierName: tracking.courierName || '',
          trackingNumber: tracking.trackingNumber || '',
          grabTrackingUrl: tracking.grabTrackingUrl || '',
        });
        if (note !== (this.inspectedOrder.adminNote || '')) {
          await updateBookingStatusAdmin(this.inspectedOrder.id, this.inspectedOrder.status, note);
        }
        const updatedOrder: BookingOrder = {
          ...this.inspectedOrder,
          ...tracking,
          adminNote: note,
        };
        this.inspectedOrder = updatedOrder;
        this.orders = this.orders.map((o) => (o.id === updatedOrder.id ? updatedOrder : o));
        showToast('บันทึกลิงก์ติดตาม Grab / เลขพัสดุขึ้นเว็บเรียบร้อยแล้ว', 'success');
        this.onStateChange();
      } catch (err) {
        showToast(formatFriendlyError(err, 'บันทึกข้อมูลจัดส่งไม่สำเร็จ'), 'error');
      }
    });

    root.querySelector('#inspect-confirm-deposit-btn')?.addEventListener('click', async () => {
      const o = this.inspectedOrder;
      if (!o) return;
      const dep = getDepositStatusMeta(o);
      const nextPaid = !dep.isPaid;
      try {
        let patch: Partial<BookingOrder>;
        if (nextPaid) {
          await confirmBookingDepositAdmin(o.id);
          patch = {
            depositPaid: true,
            depositStatus: 'paid_held',
            depositPaidAt: new Date().toISOString(),
            status: o.status === 'pending' ? 'confirmed' : o.status,
          };
        } else {
          await updateBookingStatusAdmin(o.id, 'pending', o.adminNote);
          patch = {
            depositPaid: false,
            depositStatus: 'pending_verify',
            status: 'pending',
          };
        }
        const updated: BookingOrder = { ...o, ...patch };
        this.inspectedOrder = updated;
        this.orders = this.orders.map((item) => (item.id === updated.id ? updated : item));
        showToast(
          nextPaid
            ? `ยืนยันลูกค้าคุณ ${o.customerName} โอนมัดจำ ${formatTHB(dep.depositAmount)} แล้ว`
            : `เปลี่ยนสถานะมัดจำของ ${o.customerName} เป็นรอตรวจสลิป`,
          'success',
        );
        this.onStateChange();
      } catch (err) {
        showToast(formatFriendlyError(err, 'อัปเดตสถานะมัดจำไม่สำเร็จ'), 'error');
      }
    });

    const openFinishJobModalForInspected = () => {
      const o = this.inspectedOrder;
      if (!o) return;
      this.pendingRefundDeleteOrder = o;
      this.onStateChange();
    };

    root.querySelector('#inspect-refund-deposit-btn')?.addEventListener('click', openFinishJobModalForInspected);
    root.querySelector('#inspect-finish-job-btn')?.addEventListener('click', openFinishJobModalForInspected);

    root.querySelector('#confirm-refund-delete-cancel-btn')?.addEventListener('click', () => {
      if (this.refundDeleteBusy) return;
      this.pendingRefundDeleteOrder = null;
      this.onStateChange();
    });

    root.querySelector('#confirm-refund-delete-proceed-btn')?.addEventListener('click', async () => {
      const target = this.pendingRefundDeleteOrder;
      if (!target || this.refundDeleteBusy) return;
      this.refundDeleteBusy = true;
      this.onStateChange();
      try {
        await completeInspectionRefundAndDeleteAdmin(target.id);
        this.orders = this.orders.filter((item) => item.id !== target.id);
        this.knownPendingIds.delete(target.id);
        if (this.inspectedOrder?.id === target.id) {
          this.inspectedOrder = null;
        }
        this.pendingRefundDeleteOrder = null;
        await this.onRefreshPublicData?.({ cameras: true, availability: true });
        showToast(
          `เช็กกล้องและคืนมัดจำให้คุณ ${target.customerName} เรียบร้อย พร้อมลบข้อมูลคิวและเอกสารออกจากฐานข้อมูลแล้ว`,
          'success',
        );
      } catch (err) {
        showToast(
          formatFriendlyError(err, 'ลบข้อมูลหลังเช็กกล้องไม่สำเร็จ กรุณาลองใหม่'),
          'error',
        );
      } finally {
        this.refundDeleteBusy = false;
        this.onStateChange();
      }
    });

    // Admin post-booking real camera unit photos upload (up to 3 photos per customer order)
    root.querySelectorAll<HTMLInputElement>('[data-upload-order-unit-photos]').forEach((input) => {
      input.addEventListener('change', async () => {
        const orderId = input.dataset.uploadOrderUnitPhotos || '';
        const files = Array.from(input.files || []);
        if (!orderId || files.length === 0 || this.unitPhotoBusyOrderIds.has(orderId)) return;
        const targetOrder =
          this.orders.find((item) => item.id === orderId) ||
          (this.inspectedOrder?.id === orderId ? this.inspectedOrder : null);
        if (!targetOrder) return;
        const current = [...(targetOrder.unitPhotoUrls || [])];
        const remaining = BLUEPRINT_LIMITS.realCameraImagesMaxCount - current.length;
        if (remaining <= 0) {
          input.value = '';
          showToast('แนบรูปกล้องจริงได้สูงสุด 3 รูปต่อออเดอร์ (ลบรูปเดิมก่อนเพิ่มใหม่)', 'warning');
          return;
        }
        this.unitPhotoBusyOrderIds.add(orderId);
        this.onStateChange();
        try {
          const nextUrls = [...current];
          let lastCapturedIso = new Date().toISOString();
          for (const file of files.slice(0, remaining)) {
            const { dataUrl, capturedAtIso } = await compressAdminUnitPhotoWithTimestamp(
              file,
              540,
              0.48,
              85000,
            );
            nextUrls.push(dataUrl);
            lastCapturedIso = capturedAtIso;
          }
          const saved = await saveBookingUnitPhotosAdmin(orderId, nextUrls, lastCapturedIso);
          const patch: Partial<BookingOrder> = {
            unitPhotoUrls: saved.photoUrls,
            unitPhotoCapturedAt: saved.capturedAtIso,
            ...(targetOrder.pickupPhotoUrl
              ? {}
              : {
                  pickupPhotoUrl: saved.photoUrls[0],
                  pickupPhotoAt: saved.capturedAtIso,
                }),
          };
          this.orders = this.orders.map((item) =>
            item.id === orderId ? { ...item, ...patch } : item,
          );
          if (this.inspectedOrder?.id === orderId) {
            this.inspectedOrder = { ...this.inspectedOrder, ...patch };
          }
          showToast(
            `แนบรูปกล้องจริงส่งให้คุณ ${targetOrder.customerName} เรียบร้อย (${saved.photoUrls.length} รูป · ${formatThaiTimestamp(saved.capturedAtIso)})`,
            'success',
          );
        } catch (err) {
          showToast(formatFriendlyError(err, 'แนบรูปกล้องจริงให้ออเดอร์ไม่สำเร็จ'), 'error');
        } finally {
          input.value = '';
          this.unitPhotoBusyOrderIds.delete(orderId);
          this.onStateChange();
        }
      });
    });

    root.querySelectorAll<HTMLElement>('[data-remove-order-unit-photo]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const orderId = btn.dataset.removeOrderUnitPhoto || '';
        const imgIdx = Number(btn.dataset.imgIdx);
        if (!orderId || Number.isNaN(imgIdx) || this.unitPhotoBusyOrderIds.has(orderId)) return;
        const targetOrder =
          this.orders.find((item) => item.id === orderId) ||
          (this.inspectedOrder?.id === orderId ? this.inspectedOrder : null);
        if (!targetOrder) return;
        const nextUrls = (targetOrder.unitPhotoUrls || []).filter((_, i) => i !== imgIdx);
        this.unitPhotoBusyOrderIds.add(orderId);
        this.onStateChange();
        try {
          const saved = await saveBookingUnitPhotosAdmin(
            orderId,
            nextUrls,
            nextUrls.length > 0 ? new Date().toISOString() : '',
          );
          const patch: Partial<BookingOrder> = {
            unitPhotoUrls: saved.photoUrls,
            unitPhotoCapturedAt: saved.capturedAtIso,
          };
          this.orders = this.orders.map((item) =>
            item.id === orderId ? { ...item, ...patch } : item,
          );
          if (this.inspectedOrder?.id === orderId) {
            this.inspectedOrder = { ...this.inspectedOrder, ...patch };
          }
          showToast('ลบรูปกล้องจริงออกจากออเดอร์แล้ว', 'success');
        } catch (err) {
          showToast(formatFriendlyError(err, 'ลบรูปกล้องจริงไม่สำเร็จ'), 'error');
        } finally {
          this.unitPhotoBusyOrderIds.delete(orderId);
          this.onStateChange();
        }
      });
    });

    root.querySelectorAll<HTMLInputElement>('[data-admin-upload-condition]').forEach((input) => {
      input.addEventListener('change', async (e) => {
        const el = e.currentTarget as HTMLInputElement;
        const kind = el.dataset.adminUploadCondition === 'return' ? 'return' : 'pickup';
        const file = el.files?.[0];
        const o = this.inspectedOrder;
        if (!file || !o) return;
        try {
          const { dataUrl, capturedAtIso } = await compressConditionPhotoWithTimestamp(
            file,
            kind,
            560,
            0.48,
            90000,
          );
          await uploadBookingConditionPhotoAdmin(o.id, kind, dataUrl);
          const photoAt = capturedAtIso;
          const patch: Partial<BookingOrder> =
            kind === 'pickup'
              ? { pickupPhotoUrl: dataUrl, pickupPhotoAt: photoAt }
              : { returnPhotoUrl: dataUrl, returnPhotoAt: photoAt };
          const updated: BookingOrder = { ...o, ...patch };
          this.inspectedOrder = updated;
          this.orders = this.orders.map((item) => (item.id === updated.id ? updated : item));
          const atLabel = formatThaiTimestamp(photoAt);
          showToast(
            kind === 'pickup'
              ? `บันทึกรูปตอนรับกล้องเรียบร้อยแล้ว (${atLabel})`
              : `บันทึกรูปตอนคืนกล้องเรียบร้อยแล้ว (${atLabel})`,
            'success',
          );
          this.onStateChange();
        } catch (err) {
          showToast(formatFriendlyError(err, 'อัปโหลดรูปสภาพกล้องไม่สำเร็จ'), 'error');
        } finally {
          el.value = '';
        }
      });
    });

    root.querySelectorAll<HTMLElement>('[data-set-order-status]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!this.inspectedOrder) return;
        const nextStatus = btn.dataset.setOrderStatus as BookingStatus;
        const form = root.querySelector('#inspect-order-status-form') as HTMLFormElement | null;
        const { note, tracking } = extractOrderTrackingForm(form);
        try {
          await updateBookingStatusAdmin(this.inspectedOrder.id, nextStatus, note);
          await updateBookingTrackingAdmin(this.inspectedOrder.id, {
            handoffMethod: this.inspectedOrder.handoffMethod || 'grab',
            deliveryStatus:
              tracking.deliveryStatus || this.inspectedOrder.deliveryStatus || 'preparing',
            courierName: tracking.courierName ?? this.inspectedOrder.courierName ?? '',
            trackingNumber: tracking.trackingNumber ?? this.inspectedOrder.trackingNumber ?? '',
            grabTrackingUrl:
              tracking.grabTrackingUrl ?? this.inspectedOrder.grabTrackingUrl ?? '',
          });
          const targetId = this.inspectedOrder.id;
          const autoConfirmDeposit =
            (nextStatus === 'confirmed' || nextStatus === 'active') &&
            this.inspectedOrder.depositStatus !== 'refunded';
          const depPatch: Partial<BookingOrder> = autoConfirmDeposit
            ? {
                depositPaid: true,
                depositStatus: 'paid_held',
                depositPaidAt:
                  this.inspectedOrder.depositPaidAt || new Date().toISOString().slice(0, 19),
              }
            : {};
          this.orders = this.orders.map((o) =>
            o.id === targetId
              ? {
                  ...o,
                  status: nextStatus,
                  adminNote: note,
                  ...depPatch,
                  ...tracking,
                }
              : o,
          );
          await this.onRefreshPublicData?.({ cameras: true, availability: true });
          showToast(`อัปเดตสถานะคิวเป็น "${getStatusLabel(nextStatus)}" แล้ว`, 'success');
          this.inspectedOrder = null;
          this.onStateChange();
        } catch (err) {
          showToast(formatFriendlyError(err, 'อัปเดตสถานะไม่สำเร็จ'), 'error');
        }
      });
    });

    // Inventory quick stock + / -
    root.querySelectorAll<HTMLElement>('[data-stock-cam]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const camId = btn.dataset.stockCam;
        const field = btn.dataset.field as 'availableUnits' | 'batteriesAvailable';
        const delta = Number(btn.dataset.delta || 0);
        const cam = this.getCameras().find((c) => c.id === camId);
        if (!cam) return;
        const nextCam: CameraItem = { ...cam };
        if (field === 'availableUnits') {
          nextCam.availableUnits = Math.max(
            0,
            Math.min(cam.totalUnits, cam.availableUnits + delta),
          );
        } else {
          nextCam.batteriesAvailable = Math.max(
            0,
            Math.min(cam.batteriesTotal, cam.batteriesAvailable + delta),
          );
        }
        try {
          await saveCameraAdmin(nextCam);
          await this.onRefreshPublicData?.({ cameras: true });
          if (isCameraLowBattery(nextCam)) {
            showToast(
              `แจ้งเตือนแบตเตอรี่ใกล้หมด: ${nextCam.name} เหลือ ${nextCam.batteriesAvailable} ก้อน`,
              'warning',
            );
          }
        } catch (err) {
          showToast(formatFriendlyError(err, 'อัปเดตสต็อกไม่สำเร็จ'), 'error');
        }
      });
    });

    root.querySelector('#new-camera-btn')?.addEventListener('click', () => {
      this.editingCameraId = null;
      this.uploadedCamImage = null;
      this.uploadedToneImages = [];
      this.uploadedRealCameraImages = [];
      this.onStateChange();
    });

    root.querySelector('#cancel-edit-cam-btn')?.addEventListener('click', () => {
      this.editingCameraId = null;
      this.uploadedCamImage = null;
      this.uploadedToneImages = [];
      this.uploadedRealCameraImages = [];
      this.onStateChange();
    });

    root.querySelectorAll<HTMLElement>('[data-edit-cam]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.editCam || null;
        const cam = this.getCameras().find((c) => c.id === id);
        this.editingCameraId = id;
        const cleanImg = getCameraDisplayImage(cam);
        this.uploadedCamImage = cleanImg || null;
        this.uploadedToneImages = [...(cam?.toneImages || [])];
        this.uploadedRealCameraImages = [...(cam?.realCameraImages || [])];
        this.onStateChange();
      });
    });

    // Main camera photo upload
    root.querySelector('#admin-cam-image-file')?.addEventListener('change', async (e) => {
      const input = e.currentTarget as HTMLInputElement;
      const file = input.files?.[0];
      if (!file) return;
      try {
        this.uploadedCamImage = await compressImageToDataUrl(file, 560, 0.55, 110000);
        showToast('อัปโหลดรูปกล้องสำเร็จ', 'success');
        this.onStateChange();
      } catch (err) {
        showToast(formatFriendlyError(err, 'อัปโหลดรูปไม่สำเร็จ'), 'error');
      }
    });

    root.querySelector('#clear-cam-image-btn')?.addEventListener('click', () => {
      this.uploadedCamImage = '';
      this.onStateChange();
    });

    // Quick per-camera image upload directly from inventory cards
    root.querySelectorAll<HTMLInputElement>('[data-quick-cam-img]').forEach((input) => {
      input.addEventListener('change', async () => {
        const camId = input.dataset.quickCamImg;
        const file = input.files?.[0];
        if (!camId || !file) return;
        const cam = this.getCameras().find((c) => c.id === camId);
        if (!cam) return;
        try {
          const dataUrl = await compressImageToDataUrl(file, 560, 0.55, 110000);
          await saveCameraAdmin({
            ...cam,
            imageUrl: dataUrl,
          });
          if (this.editingCameraId === camId) {
            this.uploadedCamImage = dataUrl;
          }
          await this.onRefreshPublicData?.({ cameras: true });
          showToast(`อัปโหลดรูปเฉพาะรุ่น ${cam.name} เรียบร้อย`, 'success');
        } catch (err) {
          showToast(formatFriendlyError(err, 'อัปโหลดรูปไม่สำเร็จ'), 'error');
        } finally {
          input.value = '';
        }
      });
    });

    // Real physical camera photos directly on Inventory cards (up to 3 photos)
    root.querySelectorAll<HTMLInputElement>('[data-add-card-real-img]').forEach((input) => {
      input.addEventListener('change', async () => {
        const camId = input.dataset.addCardRealImg;
        const files = Array.from(input.files || []);
        if (!camId || files.length === 0 || this.realPhotoBusyCamIds.has(camId)) return;
        const cam = this.getCameras().find((c) => c.id === camId);
        if (!cam) return;
        const current = [...(cam.realCameraImages || [])];
        const remainingSlots = BLUEPRINT_LIMITS.realCameraImagesMaxCount - current.length;
        if (remainingSlots <= 0) {
          input.value = '';
          showToast('แนบรูปจริงตัวกล้องได้สูงสุด 3 รูปต่อรุ่น (ลบรูปเดิมก่อนเพิ่มใหม่)', 'warning');
          return;
        }
        this.realPhotoBusyCamIds.add(camId);
        this.onStateChange();
        try {
          const nextImages = [...current];
          for (const file of files.slice(0, remainingSlots)) {
            const compressed = await compressImageToDataUrl(file, 520, 0.50, 90000);
            nextImages.push(compressed);
          }
          const updated = await updateCameraRealPhotosAdmin(camId, nextImages);
          if (this.editingCameraId === camId) {
            this.uploadedRealCameraImages = [...(updated.realCameraImages || [])];
          }
          await this.onRefreshPublicData?.({ cameras: true });
          showToast(`อัปโหลดรูปจริงตัวกล้อง ${updated.name} แล้ว (ลูกค้าจะเห็นทันทีหลังจอง)`, 'success');
        } catch (err) {
          showToast(formatFriendlyError(err, 'อัปโหลดรูปจริงตัวกล้องไม่สำเร็จ'), 'error');
        } finally {
          input.value = '';
          this.realPhotoBusyCamIds.delete(camId);
          this.onStateChange();
        }
      });
    });

    root.querySelectorAll<HTMLElement>('[data-remove-card-real-img]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const camId = btn.dataset.removeCardRealImg;
        const imgIdx = Number(btn.dataset.imgIdx);
        if (!camId || Number.isNaN(imgIdx) || this.realPhotoBusyCamIds.has(camId)) return;
        const cam = this.getCameras().find((c) => c.id === camId);
        if (!cam) return;
        const nextImages = (cam.realCameraImages || []).filter((_, i) => i !== imgIdx);
        this.realPhotoBusyCamIds.add(camId);
        this.onStateChange();
        try {
          const updated = await updateCameraRealPhotosAdmin(camId, nextImages);
          if (this.editingCameraId === camId) {
            this.uploadedRealCameraImages = [...(updated.realCameraImages || [])];
          }
          await this.onRefreshPublicData?.({ cameras: true });
          showToast(`อัปเดตรูปจริงตัวกล้อง ${updated.name} แล้ว`, 'success');
        } catch (err) {
          showToast(formatFriendlyError(err, 'ลบรูปจริงตัวกล้องไม่สำเร็จ'), 'error');
        } finally {
          this.realPhotoBusyCamIds.delete(camId);
          this.onStateChange();
        }
      });
    });

    // Real physical camera photos in Add/Edit Camera Form
    root.querySelector('#admin-cam-real-files')?.addEventListener('change', async (e) => {
      const input = e.currentTarget as HTMLInputElement;
      const files = Array.from(input.files || []);
      if (files.length === 0) return;
      const remainingSlots = BLUEPRINT_LIMITS.realCameraImagesMaxCount - this.uploadedRealCameraImages.length;
      if (remainingSlots <= 0) {
        input.value = '';
        showToast('แนบรูปจริงตัวกล้องได้สูงสุด 3 รูปต่อรุ่น (ลบรูปเดิมก่อนเพิ่มใหม่)', 'warning');
        return;
      }
      try {
        for (const file of files.slice(0, remainingSlots)) {
          const dataUrl = await compressImageToDataUrl(file, 520, 0.50, 90000);
          this.uploadedRealCameraImages.push(dataUrl);
        }
        showToast('เพิ่มรูปจริงตัวกล้องเรียบร้อย (กดบันทึกกล้องเพื่อยืนยัน)', 'success');
        this.onStateChange();
      } catch (err) {
        showToast(formatFriendlyError(err, 'อัปโหลดรูปจริงตัวกล้องไม่สำเร็จ'), 'error');
      } finally {
        input.value = '';
      }
    });

    root.querySelectorAll<HTMLElement>('[data-remove-form-real-img]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.removeFormRealImg);
        if (!Number.isNaN(idx)) {
          this.uploadedRealCameraImages.splice(idx, 1);
          this.onStateChange();
        }
      });
    });

    // Tone sample photos upload (multiple up to 4)
    root.querySelector('#admin-cam-tone-files')?.addEventListener('change', async (e) => {
      const input = e.currentTarget as HTMLInputElement;
      const files = Array.from(input.files || []);
      if (files.length === 0) return;
      const remainingSlots = BLUEPRINT_LIMITS.toneImagesMaxCount - this.uploadedToneImages.length;
      if (remainingSlots <= 0) {
        showToast('อัปโหลดรูปตัวอย่างโทนได้สูงสุด 4 รูปต่อรุ่น (ลบของเดิมก่อนเพิ่มใหม่)', 'warning');
        return;
      }
      try {
        for (const file of files.slice(0, remainingSlots)) {
          const dataUrl = await compressImageToDataUrl(file, 560, 0.52, 100000);
          this.uploadedToneImages.push(dataUrl);
        }
        showToast('เพิ่มรูปตัวอย่างโทนภาพเรียบร้อย', 'success');
        this.onStateChange();
      } catch (err) {
        showToast(formatFriendlyError(err, 'อัปโหลดรูปโทนภาพไม่สำเร็จ'), 'error');
      }
    });

    root.querySelector('#admin-add-tone-url-btn')?.addEventListener('click', () => {
      const urlInput = root.querySelector('#admin-tone-url-input') as HTMLInputElement | null;
      const url = (urlInput?.value || '').trim();
      if (!url.startsWith('https://')) {
        showToast('กรุณากรอกลิงก์รูปที่ขึ้นต้นด้วย https://', 'warning');
        return;
      }
      if (this.uploadedToneImages.length >= BLUEPRINT_LIMITS.toneImagesMaxCount) {
        showToast('ใส่รูปโทนภาพได้สูงสุด 4 รูปต่อรุ่น', 'warning');
        return;
      }
      this.uploadedToneImages.push(url);
      this.onStateChange();
    });

    root.querySelectorAll<HTMLElement>('[data-remove-tone-img]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.removeToneImg);
        if (!Number.isNaN(idx)) {
          this.uploadedToneImages.splice(idx, 1);
          this.onStateChange();
        }
      });
    });

    root.querySelectorAll<HTMLElement>('[data-toggle-cam-active]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.toggleCamActive;
        if (!id || this.togglingCamIds.has(id)) return;
        this.togglingCamIds.add(id);
        this.onStateChange();
        try {
          const updated = await toggleCameraActiveAdmin(id);
          await this.onRefreshPublicData?.({ cameras: true });
          showToast(
            updated.isActive === false
              ? `ปิดรับคิวหน้าเว็บสำหรับ ${updated.name} แล้ว (หน้าร้านจะขึ้นปิดรับคิวชั่วคราว)`
              : `เปิดรับคิวหน้าเว็บสำหรับ ${updated.name} แล้ว`,
            updated.isActive === false ? 'warning' : 'success',
          );
        } catch (err) {
          showToast(formatFriendlyError(err, 'เปลี่ยนสถานะรับคิวไม่สำเร็จ'), 'error');
        } finally {
          this.togglingCamIds.delete(id);
          this.onStateChange();
        }
      });
    });

    root.querySelectorAll<HTMLElement>('[data-save-blemish]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.saveBlemish;
        if (!id) return;
        const input = root.querySelector<HTMLInputElement>(`[data-blemish-input="${id}"]`);
        const note = input?.value || '';
        try {
          const updated = await updateCameraBlemishAdmin(id, note);
          await this.onRefreshPublicData?.({ cameras: true });
          showToast(
            updated.blemishNote
              ? `บันทึกตำหนิของ ${updated.name} แล้ว (แสดงตัวหนังสือเข้มหน้าเว็บ)`
              : `ล้างข้อความตำหนิของ ${updated.name} แล้ว`,
            'success',
          );
        } catch (err) {
          showToast(formatFriendlyError(err, 'บันทึกตำหนิกล้องไม่สำเร็จ'), 'error');
        }
      });
    });

    root.querySelectorAll<HTMLElement>('[data-delete-cam]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.deleteCam;
        if (!id || this.deletingCamIds.has(id)) return;
        this.deletingCamIds.add(id);
        this.onStateChange();
        try {
          await deleteCameraAdmin(id);
          if (this.editingCameraId === id) {
            this.editingCameraId = null;
            this.uploadedCamImage = null;
            this.uploadedToneImages = [];
            this.uploadedRealCameraImages = [];
          }
          await this.onRefreshPublicData?.({ cameras: true });
          showToast('ลบกล้องออกจากระบบถาวรแล้ว', 'success');
        } catch (err) {
          showToast(formatFriendlyError(err, 'ลบกล้องไม่สำเร็จ'), 'error');
        } finally {
          this.deletingCamIds.delete(id);
          this.onStateChange();
        }
      });
    });

    root.querySelector('#clear-all-cam-images-btn')?.addEventListener('click', async () => {
      try {
        await clearAllCameraImagesAdmin();
        this.uploadedCamImage = '';
        this.uploadedToneImages = [];
        await this.onRefreshPublicData?.({ cameras: true });
        showToast('ล้างรูปกล้องทั้งหมดเป็นกรอบเปล่าแล้ว พร้อมอัปโหลดรูปใหม่ในหน้าแอดมิน', 'success');
        this.onStateChange();
      } catch (err) {
        showToast(formatFriendlyError(err, 'ล้างรูปกล้องไม่สำเร็จ'), 'error');
      }
    });

    root.querySelector('#sync-poster-catalog-btn')?.addEventListener('click', async () => {
      try {
        await syncPosterCatalogAdmin();
        await this.onRefreshPublicData?.({ cameras: true });
        showToast('ซิงก์กล้องทั้งหมด (13 รุ่นแยกแพ็กคู่ครบทุกตัว) และตารางราคาเรียบร้อยแล้ว', 'success');
      } catch (err) {
        showToast(formatFriendlyError(err, 'ซิงก์รายการกล้องไม่สำเร็จ'), 'error');
      }
    });

    root.querySelectorAll<HTMLElement>('[data-preset-rate]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const preset = btn.dataset.presetRate;
        const form = root.querySelector('#admin-camera-form') as HTMLFormElement | null;
        if (!form) return;
        const isIxy430f = preset === 'ixy430f';
        const hPkgs = isIxy430f ? IXY_HOURLY_PACKAGES : IXUS_HOURLY_PACKAGES;
        const dPkgs = isIxy430f ? IXY430F_DAILY_PACKAGES : STANDARD_DAILY_PACKAGES;
        const setInput = (name: string, val: number) => {
          const el = form.querySelector<HTMLInputElement>(`[name="${name}"]`);
          if (el) el.value = String(val);
        };
        setInput('hourlyRate', hPkgs['3']);
        setInput('dailyRate', dPkgs['1']);
        setInput('depositAmount', isIxy430f ? 1500 : 1000);
        for (const h of [3, 4, 5, 6, 7]) setInput(`pkg_h_${h}`, hPkgs[String(h)]);
        for (const d of DAILY_PACKAGE_DURATIONS) setInput(`pkg_d_${d}`, dPkgs[String(d)]);
        showToast(
          isIxy430f ? 'เติมเรทราคา Canon IXY 430F ให้แล้ว' : 'เติมเรทราคา IXUS มาตรฐานให้แล้ว',
          'pink',
        );
      });
    });

    root.querySelector('#admin-camera-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget as HTMLFormElement);
      const rawId = String(fd.get('id') || '').trim();
      const name = String(fd.get('name') || '').trim();
      const id =
        rawId ||
        `cam_${name.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 24)}_${Date.now().toString(36)}`;
      const customImageUrl = String(fd.get('customImageUrl') || '').trim();
      const existingCam = rawId ? this.getCameras().find((c) => c.id === rawId) : null;
      const fallbackExistingImg =
        this.uploadedCamImage !== null
          ? this.uploadedCamImage
          : getCameraDisplayImage(existingCam);
      const finalImage = customImageUrl.startsWith('https://')
        ? customImageUrl
        : fallbackExistingImg;

      const hourlyPackages: Record<string, number> = {};
      for (const h of [3, 4, 5, 6, 7]) {
        const val = Number(fd.get(`pkg_h_${h}`) || 0);
        if (val > 0) hourlyPackages[String(h)] = val;
      }
      const dailyPackages: Record<string, number> = {};
      for (const d of DAILY_PACKAGE_DURATIONS) {
        const val = Number(fd.get(`pkg_d_${d}`) || 0);
        if (val > 0) dailyPackages[String(d)] = val;
      }

      const cam: CameraItem = {
        id,
        name,
        brand: String(fd.get('brand') || 'Canon'),
        category: String(fd.get('category') || 'Compact Vlog') as CameraCategory,
        description: String(fd.get('description') || ''),
        specs: String(fd.get('specs') || ''),
        toneNote: String(fd.get('toneNote') || ''),
        blemishNote: String(fd.get('blemishNote') || ''),
        toneImages: [...this.uploadedToneImages],
        realCameraImages: [...this.uploadedRealCameraImages],
        imageUrl: finalImage,
        hourlyRate: Number(fd.get('hourlyRate') || hourlyPackages['3'] || 100),
        dailyRate: Number(fd.get('dailyRate') || dailyPackages['1'] || 270),
        hourlyPackages,
        dailyPackages,
        depositAmount: Number(fd.get('depositAmount') || 1000),
        totalUnits: Number(fd.get('totalUnits') || 1),
        availableUnits: Number(fd.get('availableUnits') || 1),
        batteriesTotal: Number(fd.get('batteriesTotal') || 2),
        batteriesAvailable: Number(fd.get('batteriesAvailable') || 2),
        lowBatteryThreshold: Number(fd.get('lowBatteryThreshold') || 1),
        isActive: existingCam ? existingCam.isActive : true,
      };
      try {
        await saveCameraAdmin(cam);
        this.editingCameraId = null;
        this.uploadedCamImage = null;
        this.uploadedToneImages = [];
        this.uploadedRealCameraImages = [];
        await this.onRefreshPublicData?.({ cameras: true });
        showToast('บันทึกข้อมูลกล้อง รูปตัวกล้อง รูปจริง และโทนภาพเข้าสู่คลังเรียบร้อย', 'success');
        this.onStateChange();
      } catch (err) {
        showToast(formatFriendlyError(err, 'บันทึกข้อมูลกล้องไม่สำเร็จ'), 'error');
      }
    });

    // Returning customer upsert & search
    root.querySelector('#admin-reset-member-form-btn')?.addEventListener('click', () => {
      this.editingMemberUid = null;
      this.memberFormDraft = {
        displayName: '',
        phone: '',
        socialHandle: '',
        totalOrders: 1,
        points: 1,
        stamps: 1,
      };
      this.onStateChange();
    });

    root.querySelectorAll<HTMLElement>('[data-prefill-member]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const uid = btn.dataset.prefillMember;
        const member = this.members.find((m) => m.uid === uid);
        if (!member) return;
        this.editingMemberUid = member.uid;
        this.memberFormDraft = {
          displayName: member.displayName,
          phone: member.phone || '',
          socialHandle: member.socialHandle || '',
          totalOrders: member.totalOrders ?? 0,
          points: member.points ?? 0,
          stamps: member.stamps ?? 0,
        };
        this.onStateChange();
        window.scrollTo({ top: 0, behavior: 'smooth' });
      });
    });

    root.querySelector('#admin-member-search-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget as HTMLFormElement);
      this.memberSearchQuery = String(fd.get('memberQuery') || '').trim();
      this.onStateChange();
    });

    root.querySelector('#admin-clear-member-search-btn')?.addEventListener('click', () => {
      this.memberSearchQuery = '';
      this.onStateChange();
    });

    root.querySelector('#admin-upsert-member-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (this.memberSaveBusy) return;
      const fd = new FormData(e.currentTarget as HTMLFormElement);
      const draft = {
        displayName: String(fd.get('displayName') || '').trim(),
        phone: String(fd.get('phone') || '').trim(),
        socialHandle: String(fd.get('socialHandle') || '').trim(),
        totalOrders: Math.max(0, Math.round(Number(fd.get('totalOrders') ?? 1))),
        points: Math.max(0, Math.round(Number(fd.get('points') ?? 0))),
        stamps: Math.max(0, Math.min(20, Math.round(Number(fd.get('stamps') ?? 0)))),
      };
      this.memberFormDraft = draft;
      this.memberSaveBusy = true;
      this.onStateChange();
      try {
        const tier: MemberTier =
          draft.points >= 20 ? 'Black Studio' : draft.points >= 5 ? 'Pink VIP' : 'Bunny Member';
        const saved = await upsertReturningCustomerAdmin({
          displayName: draft.displayName,
          phone: draft.phone,
          socialHandle: draft.socialHandle,
          stamps: draft.stamps,
          points: draft.points,
          tier,
        });
        const existsIdx = this.members.findIndex((m) => m.uid === saved.uid);
        if (existsIdx >= 0) {
          this.members = this.members.map((m, idx) => (idx === existsIdx ? saved : m));
        } else {
          this.members = [saved, ...this.members];
        }
        this.editingMemberUid = null;
        this.memberFormDraft = {
          displayName: '',
          phone: '',
          socialHandle: '',
          totalOrders: 1,
          points: 1,
          stamps: 1,
        };
        showToast(
          `บันทึกข้อมูล "${saved.displayName}" (${saved.points} แต้ม · ${saved.totalOrders} ครั้ง) เรียบร้อยแล้ว! ลูกค้ากรอกเบอร์หน้าเว็บเพื่อดูแต้มได้ทันที`,
          'success',
        );
      } catch (err) {
        showToast(formatFriendlyError(err, 'บันทึกข้อมูลลูกค้าไม่สำเร็จ'), 'error');
      } finally {
        this.memberSaveBusy = false;
        this.onStateChange();
      }
    });

    // Member points & stamp adjustment
    root.querySelectorAll<HTMLElement>('[data-member-pts]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const uid = btn.dataset.memberPts;
        const delta = Number(btn.dataset.delta || 0);
        const member = this.members.find((m) => m.uid === uid);
        if (!member) return;
        try {
          await adjustMemberPointsAdmin(member.uid, delta);
          const nextPts = Math.max(0, member.points + delta);
          const nextTier: MemberTier =
            nextPts >= 20 ? 'Black Studio' : nextPts >= 5 ? 'Pink VIP' : 'Bunny Member';
          this.members = this.members.map((m) =>
            m.uid === uid ? { ...m, points: nextPts, tier: nextTier } : m,
          );
          showToast(`ปรับแต้มสมาชิก ${member.displayName} (${delta > 0 ? `+${delta}` : delta}) สำเร็จ`, 'success');
          this.onStateChange();
        } catch (err) {
          showToast(formatFriendlyError(err, 'ปรับแต้มไม่สำเร็จ'), 'error');
        }
      });
    });

    root.querySelectorAll<HTMLElement>('[data-member-stamp]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const uid = btn.dataset.memberStamp;
        const delta = Number(btn.dataset.delta || 0);
        const member = this.members.find((m) => m.uid === uid);
        if (!member) return;
        const nextStamps = Math.max(0, Math.min(20, (member.stamps ?? 0) + delta));
        const actualDelta = nextStamps - (member.stamps ?? 0);
        try {
          await adjustMemberStampsAdmin(member.uid, actualDelta);
          this.members = this.members.map((m) =>
            m.uid === uid ? { ...m, stamps: nextStamps } : m,
          );
          showToast(`อัปเดตแสตมป์ของ ${member.displayName} เป็น ${nextStamps} ดวงแล้ว`, 'success');
          this.onStateChange();
        } catch (err) {
          showToast(formatFriendlyError(err, 'ปรับแสตมป์ไม่สำเร็จ'), 'error');
        }
      });
    });

    // Member KYC Archive Viewer / Manager
    root.querySelectorAll<HTMLElement>('[data-open-member-kyc]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const uid = btn.dataset.openMemberKyc;
        const member = this.members.find((m) => m.uid === uid);
        if (!member) return;
        this.kycModalMember = member;
        this.kycModalRecord = null;
        this.kycDraftIdCard = '';
        this.kycDraftSelfie = '';
        this.kycModalConfirmDelete = false;
        this.kycModalBusy = false;
        const lookupKey = member.phoneHash || member.phone;
        if (lookupKey) {
          this.kycModalLoading = true;
          const targetUid = member.uid;
          void fetchMemberKycAdmin(lookupKey)
            .then((rec) => {
              if (this.kycModalMember?.uid !== targetUid) return;
              this.kycModalRecord = rec;
            })
            .catch((err) => {
              if (this.kycModalMember?.uid !== targetUid) return;
              showToast(formatFriendlyError(err, 'โหลดรูปบัตรประชาชนไม่สำเร็จ'), 'error');
            })
            .finally(() => {
              if (this.kycModalMember?.uid !== targetUid) return;
              this.kycModalLoading = false;
              this.onStateChange();
            });
        } else {
          this.kycModalLoading = false;
        }
        this.onStateChange();
      });
    });

    root.querySelector('#close-member-kyc-modal-btn')?.addEventListener('click', () => {
      this.kycModalMember = null;
      this.kycModalRecord = null;
      this.kycModalLoading = false;
      this.kycModalBusy = false;
      this.kycModalConfirmDelete = false;
      this.kycDraftIdCard = '';
      this.kycDraftSelfie = '';
      this.onStateChange();
    });

    root.querySelectorAll<HTMLInputElement>('[data-upload-member-kyc]').forEach((input) => {
      input.addEventListener('change', async () => {
        const file = input.files?.[0];
        if (!file) return;
        const kind = input.dataset.uploadMemberKyc;
        try {
          const compressed = await compressImageToDataUrl(file, 900, 0.72);
          if (kind === 'idCard') {
            this.kycDraftIdCard = compressed;
          } else if (kind === 'selfie') {
            this.kycDraftSelfie = compressed;
          }
          this.onStateChange();
        } catch (err) {
          showToast(formatFriendlyError(err, 'ย่อรูปบัตรไม่สำเร็จ กรุณาลองรูปอื่น'), 'error');
        }
      });
    });

    root.querySelector('#save-member-kyc-btn')?.addEventListener('click', async () => {
      const m = this.kycModalMember;
      if (!m || this.kycModalBusy) return;
      const nextIdCard = this.kycDraftIdCard || this.kycModalRecord?.idCardImage || '';
      const nextSelfie = this.kycDraftSelfie || this.kycModalRecord?.selfieWithIdImage || '';
      if (!nextIdCard || !nextSelfie) {
        showToast('กรุณาอัปโหลดให้ครบทั้งรูปบัตรประชาชนและรูปคู่บัตรประชาชน', 'error');
        return;
      }
      if (!m.phone || m.phone.replace(/\D/g, '').length < BLUEPRINT_LIMITS.phoneMin) {
        showToast('สมาชิกคนนี้ยังไม่มีเบอร์โทรศัพท์ กรุณากดแก้ไขเพื่อใส่เบอร์โทรก่อนบันทึกบัตร', 'error');
        return;
      }
      this.kycModalBusy = true;
      this.onStateChange();
      try {
        const result = await saveMemberKycAdmin({
          phone: m.phone,
          customerName: m.displayName,
          socialHandle: m.socialHandle,
          idCardImage: nextIdCard,
          selfieWithIdImage: nextSelfie,
          memberUid: m.uid,
        });
        this.members = this.members.map((item) =>
          item.uid === m.uid || item.uid === result.member.uid ? result.member : item,
        );
        this.kycModalMember = result.member;
        this.kycModalRecord = {
          id: result.phoneHash,
          phoneHash: result.phoneHash,
          phone: m.phone,
          customerName: m.displayName,
          socialHandle: m.socialHandle || '',
          facebookHandle: '',
          idCardImage: nextIdCard,
          selfieWithIdImage: nextSelfie,
          verifiedAtIso: result.verifiedAtIso,
          updatedAt: result.verifiedAtIso,
        };
        this.kycDraftIdCard = '';
        this.kycDraftSelfie = '';
        showToast(`บันทึกรูปบัตรของคุณ ${m.displayName} เข้าคลังเรียบร้อยแล้ว`, 'success');
      } catch (err) {
        showToast(formatFriendlyError(err, 'บันทึกรูปบัตรไม่สำเร็จ'), 'error');
      } finally {
        this.kycModalBusy = false;
        this.onStateChange();
      }
    });

    root.querySelector('#ask-delete-member-kyc-btn')?.addEventListener('click', () => {
      this.kycModalConfirmDelete = true;
      this.onStateChange();
    });

    root.querySelector('#cancel-delete-member-kyc-btn')?.addEventListener('click', () => {
      this.kycModalConfirmDelete = false;
      this.onStateChange();
    });

    root.querySelector('#confirm-delete-member-kyc-btn')?.addEventListener('click', async () => {
      const m = this.kycModalMember;
      if (!m || this.kycModalBusy) return;
      const target = this.kycModalRecord?.phoneHash || m.phoneHash || m.phone;
      if (!target) {
        showToast('ไม่พบข้อมูลเบอร์โทรสำหรับลบรูปบัตร', 'error');
        return;
      }
      this.kycModalBusy = true;
      this.onStateChange();
      try {
        await deleteMemberKycAdmin(target, m.uid);
        this.members = this.members.map((item) =>
          item.uid === m.uid ? { ...item, kycVerified: false, kycUpdatedAt: '' } : item,
        );
        this.kycModalMember = { ...m, kycVerified: false, kycUpdatedAt: '' };
        this.kycModalRecord = null;
        this.kycModalConfirmDelete = false;
        this.kycDraftIdCard = '';
        this.kycDraftSelfie = '';
        showToast(`ลบรูปบัตรประชาชนของคุณ ${m.displayName} เรียบร้อยแล้ว`, 'success');
      } catch (err) {
        showToast(formatFriendlyError(err, 'ลบรูปบัตรไม่สำเร็จ'), 'error');
      } finally {
        this.kycModalBusy = false;
        this.onStateChange();
      }
    });

    // Quick fill birthday % promo
    root.querySelector('#quick-fill-bday-promo-btn')?.addEventListener('click', () => {
      const form = root.querySelector('#admin-add-promo-form') as HTMLFormElement | null;
      if (!form) return;
      const codeInput = form.querySelector<HTMLInputElement>('[name="code"]');
      const typeSelect = form.querySelector<HTMLSelectElement>('[name="discountType"]');
      const amountInput = form.querySelector<HTMLInputElement>('[name="discountAmount"]');
      const labelInput = form.querySelector<HTMLInputElement>('[name="label"]');
      const lineId = this.getSettings().lineId || '@960njzha';
      if (codeInput) codeInput.value = 'BDAY15';
      if (typeSelect) typeSelect.value = 'percent';
      if (amountInput) amountInput.value = '15';
      if (labelInput) labelInput.value = `โปรวันเกิด ลด 15% (ติดต่อ LINE ${lineId})`;
      showToast('เติมตัวอย่างโปรวันเกิด (%) ให้แล้ว กด "+ เพิ่มโค้ดโปร" เพื่อบันทึก', 'pink');
    });

    // Promo code manager
    root.querySelector('#admin-add-promo-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget as HTMLFormElement);
      const code = String(fd.get('code') || '').trim().toUpperCase();
      const discountType = (String(fd.get('discountType') || 'percent') === 'fixed'
        ? 'fixed'
        : 'percent') as PromoDiscountType;
      const discountAmount = Number(fd.get('discountAmount') || 10);
      const label = String(fd.get('label') || '').trim();
      if (!code || code.length < 2) {
        showToast('กรุณากรอกรหัสโค้ดอย่างน้อย 2 ตัวอักษร', 'warning');
        return;
      }
      if (discountType === 'percent' && (discountAmount <= 0 || discountAmount > 100)) {
        showToast('ส่วนลดเปอร์เซ็นต์ต้องอยู่ระหว่าง 1% - 100%', 'warning');
        return;
      }
      const id = `promo_${code.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;
      try {
        await savePromoAdmin({
          id,
          code,
          discountType,
          discountAmount,
          label: label || (discountType === 'percent' ? `ลด ${discountAmount}%` : `ลด ฿${discountAmount}`),
          isActive: true,
        });
        await this.onRefreshPublicData?.({ promos: true });
        showToast(`เพิ่มโค้ด ${code} (${discountType === 'percent' ? `${discountAmount}%` : `฿${discountAmount}`}) เรียบร้อย`, 'success');
        (e.currentTarget as HTMLFormElement).reset();
      } catch (err) {
        showToast(formatFriendlyError(err, 'เพิ่มโค้ดไม่สำเร็จ'), 'error');
      }
    });

    root.querySelector('#disable-all-promos-btn')?.addEventListener('click', async () => {
      try {
        const count = await disableAllPromosAdmin();
        await this.onRefreshPublicData?.({ promos: true });
        showToast(
          count > 0 ? `ปิดใช้งานโค้ดส่วนลดทั้งหมด ${count} โค้ดแล้ว` : 'ไม่มีโค้ดที่เปิดใช้งานอยู่',
          'success',
        );
      } catch (err) {
        showToast(formatFriendlyError(err, 'ปิดโค้ดทั้งหมดไม่สำเร็จ'), 'error');
      }
    });

    root.querySelectorAll<HTMLElement>('[data-toggle-promo]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.togglePromo;
        const promo = this.getPromos().find((p) => p.id === id);
        if (!promo) return;
        try {
          await savePromoAdmin({ ...promo, isActive: !promo.isActive });
          await this.onRefreshPublicData?.({ promos: true });
          showToast(`${promo.code}: ${!promo.isActive ? 'เปิดใช้งานแล้ว' : 'ปิดใช้งานชั่วคราว'}`, 'success');
        } catch (err) {
          showToast(formatFriendlyError(err, 'อัปเดตสถานะโค้ดไม่สำเร็จ'), 'error');
        }
      });
    });

    root.querySelectorAll<HTMLElement>('[data-delete-promo]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.deletePromo;
        if (!id) return;
        try {
          await deletePromoAdmin(id);
          await this.onRefreshPublicData?.({ promos: true });
          showToast('ลบโค้ดส่วนลดแล้ว', 'success');
        } catch (err) {
          showToast(formatFriendlyError(err, 'ลบโค้ดไม่สำเร็จ'), 'error');
        }
      });
    });

    // Export CSV (no owner report submission)

    root.querySelector('#export-orders-csv-btn')?.addEventListener('click', () => {
      const headers = ['OrderID', 'Date', 'Customer', 'Phone', 'GuardianPhone', 'IG', 'Facebook', 'Address', 'Camera', 'Type', 'Duration', 'ExtraBatteries', 'Reflex', 'ReflexFeeTHB', 'ReturningDiscountTHB', 'Handoff', 'ShippingTHB', 'DeliveryStatus', 'Courier', 'TrackingNumber', 'GrabTrackingUrl', 'Promo', 'NetRentalTHB', 'TotalPaidTHB', 'DepositTHB', 'DepositStatus', 'PickupPhoto', 'ReturnPhoto', 'Status'];
      const rows = this.orders.map((o) => {
        const dep = getDepositStatusMeta(o);
        return [
          o.id,
          o.dateKey,
          `"${o.customerName.replace(/"/g, '""')}"`,
          o.phone,
          o.guardianPhone || '',
          `"${(o.socialHandle || '').replace(/"/g, '""')}"`,
          `"${(o.facebookHandle || '').replace(/"/g, '""')}"`,
          `"${(o.customerAddress || '').replace(/"/g, '""')}"`,
          `"${o.cameraName.replace(/"/g, '""')}"`,
          o.rentalType,
          o.durationCount,
          o.extraBatteries || 0,
          o.rentReflex ? 'YES' : 'NO',
          o.reflexFee || 0,
          o.returningDiscountAmount || 0,
          o.handoffMethod || 'pending',
          o.shippingFee || 0,
          o.deliveryStatus || 'preparing',
          `"${(o.courierName || '').replace(/"/g, '""')}"`,
          `"${(o.trackingNumber || '').replace(/"/g, '""')}"`,
          `"${(o.grabTrackingUrl || '').replace(/"/g, '""')}"`,
          o.usedFreeSixth ? 'FREE_6TH' : o.promoCode || '',
          getBookingNetRentalPrice(o),
          o.totalPrice,
          dep.depositAmount,
          o.depositStatus || (dep.isPaid ? 'paid_held' : 'pending_verify'),
          dep.hasPickupPhoto ? 'YES' : 'NO',
          dep.hasReturnPhoto ? 'YES' : 'NO',
          o.status,
        ].join(',');
      });
      const csv = '\uFEFF' + [headers.join(','), ...rows].join('\n');
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `thebunny-cammy-orders-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      URL.revokeObjectURL(url);
      showToast('ดาวน์โหลดไฟล์ CSV ยอดขายเรียบร้อย', 'success');
    });

    // Full JSON Backup Export & Restore Import
    root.querySelector('#export-full-backup-btn')?.addEventListener('click', () => {
      try {
        const bundle = exportBackupAdmin();
        const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `thebunny-cammy-full-backup-${new Date().toISOString().slice(0, 10)}.json`;
        a.click();
        URL.revokeObjectURL(url);
        showToast(
          `สำรองข้อมูลทั้งหมดเรียบร้อย (กล้อง ${bundle.data.cameras.length} · คิว ${bundle.data.slots.length} · ออเดอร์ ${bundle.data.orders.length})`,
          'success',
        );
      } catch (err) {
        showToast(formatFriendlyError(err, 'สำรองข้อมูลไม่สำเร็จ'), 'error');
      }
    });

    root.querySelector('#import-full-backup-input')?.addEventListener('change', async (e) => {
      const input = e.currentTarget as HTMLInputElement;
      const file = input.files?.[0];
      if (!file) return;
      try {
        const raw = await file.text();
        const result = importBackupAdmin(raw);
        await this.onRefreshPublicData?.({
          cameras: true,
          availability: true,
          settings: true,
          promos: true,
        });
        await Promise.all([this.loadBookingsPage(true), this.loadMembersPage(true)]);
        showToast(
          `กู้คืนข้อมูลสำเร็จ! กล้อง ${result.camerasCount} · คิว ${result.slotsCount} · ออเดอร์ ${result.ordersCount} · สมาชิก ${result.membersCount}`,
          'success',
        );
      } catch (err) {
        showToast(formatFriendlyError(err, 'ไฟล์สำรองข้อมูลไม่ถูกต้องหรือเสียหาย'), 'error');
      } finally {
        input.value = '';
      }
    });

    // QR Code File Upload in Settings (High-res crisp compression for easy scanning)
    root.querySelector('#admin-qr-file-input')?.addEventListener('change', async (e) => {
      const file = (e.currentTarget as HTMLInputElement).files?.[0];
      if (!file) return;
      try {
        this.uploadedQrImage = await compressImageToDataUrl(file, 960, 0.78, 160000);
        showToast('อัปโหลดรูป QR เรียบร้อย กด "บันทึกการตั้งค่าร้านทันที" เพื่อยืนยัน', 'success');
        this.onStateChange();
      } catch (err) {
        showToast(formatFriendlyError(err, 'อัปโหลดรูป QR ไม่สำเร็จ'), 'error');
      }
    });

    root.querySelector('#clear-qr-image-btn')?.addEventListener('click', () => {
      this.uploadedQrImage = '';
      this.onStateChange();
    });

    // Store Group Camera Photo Upload in Settings
    root.querySelector('#admin-store-group-file-input')?.addEventListener('change', async (e) => {
      const file = (e.currentTarget as HTMLInputElement).files?.[0];
      if (!file) return;
      try {
        this.uploadedStoreGroupImage = await compressImageToDataUrl(file, 720, 0.62, 130000);
        showToast('อัปโหลดรูปกล้องรวมของร้านเรียบร้อย กด "บันทึกการตั้งค่าร้านทันที" เพื่อยืนยัน', 'success');
        this.onStateChange();
      } catch (err) {
        showToast(formatFriendlyError(err, 'อัปโหลดรูปกล้องรวมไม่สำเร็จ'), 'error');
      }
    });

    root.querySelector('#clear-store-group-image-btn')?.addEventListener('click', () => {
      this.uploadedStoreGroupImage = '';
      this.onStateChange();
    });

    // Reflex File Upload in Settings
    root.querySelector('#admin-reflex-file-input')?.addEventListener('change', async (e) => {
      const file = (e.currentTarget as HTMLInputElement).files?.[0];
      if (!file) return;
      try {
        this.uploadedReflexImage = await compressImageToDataUrl(file, 560, 0.56, 110000);
        showToast('อัปโหลดรูป Reflex เรียบร้อย กด "บันทึกการตั้งค่าร้านทันที" เพื่อยืนยัน', 'success');
        this.onStateChange();
      } catch (err) {
        showToast(formatFriendlyError(err, 'อัปโหลดรูป Reflex ไม่สำเร็จ'), 'error');
      }
    });

    root.querySelector('#clear-reflex-image-btn')?.addEventListener('click', () => {
      this.uploadedReflexImage = '';
      this.onStateChange();
    });

    // Store Pickup Map File Upload in Settings
    root.querySelector('#admin-pickup-map-file-input')?.addEventListener('change', async (e) => {
      const file = (e.currentTarget as HTMLInputElement).files?.[0];
      if (!file) return;
      try {
        this.uploadedPickupMapImage = await compressImageToDataUrl(file, 960, 0.72, 165000);
        showToast('อัปโหลดรูปแมพร้านเรียบร้อย กด "บันทึกการตั้งค่าร้านทันที" เพื่อยืนยัน', 'success');
        this.onStateChange();
      } catch (err) {
        showToast(formatFriendlyError(err, 'อัปโหลดรูปแมพร้านไม่สำเร็จ'), 'error');
      }
    });

    root.querySelector('#clear-pickup-map-btn')?.addEventListener('click', () => {
      this.uploadedPickupMapImage = '';
      this.onStateChange();
    });

    root.querySelector('#store-settings-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget as HTMLFormElement);
      const typedQr = String(fd.get('qrImageUrl') || '').trim();
      const finalQr =
        typedQr.startsWith('https://')
          ? typedQr
          : this.uploadedQrImage !== null
            ? this.uploadedQrImage
            : this.getSettings().qrImageUrl || '';
      const typedReflex = String(fd.get('reflexImageUrl') || '').trim();
      const finalReflex =
        typedReflex.startsWith('https://')
          ? typedReflex
          : this.uploadedReflexImage !== null
            ? this.uploadedReflexImage
            : this.getSettings().reflexImageUrl || '';
      const typedStoreGroup = String(fd.get('storeGroupImageUrl') || '').trim();
      const finalStoreGroup =
        typedStoreGroup.startsWith('https://')
          ? typedStoreGroup
          : this.uploadedStoreGroupImage !== null
            ? this.uploadedStoreGroupImage
            : this.getSettings().storeGroupImageUrl || '';
      const typedPickupMap = String(fd.get('pickupMapImageUrl') || '').trim();
      const finalPickupMap =
        typedPickupMap.startsWith('https://')
          ? typedPickupMap
          : this.uploadedPickupMapImage !== null
            ? this.uploadedPickupMapImage
            : this.getSettings().pickupMapImageUrl || '';
      try {
        await saveStoreSettingsAdmin({
          shopName: String(fd.get('shopName') || 'thebunny cammy'),
          lineId: String(fd.get('lineId') || '@960njzha'),
          igHandle: String(fd.get('igHandle') || '@thebunny.cammy'),
          bankName: String(fd.get('bankName') || 'พร้อมเพย์ / โอนบัญชีร้าน'),
          promptPayId: String(fd.get('promptPayId') || ''),
          promptPayName: String(fd.get('promptPayName') || ''),
          qrImageUrl: finalQr,
          reflexImageUrl: finalReflex,
          storeGroupImageUrl: finalStoreGroup,
          pickupMapImageUrl: finalPickupMap,
          pickupLocation: String(fd.get('pickupLocation') || ''),
          pickupAddress: String(fd.get('pickupAddress') || ''),
          mapUrl: String(fd.get('mapUrl') || ''),
          blueprintNote: String(fd.get('blueprintNote') || ''),
          rulesText: String(fd.get('rulesText') || ''),
          openHours: String(fd.get('openHours') || ''),
          dailyPointsEarned: Number(fd.get('dailyPointsEarned') ?? 1),
          pointValueThb: Number(fd.get('pointValueThb') ?? 270),
          stampsForFreeRental: Number(fd.get('stampsForFreeRental') ?? 5),
          provincialShippingFee: Number(fd.get('provincialShippingFee') ?? 85),
          bookingDepositAmount: Number(fd.get('bookingDepositAmount') ?? 100),
        });
        this.uploadedQrImage = null;
        this.uploadedReflexImage = null;
        this.uploadedStoreGroupImage = null;
        this.uploadedPickupMapImage = null;
        await this.onRefreshPublicData?.({ settings: true });
        showToast('บันทึกการตั้งค่าร้าน รูปแมพร้าน รูปกล้องรวม รูป Reflex และระบบแต้มเรียบร้อย', 'success');
      } catch (err) {
        showToast(formatFriendlyError(err, 'บันทึกตั้งค่าไม่สำเร็จ'), 'error');
      }
    });

    root.querySelector('#copy-store-config-btn')?.addEventListener('click', async () => {
      const snapshot = {
        settings: this.getSettings(),
        promos: this.getPromos(),
        cameras: this.getCameras(),
      };
      await navigator.clipboard.writeText(JSON.stringify(snapshot, null, 2));
      showToast('คัดลอกข้อมูลตั้งค่าร้าน (JSON) สำหรับวางใน src/storeConfig.ts แล้ว', 'success');
    });

    root.querySelector('#download-store-backup-btn')?.addEventListener('click', () => {
      const snapshot = {
        exportedAt: new Date().toISOString(),
        settings: this.getSettings(),
        promos: this.getPromos(),
        cameras: this.getCameras(),
      };
      const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `thebunny-cammy-config-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      showToast('ดาวน์โหลดไฟล์สำรองการตั้งค่าร้านเรียบร้อย', 'success');
    });

    root.querySelector('#change-admin-pin-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget as HTMLFormElement);
      const newPin = String(fd.get('newPin') || '').trim();
      if (newPin.length < 4) {
        showToast('PIN ต้องมีอย่างน้อย 4 หลัก', 'error');
        return;
      }
      try {
        await setAdminPin(newPin);
        showToast('เปลี่ยนรหัส Admin PIN สำเร็จ', 'success');
        (e.currentTarget as HTMLFormElement).reset();
      } catch (err) {
        showToast(formatFriendlyError(err, 'เปลี่ยนรหัสไม่สำเร็จ'), 'error');
      }
    });

    // --- Gmail Workspace Controls ---
    const loadGmailInbox = async (queryText = this.gmailSearchQuery) => {
      if (!getGmailAccessToken()) return;
      this.gmailLoading = true;
      this.onStateChange();
      try {
        const msgs = await listGmailMessages(queryText, 12);
        this.gmailMessages = msgs;
        if (!this.selectedGmailId || !msgs.some((m) => m.id === this.selectedGmailId)) {
          this.selectedGmailId = msgs[0]?.id || null;
        }
      } catch (err) {
        showToast(formatFriendlyError(err, 'โหลดข้อมูล Gmail ไม่สำเร็จ'), 'error');
        if (!getGmailAccessToken()) {
          this.gmailNeedsAuth = true;
        }
      } finally {
        this.gmailLoading = false;
        this.onStateChange();
      }
    };

    root.querySelector('#gmail-google-signin-btn')?.addEventListener('click', async () => {
      if (this.gmailConnecting) return;
      this.gmailConnecting = true;
      this.onStateChange();
      try {
        await signInWithGoogleForGmail();
        this.gmailNeedsAuth = false;
        showToast('เชื่อมต่อบัญชี Google สำหรับ Gmail สำเร็จ', 'success');
        await loadGmailInbox();
      } catch (err) {
        showToast(formatFriendlyError(err, 'เชื่อมต่อ Gmail ไม่สำเร็จ'), 'error');
      } finally {
        this.gmailConnecting = false;
        this.onStateChange();
      }
    });

    root.querySelector('#gmail-refresh-btn')?.addEventListener('click', () => {
      void loadGmailInbox();
    });

    root.querySelector('#gmail-disconnect-btn')?.addEventListener('click', () => {
      clearGmailAccessToken();
      this.gmailNeedsAuth = true;
      this.gmailMessages = [];
      this.selectedGmailId = null;
      showToast('ตัดการเชื่อมต่อเซสชัน Gmail แล้ว', 'pink');
      this.onStateChange();
    });

    root.querySelector('#gmail-search-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget as HTMLFormElement);
      this.gmailSearchQuery = String(fd.get('gmailQuery') || '').trim();
      void loadGmailInbox(this.gmailSearchQuery);
    });

    root.querySelectorAll<HTMLElement>('[data-gmail-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.gmailSearchQuery = btn.dataset.gmailFilter || 'in:inbox';
        void loadGmailInbox(this.gmailSearchQuery);
      });
    });

    root.querySelectorAll<HTMLElement>('[data-select-gmail]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.selectedGmailId = btn.dataset.selectGmail || null;
        this.onStateChange();
      });
    });

    const gmailForm = root.querySelector('#gmail-compose-form') as HTMLFormElement | null;
    if (gmailForm) {
      gmailForm.querySelector<HTMLInputElement>('[name="to"]')?.addEventListener('input', (e) => {
        this.gmailDraftTo = (e.currentTarget as HTMLInputElement).value;
      });
      gmailForm.querySelector<HTMLInputElement>('[name="subject"]')?.addEventListener('input', (e) => {
        this.gmailDraftSubject = (e.currentTarget as HTMLInputElement).value;
      });
      gmailForm.querySelector<HTMLTextAreaElement>('[name="body"]')?.addEventListener('input', (e) => {
        this.gmailDraftBody = (e.currentTarget as HTMLTextAreaElement).value;
      });
    }

    const syncGmailComposeDraft = () => {
      if (!gmailForm) return;
      const fd = new FormData(gmailForm);
      this.gmailDraftTo = String(fd.get('to') || this.gmailDraftTo).trim();
      this.gmailDraftSubject = String(fd.get('subject') || this.gmailDraftSubject).trim();
      this.gmailDraftBody = String(fd.get('body') || this.gmailDraftBody).trim();
    };

    root.querySelectorAll<HTMLElement>('[data-gmail-reply]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const msg = this.gmailMessages.find((m) => m.id === btn.dataset.gmailReply);
        if (!msg) return;
        const emailMatch = msg.from.match(/<([^>]+)>/);
        this.gmailDraftTo = emailMatch ? emailMatch[1] : msg.from;
        this.gmailDraftSubject = msg.subject.startsWith('Re:') ? msg.subject : `Re: ${msg.subject}`;
        this.gmailDraftBody = `\n\n--- ข้อความเดิมจาก ${msg.from} ---\n${msg.bodyText}`;
        this.onStateChange();
      });
    });

    root.querySelector('#gmail-tpl-tracking-btn')?.addEventListener('click', () => {
      const latestOrder = this.orders[0];
      if (latestOrder) {
        this.gmailDraftTo = latestOrder.customerEmail || this.gmailDraftTo;
        this.gmailDraftSubject = `[thebunny cammy] แจ้งข้อมูลจัดส่งคิว #${latestOrder.id.toUpperCase()} (${latestOrder.cameraName})`;
        this.gmailDraftBody = [
          `สวัสดีคุณ ${latestOrder.customerName}`,
          '',
          `อัปเดตการจัดส่งสำหรับรายการเช่า ${latestOrder.cameraName}:`,
          latestOrder.grabTrackingUrl
            ? `ลิงก์ติดตามรถ Grab: ${latestOrder.grabTrackingUrl}`
            : latestOrder.trackingNumber
              ? `ขนส่ง ${latestOrder.courierName || '-'} · เลขพัสดุ: ${latestOrder.trackingNumber}`
              : 'สถานะ: กำลังจัดเตรียมกล้องและจะอัปเดตลิงก์/เลขพัสดุบนหน้าเว็บเร็วๆ นี้',
          '',
          `สอบถามเพิ่มเติม LINE: ${this.getSettings().lineId}`,
        ].join('\n');
      } else {
        this.gmailDraftSubject = '[thebunny cammy] แจ้งลิงก์ติดตาม Grab / เลขพัสดุ';
        this.gmailDraftBody =
          'สวัสดีครับ/ค่ะ\n\nแจ้งข้อมูลการจัดส่งกล้องจากร้าน thebunny cammy:\n- ลิงก์ติดตาม Grab / เลขพัสดุ: \n\nสามารถเข้ามาเช็กสถานะบนเว็บไซต์ร้านได้ตลอดเวลาครับ/ค่ะ';
      }
      this.onStateChange();
    });

    // Gmail quick templates (tracking only)

    // Mandatory explicit confirmation dialogs before any mutating Gmail operation
    root.querySelector('#gmail-open-send-confirm-btn')?.addEventListener('click', () => {
      syncGmailComposeDraft();
      if (!this.gmailDraftTo.includes('@') || !this.gmailDraftSubject) {
        showToast('กรุณากรอกอีเมลผู้รับและหัวข้ออีเมลให้ครบก่อนส่ง', 'warning');
        return;
      }
      this.pendingGmailConfirm = {
        action: 'send',
        title: `ยืนยันการส่งอีเมลไปยัง ${this.gmailDraftTo}?`,
        description: 'อีเมลนี้จะถูกส่งออกจากบัญชี Gmail ที่คุณเชื่อมต่อทันที',
        confirmLabel: 'ยืนยันส่งอีเมล',
        to: this.gmailDraftTo,
        subject: this.gmailDraftSubject,
        body: this.gmailDraftBody,
      };
      this.onStateChange();
    });

    root.querySelector('#gmail-open-draft-confirm-btn')?.addEventListener('click', () => {
      syncGmailComposeDraft();
      if (!this.gmailDraftTo.includes('@')) {
        showToast('กรุณากรอกอีเมลผู้รับให้ถูกต้องก่อนบันทึกฉบับร่าง', 'warning');
        return;
      }
      this.pendingGmailConfirm = {
        action: 'draft',
        title: 'ยืนยันการบันทึกฉบับร่างลงใน Gmail?',
        description: 'ระบบจะสร้างฉบับร่าง (Draft) ไว้ในบัญชี Gmail ของคุณโดยยังไม่ส่งออก',
        confirmLabel: 'ยืนยันบันทึกฉบับร่าง',
        to: this.gmailDraftTo,
        subject: this.gmailDraftSubject || '(ฉบับร่าง)',
        body: this.gmailDraftBody,
      };
      this.onStateChange();
    });

    root.querySelectorAll<HTMLElement>('[data-gmail-toggle-read]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const msg = this.gmailMessages.find((m) => m.id === btn.dataset.gmailToggleRead);
        if (!msg) return;
        const markRead = msg.isUnread;
        this.pendingGmailConfirm = {
          action: markRead ? 'mark_read' : 'mark_unread',
          title: markRead ? 'ยืนยันทำเครื่องหมายว่าอ่านแล้ว?' : 'ยืนยันทำเครื่องหมายว่ายังไม่อ่าน?',
          description: `ต้องการเปลี่ยนสถานะอีเมล "${msg.subject}" ในกล่องจดหมาย Gmail ของคุณใช่หรือไม่`,
          confirmLabel: markRead ? 'ยืนยัน: อ่านแล้ว' : 'ยืนยัน: ยังไม่อ่าน',
          messageId: msg.id,
        };
        this.onStateChange();
      });
    });

    root.querySelectorAll<HTMLElement>('[data-gmail-trash]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const msg = this.gmailMessages.find((m) => m.id === btn.dataset.gmailTrash);
        if (!msg) return;
        this.pendingGmailConfirm = {
          action: 'trash',
          title: 'ยืนยันย้ายอีเมลนี้ไปที่ถังขยะ?',
          description: `อีเมลหัวข้อ "${msg.subject}" จาก ${msg.from} จะถูกย้ายไปยังถังขยะ (Trash) ใน Gmail`,
          confirmLabel: 'ยืนยันย้ายไปถังขยะ',
          messageId: msg.id,
        };
        this.onStateChange();
      });
    });

    root.querySelector('#gmail-confirm-cancel-btn')?.addEventListener('click', () => {
      if (this.gmailActionBusy) return;
      this.pendingGmailConfirm = null;
      this.onStateChange();
    });

    root.querySelector('#gmail-confirm-proceed-btn')?.addEventListener('click', async () => {
      const pending = this.pendingGmailConfirm;
      if (!pending || this.gmailActionBusy) return;
      this.gmailActionBusy = true;
      this.onStateChange();
      try {
        if (pending.action === 'send') {
          await sendGmailMessage(pending.to || '', pending.subject || '', pending.body || '');
          this.gmailDraftTo = '';
          this.gmailDraftSubject = '';
          this.gmailDraftBody = '';
          showToast('ส่งอีเมลผ่าน Gmail เรียบร้อยแล้ว', 'success');
        } else if (pending.action === 'draft') {
          await createGmailDraft(pending.to || '', pending.subject || '', pending.body || '');
          showToast('บันทึกฉบับร่างลงใน Gmail เรียบร้อยแล้ว', 'success');
        } else if (pending.action === 'mark_read' && pending.messageId) {
          await setGmailMessageReadState(pending.messageId, true);
          showToast('อัปเดตสถานะเป็นอ่านแล้ว', 'success');
        } else if (pending.action === 'mark_unread' && pending.messageId) {
          await setGmailMessageReadState(pending.messageId, false);
          showToast('อัปเดตสถานะเป็นยังไม่อ่าน', 'success');
        } else if (pending.action === 'trash' && pending.messageId) {
          await trashGmailMessage(pending.messageId);
          showToast('ย้ายอีเมลไปที่ถังขยะเรียบร้อยแล้ว', 'success');
        }
        this.pendingGmailConfirm = null;
        await loadGmailInbox();
      } catch (err) {
        showToast(formatFriendlyError(err, 'ดำเนินการบน Gmail ไม่สำเร็จ'), 'error');
      } finally {
        this.gmailActionBusy = false;
        this.onStateChange();
      }
    });
  }
}
