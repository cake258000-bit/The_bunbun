import {
  BookingApiFallbackError,
  BookingDiagnosticError,
  compressConditionPhotoWithTimestamp,
  createBookingOrder,
  DEFAULT_REFLEX_IMAGE_URL,
  DEFAULT_RULES_LIST,
  DEFAULT_STORE_GROUP_CAMERA_IMAGE,
  DEFAULT_STORE_SETTINGS,
  fetchBookingUnitPhotosPublic,
  lookupLoyaltyPublicByPhone,
  normalizeThaiPhone,
  PICKUP_MAP_IMAGE_PATH,
  STORE_MAP_URL,
  subscribeBookingUnitPhotosPublic,
  updateReceiptHandoffCustomer,
  uploadReceiptConditionPhotoCustomer,
  validatePromoCodePublic,
} from '../services/posService';
import {
  downloadPosterDataUrl,
  generatePricePosterSheets,
  type GeneratedPosterSheet,
} from '../services/pricePosterGenerator';
import type {
  BookingUnitPhotos,
  CameraCategory,
  CameraItem,
  CustomerReceiptTicket,
  HandoffMethod,
  PromoValidationResult,
  PublicAvailabilitySlot,
  PublicLoyaltySummary,
  RentalType,
  SocialPlatform,
  StorePublicSettings,
} from '../types/pos';
import {
  addDaysToDateKey,
  buildLineUrlFromMessage,
  computeCameraRentalPrice,
  computePromoDiscount,
  computeReflexRentalFee,
  computeReturnDateTime,
  computeShippingTransitDates,
  countBookedUnitsAtHour,
  countBookedUnitsForRange,
  DAILY_PACKAGE_DURATIONS,
  escapeHtml,
  formatFriendlyError,
  formatPromoBadge,
  formatThaiBookingDate,
  formatThaiTimestamp,
  formatTHB,
  getCameraDailyPackages,
  getCameraDailyScheduleSummary,
  getCameraDisplayImage,
  getCameraHourlyDurations,
  getCameraHourlyPackages,
  getCameraRateSummary,
  getCustomerTicketStatusClasses,
  getHandoffLabel,
  getStatusLabel,
  getTodayDateKey,
  getUpcomingQueueDays,
  HOURLY_PACKAGE_DURATIONS,
  isCameraLockedUntilReturned,
  OPERATING_HOURS,
  OPERATING_MINUTES,
  PROVINCIAL_RETURN_CUTOFF_RULE,
  qualifiesOver2DaysBonus,
  renderCameraImageOrBlank,
  showToast,
} from './helpers';

export class CustomerController {
  private categoryFilter: 'all' | CameraCategory = 'all';
  private selectedCameraId = '';
  private rentalType: RentalType = 'daily';
  private dateKey = getTodayDateKey();
  private startHour = 10;
  private startMinute = 0;
  private durationCount = 1;
  private extraBatteries = 0;
  private rentReflex = false;
  private pointsToRedeem = 0;
  private useFreeSixth = false;
  private promoInput = '';
  private appliedPromo: PromoValidationResult | null = null;
  private isApplyingPromo = false;

  // Privacy-safe ephemeral session state (never persisted in public customer storage)
  private loyaltyPhoneInput = '';
  private loyaltySummary: PublicLoyaltySummary | null = null;
  private isCheckingLoyalty = false;
  private currentReceiptTicket: CustomerReceiptTicket | null = null;
  private unitPhotosUnsub: (() => void) | null = null;

  // Ticket ID lookup for admin-attached post-booking real camera photos
  private unitLookupTicketId = '';
  private unitLookupResult: BookingUnitPhotos | null = null;
  private unitLookupCheckedId = '';
  private isCheckingUnitPhotos = false;

  // Simplified 2-step booking wizard (dates/camera -> info, uploads & confirm)
  private bookingStep: 1 | 2 = 1;
  private ticketModalTab: 'bill' | 'pickup' | 'photos' = 'bill';
  private handoffMethod: 'grab' | 'pickup' | 'shipping' = 'grab';

  // Modals & Interactive Guide State
  private toneModalCamId: string | null = null;
  private activeToneImgIdx = 0;
  private handoffModalOpen = false;
  private pricePosterModalOpen = false;
  private posterSheets: GeneratedPosterSheet[] = [];
  private posterSheetsLoading = false;
  private posterSheetsError = '';
  private posterSheetsSignature = '';
  private posterActiveTab: 'all' | 1 | 2 = 'all';
  private pickupMapModalOpen = false;
  private qrZoomModalOpen = false;
  private previewPhotoUrl: string | null = null;
  private previewPhotoTitle = '';
  private usageGuideTab: 'steps' | 'policy' = 'steps';
  private inAppBrowserWarningDismissed = false;

  // Form drafts (kept only in memory during active booking)
  private customerName = '';
  private phone = '';
  private guardianPhone = '';
  private customerAddress = '';
  private socialPlatform: SocialPlatform = 'IG';
  private socialHandle = '';
  private facebookHandle = '';
  private lineContacted = false;
  private socialVerifiedAccepted = false;
  private damageLiabilityAccepted = false;
  private rulesAccepted = false;
  private pdpaConsentAccepted = false;
  private isSubmitting = false;
  private step2SubmitError = '';
  private lineFallbackInfo: {
    lineId: string;
    summaryText: string;
    lineMessageUrl: string;
    lineProfileUrl: string;
    reason: string;
    bookingRef: string;
  } | null = null;
  private lastKycLookupPhone = '';
  private phoneKycVerified = false;
  private overrideSavedKyc = false;
  private isAutoCheckingKyc = false;
  private kycLookupTimer: ReturnType<typeof setTimeout> | null = null;

  // Hidden 5-click staff gate trigger
  private logoClicks = 0;
  private lastLogoClickTime = 0;

  constructor(
    private getCameras: () => CameraItem[],
    private getCamerasSeeded: () => boolean,
    private getSlots: () => PublicAvailabilitySlot[],
    private getSettings: () => StorePublicSettings,
    private onOpenAdminGate: () => void,
    private onStateChange: () => void,
    private onRefreshAvailability?: () => Promise<void>,
    private onOptimisticSlotAdded?: (slot: PublicAvailabilitySlot) => void,
  ) {}

  private isFormStep(): boolean {
    return this.bookingStep === 2;
  }

  syncActiveFormState(root: HTMLElement): void {
    if (this.isFormStep()) {
      this.syncStep3FormFields(root);
    }
  }

  shouldDeferBackgroundRender(): boolean {
    return (
      this.isSubmitting ||
      this.isFormStep() ||
      this.handoffModalOpen
    );
  }

  private normalizeDateKeyInput(raw: string): string {
    const trimmed = String(raw || '').trim();
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
    if (!match) return getTodayDateKey();
    let year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (year > 2400 && year < 2700) {
      year -= 543;
    }
    if (year < 2020 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
      return getTodayDateKey();
    }
    return `${String(year).padStart(4, '0')}-${match[2]}-${match[3]}`;
  }

  private isReusingSavedKyc(): boolean {
    return false;
  }

  private scheduleAutoKycCheck(rawPhone: string): void {
    const cleanPhone = normalizeThaiPhone(rawPhone);
    if (cleanPhone !== this.lastKycLookupPhone) {
      this.phoneKycVerified = false;
      this.overrideSavedKyc = false;
    }
    if (this.kycLookupTimer) {
      clearTimeout(this.kycLookupTimer);
      this.kycLookupTimer = null;
    }
    if (cleanPhone.length < 8 || cleanPhone === this.lastKycLookupPhone) {
      return;
    }
    this.kycLookupTimer = setTimeout(() => {
      void this.runSilentKycCheck(cleanPhone);
    }, 550);
  }

  private hasAutoSnappedInitialSlot = false;

  ensureValidInitialSlot(): void {
    if (this.hasAutoSnappedInitialSlot) return;
    if (this.bookingStep !== 1) return;
    const cams = this.getCameras();
    const slots = this.getSlots();
    if (cams.length === 0 || slots.length === 0) return;
    this.hasAutoSnappedInitialSlot = true;
    this.snapToFirstAvailableSlot(cams);
  }

  private async runSilentKycCheck(cleanPhone: string): Promise<void> {
    if (cleanPhone.length < 8 || this.isAutoCheckingKyc) return;
    this.isAutoCheckingKyc = true;
    try {
      const summary = await lookupLoyaltyPublicByPhone(cleanPhone);
      if (normalizeThaiPhone(this.phone) !== cleanPhone) return;
      const prevVerified = this.phoneKycVerified;
      this.lastKycLookupPhone = cleanPhone;
      this.phoneKycVerified = Boolean(summary.kycVerified);
      if (summary.found && !this.loyaltySummary) {
        this.loyaltySummary = summary;
      }
      if (this.isFormStep() && this.phoneKycVerified !== prevVerified) {
        const active = document.activeElement as HTMLInputElement | HTMLTextAreaElement | null;
        const activeName = active?.getAttribute('name') || '';
        const selStart = active && 'selectionStart' in active ? active.selectionStart : null;
        this.onStateChange();
        if (activeName) {
          requestAnimationFrame(() => {
            const restored = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(
              `#customer-booking-form [name="${activeName}"]`,
            );
            if (restored) {
              restored.focus();
              if (selStart !== null && typeof restored.setSelectionRange === 'function') {
                try {
                  restored.setSelectionRange(selStart, selStart);
                } catch {
                  // Ignore for input types that do not support selection ranges
                }
              }
            }
          });
        }
      }
    } catch {
      // Non-blocking: customer can still upload normally
    } finally {
      this.isAutoCheckingKyc = false;
    }
  }

  dispose(): void {
    if (this.kycLookupTimer) {
      clearTimeout(this.kycLookupTimer);
      this.kycLookupTimer = null;
    }
    this.stopReceiptUnitPhotosSubscription();
  }

  private stopReceiptUnitPhotosSubscription(): void {
    if (this.unitPhotosUnsub) {
      try {
        this.unitPhotosUnsub();
      } catch {
        // Ignore cleanup errors
      }
      this.unitPhotosUnsub = null;
    }
  }

  private subscribeToReceiptUnitPhotos(bookingId: string): void {
    this.stopReceiptUnitPhotosSubscription();
    if (!bookingId) return;
    this.unitPhotosUnsub = subscribeBookingUnitPhotosPublic(
      bookingId,
      (data) => {
        const ticket = this.currentReceiptTicket;
        if (!ticket || ticket.id !== bookingId) return;
        const nextUrls = data?.photoUrls || [];
        const nextCapturedAt = data?.capturedAtIso || '';
        const prevUrls = ticket.adminUnitPhotoUrls || [];
        const changed =
          prevUrls.length !== nextUrls.length ||
          prevUrls.some((u, idx) => u !== nextUrls[idx]) ||
          (ticket.adminUnitPhotoCapturedAt || '') !== nextCapturedAt;
        if (!changed) return;
        this.currentReceiptTicket = {
          ...ticket,
          adminUnitPhotoUrls: nextUrls,
          adminUnitPhotoCapturedAt: nextCapturedAt,
        };
        if (nextUrls.length > 0 && prevUrls.length === 0) {
          showToast('แอดมินแนบรูปตัวกล้องจริงให้ตั๋วของคุณแล้ว! สามารถกดดูได้เลยค่ะ', 'success');
        }
        this.onStateChange();
      },
      () => {
        // Ignore transient offline listener hiccups; manual lookup remains available
      },
    );
  }

  private getSelectedCamera(): CameraItem {
    const cams = this.getCameras();
    const found = cams.find((c) => c.id === this.selectedCameraId);
    if (found && found.isActive !== false) return found;
    return cams.find((c) => c.isActive !== false) || found || cams[0];
  }

  private getRulesList(settings: StorePublicSettings): string[] {
    const raw = (settings.rulesText || '').trim();
    if (!raw) return DEFAULT_RULES_LIST;
    const lines = raw
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    return lines.length > 0 ? lines : DEFAULT_RULES_LIST;
  }

  private getReflexDisplayImage(settings: StorePublicSettings): string {
    return (settings.reflexImageUrl || '').trim() || DEFAULT_REFLEX_IMAGE_URL;
  }

  private getStoreGroupDisplayImage(settings: StorePublicSettings): string {
    return (settings.storeGroupImageUrl || '').trim() || DEFAULT_STORE_GROUP_CAMERA_IMAGE;
  }

  private getPickupMapDisplayImage(settings: StorePublicSettings): string {
    return (settings.pickupMapImageUrl || '').trim() || PICKUP_MAP_IMAGE_PATH;
  }

  private getStoreMapUrl(settings: StorePublicSettings): string {
    const raw = (settings.mapUrl || '').trim();
    if (!raw || raw.includes('k6BPnhK1JED1MDhF7')) {
      return STORE_MAP_URL;
    }
    return raw;
  }

  private getQueueRangeForHandoff(
    dateKey: string,
    returnDateKey: string,
    startIso: string,
    endIso: string,
  ): { startIso: string; endIso: string } {
    if (this.handoffMethod === 'shipping') {
      const tr = computeShippingTransitDates(dateKey, returnDateKey);
      return { startIso: tr.queueStartIso, endIso: tr.queueEndIso };
    }
    return { startIso, endIso };
  }

  private doesSlotFit(
    cam: CameraItem,
    dateKey: string,
    hour: number,
    minute: number,
    rentalType: RentalType,
    durationCount: number,
    slots: readonly PublicAvailabilitySlot[],
  ): boolean {
    if (cam.isActive === false || isCameraLockedUntilReturned(cam, slots)) return false;
    const ret = computeReturnDateTime(dateKey, hour, rentalType, durationCount, minute);
    const effRange = this.getQueueRangeForHandoff(dateKey, ret.returnDateKey, ret.startIso, ret.endIso);
    return countBookedUnitsForRange(cam.id, effRange.startIso, effRange.endIso, slots) < cam.totalUnits;
  }

  private findFirstAvailableStartForDuration(
    cam: CameraItem,
    dateKey: string,
    rentalType: RentalType,
    durationCount: number,
    slots: readonly PublicAvailabilitySlot[],
    preferredHour = this.startHour,
  ): { hour: number; minute: number } | null {
    if (cam.isActive === false || isCameraLockedUntilReturned(cam, slots)) return null;
    const anchor = Math.max(0, Math.min(23, Number(preferredHour) || 0));
    const hoursOrder = [...OPERATING_HOURS.slice(anchor), ...OPERATING_HOURS.slice(0, anchor)];
    const minutesOrder = [0, 15, 30, 45, 5, 10, 20, 25, 35, 40, 50, 55];

    if (this.doesSlotFit(cam, dateKey, anchor, this.startMinute, rentalType, durationCount, slots)) {
      return { hour: anchor, minute: this.startMinute };
    }
    for (const h of hoursOrder) {
      for (const m of minutesOrder) {
        if (this.doesSlotFit(cam, dateKey, h, m, rentalType, durationCount, slots)) {
          return { hour: h, minute: m };
        }
      }
    }
    return null;
  }

  private snapToFirstAvailableSlot(cameras: CameraItem[], preferredHour?: number): void {
    const todayKey = getTodayDateKey();
    if (!this.dateKey || this.dateKey < todayKey) {
      this.dateKey = todayKey;
    }
    let cam = cameras.find((c) => c.id === this.selectedCameraId);
    if (!cam) {
      this.selectedCameraId = '';
      cam = cameras.find((c) => c.isActive !== false) || cameras[0];
    }
    if (this.rentalType === 'hourly' && this.durationCount < 3) {
      this.durationCount = 3;
    } else if (this.rentalType === 'daily' && this.durationCount < 1) {
      this.durationCount = 1;
    }
    if (!cam || cam.isActive === false) return;
    const maxExtraBat = Math.max(0, Math.min(4, cam.batteriesAvailable - 1));
    if (this.extraBatteries > maxExtraBat) {
      this.extraBatteries = maxExtraBat;
    }
    const slots = this.getSlots();
    if (isCameraLockedUntilReturned(cam, slots)) return;
    const targetHour = preferredHour ?? this.startHour;
    if (
      this.doesSlotFit(
        cam,
        this.dateKey,
        this.startHour,
        this.startMinute,
        this.rentalType,
        this.durationCount,
        slots,
      )
    ) {
      return;
    }
    const found = this.findFirstAvailableStartForDuration(
      cam,
      this.dateKey,
      this.rentalType,
      this.durationCount,
      slots,
      targetHour,
    );
    if (found) {
      this.startHour = found.hour;
      this.startMinute = found.minute;
    }
  }

  private computePricing(
    cam: CameraItem,
    loyalty: PublicLoyaltySummary | null,
    settings: StorePublicSettings,
  ) {
    const rentalSubtotal = computeCameraRentalPrice(cam, this.rentalType, this.durationCount);
    const batterySubtotal = this.extraBatteries * 50;
    const over2DaysBonus = qualifiesOver2DaysBonus(this.rentalType, this.durationCount);
    const effectiveRentReflex = this.rentReflex || over2DaysBonus;
    const reflexFee = computeReflexRentalFee(effectiveRentReflex, this.rentalType, this.durationCount);
    const subtotal = rentalSubtotal + batterySubtotal + reflexFee;

    const pointValue = Math.max(1, settings.pointValueThb ?? 270);
    const dailyEarn = Math.max(0, settings.dailyPointsEarned ?? 1);
    const stampsTarget = Math.max(1, settings.stampsForFreeRental ?? 5);

    const stamps = loyalty?.stamps ?? 0;
    const eligibleFreeSixth = stamps >= stampsTarget && this.rentalType === 'daily';
    const activeFreeSixth = eligibleFreeSixth && this.useFreeSixth;

    const hasAccumulatedPoints = Boolean(loyalty && (loyalty.points >= 1 || stamps >= 1));
    const isReturningCustomer = Boolean(
      loyalty && (loyalty.totalOrders >= 1 || stamps >= 1 || loyalty.points >= 1),
    );
    const returningDiscount = 0;

    let promoDiscount = 0;
    let pointsRedeemed = 0;
    let pointsDiscount = 0;
    let maxUsablePoints = 0;

    if (activeFreeSixth) {
      promoDiscount = rentalSubtotal;
    } else {
      if (this.appliedPromo && this.appliedPromo.valid) {
        promoDiscount = computePromoDiscount(
          {
            id: 'promo_validated',
            code: this.appliedPromo.code,
            discountType: this.appliedPromo.discountType,
            discountAmount: this.appliedPromo.discountAmount,
            isActive: true,
          },
          subtotal,
        );
      }
      const afterPromo = Math.max(0, subtotal - promoDiscount);
      const memberPoints = loyalty ? Math.max(0, loyalty.points) : 0;
      const maxNeededPoints = afterPromo > 0 ? Math.ceil(afterPromo / pointValue) : 0;
      maxUsablePoints = Math.min(memberPoints, maxNeededPoints);
      if (this.pointsToRedeem > 0 && maxUsablePoints > 0 && afterPromo > 0) {
        pointsRedeemed = Math.min(maxUsablePoints, Math.max(0, this.pointsToRedeem));
        pointsDiscount = Math.min(afterPromo, pointsRedeemed * pointValue);
      }
    }

    const discountAmount = Math.min(subtotal, promoDiscount + pointsDiscount);
    const provincialShippingFee = Math.max(0, Number(settings.provincialShippingFee ?? 85));
    const shippingFee = this.handoffMethod === 'shipping' ? provincialShippingFee : 0;
    const depositFee = Math.max(0, Number(settings.bookingDepositAmount ?? 100));
    const netRentalPrice = Math.max(0, subtotal - discountAmount);
    const totalPrice = netRentalPrice + shippingFee + depositFee;

    const ret = computeReturnDateTime(
      this.dateKey,
      this.startHour,
      this.rentalType,
      this.durationCount,
      this.startMinute,
    );
    const shippingTransit = computeShippingTransitDates(this.dateKey, ret.returnDateKey);
    const queueStartIso =
      this.handoffMethod === 'shipping' ? shippingTransit.queueStartIso : ret.startIso;
    const queueEndIso =
      this.handoffMethod === 'shipping' ? shippingTransit.queueEndIso : ret.endIso;

    const slots = this.getSlots();
    const lockedUntilReturned = isCameraLockedUntilReturned(cam, slots);
    const bookedOverlap = countBookedUnitsForRange(
      cam.id,
      queueStartIso,
      queueEndIso,
      slots,
    );
    const remainingUnitsForRange = lockedUntilReturned
      ? 0
      : Math.max(0, cam.totalUnits - bookedOverlap);

    const estimatedPointsEarned =
      !activeFreeSixth && this.rentalType === 'daily' && this.durationCount >= 1
        ? dailyEarn
        : 0;

    return {
      rentalSubtotal,
      batterySubtotal,
      over2DaysBonus,
      effectiveRentReflex,
      freeKeychainGift: over2DaysBonus,
      reflexFee,
      subtotal,
      hasAccumulatedPoints,
      isReturningCustomer,
      returningDiscount,
      eligibleFreeSixth,
      activeFreeSixth,
      promoDiscount,
      pointsRedeemed,
      pointsDiscount,
      discountAmount,
      provincialShippingFee,
      shippingFee,
      depositFee,
      netRentalPrice,
      totalPrice,
      pointValue,
      dailyEarn,
      stampsTarget,
      maxUsablePoints,
      startIso: ret.startIso,
      endIso: ret.endIso,
      queueStartIso,
      queueEndIso,
      shippingTransit,
      returnDateKey: ret.returnDateKey,
      returnHourLabel: ret.returnHourLabel,
      remainingUnitsForRange,
      estimatedPointsEarned,
    };
  }

  private renderBunnyCrestSvg(): string {
    return `
      <svg viewBox="0 0 36 36" class="h-5 w-5 text-[#B9375E] shrink-0" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M12 15C10.5 8 11.5 4 14 4c2 0 2.8 4 2.5 9" />
        <path d="M24 15c1.5-7 .5-11-2-11-2 0-2.8 4-2.5 9" />
        <ellipse cx="18" cy="22" rx="8.5" ry="7.5" />
        <circle cx="15" cy="21" r="1" fill="currentColor" stroke="none" />
        <circle cx="21" cy="21" r="1" fill="currentColor" stroke="none" />
        <path d="M16.5 24.5c.8.8 2.2.8 3 0" />
      </svg>
    `;
  }

  private renderScanPayCard(settings: StorePublicSettings, amount: number, depositFee = 100): string {
    const qrUrl = (settings.qrImageUrl || '').trim();
    const lineUrl = `https://line.me/R/ti/p/${encodeURIComponent(settings.lineId)}`;
    return `
      <div class="rounded-2xl border border-[#EBCBD6] bg-[#FFFDFD] p-4 sm:p-5 space-y-4 text-center">
        <div class="space-y-1">
          <p class="font-display text-lg font-semibold text-[#23191E]">ชำระเงินค่าเช่า + ค่ามัดจำ ${formatTHB(depositFee)}</p>
          <p class="text-xs text-[#6E5660]">สแกน QR Code ด้านล่างเพื่อโอนเงินตามยอดสรุปบิล (${escapeHtml(settings.bankName || 'ธนาคารออมสิน / พร้อมเพย์ PromptPay')})</p>
        </div>

        <div class="flex flex-col items-center">
          ${
            qrUrl
              ? `<button type="button" data-open-qr-zoom="1" class="group block w-full max-w-[340px] sm:max-w-[420px] rounded-2xl border-2 border-[#F2D6E0] bg-white p-2.5 sm:p-3 shadow-sm hover:border-[#B9375E] transition-colors cursor-zoom-in mx-auto">
                   <img src="${escapeHtml(qrUrl)}" alt="QR PromptPay ${escapeHtml(settings.promptPayName)}" referrerPolicy="no-referrer" class="w-full h-auto max-h-[540px] rounded-xl object-contain bg-white" />
                   <span class="mt-2 inline-block text-[11px] font-semibold text-[#9E2B4D] group-hover:underline">แตะที่รูป QR เพื่อขยายเต็มจอ (สแกนง่ายขึ้น) ↗</span>
                 </button>`
              : `<div class="w-full max-w-[340px] rounded-2xl border-2 border-dashed border-[#D8A7B8] bg-gradient-to-b from-[#FFF5F8] to-white flex flex-col items-center justify-center p-5 space-y-2 shadow-sm">
                   <span class="inline-flex items-center rounded-full bg-[#B9375E]/10 px-3 py-0.5 text-[11px] font-bold text-[#9E2B4D]">
                     ${escapeHtml(settings.bankName || 'ธนาคารออมสิน / พร้อมเพย์ PromptPay')}
                   </span>
                   <span class="font-mono text-lg sm:text-xl font-extrabold text-[#23191E] tracking-wide tabular-nums select-all">${escapeHtml(settings.promptPayId)}</span>
                   <span class="text-xs font-semibold text-[#4A353F]">ชื่อบัญชี: ${escapeHtml(settings.promptPayName)}</span>
                   <span class="text-[11px] text-[#6E5660]">คัดลอกเลขบัญชีโอนผ่านแอปธนาคารได้ทันที</span>
                 </div>`
          }
        </div>

        <div class="space-y-1">
          <p class="font-display text-2xl sm:text-3xl font-bold text-[#B9375E] tabular-nums">${formatTHB(amount)}</p>
          <p class="text-xs text-[#23191E] font-medium tabular-nums">${escapeHtml(settings.promptPayId)} · ${escapeHtml(settings.promptPayName)}</p>
        </div>

        <div class="flex flex-wrap justify-center gap-2">
          <button type="button" data-copy-promptpay="1" class="min-h-[40px] rounded-full border border-[#DFB9C7] bg-white px-4 py-2 text-xs font-medium text-[#23191E] hover:border-[#B9375E] whitespace-nowrap shrink-0">
            คัดลอกเลขบัญชี / PromptPay
          </button>
          <a href="${lineUrl}" target="_blank" rel="noopener noreferrer" class="min-h-[40px] inline-flex items-center rounded-full bg-[#06C755] px-4 py-2 text-xs font-semibold text-white hover:opacity-90 whitespace-nowrap shrink-0">
            ทัก LINE ${escapeHtml(settings.lineId)}
          </a>
        </div>
      </div>
    `;
  }

  private renderStampBoxes(stamps: number, stampsTarget = 5): string {
    let html = '';
    for (let i = 1; i <= stampsTarget; i++) {
      const filled = i <= stamps;
      html += `
        <div class="rounded-xl border ${
          filled
            ? 'border-[#B9375E] bg-[#B9375E] text-white font-semibold'
            : 'border-dashed border-[#D8A7B8] bg-[#FFF8FA] text-[#8B6F7A]'
        } py-2.5 text-center text-xs tabular-nums">
          ${filled ? `✓ #${i}` : `#${i}`}
        </div>
      `;
    }
    html += `
      <div class="rounded-xl border ${
        stamps >= stampsTarget
          ? 'border-emerald-600 bg-emerald-600 text-white font-semibold'
          : 'border-[#E6B8C8] bg-[#FDF1F5] text-[#9E2B4D] font-semibold'
      } py-2.5 text-center text-xs">
        ฟรี #${stampsTarget + 1}
      </div>
    `;
    return html;
  }

  private renderStepperBar(): string {
    const steps: { step: 1 | 2; label: string; shortLabel: string }[] = [
      { step: 1, label: '1. เลือกกล้อง · วันเวลา', shortLabel: '1. เลือกคิว' },
      { step: 2, label: '2. ข้อมูล · แนบเอกสาร & ยืนยันบิล', shortLabel: '2. กรอก & ยืนยันบิล' },
    ];

    return `
      <div class="mx-auto max-w-2xl px-1 sm:px-2 py-1">
        <div class="grid grid-cols-2 gap-2.5 sm:gap-3">
          ${steps
            .map((s) => {
              const isDone = s.step < this.bookingStep;
              const isCurrent = s.step === this.bookingStep;
              return `
                <button
                  type="button"
                  data-go-step="${s.step}"
                  class="flex items-center justify-center gap-2 sm:gap-2.5 rounded-2xl border px-3 sm:px-4 py-2.5 text-center sm:text-left transition-all focus:outline-none touch-manipulation ${
                    isCurrent
                      ? 'border-[#B9375E] bg-[#B9375E] text-white shadow-sm'
                      : isDone
                        ? 'border-[#B9375E]/40 bg-[#FFF5F8] text-[#9E2B4D] hover:border-[#B9375E]'
                        : 'border-[#DFB9C7] bg-white text-[#6E5660] hover:border-[#B9375E]'
                  }"
                >
                  <span class="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-bold tabular-nums ${
                    isCurrent
                      ? 'bg-white text-[#B9375E]'
                      : isDone
                        ? 'bg-[#B9375E] text-white'
                        : 'bg-[#FCEEF3] text-[#9E2B4D]'
                  }">
                    ${isDone ? '✓' : s.step}
                  </span>
                  <span class="hidden sm:inline text-xs font-semibold leading-tight">
                    ${s.label}
                  </span>
                  <span class="sm:hidden text-[11px] font-semibold leading-tight">
                    ${s.shortLabel}
                  </span>
                </button>
              `;
            })
            .join('')}
        </div>
      </div>
    `;
  }

  private getCombinedRealPhotosForTicket(
    ticket: CustomerReceiptTicket,
    cameras: CameraItem[],
  ): Array<{ src: string; badge: string; timestamp?: string; fromAdminOrder?: boolean }> {
    const cam = cameras.find((c) => c.id === ticket.cameraId);
    const seen = new Set<string>();
    const list: Array<{ src: string; badge: string; timestamp?: string; fromAdminOrder?: boolean }> = [];

    const adminUrls = ticket.adminUnitPhotoUrls || [];
    const adminCapturedLabel = formatThaiTimestamp(ticket.adminUnitPhotoCapturedAt);
    for (const src of adminUrls) {
      const clean = (src || '').trim();
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        list.push({
          src: clean,
          badge: `รูปจริงจากแอดมิน (ออเดอร์นี้) #${list.length + 1}`,
          timestamp: adminCapturedLabel,
          fromAdminOrder: true,
        });
      }
    }

    for (const src of [...(ticket.realCameraImages || []), ...(cam?.realCameraImages || [])]) {
      const clean = (src || '').trim();
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        list.push({ src: clean, badge: `รูปตัวอย่างจริงของรุ่น #${list.length + 1}` });
      }
    }
    return list;
  }

  private renderPostBookingRealPhotosCard(
    ticket: CustomerReceiptTicket,
    cameras: CameraItem[],
    settings: StorePublicSettings,
  ): string {
    const photos = this.getCombinedRealPhotosForTicket(ticket, cameras);
    const adminUnitCount = (ticket.adminUnitPhotoUrls || []).length;
    const hasAdminUnitPhotos = adminUnitCount > 0;
    const adminAtLabel = formatThaiTimestamp(ticket.adminUnitPhotoCapturedAt);
    return `
      <div class="rounded-2xl border-2 ${hasAdminUnitPhotos ? 'border-emerald-300 bg-emerald-50/40' : 'border-[#DFB9C7] bg-white'} p-4 space-y-3 text-xs">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <p class="font-display text-sm sm:text-base font-bold ${hasAdminUnitPhotos ? 'text-emerald-900' : 'text-[#9E2B4D]'}">
              ${hasAdminUnitPhotos ? '📸 รูปตัวกล้องจริงที่แอดมินถ่ายส่งให้ออเดอร์ของคุณแล้ว' : '📸 รูปตัวกล้องจริง (แอดมินจะถ่ายแนบให้หลังคุณจองเสร็จ)'}
            </p>
            <p class="text-[11px] ${hasAdminUnitPhotos ? 'text-emerald-800' : 'text-[#6E5660]'} mt-0.5">
              รุ่น ${escapeHtml(ticket.cameraName)} · ${
                hasAdminUnitPhotos
                  ? `แอดมินถ่ายและแนบเข้าตั๋ว #${escapeHtml(ticket.id.toUpperCase())} แล้ว${adminAtLabel ? ` (${adminAtLabel})` : ''} · แตะเพื่อขยายดู`
                  : 'หลังลูกค้าจองเสร็จ แอดมินจะเป็นคนถ่ายรูปตัวกล้องจริงพร้อมอุปกรณ์แนบไว้ให้ (หน้าตั๋วนี้จะอัปเดตอัตโนมัติทันที)'
              }
            </p>
          </div>
          <span class="rounded-full border px-3 py-1 text-[11px] font-semibold tabular-nums ${
            hasAdminUnitPhotos
              ? 'border-emerald-300 bg-emerald-100 text-emerald-900'
              : 'border-[#EBCBD6] bg-[#FFF5F8] text-[#9E2B4D]'
          }">
            ${hasAdminUnitPhotos ? `แอดมินแนบรูปจริงแล้ว ${adminUnitCount} รูป ✓` : photos.length > 0 ? `รูปตัวอย่าง ${photos.length} รูป · รอรูปจากแอดมิน` : 'รอแอดมินถ่ายรูปจริงแนบให้'}
          </span>
        </div>
        ${
          photos.length > 0
            ? `<div class="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                ${photos
                  .map(
                    (item, idx) => `
                  <button
                    type="button"
                    data-preview-real-img="${escapeHtml(item.src)}"
                    data-preview-real-title="${escapeHtml(item.badge)} · ${escapeHtml(ticket.cameraName)}${item.timestamp ? ` (${item.timestamp})` : ''}"
                    class="group relative overflow-hidden rounded-xl border ${item.fromAdminOrder ? 'border-emerald-300 ring-1 ring-emerald-200' : 'border-[#EBCBD6]'} bg-[#FAF2F5] hover:border-[#B9375E] transition-colors text-left"
                  >
                    <img src="${escapeHtml(item.src)}" alt="รูปจริง ${escapeHtml(ticket.cameraName)} ${idx + 1}" referrerPolicy="no-referrer" class="aspect-[16/10] w-full object-cover group-hover:scale-[1.02] transition-transform" />
                    <span class="block px-2 py-1 text-[10px] font-medium ${item.fromAdminOrder ? 'text-emerald-900 bg-emerald-50/95' : 'text-[#5A444E] bg-white/95'} text-center truncate">
                      ${escapeHtml(item.badge)} · แตะขยาย
                    </span>
                    ${
                      item.timestamp
                        ? `<span class="block px-2 pb-1 text-[9px] font-semibold text-emerald-700 bg-white/95 text-center tabular-nums truncate">แนบเมื่อ: ${escapeHtml(item.timestamp)}</span>`
                        : ''
                    }
                  </button>
                `,
                  )
                  .join('')}
              </div>`
            : `<div class="rounded-xl border border-dashed border-[#DFB9C7] bg-[#FFF8FA] px-4 py-3 text-[11px] text-[#6E5660] space-y-1">
                <p>✓ จองคิวสำเร็จแล้ว! ขณะนี้กำลังรอแอดมินถ่ายรูปตัวกล้องจริงของออเดอร์ <strong class="font-mono text-[#9E2B4D]">#${escapeHtml(ticket.id.toUpperCase())}</strong> แนบเข้าในระบบให้</p>
                <p>เมื่อแอดมินกดแนบรูป รูปจริงจะแสดงในช่องนี้โดยอัตโนมัติ หรือนำรหัสตั๋วไปเปิดดูซ้ำได้ในส่วน "ดูรูปกล้องจริงจากแอดมิน" หรือทัก LINE <strong class="text-[#9E2B4D]">${escapeHtml(settings.lineId)}</strong> ได้เลยค่ะ</p>
              </div>`
        }
      </div>
    `;
  }

  private renderBookingStepContent(
    cameras: CameraItem[],
    selectedCam: CameraItem,
    pricing: ReturnType<CustomerController['computePricing']>,
    settings: StorePublicSettings,
    loyalty: PublicLoyaltySummary | null,
    rules: string[],
  ): string {
    const lineUrl = `https://line.me/R/ti/p/${encodeURIComponent(settings.lineId)}`;
    const mapUrl = this.getStoreMapUrl(settings);
    const effectivePhone = this.phone || '';
    const effectiveName = this.customerName || '';
    const daySchedule = getCameraDailyScheduleSummary(selectedCam, this.dateKey, this.getSlots());
    const selectedCamClosed = selectedCam.isActive === false;
    const selectedCamLocked = isCameraLockedUntilReturned(selectedCam, this.getSlots());
    const pickupDateInfo = formatThaiBookingDate(this.dateKey);
    const returnDateInfo = formatThaiBookingDate(pricing.returnDateKey);
    const startHourText = `${String(this.startHour).padStart(2, '0')}:${String(this.startMinute).padStart(2, '0')}`;
    const step1Unavailable = pricing.remainingUnitsForRange === 0 || selectedCamLocked || selectedCamClosed;

    if (this.bookingStep === 1) {
      return `
        <div class="space-y-5">

          <!-- ① Camera Picker -->
          <div class="space-y-3 border-b border-[#F2DCE4] pb-5">
            <div class="flex flex-wrap items-center justify-between gap-2.5">
              <div class="flex items-center gap-2.5">
                <span class="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[#B9375E] text-xs font-bold text-white">1</span>
                <div>
                  <h3 class="font-display text-sm sm:text-base font-semibold text-[#23191E] leading-tight">เลือกรุ่นกล้องที่ชอบ</h3>
                  <p class="text-[11px] text-[#6E5660]">ปัดซ้าย–ขวาแล้วแตะรุ่นที่ต้องการได้เลยค่ะ</p>
                </div>
              </div>
              <div class="flex items-center gap-2">
                <select id="booking-camera-select" aria-label="เลือกรุ่นกล้อง" class="max-w-[190px] sm:max-w-[240px] rounded-full border border-[#DFB9C7] bg-white px-3 py-1.5 text-xs font-medium text-[#23191E]">
                  ${cameras
                    .map((c) => {
                      const s = getCameraRateSummary(c);
                      const closed = c.isActive === false;
                      return `<option value="${escapeHtml(c.id)}" ${c.id === selectedCam.id ? 'selected' : ''} ${closed ? 'disabled' : ''}>${escapeHtml(c.name)}${closed ? ' [ปิด]' : ` · ${formatTHB(s.oneDayPrice)}/วัน`}</option>`;
                    })
                    .join('')}
                </select>
                <div class="flex items-center gap-1">
                  <button type="button" data-rail-scroll="#step1-cam-rail" data-rail-dir="-1" aria-label="เลื่อนซ้าย" class="h-8 w-8 rounded-full border border-[#DFB9C7] bg-white text-sm font-bold text-[#23191E] hover:border-[#B9375E]">‹</button>
                  <button type="button" data-rail-scroll="#step1-cam-rail" data-rail-dir="1" aria-label="เลื่อนขวา" class="h-8 w-8 rounded-full border border-[#DFB9C7] bg-white text-sm font-bold text-[#23191E] hover:border-[#B9375E]">›</button>
                </div>
              </div>
            </div>

            <div id="step1-cam-rail" class="flex overflow-x-auto snap-x snap-mandatory gap-3 pb-1.5 scroll-smooth">
              ${cameras
                .map((cam) => {
                  const isPicked = cam.id === selectedCam.id;
                  const isQueueClosed = cam.isActive === false;
                  const summary = getCameraRateSummary(cam);
                  const slots = this.getSlots();
                  const lockedOut = isCameraLockedUntilReturned(cam, slots);
                  const camSched = getCameraDailyScheduleSummary(cam, this.dateKey, slots);
                  const isDayFull = !isQueueClosed && (lockedOut || camSched.freeHours.length === 0);
                  const hasPartialQueue = !isQueueClosed && !isDayFull && camSched.bookedIntervals.length > 0;
                  return `
                    <button
                      type="button"
                      data-pick-step-cam="${escapeHtml(cam.id)}"
                      ${isQueueClosed ? 'disabled' : ''}
                      class="w-[260px] sm:w-[300px] shrink-0 snap-start flex flex-row items-stretch text-left overflow-hidden rounded-2xl border transition-all duration-150 ${
                        isQueueClosed
                          ? 'border-stone-300 bg-stone-100/85 opacity-80 cursor-not-allowed'
                          : isPicked
                            ? 'border-[#B9375E] bg-[#FFF5F8] ring-2 ring-[#B9375E]/25 shadow-sm'
                            : isDayFull
                              ? 'border-rose-200 bg-rose-50/40 hover:border-rose-400'
                              : 'border-[#EBCBD6] bg-white hover:border-[#B9375E]/60'
                      }"
                    >
                      <div class="relative w-[104px] sm:w-[116px] shrink-0 overflow-hidden bg-[#FAF2F5] flex items-center justify-center">
                        ${renderCameraImageOrBlank(cam, { hint: `รอรูป ${cam.name}`, imgClass: 'h-full w-full object-contain p-1.5' })}
                        <span class="absolute top-1.5 left-1.5 rounded px-1.5 py-0.5 text-[9px] font-semibold shadow-sm ${
                          isQueueClosed
                            ? 'bg-[#23191E] text-rose-200'
                            : isDayFull
                              ? 'bg-rose-600 text-white'
                              : hasPartialQueue
                                ? 'bg-amber-500 text-white'
                                : 'bg-emerald-600 text-white'
                        }">
                          ${isQueueClosed ? 'ปิด' : isDayFull ? 'เต็ม' : hasPartialQueue ? 'มีจอง' : 'ว่าง'}
                        </span>
                      </div>
                      <div class="flex flex-1 flex-col justify-between p-2.5 min-w-0 space-y-1">
                        <div>
                          <p class="font-display text-sm font-semibold text-[#23191E] truncate">${escapeHtml(cam.name)}</p>
                          <p class="text-[11px] font-semibold text-[#B9375E] tabular-nums mt-0.5">
                            ${formatTHB(summary.minHourlyPrice)}/${summary.minHourlyLabel} · ${formatTHB(summary.oneDayPrice)}/วัน
                          </p>
                        </div>
                        <p class="text-[10px] ${isQueueClosed ? 'font-semibold text-stone-700' : isDayFull ? 'font-semibold text-rose-700' : 'text-[#6E5660]'} truncate tabular-nums">
                          ${
                            isPicked
                              ? '✓ กำลังเลือกรุ่นนี้'
                              : isQueueClosed
                                ? 'ปิดรับคิวชั่วคราว'
                                : lockedOut
                                  ? 'กำลังเช่าอยู่'
                                  : isDayFull
                                    ? `เต็ม (${escapeHtml(this.dateKey)})`
                                    : hasPartialQueue
                                      ? `มีจอง: ${escapeHtml(camSched.bookedRangesLabel)}`
                                      : 'แตะเพื่อเลือก'
                          }
                        </p>
                      </div>
                    </button>
                  `;
                })
                .join('')}
            </div>
          </div>

          <div class="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
            <!-- ② Rental Type, Package, Date & Time -->
            <div class="lg:col-span-7 rounded-2xl border border-[#EBCBD6] bg-white p-4 sm:p-5 space-y-4">
              <div class="flex items-center gap-2.5 border-b border-[#F2DCE4] pb-3">
                <span class="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[#B9375E] text-xs font-bold text-white">2</span>
                <div>
                  <h3 class="font-display text-sm sm:text-base font-semibold text-[#23191E] leading-tight">เลือกแพ็กเกจ · วัน &amp; เวลารับกล้อง</h3>
                  <p class="text-[11px] text-[#6E5660]">ระบบคำนวณเวลาคืนและเช็กคิวว่างให้อัตโนมัติค่ะ</p>
                </div>
              </div>
              ${
                selectedCam.blemishNote?.trim()
                  ? `<div class="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs font-bold text-red-600 leading-snug">
                      ตำหนิตัวกล้อง: ${escapeHtml(selectedCam.blemishNote.trim())}
                    </div>`
                  : ''
              }

              <!-- Rental Type Toggle -->
              <div class="space-y-1.5">
                <label class="block text-xs font-medium text-[#4A353F]">แบบการเช่า</label>
                <div class="grid grid-cols-2 gap-1.5 rounded-xl border border-[#DFB9C7] bg-[#FBF0F4] p-1">
                  <button type="button" data-rental-type="hourly" class="rounded-lg py-2.5 text-xs font-semibold transition-colors ${
                    this.rentalType === 'hourly'
                      ? 'bg-[#B9375E] text-white shadow-sm'
                      : 'text-[#6E5660] hover:text-[#23191E]'
                  }">
                    รายชั่วโมง (${getCameraHourlyDurations(selectedCam)[0]}–${getCameraHourlyDurations(selectedCam)[getCameraHourlyDurations(selectedCam).length - 1]} ชม.)
                  </button>
                  <button type="button" data-rental-type="daily" class="rounded-lg py-2.5 text-xs font-semibold transition-colors ${
                    this.rentalType === 'daily'
                      ? 'bg-[#B9375E] text-white shadow-sm'
                      : 'text-[#6E5660] hover:text-[#23191E]'
                  }">
                    รายวัน (+1 แสตมป์)
                  </button>
                </div>
              </div>

              <!-- Package Duration Chips -->
              <div class="space-y-1.5">
                <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span class="font-medium text-[#4A353F]">ระยะเวลา (${escapeHtml(selectedCam.name)})</span>
                  <button type="button" data-open-poster-modal="1" class="text-[11px] text-[#B9375E] font-semibold underline underline-offset-2 hover:text-[#23191E]">
                    ดูตารางราคาทั้งหมด
                  </button>
                </div>
                <div class="flex flex-wrap gap-2 tabular-nums">
                  ${(this.rentalType === 'hourly' ? getCameraHourlyDurations(selectedCam) : DAILY_PACKAGE_DURATIONS)
                    .map((d) => {
                      const activePkg = this.durationCount === d;
                      const pkgPrice = computeCameraRentalPrice(selectedCam, this.rentalType, d);
                      const slots = this.getSlots();
                      const fitsAtCurrentStart = this.doesSlotFit(
                        selectedCam,
                        this.dateKey,
                        this.startHour,
                        this.startMinute,
                        this.rentalType,
                        d,
                        slots,
                      );
                      const fitsAnywhere =
                        fitsAtCurrentStart ||
                        Boolean(
                          this.findFirstAvailableStartForDuration(
                            selectedCam,
                            this.dateKey,
                            this.rentalType,
                            d,
                            slots,
                          ),
                        );
                      const isDurFull = selectedCamClosed || selectedCamLocked || !fitsAnywhere;
                      return `<button type="button" data-pick-duration="${d}" ${isDurFull ? 'disabled' : ''} class="rounded-xl border px-3 py-2 text-xs transition-colors ${
                        activePkg
                          ? isDurFull || !fitsAtCurrentStart
                            ? 'border-rose-600 bg-rose-600 text-white font-semibold'
                            : 'border-[#B9375E] bg-[#B9375E] text-white font-semibold shadow-sm'
                          : isDurFull
                            ? 'border-rose-200 bg-rose-50 text-rose-500 cursor-not-allowed opacity-85'
                            : 'border-[#EBCBD6] bg-[#FFF8FA] text-[#4A353F] hover:border-[#B9375E]'
                      }">${d} ${this.rentalType === 'hourly' ? 'ชม.' : 'วัน'} · ${formatTHB(pkgPrice)}${isDurFull ? ' (เต็ม)' : ''}</button>`;
                    })
                    .join('')}
                  ${
                    this.rentalType === 'daily'
                      ? `<select id="booking-duration-select" aria-label="เลือกจำนวนวันเช่าเพิ่มเติม" class="rounded-xl border border-[#DFB9C7] bg-white px-3 py-2 text-xs text-[#23191E] tabular-nums">
                          ${[...DAILY_PACKAGE_DURATIONS, 10, 14]
                            .map((d) => {
                              const pkgPrice = computeCameraRentalPrice(selectedCam, 'daily', d);
                              return `<option value="${d}" ${this.durationCount === d ? 'selected' : ''}>${d} วัน — ${formatTHB(pkgPrice)}</option>`;
                            })
                            .join('')}
                        </select>`
                      : `<select id="booking-duration-select" aria-label="เลือกชั่วโมงเช่า" class="sr-only">
                          ${getCameraHourlyDurations(selectedCam).map(
                            (d) => `<option value="${d}" ${this.durationCount === d ? 'selected' : ''}>${d} ชม.</option>`,
                          ).join('')}
                        </select>`
                  }
                </div>
              </div>

              <!-- Date Picker + 7-Day Quick Strip -->
              <div class="space-y-2">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <label for="booking-date-input" class="text-xs font-medium text-[#4A353F]">วันที่รับกล้อง</label>
                  <input id="booking-date-input" type="date" min="${getTodayDateKey()}" value="${escapeHtml(this.dateKey)}" class="rounded-xl border border-[#DFB9C7] bg-[#FFFDFD] px-3 py-1.5 text-xs font-medium text-[#23191E] tabular-nums" />
                </div>
                <div class="grid grid-cols-4 sm:grid-cols-7 gap-1.5">
                  ${getUpcomingQueueDays(selectedCam, getTodayDateKey(), this.getSlots(), 7)
                    .map((qd) => {
                      const isPickedDay = qd.dateKey === this.dateKey;
                      return `
                        <button type="button" data-pick-queue-day="${escapeHtml(qd.dateKey)}" class="rounded-xl border px-1.5 py-2 text-center text-[11px] transition-colors tabular-nums ${
                          isPickedDay
                            ? 'border-[#B9375E] bg-[#B9375E] text-white font-semibold'
                            : qd.status === 'full'
                              ? 'border-rose-200 bg-rose-50 text-rose-700 hover:border-rose-400'
                              : qd.status === 'partial'
                                ? 'border-amber-200 bg-amber-50 text-amber-800 hover:border-amber-400'
                                : 'border-emerald-200 bg-emerald-50/70 text-emerald-800 hover:border-emerald-400'
                        }">
                          <div>${escapeHtml(qd.shortLabel)}</div>
                          <div class="text-[10px] font-semibold">${
                            qd.status === 'full' ? 'เต็ม' : qd.status === 'partial' ? 'มีจอง' : 'ว่าง'
                          }</div>
                        </button>
                      `;
                    })
                    .join('')}
                </div>
              </div>

              <!-- Pickup Time -->
              <div class="space-y-1.5">
                <label class="block text-xs font-medium text-[#4A353F]">เวลารับกล้อง</label>
                <div class="grid grid-cols-2 gap-2">
                  <select id="booking-start-hour" aria-label="ชั่วโมงที่รับกล้อง" class="w-full rounded-xl border border-[#DFB9C7] bg-[#FFFDFD] px-3 py-2.5 text-sm text-[#23191E] tabular-nums">
                    ${OPERATING_HOURS.map((h) => {
                      const slots = this.getSlots();
                      const anyQuarterFits = OPERATING_MINUTES.some((m) => {
                        const r = computeReturnDateTime(
                          this.dateKey,
                          h,
                          this.rentalType,
                          this.durationCount,
                          m,
                        );
                        return (
                          countBookedUnitsForRange(selectedCam.id, r.startIso, r.endIso, slots) <
                          selectedCam.totalUnits
                        );
                      });
                      const isHourFull = selectedCamLocked || !anyQuarterFits;
                      return `<option value="${h}" ${this.startHour === h ? 'selected' : ''} ${isHourFull ? 'disabled' : ''}>${String(h).padStart(2, '0')} น.${isHourFull ? ' (เต็ม)' : ''}</option>`;
                    }).join('')}
                  </select>
                  <select id="booking-start-minute" aria-label="นาทีที่รับกล้อง" class="w-full rounded-xl border border-[#DFB9C7] bg-[#FFFDFD] px-3 py-2.5 text-sm text-[#23191E] tabular-nums">
                    ${OPERATING_MINUTES.map((m) => {
                      const r = computeReturnDateTime(
                        this.dateKey,
                        this.startHour,
                        this.rentalType,
                        this.durationCount,
                        m,
                      );
                      const overlapM = countBookedUnitsForRange(
                        selectedCam.id,
                        r.startIso,
                        r.endIso,
                        this.getSlots(),
                      );
                      const isMinFull = selectedCamLocked || overlapM >= selectedCam.totalUnits;
                      return `<option value="${m}" ${this.startMinute === m ? 'selected' : ''} ${isMinFull ? 'disabled' : ''}>:${String(m).padStart(2, '0')} น.${isMinFull ? ' (เต็ม)' : ''}</option>`;
                    }).join('')}
                  </select>
                </div>
              </div>

              <!-- Live Pickup / Return Time Display (Large & Clear) -->
              <div class="rounded-2xl border ${step1Unavailable ? 'border-rose-300 bg-rose-50/75' : 'border-[#E5B8C8] bg-[#FFF4F8]'} p-3.5 sm:p-4 space-y-2.5">
                <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span class="font-semibold text-[#5A444E]">สรุปวัน-เวลารับคืน (${this.durationCount} ${this.rentalType === 'hourly' ? 'ชม.' : 'วัน'})</span>
                  <span class="font-semibold ${step1Unavailable ? 'text-rose-700' : 'text-emerald-700'}">
                    ${selectedCamClosed ? 'ปิดรับคิว' : selectedCamLocked ? 'กำลังเช่าอยู่' : pricing.remainingUnitsForRange > 0 ? '✓ คิวว่างพร้อมจอง' : 'คิวเต็ม'}
                  </span>
                </div>
                <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div class="rounded-xl border border-[#EBCBD6] bg-white px-3.5 py-3 text-center sm:text-left">
                    <p class="text-xs font-semibold text-[#6E5660]">รับกล้อง</p>
                    <p class="text-sm sm:text-base font-semibold text-[#23191E] mt-0.5 leading-snug">${escapeHtml(pickupDateInfo.fullText)}</p>
                    <p class="font-display text-2xl sm:text-3xl font-extrabold text-[#23191E] tabular-nums leading-tight mt-0.5">${escapeHtml(startHourText)} น.</p>
                  </div>
                  <div class="rounded-xl border border-[#B9375E]/40 bg-white px-3.5 py-3 text-center sm:text-left">
                    <p class="text-xs font-semibold text-[#B9375E]">กำหนดคืน</p>
                    <p class="text-sm sm:text-base font-semibold text-[#23191E] mt-0.5 leading-snug">${escapeHtml(returnDateInfo.fullText)}</p>
                    <p class="font-display text-2xl sm:text-3xl font-extrabold text-[#B9375E] tabular-nums leading-tight mt-0.5">${escapeHtml(pricing.returnHourLabel)} น.</p>
                  </div>
                </div>
              </div>
              ${
                this.handoffMethod === 'shipping'
                  ? `<p class="text-[11px] text-[#9E2B4D] bg-[#FFF8FA] border border-[#F2DCE4] rounded-xl px-3 py-2 tabular-nums">
                      ส่งต่างจังหวัด (+${formatTHB(pricing.shippingFee)}): ส่งออก ${escapeHtml(formatThaiBookingDate(pricing.shippingTransit.shipOutDateKey).compactText)} · ถึงร้าน ${escapeHtml(formatThaiBookingDate(pricing.shippingTransit.storeArriveDateKey).compactText)} · ${escapeHtml(PROVINCIAL_RETURN_CUTOFF_RULE)}
                    </p>`
                  : ''
              }

              <!-- Collapsible 24-Hour Queue Grid -->
              <details class="border-t border-[#F2DCE4] pt-2.5">
                <summary class="cursor-pointer flex items-center justify-between text-xs font-semibold text-[#9E2B4D] hover:text-[#23191E] select-none list-none py-1">
                  <span>ดูตารางคิวว่างรายชั่วโมง (วันที่ ${escapeHtml(this.dateKey)})</span>
                  <span class="text-[11px]">แตะเปิด ▾</span>
                </summary>
                <div class="space-y-2.5 pt-2.5">
                  <div class="grid grid-cols-4 sm:grid-cols-6 gap-1.5">
                    ${OPERATING_HOURS.map((h) => {
                      const booked = countBookedUnitsAtHour(
                        selectedCam.id,
                        this.dateKey,
                        h,
                        this.getSlots(),
                      );
                      const free =
                        selectedCamLocked || selectedCamClosed
                          ? 0
                          : Math.max(0, selectedCam.totalUnits - booked);
                      const slotStartMs = new Date(
                        `${this.dateKey}T${String(h).padStart(2, '0')}:00:00`,
                      ).getTime();
                      const slotEndMs = slotStartMs + 60 * 60 * 1000;
                      const selStartMs = new Date(pricing.startIso).getTime();
                      const selEndMs = new Date(pricing.endIso).getTime();
                      const inSelectedRange =
                        this.rentalType === 'hourly' &&
                        slotStartMs < selEndMs &&
                        slotEndMs > selStartMs;
                      return `
                        <button type="button" data-pick-hour="${h}" class="rounded-lg border px-1.5 py-1.5 text-center text-[11px] transition-colors tabular-nums ${
                          free === 0
                            ? 'border-rose-300 bg-rose-100/80 text-rose-700 font-semibold cursor-not-allowed'
                            : inSelectedRange
                              ? 'border-[#B9375E] bg-[#B9375E] text-white font-semibold'
                              : 'border-[#EBCBD6] bg-[#FFFDFD] text-[#23191E] hover:border-[#B9375E]'
                        }" ${free === 0 ? 'disabled' : ''}>
                          <div>${String(h).padStart(2, '0')}:00</div>
                          <div class="text-[9px] ${free === 0 ? 'font-bold text-rose-700' : 'opacity-80'}">${free === 0 ? 'เต็ม' : 'ว่าง'}</div>
                        </button>
                      `;
                    }).join('')}
                  </div>
                  <div class="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px]">
                    <div class="rounded-lg border border-emerald-200 bg-emerald-50/70 px-3 py-1.5 text-emerald-900 tabular-nums">
                      <strong>ว่าง:</strong> ${escapeHtml(daySchedule.freeRangesLabel)}
                    </div>
                    <div class="rounded-lg border border-rose-200 bg-rose-50/70 px-3 py-1.5 text-rose-900 tabular-nums">
                      <strong>มีจอง:</strong> ${escapeHtml(daySchedule.bookedRangesLabel)}
                    </div>
                  </div>
                </div>
              </details>
            </div>

            <!-- ③ Summary, Handoff & Add-ons -->
            <div class="lg:col-span-5 rounded-2xl border border-[#EBCBD6] bg-[#FFF8FA] p-4 sm:p-5 space-y-4 text-xs">
              <div class="flex items-center gap-2.5 border-b border-[#EBCBD6] pb-3">
                <span class="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[#B9375E] text-xs font-bold text-white">3</span>
                <div>
                  <h3 class="font-display text-sm sm:text-base font-semibold text-[#23191E] leading-tight">สรุปยอด &amp; ของเสริม</h3>
                  <p class="text-[11px] text-[#6E5660]">เลือกวิธีรับกล้องและเช็กยอดรวมก่อนกดถัดไป</p>
                </div>
              </div>

              <!-- Handoff Method -->
              <div class="space-y-1.5">
                <div class="flex items-center justify-between gap-2">
                  <span class="font-medium text-[#23191E]">วิธีรับกล้อง</span>
                  <a href="${escapeHtml(mapUrl)}" target="_blank" rel="noopener noreferrer" class="text-[11px] font-semibold text-[#B9375E] underline underline-offset-2 hover:text-[#23191E]">แผนที่ร้าน ↗</a>
                </div>
                <div class="grid grid-cols-3 gap-1.5">
                  <button type="button" data-choose-booking-handoff="grab" class="rounded-xl border px-2 py-2.5 text-center transition-colors ${
                    this.handoffMethod === 'grab'
                      ? 'border-[#B9375E] bg-white font-semibold text-[#23191E] ring-1 ring-[#B9375E]/30'
                      : 'border-[#EBCBD6] bg-white/70 text-[#5A444E] hover:border-[#B9375E]'
                  }">
                    <div>Grab</div>
                    <div class="text-[10px] text-[#6E5660] mt-0.5">จ่ายไรเดอร์</div>
                  </button>
                  <button type="button" data-choose-booking-handoff="pickup" class="rounded-xl border px-2 py-2.5 text-center transition-colors ${
                    this.handoffMethod === 'pickup'
                      ? 'border-[#B9375E] bg-white font-semibold text-[#23191E] ring-1 ring-[#B9375E]/30'
                      : 'border-[#EBCBD6] bg-white/70 text-[#5A444E] hover:border-[#B9375E]'
                  }">
                    <div>มารับเอง</div>
                    <div class="text-[10px] text-emerald-700 mt-0.5">ฟรี (โคราช)</div>
                  </button>
                  <button type="button" data-choose-booking-handoff="shipping" class="rounded-xl border px-2 py-2.5 text-center transition-colors ${
                    this.handoffMethod === 'shipping'
                      ? 'border-[#B9375E] bg-white font-semibold text-[#23191E] ring-1 ring-[#B9375E]/30'
                      : 'border-[#EBCBD6] bg-white/70 text-[#5A444E] hover:border-[#B9375E]'
                  }">
                    <div>ส่ง ตจว.</div>
                    <div class="text-[10px] font-semibold text-[#B9375E] tabular-nums mt-0.5">+${formatTHB(pricing.provincialShippingFee)}</div>
                  </button>
                </div>
              </div>

              <!-- Optional Add-ons -->
              <div class="space-y-2">
                <p class="font-medium text-[#23191E]">ของเสริม (ไม่บังคับ)</p>
                ${(() => {
                  const maxExtraBat = Math.max(0, Math.min(4, selectedCam.batteriesAvailable - 1));
                  const safeBat = Math.min(this.extraBatteries, maxExtraBat);
                  return `
                    <select id="booking-extra-bat" aria-label="แบตเตอรี่เสริม" class="w-full rounded-xl border border-[#DFB9C7] bg-white px-3 py-2 text-xs text-[#23191E] tabular-nums">
                      ${[0, 1, 2, 3, 4]
                        .map((b) => {
                          const disabledOpt = b > maxExtraBat;
                          return `<option value="${b}" ${safeBat === b ? 'selected' : ''} ${disabledOpt ? 'disabled' : ''}>${
                            b === 0
                              ? 'แบตมาตรฐาน (มีให้แล้ว 1 ก้อน)'
                              : disabledOpt
                                ? `แบตเสริม +${b} ก้อน (ไม่พอ)`
                                : `เพิ่มแบตสำรอง +${b} ก้อน (+${formatTHB(b * 50)})`
                          }</option>`;
                        })
                        .join('')}
                    </select>
                  `;
                })()}

                <label class="flex items-center gap-2.5 rounded-xl border ${
                  pricing.effectiveRentReflex
                    ? 'border-[#B9375E] bg-white ring-1 ring-[#B9375E]/25'
                    : 'border-[#DFB9C7] bg-white'
                } p-2.5 ${pricing.over2DaysBonus ? 'cursor-default' : 'cursor-pointer hover:border-[#B9375E]'} transition-colors">
                  <input id="booking-rent-reflex" type="checkbox" ${pricing.effectiveRentReflex ? 'checked' : ''} ${pricing.over2DaysBonus ? 'disabled' : ''} class="accent-[#B9375E] shrink-0" />
                  <img src="${escapeHtml(this.getReflexDisplayImage(settings))}" alt="Reflex" referrerPolicy="no-referrer" class="h-10 w-10 rounded-lg object-cover border border-[#EBCBD6] shrink-0" />
                  <div class="min-w-0 flex-1 leading-tight">
                    <div class="flex items-center justify-between gap-1">
                      <span class="font-semibold text-[#23191E]">เช่า Reflex เพิ่ม</span>
                      <span class="font-semibold tabular-nums ${this.rentalType === 'daily' && this.durationCount >= 2 ? 'text-emerald-700' : 'text-[#B9375E]'}">
                        ${
                          this.rentalType === 'hourly'
                            ? '+฿30'
                            : this.durationCount >= 2
                              ? 'ฟรี ฿0'
                              : '+฿49'
                        }
                      </span>
                    </div>
                    <p class="text-[10px] text-[#6E5660] mt-0.5">2 วันขึ้นไปเช่าฟรี · เกิน 2 วันแถมพวงกุญแจสุ่ม</p>
                  </div>
                </label>
                ${
                  pricing.freeKeychainGift
                    ? `<div class="rounded-xl border border-emerald-300 bg-emerald-50 px-3 py-2 text-[11px] font-semibold text-emerald-900 flex items-center justify-between gap-2">
                        <span>โปรเกิน 2 วัน: รีเฟลกซ์ฟรี + แถมพวงกุญแจสุ่ม</span>
                        <span class="text-emerald-700 shrink-0">ฟรี ฿0</span>
                      </div>`
                    : ''
                }
              </div>

              <!-- Collapsible Loyalty Points & Promo Code (Auto-open when active) -->
              <details ${loyalty || this.appliedPromo || pricing.eligibleFreeSixth ? 'open' : ''} class="rounded-xl border border-[#EBCBD6] bg-white px-3 py-2.5 space-y-2.5">
                <summary class="cursor-pointer flex items-center justify-between gap-2 text-xs font-medium text-[#9E2B4D] hover:text-[#23191E] select-none list-none">
                  <span>มีแต้มสะสม หรือโค้ดส่วนลด?</span>
                  <span class="text-[11px]">แตะเพื่อใช้ ▾</span>
                </summary>
                <div class="space-y-2.5 pt-2 border-t border-[#F2DCE4]">
                  <div class="flex flex-wrap gap-1.5">
                    <input id="step2-quick-phone-input" type="tel" value="${escapeHtml(this.loyaltyPhoneInput || effectivePhone)}" placeholder="เบอร์โทรเพื่อเช็กแต้ม" class="flex-1 min-w-[130px] min-h-[40px] rounded-lg border border-[#DFB9C7] bg-[#FFFDFD] px-2.5 py-1.5 text-base sm:text-xs text-[#23191E] tabular-nums" />
                    <button id="step2-quick-phone-btn" type="button" ${this.isCheckingLoyalty ? 'disabled' : ''} class="min-h-[40px] rounded-lg bg-[#23191E] px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-[#B9375E] disabled:opacity-50 whitespace-nowrap">${this.isCheckingLoyalty ? 'เช็ก...' : 'เช็กแต้ม'}</button>
                  </div>
                  ${
                    loyalty
                      ? `<p class="text-[11px] font-semibold ${loyalty.found ? 'text-emerald-700' : 'text-[#6E5660]'} tabular-nums">
                          ${loyalty.found ? `มี ${loyalty.points} แต้ม · ${loyalty.stamps}/${pricing.stampsTarget} แสตมป์` : 'ยังไม่พบแต้มสะสมในระบบ'}
                        </p>`
                      : ''
                  }
                  <select id="booking-redeem-points-select" ${(loyalty?.points ?? 0) < 1 || pricing.activeFreeSixth || pricing.maxUsablePoints === 0 ? 'disabled' : ''} class="w-full min-h-[40px] rounded-lg border border-[#DFB9C7] bg-white px-2.5 py-1.5 text-xs text-[#23191E] tabular-nums disabled:opacity-50">
                    <option value="0" ${this.pointsToRedeem === 0 ? 'selected' : ''}>ไม่ใช้แต้ม (1 แต้ม = ${formatTHB(pricing.pointValue)})</option>
                    ${Array.from({ length: pricing.maxUsablePoints }, (_, idx) => idx + 1)
                      .map((pts) => {
                        const afterPromo = Math.max(0, pricing.subtotal - pricing.promoDiscount);
                        const disc = Math.min(afterPromo, pts * pricing.pointValue);
                        return `<option value="${pts}" ${this.pointsToRedeem === pts ? 'selected' : ''}>ใช้ ${pts} แต้ม (-${formatTHB(disc)})</option>`;
                      })
                      .join('')}
                  </select>
                  ${
                    pricing.eligibleFreeSixth
                      ? `<label class="flex items-center gap-2 rounded-lg border border-emerald-300 bg-emerald-50 p-2 text-[11px] text-emerald-900 cursor-pointer">
                          <input id="booking-free-sixth" type="checkbox" ${this.useFreeSixth ? 'checked' : ''} class="accent-[#B9375E]" />
                          <span>ใช้สิทธิ์เช่าฟรีครั้งที่ ${pricing.stampsTarget + 1} (ค่าเช่า ฿0)</span>
                        </label>`
                      : ''
                  }
                  <div class="flex flex-wrap gap-1.5">
                    <input id="booking-promo-input" type="text" value="${escapeHtml(this.promoInput)}" ${pricing.activeFreeSixth ? 'disabled' : ''} placeholder="โค้ดส่วนลดจากร้าน" class="flex-1 min-w-[130px] min-h-[40px] rounded-lg border border-[#DFB9C7] bg-[#FFFDFD] px-2.5 py-1.5 text-base sm:text-xs text-[#23191E] uppercase" />
                    <button id="booking-apply-promo-btn" type="button" ${pricing.activeFreeSixth || this.isApplyingPromo ? 'disabled' : ''} class="min-h-[40px] rounded-lg bg-[#B9375E] px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-[#9E2B4D] disabled:opacity-40">${this.isApplyingPromo ? 'ตรวจ...' : 'ใช้โค้ด'}</button>
                    ${
                      this.appliedPromo
                        ? `<button id="booking-clear-promo-btn" type="button" class="min-h-[40px] rounded-lg border border-[#DFB9C7] px-2.5 py-1.5 text-[11px] text-[#6E5660] hover:text-[#23191E]">ล้าง</button>`
                        : ''
                    }
                  </div>
                  <a href="${lineUrl}" target="_blank" rel="noopener noreferrer" class="inline-block text-[10px] text-[#9E2B4D] hover:underline">
                    ขอโค้ดส่วนลดทาง LINE ${escapeHtml(settings.lineId)} →
                  </a>
                </div>
              </details>

              <div class="rounded-xl border border-dashed border-[#D8A7B8] bg-white p-4 space-y-1.5 text-sm">
                <div class="flex justify-between text-[#6E5660]">
                  <span>ค่าเช่า (แพ็กเกจ ${this.durationCount} ${this.rentalType === 'hourly' ? 'ชั่วโมง' : 'วัน'})</span>
                  <span class="tabular-nums text-[#23191E]">${formatTHB(pricing.rentalSubtotal)}</span>
                </div>
                ${
                  pricing.batterySubtotal > 0
                    ? `<div class="flex justify-between text-[#6E5660]"><span>แบตเตอรี่เสริม (${this.extraBatteries} ก้อน × ฿50)</span><span class="tabular-nums text-[#23191E]">+${formatTHB(pricing.batterySubtotal)}</span></div>`
                    : ''
                }
                ${
                  pricing.effectiveRentReflex
                    ? `<div class="flex justify-between ${pricing.reflexFee === 0 ? 'text-emerald-700' : 'text-[#6E5660]'}">
                        <span>${pricing.over2DaysBonus ? 'เช่า Reflex สะท้อนแสงฟรี (เกิน 2 วัน)' : `เช่า Reflex เพิ่ม (${this.rentalType === 'hourly' ? 'รายชม.' : this.durationCount >= 2 ? '2 วัน+' : '1 วัน'})`}</span>
                        <span class="tabular-nums font-medium ${pricing.reflexFee === 0 ? 'text-emerald-700' : 'text-[#23191E]'}">${pricing.reflexFee === 0 ? 'ฟรี ฿0' : `+${formatTHB(pricing.reflexFee)}`}</span>
                      </div>`
                    : ''
                }
                ${
                  pricing.freeKeychainGift
                    ? `<div class="flex justify-between text-emerald-700"><span>ของแถมพิเศษ: พวงกุญแจสุ่ม</span><span class="font-semibold">ฟรี ฿0</span></div>`
                    : ''
                }
                ${
                  pricing.promoDiscount + pricing.pointsDiscount > 0
                    ? `<div class="flex justify-between text-emerald-700"><span>${pricing.activeFreeSixth ? 'สิทธิ์เช่าฟรีครั้งที่ ' + (pricing.stampsTarget + 1) : 'ส่วนลดโค้ด / แลกแต้ม'}</span><span class="tabular-nums">-${formatTHB(pricing.promoDiscount + pricing.pointsDiscount)}</span></div>`
                    : ''
                }
                ${
                  this.handoffMethod === 'shipping'
                    ? `<div class="flex justify-between text-[#9E2B4D]"><span>ค่าส่งต่างจังหวัด (ส่งก่อน 1 วัน)</span><span class="tabular-nums font-semibold">+${formatTHB(pricing.shippingFee)}</span></div>`
                    : ''
                }
                <div class="flex justify-between text-[#9E2B4D]">
                  <span>ค่ามัดจำกล้อง (คืนเมื่อส่งคืนครบ)</span>
                  <span class="tabular-nums font-semibold">+${formatTHB(pricing.depositFee)}</span>
                </div>
                <div class="flex justify-between border-t border-[#F2DCE4] pt-2 font-semibold text-[#23191E]">
                  <span>ยอดโอนชำระรวม</span>
                  <span class="font-display text-xl text-[#B9375E] tabular-nums">${formatTHB(pricing.totalPrice)}</span>
                </div>
              </div>

              ${
                step1Unavailable
                  ? `<div class="rounded-xl border border-rose-300 bg-rose-50 px-3.5 py-2.5 text-xs font-semibold text-rose-800 space-y-2">
                      <p>
                        ${
                          selectedCamClosed
                            ? `กล้อง ${escapeHtml(selectedCam.name)} ปิดรับคิวหน้าเว็บชั่วคราว กรุณาเลือกรุ่นอื่นค่ะ`
                            : selectedCamLocked
                              ? `กล้อง ${escapeHtml(selectedCam.name)} กำลังอยู่ระหว่างการเช่า (เต็ม)`
                              : this.rentalType === 'daily' && daySchedule.freeHours.length > 0
                                ? `วันที่ ${escapeHtml(this.dateKey)} มีคิวจองบางช่วงเวลา จึงเช่าเหมาเต็มวันไม่ได้ (เหลือช่วงว่าง ${escapeHtml(daySchedule.freeRangesLabel)})`
                                : `ช่วงวันและเวลาที่เลือกคิวเต็มแล้ว กรุณาเปลี่ยนวัน เวลา หรือรุ่นกล้อง`
                        }
                      </p>
                      ${
                        this.rentalType === 'daily' &&
                        !selectedCamClosed &&
                        !selectedCamLocked &&
                        daySchedule.freeHours.length > 0
                          ? `<button type="button" data-switch-hourly-available="1" class="inline-flex items-center rounded-full bg-[#B9375E] px-4 py-1.5 text-xs font-semibold text-white hover:bg-[#9E2B4D] transition-colors">
                              สลับเป็นเช่ารายชั่วโมงช่วงเวลาที่ว่าง →
                            </button>`
                          : ''
                      }
                    </div>`
                  : ''
              }

              <button type="button" data-go-step="2" ${step1Unavailable ? 'disabled' : ''} class="w-full min-h-[48px] rounded-full bg-[#B9375E] px-6 py-3 text-sm font-semibold text-white hover:bg-[#9E2B4D] transition-colors disabled:opacity-40 disabled:cursor-not-allowed">
                ${selectedCamClosed ? 'รุ่นนี้ปิดรับคิวชั่วคราว' : step1Unavailable ? 'คิวเต็ม (เปลี่ยนวัน/เวลา/รุ่นกล้อง)' : 'ถัดไป: กรอกข้อมูล & ยืนยันบิล →'}
              </button>
            </div>
          </div>
        </div>
      `;
    }

    // Step 2 (Unified Single-Page Checkout): Handoff + Info + Uploads + QR + Confirm
    const allAgreementsChecked =
      this.damageLiabilityAccepted &&
      this.socialVerifiedAccepted &&
      this.lineContacted &&
      this.rulesAccepted &&
      this.pdpaConsentAccepted;

    return `
      <form id="customer-booking-form" novalidate class="space-y-5">
        <!-- Compact Header + Large Pickup / Return Schedule Summary -->
        <div class="rounded-2xl border border-[#DFB9C7] bg-[#FFF5F8] p-3.5 sm:p-4 space-y-3">
          <div class="flex flex-wrap items-center justify-between gap-3">
            <div class="flex items-center gap-3 min-w-0">
              ${
                getCameraDisplayImage(selectedCam)
                  ? `<img src="${escapeHtml(getCameraDisplayImage(selectedCam))}" alt="${escapeHtml(selectedCam.name)}" referrerPolicy="no-referrer" class="h-12 w-[72px] rounded-xl object-contain border border-[#EBCBD6] bg-white shrink-0" />`
                  : `<div class="h-12 w-[72px] rounded-xl border border-[#EBCBD6] overflow-hidden shrink-0">${renderCameraImageOrBlank(selectedCam, { hint: 'รอรูป' })}</div>`
              }
              <div class="min-w-0">
                <p class="font-display text-sm sm:text-base font-bold text-[#23191E] truncate">
                  ${escapeHtml(selectedCam.name)} · ${this.durationCount} ${this.rentalType === 'hourly' ? 'ชม.' : 'วัน'}
                </p>
                <p class="text-sm font-bold text-[#B9375E] tabular-nums">
                  ยอดรวม ${formatTHB(pricing.totalPrice)}
                </p>
              </div>
            </div>
            <button type="button" data-go-step="1" class="rounded-full border border-[#DFB9C7] bg-white px-3.5 py-1.5 text-xs font-semibold text-[#9E2B4D] hover:border-[#B9375E] whitespace-nowrap shrink-0">
              ‹ เปลี่ยนรุ่น / วันเวลา
            </button>
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <div class="rounded-xl border border-[#EBCBD6] bg-white px-3.5 py-2.5 flex items-center justify-between gap-3 sm:block">
              <div class="min-w-0">
                <p class="text-[11px] font-semibold text-[#6E5660]">รับกล้อง</p>
                <p class="text-xs sm:text-sm font-semibold text-[#23191E] leading-snug">${escapeHtml(pickupDateInfo.fullText)}</p>
              </div>
              <p class="font-display text-2xl sm:text-3xl font-extrabold text-[#23191E] tabular-nums leading-tight shrink-0 sm:mt-0.5">${escapeHtml(startHourText)} น.</p>
            </div>
            <div class="rounded-xl border border-[#B9375E]/40 bg-white px-3.5 py-2.5 flex items-center justify-between gap-3 sm:block">
              <div class="min-w-0">
                <p class="text-[11px] font-semibold text-[#B9375E]">กำหนดคืน</p>
                <p class="text-xs sm:text-sm font-semibold text-[#23191E] leading-snug">${escapeHtml(returnDateInfo.fullText)}</p>
              </div>
              <p class="font-display text-2xl sm:text-3xl font-extrabold text-[#B9375E] tabular-nums leading-tight shrink-0 sm:mt-0.5">${escapeHtml(pricing.returnHourLabel)} น.</p>
            </div>
          </div>
        </div>

        ${
          pricing.remainingUnitsForRange === 0 || selectedCamLocked
            ? `<div id="step2-shipping-conflict-alert" role="alert" class="rounded-2xl border-2 border-rose-400 bg-rose-50 px-4 py-3 text-xs font-semibold text-rose-900">
                ⚠️ ช่วงวันรับ-คืนที่เลือกซ้อนกับคิวอื่น${this.handoffMethod === 'shipping' ? ' (ต่างจังหวัดต้องเผื่อวันส่งไป-กลับ)' : ''} — กรุณาเปลี่ยนวันหรือเลือก Grab / มารับเองค่ะ
              </div>`
            : ''
        }

        <div class="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          <!-- Left: Handoff + Customer Info + Uploads + Single Agreement -->
          <div class="lg:col-span-7 space-y-4">
            <!-- ① Handoff / Pickup Method -->
            <div class="rounded-2xl border border-[#EBCBD6] bg-[#FFF8FA] p-4 space-y-2.5">
              <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span class="flex items-center gap-2 font-display text-sm font-semibold text-[#23191E]">
                  <span class="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[#B9375E] text-[11px] font-bold text-white">1</span>
                  วิธีรับ-ส่งกล้อง
                </span>
                <div class="flex items-center gap-3 text-[11px]">
                  <button type="button" data-open-pickup-map="1" class="font-semibold text-[#9E2B4D] underline underline-offset-2 hover:text-[#23191E]">แผนที่บ้าน 90/1</button>
                  <a href="${escapeHtml(mapUrl)}" target="_blank" rel="noopener noreferrer" class="font-semibold text-[#B9375E] underline underline-offset-2 hover:text-[#23191E]">Maps ↗</a>
                </div>
              </div>
              <div class="grid grid-cols-3 gap-2 text-xs">
                <button type="button" data-choose-booking-handoff="grab" class="rounded-xl border px-2.5 py-2.5 text-center transition-colors ${
                  this.handoffMethod === 'grab'
                    ? 'border-[#B9375E] bg-white font-semibold text-[#23191E] ring-2 ring-[#B9375E]/25'
                    : 'border-[#DFB9C7] bg-white/80 text-[#5A444E] hover:border-[#B9375E]'
                }">
                  <div class="font-semibold leading-tight">Grab</div>
                  <div class="text-[10px] text-[#6E5660] mt-0.5">จ่ายไรเดอร์</div>
                </button>
                <button type="button" data-choose-booking-handoff="pickup" class="rounded-xl border px-2.5 py-2.5 text-center transition-colors ${
                  this.handoffMethod === 'pickup'
                    ? 'border-[#B9375E] bg-white font-semibold text-[#23191E] ring-2 ring-[#B9375E]/25'
                    : 'border-[#DFB9C7] bg-white/80 text-[#5A444E] hover:border-[#B9375E]'
                }">
                  <div class="font-semibold leading-tight">มารับเอง</div>
                  <div class="text-[10px] text-emerald-700 mt-0.5">ฟรี (โคราช)</div>
                </button>
                <button type="button" data-choose-booking-handoff="shipping" class="rounded-xl border px-2.5 py-2.5 text-center transition-colors ${
                  this.handoffMethod === 'shipping'
                    ? 'border-[#B9375E] bg-white font-semibold text-[#23191E] ring-2 ring-[#B9375E]/25'
                    : 'border-[#DFB9C7] bg-white/80 text-[#5A444E] hover:border-[#B9375E]'
                }">
                  <div class="font-semibold leading-tight">ส่ง ตจว.</div>
                  <div class="text-[10px] font-semibold text-[#B9375E] tabular-nums mt-0.5">+${formatTHB(pricing.provincialShippingFee)}</div>
                </button>
              </div>
              ${
                this.handoffMethod === 'shipping'
                  ? `<p class="text-[11px] text-[#9E2B4D] bg-white/80 rounded-xl px-3 py-2 tabular-nums">
                      ส่งออก ${escapeHtml(formatThaiBookingDate(pricing.shippingTransit.shipOutDateKey).compactText)} · ถึง ${escapeHtml(formatThaiBookingDate(pricing.shippingTransit.receiveDateKey).compactText)} · ส่งคืน ${escapeHtml(formatThaiBookingDate(pricing.shippingTransit.returnShipDateKey).compactText)} (ถึงร้าน ${escapeHtml(formatThaiBookingDate(pricing.shippingTransit.storeArriveDateKey).compactText)}) · ${escapeHtml(PROVINCIAL_RETURN_CUTOFF_RULE)}
                    </p>`
                  : ''
              }
            </div>

            <!-- ② Customer Details -->
            <div id="customer-info-section" class="rounded-2xl border border-[#EBCBD6] bg-white p-4 space-y-3">
              <div class="flex items-center justify-between gap-2">
                <p class="flex items-center gap-2 font-display text-sm font-semibold text-[#23191E]">
                  <span class="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[#B9375E] text-[11px] font-bold text-white">2</span>
                  ข้อมูลผู้เช่า
                </p>
                <button type="button" id="step3-quick-phone-btn" class="text-[11px] font-semibold text-[#B9375E] underline underline-offset-2 hover:text-[#23191E]">เช็กแต้ม/บัตรเดิมด้วยเบอร์โทร</button>
              </div>
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label class="block text-[11px] text-[#6E5660] mb-1">${this.handoffMethod === 'shipping' ? 'ชื่อ-นามสกุลผู้รับ *' : 'ชื่อ-นามสกุล (ตรงบัตร) *'}</label>
                  <input type="text" name="customerName" required value="${escapeHtml(effectiveName)}" placeholder="เช่น นภัสสร ใจดี" class="w-full min-h-[42px] rounded-xl border border-[#DFB9C7] bg-[#FFFDFD] px-3 py-2 text-base sm:text-sm text-[#23191E]" />
                </div>
                <div>
                  <label class="block text-[11px] text-[#6E5660] mb-1">เบอร์โทรติดต่อ *</label>
                  <input type="tel" name="phone" required minlength="8" maxlength="20" value="${escapeHtml(effectivePhone)}" placeholder="08x-xxx-xxxx" class="w-full min-h-[42px] rounded-xl border border-[#DFB9C7] bg-[#FFFDFD] px-3 py-2 text-base sm:text-sm text-[#23191E] tabular-nums" />
                </div>
                <div>
                  <label class="block text-[11px] text-[#9E2B4D] font-semibold mb-1">เบอร์ผู้ปกครอง 1 เบอร์ *</label>
                  <input type="tel" name="guardianPhone" required minlength="8" maxlength="20" value="${escapeHtml(this.guardianPhone)}" placeholder="08x-xxx-xxxx" class="w-full min-h-[42px] rounded-xl border border-[#B9375E]/40 bg-[#FFFDFD] px-3 py-2 text-base sm:text-sm text-[#23191E] tabular-nums" />
                </div>
                <input type="hidden" name="socialPlatform" value="IG" />
                <div class="grid grid-cols-2 gap-2">
                  <div>
                    <label class="block text-[11px] text-[#9E2B4D] font-semibold mb-1">IG *</label>
                    <input type="text" name="socialHandle" required value="${escapeHtml(this.socialHandle)}" placeholder="@your_ig" class="w-full min-h-[42px] rounded-xl border border-[#DFB9C7] bg-[#FFFDFD] px-3 py-2 text-base sm:text-sm text-[#23191E]" />
                  </div>
                  <div>
                    <label class="block text-[11px] text-[#9E2B4D] font-semibold mb-1">Facebook *</label>
                    <input type="text" name="facebookHandle" required value="${escapeHtml(this.facebookHandle)}" placeholder="ชื่อเฟซบุ๊ก" class="w-full min-h-[42px] rounded-xl border border-[#DFB9C7] bg-[#FFFDFD] px-3 py-2 text-base sm:text-sm text-[#23191E]" />
                  </div>
                </div>
              </div>
              <div>
                <label class="block text-[11px] text-[#6E5660] mb-1">${
                  this.handoffMethod === 'shipping'
                    ? 'ที่อยู่จัดส่งพัสดุ (บ้านเลขที่ / ตำบล / อำเภอ / จังหวัด / รหัสไปรษณีย์) *'
                    : this.handoffMethod === 'pickup'
                      ? 'หมายเหตุ / จุดนัดรับ (เว้นว่างได้)'
                      : 'จุดรับ-ส่ง Grab / ที่อยู่ปัจจุบัน (โคราช) *'
                }</label>
                <textarea name="customerAddress" ${this.handoffMethod === 'pickup' ? '' : 'required'} minlength="${this.handoffMethod === 'shipping' ? '10' : this.handoffMethod === 'pickup' ? '0' : '2'}" maxlength="300" rows="2" placeholder="${
                  this.handoffMethod === 'shipping'
                    ? 'เช่น 99/12 ถ.นิมมาน ต.สุเทพ อ.เมือง จ.เชียงใหม่ 50200'
                    : this.handoffMethod === 'pickup'
                      ? 'มารับเองบ้าน 90/1 ตรงข้ามร้านเคบับ (เว้นว่างได้)'
                      : 'บ้านเลขที่ / หอพัก / จุดปักหมุด Grab...'
                }" class="w-full rounded-xl border border-[#DFB9C7] bg-[#FFFDFD] px-3 py-2 text-base sm:text-sm text-[#23191E]">${escapeHtml(this.customerAddress)}</textarea>
              </div>
            </div>

            <!-- ③ Evidence Photos via LINE @960njzha Only (Privacy Protection) -->
            <div id="doc-uploads-section" class="rounded-2xl border-2 border-[#06C755]/60 bg-emerald-50/80 p-4 space-y-3">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <p class="flex items-center gap-2 font-display text-sm font-semibold text-emerald-950">
                  <span class="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[#06C755] text-[11px] font-bold text-white">3</span>
                  การส่งรูปหลักฐานยืนยันตัวตน &amp; สลิป
                </p>
                <span class="text-[11px] font-semibold text-[#059440]">ไม่เก็บ/ไม่แสดงรูปบนหน้าเว็บ</span>
              </div>
              <p class="text-xs font-bold text-emerald-950 leading-relaxed">
                ต้องส่งรูปหลักฐาน (บัตรประชาชน, เซลฟี่คู่บัตร, สลิป) ใน LINE @960njzha เท่านั้น
              </p>
              <p class="text-[11px] text-emerald-900/90 leading-relaxed">
                เพื่อความเป็นส่วนตัวของลูกค้า หน้าเว็บจะบันทึกเฉพาะข้อมูลการจอง (รุ่นกล้อง, ชื่อ, เบอร์, โปรไฟล์ในโซเชียล, รอบรับ/ส่ง, ยอดเช่า, มัดจำ) และไม่รับอัปโหลดหรือแสดงรูปหลักฐานบนหน้าสาธารณะ หลังกดยืนยันจองแล้วสามารถกดปุ่มเปิด LINE @960njzha ที่แนบสรุปคิวไว้ให้ได้เลยค่ะ
              </p>
              <div class="flex flex-wrap items-center gap-2">
                <a
                  href="${escapeHtml(this.buildLineFallbackSummary(settings, selectedCam, pricing, 'เตรียมส่งรูปหลักฐานใน LINE', '').lineMessageUrl)}"
                  target="_blank"
                  rel="noopener noreferrer"
                  data-open-line-evidence-preview="1"
                  class="min-h-[42px] inline-flex items-center justify-center rounded-full bg-[#06C755] px-4 py-2 text-xs font-semibold text-white hover:bg-[#05b14c] shadow-xs"
                >
                  เปิด LINE @960njzha พร้อมสรุปคิว ↗
                </a>
                <span class="text-[11px] text-emerald-800">(ส่งรูปหลักฐานได้ในแชทนี้เท่านั้น)</span>
              </div>
            </div>

            <!-- ④ Single Unified Agreement Box -->
            <div id="all-agreements-section" class="rounded-2xl border-2 ${allAgreementsChecked ? 'border-emerald-300 bg-emerald-50/50' : 'border-[#DFB9C7] bg-[#FFF8FA]'} p-4 space-y-2.5 text-xs transition-all">
              <label class="flex items-start gap-3 cursor-pointer touch-manipulation">
                <input type="checkbox" name="acceptAllAgreements" ${allAgreementsChecked ? 'checked' : ''} required class="mt-0.5 h-5 w-5 shrink-0 accent-[#B9375E]" />
                <span class="leading-relaxed text-[#23191E]">
                  <strong class="inline-flex items-center gap-1.5 text-[#9E2B4D]"><span class="inline-flex h-5 w-5 items-center justify-center rounded-full bg-[#B9375E] text-[11px] font-bold text-white">4</span>ยอมรับข้อตกลงทั้งหมดก่อนออกตั๋ว *</strong><br />
                  <span class="text-[11px] text-[#4A353F]">
                    ชดใช้ค่าเสียหายทุกกรณีหากกล้องเสียหายและเช็กสภาพก่อน–หลังใช้ · ข้อมูล IG/FB/ผู้ปกครองและเอกสารเป็นความจริง · พร้อมส่งตั๋วทาง LINE ${escapeHtml(settings.lineId)} · ยอมรับกฎการเช่าและนโยบาย PDPA
                  </span>
                </span>
              </label>
              <details class="text-[11px] text-[#5A444E] border-t border-[#EBCBD6] pt-2">
                <summary class="cursor-pointer font-semibold text-[#9E2B4D] hover:text-[#23191E] select-none">
                  อ่านกฎในการเช่าทั้งหมด (ส่งช้าไม่เกิน 30 นาที • ปรับ 100.-)
                </summary>
                <ol class="list-decimal pl-4 mt-2 space-y-1 text-[#4A353F] leading-relaxed">
                  ${rules.map((r) => `<li>${escapeHtml(r)}</li>`).join('')}
                </ol>
              </details>
            </div>
          </div>

          <!-- Right: Scan-to-Pay Box + Compact Ticket Summary + Confirm Submit -->
          <div class="lg:col-span-5 space-y-4">
            ${this.renderScanPayCard(settings, pricing.totalPrice, pricing.depositFee)}

            <div class="rounded-2xl border-2 border-dashed border-[#D8A7B8] bg-[#FFF8FA] p-4 space-y-1.5 text-xs">
              <div class="flex justify-between gap-2 text-[#5A444E]">
                <span>${escapeHtml(selectedCam.name)} (${this.durationCount} ${this.rentalType === 'hourly' ? 'ชม.' : 'วัน'})</span>
                <span class="font-semibold text-[#23191E] tabular-nums">${formatTHB(pricing.rentalSubtotal)}</span>
              </div>
              ${
                pricing.batterySubtotal > 0
                  ? `<div class="flex justify-between gap-2 text-[#5A444E]"><span>แบตเสริม (${this.extraBatteries} ก้อน)</span><span class="tabular-nums">+${formatTHB(pricing.batterySubtotal)}</span></div>`
                  : ''
              }
              ${
                pricing.effectiveRentReflex
                  ? `<div class="flex justify-between gap-2 ${pricing.reflexFee === 0 ? 'text-emerald-700' : 'text-[#5A444E]'}"><span>รีเฟลกซ์</span><span class="tabular-nums">${pricing.reflexFee === 0 ? 'ฟรี ฿0' : `+${formatTHB(pricing.reflexFee)}`}</span></div>`
                  : ''
              }
              ${
                pricing.promoDiscount + pricing.pointsDiscount > 0
                  ? `<div class="flex justify-between gap-2 text-emerald-700"><span>ส่วนลดโค้ด / แต้ม</span><span class="tabular-nums">-${formatTHB(pricing.promoDiscount + pricing.pointsDiscount)}</span></div>`
                  : ''
              }
              ${
                this.handoffMethod === 'shipping'
                  ? `<div class="flex justify-between gap-2 text-[#9E2B4D]"><span>ค่าส่งต่างจังหวัด</span><span class="font-semibold tabular-nums">+${formatTHB(pricing.shippingFee)}</span></div>`
                  : ''
              }
              <div class="flex justify-between gap-2 text-[#9E2B4D]">
                <span>ค่ามัดจำ (คืนเมื่อส่งครบ)</span>
                <span class="font-semibold tabular-nums">+${formatTHB(pricing.depositFee)}</span>
              </div>
              <div class="flex justify-between border-t border-[#EBCBD6] pt-2 font-semibold text-[#23191E]">
                <span>ยอดโอนชำระรวม</span>
                <span class="font-display text-xl text-[#B9375E] tabular-nums">${formatTHB(pricing.totalPrice)}</span>
              </div>
            </div>

            <div id="step2-checklist-container" class="space-y-3">
              ${this.renderStep2ChecklistBoxHtml()}
            </div>

            <button
              type="button"
              id="confirm-ticket-submit-btn"
              ${this.isSubmitting || pricing.remainingUnitsForRange === 0 || selectedCam.isActive === false ? 'disabled' : ''}
              class="w-full min-h-[50px] touch-manipulation cursor-pointer rounded-full bg-[#B9375E] px-6 py-3.5 text-sm font-semibold text-white hover:bg-[#9E2B4D] active:scale-[0.99] disabled:opacity-50 disabled:cursor-not-allowed transition-colors shadow-sm"
            >
              ${
                this.isSubmitting
                  ? 'กำลังออกตั๋ว...'
                  : selectedCam.isActive === false
                    ? 'รุ่นนี้ปิดรับคิวชั่วคราว'
                    : pricing.remainingUnitsForRange === 0
                      ? 'ช่วงเวลาที่เลือกคิวเต็มแล้ว'
                      : `ยืนยันบิล & ออกตั๋วเลย (${formatTHB(pricing.totalPrice)})`
              }
            </button>
          </div>
        </div>
      </form>
    `;
  }

  render(): string {
    const cameras = this.getCameras();
    if (this.selectedCameraId && !cameras.some((c) => c.id === this.selectedCameraId)) {
      this.selectedCameraId = '';
    }
    const todayKey = getTodayDateKey();
    if (!this.dateKey || this.dateKey < todayKey) {
      this.dateKey = todayKey;
    }
    const seeded = this.getCamerasSeeded();
    const settings = this.getSettings();
    const loyalty = this.loyaltySummary;
    const selectedCam = this.getSelectedCamera();
    const pricing = this.computePricing(selectedCam, loyalty, settings);
    const rules = this.getRulesList(settings);
    const stamps = loyalty?.stamps ?? 0;

    const visibleCameras =
      this.categoryFilter === 'all'
        ? cameras
        : cameras.filter((c) => c.category === this.categoryFilter);

    const lineUrl = `https://line.me/R/ti/p/${encodeURIComponent(settings.lineId)}`;
    const igHandleClean = settings.igHandle.replace(/^@/, '');
    const igUrl = `https://www.instagram.com/${encodeURIComponent(igHandleClean)}/`;
    const mapUrl = this.getStoreMapUrl(settings);

    return `
      <div class="min-h-screen overflow-x-hidden bg-[#FCF0F4] text-[#23191E]">
        ${this.renderInAppBrowserModal()}
        <!-- Top Navigation Bar (Strict 3-zone contract) -->
        <header class="sticky top-0 z-30 border-b border-[#EBCBD6] bg-[#FCF0F4]/95 backdrop-blur-md">
          <div class="mx-auto flex max-w-[1320px] items-center justify-between gap-4 sm:gap-8 px-4 sm:px-6 py-3.5">
            <!-- Zone 1: Brand Wordmark (Hidden 5-click staff trigger) -->
            <button id="brand-wordmark-btn" type="button" class="text-left font-display text-xl sm:text-2xl font-bold tracking-tight text-[#23191E] whitespace-nowrap shrink-0 select-none">
              thebunny <span class="italic text-[#B9375E]">cammy</span>
            </button>

            <!-- Zone 2: Clean single-line text nav links -->
            <nav class="hidden lg:flex items-center gap-6 text-sm font-medium text-[#5A444E]">
              <a href="#catalog" class="hover:text-[#B9375E] hover:underline underline-offset-4 transition-colors whitespace-nowrap shrink-0">รุ่นกล้อง &amp; ราคา</a>
              <a href="#booking" class="hover:text-[#B9375E] hover:underline underline-offset-4 transition-colors whitespace-nowrap shrink-0">จองคิวกล้อง</a>
              <a href="#pickup-map" class="hover:text-[#B9375E] hover:underline underline-offset-4 transition-colors whitespace-nowrap shrink-0">วิธีรับ-ส่ง</a>
              <a href="#usage-guide" class="hover:text-[#B9375E] hover:underline underline-offset-4 transition-colors whitespace-nowrap shrink-0">วิธีใช้งาน &amp; ค่าปรับ</a>
              <a href="#loyalty" class="hover:text-[#B9375E] hover:underline underline-offset-4 transition-colors whitespace-nowrap shrink-0">เช็กแต้ม &amp; ส่งรูปกล้อง</a>
            </nav>

            <!-- Zone 3: 1 Primary CTA -->
            <div class="flex items-center gap-2 shrink-0">
              <a href="#booking" class="min-h-[40px] inline-flex items-center rounded-full bg-[#B9375E] px-4 sm:px-5 py-2 text-xs font-semibold text-white hover:bg-[#9E2B4D] transition-colors whitespace-nowrap shrink-0">
                จองคิวกล้องเลย
              </a>
            </div>
          </div>
        </header>

        <!-- Editorial Boutique Hero Section -->
        <section class="border-b border-[#EBCBD6] bg-gradient-to-b from-[#FFF9FB] to-[#FCF0F4]">
          <div class="mx-auto grid max-w-[1320px] grid-cols-1 lg:grid-cols-12 items-stretch gap-8 px-6 py-10 lg:py-14">
            <div class="lg:col-span-6 flex flex-col justify-center space-y-6">
              <div class="flex items-center gap-2 text-xs font-semibold tracking-wide text-[#9E2B4D]">
                ${this.renderBunnyCrestSvg()}
                <span>เช่ากล้องดิจิทัล โคราช · Grab · ส่งทั่วไทย</span>
              </div>

              <h1 class="font-display text-2xl sm:text-3xl font-semibold tracking-tight text-[#23191E] leading-snug text-balance max-w-xl">
                ถ่ายรูปสวยฟีล Y2K ผิวใสเปิดแฟลชฉ่ำ พร้อมใช้งานทันที
              </h1>

              <p class="text-sm sm:text-base text-[#5A444E] leading-relaxed max-w-xl">
                รวมกล้อง Canon ดิจิทัล &amp; iPhone ${cameras.length} รุ่นที่สายคาเฟ่และคอนเทนต์เลือกใช้ จัดเซ็ตพร้อมใช้งาน — เช็กคิวว่างแบบเรียลไทม์แล้วออกตั๋วส่ง LINE ร้านได้เลย
              </p>

              <div class="flex flex-wrap items-center gap-3 pt-1">
                <a href="#catalog" class="rounded-full bg-[#B9375E] px-7 py-3 text-sm font-semibold text-white shadow-sm hover:bg-[#9E2B4D] transition-colors whitespace-nowrap shrink-0">
                  เลือกกล้อง &amp; เช็กคิวว่าง
                </a>
                <button type="button" data-open-poster-modal="1" class="rounded-full border border-[#DFB9C7] bg-white px-5 py-3 text-sm font-medium text-[#23191E] hover:border-[#B9375E] transition-colors whitespace-nowrap shrink-0">
                  ดูโปสเตอร์ราคาทั้งหมด
                </button>
                <a href="${lineUrl}" target="_blank" rel="noopener noreferrer" class="text-xs font-semibold text-[#06C755] hover:underline underline-offset-4 px-2 py-2 whitespace-nowrap shrink-0">
                  สอบถาม LINE ${escapeHtml(settings.lineId)} →
                </a>
              </div>

              <div class="grid grid-cols-3 gap-4 pt-5 border-t border-[#EBCBD6] text-xs">
                <div>
                  <p class="text-[#6E5660]">เรทเริ่มต้นรายชม. / รายวัน</p>
                  <p class="mt-1 font-display text-sm sm:text-base font-bold text-[#B9375E] tabular-nums">฿49/ชม. (iPhone) · ฿100/3 ชม. (IXUS)</p>
                </div>
                <div>
                  <p class="text-[#6E5660]">โปรเช่าเกิน 2 วัน</p>
                  <p class="mt-1 font-display text-base sm:text-lg font-bold text-[#23191E] tabular-nums">เช่ารีเฟลกซ์ฟรี + แถมพวงกุญแจ</p>
                </div>
                <div>
                  <p class="text-[#6E5660]">สะสมแต้ม &amp; แสตมป์</p>
                  <p class="mt-1 font-display text-base sm:text-lg font-bold text-[#23191E] tabular-nums">ครบ ${pricing.stampsTarget} ครั้ง ฟรีครั้งที่ ${pricing.stampsTarget + 1}</p>
                </div>
              </div>
            </div>

            <div class="lg:col-span-6 flex flex-col justify-between overflow-hidden rounded-3xl border border-[#DFB9C7] bg-[#FCEEF3] shadow-sm">
              <div class="flex items-center justify-between px-5 pt-4 pb-2 text-xs text-[#6E5660]">
                <span class="font-semibold text-[#9E2B4D]">กล้องที่มีจริงพร้อมให้เช่าของทางร้าน</span>
                <span class="tabular-nums">${cameras.filter((c) => c.isActive !== false).length} / ${cameras.length} รุ่น</span>
              </div>
              <div class="flex-1 px-3 pb-3 pt-1 bg-[#FAF2F5]">
                <div class="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-4 xl:grid-cols-5 gap-1.5 sm:gap-2">
                  ${cameras
                    .filter((c) => c.isActive !== false)
                    .map(
                      (c) => `
                        <button
                          type="button"
                          data-select-cam="${escapeHtml(c.id)}"
                          title="${escapeHtml(c.name)}"
                          class="group overflow-hidden rounded-xl border border-[#EBCBD6] bg-white hover:border-[#B9375E] transition-colors flex flex-col"
                        >
                          <div class="w-full aspect-[4/3] bg-[#FAF2F5] overflow-hidden flex items-center justify-center">
                            ${renderCameraImageOrBlank(c, { hint: c.name, imgClass: 'h-full w-full object-contain p-0.5 group-hover:scale-105 transition-transform' })}
                          </div>
                          <span class="w-full truncate px-1 py-0.5 text-[9px] font-semibold text-[#23191E] text-center bg-white">${escapeHtml(c.name.replace(/^Canon\s+/i, ''))}</span>
                        </button>
                      `,
                    )
                    .join('')}
                </div>
              </div>
              <div class="bg-[#23191E] px-5 py-4 flex flex-wrap items-center justify-between gap-3">
                <div>
                  <p class="text-[11px] text-[#F9D5E2]">โทนฟิล์ม · แฟลชผิวเนียน · เช็กสภาพก่อนส่งทุกเครื่อง</p>
                  <p class="font-display text-sm sm:text-base font-semibold text-white">Canon IXY / IXUS / A-Series &amp; iPhone — ตามสต็อกจริง</p>
                </div>
                <div class="flex flex-wrap gap-2">
                  <button type="button" data-open-poster-modal="1" class="rounded-full border border-white/30 bg-white/10 px-4 py-2 text-xs font-medium text-white hover:bg-[#B9375E] transition-colors whitespace-nowrap shrink-0">
                    ดูตารางราคาร้าน
                  </button>
                  <button id="hero-open-xr-btn" class="rounded-full border border-white/30 bg-white/10 px-4 py-2 text-xs font-medium text-white hover:bg-[#B9375E] transition-colors whitespace-nowrap shrink-0">
                    ชมกล้อง 3D / XR
                  </button>
                </div>
              </div>
            </div>
          </div>

        </section>

        <!-- Camera Catalog Section -->
        <section id="catalog" class="mx-auto max-w-[1320px] px-6 py-12 space-y-8">
          <div class="flex flex-wrap items-end justify-between gap-4">
            <div>
              <p class="text-xs font-semibold text-[#9E2B4D]">Camera Lineup &amp; Real-Time Queue</p>
              <h2 class="font-display text-xl sm:text-2xl font-semibold text-[#23191E] mt-1">เลือกรุ่นกล้องคู่ใจที่เหมาะกับลุคของคุณ</h2>
            </div>

            <div class="flex flex-wrap items-center gap-2">
              <div class="flex flex-wrap items-center gap-1 rounded-xl border border-[#DFB9C7] bg-white p-1">
                ${(['all', ...Array.from(new Set(cameras.map((c) => c.category)))] as const)
                  .map(
                    (cat) => `
                  <button data-cat-filter="${escapeHtml(cat)}" class="rounded-lg px-3.5 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
                    this.categoryFilter === cat
                      ? 'bg-[#B9375E] text-white'
                      : 'text-[#6E5660] hover:text-[#23191E]'
                  }">
                    ${cat === 'all' ? 'ทั้งหมด' : escapeHtml(cat)}
                  </button>
                `,
                  )
                  .join('')}
              </div>
            </div>
          </div>

          <!-- Store Interactive Hourly & Daily Rate Tables (Tap Any Package to Book) -->
          <div class="rounded-3xl border border-[#EBCBD6] bg-white p-5 sm:p-6 shadow-sm space-y-5">
            <div class="flex flex-wrap items-center justify-between gap-3 border-b border-[#F2DCE4] pb-3.5">
              <div>
                <h3 class="font-display text-base sm:text-lg font-semibold text-[#23191E]">ตารางราคาเช่ากล้อง (รายชั่วโมง &amp; รายวัน)</h3>
                <p class="text-xs text-[#6E5660]">แตะที่ช่องราคาแพ็กเกจที่ต้องการ เพื่อกดจองคิวด้วยเรทนั้นได้ทันที</p>
              </div>
              <button type="button" data-open-poster-modal="1" class="rounded-full border border-[#DFB9C7] bg-[#FFF8FA] px-4 py-2 text-xs font-semibold text-[#9E2B4D] hover:border-[#B9375E] transition-colors whitespace-nowrap shrink-0">
                เปิดดูโปสเตอร์ราคาฉบับเต็ม
              </button>
            </div>

            ${(() => {
              const is430fCam = (c: CameraItem) =>
                c.id === 'cam_canon_ixy_430f' || c.name.toLowerCase().includes('430');
              const isPhoneCam = (c: CameraItem) =>
                c.brand.toLowerCase() === 'apple' || c.name.toLowerCase().includes('iphone');
              const activeStock = cameras.filter((c) => c.isActive !== false);
              const ixy430fCams = activeStock.filter((c) => is430fCam(c));
              const phoneCams = activeStock.filter((c) => isPhoneCam(c));
              const stdCams = activeStock.filter((c) => !is430fCam(c) && !isPhoneCam(c));

              const selectedIs430F = is430fCam(selectedCam);
              const selectedIsPhone = isPhoneCam(selectedCam);
              const hourlyRows: [number, number | null, number | null, number][] = [
                [1, null, null, 49],
                [2, null, null, 79],
                [3, 100, 155, 89],
                [4, 120, 169, 100],
                [5, 150, 179, 130],
                [6, 180, 215, 150],
                [7, 200, 250, 180],
              ];
              const dailyRows: [number, number, number, number, string][] = [
                [1, 270, 350, 189, '+1 แต้มสมาชิก'],
                [2, 390, 470, 229, '+1 แต้ม · เช่ารีเฟลกซ์ฟรี'],
                [3, 490, 600, 299, 'เช่ารีเฟลกซ์ฟรี + แถมพวงกุญแจสุ่ม'],
                [4, 570, 650, 350, 'เช่ารีเฟลกซ์ฟรี + แถมพวงกุญแจสุ่ม'],
                [5, 650, 700, 389, 'เช่ารีเฟลกซ์ฟรี + แถมพวงกุญแจสุ่ม'],
                [6, 700, 750, 399, 'เช่ารีเฟลกซ์ฟรี + แถมพวงกุญแจสุ่ม'],
                [7, 750, 800, 450, 'เช่ารีเฟลกซ์ฟรี + แถมพวงกุญแจสุ่ม'],
              ];
              return `
                <div class="grid grid-cols-1 lg:grid-cols-12 gap-5 text-xs">
                  <!-- Hourly Rate Table -->
                  <div class="lg:col-span-5 rounded-2xl border border-[#EBCBD6] bg-[#FFF8FA] overflow-hidden flex flex-col">
                    <div class="flex items-center justify-between px-4 py-3 border-b border-[#F2DCE4] bg-white">
                      <div>
                        <p class="font-display text-sm font-bold text-[#23191E]">ตารางเช่ารายชั่วโมง</p>
                        <p class="text-[11px] text-[#6E5660]">iPhone 1–7 ชม. · กล้อง Canon 3–7 ชม.</p>
                      </div>
                      <span class="text-[11px] font-semibold text-[#B9375E]">กดราคาเพื่อจอง</span>
                    </div>
                    <div class="overflow-x-auto flex-1">
                      <table class="w-full text-left border-collapse tabular-nums">
                        <thead>
                          <tr class="border-b border-[#F2DCE4] text-[10px] sm:text-[11px] text-[#6E5660]">
                            <th class="py-2.5 px-2.5 font-semibold">เวลา</th>
                            <th class="py-2.5 px-1.5 font-semibold text-center">IXUS / A<br /><span class="font-normal text-[9px]">(${stdCams.length} รุ่น)</span></th>
                            <th class="py-2.5 px-1.5 font-semibold text-center text-[#9E2B4D]">430F<br /><span class="font-normal text-[9px]">(${ixy430fCams.length} รุ่น)</span></th>
                            <th class="py-2.5 px-1.5 font-semibold text-center text-sky-800">iPhone<br /><span class="font-normal text-[9px]">(${phoneCams.length} รุ่น)</span></th>
                          </tr>
                        </thead>
                        <tbody class="divide-y divide-[#F2DCE4] bg-white">
                          ${hourlyRows
                            .map(([hrs, stdPrice, ixyPrice, phonePrice]) => {
                              const activeStd =
                                this.rentalType === 'hourly' && this.durationCount === hrs && !selectedIs430F && !selectedIsPhone;
                              const activeIxy = this.rentalType === 'hourly' && this.durationCount === hrs && selectedIs430F;
                              const activePhone = this.rentalType === 'hourly' && this.durationCount === hrs && selectedIsPhone;
                              return `
                                <tr class="hover:bg-[#FFF8FA]/60 transition-colors">
                                  <td class="py-2 px-2.5 font-semibold text-[#23191E] whitespace-nowrap">${hrs} ชม.</td>
                                  <td class="py-1.5 px-1.5 text-center">
                                    ${
                                      stdPrice === null
                                        ? `<span class="text-[#C7B0BA]">—</span>`
                                        : `<button
                                            type="button"
                                            data-quick-book-rate="hourly"
                                            data-rate-tier="ixus"
                                            data-rate-duration="${hrs}"
                                            class="w-full rounded-lg border px-2 py-1.5 font-bold transition-colors whitespace-nowrap ${
                                              activeStd
                                                ? 'border-[#B9375E] bg-[#B9375E] text-white shadow-sm'
                                                : 'border-[#DFB9C7] bg-[#FFF8FA] text-[#23191E] hover:border-[#B9375E] hover:bg-[#B9375E] hover:text-white'
                                            }"
                                          >
                                            ฿${stdPrice}
                                          </button>`
                                    }
                                  </td>
                                  <td class="py-1.5 px-1.5 text-center">
                                    ${
                                      ixyPrice === null
                                        ? `<span class="text-[#C7B0BA]">—</span>`
                                        : `<button
                                            type="button"
                                            data-quick-book-rate="hourly"
                                            data-rate-tier="ixy430f"
                                            data-rate-duration="${hrs}"
                                            class="w-full rounded-lg border px-2 py-1.5 font-bold transition-colors whitespace-nowrap ${
                                              activeIxy
                                                ? 'border-[#B9375E] bg-[#B9375E] text-white shadow-sm'
                                                : 'border-[#EBCBD6] bg-white text-[#9E2B4D] hover:border-[#B9375E] hover:bg-[#B9375E] hover:text-white'
                                            }"
                                          >
                                            ฿${ixyPrice}
                                          </button>`
                                    }
                                  </td>
                                  <td class="py-1.5 px-1.5 text-center">
                                    <button
                                      type="button"
                                      data-quick-book-rate="hourly"
                                      data-rate-tier="iphone"
                                      data-rate-duration="${hrs}"
                                      class="w-full rounded-lg border px-2 py-1.5 font-bold transition-colors whitespace-nowrap ${
                                        activePhone
                                          ? 'border-sky-700 bg-sky-700 text-white shadow-sm'
                                          : 'border-sky-200 bg-sky-50 text-sky-900 hover:border-sky-600 hover:bg-sky-700 hover:text-white'
                                      }"
                                    >
                                      ฿${phonePrice}
                                    </button>
                                  </td>
                                </tr>
                              `;
                            })
                            .join('')}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  <!-- Daily Rate Table -->
                  <div class="lg:col-span-7 rounded-2xl border border-[#EBCBD6] bg-[#FFF8FA] overflow-hidden flex flex-col">
                    <div class="flex items-center justify-between px-4 py-3 border-b border-[#F2DCE4] bg-white">
                      <div>
                        <p class="font-display text-sm font-bold text-[#23191E]">ตารางเช่ารายวัน (1–7 วัน)</p>
                        <p class="text-[11px] text-[#6E5660]">เช่า 1 วัน+ รับ +1 แต้ม (฿270) และ +1 ดวงแสตมป์ (ครบ 5 ฟรี 1)</p>
                      </div>
                      <span class="text-[11px] font-semibold text-[#B9375E]">กดราคาเพื่อจอง</span>
                    </div>
                    <div class="overflow-x-auto flex-1">
                      <table class="w-full text-left border-collapse tabular-nums">
                        <thead>
                          <tr class="border-b border-[#F2DCE4] text-[10px] sm:text-[11px] text-[#6E5660]">
                            <th class="py-2.5 px-2.5 font-semibold">วัน</th>
                            <th class="py-2.5 px-1.5 font-semibold text-center">IXUS / A<br /><span class="font-normal text-[9px]">(${stdCams.length} รุ่น)</span></th>
                            <th class="py-2.5 px-1.5 font-semibold text-center text-[#9E2B4D]">430F<br /><span class="font-normal text-[9px]">(${ixy430fCams.length} รุ่น)</span></th>
                            <th class="py-2.5 px-1.5 font-semibold text-center text-sky-800">iPhone<br /><span class="font-normal text-[9px]">(${phoneCams.length} รุ่น)</span></th>
                            <th class="py-2.5 px-2.5 font-semibold hidden sm:table-cell">สิทธิพิเศษ</th>
                          </tr>
                        </thead>
                        <tbody class="divide-y divide-[#F2DCE4] bg-white">
                          ${dailyRows
                            .map(([days, stdPrice, ixyPrice, phonePrice, perk]) => {
                              const activeStd =
                                this.rentalType === 'daily' && this.durationCount === days && !selectedIs430F && !selectedIsPhone;
                              const activeIxy = this.rentalType === 'daily' && this.durationCount === days && selectedIs430F;
                              const activePhone = this.rentalType === 'daily' && this.durationCount === days && selectedIsPhone;
                              return `
                                <tr class="hover:bg-[#FFF8FA]/60 transition-colors">
                                  <td class="py-2 px-2.5 font-semibold text-[#23191E] whitespace-nowrap">${days} วัน</td>
                                  <td class="py-1.5 px-1.5 text-center">
                                    <button
                                      type="button"
                                      data-quick-book-rate="daily"
                                      data-rate-tier="ixus"
                                      data-rate-duration="${days}"
                                      class="w-full rounded-lg border px-2 py-1.5 font-bold transition-colors whitespace-nowrap ${
                                        activeStd
                                          ? 'border-[#B9375E] bg-[#B9375E] text-white shadow-sm'
                                          : 'border-[#DFB9C7] bg-[#FFF8FA] text-[#23191E] hover:border-[#B9375E] hover:bg-[#B9375E] hover:text-white'
                                      }"
                                    >
                                      ฿${stdPrice}
                                    </button>
                                  </td>
                                  <td class="py-1.5 px-1.5 text-center">
                                    <button
                                      type="button"
                                      data-quick-book-rate="daily"
                                      data-rate-tier="ixy430f"
                                      data-rate-duration="${days}"
                                      class="w-full rounded-lg border px-2 py-1.5 font-bold transition-colors whitespace-nowrap ${
                                        activeIxy
                                          ? 'border-[#B9375E] bg-[#B9375E] text-white shadow-sm'
                                          : 'border-[#EBCBD6] bg-white text-[#9E2B4D] hover:border-[#B9375E] hover:bg-[#B9375E] hover:text-white'
                                      }"
                                    >
                                      ฿${ixyPrice}
                                    </button>
                                  </td>
                                  <td class="py-1.5 px-1.5 text-center">
                                    <button
                                      type="button"
                                      data-quick-book-rate="daily"
                                      data-rate-tier="iphone"
                                      data-rate-duration="${days}"
                                      class="w-full rounded-lg border px-2 py-1.5 font-bold transition-colors whitespace-nowrap ${
                                        activePhone
                                          ? 'border-sky-700 bg-sky-700 text-white shadow-sm'
                                          : 'border-sky-200 bg-sky-50 text-sky-900 hover:border-sky-600 hover:bg-sky-700 hover:text-white'
                                      }"
                                    >
                                      ฿${phonePrice}
                                    </button>
                                  </td>
                                  <td class="py-2 px-2.5 text-[11px] hidden sm:table-cell ${days > 2 ? 'font-semibold text-emerald-700' : 'text-[#5A444E]'}">
                                    ${escapeHtml(perk)}
                                  </td>
                                </tr>
                              `;
                            })
                            .join('')}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>

                <!-- Live Current Cameras Grouped by Price Tier -->
                <div class="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
                  <div class="rounded-2xl border border-[#DFB9C7] bg-[#FFF8FA] p-3 space-y-2 md:col-span-2">
                    <p class="font-semibold text-[#23191E]">รุ่นกล้องปัจจุบันในกลุ่ม IXUS / A-Series (${stdCams.length} รุ่น · 3 ชม. ฿100 / 1 วัน ฿270)</p>
                    <div class="flex flex-wrap gap-1.5">
                      ${stdCams
                        .map(
                          (c) => `
                            <button type="button" data-select-cam="${escapeHtml(c.id)}" class="flex items-center gap-1.5 rounded-xl border border-[#EBCBD6] bg-white px-2 py-1 hover:border-[#B9375E] transition-colors">
                              <span class="h-6 w-8 rounded overflow-hidden bg-[#FAF2F5] shrink-0 flex items-center justify-center">
                                ${renderCameraImageOrBlank(c, { hint: '', imgClass: 'h-full w-full object-contain' })}
                              </span>
                              <span class="text-[10px] sm:text-[11px] font-medium text-[#23191E] whitespace-nowrap">${escapeHtml(c.name.replace(/^Canon\s+/i, ''))}</span>
                            </button>
                          `,
                        )
                        .join('')}
                    </div>
                  </div>

                  <div class="space-y-3">
                    <div class="rounded-2xl border border-[#EBCBD6] bg-[#FFF5F8] p-3 space-y-2">
                      <p class="font-semibold text-[#9E2B4D]">Canon IXY 430F (3 ชม. ฿155 / 1 วัน ฿350)</p>
                      <div class="flex flex-wrap gap-1.5">
                        ${ixy430fCams
                          .map(
                            (c) => `
                              <button type="button" data-select-cam="${escapeHtml(c.id)}" class="flex items-center gap-1.5 rounded-xl border border-[#DFB9C7] bg-white px-2 py-1 hover:border-[#B9375E] transition-colors">
                                <span class="h-6 w-8 rounded overflow-hidden bg-[#FAF2F5] shrink-0 flex items-center justify-center">
                                  ${renderCameraImageOrBlank(c, { hint: '', imgClass: 'h-full w-full object-contain' })}
                                </span>
                                <span class="text-[10px] sm:text-[11px] font-medium text-[#9E2B4D] whitespace-nowrap">${escapeHtml(c.name)}</span>
                              </button>
                            `,
                          )
                          .join('')}
                      </div>
                    </div>

                    <div class="rounded-2xl border border-sky-200 bg-sky-50/70 p-3 space-y-2">
                      <p class="font-semibold text-sky-900">กล้องโทรศัพท์ iPhone (1 ชม. ฿49 · 1 วัน ฿189 · 7 วัน ฿450)</p>
                      <div class="flex flex-wrap gap-1.5">
                        ${phoneCams
                          .map(
                            (c) => `
                              <button type="button" data-select-cam="${escapeHtml(c.id)}" class="flex items-center gap-1.5 rounded-xl border border-sky-200 bg-white px-2 py-1 hover:border-sky-600 transition-colors">
                                <span class="h-6 w-8 rounded overflow-hidden bg-[#FAF2F5] shrink-0 flex items-center justify-center">
                                  ${renderCameraImageOrBlank(c, { hint: '', imgClass: 'h-full w-full object-contain' })}
                                </span>
                                <span class="text-[10px] sm:text-[11px] font-medium text-sky-950 whitespace-nowrap">${escapeHtml(c.name)}</span>
                              </button>
                            `,
                          )
                          .join('')}
                      </div>
                    </div>
                  </div>
                </div>
              `;
            })()}

            <div class="grid grid-cols-1 lg:grid-cols-12 gap-4 items-center rounded-2xl border border-[#F2DCE4] bg-[#FFFDFD] p-4 text-xs">
              <div class="lg:col-span-8 grid grid-cols-1 sm:grid-cols-3 gap-4 divide-y sm:divide-y-0 sm:divide-x divide-[#F2DCE4]">
                <div class="space-y-1 sm:pr-3">
                  <p class="font-semibold text-[#9E2B4D]">เช่ารีเฟลกซ์สะท้อนแสง (คืนพร้อมกล้อง)</p>
                  <p class="text-[#5A444E] tabular-nums">รายชม. ฿30 (เหมาทั้งช่วง) · รายวัน 1 วัน ฿49 · 2 วันขึ้นไปเช่าฟรี</p>
                  <p class="text-emerald-700 font-semibold">เกิน 2 วัน: เช่ารีเฟลกซ์ฟรี + แถมพวงกุญแจสุ่ม</p>
                </div>
                <div class="space-y-1 pt-3 sm:pt-0 sm:px-3">
                  <p class="font-semibold text-[#9E2B4D]">แบตเตอรี่เสริม +฿50 / ก้อน</p>
                  <p class="text-[#5A444E]">มีแบตมาตรฐานให้ในเซ็ตแล้ว 1 ก้อน ถ่ายทั้งวันเพิ่มแบตสำรองได้</p>
                </div>
                <div class="space-y-1 pt-3 sm:pt-0 sm:pl-3">
                  <p class="font-semibold text-[#9E2B4D]">โค้ดส่วนลด &amp; แต้ม</p>
                  <p class="text-[#5A444E]">ทักขอโค้ดส่วนลดได้ทาง LINE ${escapeHtml(settings.lineId)} · เช่า 1 วัน+ รับ +1 แต้ม (฿270)</p>
                </div>
              </div>
              <div class="lg:col-span-4 flex items-center gap-3 rounded-xl border border-[#EBCBD6] bg-[#FFF8FA] p-2.5">
                <div class="h-16 w-20 rounded-lg border border-[#EBCBD6] bg-white overflow-hidden shrink-0">
                  <img src="${escapeHtml(this.getReflexDisplayImage(settings))}" alt="Reflex รีเฟลกซ์สะท้อนแสง" referrerPolicy="no-referrer" class="h-full w-full object-cover" />
                </div>
                <div class="min-w-0 space-y-0.5">
                  <p class="font-semibold text-[#23191E]">รีเฟล็กสะท้อนแสงถ่ายผิวโกลว์</p>
                  <p class="text-[11px] text-[#5A444E]">ช่วยเติมแสงหน้าใสเวลาถ่ายคาเฟ่และกลางแจ้ง</p>
                </div>
              </div>
            </div>

            <!-- Collapsible What's Included Cards (Hourly vs Daily vs Add-ons) -->
            <details class="pt-2 border-t border-[#F2DCE4] group">
              <summary class="cursor-pointer flex items-center justify-between gap-2 py-2 text-xs sm:text-sm font-semibold text-[#9E2B4D] hover:text-[#23191E] select-none list-none">
                <span>ดูสิ่งที่ได้รับในเซ็ต (เช่ารายชั่วโมง · รายวัน · อุปกรณ์เสริม)</span>
                <span class="rounded-full border border-[#DFB9C7] bg-[#FFF5F8] px-3 py-1 text-[11px] font-semibold">แตะเปิด / ปิด ▾</span>
              </summary>
              <div class="space-y-3 pt-2">
              <div class="flex overflow-x-auto snap-x snap-mandatory gap-4 pb-2 lg:grid lg:grid-cols-3 lg:overflow-visible">
                <!-- Card 1: Hourly Set -->
                <div class="min-w-[82%] sm:min-w-[330px] lg:min-w-0 snap-start rounded-2xl border border-[#DFB9C7] bg-gradient-to-b from-[#FFF5F8] to-white p-4 sm:p-5 flex flex-col justify-between space-y-3 shadow-sm">
                  <div class="space-y-3">
                    <div class="flex items-center justify-between gap-2">
                      <span class="inline-flex items-center rounded-full bg-[#B9375E] px-3.5 py-1 text-xs font-bold text-white">เช่ารายชั่วโมง</span>
                      <span class="text-[11px] font-semibold text-[#9E2B4D] tabular-nums">1 / 3 · เริ่ม ฿100</span>
                    </div>
                    <ul class="space-y-1.5 text-xs text-[#23191E]">
                      <li class="flex items-center gap-2"><span class="inline-flex h-4 w-4 items-center justify-center rounded-full bg-[#F7DCE6] text-[10px] font-bold text-[#B9375E]">✓</span><span>กล้อง 1 ตัว</span></li>
                      <li class="flex items-center gap-2"><span class="inline-flex h-4 w-4 items-center justify-center rounded-full bg-[#F7DCE6] text-[10px] font-bold text-[#B9375E]">✓</span><span>ที่ดึงรูป 2 หัว (iOS &amp; Type-C)</span></li>
                      <li class="flex items-center gap-2"><span class="inline-flex h-4 w-4 items-center justify-center rounded-full bg-[#F7DCE6] text-[10px] font-bold text-[#B9375E]">✓</span><span>แบต <strong>1 ก้อน</strong></span></li>
                      <li class="flex items-center gap-2"><span class="inline-flex h-4 w-4 items-center justify-center rounded-full bg-[#F7DCE6] text-[10px] font-bold text-[#B9375E]">✓</span><span>สายคล้อง</span></li>
                      <li class="flex items-center gap-2"><span class="inline-flex h-4 w-4 items-center justify-center rounded-full bg-[#F7DCE6] text-[10px] font-bold text-[#B9375E]">✓</span><span>ที่ชาร์จ</span></li>
                      <li class="flex items-center gap-2"><span class="inline-flex h-4 w-4 items-center justify-center rounded-full bg-[#F7DCE6] text-[10px] font-bold text-[#B9375E]">✓</span><span>เมมโมรีการ์ด (SD Card)</span></li>
                    </ul>
                  </div>
                  <p class="rounded-xl bg-[#FFF5F8] px-3 py-2 text-[11px] text-[#6E5660]">เหมาะสำหรับถ่ายคาเฟ่ ปาร์ตี้ หรืออีเวนต์สั้น 3–7 ชม.</p>
                </div>

                <!-- Card 2: Daily Set -->
                <div class="min-w-[82%] sm:min-w-[330px] lg:min-w-0 snap-start rounded-2xl border-2 border-[#B9375E]/60 bg-gradient-to-b from-[#FFF0F5] to-white p-4 sm:p-5 flex flex-col justify-between space-y-3 shadow-sm">
                  <div class="space-y-3">
                    <div class="flex items-center justify-between gap-2">
                      <span class="inline-flex items-center rounded-full bg-[#B9375E] px-3.5 py-1 text-xs font-bold text-white">เช่ารายวัน</span>
                      <span class="text-[11px] font-semibold text-[#9E2B4D] tabular-nums">2 / 3 · เริ่ม ฿270</span>
                    </div>
                    <ul class="space-y-1.5 text-xs text-[#23191E]">
                      <li class="flex items-center gap-2"><span class="inline-flex h-4 w-4 items-center justify-center rounded-full bg-[#F7DCE6] text-[10px] font-bold text-[#B9375E]">✓</span><span>กล้อง 1 ตัว</span></li>
                      <li class="flex items-center gap-2"><span class="inline-flex h-4 w-4 items-center justify-center rounded-full bg-[#F7DCE6] text-[10px] font-bold text-[#B9375E]">✓</span><span>ที่ดึงรูป 2 หัว (iOS &amp; Type-C)</span></li>
                      <li class="flex items-center gap-2"><span class="inline-flex h-4 w-4 items-center justify-center rounded-full bg-[#F7DCE6] text-[10px] font-bold text-[#B9375E]">✓</span><span class="font-semibold text-[#9E2B4D]">แบต 2 ก้อน (ถ่ายจุใจกว่า!)</span></li>
                      <li class="flex items-center gap-2"><span class="inline-flex h-4 w-4 items-center justify-center rounded-full bg-[#F7DCE6] text-[10px] font-bold text-[#B9375E]">✓</span><span>สายคล้อง</span></li>
                      <li class="flex items-center gap-2"><span class="inline-flex h-4 w-4 items-center justify-center rounded-full bg-[#F7DCE6] text-[10px] font-bold text-[#B9375E]">✓</span><span>ที่ชาร์จ</span></li>
                      <li class="flex items-center gap-2"><span class="inline-flex h-4 w-4 items-center justify-center rounded-full bg-[#F7DCE6] text-[10px] font-bold text-[#B9375E]">✓</span><span>เมมโมรีการ์ด (SD Card)</span></li>
                    </ul>
                  </div>
                  <div class="rounded-xl border border-[#DFB9C7] bg-[#FCEEF3] px-3 py-2 text-center text-xs font-bold text-[#9E2B4D]">
                    แถมฟรี! พวงกุญแจสุดน่ารัก (เมื่อเช่ารายวัน / เกิน 2 วัน)
                  </div>
                </div>

                <!-- Card 3: Add-ons -->
                <div class="min-w-[82%] sm:min-w-[330px] lg:min-w-0 snap-start rounded-2xl border border-[#DFB9C7] bg-white p-4 sm:p-5 flex flex-col justify-between space-y-3 shadow-sm">
                  <div class="space-y-3">
                    <div class="flex items-center justify-between gap-2">
                      <span class="inline-flex items-center rounded-full border border-[#DFB9C7] bg-[#FFF5F8] px-3.5 py-1 text-xs font-bold text-[#9E2B4D]">อุปกรณ์เสริม &amp; เช่าเพิ่ม</span>
                      <span class="text-[11px] font-semibold text-[#6E5660] tabular-nums">3 / 3</span>
                    </div>
                    <div class="rounded-xl border border-[#F2DCE4] bg-[#FFF8FA] p-3 flex items-center gap-3">
                      <img src="${escapeHtml(this.getReflexDisplayImage(settings))}" alt="รีเฟล็ก" referrerPolicy="no-referrer" class="h-12 w-12 rounded-lg object-cover border border-[#EBCBD6] shrink-0" />
                      <div class="min-w-0 flex-1 text-xs">
                        <p class="font-bold text-[#23191E]">รีเฟล็ก (Reflector)</p>
                        <p class="text-[#5A444E] tabular-nums">รายชั่วโมง <strong class="text-[#B9375E]">30.- (เหมาทั้งช่วง)</strong> · รายวัน <strong class="text-[#B9375E]">49.-</strong></p>
                        <p class="text-[11px] font-semibold text-emerald-700">เช่า 2 วันขึ้นไป เช่าฟรี! (คืนพร้อมกล้อง)</p>
                      </div>
                    </div>
                    <div class="rounded-xl border border-[#F2DCE4] bg-[#FFF8FA] p-3 flex items-center justify-between gap-3 text-xs">
                      <div>
                        <p class="font-bold text-[#23191E]">เช่าแบตเพิ่ม</p>
                        <p class="text-[11px] text-[#5A444E]">กดเลือกเพิ่มในขั้นตอนที่ 1 ได้เลย</p>
                      </div>
                      <span class="font-display text-xl font-extrabold text-[#B9375E] tabular-nums">+50.-</span>
                    </div>
                  </div>
                  <p class="text-[11px] text-[#6E5660]">* สามารถเลือกเพิ่มรีเฟล็กและแบตเตอรี่เสริมได้ทันทีตอนจองคิว</p>
                </div>
              </div>
              </div>
            </details>
          </div>

          <!-- Daily Live Queue Pre-Check Bar (Check Queue Before Booking) -->
          ${(() => {
            const slotsList = this.getSlots();
            const todayKey = getTodayDateKey();
            const quickDays = [
              { key: todayKey, label: 'วันนี้' },
              { key: addDaysToDateKey(todayKey, 1), label: 'พรุ่งนี้' },
              { key: addDaysToDateKey(todayKey, 2), label: addDaysToDateKey(todayKey, 2).slice(5).replace('-', '/') },
              { key: addDaysToDateKey(todayKey, 3), label: addDaysToDateKey(todayKey, 3).slice(5).replace('-', '/') },
            ];
            let freeCamsCount = 0;
            let partialCamsCount = 0;
            let fullCamsCount = 0;
            let closedCamsCount = 0;
            const modelSummaries = visibleCameras.map((c) => {
              const isQueueClosed = c.isActive === false;
              const lockedOut = isCameraLockedUntilReturned(c, slotsList);
              const s = getCameraDailyScheduleSummary(c, this.dateKey, slotsList);
              const state: 'free' | 'partial' | 'full' | 'closed' = isQueueClosed
                ? 'closed'
                : lockedOut || s.freeHours.length === 0
                  ? 'full'
                  : s.bookedIntervals.length > 0
                    ? 'partial'
                    : 'free';
              if (state === 'closed') closedCamsCount += 1;
              else if (state === 'full') fullCamsCount += 1;
              else if (state === 'partial') partialCamsCount += 1;
              else freeCamsCount += 1;
              return { cam: c, state, lockedOut, sched: s };
            });
            return `
              <div class="rounded-3xl border border-[#DFB9C7] bg-white p-5 space-y-4 text-xs shadow-sm">
                <div class="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <p class="font-display text-base font-bold text-[#23191E]">เช็กคิวก่อนจอง (อัปเดตสถานะว่าง / เต็ม / ปิดรับคิว แบบเรียลไทม์)</p>
                    <p class="text-[11px] text-[#6E5660] mt-0.5">เลื่อนซ้าย–ขวาดูสถานะกล้องทุกรุ่นในแถวเดียว · รุ่นที่ร้านปิดรับคิวจะขึ้นว่า "ปิดรับคิวชั่วคราว"</p>
                  </div>
                  <div class="flex flex-wrap items-center gap-3 text-xs font-semibold tabular-nums">
                    <span class="text-emerald-700">ว่าง ${freeCamsCount} รุ่น</span>
                    <span class="text-[#D8A7B8]" aria-hidden="true">·</span>
                    <span class="text-amber-700">มีคิวจอง ${partialCamsCount} รุ่น</span>
                    <span class="text-[#D8A7B8]" aria-hidden="true">·</span>
                    <span class="text-rose-700">เต็ม ${fullCamsCount} รุ่น</span>
                    ${
                      closedCamsCount > 0
                        ? `<span class="text-[#D8A7B8]" aria-hidden="true">·</span>
                           <span class="text-[#23191E]">ปิดรับคิว ${closedCamsCount} รุ่น</span>`
                        : ''
                    }
                  </div>
                </div>

                <div class="flex flex-wrap items-center gap-2 pt-2 border-t border-[#F2DCE4]">
                  <span class="font-semibold text-[#23191E]">วันที่ต้องการเช่า:</span>
                  ${quickDays
                    .map(
                      (qd) => `<button type="button" data-catalog-quick-date="${escapeHtml(qd.key)}" class="rounded-lg border px-3 py-1.5 font-medium transition-colors tabular-nums ${
                        this.dateKey === qd.key
                          ? 'border-[#B9375E] bg-[#B9375E] text-white'
                          : 'border-[#DFB9C7] bg-[#FFF8FA] text-[#4A353F] hover:border-[#B9375E]'
                      }">${escapeHtml(qd.label)}</button>`,
                    )
                    .join('')}
                  <input id="catalog-queue-date-input" type="date" min="${todayKey}" value="${escapeHtml(this.dateKey)}" class="rounded-lg border border-[#DFB9C7] bg-[#FFF8FA] px-3 py-1.5 text-xs font-medium text-[#23191E] tabular-nums" />
                </div>

                <div class="flex overflow-x-auto snap-x snap-mandatory gap-2.5 pb-1 scroll-smooth">
                  ${modelSummaries
                    .map(
                      ({ cam, state, lockedOut }) => `
                    <button type="button" data-select-cam="${escapeHtml(cam.id)}" ${state === 'closed' ? 'disabled' : ''} class="min-w-[162px] shrink-0 snap-start flex flex-col justify-between rounded-xl border p-2.5 text-left transition-colors ${
                      state === 'closed'
                        ? 'border-stone-300 bg-stone-100/90 opacity-80 cursor-not-allowed'
                        : state === 'full'
                          ? 'border-rose-300 bg-rose-50/70 hover:border-rose-500'
                          : state === 'partial'
                            ? 'border-amber-200 bg-amber-50/70 hover:border-amber-400'
                            : 'border-emerald-200 bg-emerald-50/60 hover:border-emerald-500'
                    }">
                      <span class="font-semibold text-[#23191E] truncate">${escapeHtml(cam.name)}</span>
                      <span class="mt-1 text-[11px] font-bold ${
                        state === 'closed'
                          ? 'text-stone-700'
                          : state === 'full'
                            ? 'text-rose-700'
                            : state === 'partial'
                              ? 'text-amber-800'
                              : 'text-emerald-700'
                      }">
                        ${
                          state === 'closed'
                            ? 'ปิดรับคิวชั่วคราว'
                            : state === 'full'
                              ? lockedOut
                                ? 'เต็ม (กำลังเช่า)'
                                : 'เต็ม'
                              : state === 'partial'
                                ? 'มีจองบางช่วง'
                                : 'ว่าง · กดจอง →'
                        }
                      </span>
                    </button>
                  `,
                    )
                    .join('')}
                </div>
              </div>
            `;
          })()}

          ${
            visibleCameras.length === 0
              ? `<div class="rounded-2xl border border-[#EBCBD6] bg-white p-10 text-center text-sm text-[#6E5660]">
                  ยังไม่มีกล้องในหมวดหมู่นี้ กดเลือก "ทั้งหมด" เพื่อชมกล้องทุกรุ่นของร้าน
                </div>`
              : `<div class="space-y-3">
                  <div class="flex items-center justify-between gap-2 text-xs text-[#6E5660]">
                    <span>กล้องทั้งหมด ${visibleCameras.length} รุ่น (เรียง 3 คอลัมน์ลงมา กดเลือกเพื่อจองได้เลย)</span>
                  </div>
                  <div id="catalog-cam-rail" class="grid grid-cols-3 gap-2 sm:gap-4">
            ${visibleCameras
              .map((cam) => {
                const summary = getCameraRateSummary(cam);
                const isQueueClosed = cam.isActive === false;
                const slotsList = this.getSlots();
                const lockedOut = isCameraLockedUntilReturned(cam, slotsList);
                const camSched = getCameraDailyScheduleSummary(cam, this.dateKey, slotsList);
                const isDayFull = !isQueueClosed && (lockedOut || camSched.freeHours.length === 0);
                const hasPartialQueue = !isQueueClosed && !isDayFull && camSched.bookedIntervals.length > 0;
                return `
              <article class="flex flex-col overflow-hidden rounded-xl sm:rounded-2xl border ${
                isQueueClosed
                  ? 'border-stone-300 bg-stone-50/95'
                  : selectedCam.id === cam.id
                    ? 'border-[#B9375E] ring-1 ring-[#B9375E]/30 bg-white'
                    : isDayFull
                      ? 'border-rose-300 bg-white'
                      : 'border-[#EBCBD6] bg-white'
              } transition-all duration-200 hover:-translate-y-0.5 shadow-sm">
                <div class="relative w-full aspect-[4/3] overflow-hidden bg-[#FAF2F5] flex items-center justify-center border-b border-[#F2DCE4]">
                  ${renderCameraImageOrBlank(cam, { hint: `รอรูป ${cam.name}`, imgClass: 'h-full w-full object-contain p-1 sm:p-2' })}
                  <span class="absolute top-1 left-1 sm:top-2 sm:left-2 rounded px-1.5 py-0.5 text-[9px] sm:text-[10px] font-semibold shadow-sm ${
                    isQueueClosed
                      ? 'bg-[#23191E] text-rose-200'
                      : isDayFull
                        ? 'bg-rose-600 text-white'
                        : hasPartialQueue
                          ? 'bg-amber-500 text-white'
                          : 'bg-emerald-600 text-white'
                  }">
                    ${
                      isQueueClosed
                        ? 'ปิดคิว'
                        : lockedOut
                          ? 'รอคืน'
                          : isDayFull
                            ? 'เต็ม'
                            : hasPartialQueue
                              ? 'มีจอง'
                              : 'ว่าง'
                    }
                  </span>
                </div>
                <div class="flex flex-1 min-w-0 flex-col p-2 sm:p-3.5 space-y-1 sm:space-y-1.5">
                  <div>
                    <p class="hidden sm:block text-[10px] text-[#6E5660] truncate">${escapeHtml(cam.brand)} · ${escapeHtml(cam.category)}</p>
                    <h3 class="font-display text-[11px] sm:text-sm font-semibold text-[#23191E] leading-tight line-clamp-2">${escapeHtml(cam.name)}</h3>
                  </div>
                  <p class="hidden sm:block text-[11px] text-[#9E2B4D] font-medium leading-snug line-clamp-1">${escapeHtml(cam.toneNote || 'โทนผิวสวยเปิดแฟลชละมุน')}</p>
                  ${
                    cam.blemishNote?.trim()
                      ? `<p class="rounded-md border border-red-200 bg-red-50 px-1.5 py-0.5 text-[9px] sm:text-[10px] font-bold text-red-600 leading-snug line-clamp-2">ตำหนิ: ${escapeHtml(cam.blemishNote.trim())}</p>`
                      : ''
                  }

                  <div class="mt-auto pt-1.5 border-t border-[#F2DCE4] space-y-1.5">
                    <div class="text-[10px] sm:text-xs font-display font-bold text-[#23191E] tabular-nums leading-tight">
                      <span>${formatTHB(summary.minHourlyPrice)}<span class="font-normal text-[#6E5660]">/${summary.minHourlyLabel}</span></span>
                      <span class="block sm:inline sm:ml-1 text-[#9E2B4D]">${formatTHB(summary.oneDayPrice)}<span class="font-normal text-[#6E5660]">/วัน</span></span>
                    </div>

                    <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1">
                      <div class="hidden sm:flex items-center gap-1.5 text-[#6E5660] text-[11px]">
                        <button type="button" data-tone-cam="${escapeHtml(cam.id)}" class="font-medium text-[#9E2B4D] hover:underline underline-offset-2 whitespace-nowrap">
                          ${(cam.toneImages?.length || 0) > 0 ? `โทน (${cam.toneImages!.length})` : 'รายละเอียด'}
                        </button>
                        <span aria-hidden="true">·</span>
                        <button type="button" data-xr-cam="${escapeHtml(cam.id)}" class="hover:text-[#23191E] whitespace-nowrap">
                          3D
                        </button>
                      </div>
                      ${
                        isQueueClosed
                          ? `<button type="button" disabled class="w-full sm:w-auto rounded-full bg-stone-300 px-2 py-1 text-[10px] sm:text-[11px] font-semibold text-stone-600 cursor-not-allowed whitespace-nowrap">
                              ปิดคิว
                            </button>`
                          : `<button type="button" data-select-cam="${escapeHtml(cam.id)}" class="w-full sm:w-auto rounded-full ${
                              isDayFull ? 'bg-rose-600 hover:bg-rose-700' : 'bg-[#B9375E] hover:bg-[#9E2B4D]'
                            } px-2 sm:px-3 py-1 sm:py-1.5 text-[10px] sm:text-[11px] font-semibold text-white transition-colors whitespace-nowrap">
                              ${lockedOut ? 'รอคืน' : isDayFull ? 'ดูวันอื่น' : 'จองรุ่นนี้'}
                            </button>`
                      }
                    </div>
                  </div>
                </div>
              </article>
            `;
              })
              .join('')}
                  </div>
                </div>`
          }
        </section>

        <!-- Simplified 2-Step Ticket Booking Section -->
        <section id="booking" class="border-y border-[#EBCBD6] bg-[#F7E5EC]/70">
          <div class="mx-auto max-w-[1200px] px-6 py-14 space-y-8">
            <div class="text-center space-y-2">
              <p class="text-xs font-semibold text-[#9E2B4D]">thebunny cammy · เช่ากล้อง โคราช Grab</p>
              <h2 class="font-display text-xl sm:text-2xl font-semibold text-[#23191E]">จองคิว 2 ขั้นตอนง่ายๆ รับบิลตั๋วทันที</h2>
            </div>

            ${this.renderStepperBar()}

            ${
              !seeded
                ? `<div class="rounded-2xl border border-amber-300 bg-amber-50 p-4 text-xs text-amber-900">
                    หมายเหตุ: ระบบกำลังแสดงข้อมูลกล้องเริ่มต้น เมื่อแอดมินซิงก์ข้อมูลกล้องเรียบร้อยแล้วสามารถจองคิวได้ทันที
                  </div>`
                : ''
            }

            ${
              this.currentReceiptTicket
                ? `<div class="space-y-4">
                    <div class="rounded-2xl border border-emerald-300 bg-emerald-50 p-4 text-xs text-emerald-900 flex flex-wrap items-center justify-between gap-3">
                      <span class="leading-relaxed">จองสำเร็จเรียบร้อย! รหัสตั๋ว <strong class="font-mono">${escapeHtml(this.currentReceiptTicket.id.toUpperCase())}</strong> · <strong>ต้องส่งรูปหลักฐาน (บัตรประชาชน, เซลฟี่คู่บัตร, สลิป) ใน LINE @960njzha เท่านั้น</strong></span>
                      <a href="${escapeHtml(this.currentReceiptTicket.lineTicketUrl)}" target="_blank" rel="noopener noreferrer" data-send-line-ticket="1" class="min-h-[40px] inline-flex items-center rounded-full bg-[#06C755] px-4 py-2 font-semibold text-white hover:bg-[#05b14c] whitespace-nowrap shrink-0">
                        เปิด LINE @960njzha พร้อมสรุปคิว ↗
                      </a>
                      <button type="button" data-open-handoff="1" class="min-h-[40px] rounded-full bg-emerald-700 px-4 py-2 font-semibold text-white hover:bg-emerald-800 whitespace-nowrap shrink-0">
                        เปิดบิลตั๋วคิว
                      </button>
                    </div>
                    ${this.renderPostBookingRealPhotosCard(this.currentReceiptTicket, cameras, settings)}
                  </div>`
                : ''
            }

            <div class="rounded-3xl border border-[#DFB9C7] bg-white p-4 sm:p-8 shadow-sm">
              ${this.renderBookingStepContent(cameras, selectedCam, pricing, settings, loyalty, rules)}
            </div>
          </div>
        </section>

        <!-- Pickup Map + Loyalty & My Bookings -->
        <section id="pickup-map" class="mx-auto max-w-[1320px] px-6 py-14 space-y-12">
          <div class="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
            <div class="lg:col-span-5 rounded-3xl border border-[#EBCBD6] bg-white p-6 flex flex-col justify-between gap-4 text-xs">
              <div class="space-y-3">
                <p class="text-xs font-semibold text-[#9E2B4D]">จุดนัดรับกล้องเองฟรี (โคราช) &amp; Grab</p>
                <h3 class="font-display text-base sm:text-lg font-semibold text-[#23191E]">บ้านเลขที่ 90/1 · ตรงข้ามร้านเคบับ</h3>
                <div class="rounded-2xl border border-[#F2DCE4] bg-[#FFF8FA] p-3.5 space-y-1.5 text-[#23191E]">
                  <p class="font-semibold text-[#9E2B4D]">วิธีสังเกตจุดรับกล้อง</p>
                  <p>• บ้านรับกล้องอยู่<strong>ตรงข้ามร้านเคบับ</strong> มองเข้าไปจะเห็น<strong>กระเป๋ารับกล้อง</strong></p>
                  <p>• บ้าน 5 หลังฝั่งร้านเคบับ <strong>บ้านติดกำแพงหลังแรก</strong> (ใกล้ มทร. / ยูเทิร์นหน้า มทร. / ร้านนั่งป๊อก)</p>
                </div>
                <p class="text-[#5A444E] leading-relaxed">${escapeHtml(settings.pickupAddress || settings.pickupLocation)}</p>
                <p class="text-emerald-700 font-medium">• มารับกล้องเอง: ฟรีไม่มีค่าส่ง (เปิดดูรูปแผนที่หรือกด Google Maps ด้านล่างได้เลย)</p>
                <p class="text-[#5A444E] font-medium">• ในโคราช: เรียก Grab Express / GrabCar มารับได้ (จ่ายค่าส่งกับไรเดอร์ปลายทาง)</p>
                <p class="text-[#9E2B4D] font-medium">• ต่างจังหวัด: ค่าส่ง +${formatTHB(pricing.provincialShippingFee)} ทุกแพ็กเกจ (ร้านส่งให้ล่วงหน้า 1 วันก่อนรับ · ส่งคืนตามกำหนด และของถึงร้านวันถัดไป)</p>
                <p class="text-[#B9375E] font-semibold">• ⚠️ ส่งคืนต่างจังหวัด: ${escapeHtml(PROVINCIAL_RETURN_CUTOFF_RULE)}</p>
                <p class="text-[#6E5660]">เวลาทำการ: ${escapeHtml(settings.openHours)}</p>
              </div>
              <div class="flex flex-wrap gap-2">
                <button type="button" data-open-pickup-map="1" class="rounded-full bg-[#23191E] px-4 py-2 font-semibold text-white hover:bg-[#3A2B32] whitespace-nowrap shrink-0">
                  ขยายดูแผนที่บ้าน 90/1
                </button>
                <a href="${escapeHtml(mapUrl)}" target="_blank" rel="noopener noreferrer" class="rounded-full bg-[#B9375E] px-4 py-2 font-semibold text-white hover:bg-[#9E2B4D] whitespace-nowrap shrink-0">
                  Google Maps ↗
                </a>
                <button type="button" data-copy-grab="1" class="rounded-full border border-[#DFB9C7] px-4 py-2 font-medium text-[#23191E] hover:border-[#B9375E] whitespace-nowrap shrink-0">
                  คัดลอกที่อยู่ให้ Grab
                </button>
                <button type="button" id="hero-copy-line-btn" class="rounded-full border border-[#DFB9C7] px-4 py-2 font-medium text-[#9E2B4D] hover:border-[#B9375E] whitespace-nowrap shrink-0">
                  คัดลอก LINE ${escapeHtml(settings.lineId)}
                </button>
              </div>
            </div>

            <div class="lg:col-span-7 rounded-3xl border border-[#EBCBD6] bg-white p-5 sm:p-6 flex flex-col justify-between gap-3">
              <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span class="font-semibold text-[#9E2B4D]">แผนที่จุดรับกล้อง · บ้านเลขที่ 90/1 (ตรงข้ามร้านเคบับ)</span>
                <div class="flex items-center gap-3">
                  <button type="button" data-open-pickup-map="1" class="font-semibold text-[#B9375E] hover:underline whitespace-nowrap">
                    กดขยายดูเต็มจอ
                  </button>
                  <a href="${igUrl}" target="_blank" rel="noopener noreferrer" class="text-[#6E5660] hover:text-[#B9375E] whitespace-nowrap">IG ${escapeHtml(settings.igHandle)} →</a>
                </div>
              </div>
              <button type="button" data-open-pickup-map="1" class="group relative w-full overflow-hidden rounded-2xl border border-[#EBCBD6] bg-[#EFECE7] text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#B9375E]" title="คลิกเพื่อขยายดูแผนที่รับกล้อง บ้านเลขที่ 90/1">
                <img
                  src="${escapeHtml(this.getPickupMapDisplayImage(settings))}"
                  alt="แผนที่บ้านรับกล้อง บ้านเลขที่ 90/1 ตรงข้ามร้านเคบับ ใกล้ มทร. โคราช thebunny cammy"
                  referrerPolicy="no-referrer"
                  class="w-full max-h-[460px] object-contain mx-auto transition-transform duration-200 group-hover:scale-[1.01]"
                />
              </button>
              <p class="text-xs text-[#5A444E] rounded-xl bg-[#FFF8FA] border border-[#F2DCE4] px-4 py-2.5">
                ${escapeHtml(settings.blueprintNote || DEFAULT_STORE_SETTINGS.blueprintNote || '')}
              </p>
            </div>
          </div>

          <!-- Privacy-Safe Loyalty Stamp Card & Write-Only Condition Photo Portal -->
          <div id="loyalty" class="grid grid-cols-1 lg:grid-cols-12 gap-8">
            <div class="lg:col-span-5 rounded-3xl border border-[#DFB9C7] bg-white p-5 sm:p-6 space-y-4">
              <div class="flex items-center justify-between text-xs">
                <span class="font-semibold text-[#9E2B4D]">thebunny cammy Club</span>
                <span class="font-semibold text-[#B9375E] tabular-nums">1 วัน+ = +${pricing.dailyEarn} แต้ม (${formatTHB(pricing.pointValue)})</span>
              </div>
              <h3 class="font-display text-base sm:text-lg font-semibold text-[#23191E]">บัตรสะสมแสตมป์ &amp; แต้มสมาชิก</h3>
              <div class="grid grid-cols-3 sm:grid-cols-6 gap-1.5">
                ${this.renderStampBoxes(stamps, pricing.stampsTarget)}
              </div>
              <p class="text-xs text-[#5A444E] leading-relaxed">
                เช่ารายวัน <strong class="text-[#23191E]">1 วันขึ้นไป</strong> รับ <strong class="text-[#B9375E]">+${pricing.dailyEarn} แต้ม (1 แต้ม = ${formatTHB(pricing.pointValue)})</strong> และ <strong class="text-[#23191E]">+1 ดวงแสตมป์</strong> เมื่อแอดมินอนุมัติ ครบ ${pricing.stampsTarget} ดวงใช้สิทธิ์เช่าฟรีในครั้งที่ ${pricing.stampsTarget + 1} ได้เลย
              </p>

              <form id="loyalty-check-form" class="space-y-3 pt-3 border-t border-[#F2DCE4]">
                <label class="block text-xs font-medium text-[#23191E]">เช็กยอดแต้มสะสมด้วยเบอร์โทร (เก็บข้อมูลลูกค้าเป็นความลับสูงสุด)</label>
                <div class="flex flex-wrap gap-2">
                  <input
                    id="loyalty-phone-input"
                    type="tel"
                    required
                    minlength="8"
                    maxlength="20"
                    value="${escapeHtml(this.loyaltyPhoneInput)}"
                    placeholder="กรอกเบอร์โทร 08x-xxx-xxxx"
                    class="flex-1 min-w-[160px] min-h-[44px] rounded-full border border-[#DFB9C7] bg-[#FFFDFD] px-4 py-2 text-base sm:text-xs text-[#23191E] tabular-nums"
                  />
                  <button
                    type="submit"
                    ${this.isCheckingLoyalty ? 'disabled' : ''}
                    class="min-h-[44px] rounded-full bg-[#B9375E] px-5 py-2 text-xs font-semibold text-white hover:bg-[#9E2B4D] disabled:opacity-50 whitespace-nowrap"
                  >
                    ${this.isCheckingLoyalty ? 'กำลังเช็ก...' : 'เช็กแต้ม'}
                  </button>
                </div>
              </form>

              ${
                loyalty
                  ? `
                <div class="space-y-2.5 pt-2 border-t border-[#F2DCE4]">
                  <div class="flex items-baseline justify-between text-xs">
                    <span class="text-[#6E5660]">ระดับสมาชิก</span>
                    <span class="font-display text-sm font-bold text-[#9E2B4D]">${escapeHtml(loyalty.tier)}</span>
                  </div>
                  <div class="flex items-baseline justify-between">
                    <span class="text-xs text-[#6E5660]">แสตมป์ / แต้มส่วนลดคงเหลือ</span>
                    <span class="font-display text-xl font-bold text-[#23191E] tabular-nums">${stamps}/${pricing.stampsTarget} ดวง · ${loyalty.points} แต้ม</span>
                  </div>
                  <div class="h-2 w-full rounded-full bg-[#F7E5EC] overflow-hidden">
                    <div class="h-full bg-[#B9375E]" style="width: ${Math.min(100, (stamps / pricing.stampsTarget) * 100 || 5)}%"></div>
                  </div>
                  <div class="flex items-center justify-between text-[11px] text-[#6E5660]">
                    <span>${loyalty.found ? 'สามารถนำไปใช้ลดในขั้นตอนที่ 2 ได้เลย' : 'ยังไม่มีประวัติแต้มสะสมในระบบ'}</span>
                    <button type="button" id="clear-loyalty-view-btn" class="font-semibold text-[#9E2B4D] hover:underline">ซ่อนหน้าจอ</button>
                  </div>
                </div>
              `
                  : ''
              }
            </div>

            <div class="lg:col-span-7 rounded-3xl border border-[#EBCBD6] bg-white p-5 sm:p-6 space-y-4">
              <!-- Admin Post-Booking Real Camera Unit Photo Lookup by Ticket ID -->
              <div class="space-y-3 text-xs">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h4 class="font-display text-sm sm:text-base font-bold text-[#9E2B4D]">📸 ดูรูปตัวกล้องจริงที่แอดมินถ่ายส่งให้ (กรอกรหัสตั๋ว)</h4>
                    <p class="text-[11px] text-[#6E5660]">หลังคุณจองเสร็จ แอดมินจะถ่ายรูปกล้องจริงแนบให้ตามรหัสตั๋ว (เปิดดูได้ทุกเมื่อโดยไม่แสดงข้อมูลส่วนตัว)</p>
                  </div>
                </div>
                <form id="unit-photo-lookup-form" class="flex flex-wrap gap-2">
                  <input
                    id="unit-photo-ticket-input"
                    type="text"
                    required
                    value="${escapeHtml(this.unitLookupTicketId)}"
                    placeholder="กรอกรหัสตั๋ว เช่น #BK_XXXX"
                    class="flex-1 min-w-[180px] min-h-[44px] rounded-xl border border-[#DFB9C7] bg-[#FFFDFD] px-3.5 py-2 text-base sm:text-sm text-[#23191E] font-mono uppercase"
                  />
                  <button
                    type="submit"
                    ${this.isCheckingUnitPhotos ? 'disabled' : ''}
                    class="min-h-[44px] rounded-xl bg-[#9E2B4D] px-4 py-2 text-xs font-semibold text-white hover:bg-[#B9375E] disabled:opacity-50 whitespace-nowrap"
                  >
                    ${this.isCheckingUnitPhotos ? 'กำลังเปิดดู...' : 'ดูรูปกล้องจริง'}
                  </button>
                </form>
                ${
                  this.unitLookupCheckedId
                    ? this.unitLookupResult && this.unitLookupResult.photoUrls.length > 0
                      ? `<div class="rounded-2xl border border-emerald-300 bg-emerald-50/60 p-3.5 space-y-2.5">
                          <div class="flex flex-wrap items-center justify-between gap-2">
                            <span class="font-semibold text-emerald-900">✓ รูปตัวกล้องจริงสำหรับตั๋ว #${escapeHtml(this.unitLookupCheckedId.toUpperCase())} (${escapeHtml(this.unitLookupResult.cameraName)})</span>
                            ${
                              this.unitLookupResult.capturedAtIso
                                ? `<span class="text-[11px] text-emerald-800 tabular-nums">แนบเมื่อ: ${escapeHtml(formatThaiTimestamp(this.unitLookupResult.capturedAtIso))}</span>`
                                : ''
                            }
                          </div>
                          <div class="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                            ${this.unitLookupResult.photoUrls
                              .map(
                                (src, idx) => `
                              <button
                                type="button"
                                data-preview-real-img="${escapeHtml(src)}"
                                data-preview-real-title="รูปตัวกล้องจริงจากแอดมิน · #${escapeHtml(this.unitLookupCheckedId.toUpperCase())} (${idx + 1})"
                                class="group overflow-hidden rounded-xl border border-emerald-300 bg-white hover:border-[#B9375E] text-left"
                              >
                                <img src="${escapeHtml(src)}" alt="Admin real photo ${idx + 1}" referrerPolicy="no-referrer" class="aspect-[16/10] w-full object-cover group-hover:scale-[1.02] transition-transform" />
                                <span class="block px-2 py-1 text-[10px] font-medium text-emerald-900 text-center">รูปจริง #${idx + 1} · แตะขยาย</span>
                              </button>
                            `,
                              )
                              .join('')}
                          </div>
                        </div>`
                      : `<div class="rounded-xl border border-dashed border-[#DFB9C7] bg-[#FFF8FA] px-4 py-3 text-[11px] text-[#6E5660]">
                          ยังไม่พบรูปตัวกล้องจริงที่แอดมินแนบสำหรับตั๋ว <strong class="font-mono text-[#9E2B4D]">#${escapeHtml(this.unitLookupCheckedId.toUpperCase())}</strong> (แอดมินอาจกำลังเตรียมกล้องถ่ายรูปให้ หรือตรวจสอบรหัสตั๋วอีกครั้งค่ะ)
                        </div>`
                    : ''
                }
              </div>
            </div>
          </div>
        </section>

        <!-- Camera Usage Guide & Extension / Penalty Policy Section (Collapsible) -->
        <section id="usage-guide" class="mx-auto max-w-[1320px] px-4 sm:px-6 pb-12">
          <details class="rounded-3xl border border-[#DFB9C7] bg-white p-5 sm:p-6 shadow-sm group">
            <summary class="cursor-pointer flex flex-wrap items-center justify-between gap-3 list-none select-none">
              <div>
                <h2 class="font-display text-base sm:text-lg font-semibold text-[#23191E]">คู่มือวิธีใช้งานกล้อง &amp; การต่อเวลา / ค่าปรับ</h2>
                <p class="text-xs text-[#6E5660] mt-0.5">แตะเพื่อเปิดอ่าน 8 ขั้นตอนการใช้งานและเงื่อนไขการเคลมแบต</p>
              </div>
              <span class="rounded-full border border-[#DFB9C7] bg-[#FFF5F8] px-4 py-1.5 text-xs font-semibold text-[#9E2B4D] whitespace-nowrap shrink-0">
                เปิด / ปิดคู่มือ ▾
              </span>
            </summary>
            <div class="space-y-6 pt-5 mt-4 border-t border-[#F2DCE4]">
              <div class="flex flex-wrap items-center justify-between gap-3">
              <div class="flex lg:hidden w-full sm:w-auto gap-2">
                <button
                  type="button"
                  data-usage-tab="steps"
                  class="flex-1 min-h-[40px] rounded-full px-4 py-2 text-xs font-semibold transition-colors ${
                    this.usageGuideTab === 'steps'
                      ? 'bg-[#B9375E] text-white'
                      : 'border border-[#DFB9C7] bg-[#FFF8FA] text-[#5A444E]'
                  }"
                >
                  1. วิธีใช้งาน (8 ขั้นตอน)
                </button>
                <button
                  type="button"
                  data-usage-tab="policy"
                  class="flex-1 min-h-[40px] rounded-full px-4 py-2 text-xs font-semibold transition-colors ${
                    this.usageGuideTab === 'policy'
                      ? 'bg-[#B9375E] text-white'
                      : 'border border-[#DFB9C7] bg-[#FFF8FA] text-[#5A444E]'
                  }"
                >
                  2. ต่อเวลา · ค่าปรับ · แบต
                </button>
              </div>
            </div>

            <div class="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
              <!-- Panel 1: 8-Step Camera Usage Guide -->
              <div class="${this.usageGuideTab === 'steps' ? 'block' : 'hidden lg:block'} rounded-2xl border-2 border-[#F2DCE4] bg-[#FFFDFD] p-4 sm:p-5 space-y-4">
                <div class="rounded-full bg-[#B9375E] px-4 py-2 text-center text-sm font-bold text-white shadow-sm">
                  วิธีการใช้งานกล้องดิจิตอล (8 ขั้นตอน)
                </div>

                <div class="space-y-3 text-xs">
                  <div class="rounded-xl border border-[#F2DCE4] bg-white p-3.5 space-y-1">
                    <p class="font-bold text-[#9E2B4D]">1. ตรวจสอบอุปกรณ์ให้ครบก่อนใช้งาน</p>
                    <p class="text-[#4A353F]">กล้อง · แบตเตอรี่ · เมมโมรีการ์ด (SD Card 32GB) · สายคล้องมือ</p>
                  </div>

                  <div class="rounded-xl border border-[#F2DCE4] bg-white p-3.5 space-y-2">
                    <p class="font-bold text-[#9E2B4D]">2. ใส่แบตเตอรี่และเมมโมรีการ์ด</p>
                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-[#4A353F]">
                      <div class="rounded-lg bg-[#FFF8FA] p-2.5 space-y-1">
                        <p class="font-semibold text-[#23191E]">2.1 ใส่แบตเตอรี่</p>
                        <p>1) เปิดฝาแบตเตอรี่ใต้กล้อง</p>
                        <p>2) ใส่แบตเตอรี่ให้ขั้ว <strong>(+)</strong> และ <strong>(-)</strong> ตรงตามสัญลักษณ์</p>
                        <p>3) ปิดฝาแบตเตอรี่ให้สนิท</p>
                      </div>
                      <div class="rounded-lg bg-[#FFF8FA] p-2.5 space-y-1">
                        <p class="font-semibold text-[#23191E]">2.2 ใส่เมมโมรีการ์ด</p>
                        <p>1) ใส่เมมการ์ดตามตำแหน่งช่องเสียบ</p>
                        <p>2) ดันเมมการ์ดเข้าไปให้สุด</p>
                        <p class="font-semibold text-[#B9375E]">*ดันแล้วจะได้ยินเสียงคลิก</p>
                      </div>
                    </div>
                  </div>

                  <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <div class="rounded-xl border border-[#F2DCE4] bg-white p-3.5 space-y-1">
                      <p class="font-bold text-[#9E2B4D]">3. เปิดกล้อง</p>
                      <p class="text-[#4A353F]">กดปุ่ม <strong>ON/OFF</strong> ไฟหน้าจอจะติดขึ้น กล้องพร้อมใช้งาน</p>
                    </div>
                    <div class="rounded-xl border border-[#F2DCE4] bg-white p-3.5 space-y-1">
                      <p class="font-bold text-[#9E2B4D]">4. ถ่ายรูป (โฟกัสสีเขียว)</p>
                      <p class="text-[#4A353F]">จับมั่นคง → เล็งหน้าจอ → กดชัตเตอร์ลงครึ่งหนึ่งเพื่อโฟกัส (กรอบสีเขียว) → กดลงสุดเพื่อถ่ายภาพ</p>
                    </div>
                  </div>

                  <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <div class="rounded-xl border border-[#F2DCE4] bg-white p-3.5 space-y-1">
                      <p class="font-bold text-[#9E2B4D]">5. ดูภาพที่ถ่าย</p>
                      <p class="text-[#4A353F]">1) กดปุ่ม <strong>▶ (Play)</strong><br />2) ใช้ปุ่ม <strong>◀ ▶</strong> เพื่อเลื่อนดูรูป</p>
                    </div>
                    <div class="rounded-xl border border-[#F2DCE4] bg-white p-3.5 space-y-1">
                      <p class="font-bold text-[#9E2B4D]">6. ลบภาพ</p>
                      <p class="text-[#4A353F]">1) กดปุ่มถังขยะ (Delete) → 2) เลือกรูป → 3) กด OK → 4) เลือก “ลบ” แล้วกด OK อีกครั้ง</p>
                    </div>
                  </div>

                  <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <div class="rounded-xl border border-[#F2DCE4] bg-white p-3.5 space-y-1">
                      <p class="font-bold text-[#9E2B4D]">7. ปิดกล้อง</p>
                      <p class="text-[#4A353F]">กดปุ่ม <strong>ON/OFF</strong> ไฟหน้าจอจะดับลง</p>
                    </div>
                    <div class="rounded-xl border border-[#F2DCE4] bg-white p-3.5 space-y-1">
                      <p class="font-bold text-[#9E2B4D]">8. เก็บอุปกรณ์ให้ครบ</p>
                      <p class="text-[#4A353F]">เก็บกล้อง แบตเตอรี่ เมมโมรีการ์ด และอุปกรณ์ทุกชิ้นให้ครบ เพื่อส่งคืนตามเวลาที่กำหนด</p>
                    </div>
                  </div>
                </div>

                <p class="rounded-full bg-[#F7DCE6] px-4 py-2 text-center text-[11px] font-semibold text-[#9E2B4D]">
                  ใช้งานด้วยความระมัดระวัง เพื่อภาพสวยและอายุการใช้งานที่ยาวนาน
                </p>
              </div>

              <!-- Panel 2: Extension, Penalty, Battery Claim & Contact -->
              <div class="${this.usageGuideTab === 'policy' ? 'block' : 'hidden lg:block'} rounded-2xl border-2 border-[#F2DCE4] bg-[#FFFDFD] p-4 sm:p-5 space-y-4">
                <div class="rounded-full bg-[#B9375E] px-4 py-2 text-center text-sm font-bold text-white shadow-sm">
                  การต่อเวลา · ค่าปรับ · ปัญหาแบตเตอรี่
                </div>

                <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  <div class="rounded-xl border border-[#DFB9C7] bg-white p-3.5 space-y-1">
                    <p class="font-bold text-[#9E2B4D]">การต่อเวลา</p>
                    <p class="text-[#4A353F] leading-relaxed">หากต้องการต่อเวลา กรุณาแจ้งล่วงหน้าก่อนครบเวลา <strong>อย่างน้อย 10 นาที</strong></p>
                  </div>
                  <div class="rounded-xl border border-rose-200 bg-rose-50/70 p-3.5 space-y-1">
                    <p class="font-bold text-rose-800">ค่าปรับ</p>
                    <p class="text-rose-900 leading-relaxed">หากไม่แจ้งล่วงหน้าว่าต่อเวลา หลังจากครบกำหนดเวลาแล้ว คิดค่าปรับเป็น <strong>“สองเท่าของค่าเช่ารายวัน”</strong></p>
                  </div>
                </div>

                <div class="rounded-xl border border-amber-300 bg-amber-50/70 p-3.5 space-y-1.5 text-xs text-amber-950">
                  <p class="font-bold text-amber-900">กรณีสำคัญ</p>
                  <p>• ลูกค้าที่หนีหาย ไม่คืนกล้องเลย ทางร้านดำเนินคดีให้ถึงที่สุด ไม่ผ่อนปรนทุกกรณี</p>
                  <p>• ทางร้านไม่สามารถคืนเงินได้ แต่สามารถเพิ่มเวลาให้ได้เท่านั้น (ไม่มีการเปลี่ยนตัวกล้องให้)</p>
                </div>

                <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  <div class="rounded-xl border border-[#DFB9C7] bg-white p-3.5 space-y-1">
                    <p class="font-bold text-[#9E2B4D]">ปัญหาแบตเตอรี่ (พบน้อยมาก)</p>
                    <p class="text-[#4A353F] leading-relaxed">
                      หากพบว่าแบตหมด หรือเปิดไม่ติด แจ้งเคลมเพิ่มเวลาได้ <strong class="text-[#B9375E]">เฉพาะลูกค้ารายชั่วโมงเท่านั้น [แจ้งภายใน 10 นาที]</strong> (ไม่สามารถคืนเงินได้ เพิ่มเวลาให้ได้เท่านั้น)
                    </p>
                  </div>
                  <div class="rounded-xl border border-[#DFB9C7] bg-[#FFF8FA] p-3.5 space-y-1">
                    <p class="font-bold text-[#9E2B4D]">หมายเหตุ (กล้องรุ่น Canon 115)</p>
                    <p class="text-[#4A353F] leading-relaxed">
                      หากเปิดแล้วขึ้นว่า <strong>“แบตหมด”</strong> ให้ลองปิดแล้วเปิดใหม่อีกครั้ง <strong>(เป็นเฉพาะกล้องรุ่น Canon 115 เท่านั้น)</strong>
                    </p>
                  </div>
                </div>

                <div class="rounded-xl border border-[#F2DCE4] bg-white p-3.5 space-y-2 text-xs">
                  <p class="font-bold text-[#9E2B4D]">การดูแลกล้องระหว่างใช้งาน</p>
                  <div class="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center text-[11px] text-[#4A353F]">
                    <div class="rounded-lg bg-[#FFF8FA] p-2">ห้ามตก กระแทก หรือโดนน้ำ</div>
                    <div class="rounded-lg bg-[#FFF8FA] p-2">ใช้งานอย่างระมัดระวัง</div>
                    <div class="rounded-lg bg-[#FFF8FA] p-2">ไม่ถอดแยกชิ้นส่วนหรือดัดแปลง</div>
                    <div class="rounded-lg bg-[#FFF8FA] p-2">เก็บในกระเป๋าที่ให้มาเท่านั้น</div>
                  </div>
                </div>

                <div class="rounded-xl border border-[#DFB9C7] bg-[#FCEEF3]/60 p-3.5 text-xs space-y-1.5">
                  <p class="font-bold text-[#9E2B4D]">ช่องทางการติดต่อร้าน</p>
                  <div class="flex flex-wrap gap-x-4 gap-y-1 text-[#23191E]">
                    <a href="${igUrl}" target="_blank" rel="noopener noreferrer" class="hover:text-[#B9375E] underline underline-offset-2">IG: ${escapeHtml(igHandleClean)}</a>
                    <a href="${lineUrl}" target="_blank" rel="noopener noreferrer" class="hover:text-[#06C755] underline underline-offset-2">LINE: ${escapeHtml(settings.lineId)}</a>
                    <a href="tel:0651048456" class="font-semibold text-[#B9375E] tabular-nums hover:underline">โทร: 065-104-8456</a>
                    <span class="text-[#6E5660]">โคราช · และจัดส่งพัสดุทั่วไทย</span>
                  </div>
                </div>
              </div>
            </div>
            </div>
          </details>
        </section>

        <!-- Footer -->
        <footer id="contact" class="border-t border-[#EBCBD6] bg-[#F7E5EC]">
          <div class="mx-auto flex max-w-[1320px] flex-wrap items-center justify-between gap-6 px-6 py-10 text-xs text-[#5A444E]">
            <div class="space-y-1">
              <p class="font-display text-lg font-bold text-[#23191E]">thebunny <span class="italic text-[#B9375E]">cammy</span></p>
              <p>IG: <strong class="text-[#9E2B4D]">${escapeHtml(settings.igHandle)}</strong> · LINE: <strong class="text-[#23191E]">${escapeHtml(settings.lineId)}</strong> · โทร <a href="tel:0651048456" class="font-semibold text-[#9E2B4D] tabular-nums">065-104-8456</a></p>
            </div>
            <div class="space-y-1 text-left sm:text-right">
              <p>${escapeHtml(settings.pickupLocation)} · ต่อเวลาแจ้งล่วงหน้า 10 นาที</p>
              <p>เวลาทำการ: ${escapeHtml(settings.openHours)}</p>
            </div>
          </div>
        </footer>
      </div>

      ${this.renderToneModal(cameras, settings)}
      ${this.renderTicketAndHandoffModal(cameras, settings)}
      ${this.renderPricePosterModal(cameras)}
      ${this.renderPickupMapModal(settings)}
      ${this.renderQrZoomModal(settings)}
      ${this.renderPhotoPreviewModal()}
    `;
  }

  private renderPhotoPreviewModal(): string {
    if (!this.previewPhotoUrl) return '';
    return `
      <div class="fixed inset-0 z-[60] flex items-center justify-center bg-[#23191E]/90 backdrop-blur-sm p-3 sm:p-4 overflow-y-auto">
        <div class="w-full max-w-xl max-h-[92dvh] overflow-y-auto rounded-3xl border border-[#EBCBD6] bg-white p-4 sm:p-5 my-4 space-y-3 shadow-2xl">
          <div class="flex items-start justify-between gap-3 border-b border-[#F2DCE4] pb-3">
            <h3 class="font-display text-sm sm:text-base font-semibold text-[#23191E]">${escapeHtml(this.previewPhotoTitle || 'รูปจริงตัวกล้องของทางร้าน')}</h3>
            <button type="button" id="close-real-photo-preview-btn" class="min-h-[38px] rounded-full border border-[#DFB9C7] px-4 py-1 text-xs font-medium text-[#6E5660] hover:text-[#23191E] shrink-0">ปิด</button>
          </div>
          <div class="overflow-hidden rounded-2xl border border-[#EBCBD6] bg-[#FAF2F5] p-1">
            <img src="${escapeHtml(this.previewPhotoUrl)}" alt="${escapeHtml(this.previewPhotoTitle)}" referrerPolicy="no-referrer" class="w-full max-h-[72dvh] object-contain mx-auto rounded-xl" />
          </div>
        </div>
      </div>
    `;
  }

  private renderQrZoomModal(settings: StorePublicSettings): string {
    const qrUrl = (settings.qrImageUrl || '').trim();
    if (!this.qrZoomModalOpen || !qrUrl) return '';
    return `
      <div class="fixed inset-0 z-50 flex items-center justify-center bg-[#23191E]/90 backdrop-blur-sm p-3 sm:p-4 overflow-y-auto">
        <div class="w-full max-w-lg max-h-[92dvh] overflow-y-auto rounded-3xl border border-[#EBCBD6] bg-white p-4 sm:p-6 my-4 space-y-3 shadow-2xl text-center">
          <div class="flex items-start justify-between gap-3 border-b border-[#F2DCE4] pb-3 text-left">
            <div>
              <p class="text-xs font-semibold text-[#9E2B4D]">${escapeHtml(settings.bankName || 'ธนาคารออมสิน / พร้อมเพย์ PromptPay')}</p>
              <h3 class="font-display text-base font-semibold text-[#23191E]">สแกนชำระเงิน · ${escapeHtml(settings.promptPayName)}</h3>
            </div>
            <button type="button" id="close-qr-zoom-btn" class="min-h-[40px] rounded-full border border-[#DFB9C7] px-4 py-1.5 text-xs font-medium text-[#6E5660] hover:text-[#23191E] shrink-0">ปิด</button>
          </div>
          <div class="overflow-hidden rounded-2xl border border-[#EBCBD6] bg-[#FFF8FA] p-2">
            <img src="${escapeHtml(qrUrl)}" alt="QR PromptPay Fullscreen" referrerPolicy="no-referrer" class="w-full max-h-[70dvh] object-contain mx-auto rounded-xl" />
          </div>
          <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span class="font-mono font-bold text-[#23191E] tabular-nums">เลขบัญชี: ${escapeHtml(settings.promptPayId)}</span>
            <button type="button" data-copy-promptpay="1" class="min-h-[40px] rounded-full bg-[#B9375E] px-4 py-1.5 font-semibold text-white hover:bg-[#9E2B4D]">
              คัดลอกเลขบัญชี
            </button>
          </div>
        </div>
      </div>
    `;
  }

  private getPosterSignature(cameras: CameraItem[], settings: StorePublicSettings): string {
    const activePart = cameras
      .filter((c) => c.isActive !== false)
      .map((c) => {
        const hp = c.hourlyPackages ? JSON.stringify(c.hourlyPackages) : '';
        const dp = c.dailyPackages ? JSON.stringify(c.dailyPackages) : '';
        return `${c.id}:${c.name}:${c.brand}:${c.imageUrl.slice(-24)}:${c.hourlyRate}:${c.dailyRate}:${hp}:${dp}`;
      })
      .join('|');
    return `${activePart}#${settings.lineId || ''}#${settings.igHandle || ''}`;
  }

  private async ensurePosterSheets(
    cameras: CameraItem[],
    settings: StorePublicSettings,
    force = false,
  ): Promise<void> {
    const sig = this.getPosterSignature(cameras, settings);
    if (!force && this.posterSheets.length > 0 && this.posterSheetsSignature === sig) {
      return;
    }
    if (this.posterSheetsLoading) return;

    this.posterSheetsLoading = true;
    this.posterSheetsError = '';
    this.onStateChange();

    try {
      const sheets = await generatePricePosterSheets(cameras, settings);
      this.posterSheets = sheets;
      this.posterSheetsSignature = sig;
      if (sheets.length === 1 && this.posterActiveTab === 2) {
        this.posterActiveTab = 1;
      }
    } catch {
      this.posterSheetsError = 'จัดทำรูปตารางราคาไม่สำเร็จ กรุณาลองกดสร้างรูปใหม่อีกครั้งค่ะ';
    } finally {
      this.posterSheetsLoading = false;
      this.onStateChange();
    }
  }

  private renderPricePosterModal(cameras: CameraItem[]): string {
    if (!this.pricePosterModalOpen) return '';
    const is430fCam = (c: CameraItem) =>
      c.id === 'cam_canon_ixy_430f' || c.name.toLowerCase().includes('430');
    const isPhoneCam = (c: CameraItem) =>
      c.brand.toLowerCase() === 'apple' || c.name.toLowerCase().includes('iphone');
    const activeCams = cameras.filter((c) => c.isActive !== false);
    const stdCams = activeCams.filter((c) => !is430fCam(c) && !isPhoneCam(c));
    const ixy430fCams = activeCams.filter((c) => is430fCam(c));
    const phoneCams = activeCams.filter((c) => isPhoneCam(c));

    const visibleSheets =
      this.posterActiveTab === 'all'
        ? this.posterSheets
        : this.posterSheets.filter((s) => s.sheetNumber === this.posterActiveTab);

    return `
      <div class="fixed inset-0 z-50 flex items-center justify-center bg-[#23191E]/80 backdrop-blur-sm p-3 sm:p-4 overflow-y-auto">
        <div class="w-full max-w-4xl max-h-[92dvh] overflow-y-auto rounded-3xl border border-[#EBCBD6] bg-gradient-to-b from-[#FFF9FB] to-[#FCEEF3] p-4 sm:p-6 my-4 space-y-4 shadow-2xl">
          <div class="flex items-start justify-between gap-3 border-b border-[#EBCBD6] pb-3">
            <div>
              <p class="text-xs font-semibold text-[#9E2B4D]">thebunny cammy · รูปตารางราคาอัปเดตตามสต็อกจริง</p>
              <h3 class="font-display text-base sm:text-xl font-semibold text-[#23191E]">ตารางราคาเช่ากล้องทั้งหมด (${activeCams.length} รุ่นปัจจุบัน · ${this.posterSheets.length > 1 ? '2 แผ่น' : 'พร้อมบันทึกรูป'})</h3>
            </div>
            <button type="button" id="close-price-poster-btn" class="min-h-[40px] rounded-full border border-[#DFB9C7] bg-white px-4 py-1.5 text-xs font-medium text-[#6E5660] hover:text-[#23191E] shrink-0">ปิด</button>
          </div>

          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="inline-flex flex-wrap items-center gap-1.5 rounded-2xl border border-[#EBCBD6] bg-white p-1">
              <button
                type="button"
                data-poster-tab="all"
                class="rounded-xl px-3 py-1.5 text-xs font-semibold transition-colors ${this.posterActiveTab === 'all' ? 'bg-[#D63372] text-white' : 'text-[#6E5660] hover:text-[#23191E]'}"
              >
                ${this.posterSheets.length > 1 ? 'ดูทั้ง 2 แผ่น' : 'ดูทั้งหมด'}
              </button>
              ${this.posterSheets
                .map(
                  (s) => `
                    <button
                      type="button"
                      data-poster-tab="${s.sheetNumber}"
                      class="rounded-xl px-3 py-1.5 text-xs font-semibold transition-colors ${this.posterActiveTab === s.sheetNumber ? 'bg-[#D63372] text-white' : 'text-[#6E5660] hover:text-[#23191E]'}"
                    >
                      แผ่นที่ ${s.sheetNumber}
                    </button>
                  `,
                )
                .join('')}
            </div>

            <div class="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-regenerate-posters="1"
                ${this.posterSheetsLoading ? 'disabled' : ''}
                class="rounded-full border border-[#DFB9C7] bg-white px-3.5 py-2 text-xs font-semibold text-[#6E5660] hover:border-[#B9375E] hover:text-[#9E2B4D] disabled:opacity-50"
              >
                สร้างรูปใหม่
              </button>
              ${
                this.posterSheets.length > 1
                  ? `
                    <button
                      type="button"
                      data-download-all-posters="1"
                      ${this.posterSheetsLoading ? 'disabled' : ''}
                      class="rounded-full bg-[#D63372] px-4 py-2 text-xs font-bold text-white shadow-sm hover:bg-[#B9375E] disabled:opacity-50"
                    >
                      บันทึกทั้ง 2 แผ่น (PNG)
                    </button>
                  `
                  : ''
              }
            </div>
          </div>

          ${
            this.posterSheetsLoading
              ? `
                <div class="rounded-2xl border border-[#EBCBD6] bg-white py-14 px-4 text-center space-y-3">
                  <div class="mx-auto h-9 w-9 rounded-full border-4 border-[#FCE4EE] border-t-[#D63372] animate-spin"></div>
                  <p class="text-sm font-semibold text-[#9E2B4D]">กำลังจัดทำรูปตารางราคา 2 แผ่น...</p>
                  <p class="text-xs text-[#6E5660]">ดึงรูปและราคาจริงของกล้องทั้ง ${activeCams.length} รุ่นปัจจุบัน</p>
                </div>
              `
              : this.posterSheetsError
                ? `
                  <div class="rounded-2xl border border-red-200 bg-red-50 py-10 px-4 text-center space-y-3">
                    <p class="text-sm font-semibold text-red-700">${escapeHtml(this.posterSheetsError)}</p>
                    <button type="button" data-regenerate-posters="1" class="rounded-full bg-[#D63372] px-4 py-2 text-xs font-semibold text-white hover:bg-[#B9375E]">ลองสร้างรูปใหม่</button>
                  </div>
                `
                : visibleSheets.length > 0
                  ? `
                    <div class="grid grid-cols-1 ${this.posterActiveTab === 'all' && visibleSheets.length > 1 ? 'md:grid-cols-2' : 'max-w-xl mx-auto'} gap-4">
                      ${visibleSheets
                        .map(
                          (sheet) => `
                            <div class="rounded-2xl border border-[#EBCBD6] bg-white p-2.5 sm:p-3 space-y-2.5 shadow-sm">
                              <div class="flex items-center justify-between gap-2 px-1">
                                <span class="text-xs font-bold text-[#9E2B4D] truncate">${escapeHtml(sheet.title)}</span>
                                <span class="shrink-0 rounded-full bg-[#FCE4EE] px-2.5 py-0.5 text-[10px] font-bold text-[#D63372]">${sheet.sheetNumber}/${sheet.totalSheets}</span>
                              </div>
                              <div class="overflow-hidden rounded-xl border border-[#F2DCE4] bg-[#FFF0F6]">
                                <img
                                  src="${sheet.dataUrl}"
                                  alt="${escapeHtml(sheet.title)}"
                                  class="w-full h-auto block select-auto"
                                />
                              </div>
                              <button
                                type="button"
                                data-download-poster="${sheet.sheetNumber}"
                                class="w-full rounded-full bg-[#D63372] py-2.5 text-xs font-bold text-white shadow-sm hover:bg-[#B9375E] transition-colors"
                              >
                                บันทึกรูปแผ่นที่ ${sheet.sheetNumber} (PNG)
                              </button>
                            </div>
                          `,
                        )
                        .join('')}
                    </div>
                    <p class="text-center text-[11px] text-[#6E5660]">
                      บนมือถือ iPhone / Safari สามารถกดค้างที่รูปภาพเพื่อบันทึกลงแอปรูปภาพได้เช่นกันค่ะ
                    </p>
                  `
                  : `
                    <div class="rounded-2xl border border-[#EBCBD6] bg-white py-10 px-4 text-center space-y-2">
                      <p class="text-xs text-[#6E5660]">ยังไม่มีรูปโปสเตอร์ กดปุ่มด้านล่างเพื่อจัดทำรูปตารางราคาจากสต็อกปัจจุบัน</p>
                      <button type="button" data-regenerate-posters="1" class="rounded-full bg-[#D63372] px-4 py-2 text-xs font-semibold text-white">สร้างรูปตารางราคา</button>
                    </div>
                  `
          }

          <details class="rounded-2xl border border-[#EBCBD6] bg-white/90 overflow-hidden">
            <summary class="cursor-pointer select-none px-4 py-2.5 text-xs font-semibold text-[#9E2B4D] hover:bg-[#FFF5F8]">
              ดูตารางราคาแบบข้อความเร็ว ๆ (${activeCams.length} รุ่น · IXUS/A ${stdCams.length}, 430F ${ixy430fCams.length}, iPhone ${phoneCams.length})
            </summary>
            <div class="p-3 pt-1 grid grid-cols-1 md:grid-cols-2 gap-3 text-xs tabular-nums">
              <div class="rounded-xl border border-[#EBCBD6] bg-white overflow-hidden">
                <div class="bg-[#B9375E] text-white px-3 py-1.5 font-display text-[11px] font-bold">เรทรายชั่วโมง</div>
                <table class="w-full text-center border-collapse">
                  <thead>
                    <tr class="border-b border-[#F2DCE4] bg-[#FFF8FA] text-[10px] text-[#6E5660]">
                      <th class="py-1 px-2 text-left">เวลา</th>
                      <th class="py-1 px-2">IXUS / A</th>
                      <th class="py-1 px-2 text-[#9E2B4D]">IXY 430F</th>
                      <th class="py-1 px-2 text-sky-900">iPhone</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-[#F2DCE4]">
                    <tr><td class="py-1 px-2 text-left font-semibold">1 ชม.</td><td class="text-[#C7B0BA]">—</td><td class="text-[#C7B0BA]">—</td><td class="font-bold text-sky-900">฿49</td></tr>
                    <tr><td class="py-1 px-2 text-left font-semibold">2 ชม.</td><td class="text-[#C7B0BA]">—</td><td class="text-[#C7B0BA]">—</td><td class="font-bold text-sky-900">฿79</td></tr>
                    <tr><td class="py-1 px-2 text-left font-semibold">3 ชม.</td><td class="font-bold">฿100</td><td class="font-bold text-[#9E2B4D]">฿155</td><td class="font-bold text-sky-900">฿89</td></tr>
                    <tr><td class="py-1 px-2 text-left font-semibold">4 ชม.</td><td class="font-bold">฿120</td><td class="font-bold text-[#9E2B4D]">฿169</td><td class="font-bold text-sky-900">฿100</td></tr>
                    <tr><td class="py-1 px-2 text-left font-semibold">5 ชม.</td><td class="font-bold">฿150</td><td class="font-bold text-[#9E2B4D]">฿179</td><td class="font-bold text-sky-900">฿130</td></tr>
                    <tr><td class="py-1 px-2 text-left font-semibold">6 ชม.</td><td class="font-bold">฿180</td><td class="font-bold text-[#9E2B4D]">฿215</td><td class="font-bold text-sky-900">฿150</td></tr>
                    <tr><td class="py-1 px-2 text-left font-semibold">7 ชม.</td><td class="font-bold">฿200</td><td class="font-bold text-[#9E2B4D]">฿250</td><td class="font-bold text-sky-900">฿180</td></tr>
                  </tbody>
                </table>
              </div>

              <div class="rounded-xl border border-[#EBCBD6] bg-white overflow-hidden">
                <div class="bg-[#23191E] text-white px-3 py-1.5 font-display text-[11px] font-bold">เรทรายวัน (1–7 วัน)</div>
                <table class="w-full text-center border-collapse">
                  <thead>
                    <tr class="border-b border-[#F2DCE4] bg-[#FFF8FA] text-[10px] text-[#6E5660]">
                      <th class="py-1 px-2 text-left">จำนวนวัน</th>
                      <th class="py-1 px-2">IXUS / A</th>
                      <th class="py-1 px-2 text-[#9E2B4D]">IXY 430F</th>
                      <th class="py-1 px-2 text-sky-900">iPhone</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-[#F2DCE4]">
                    <tr><td class="py-1 px-2 text-left font-semibold">1 วัน</td><td class="font-bold">฿270</td><td class="font-bold text-[#9E2B4D]">฿350</td><td class="font-bold text-sky-900">฿189</td></tr>
                    <tr><td class="py-1 px-2 text-left font-semibold">2 วัน</td><td class="font-bold">฿390</td><td class="font-bold text-[#9E2B4D]">฿470</td><td class="font-bold text-sky-900">฿229</td></tr>
                    <tr><td class="py-1 px-2 text-left font-semibold">3 วัน</td><td class="font-bold">฿490</td><td class="font-bold text-[#9E2B4D]">฿600</td><td class="font-bold text-sky-900">฿299</td></tr>
                    <tr><td class="py-1 px-2 text-left font-semibold">4 วัน</td><td class="font-bold">฿570</td><td class="font-bold text-[#9E2B4D]">฿650</td><td class="font-bold text-sky-900">฿350</td></tr>
                    <tr><td class="py-1 px-2 text-left font-semibold">5 วัน</td><td class="font-bold">฿650</td><td class="font-bold text-[#9E2B4D]">฿700</td><td class="font-bold text-sky-900">฿389</td></tr>
                    <tr><td class="py-1 px-2 text-left font-semibold">6 วัน</td><td class="font-bold">฿700</td><td class="font-bold text-[#9E2B4D]">฿750</td><td class="font-bold text-sky-900">฿399</td></tr>
                    <tr><td class="py-1 px-2 text-left font-semibold">7 วัน</td><td class="font-bold">฿750</td><td class="font-bold text-[#9E2B4D]">฿800</td><td class="font-bold text-sky-900">฿450</td></tr>
                  </tbody>
                </table>
              </div>
            </div>
          </details>

          <p class="rounded-xl bg-white/80 border border-[#EBCBD6] px-3 py-2 text-[11px] text-[#5A444E] text-center">
            มัดจำกล้อง ฿100 (คืนเมื่อส่งครบ) · เช่า 2 วันขึ้นไปเช่ารีเฟลกซ์ฟรี · เกิน 2 วันแถมพวงกุญแจสุ่ม · ส่งต่างจังหวัด +฿85
          </p>
        </div>
      </div>
    `;
  }

  private renderPickupMapModal(settings: StorePublicSettings): string {
    if (!this.pickupMapModalOpen) return '';
    const mapUrl = this.getStoreMapUrl(settings);
    return `
      <div class="fixed inset-0 z-50 flex items-center justify-center bg-[#23191E]/85 backdrop-blur-sm p-3 sm:p-4 overflow-y-auto">
        <div class="w-full max-w-2xl max-h-[90dvh] overflow-y-auto rounded-3xl border border-[#EBCBD6] bg-white p-4 sm:p-6 my-4 space-y-4 shadow-2xl">
          <div class="flex items-start justify-between gap-3 border-b border-[#F2DCE4] pb-3">
            <div>
              <p class="text-xs font-semibold text-[#9E2B4D]">thebunny cammy · แผนที่จุดรับกล้อง (โคราช)</p>
              <h3 class="font-display text-base sm:text-lg font-semibold text-[#23191E]">บ้านเลขที่ 90/1 · ตรงข้ามร้านเคบับ ใกล้ มทร.</h3>
              <p class="text-xs text-[#5A444E] mt-0.5">บ้าน 5 หลังฝั่งร้านเคบับ ติดกำแพงหลังแรก มองเข้าไปจะเห็นกระเป๋ารับกล้อง</p>
            </div>
            <button type="button" id="close-pickup-map-btn" class="min-h-[40px] rounded-full border border-[#DFB9C7] px-4 py-1.5 text-xs font-medium text-[#6E5660] hover:text-[#23191E] shrink-0">ปิด</button>
          </div>
          <div class="overflow-hidden rounded-2xl border border-[#EBCBD6] bg-[#EFECE7]">
            <img src="${escapeHtml(this.getPickupMapDisplayImage(settings))}" alt="แผนที่บ้านรับกล้อง บ้านเลขที่ 90/1 ตรงข้ามร้านเคบับ thebunny cammy" referrerPolicy="no-referrer" class="w-full max-h-[65dvh] object-contain mx-auto" />
          </div>
          <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span class="text-[#5A444E]">ทัก LINE ${escapeHtml(settings.lineId)} เมื่อถึงหน้าบ้าน</span>
            <div class="flex flex-wrap gap-2">
              <button type="button" data-copy-grab="1" class="min-h-[40px] rounded-full border border-[#DFB9C7] px-3.5 py-1.5 font-medium text-[#23191E] hover:border-[#B9375E]">
                คัดลอกที่อยู่ให้ Grab
              </button>
              <a href="${escapeHtml(mapUrl)}" target="_blank" rel="noopener noreferrer" class="min-h-[40px] inline-flex items-center rounded-full bg-[#B9375E] px-4 py-1.5 font-semibold text-white hover:bg-[#9E2B4D]">
                เปิด Google Maps ↗
              </a>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  private renderToneModal(cameras: CameraItem[], settings: StorePublicSettings): string {
    if (!this.toneModalCamId) return '';
    const cam = cameras.find((c) => c.id === this.toneModalCamId);
    if (!cam) return '';
    const igHandleClean = settings.igHandle.replace(/^@/, '');
    const igUrl = `https://www.instagram.com/${encodeURIComponent(igHandleClean)}/`;
    const tonePhotos = (cam.toneImages || []).filter(Boolean);
    const camDisplayImg = getCameraDisplayImage(cam);
    const gallery: { src: string; caption: string }[] = [
      ...tonePhotos.map((src, i) => ({ src, caption: `ตัวอย่างโทนภาพ #${i + 1}` })),
      ...(camDisplayImg ? [{ src: camDisplayImg, caption: 'รูปตัวกล้อง' }] : []),
    ];
    const safeIdx = Math.min(Math.max(0, this.activeToneImgIdx), Math.max(0, gallery.length - 1));
    const currentItem = gallery[safeIdx] || null;

    return `
      <div class="fixed inset-0 z-50 flex items-center justify-center bg-[#23191E]/75 backdrop-blur-sm p-4 overflow-y-auto">
        <div class="w-full max-w-2xl rounded-3xl border border-[#23191E]/80 bg-white p-6 my-8 space-y-4 shadow-2xl">
          <div class="flex items-start justify-between gap-3 border-b border-[#F2DCE4] pb-3">
            <div>
              <p class="text-xs font-semibold text-[#9E2B4D]">Tone &amp; Camera Details</p>
              <h3 class="font-display text-lg font-semibold text-[#23191E]">${escapeHtml(cam.name)}</h3>
            </div>
            <button type="button" id="close-tone-modal-btn" class="rounded-full border border-[#DFB9C7] px-3.5 py-1.5 text-xs text-[#6E5660] hover:text-[#23191E]">ปิด</button>
          </div>

          <div class="space-y-2">
            ${
              currentItem
                ? `<div class="relative overflow-hidden rounded-2xl border border-[#EBCBD6] bg-[#23191E]">
                    <img src="${escapeHtml(currentItem.src)}" alt="${escapeHtml(cam.name)}" referrerPolicy="no-referrer" class="h-64 w-full object-contain" />
                    <span class="absolute bottom-2.5 left-2.5 rounded-full bg-[#23191E]/85 px-3 py-1 text-[11px] text-white">
                      ${escapeHtml(currentItem.caption)}
                    </span>
                  </div>`
                : renderCameraImageOrBlank(cam, {
                    boxClass: 'h-56 w-full rounded-2xl border border-[#EBCBD6]',
                    hint: 'รอแอดมินอัปโหลดรูปกล้องและตัวอย่างโทนภาพ',
                  })
            }
            ${
              gallery.length > 1
                ? `<div class="flex overflow-x-auto snap-x snap-mandatory gap-2 pb-1">
                    ${gallery
                      .map(
                        (item, idx) => `
                        <button type="button" data-tone-thumb="${idx}" class="w-28 shrink-0 snap-start overflow-hidden rounded-xl border ${
                          idx === safeIdx ? 'border-[#B9375E] ring-2 ring-[#B9375E]/40' : 'border-[#EBCBD6] opacity-75 hover:opacity-100'
                        } bg-[#23191E] text-left">
                          <img src="${escapeHtml(item.src)}" alt="${escapeHtml(item.caption)}" referrerPolicy="no-referrer" class="aspect-[16/10] w-full object-cover" />
                        </button>
                      `,
                      )
                      .join('')}
                  </div>`
                : ''
            }
          </div>

          <div class="rounded-2xl border border-[#EBCBD6] bg-[#FFF8FA] p-4 space-y-2.5 text-xs">
            <div>
              <p class="font-semibold text-[#9E2B4D]">เอกลักษณ์โทนภาพ</p>
              <p class="text-[#23191E] leading-relaxed mt-0.5">${escapeHtml(cam.toneNote || 'ดูโทนภาพเพิ่มเติมทาง IG ร้าน')}</p>
            </div>
            ${
              cam.blemishNote?.trim()
                ? `<div class="rounded-xl border border-red-200 bg-red-50 px-3 py-2.5">
                    <p class="font-bold text-red-600">ตำหนิตัวกล้อง</p>
                    <p class="font-bold text-red-600 leading-relaxed mt-0.5">${escapeHtml(cam.blemishNote.trim())}</p>
                  </div>`
                : ''
            }
            <div>
              <p class="font-semibold text-[#6E5660]">รายละเอียดตัวกล้อง</p>
              <p class="text-[#4A353F] leading-relaxed mt-0.5">${escapeHtml(cam.description)}</p>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1 border-t border-[#F2DCE4] tabular-nums">
              <div>
                <p class="font-semibold text-[#9E2B4D]">แพ็กเกจรายชั่วโมง</p>
                <p class="text-[#23191E] mt-0.5">${Object.entries(getCameraHourlyPackages(cam))
                  .sort((a, b) => Number(a[0]) - Number(b[0]))
                  .map(([h, p]) => `${h} ชม. ${formatTHB(p)}`)
                  .join(' · ') || `${formatTHB(cam.hourlyRate)}/ชม.`}</p>
              </div>
              <div>
                <p class="font-semibold text-[#9E2B4D]">แพ็กเกจรายวัน</p>
                <p class="text-[#23191E] mt-0.5">${Object.entries(getCameraDailyPackages(cam))
                  .sort((a, b) => Number(a[0]) - Number(b[0]))
                  .map(([d, p]) => `${d} วัน ${formatTHB(p)}`)
                  .join(' · ') || `${formatTHB(cam.dailyRate)}/วัน`}</p>
              </div>
            </div>
            <p class="text-[#6E5660] pt-1 border-t border-[#F2DCE4] tabular-nums">สเปก: ${escapeHtml(cam.specs)} · มัดจำ ${formatTHB(cam.depositAmount)}</p>
          </div>

          <div class="flex flex-wrap justify-end gap-2">
            <a href="${igUrl}" target="_blank" rel="noopener noreferrer" class="rounded-full border border-[#DFB9C7] px-4 py-2 text-xs font-medium text-[#23191E] hover:border-[#B9375E]">
              ดูรูปตัวอย่างเพิ่มใน IG ${escapeHtml(settings.igHandle)}
            </a>
            <button type="button" id="tone-book-this-btn" ${cam.isActive === false ? 'disabled' : ''} class="rounded-full bg-[#B9375E] px-5 py-2 text-xs font-semibold text-white hover:bg-[#9E2B4D] disabled:bg-stone-300 disabled:text-stone-600 disabled:cursor-not-allowed">
              ${cam.isActive === false ? 'ปิดรับคิวชั่วคราว' : 'จองรุ่นนี้เลย'}
            </button>
          </div>
        </div>
      </div>
    `;
  }

  private renderReceiptConditionUploadBlock(ticket: CustomerReceiptTicket): string {
    const hasReturn = Boolean(ticket.returnPhotoUrl);
    const returnAtText = formatThaiTimestamp(ticket.returnPhotoAt);
    return `
      <div class="rounded-xl border border-[#EBCBD6] bg-white p-3.5 space-y-2.5 text-xs">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <span class="font-semibold text-[#23191E]">แนบรูปหลังใช้ / หลังส่ง &amp; รับมัดจำ ${formatTHB(ticket.depositAmount)} คืน</span>
            <p class="text-[10px] text-[#6E5660]">รูปก่อนใช้ทางร้านเป็นผู้แนบให้ · ลูกค้าแนบเฉพาะหลังใช้งานเสร็จค่ะ</p>
          </div>
          <span class="inline-block rounded-full border border-[#B9375E]/30 bg-[#FFF5F8] px-2.5 py-0.5 text-[11px] font-semibold text-[#9E2B4D]">
            ${hasReturn ? 'แนบรูปหลังใช้แล้ว ✓' : 'แนบได้หลังใช้งาน'}
          </span>
        </div>
        <label class="relative overflow-hidden touch-manipulation flex items-center gap-3 rounded-xl border-2 border-dashed ${
          hasReturn ? 'border-emerald-300 bg-emerald-50/60' : 'border-[#DFB9C7] bg-[#FFFDFD]'
        } p-3 cursor-pointer hover:border-[#B9375E] transition-colors">
          <input type="file" accept="image/*" data-upload-receipt-photo="return" class="sr-only" />
          ${
            hasReturn
              ? `<img src="${escapeHtml(ticket.returnPhotoUrl!)}" alt="เช็กกล้องหลังใช้" class="h-12 w-12 rounded-lg object-cover border border-emerald-300 shrink-0" />
                 <div class="min-w-0">
                   <p class="font-semibold text-emerald-800">รูปหลังใช้ / หลังส่ง ✓</p>
                   <p class="text-[10px] text-emerald-700 tabular-nums">${returnAtText ? `เวลาแนบ: ${escapeHtml(returnAtText)}` : 'บันทึกแล้ว'}</p>
                 </div>`
              : `<div class="h-12 w-12 rounded-lg bg-[#FFF5F8] border border-[#EBCBD6] flex items-center justify-center font-bold text-[#B9375E] shrink-0">+</div>
                 <div class="min-w-0">
                   <p class="font-semibold text-[#23191E]">แตะเพื่อแนบรูปหลังใช้ / หลังส่ง</p>
                   <p class="text-[10px] text-[#6E5660]">แนบหลังคืนกล้องเพื่อรับมัดจำคืน (ระบุเวลาอัตโนมัติ)</p>
                 </div>`
          }
        </label>
      </div>
    `;
  }

  private renderTicketAndHandoffModal(
    cameras: CameraItem[],
    settings: StorePublicSettings,
  ): string {
    const ticket = this.currentReceiptTicket;
    if (!this.handoffModalOpen || !ticket) return '';

    const cam = cameras.find((c) => c.id === ticket.cameraId);
    const mapUrl = this.getStoreMapUrl(settings);

    const startDatePart = ticket.startIso.slice(0, 10);
    const startTimePart = ticket.startIso.slice(11, 16);
    const endDatePart = ticket.endIso.slice(0, 10);
    const endTimePart = ticket.endIso.slice(11, 16);

    const activeTab = this.ticketModalTab || 'bill';
    const tabItems: Array<{ id: 'bill' | 'pickup' | 'photos'; label: string }> = [
      { id: 'bill', label: '1. บิลตั๋วคิว' },
      { id: 'pickup', label: '2. วิธีรับกล้อง' },
      { id: 'photos', label: '3. รูปกล้องจริง' },
    ];

    const billSectionHtml = `
      <div class="space-y-5">
        <div class="relative mx-auto max-w-lg rounded-2xl border-2 border-dashed border-[#6E5660] bg-[#FFFDFD] overflow-hidden shadow-md">
          <span class="hidden sm:block absolute -left-3.5 top-1/2 -translate-y-1/2 z-20 h-7 w-7 rounded-full border-2 border-[#6E5660] bg-[#FCF0F4]" aria-hidden="true"></span>
          <span class="hidden sm:block absolute -right-3.5 top-1/2 -translate-y-1/2 z-20 h-7 w-7 rounded-full border-2 border-[#6E5660] bg-[#FCF0F4]" aria-hidden="true"></span>

          <div class="flex items-stretch">
            <div class="flex-1 p-4 sm:p-6 space-y-4 min-w-0">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <span class="font-mono text-xs font-semibold text-[#6E5660]">TICKET #${escapeHtml(ticket.id.toUpperCase())}</span>
                <button type="button" data-copy-ticket="${escapeHtml(ticket.id.toUpperCase())}" class="text-[11px] font-medium text-[#9E2B4D] hover:underline">
                  คัดลอกรหัสตั๋ว
                </button>
              </div>

              <div class="flex items-center gap-3 sm:gap-4">
                ${
                  cam && getCameraDisplayImage(cam)
                    ? `<img src="${escapeHtml(getCameraDisplayImage(cam))}" alt="${escapeHtml(ticket.cameraName)}" referrerPolicy="no-referrer" class="h-14 w-[74px] sm:h-16 sm:w-[86px] rounded-xl object-cover border border-[#EBCBD6] bg-[#F7ECE6] shrink-0" />`
                    : cam
                      ? `<div class="h-14 w-[74px] sm:h-16 sm:w-[86px] rounded-xl border border-[#EBCBD6] overflow-hidden shrink-0">${renderCameraImageOrBlank(cam, { hint: 'รอรูป' })}</div>`
                      : ''
                }
                <div class="min-w-0">
                  <h4 class="font-display text-lg sm:text-2xl font-bold text-[#23191E] leading-tight truncate">${escapeHtml(ticket.cameraName)}</h4>
                  <p class="text-xs text-[#6E5660] mt-0.5 tabular-nums">${ticket.durationCount} ${ticket.rentalType === 'hourly' ? 'ชั่วโมง' : 'วัน'}${ticket.extraBatteries > 0 ? ` · แบตเสริม ${ticket.extraBatteries} ก้อน` : ''}${ticket.rentReflex ? ` · เช่า Reflex (${ticket.reflexFee === 0 ? 'เช่าฟรี · คืนพร้อมกล้อง' : formatTHB(ticket.reflexFee)})` : ''}${ticket.freeKeychainGift ? ' · แถมพวงกุญแจสุ่มฟรี' : ''}</p>
                </div>
              </div>

              <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs pt-3 border-t border-dashed border-[#EBCBD6]">
                <div class="rounded-xl border border-[#EBCBD6] bg-[#FFF5F8] p-3">
                  <p class="text-xs font-semibold text-[#6E5660]">รับกล้อง</p>
                  <p class="font-display text-sm sm:text-base font-semibold text-[#23191E] mt-0.5 leading-snug">${escapeHtml(formatThaiBookingDate(startDatePart).fullText)}</p>
                  <p class="font-display text-2xl sm:text-3xl font-extrabold text-[#23191E] tabular-nums leading-tight mt-0.5">${escapeHtml(startTimePart)} น.</p>
                </div>
                <div class="rounded-xl border border-[#B9375E]/40 bg-[#FFF5F8] p-3">
                  <p class="text-xs font-semibold text-[#B9375E]">กำหนดคืน</p>
                  <p class="font-display text-sm sm:text-base font-semibold text-[#23191E] mt-0.5 leading-snug">${escapeHtml(formatThaiBookingDate(endDatePart).fullText)}</p>
                  <p class="font-display text-2xl sm:text-3xl font-extrabold text-[#B9375E] tabular-nums leading-tight mt-0.5">${escapeHtml(endTimePart)} น.</p>
                </div>

                <div>
                  <p class="text-[#8B6F7A]">สถานะตั๋ว</p>
                  <span class="mt-0.5 inline-block rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${getCustomerTicketStatusClasses(ticket.status)}">
                    ${escapeHtml(getStatusLabel(ticket.status))}
                  </span>
                </div>
                <div>
                  <p class="text-[#8B6F7A]">${ticket.shippingFee > 0 ? 'ค่าส่ง / มัดจำ / ยอดโอนรวม' : 'ค่ามัดจำ / ยอดโอนรวม'}</p>
                  <p class="font-bold text-[#B9375E] tabular-nums mt-0.5">${ticket.shippingFee > 0 ? `ค่าส่ง ${formatTHB(ticket.shippingFee)} · ` : ''}มัดจำ ${formatTHB(ticket.depositAmount)} · รวม ${formatTHB(ticket.totalPrice)}</p>
                </div>
              </div>

              <div class="pt-3 border-t border-dashed border-[#EBCBD6] rounded-xl bg-emerald-50 border border-emerald-200 px-3 py-2.5 text-[11px] text-emerald-950 leading-relaxed space-y-1">
                <p class="font-bold text-emerald-900">⚠️ ต้องส่งรูปหลักฐาน (บัตรประชาชน, เซลฟี่คู่บัตร, สลิป) ใน LINE @960njzha เท่านั้น</p>
                <p class="text-[#059440] font-medium">บันทึกข้อมูลการจองเรียบร้อยแล้วค่ะ (ไม่เก็บรูปหลักฐานบนหน้าเว็บ) กดปุ่มสีเขียวด้านล่างเพื่อเปิด LINE @960njzha พร้อมข้อความสรุปตั๋ว <strong>#${escapeHtml(ticket.id.toUpperCase())}</strong> และส่งรูปหลักฐานในแชทได้เลยค่ะ</p>
              </div>
            </div>

            <div class="hidden sm:flex w-14 bg-[#B9375E] text-white items-center justify-center shrink-0">
              <span class="font-display text-[11px] tracking-[0.22em] font-semibold whitespace-nowrap -rotate-90">
                THEBUNNY CAMMY
              </span>
            </div>
          </div>
        </div>

        <div class="text-center space-y-2 pt-1">
          <div class="flex flex-wrap items-center justify-center gap-2">
            <a href="${escapeHtml(ticket.lineTicketUrl)}" target="_blank" rel="noopener noreferrer" data-send-line-ticket="1" class="min-h-[46px] inline-flex items-center justify-center rounded-full bg-[#06C755] px-7 py-3 text-sm font-semibold text-white shadow-sm hover:opacity-90">
              เปิด LINE @960njzha พร้อมสรุปคิว #${escapeHtml(ticket.id.toUpperCase())} →
            </a>
            <button type="button" data-copy-line-ticket="1" class="min-h-[44px] rounded-full border border-[#DFB9C7] bg-white px-5 py-3 text-xs font-semibold text-[#23191E] hover:border-[#B9375E]">
              คัดลอกข้อความสรุปคิว
            </button>
          </div>
          <p class="text-[11px] font-medium text-[#6E5660]">ต้องส่งรูปหลักฐาน (บัตรประชาชน, เซลฟี่คู่บัตร, สลิป) ใน LINE @960njzha เท่านั้น</p>
        </div>

        <div class="pt-2 border-t border-[#EBCBD6] flex justify-end">
          <button type="button" data-ticket-tab="pickup" class="w-full sm:w-auto min-h-[46px] rounded-full bg-[#B9375E] px-6 py-2.5 text-sm font-semibold text-white hover:bg-[#9E2B4D] touch-manipulation cursor-pointer">
            ถัดไป: ดูวิธีรับกล้อง →
          </button>
        </div>
      </div>
    `;

    const pickupSectionHtml = `
      <div class="space-y-4">
        <div class="rounded-2xl border border-[#EBCBD6] bg-white p-4 text-xs space-y-1">
          <p class="text-[#8B6F7A]">วิธีรับ-ส่งกล้องที่เลือกไว้สำหรับตั๋ว #${escapeHtml(ticket.id.toUpperCase())}</p>
          <p class="font-display text-base font-bold text-[#9E2B4D]">${escapeHtml(getHandoffLabel(ticket.handoffMethod))}${ticket.handoffMethod === 'shipping' ? '' : ` · ${escapeHtml(settings.pickupLocation)}`}</p>
        </div>

        ${
          ticket.handoffMethod === 'shipping'
            ? (() => {
                const tr = computeShippingTransitDates(
                  ticket.dateKey,
                  ticket.endIso.slice(0, 10),
                );
                return `
                  <div class="rounded-2xl border border-[#B9375E] bg-white p-5 space-y-2.5 text-xs">
                    <p class="font-display text-base font-bold text-[#9E2B4D]">จัดส่งพัสดุต่างจังหวัด (ค่าส่ง ${formatTHB(ticket.shippingFee || 85)} · เช่าทั้งหมด ${ticket.durationCount} ${ticket.rentalType === 'hourly' ? 'ชั่วโมง' : 'วัน'})</p>
                    <p class="font-semibold text-[#23191E] tabular-nums leading-relaxed">ร้านส่งให้ <strong>${escapeHtml(formatThaiBookingDate(tr.shipOutDateKey).compactText)}</strong> ถึง <strong>${escapeHtml(formatThaiBookingDate(tr.receiveDateKey).compactText)}</strong> · ส่งคืน <strong>${escapeHtml(formatThaiBookingDate(tr.returnShipDateKey).compactText)}</strong> ของถึงร้าน <strong>${escapeHtml(formatThaiBookingDate(tr.storeArriveDateKey).compactText)}</strong></p>
                    <p class="font-semibold text-[#B9375E]">⚠️ ${escapeHtml(PROVINCIAL_RETURN_CUTOFF_RULE)}</p>
                  </div>
                `;
              })()
            : `
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-3.5 text-xs">
                <div class="rounded-2xl border-2 ${ticket.handoffMethod === 'grab' ? 'border-[#B9375E] bg-white ring-2 ring-[#B9375E]/20' : 'border-[#EBCBD6] bg-white'} p-4 space-y-3">
                  <div class="flex items-center justify-between gap-2">
                    <p class="font-display text-base font-bold text-[#23191E]">1. ส่งด้วย Grab (โคราช)</p>
                    ${ticket.handoffMethod === 'grab' ? `<span class="rounded-full bg-[#B9375E] px-2.5 py-0.5 text-[10px] font-semibold text-white">เลือกอยู่</span>` : ''}
                  </div>
                  <p class="text-[#5A444E] leading-relaxed">แอดมินจะส่งลิงก์ติดตามรถ Grab ให้ทาง LINE เมื่อเรียกรถเสร็จสิ้น</p>
                  <div class="flex flex-wrap gap-2">
                    <button type="button" data-choose-handoff="grab" class="min-h-[42px] rounded-full bg-[#B9375E] px-4 py-2 font-semibold text-white hover:bg-[#9E2B4D]">เลือกส่ง Grab</button>
                    <button type="button" data-copy-grab="1" class="min-h-[42px] rounded-full border border-[#DFB9C7] px-3.5 py-2 text-[#23191E] hover:border-[#B9375E]">คัดลอกที่อยู่ร้าน</button>
                  </div>
                </div>

                <div class="rounded-2xl border-2 ${ticket.handoffMethod === 'pickup' ? 'border-[#B9375E] bg-white ring-2 ring-[#B9375E]/20' : 'border-[#EBCBD6] bg-white'} p-4 space-y-3">
                  <div class="flex items-center justify-between gap-2">
                    <p class="font-display text-base font-bold text-[#23191E]">2. มารับกล้องเอง (ฟรี)</p>
                    ${ticket.handoffMethod === 'pickup' ? `<span class="rounded-full bg-[#B9375E] px-2.5 py-0.5 text-[10px] font-semibold text-white">เลือกอยู่</span>` : ''}
                  </div>
                  <p class="text-[#5A444E] leading-relaxed">บ้านเลขที่ 90/1 ตรงข้ามร้านเคบับ มองเข้าไปจะเห็นกระเป๋ารับกล้อง</p>
                  <div class="flex flex-wrap gap-2">
                    <button type="button" data-choose-handoff="pickup" class="min-h-[42px] rounded-full bg-[#B9375E] px-4 py-2 font-semibold text-white hover:bg-[#9E2B4D]">เลือกมารับเองฟรี</button>
                    <button type="button" data-open-pickup-map="1" class="min-h-[42px] rounded-full border border-[#DFB9C7] px-3.5 py-2 text-[#23191E] font-semibold hover:border-[#B9375E]">ดูรูปแผนที่</button>
                    <a href="${escapeHtml(mapUrl)}" target="_blank" rel="noopener noreferrer" class="min-h-[42px] inline-flex items-center rounded-full border border-[#DFB9C7] px-3.5 py-2 text-[#9E2B4D] font-semibold hover:border-[#B9375E]">Google Maps ↗</a>
                  </div>
                </div>
              </div>
            `
        }

        <div class="pt-3 border-t border-[#EBCBD6] flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-between gap-2.5">
          <button type="button" data-ticket-tab="bill" class="min-h-[44px] rounded-full border border-[#DFB9C7] bg-white px-5 py-2.5 text-xs font-semibold text-[#5A444E] hover:border-[#B9375E] touch-manipulation">
            ‹ ดูบิลตั๋วคิว
          </button>
          <button type="button" data-ticket-tab="photos" class="min-h-[46px] rounded-full bg-[#B9375E] px-6 py-2.5 text-sm font-semibold text-white hover:bg-[#9E2B4D] touch-manipulation cursor-pointer">
            ถัดไป: ดูรูปกล้องจริง &amp; เช็กสภาพ →
          </button>
        </div>
      </div>
    `;

    const photosSectionHtml = `
      <div class="space-y-4">
        ${this.renderPostBookingRealPhotosCard(ticket, cameras, settings)}
        ${this.renderReceiptConditionUploadBlock(ticket)}
        <div class="pt-3 border-t border-[#EBCBD6] flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-between gap-2.5">
          <button type="button" data-ticket-tab="pickup" class="min-h-[44px] rounded-full border border-[#DFB9C7] bg-white px-5 py-2.5 text-xs font-semibold text-[#5A444E] hover:border-[#B9375E] touch-manipulation">
            ‹ ดูวิธีรับกล้อง
          </button>
          <button type="button" id="close-handoff-modal-done-btn" class="min-h-[46px] rounded-full bg-[#23191E] px-6 py-2.5 text-sm font-semibold text-white hover:bg-[#B9375E] touch-manipulation cursor-pointer">
            เสร็จสิ้น / ปิดหน้าต่าง
          </button>
        </div>
      </div>
    `;

    return `
      <div class="fixed inset-0 z-50 flex items-center justify-center bg-[#23191E]/80 backdrop-blur-sm p-3 sm:p-4 overflow-y-auto">
        <div class="w-full max-w-2xl max-h-[92dvh] overflow-y-auto rounded-3xl border border-[#EBCBD6] bg-[#FCF0F4] p-4 sm:p-7 my-4 space-y-5 shadow-2xl">
          <div class="flex items-start justify-between gap-3">
            <div class="text-center flex-1 pl-6">
              <h3 class="font-display text-lg sm:text-xl font-semibold text-[#23191E]">
                ${
                  activeTab === 'bill'
                    ? 'จองสำเร็จ — บิลตั๋วคิวของคุณ'
                    : activeTab === 'pickup'
                      ? 'วิธีรับ–ส่งกล้องของคิวนี้'
                      : 'รูปจริงตัวกล้อง & เช็กสภาพ'
                }
              </h3>
              <p class="text-xs text-[#9E2B4D] font-medium mt-1">กดสลับแท็บด้านล่างเพื่อดูทีละหน้าได้ไม่งงค่ะ</p>
            </div>
            <button type="button" id="close-handoff-modal-btn" class="min-h-[40px] rounded-full border border-[#DFB9C7] bg-white px-4 py-1.5 text-xs font-medium text-[#23191E] hover:border-[#B9375E] shrink-0">ปิด</button>
          </div>

          <!-- Separate Page Tabs for Bill / Pickup / Photos -->
          <div class="grid grid-cols-3 gap-2 rounded-2xl border border-[#EBCBD6] bg-white/80 p-1.5">
            ${tabItems
              .map(
                (t) => `
                  <button
                    type="button"
                    data-ticket-tab="${t.id}"
                    class="min-h-[42px] rounded-xl px-2 py-2 text-xs font-semibold transition-all touch-manipulation cursor-pointer ${
                      activeTab === t.id
                        ? 'bg-[#B9375E] text-white shadow-sm'
                        : 'text-[#6E5660] hover:bg-[#FFF5F8] hover:text-[#23191E]'
                    }"
                  >
                    ${t.label}
                  </button>
                `,
              )
              .join('')}
          </div>

          ${
            activeTab === 'bill'
              ? billSectionHtml
              : activeTab === 'pickup'
                ? pickupSectionHtml
                : photosSectionHtml
          }
        </div>
      </div>
    `;
  }

  private getInAppBrowserName(): string | null {
    if (typeof navigator === 'undefined') return null;
    const ua = navigator.userAgent || '';
    if (/Instagram/i.test(ua)) return 'Instagram';
    if (/Line\//i.test(ua)) return 'LINE';
    if (/FBAN|FBAV|FB_IAB/i.test(ua)) return 'Facebook';
    if (/TikTok|BytedanceWebview|musical_ly/i.test(ua)) return 'TikTok';
    return null;
  }

  private getExternalBrowserLaunchInfo(): {
    appName: string | null;
    isIOS: boolean;
    isAndroid: boolean;
    directUrl: string | null;
    directLabel: string | null;
  } {
    if (typeof navigator === 'undefined' || typeof window === 'undefined') {
      return { appName: null, isIOS: false, isAndroid: false, directUrl: null, directLabel: null };
    }
    const ua = navigator.userAgent || '';
    const appName = this.getInAppBrowserName();
    const isIOS = /iPhone|iPad|iPod/i.test(ua);
    const isAndroid = /Android/i.test(ua);
    const href = window.location.href;

    // LINE officially supports ?openExternalBrowser=1 on both iOS and Android
    if (appName === 'LINE') {
      try {
        const u = new URL(href);
        if (u.protocol === 'https:' || u.protocol === 'http:') {
          u.searchParams.set('openExternalBrowser', '1');
          return {
            appName,
            isIOS,
            isAndroid,
            directUrl: u.toString(),
            directLabel: isIOS
              ? 'เปิดใน Safari ทันที ↗'
              : isAndroid
                ? 'เปิดใน Chrome ทันที ↗'
                : 'เปิดใน Safari / Chrome ทันที ↗',
          };
        }
      } catch {
        // Fallback to copy button below
      }
    }

    // Android in-app WebViews support launching Chrome via intent:// URLs
    if (isAndroid && appName) {
      try {
        const u = new URL(href);
        if (u.protocol === 'https:' || u.protocol === 'http:') {
          const scheme = u.protocol.replace(':', '');
          const pathAndQuery = `${u.host}${u.pathname}${u.search}${u.hash}`;
          const intentUrl = `intent://${pathAndQuery}#Intent;scheme=${scheme};package=com.android.chrome;S.browser_fallback_url=${encodeURIComponent(href)};end`;
          return {
            appName,
            isIOS,
            isAndroid,
            directUrl: intentUrl,
            directLabel: 'เปิดใน Chrome ทันที ↗',
          };
        }
      } catch {
        // Fallback to copy button below
      }
    }

    // iOS Instagram / Facebook / TikTok intentionally block automatic redirect to Safari
    return { appName, isIOS, isAndroid, directUrl: null, directLabel: null };
  }

  private renderBrowserBannerActions(includeCopyId: boolean): string {
    const launch = this.getExternalBrowserLaunchInfo();
    const copyBtn = `<button type="button"${includeCopyId ? ' id="copy-page-url-btn"' : ''} data-copy-page-url="1" class="rounded-full border border-amber-400 bg-white px-3.5 py-1.5 text-[11px] font-semibold text-amber-900 hover:bg-amber-100 whitespace-nowrap shrink-0 touch-manipulation">${includeCopyId ? 'คัดลอกลิงก์เว็บ' : 'คัดลอกลิงก์'}</button>`;
    if (!launch.directUrl || !launch.directLabel) {
      return copyBtn;
    }
    return `
      <div class="flex flex-wrap items-center gap-1.5 shrink-0">
        <a href="${escapeHtml(launch.directUrl)}" class="rounded-full bg-[#B9375E] px-3.5 py-1.5 text-[11px] font-semibold text-white hover:bg-[#9E2B4D] whitespace-nowrap shrink-0 touch-manipulation">
          ${escapeHtml(launch.directLabel)}
        </a>
        ${copyBtn}
      </div>
    `;
  }

  private renderInAppBrowserModal(): string {
    // Photos are now sent via LINE instead of uploaded on the web, so every browser can book directly.
    return '';
  }

  private renderInAppBrowserModalLegacy(): string {
    if (this.inAppBrowserWarningDismissed) return '';
    const launch = this.getExternalBrowserLaunchInfo();
    const appName = launch.appName;
    if (!appName) return '';
    const hasDirectLaunch = Boolean(launch.directUrl && launch.directLabel);
    const cleanUrl = typeof window !== 'undefined' ? window.location.href : '';
    const iosHintNote =
      launch.isIOS && appName !== 'LINE'
        ? `<p class="text-[11px] text-amber-900 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2 text-left leading-relaxed">iPhone ในแอป ${escapeHtml(appName)} ไม่อนุญาตให้เว็บเด้งเปิด Safari เองโดยตรง กรุณากด <strong>•••</strong> มุมขวาบน → เลือก <strong>“เปิดใน Safari”</strong> ค่ะ</p>`
        : '';
    return `
      <div class="fixed inset-0 z-50 flex items-center justify-center bg-[#23191E]/80 backdrop-blur-sm p-4">
        <div class="w-full max-w-md rounded-3xl border border-[#DFB9C7] bg-[#FFF9FB] p-6 shadow-2xl space-y-4 text-center">
          <div class="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-amber-100 text-amber-800 text-xl font-bold">
            !
          </div>
          <div class="space-y-1.5">
            <p class="text-xs font-semibold text-[#B9375E]">คุณเปิดเว็บผ่านแอป ${escapeHtml(appName)}</p>
            <h2 class="font-display text-lg font-semibold text-[#23191E]">
              กรุณาเปิดใน Safari หรือ Chrome
            </h2>
            <p class="text-xs text-[#5A444E] leading-relaxed">
              การเปิดผ่านเบราว์เซอร์ในแอป ${escapeHtml(appName)} อาจทำให้กดยืนยันคิวหรือเปิดลิงก์ LINE @960njzha ไม่ติดค่ะ
            </p>
          </div>

          <div class="rounded-2xl border border-[#EBCBD6] bg-white p-3.5 text-left text-xs text-[#4A353F] space-y-2">
            <p><strong>iPhone (Safari):</strong> กดปุ่ม <strong>•••</strong> มุมขวาบน → เลือก <strong>“เปิดใน Safari”</strong></p>
            <p><strong>Android (Chrome):</strong> กดปุ่ม <strong>⋮</strong> มุมขวาบน → เลือก <strong>“เปิดใน Chrome”</strong></p>
          </div>
          ${iosHintNote}

          <div class="space-y-2.5 pt-1">
            ${
              hasDirectLaunch
                ? `<a href="${escapeHtml(launch.directUrl!)}" class="block w-full min-h-[48px] rounded-full bg-[#B9375E] px-5 py-3 text-sm font-semibold text-white hover:bg-[#9E2B4D] transition-colors">
                    ${escapeHtml(launch.directLabel!)}
                  </a>`
                : ''
            }
            <button type="button" id="inapp-copy-url-btn" data-copy-url="${escapeHtml(cleanUrl)}" class="w-full min-h-[48px] rounded-full ${hasDirectLaunch ? 'border border-[#B9375E] bg-white text-[#B9375E] hover:bg-[#FFF5F8]' : 'bg-[#B9375E] text-white hover:bg-[#9E2B4D]'} px-5 py-3 text-sm font-semibold transition-colors touch-manipulation">
              คัดลอกลิงก์ไปเปิดใน Safari / Chrome
            </button>
            <button type="button" id="inapp-dismiss-btn" class="w-full py-2 text-xs font-medium text-[#6E5660] hover:text-[#23191E] underline underline-offset-4">
              ดูเว็บต่อในแอปนี้ (อาจส่งเอกสารไม่ติด)
            </button>
          </div>
        </div>
      </div>
    `;
  }

  private syncStep3FormFields(root: HTMLElement): void {
    const formEl = root.querySelector('#customer-booking-form') as HTMLFormElement | null;
    if (!formEl) return;
    const fd = new FormData(formEl);
    if (fd.has('customerName')) this.customerName = String(fd.get('customerName') ?? '').trim();
    if (fd.has('phone')) this.phone = String(fd.get('phone') ?? '').trim();
    if (fd.has('guardianPhone')) this.guardianPhone = String(fd.get('guardianPhone') ?? '').trim();
    if (fd.has('customerAddress')) this.customerAddress = String(fd.get('customerAddress') ?? '').trim();
    if (fd.has('socialPlatform')) {
      this.socialPlatform = String(fd.get('socialPlatform') ?? this.socialPlatform ?? 'IG') as SocialPlatform;
    }
    if (fd.has('socialHandle')) this.socialHandle = String(fd.get('socialHandle') ?? '').trim();
    if (fd.has('facebookHandle')) this.facebookHandle = String(fd.get('facebookHandle') ?? '').trim();
    const acceptAllCb = formEl.querySelector<HTMLInputElement>('[name="acceptAllAgreements"]');
    if (acceptAllCb) {
      const checked = acceptAllCb.checked;
      this.damageLiabilityAccepted = checked;
      this.socialVerifiedAccepted = checked;
      this.lineContacted = checked;
      this.rulesAccepted = checked;
      this.pdpaConsentAccepted = checked;
    } else {
      const checkboxMap: Array<
        readonly [
          string,
          | 'damageLiabilityAccepted'
          | 'socialVerifiedAccepted'
          | 'lineContacted'
          | 'rulesAccepted'
          | 'pdpaConsentAccepted',
        ]
      > = [
        ['damageLiabilityAccepted', 'damageLiabilityAccepted'],
        ['socialVerifiedAccepted', 'socialVerifiedAccepted'],
        ['lineContacted', 'lineContacted'],
        ['rulesAccepted', 'rulesAccepted'],
        ['pdpaConsentAccepted', 'pdpaConsentAccepted'],
      ];
      for (const [name, prop] of checkboxMap) {
        const cb = formEl.querySelector<HTMLInputElement>(`[name="${name}"]`);
        if (cb) {
          this[prop] = cb.checked;
        }
      }
    }
  }

  private buildLineFallbackSummary(
    settings: StorePublicSettings,
    cam: CameraItem,
    pricing: ReturnType<CustomerController['computePricing']>,
    reason: string,
    bookingRef: string,
  ): {
    lineId: string;
    summaryText: string;
    lineMessageUrl: string;
    lineProfileUrl: string;
    reason: string;
    bookingRef: string;
  } {
    const lineId = (settings.lineId || '@960njzha').trim() || '@960njzha';
    const lines = [
      `ขอจองคิวกล้อง (${settings.shopName})`,
      bookingRef ? `เลขอ้างอิงชั่วคราว: #${bookingRef.toUpperCase()}` : '',
      `รุ่นกล้อง: ${cam.name}`,
      `วันที่รับ: ${this.dateKey} เวลา ${String(this.startHour).padStart(2, '0')}:${String(this.startMinute).padStart(2, '0')} น.`,
      `ระยะเวลา: ${this.durationCount} ${this.rentalType === 'hourly' ? 'ชั่วโมง' : 'วัน'} (คืน ${pricing.returnDateKey} ${pricing.returnHourLabel} น.)`,
      `วิธีรับกล้อง: ${getHandoffLabel(this.handoffMethod)}`,
      `ชื่อ-นามสกุล: ${this.customerName.trim() || '-'}`,
      `เบอร์ผู้เช่า: ${normalizeThaiPhone(this.phone) || '-'}`,
      `เบอร์ผู้ปกครอง: ${normalizeThaiPhone(this.guardianPhone) || '-'}`,
      `IG: ${this.socialHandle.trim() || '-'} | FB: ${this.facebookHandle.trim() || '-'}`,
      `จุดนัดรับ/ที่อยู่: ${this.customerAddress.trim() || (this.handoffMethod === 'pickup' ? 'มารับเองหน้าร้านโคราช (บ้านเลขที่ 90/1)' : '-')}`,
      `ยอดรวมทั้งหมด: ${formatTHB(pricing.totalPrice)} (รวมมัดจำ ${formatTHB(pricing.depositFee)})`,
      '⚠️ ต้องส่งรูปหลักฐาน (บัตรประชาชน, เซลฟี่คู่บัตร, สลิป) ใน LINE @960njzha เท่านั้น',
    ].filter(Boolean);
    const summaryText = lines.join('\n');
    const lineMessageUrl = buildLineUrlFromMessage(lineId, summaryText);
    const lineProfileUrl = `https://line.me/R/ti/p/${encodeURIComponent(lineId)}`;
    return {
      lineId,
      summaryText,
      lineMessageUrl,
      lineProfileUrl,
      reason,
      bookingRef,
    };
  }

  private renderStep2ChecklistBoxHtml(): string {
    const lineFb = this.lineFallbackInfo;
    if (!lineFb) return '';
    return `
      <div id="step2-line-fallback" role="status" class="rounded-2xl border-2 border-[#06C755] bg-emerald-50/95 px-4 py-4 text-xs text-emerald-950 space-y-3 shadow-sm">
        <div class="flex items-start justify-between gap-2">
          <div class="space-y-0.5">
            <p class="font-bold text-emerald-900 text-sm">ส่งสรุปคิวผ่าน LINE ${escapeHtml(lineFb.lineId)} เพื่อล็อกคิวทันที</p>
            <p class="text-[11px] text-emerald-800/90 leading-relaxed">
              ระบบรับคิวออนไลน์ขัดข้องชั่วคราว สามารถกดปุ่มด้านล่างเพื่อเปิด LINE @960njzha พร้อมสรุปคิวได้เลยค่ะ (ข้อมูลของคุณยังอยู่ครบ)
            </p>
          </div>
          <button type="button" data-dismiss-line-fallback="1" class="shrink-0 rounded-full border border-emerald-300 bg-white px-2.5 py-0.5 text-[10px] font-semibold text-emerald-800 hover:bg-emerald-100 cursor-pointer">
            ปิด
          </button>
        </div>
        <pre class="whitespace-pre-wrap rounded-xl border border-emerald-200 bg-white/95 p-3 font-sans text-[11px] leading-relaxed text-emerald-950 select-all break-words">${escapeHtml(lineFb.summaryText)}</pre>
        <div class="flex flex-wrap items-center gap-2">
          <a href="${escapeHtml(lineFb.lineMessageUrl)}" target="_blank" rel="noopener noreferrer" data-line-fallback-open="1" class="rounded-full bg-[#06C755] px-4 py-2.5 text-[11px] font-bold text-white shadow-sm hover:bg-[#05b14c] touch-manipulation">
            เปิด LINE @960njzha พร้อมสรุปคิว ↗
          </a>
          <button type="button" data-copy-line-fallback="1" class="rounded-full bg-emerald-800 px-4 py-2.5 text-[11px] font-semibold text-white hover:bg-emerald-900 touch-manipulation cursor-pointer">
            คัดลอกข้อความสรุปคิว
          </button>
          <a href="${escapeHtml(lineFb.lineProfileUrl)}" target="_blank" rel="noopener noreferrer" class="rounded-full border border-[#06C755] bg-white px-3.5 py-2 text-[11px] font-semibold text-[#059440] hover:bg-emerald-50">
            เปิดแชทร้าน @960njzha ↗
          </a>
        </div>
        <p class="text-[11px] font-semibold text-emerald-900">
          ต้องส่งรูปหลักฐาน (บัตรประชาชน, เซลฟี่คู่บัตร, สลิป) ใน LINE @960njzha เท่านั้น
        </p>
      </div>
    `;
  }

  private refreshStep2ChecklistDom(root: HTMLElement): void {
    const host = root.querySelector('#step2-checklist-container');
    if (host) {
      host.innerHTML = this.renderStep2ChecklistBoxHtml();
    }
  }

  private validateStep2CustomerInfo(): boolean {
    const digitsOnly = normalizeThaiPhone(this.phone).replace(/\D/g, '');
    const guardianDigitsOnly = normalizeThaiPhone(this.guardianPhone).replace(/\D/g, '');
    const missingFields: string[] = [];
    if (this.customerName.trim().length < 2) {
      missingFields.push('ชื่อ-นามสกุล');
    }
    if (digitsOnly.length < 8) {
      missingFields.push('เบอร์โทรติดต่อ');
    }
    if (guardianDigitsOnly.length < 8) {
      missingFields.push('เบอร์ผู้ปกครอง 1 เบอร์');
    }
    if (!this.socialHandle.trim() || !this.facebookHandle.trim()) {
      missingFields.push('บัญชี Instagram (IG) และ Facebook');
    }
    if (this.handoffMethod === 'shipping' && this.customerAddress.trim().length < 10) {
      missingFields.push('ที่อยู่จัดส่งต่างจังหวัด (พร้อมอำเภอ/จังหวัด/รหัสไปรษณีย์)');
    } else if (this.handoffMethod === 'grab' && this.customerAddress.trim().length < 2) {
      missingFields.push('จุดรับ-ส่ง Grab ในโคราช');
    }
    if (missingFields.length > 0) {
      this.step2SubmitError = '';
      return false;
    }
    this.step2SubmitError = '';
    return true;
  }

  private validateBookingInputs(_settings: StorePublicSettings): boolean {
    if (!this.validateStep2CustomerInfo()) {
      return false;
    }
    if (
      !this.damageLiabilityAccepted ||
      !this.socialVerifiedAccepted ||
      !this.lineContacted ||
      !this.rulesAccepted ||
      !this.pdpaConsentAccepted
    ) {
      this.step2SubmitError = '';
      return false;
    }
    this.step2SubmitError = '';
    return true;
  }

  private async submitFinalBookingOrder(settings: StorePublicSettings, triggerBtn?: HTMLButtonElement | null): Promise<void> {
    if (this.isSubmitting) return;

    const showUserMessage = (message: string, scrollTargetId = 'step2-submit-alert') => {
      this.step2SubmitError = message;
      this.bookingStep = 2;
      this.onStateChange();
      requestAnimationFrame(() => {
        document.getElementById(scrollTargetId)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      });
    };

    const getFirstMissingSectionId = (): string => {
      const digitsOnly = normalizeThaiPhone(this.phone).replace(/\D/g, '');
      const guardianDigitsOnly = normalizeThaiPhone(this.guardianPhone).replace(/\D/g, '');
      if (
        this.customerName.trim().length < 2 ||
        digitsOnly.length < 8 ||
        guardianDigitsOnly.length < 8 ||
        !this.socialHandle.trim() ||
        !this.facebookHandle.trim() ||
        (this.handoffMethod === 'shipping' && this.customerAddress.trim().length < 10) ||
        (this.handoffMethod === 'grab' && this.customerAddress.trim().length < 2)
      ) {
        return 'customer-info-section';
      }
      if (
        !this.damageLiabilityAccepted ||
        !this.socialVerifiedAccepted ||
        !this.lineContacted ||
        !this.rulesAccepted ||
        !this.pdpaConsentAccepted
      ) {
        return 'all-agreements-section';
      }
      return 'step2-submit-alert';
    };

    this.step2SubmitError = '';
    this.lineFallbackInfo = null;
    this.isSubmitting = true;
    if (triggerBtn) {
      triggerBtn.disabled = true;
      triggerBtn.textContent = 'กำลังตรวจสอบข้อมูล...';
    }

    try {
      // ── Step 1: ตรวจสอบข้อมูลการจอง (แสดงข้อความสุภาพ ไม่โชว์ error ทางเทคนิค) ──
      if (!this.validateBookingInputs(settings)) {
        const targetId = getFirstMissingSectionId();
        this.bookingStep = 2;
        this.onStateChange();
        requestAnimationFrame(() => {
          const el = document.getElementById(targetId);
          if (el) {
            el.scrollIntoView({ behavior: 'smooth', block: 'center' });
            el.classList.add('ring-2', 'ring-[#B9375E]/40');
            setTimeout(() => el.classList.remove('ring-2', 'ring-[#B9375E]/40'), 1400);
          }
        });
        return;
      }

      const cam = this.getSelectedCamera();
      if (cam.isActive === false) {
        const msg = `กล้อง ${cam.name} ปิดรับคิวหน้าเว็บชั่วคราว กรุณาเลือกรุ่นอื่นค่ะ`;
        showToast(msg, 'warning');
        showUserMessage(msg);
        return;
      }

      const maxExtraBat = Math.max(0, Math.min(4, cam.batteriesAvailable - 1));
      if (this.extraBatteries > maxExtraBat) {
        this.extraBatteries = maxExtraBat;
      }

      const pricing = this.computePricing(cam, this.loyaltySummary, settings);
      if (pricing.remainingUnitsForRange === 0 || isCameraLockedUntilReturned(cam, this.getSlots())) {
        const msg = 'กล้องหรือช่วงเวลานี้มีผู้จองเต็มแล้ว กรุณาเลือกวัน เวลา หรือรุ่นกล้องอื่นค่ะ';
        showToast(msg, 'warning');
        showUserMessage(msg);
        return;
      }

      // ── Step 2: บันทึกเฉพาะข้อมูลการจองผ่าน /api/bookings (ไม่ส่งรูปหลักฐานบนเว็บ) ──
      if (triggerBtn) {
        triggerBtn.textContent = 'กำลังบันทึกคิว...';
      }
      try {
        const effectiveAddress =
          this.customerAddress.trim() ||
          (this.handoffMethod === 'pickup' ? 'มารับเองหน้าร้านโคราช (บ้านเลขที่ 90/1)' : '');

        const receipt = await createBookingOrder(
          {
            cameraId: cam.id,
            customerName: this.customerName,
            phone: normalizeThaiPhone(this.phone),
            guardianPhone: normalizeThaiPhone(this.guardianPhone),
            customerAddress: effectiveAddress,
            socialHandle: this.socialHandle,
            facebookHandle: this.facebookHandle,
            rentalType: this.rentalType,
            dateKey: this.dateKey,
            startHour: this.startHour,
            startMinute: this.startMinute,
            durationCount: this.durationCount,
            extraBatteries: this.extraBatteries,
            rentReflex: pricing.effectiveRentReflex,
            handoffMethod: this.handoffMethod,
            pointsToRedeem: pricing.pointsRedeemed,
            useFreeSixth: pricing.activeFreeSixth,
            promoCode: pricing.activeFreeSixth ? '' : this.appliedPromo?.code || '',
            lineContacted: this.lineContacted,
            socialVerifiedAccepted: this.socialVerifiedAccepted,
            damageLiabilityAccepted: this.damageLiabilityAccepted,
            rulesAccepted: this.rulesAccepted,
            pdpaConsentAccepted: this.pdpaConsentAccepted,
            idCardImage: '',
            selfieWithIdImage: '',
            reuseSavedKyc: false,
            paymentSlipImage: '',
          },
          () => {
            if (triggerBtn) {
              triggerBtn.textContent = 'กำลังบันทึกคิว...';
            }
          },
        );

        this.currentReceiptTicket = receipt;
        this.ticketModalTab = 'bill';
        this.handoffModalOpen = true;
        this.unitLookupTicketId = `#${receipt.id.toUpperCase()}`;
        this.subscribeToReceiptUnitPhotos(receipt.id);
        this.bookingStep = 1;
        this.handoffMethod = 'grab';
        this.rentReflex = false;
        this.extraBatteries = 0;
        this.damageLiabilityAccepted = false;
        this.socialVerifiedAccepted = false;
        this.lineContacted = false;
        this.rulesAccepted = false;
        this.pdpaConsentAccepted = false;
        this.customerName = '';
        this.phone = '';
        this.guardianPhone = '';
        this.customerAddress = '';
        this.socialHandle = '';
        this.facebookHandle = '';
        this.lastKycLookupPhone = '';
        this.phoneKycVerified = false;
        this.overrideSavedKyc = false;
        this.pointsToRedeem = 0;
        this.useFreeSixth = false;
        this.appliedPromo = null;
        this.promoInput = '';
        this.loyaltySummary = null;
        this.step2SubmitError = '';
        this.lineFallbackInfo = null;
        if (receipt.createdSlot) {
          this.onOptimisticSlotAdded?.(receipt.createdSlot);
        }
        void this.onRefreshAvailability?.();
        showToast(
          `จองสำเร็จ! ออกตั๋ว #${receipt.id.toUpperCase()} แล้ว — ต้องส่งรูปหลักฐาน (บัตรประชาชน, เซลฟี่คู่บัตร, สลิป) ใน LINE @960njzha เท่านั้น`,
          'success',
          9000,
        );
      } catch (err) {
        if (err instanceof BookingDiagnosticError) {
          // User-facing validation/slot message only — never expose internal IDs or error codes
          if (
            err.code === 'kyc-not-verified' ||
            err.rawMessage.includes('ไม่พบสถานะยืนยันบัตรเดิม') ||
            err.rawMessage.includes('ไม่พบประวัติยืนยันบัตร')
          ) {
            this.phoneKycVerified = false;
            this.overrideSavedKyc = true;
          }
          showToast(err.rawMessage, 'warning', 7000);
          showUserMessage(err.rawMessage);
          return;
        }
        // Any API/network/permission error falls back seamlessly to LINE @960njzha (no scary technical box)
        this.step2SubmitError = '';
        const refId =
          err instanceof BookingApiFallbackError && err.bookingId
            ? err.bookingId
            : `bk_${Date.now().toString(36)}`;
        const lineId =
          err instanceof BookingApiFallbackError && err.lineId
            ? err.lineId
            : settings.lineId || '@960njzha';
        this.lineFallbackInfo = this.buildLineFallbackSummary(
          { ...settings, lineId },
          cam,
          pricing,
          'fallback_line',
          refId,
        );
        showToast(
          `ส่งคิวผ่านระบบไม่สำเร็จ — เปิดปุ่มส่งสรุปคิวไป LINE ${this.lineFallbackInfo.lineId} ให้แล้วค่ะ`,
          'warning',
          8000,
        );
      }
    } finally {
      this.isSubmitting = false;
      if (triggerBtn) {
        triggerBtn.disabled = false;
      }
      this.onStateChange();
      if (this.lineFallbackInfo) {
        requestAnimationFrame(() => {
          document.getElementById('step2-line-fallback')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        });
      }
    }
  }

  bindEvents(root: HTMLElement): void {
    const settings = this.getSettings();
    const cameras = this.getCameras();

    // Hidden 5-click Staff Gate trigger on the brand wordmark
    root.querySelector('#brand-wordmark-btn')?.addEventListener('click', () => {
      const now = Date.now();
      if (now - this.lastLogoClickTime > 2500) {
        this.logoClicks = 0;
      }
      this.lastLogoClickTime = now;
      this.logoClicks += 1;
      if (this.logoClicks >= 5) {
        this.logoClicks = 0;
        this.onOpenAdminGate();
      }
    });

    // Safe clipboard copy helper with WebView textarea fallback
    const copySafe = async (text: string, okMsg: string) => {
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(text);
          showToast(okMsg, 'success');
          return;
        }
      } catch {
        // Fallback below for Instagram / LINE / TikTok WebViews
      }
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', 'true');
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, text.length);
      try {
        const ok = document.execCommand('copy');
        if (ok) {
          showToast(okMsg, 'success');
        } else {
          showToast('กรุณาแตะค้างที่ลิงก์หรือกด ••• มุมขวาบนเพื่อเปิดใน Safari / Chrome ค่ะ', 'warning');
        }
      } catch {
        showToast('กรุณาแตะค้างที่ลิงก์หรือกด ••• มุมขวาบนเพื่อเปิดใน Safari / Chrome ค่ะ', 'warning');
      } finally {
        ta.remove();
      }
    };

    root.querySelectorAll<HTMLElement>('[data-copy-page-url]').forEach((btn) => {
      btn.addEventListener('click', () => {
        void copySafe(window.location.href, 'คัดลอกลิงก์แล้ว กรุณาวางเปิดใน Safari หรือ Chrome ค่ะ');
      });
    });

    root.querySelector('#inapp-copy-url-btn')?.addEventListener('click', (e) => {
      const btn = e.currentTarget as HTMLElement;
      const url = btn.dataset.copyUrl || window.location.href;
      void copySafe(url, 'คัดลอกลิงก์แล้ว กรุณาวางเปิดใน Safari หรือ Chrome ค่ะ');
    });

    root.querySelector('#inapp-dismiss-btn')?.addEventListener('click', () => {
      this.inAppBrowserWarningDismissed = true;
      this.onStateChange();
    });

    root.querySelectorAll<HTMLElement>('[data-copy-promptpay]').forEach((btn) => {
      btn.addEventListener('click', () => {
        void copySafe(settings.promptPayId, `คัดลอกเลข PromptPay ${settings.promptPayId} แล้ว`);
      });
    });

    root.querySelector('#hero-copy-line-btn')?.addEventListener('click', () => {
      void copySafe(settings.lineId, `คัดลอก LINE ID ${settings.lineId} แล้ว`);
    });

    root.querySelectorAll<HTMLElement>('[data-copy-grab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const rawAddr = `${settings.pickupLocation} — ${settings.pickupAddress || ''}`;
        const landmark = rawAddr.includes('90/1') ? '' : ' · บ้านเลขที่ 90/1 ตรงข้ามร้านเคบับ (บ้าน 5 หลัง ติดกำแพงหลังแรก ใกล้ มทร.)';
        const text = `${rawAddr}${landmark} (${this.getStoreMapUrl(settings)})`;
        void copySafe(text.trim(), 'คัดลอกที่อยู่ & พิกัดบ้านเลขที่ 90/1 สำหรับ Grab แล้ว');
      });
    });

    root.querySelectorAll<HTMLElement>('[data-copy-ticket]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const ticketCode = btn.dataset.copyTicket || '';
        void copySafe(`TICKET #${ticketCode}`, `คัดลอกรหัสตั๋ว #${ticketCode} แล้ว`);
      });
    });

    // Privacy-safe Loyalty Lookup
    const runLoyaltyCheck = async (rawPhone: string) => {
      if (this.isCheckingLoyalty) return;
      const normalized = normalizeThaiPhone(rawPhone);
      this.loyaltyPhoneInput = rawPhone;
      if (normalized.replace(/\D/g, '').length < 8) {
        showToast('กรุณากรอกเบอร์โทรศัพท์อย่างน้อย 8 หลัก', 'warning');
        return;
      }
      this.isCheckingLoyalty = true;
      this.onStateChange();
      try {
        const summary = await lookupLoyaltyPublicByPhone(normalized);
        this.loyaltySummary = summary;
        this.lastKycLookupPhone = normalized;
        this.phoneKycVerified = Boolean(summary.kycVerified);
        this.overrideSavedKyc = false;
        showToast(
          summary.kycVerified
            ? `พบประวัติลูกค้าประจำ ✓ มี ${summary.points} แต้ม · ${summary.stamps} แสตมป์ (ไม่ต้องส่งบัตรประชาชนซ้ำ!)`
            : summary.found
              ? `พบสิทธิ์สมาชิก: มี ${summary.points} แต้ม · ${summary.stamps} แสตมป์`
              : 'ยังไม่พบประวัติแต้มสะสมในระบบ (เช่ารายวัน 1 วัน+ รับ +1 แต้มทันทีหลังจบงาน)',
          summary.found || summary.kycVerified ? 'success' : 'pink',
        );
      } catch (err) {
        showToast(formatFriendlyError(err, 'ตรวจสอบแต้มสะสมไม่สำเร็จ'), 'error');
      } finally {
        this.isCheckingLoyalty = false;
        this.onStateChange();
      }
    };

    root.querySelector('#loyalty-phone-input')?.addEventListener('input', (e) => {
      this.loyaltyPhoneInput = (e.currentTarget as HTMLInputElement).value;
    });

    root.querySelector('#loyalty-check-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      void runLoyaltyCheck(this.loyaltyPhoneInput);
    });

    root.querySelector('#clear-loyalty-view-btn')?.addEventListener('click', () => {
      this.loyaltySummary = null;
      this.loyaltyPhoneInput = '';
      this.pointsToRedeem = 0;
      this.useFreeSixth = false;
      this.onStateChange();
    });

    // Ticket ID lookup for admin-attached real camera photos
    root.querySelector('#unit-photo-ticket-input')?.addEventListener('input', (e) => {
      this.unitLookupTicketId = (e.currentTarget as HTMLInputElement).value;
    });

    root.querySelector('#unit-photo-lookup-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (this.isCheckingUnitPhotos) return;
      const cleanId = this.unitLookupTicketId.trim().replace(/^#/, '').toLowerCase();
      if (!cleanId) {
        showToast('กรุณากรอกรหัสตั๋ว (เช่น #BK_...)', 'warning');
        return;
      }
      this.isCheckingUnitPhotos = true;
      this.onStateChange();
      try {
        const res = await fetchBookingUnitPhotosPublic(cleanId);
        this.unitLookupResult = res;
        this.unitLookupCheckedId = cleanId;
        if (res && res.photoUrls.length > 0) {
          showToast(`พบรูปกล้องจริงที่แอดมินถ่ายส่งให้แล้ว (${res.photoUrls.length} รูป)`, 'success');
        } else {
          showToast('กำลังรอแอดมินถ่ายรูปตัวกล้องจริงแนบให้สำหรับตั๋วนี้ค่ะ', 'pink');
        }
      } catch (err) {
        showToast(formatFriendlyError(err, 'เปิดดูรูปกล้องจริงไม่สำเร็จ'), 'error');
      } finally {
        this.isCheckingUnitPhotos = false;
        this.onStateChange();
      }
    });

    // Write-only Condition Photo Portal (Ticket ID + Phone)
    // Category filter
    root.querySelectorAll<HTMLElement>('[data-cat-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.categoryFilter = btn.dataset.catFilter as 'all' | CameraCategory;
        this.onStateChange();
      });
    });

    // Horizontal rail left/right scroll buttons
    root.querySelectorAll<HTMLElement>('[data-rail-scroll]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const selector = btn.dataset.railScroll;
        const dir = Number(btn.dataset.railDir || 1);
        const rail = selector ? root.querySelector<HTMLElement>(selector) : null;
        if (!rail) return;
        rail.scrollBy({ left: dir * 320, behavior: 'smooth' });
      });
    });

    // Select camera from catalog card -> scroll to Step 1 schedule picker
    root.querySelectorAll<HTMLElement>('[data-select-cam]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.selectCam || '';
        const picked = cameras.find((c) => c.id === id);
        if (picked && picked.isActive === false) {
          showToast(`กล้อง ${picked.name} ปิดรับคิวหน้าเว็บชั่วคราว กรุณาเลือกรุ่นอื่นค่ะ`, 'warning');
          return;
        }
        this.selectedCameraId = id;
        this.snapToFirstAvailableSlot(cameras);
        this.bookingStep = 1;
        this.onStateChange();
        void this.onRefreshAvailability?.();
        document.getElementById('booking')?.scrollIntoView({ behavior: 'smooth' });
      });
    });

    // Quick-book directly from Hourly / Daily rate table cells
    root.querySelectorAll<HTMLElement>('[data-quick-book-rate]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const rateType = btn.dataset.quickBookRate as RentalType;
        const tier = btn.dataset.rateTier;
        const dur = Math.max(1, Number(btn.dataset.rateDuration) || 1);
        const slotsList = this.getSlots();

        this.rentalType = rateType === 'hourly' ? 'hourly' : 'daily';
        this.durationCount = dur;
        if (this.rentalType !== 'daily') {
          this.useFreeSixth = false;
        }

        if (tier === 'ixy430f') {
          const ixyCam = cameras.find(
            (c) => c.id === 'cam_canon_ixy_430f' || c.name.toLowerCase().includes('430'),
          );
          if (ixyCam) {
            if (ixyCam.isActive === false) {
              showToast(`กล้อง ${ixyCam.name} ปิดรับคิวหน้าเว็บชั่วคราว กรุณาเลือกรุ่นอื่นค่ะ`, 'warning');
              return;
            }
            this.selectedCameraId = ixyCam.id;
          }
        } else if (tier === 'iphone') {
          const currentCam = this.getSelectedCamera();
          const currentIsPhone =
            currentCam.brand.toLowerCase() === 'apple' || currentCam.name.toLowerCase().includes('iphone');
          if (!currentIsPhone || !this.selectedCameraId || currentCam.isActive === false) {
            const phoneCams = cameras.filter(
              (c) => c.isActive !== false && (c.brand.toLowerCase() === 'apple' || c.name.toLowerCase().includes('iphone')),
            );
            const firstFreePhone =
              phoneCams.find((c) => {
                if (isCameraLockedUntilReturned(c, slotsList)) return false;
                return Boolean(this.findFirstAvailableStartForDuration(c, this.dateKey, this.rentalType, dur, slotsList));
              }) || phoneCams[0];
            if (firstFreePhone) {
              this.selectedCameraId = firstFreePhone.id;
            }
          }
        } else {
          const currentCam = this.getSelectedCamera();
          const currentIs430F =
            currentCam.id === 'cam_canon_ixy_430f' || currentCam.name.toLowerCase().includes('430');
          const currentIsPhone =
            currentCam.brand.toLowerCase() === 'apple' || currentCam.name.toLowerCase().includes('iphone');
          if (currentIs430F || currentIsPhone || !this.selectedCameraId || currentCam.isActive === false) {
            const stdCams = cameras.filter(
              (c) =>
                c.isActive !== false &&
                c.id !== 'cam_canon_ixy_430f' &&
                !c.name.toLowerCase().includes('430') &&
                c.brand.toLowerCase() !== 'apple' &&
                !c.name.toLowerCase().includes('iphone'),
            );
            const firstFreeStd =
              stdCams.find((c) => {
                if (isCameraLockedUntilReturned(c, slotsList)) return false;
                const sched = getCameraDailyScheduleSummary(c, this.dateKey, slotsList);
                return sched.freeHours.length > 0;
              }) || stdCams[0];
            if (!firstFreeStd) {
              showToast('ขณะนี้ยังไม่มีกล้องรุ่นมาตรฐานที่เปิดรับคิวหน้าเว็บค่ะ', 'warning');
              return;
            }
            this.selectedCameraId = firstFreeStd.id;
          }
        }

        this.snapToFirstAvailableSlot(cameras);
        this.bookingStep = 1;
        this.onStateChange();
        void this.onRefreshAvailability?.();
        const chosenCam = this.getSelectedCamera();
        const unitText = this.rentalType === 'hourly' ? 'ชั่วโมง' : 'วัน';
        showToast(`เลือกแพ็กเกจ ${dur} ${unitText} (${chosenCam.name}) แล้ว เช็กวัน-เวลาว่างเพื่อจองต่อได้เลย`, 'pink');
        document.getElementById('booking')?.scrollIntoView({ behavior: 'smooth' });
      });
    });

    // Select camera inside Step 1
    root.querySelectorAll<HTMLElement>('[data-pick-step-cam]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.pickStepCam || '';
        const picked = cameras.find((c) => c.id === id);
        if (picked && picked.isActive === false) {
          showToast(`กล้อง ${picked.name} ปิดรับคิวหน้าเว็บชั่วคราว กรุณาเลือกรุ่นอื่นค่ะ`, 'warning');
          return;
        }
        this.selectedCameraId = id;
        this.snapToFirstAvailableSlot(cameras);
        this.onStateChange();
      });
    });

    // Simplified 2-Step navigation (Dates & Camera -> Info, Uploads & Confirm)
    root.querySelectorAll<HTMLElement>('[data-go-step]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const rawStep = Number(btn.dataset.goStep);
        const targetStep: 1 | 2 = rawStep >= 2 ? 2 : 1;
        if (this.isFormStep()) {
          this.syncStep3FormFields(root);
        }
        if (targetStep === 2) {
          const cam = this.getSelectedCamera();
          if (cam.isActive === false) {
            showToast(`กล้อง ${cam.name} ปิดรับคิวหน้าเว็บชั่วคราว กรุณาเลือกรุ่นอื่นค่ะ`, 'warning');
            this.bookingStep = 1;
            this.onStateChange();
            return;
          }
          const pricingCheck = this.computePricing(cam, this.loyaltySummary, settings);
          if (isCameraLockedUntilReturned(cam, this.getSlots()) || pricingCheck.remainingUnitsForRange === 0) {
            const conflictMsg =
              this.handoffMethod === 'shipping'
                ? 'ช่วงวันส่งต่างจังหวัดซ้อนกับคิวอื่น (ต้องเผื่อวันส่งก่อน 1 วัน และวันคืน +1 วัน) กรุณาเปลี่ยนวันหรือเลือก Grab/รับเองค่ะ'
                : 'กล้องหรือช่วงวันและเวลาที่เลือกคิวเต็มแล้ว กรุณาเลือกวัน เวลา หรือรุ่นกล้องอื่น';
            this.step2SubmitError = conflictMsg;
            showToast(conflictMsg, 'warning');
            this.bookingStep = 1;
            this.onStateChange();
            return;
          }
        }
        this.step2SubmitError = '';
        this.bookingStep = targetStep;
        this.onStateChange();
        requestAnimationFrame(() => {
          document.getElementById('booking')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
      });
    });

    // Open Tone Preview Modal
    root.querySelectorAll<HTMLElement>('[data-tone-cam]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.toneModalCamId = btn.dataset.toneCam || null;
        this.activeToneImgIdx = 0;
        this.onStateChange();
      });
    });

    root.querySelectorAll<HTMLElement>('[data-tone-thumb]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.activeToneImgIdx = Number(btn.dataset.toneThumb) || 0;
        this.onStateChange();
      });
    });

    root.querySelector('#close-tone-modal-btn')?.addEventListener('click', () => {
      this.toneModalCamId = null;
      this.activeToneImgIdx = 0;
      this.onStateChange();
    });

    root.querySelector('#tone-book-this-btn')?.addEventListener('click', () => {
      if (this.toneModalCamId) {
        const picked = cameras.find((c) => c.id === this.toneModalCamId);
        if (picked && picked.isActive === false) {
          showToast(`กล้อง ${picked.name} ปิดรับคิวหน้าเว็บชั่วคราว กรุณาเลือกรุ่นอื่นค่ะ`, 'warning');
          return;
        }
        this.selectedCameraId = this.toneModalCamId;
        this.snapToFirstAvailableSlot(cameras);
      }
      this.toneModalCamId = null;
      this.activeToneImgIdx = 0;
      this.bookingStep = 1;
      this.onStateChange();
      void this.onRefreshAvailability?.();
      document.getElementById('booking')?.scrollIntoView({ behavior: 'smooth' });
    });

    // Open 3D / XR Studio (lazy-loaded to save initial mobile memory)
    const launchXRModal = async (cam: CameraItem) => {
      try {
        const { openCameraXRModal } = await import('../xr/CameraStage');
        await openCameraXRModal(cam);
      } catch (err) {
        showToast(formatFriendlyError(err, 'ไม่สามารถเปิดมุมมอง 3D ได้บนอุปกรณ์นี้'), 'warning');
      }
    };

    root.querySelector('#hero-open-xr-btn')?.addEventListener('click', () => {
      void launchXRModal(this.getSelectedCamera());
    });

    root.querySelectorAll<HTMLElement>('[data-xr-cam]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cam = cameras.find((c) => c.id === btn.dataset.xrCam) || this.getSelectedCamera();
        void launchXRModal(cam);
      });
    });

    // Price poster modal
    root.querySelectorAll<HTMLElement>('[data-open-poster-modal]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.pricePosterModalOpen = true;
        this.onStateChange();
        void this.ensurePosterSheets(cameras, settings);
      });
    });

    root.querySelector('#close-price-poster-btn')?.addEventListener('click', () => {
      this.pricePosterModalOpen = false;
      this.onStateChange();
    });

    root.querySelectorAll<HTMLElement>('[data-poster-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const raw = btn.dataset.posterTab;
        if (raw === '1') this.posterActiveTab = 1;
        else if (raw === '2') this.posterActiveTab = 2;
        else this.posterActiveTab = 'all';
        this.onStateChange();
      });
    });

    root.querySelectorAll<HTMLElement>('[data-regenerate-posters]').forEach((btn) => {
      btn.addEventListener('click', () => {
        void this.ensurePosterSheets(cameras, settings, true);
      });
    });

    root.querySelectorAll<HTMLElement>('[data-download-poster]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const num = Number(btn.dataset.downloadPoster);
        const sheet = this.posterSheets.find((s) => s.sheetNumber === num);
        if (!sheet) return;
        downloadPosterDataUrl(sheet.dataUrl, sheet.filename);
        showToast(`บันทึกรูปตารางราคาแผ่นที่ ${sheet.sheetNumber} เรียบร้อยค่ะ`, 'success');
      });
    });

    root.querySelectorAll<HTMLElement>('[data-download-all-posters]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (this.posterSheets.length === 0) return;
        this.posterSheets.forEach((sheet, idx) => {
          window.setTimeout(() => {
            downloadPosterDataUrl(sheet.dataUrl, sheet.filename);
          }, idx * 280);
        });
        showToast(`กำลังบันทึกรูปตารางราคาทั้ง ${this.posterSheets.length} แผ่นค่ะ`, 'success');
      });
    });

    // Pickup map modal
    root.querySelectorAll<HTMLElement>('[data-open-pickup-map]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.pickupMapModalOpen = true;
        this.onStateChange();
      });
    });

    root.querySelector('#close-pickup-map-btn')?.addEventListener('click', () => {
      this.pickupMapModalOpen = false;
      this.onStateChange();
    });

    // Fullscreen QR Zoom modal
    root.querySelectorAll<HTMLElement>('[data-open-qr-zoom]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (this.isFormStep()) {
          this.syncStep3FormFields(root);
        }
        this.qrZoomModalOpen = true;
        this.onStateChange();
      });
    });

    root.querySelector('#close-qr-zoom-btn')?.addEventListener('click', () => {
      this.qrZoomModalOpen = false;
      this.onStateChange();
    });

    // Fullscreen Real Camera Photo preview modal
    root.querySelectorAll<HTMLElement>('[data-preview-real-img]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const src = btn.dataset.previewRealImg || '';
        if (!src) return;
        this.previewPhotoUrl = src;
        this.previewPhotoTitle = btn.dataset.previewRealTitle || 'รูปจริงตัวกล้องของทางร้าน';
        this.onStateChange();
      });
    });

    root.querySelector('#close-real-photo-preview-btn')?.addEventListener('click', () => {
      this.previewPhotoUrl = null;
      this.previewPhotoTitle = '';
      this.onStateChange();
    });

    // Usage Guide mobile tabs
    root.querySelectorAll<HTMLElement>('[data-usage-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextTab = btn.dataset.usageTab;
        if (nextTab === 'steps' || nextTab === 'policy') {
          this.usageGuideTab = nextTab;
          this.onStateChange();
        }
      });
    });

    // Catalog queue date selector & quick pills
    root.querySelectorAll<HTMLElement>('[data-catalog-quick-date]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const dk = btn.dataset.catalogQuickDate;
        if (dk) {
          this.dateKey = dk;
          this.snapToFirstAvailableSlot(cameras);
          this.onStateChange();
        }
      });
    });

    root.querySelector('#catalog-queue-date-input')?.addEventListener('change', (e) => {
      this.dateKey = this.normalizeDateKeyInput((e.currentTarget as HTMLInputElement).value);
      this.snapToFirstAvailableSlot(cameras);
      this.onStateChange();
    });

    // Step 1 Availability & Pricing controls
    root.querySelector('#booking-camera-select')?.addEventListener('change', (e) => {
      const nextId = (e.currentTarget as HTMLSelectElement).value;
      const picked = cameras.find((c) => c.id === nextId);
      if (picked && picked.isActive === false) {
        showToast(`กล้อง ${picked.name} ปิดรับคิวหน้าเว็บชั่วคราว กรุณาเลือกรุ่นอื่นค่ะ`, 'warning');
        this.onStateChange();
        return;
      }
      this.selectedCameraId = nextId;
      this.snapToFirstAvailableSlot(cameras);
      this.onStateChange();
    });

    root.querySelectorAll<HTMLElement>('[data-rental-type]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.rentalType = btn.dataset.rentalType as RentalType;
        this.durationCount = this.rentalType === 'hourly' ? 3 : 1;
        if (this.rentalType !== 'daily') {
          this.useFreeSixth = false;
        }
        this.snapToFirstAvailableSlot(cameras);
        this.onStateChange();
      });
    });

    root.querySelectorAll<HTMLElement>('[data-switch-hourly-available]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cam = this.getSelectedCamera();
        const slots = this.getSlots();
        this.rentalType = 'hourly';
        this.useFreeSixth = false;
        const camHourlyDurs = getCameraHourlyDurations(cam);
        const durationsDesc = [...camHourlyDurs].reverse();
        const minFirst = camHourlyDurs;
        let pickedDur = minFirst[0];
        let snapped = this.findFirstAvailableStartForDuration(cam, this.dateKey, 'hourly', pickedDur, slots);
        if (!snapped) {
          for (const d of durationsDesc) {
            const cand = this.findFirstAvailableStartForDuration(cam, this.dateKey, 'hourly', d, slots);
            if (cand) {
              pickedDur = d;
              snapped = cand;
              break;
            }
          }
        } else {
          pickedDur = minFirst[0];
        }
        this.durationCount = pickedDur;
        if (snapped) {
          this.startHour = snapped.hour;
          this.startMinute = snapped.minute;
          showToast(
            `สลับเป็นเช่ารายชั่วโมง ${pickedDur} ชม. เริ่ม ${String(snapped.hour).padStart(2, '0')}:${String(snapped.minute).padStart(2, '0')} น. ให้แล้ว`,
            'success',
          );
        } else {
          showToast('ช่วงว่างที่เหลือสั้นกว่า 3 ชม. กรุณาลองเลือกวันถัดไปหรือรุ่นอื่นค่ะ', 'warning');
        }
        this.onStateChange();
      });
    });

    root.querySelector('#booking-date-input')?.addEventListener('change', (e) => {
      this.dateKey = this.normalizeDateKeyInput((e.currentTarget as HTMLInputElement).value);
      this.snapToFirstAvailableSlot(cameras);
      this.onStateChange();
    });

    root.querySelectorAll<HTMLElement>('[data-pick-queue-day]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const dk = btn.dataset.pickQueueDay;
        if (dk) {
          this.dateKey = dk;
          this.snapToFirstAvailableSlot(cameras);
          this.onStateChange();
        }
      });
    });

    root.querySelector('#booking-start-hour')?.addEventListener('change', (e) => {
      const nextHour = Number((e.currentTarget as HTMLSelectElement).value);
      const cam = this.getSelectedCamera();
      const slots = this.getSlots();
      if (this.doesSlotFit(cam, this.dateKey, nextHour, this.startMinute, this.rentalType, this.durationCount, slots)) {
        this.startHour = nextHour;
        this.onStateChange();
        return;
      }
      const fallbackMinute = OPERATING_MINUTES.find((m) =>
        this.doesSlotFit(cam, this.dateKey, nextHour, m, this.rentalType, this.durationCount, slots),
      );
      if (!isCameraLockedUntilReturned(cam, slots) && fallbackMinute !== undefined) {
        this.startHour = nextHour;
        this.startMinute = fallbackMinute;
        this.onStateChange();
        return;
      }
      showToast('ช่วงเวลานี้คิวเต็มแล้ว ไม่สามารถเลือกซ้ำได้', 'warning');
      this.onStateChange();
    });

    root.querySelector('#booking-start-minute')?.addEventListener('change', (e) => {
      const nextMinute = Number((e.currentTarget as HTMLSelectElement).value);
      const cam = this.getSelectedCamera();
      const slots = this.getSlots();
      if (!this.doesSlotFit(cam, this.dateKey, this.startHour, nextMinute, this.rentalType, this.durationCount, slots)) {
        showToast('ช่วงเวลานี้คิวเต็มแล้ว กรุณาเลือกนาทีหรือเวลาอื่น', 'warning');
        this.onStateChange();
        return;
      }
      this.startMinute = nextMinute;
      this.onStateChange();
    });

    root.querySelector('#booking-duration-select')?.addEventListener('change', (e) => {
      const nextDur = Number((e.currentTarget as HTMLSelectElement).value);
      const cam = this.getSelectedCamera();
      const slots = this.getSlots();
      if (this.doesSlotFit(cam, this.dateKey, this.startHour, this.startMinute, this.rentalType, nextDur, slots)) {
        this.durationCount = nextDur;
        this.onStateChange();
        return;
      }
      const altStart = this.findFirstAvailableStartForDuration(cam, this.dateKey, this.rentalType, nextDur, slots);
      if (altStart) {
        this.durationCount = nextDur;
        this.startHour = altStart.hour;
        this.startMinute = altStart.minute;
        showToast(
          `เลือกแพ็กเกจ ${nextDur} ${this.rentalType === 'hourly' ? 'ชม.' : 'วัน'} และปรับเวลาว่างเป็น ${String(altStart.hour).padStart(2, '0')}:${String(altStart.minute).padStart(2, '0')} น. ให้แล้ว`,
          'pink',
        );
        this.onStateChange();
        return;
      }
      showToast('ช่วงวัน-เวลาที่เลือกคิวเต็มแล้ว กรุณาเลือกเวลาอื่น', 'warning');
      this.onStateChange();
    });

    root.querySelectorAll<HTMLElement>('[data-pick-duration]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextDur = Math.max(1, Number(btn.dataset.pickDuration) || 1);
        const cam = this.getSelectedCamera();
        const slots = this.getSlots();
        if (this.doesSlotFit(cam, this.dateKey, this.startHour, this.startMinute, this.rentalType, nextDur, slots)) {
          this.durationCount = nextDur;
          this.onStateChange();
          return;
        }
        const altStart = this.findFirstAvailableStartForDuration(cam, this.dateKey, this.rentalType, nextDur, slots);
        if (altStart) {
          this.durationCount = nextDur;
          this.startHour = altStart.hour;
          this.startMinute = altStart.minute;
          showToast(
            `เลือกแพ็กเกจ ${nextDur} ${this.rentalType === 'hourly' ? 'ชม.' : 'วัน'} และปรับเวลาว่างเป็น ${String(altStart.hour).padStart(2, '0')}:${String(altStart.minute).padStart(2, '0')} น. ให้แล้ว`,
            'pink',
          );
          this.onStateChange();
          return;
        }
        showToast('แพ็กเกจช่วงเวลานี้คิวเต็มแล้ว กรุณาเลือกวันหรือเวลาอื่น', 'warning');
      });
    });

    root.querySelectorAll<HTMLElement>('[data-pick-hour]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const pickedHour = Number(btn.dataset.pickHour);
        const cam = this.getSelectedCamera();
        const slots = this.getSlots();
        const nextDur = this.rentalType !== 'hourly' || this.durationCount < 3 ? 3 : this.durationCount;
        const bookedAtH = countBookedUnitsAtHour(cam.id, this.dateKey, pickedHour, slots);
        if (isCameraLockedUntilReturned(cam, slots) || bookedAtH >= cam.totalUnits) {
          showToast('เวลานี้คิวเต็มแล้ว กรุณาเลือกเวลาอื่น', 'warning');
          return;
        }

        const minutesOrder = [0, 15, 30, 45, 5, 10, 20, 25, 35, 40, 50, 55];
        let chosenDur = nextDur;
        let chosenMin = minutesOrder.find((m) =>
          this.doesSlotFit(cam, this.dateKey, pickedHour, m, 'hourly', nextDur, slots),
        );
        let autoAdjustedDur = false;

        if (chosenMin === undefined) {
          for (const d of [...getCameraHourlyDurations(cam)].reverse()) {
            const fitM = minutesOrder.find((m) =>
              this.doesSlotFit(cam, this.dateKey, pickedHour, m, 'hourly', d, slots),
            );
            if (fitM !== undefined) {
              chosenDur = d;
              chosenMin = fitM;
              autoAdjustedDur = d !== nextDur;
              break;
            }
          }
        }

        this.rentalType = 'hourly';
        this.durationCount = chosenDur;
        this.useFreeSixth = false;
        this.startHour = pickedHour;
        this.startMinute = chosenMin ?? 0;

        if (chosenMin === undefined) {
          showToast(
            `เริ่ม ${String(pickedHour).padStart(2, '0')}:00 น. มีช่วงว่างน้อยกว่า 3 ชม. (ซ้อนคิวถัดไป) กรุณาเลือกชั่วโมงอื่น`,
            'warning',
          );
        } else if (autoAdjustedDur) {
          showToast(
            `เริ่ม ${String(pickedHour).padStart(2, '0')}:${String(chosenMin).padStart(2, '0')} น. ปรับเป็น ${chosenDur} ชม. ให้พอดีก่อนคิวถัดไป`,
            'pink',
          );
        }
        this.onStateChange();
      });
    });

    root.querySelector('#step2-quick-phone-input')?.addEventListener('input', (e) => {
      this.loyaltyPhoneInput = (e.currentTarget as HTMLInputElement).value;
    });

    root.querySelector('#step2-quick-phone-btn')?.addEventListener('click', () => {
      if (this.isFormStep()) {
        this.syncStep3FormFields(root);
      }
      const input = root.querySelector('#step2-quick-phone-input') as HTMLInputElement | null;
      void runLoyaltyCheck(input?.value || this.loyaltyPhoneInput || this.phone || '');
    });

    root.querySelector('#step3-quick-phone-btn')?.addEventListener('click', () => {
      this.syncStep3FormFields(root);
      void runLoyaltyCheck(this.phone || '');
    });

    root.querySelector('#booking-extra-bat')?.addEventListener('change', (e) => {
      if (this.isFormStep()) {
        this.syncStep3FormFields(root);
      }
      this.extraBatteries = Number((e.currentTarget as HTMLSelectElement).value);
      this.onStateChange();
    });

    root.querySelector('#booking-rent-reflex')?.addEventListener('change', (e) => {
      if (this.isFormStep()) {
        this.syncStep3FormFields(root);
      }
      this.rentReflex = (e.currentTarget as HTMLInputElement).checked;
      this.onStateChange();
    });

    root.querySelector('#booking-redeem-points-select')?.addEventListener('change', (e) => {
      if (this.isFormStep()) {
        this.syncStep3FormFields(root);
      }
      this.pointsToRedeem = Math.max(0, Number((e.currentTarget as HTMLSelectElement).value) || 0);
      this.onStateChange();
    });

    root.querySelector('#booking-free-sixth')?.addEventListener('change', (e) => {
      if (this.isFormStep()) {
        this.syncStep3FormFields(root);
      }
      this.useFreeSixth = (e.currentTarget as HTMLInputElement).checked;
      if (this.useFreeSixth) {
        this.appliedPromo = null;
        this.pointsToRedeem = 0;
      }
      this.onStateChange();
    });

    root.querySelector('#booking-promo-input')?.addEventListener('input', (e) => {
      this.promoInput = (e.currentTarget as HTMLInputElement).value;
    });

    root.querySelector('#booking-apply-promo-btn')?.addEventListener('click', async () => {
      if (this.isApplyingPromo) return;
      if (this.isFormStep()) {
        this.syncStep3FormFields(root);
      }
      const code = this.promoInput.trim().toUpperCase();
      if (!code) {
        showToast('กรุณากรอกโค้ดส่วนลดที่ได้รับจากทางร้าน', 'warning');
        return;
      }
      this.isApplyingPromo = true;
      this.onStateChange();
      try {
        const res = await validatePromoCodePublic(code);
        if (!res.valid) {
          showToast('ไม่พบโค้ดส่วนลดนี้ หรือโค้ดหมดอายุแล้ว', 'warning');
          return;
        }
        this.appliedPromo = res;
        this.useFreeSixth = false;
        const badge = formatPromoBadge({
          id: 'tmp',
          code: res.code,
          discountType: res.discountType,
          discountAmount: res.discountAmount,
          isActive: true,
        });
        showToast(`ใช้โค้ด ${res.code} (${badge}) สำเร็จ`, 'success');
      } catch (err) {
        showToast(formatFriendlyError(err, 'ตรวจสอบโค้ดส่วนลดไม่สำเร็จ'), 'error');
      } finally {
        this.isApplyingPromo = false;
        this.onStateChange();
      }
    });

    root.querySelector('#booking-clear-promo-btn')?.addEventListener('click', () => {
      if (this.isFormStep()) {
        this.syncStep3FormFields(root);
      }
      this.appliedPromo = null;
      this.promoInput = '';
      this.onStateChange();
    });

    root.querySelectorAll<HTMLElement>('[data-choose-booking-handoff]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (this.isFormStep()) {
          this.syncStep3FormFields(root);
        }
        const nextMethod = btn.dataset.chooseBookingHandoff as 'grab' | 'pickup' | 'shipping';
        if (nextMethod === 'grab' || nextMethod === 'pickup' || nextMethod === 'shipping') {
          this.handoffMethod = nextMethod;
          if (this.bookingStep === 1) {
            this.snapToFirstAvailableSlot(cameras);
          }
          this.onStateChange();
        }
      });
    });

    // Step 2 customer inputs preservation & direct final submit
    const formEl = root.querySelector('#customer-booking-form') as HTMLFormElement | null;
    if (formEl) {
      const bindSyncedText = (selector: string, setter: (val: string) => void) => {
        const el = formEl.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);
        if (!el) return;
        const handler = () => {
          setter(el.value);
          this.refreshStep2ChecklistDom(root);
        };
        el.addEventListener('input', handler);
        el.addEventListener('change', handler);
      };
      bindSyncedText('[name="customerName"]', (val) => {
        this.customerName = val;
      });
      bindSyncedText('[name="phone"]', (val) => {
        this.phone = val;
        this.scheduleAutoKycCheck(val);
      });
      bindSyncedText('[name="guardianPhone"]', (val) => {
        this.guardianPhone = val;
      });
      bindSyncedText('[name="customerAddress"]', (val) => {
        this.customerAddress = val;
      });
      formEl.querySelector<HTMLSelectElement>('[name="socialPlatform"]')?.addEventListener('change', (e) => {
        this.socialPlatform = (e.currentTarget as HTMLSelectElement).value as SocialPlatform;
      });
      bindSyncedText('[name="socialHandle"]', (val) => {
        this.socialHandle = val;
      });
      bindSyncedText('[name="facebookHandle"]', (val) => {
        this.facebookHandle = val;
      });
      formEl.querySelector<HTMLInputElement>('[name="acceptAllAgreements"]')?.addEventListener('change', (e) => {
        const checked = (e.currentTarget as HTMLInputElement).checked;
        this.damageLiabilityAccepted = checked;
        this.socialVerifiedAccepted = checked;
        this.lineContacted = checked;
        this.rulesAccepted = checked;
        this.pdpaConsentAccepted = checked;
        this.step2SubmitError = '';
        const box = formEl.querySelector('#all-agreements-section');
        if (box) {
          box.classList.toggle('border-emerald-300', checked);
          box.classList.toggle('bg-emerald-50/50', checked);
          box.classList.toggle('border-[#DFB9C7]', !checked);
          box.classList.toggle('bg-[#FFF8FA]', !checked);
        }
        this.refreshStep2ChecklistDom(root);
      });
      root.querySelector('#step2-checklist-container')?.addEventListener('click', (ev) => {
        const dismissLineBtn = (ev.target as HTMLElement | null)?.closest('[data-dismiss-line-fallback]') as HTMLElement | null;
        if (dismissLineBtn) {
          this.lineFallbackInfo = null;
          this.refreshStep2ChecklistDom(root);
          return;
        }
        const copyLineBtn = (ev.target as HTMLElement | null)?.closest('[data-copy-line-fallback]') as HTMLElement | null;
        if (copyLineBtn && this.lineFallbackInfo) {
          void copySafe(
            this.lineFallbackInfo.summaryText,
            `คัดลอกสรุปคิวแล้ว กดเปิด LINE ${this.lineFallbackInfo.lineId} ส่งให้ร้านพร้อมรูปได้เลยค่ะ`,
          );
          return;
        }
        const openLineAnchor = (ev.target as HTMLElement | null)?.closest('[data-line-fallback-open]') as HTMLElement | null;
        if (openLineAnchor && this.lineFallbackInfo) {
          void copySafe(
            this.lineFallbackInfo.summaryText,
            `คัดลอกสรุปคิวไว้ให้แล้ว กำลังเปิด LINE ${this.lineFallbackInfo.lineId} ค่ะ`,
          );
          return;
        }
        const dismissBtn = (ev.target as HTMLElement | null)?.closest('[data-dismiss-booking-error]') as HTMLElement | null;
        if (dismissBtn) {
          this.step2SubmitError = '';
          this.refreshStep2ChecklistDom(root);
          return;
        }
        const lineBtn = (ev.target as HTMLElement | null)?.closest('[data-fallback-line-booking]') as HTMLElement | null;
        if (lineBtn) {
          this.syncStep3FormFields(root);
          const cam = this.getSelectedCamera();
          const pricingNow = this.computePricing(cam, this.loyaltySummary, settings);
          const msgLines = [
            `ขอจองคิวกล้อง (${settings.shopName})`,
            `รุ่นกล้อง: ${cam.name}`,
            `วันที่รับ: ${this.dateKey} เวลา ${String(this.startHour).padStart(2, '0')}:${String(this.startMinute).padStart(2, '0')} น.`,
            `ระยะเวลา: ${this.durationCount} ${this.rentalType === 'hourly' ? 'ชั่วโมง' : 'วัน'} (คืน ${pricingNow.returnDateKey} ${pricingNow.returnHourLabel} น.)`,
            `วิธีรับกล้อง: ${getHandoffLabel(this.handoffMethod)}`,
            `ชื่อ: ${this.customerName || '-'}`,
            `เบอร์: ${this.phone || '-'} | ผู้ปกครอง: ${this.guardianPhone || '-'}`,
            `IG: ${this.socialHandle || '-'} | FB: ${this.facebookHandle || '-'}`,
            `ที่อยู่/หมายเหตุ: ${this.customerAddress || '-'}`,
            `ยอดรวม: ${formatTHB(pricingNow.totalPrice)} (รวมมัดจำ ${formatTHB(pricingNow.depositFee)})`,
            '⚠️ ต้องส่งรูปหลักฐาน (บัตรประชาชน, เซลฟี่คู่บัตร, สลิป) ใน LINE @960njzha เท่านั้น',
          ].filter(Boolean);
          void copySafe(
            msgLines.join('\n'),
            `คัดลอกสรุปคิวแล้ว กรุณาส่งรูปหลักฐาน (บัตรประชาชน, เซลฟี่คู่บัตร, สลิป) ใน LINE @960njzha เท่านั้น`,
          );
          return;
        }
        const jumpBtn = (ev.target as HTMLElement | null)?.closest('[data-jump-missing]') as HTMLElement | null;
        if (!jumpBtn) return;
        const target = jumpBtn.dataset.jumpMissing || '';
        if (target === 'step2') {
          this.syncStep3FormFields(root);
          this.bookingStep = 2;
          this.onStateChange();
          return;
        }
        const el = root.querySelector(target) as HTMLElement | null;
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
          el.classList.add('ring-4', 'ring-[#B9375E]/35');
          setTimeout(() => el.classList.remove('ring-4', 'ring-[#B9375E]/35'), 1600);
        }
      });

      formEl.addEventListener('submit', (e) => {
        e.preventDefault();
        this.syncStep3FormFields(root);
        const btn = root.querySelector('#confirm-ticket-submit-btn') as HTMLButtonElement | null;
        void this.submitFinalBookingOrder(settings, btn);
      });
    }

    root.querySelectorAll<HTMLElement>('[data-override-kyc]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.syncStep3FormFields(root);
        this.overrideSavedKyc = true;
        this.onStateChange();
      });
    });

    root.querySelectorAll<HTMLElement>('[data-reuse-kyc]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.syncStep3FormFields(root);
        this.overrideSavedKyc = false;
        this.onStateChange();
      });
    });

    // Evidence-photo web uploads are intentionally disabled; customers send evidence only in LINE @960njzha.

    // Ephemeral Receipt Condition Photo Upload (after-use/return only; before-use is shop/admin only)
    root.querySelectorAll<HTMLInputElement>('[data-upload-receipt-photo]').forEach((input) => {
      input.addEventListener('change', async () => {
        const file = input.files?.[0];
        const ticket = this.currentReceiptTicket;
        if (!file || !ticket) return;
        try {
          const { dataUrl, capturedAtIso } = await compressConditionPhotoWithTimestamp(
            file,
            'return',
            560,
            0.48,
            90000,
          );
          const updatedTicket = await uploadReceiptConditionPhotoCustomer(
            ticket.id,
            ticket.receiptToken,
            'return',
            dataUrl,
            ticket,
          );
          const atIso = updatedTicket.returnPhotoAt || capturedAtIso;
          updatedTicket.returnPhotoAt = atIso;
          this.currentReceiptTicket = updatedTicket;
          const atLabel = formatThaiTimestamp(atIso);
          showToast(
            `แนบรูปหลังใช้ / หลังส่งเรียบร้อยแล้ว (${atLabel}) รอแอดมินตรวจสอบเพื่อโอนคืนมัดจำ ฿100`,
            'success',
          );
          this.onStateChange();
        } catch (err) {
          showToast(formatFriendlyError(err, 'แนบรูปไม่สำเร็จ กรุณาลองใหม่'), 'error');
        } finally {
          input.value = '';
        }
      });
    });

    // Step 2 Confirm Ticket Final Submit
    root.querySelector('#confirm-ticket-submit-btn')?.addEventListener('click', (e) => {
      this.syncStep3FormFields(root);
      void this.submitFinalBookingOrder(settings, e.currentTarget as HTMLButtonElement);
    });

    // Ticket & Handoff Modal Triggers (3 separate pages: bill / pickup / photos)
    root.querySelectorAll<HTMLElement>('[data-open-handoff]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (!this.currentReceiptTicket) return;
        this.ticketModalTab = 'bill';
        this.handoffModalOpen = true;
        this.onStateChange();
      });
    });

    root.querySelectorAll<HTMLElement>('[data-ticket-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextTab = btn.dataset.ticketTab;
        if (nextTab === 'bill' || nextTab === 'pickup' || nextTab === 'photos') {
          this.ticketModalTab = nextTab;
          this.onStateChange();
        }
      });
    });

    root.querySelector('#close-handoff-modal-btn')?.addEventListener('click', () => {
      this.handoffModalOpen = false;
      this.onStateChange();
    });

    root.querySelector('#close-handoff-modal-done-btn')?.addEventListener('click', () => {
      this.handoffModalOpen = false;
      this.onStateChange();
    });

    root.querySelectorAll<HTMLElement>('[data-send-line-ticket]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const ticket = this.currentReceiptTicket;
        if (!ticket) return;
        void navigator.clipboard.writeText(ticket.lineTicketMessage).catch(() => {});
        showToast(`คัดลอกข้อความตั๋วแล้ว กำลังเปิด LINE ${settings.lineId}`, 'success');
      });
    });

    root.querySelectorAll<HTMLElement>('[data-copy-line-ticket]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const ticket = this.currentReceiptTicket;
        if (!ticket) return;
        void copySafe(
          ticket.lineTicketMessage,
          `คัดลอกรายละเอียดตั๋วสำหรับส่งเข้า LINE ${settings.lineId} แล้ว`,
        );
      });
    });

    root.querySelectorAll<HTMLElement>('[data-choose-handoff]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const ticket = this.currentReceiptTicket;
        if (!ticket) return;
        const method = btn.dataset.chooseHandoff as HandoffMethod;
        try {
          this.currentReceiptTicket = await updateReceiptHandoffCustomer(
            ticket.id,
            ticket.receiptToken,
            method,
            ticket,
          );
          await this.onRefreshAvailability?.();
          showToast(`บันทึกวิธีรับกล้อง: ${getHandoffLabel(method)} เรียบร้อยแล้ว`, 'success');
          this.onStateChange();
        } catch (err) {
          showToast(formatFriendlyError(err, 'บันทึกวิธีรับกล้องไม่สำเร็จ'), 'error');
        }
      });
    });
  }
}
