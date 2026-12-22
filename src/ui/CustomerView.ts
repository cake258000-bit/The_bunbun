import {
  compressConditionPhotoWithTimestamp,
  compressImageToDataUrl,
  createBookingOrder,
  DEFAULT_REFLEX_IMAGE_URL,
  DEFAULT_RULES_LIST,
  DEFAULT_STORE_GROUP_CAMERA_IMAGE,
  DEFAULT_STORE_SETTINGS,
  fetchBookingUnitPhotosPublic,
  lookupLoyaltyPublicByPhone,
  normalizeThaiPhone,
  PICKUP_MAP_IMAGE_PATH,
  POSTER_IMAGE_PATH,
  STORE_MAP_URL,
  submitConditionPhotoByTicketAndPhone,
  subscribeBookingUnitPhotosPublic,
  updateReceiptHandoffCustomer,
  uploadReceiptConditionPhotoCustomer,
  validatePromoCodePublic,
} from '../services/posService';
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

  // Write-only condition photo portal (requires BOTH Ticket ID + Phone)
  private condTicketId = '';
  private condPhone = '';
  private condKind: 'pickup' | 'return' = 'pickup';
  private condPhotoStatusMsg = '';
  private isUploadingCondPhoto = false;

  // Clear 3-step booking wizard (separates dates, pickup/info, and bill confirmation)
  private bookingStep: 1 | 2 | 3 = 1;
  private ticketModalTab: 'bill' | 'pickup' | 'photos' = 'bill';
  private handoffMethod: 'grab' | 'pickup' | 'shipping' = 'grab';

  // Modals & Interactive Guide State
  private toneModalCamId: string | null = null;
  private activeToneImgIdx = 0;
  private handoffModalOpen = false;
  private pricePosterModalOpen = false;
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
  private idCardImage = '';
  private selfieWithIdImage = '';
  private paymentSlipImage = '';
  private isSubmitting = false;
  private isUploadingDocCount = 0;
  private step2SubmitError = '';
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
    return this.bookingStep === 2 || this.bookingStep === 3;
  }

  syncActiveFormState(root: HTMLElement): void {
    if (this.isFormStep()) {
      this.syncStep3FormFields(root);
    }
  }

  shouldDeferBackgroundRender(): boolean {
    return (
      this.isSubmitting ||
      this.isUploadingDocCount > 0 ||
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
    const cleanPhone = normalizeThaiPhone(this.phone);
    return (
      this.phoneKycVerified &&
      !this.overrideSavedKyc &&
      cleanPhone.length >= 8 &&
      cleanPhone === this.lastKycLookupPhone
    );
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
        this.onStateChange();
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
    const steps: { step: 1 | 2 | 3; label: string; shortLabel: string }[] = [
      { step: 1, label: '1. เลือกกล้อง · วันเวลา', shortLabel: '1. เลือกคิว' },
      { step: 2, label: '2. ข้อมูล · วิธีรับกล้อง', shortLabel: '2. รับกล้อง' },
      { step: 3, label: '3. ยืนยันบิล · แนบสลิป', shortLabel: '3. ยืนยันบิล' },
    ];

    return `
      <div class="mx-auto max-w-3xl px-1 sm:px-2 py-2">
        <div class="grid grid-cols-3 gap-2 sm:gap-3">
          ${steps
            .map((s) => {
              const isDone = s.step < this.bookingStep;
              const isCurrent = s.step === this.bookingStep;
              return `
                <button
                  type="button"
                  data-go-step="${s.step}"
                  class="flex items-center justify-center gap-1.5 sm:gap-2.5 rounded-2xl border px-2 sm:px-3.5 py-2.5 text-center sm:text-left transition-all focus:outline-none touch-manipulation ${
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

    const pickupClean = (ticket.pickupPhotoUrl || '').trim();
    if (pickupClean && !seen.has(pickupClean)) {
      seen.add(pickupClean);
      list.push({
        src: pickupClean,
        badge: 'รูปก่อนใช้ / ก่อนส่ง',
        timestamp: formatThaiTimestamp(ticket.pickupPhotoAt),
        fromAdminOrder: true,
      });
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
        <div class="space-y-6">
          <div class="rounded-2xl border border-amber-300 bg-amber-50 px-4 py-3 text-xs text-amber-950 flex flex-wrap items-center justify-between gap-2.5">
            <span class="leading-relaxed">
              <strong>แนะนำก่อนลงคิว:</strong> เปิดเว็บใน <strong>Safari (iPhone)</strong> หรือ <strong>Chrome (Android)</strong> เพื่อความเสถียร — หากเปิดผ่านในแอป IG / LINE / Facebook / TikTok อาจแนบรูปและลงคิวไม่ได้ค่ะ
            </span>
            ${this.renderBrowserBannerActions(false)}
          </div>

          <!-- Step 1A: Quick Horizontal Camera Picker -->
          <div class="space-y-3 border-b border-[#F2DCE4] pb-5">
            <div class="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 class="font-display text-lg sm:text-xl font-semibold text-[#23191E]">1. เลือกรุ่นกล้อง · เช็กตารางวันและเวลาว่าง</h3>
                <p class="text-xs text-[#6E5660] mt-0.5">เลื่อนแนวนอนเพื่อเปลี่ยนรุ่นกล้องได้ทันที รุ่นที่ปิดรับคิวหรือติดจองจะแสดงสถานะชัดเจน</p>
              </div>
              <div class="flex items-center gap-2">
                <span class="text-xs font-semibold text-[#9E2B4D]">กำลังเลือก: ${escapeHtml(selectedCam.name)}</span>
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
                      class="w-[292px] sm:w-[340px] shrink-0 snap-start flex flex-row items-stretch text-left overflow-hidden rounded-2xl border transition-all duration-150 ${
                        isQueueClosed
                          ? 'border-stone-300 bg-stone-100/85 opacity-80 cursor-not-allowed'
                          : isPicked
                            ? 'border-[#B9375E] bg-[#FFF5F8] ring-2 ring-[#B9375E]/25 shadow-sm'
                            : isDayFull
                              ? 'border-rose-200 bg-rose-50/40 hover:border-rose-400'
                              : 'border-[#EBCBD6] bg-white hover:border-[#B9375E]/60'
                      }"
                    >
                      <div class="relative w-[124px] sm:w-[138px] shrink-0 overflow-hidden bg-[#FAF2F5] flex items-center justify-center">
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
                          ${isQueueClosed ? 'ปิดรับคิว' : isDayFull ? 'เต็ม' : hasPartialQueue ? 'มีจอง' : 'ว่าง'}
                        </span>
                      </div>
                      <div class="flex flex-1 flex-col justify-between p-3 min-w-0 space-y-1">
                        <div>
                          <p class="text-[10px] text-[#6E5660] truncate">${escapeHtml(cam.brand)} · ${escapeHtml(cam.category)}</p>
                          <p class="font-display text-sm font-bold text-[#23191E] truncate">${escapeHtml(cam.name)}</p>
                        </div>
                        <p class="text-[11px] font-semibold text-[#B9375E] tabular-nums">
                          ${formatTHB(summary.minHourlyPrice)}/${summary.minHourlyLabel} · ${formatTHB(summary.oneDayPrice)}/วัน
                        </p>
                        ${
                          cam.blemishNote?.trim()
                            ? `<p class="text-[10px] font-bold text-[#23191E] line-clamp-1">ตำหนิ: ${escapeHtml(cam.blemishNote.trim())}</p>`
                            : ''
                        }
                        <p class="text-[10px] ${isQueueClosed ? 'font-semibold text-stone-700' : isDayFull ? 'font-semibold text-rose-700' : 'text-[#6E5660]'} truncate tabular-nums">
                          ${
                            isQueueClosed
                              ? 'ร้านปิดรับคิวชั่วคราว'
                              : lockedOut
                                ? 'เต็ม (รออัปเดตคืน)'
                                : isDayFull
                                  ? `เต็ม (${escapeHtml(this.dateKey)})`
                                  : hasPartialQueue
                                    ? `จอง: ${escapeHtml(camSched.bookedRangesLabel)}`
                                    : `7 วัน ${formatTHB(summary.sevenDayPrice)}`
                          }
                        </p>
                      </div>
                    </button>
                  `;
                })
                .join('')}
            </div>
          </div>

          <!-- Large Pickup & Return Spotlight Schedule Card -->
          <div class="rounded-2xl border-2 ${step1Unavailable ? 'border-rose-300 bg-rose-50/60' : 'border-[#B9375E]/35 bg-[#FFF5F8]'} overflow-hidden">
            <div class="grid grid-cols-1 md:grid-cols-12 divide-y md:divide-y-0 md:divide-x divide-[#EBCBD6]">
              <div class="md:col-span-5 p-4 sm:p-5 space-y-1">
                <p class="text-xs font-semibold text-[#9E2B4D]">รับกล้องวันไหน · ตอนไหน</p>
                <p class="font-display text-xl sm:text-2xl font-bold text-[#23191E] leading-tight">
                  ${escapeHtml(pickupDateInfo.fullText)}
                </p>
                <p class="font-display text-2xl sm:text-3xl font-extrabold text-[#B9375E] tabular-nums leading-tight">
                  เวลา ${escapeHtml(startHourText)} น.
                </p>
              </div>

              <div class="md:col-span-2 p-4 flex md:flex-col items-center justify-between md:justify-center text-center gap-1 bg-white/60">
                <p class="text-[11px] font-medium text-[#6E5660]">ระยะเวลาเช่า</p>
                <p class="font-display text-lg sm:text-xl font-bold text-[#23191E] tabular-nums whitespace-nowrap">
                  ${this.durationCount} ${this.rentalType === 'hourly' ? 'ชั่วโมง' : 'วัน'}
                </p>
                <p class="text-xs font-semibold ${step1Unavailable ? 'text-rose-700' : 'text-emerald-700'}">
                  ${selectedCamClosed ? 'ปิดรับคิวชั่วคราว' : selectedCamLocked ? 'เต็ม · รอคืน' : pricing.remainingUnitsForRange > 0 ? 'คิวว่างพร้อมจอง' : 'คิวเต็ม'}
                </p>
              </div>

              <div class="md:col-span-5 p-4 sm:p-5 space-y-1">
                <p class="text-xs font-semibold text-[#9E2B4D]">คืนกล้องวันไหน · ตอนไหน</p>
                <p class="font-display text-xl sm:text-2xl font-bold text-[#23191E] leading-tight">
                  ${escapeHtml(returnDateInfo.fullText)}
                </p>
                <p class="font-display text-2xl sm:text-3xl font-extrabold text-[#B9375E] tabular-nums leading-tight">
                  เวลา ${escapeHtml(pricing.returnHourLabel)} น.
                </p>
              </div>
            </div>
            <div class="border-t border-[#EBCBD6] bg-white/80 px-4 sm:px-5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
              <span class="font-medium text-[#5A444E]">ระบบคำนวณวัน-เวลาคืนให้อัตโนมัติเมื่อกดเปลี่ยนวัน เวลา หรือแพ็กเกจ</span>
              <span class="font-semibold text-[#9E2B4D]">ส่งช้าได้ไม่เกิน 30 นาที • เกินกำหนดปรับ 100 บาท</span>
            </div>
            ${
              this.handoffMethod === 'shipping'
                ? `<div class="border-t border-[#F2DCE4] bg-[#FFF8FA] px-4 sm:px-5 py-2.5 text-xs text-[#9E2B4D] font-medium tabular-nums space-y-1">
                    <p>ส่งต่างจังหวัด (+${formatTHB(pricing.shippingFee)}): ร้านส่งให้ <strong>${escapeHtml(formatThaiBookingDate(pricing.shippingTransit.shipOutDateKey).compactText)}</strong> (ถึง <strong>${escapeHtml(formatThaiBookingDate(pricing.shippingTransit.receiveDateKey).compactText)}</strong>) · ส่งคืน <strong>${escapeHtml(formatThaiBookingDate(pricing.shippingTransit.returnShipDateKey).compactText)}</strong> (ของถึงร้าน <strong>${escapeHtml(formatThaiBookingDate(pricing.shippingTransit.storeArriveDateKey).compactText)}</strong>) · ล็อกคิวรวมวันส่งไป-กลับ</p>
                    <p class="font-semibold text-[#B9375E]">⚠️ ${escapeHtml(PROVINCIAL_RETURN_CUTOFF_RULE)}</p>
                  </div>`
                : ''
            }
          </div>

          <div class="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
            <div class="lg:col-span-7 space-y-4">
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label class="block text-xs text-[#6E5660] mb-1.5">เลือกรุ่นกล้อง</label>
                  <select id="booking-camera-select" class="w-full rounded-xl border border-[#DFB9C7] bg-[#FFFDFD] px-3.5 py-2.5 text-sm text-[#23191E]">
                    ${cameras
                      .map((c) => {
                        const s = getCameraRateSummary(c);
                        const closed = c.isActive === false;
                        return `<option value="${escapeHtml(c.id)}" ${c.id === selectedCam.id ? 'selected' : ''} ${closed ? 'disabled' : ''}>${escapeHtml(c.name)}${closed ? ' [ปิดรับคิวชั่วคราว]' : ` (${formatTHB(s.minHourlyPrice)}/${s.minHourlyLabel} · ${formatTHB(s.oneDayPrice)}/วัน)`}</option>`;
                      })
                      .join('')}
                  </select>
                </div>
                <div>
                  <label class="block text-xs text-[#6E5660] mb-1.5">รูปแบบการเช่า</label>
                  <div class="grid grid-cols-2 gap-1 rounded-xl border border-[#DFB9C7] bg-[#FBF0F4] p-1">
                    <button type="button" data-rental-type="hourly" class="rounded-lg py-2 text-xs font-semibold transition-colors ${
                      this.rentalType === 'hourly'
                        ? 'bg-[#B9375E] text-white'
                        : 'text-[#6E5660] hover:text-[#23191E]'
                    }">
                      รายชั่วโมง (3–7 ชม.)
                    </button>
                    <button type="button" data-rental-type="daily" class="rounded-lg py-2 text-xs font-semibold transition-colors ${
                      this.rentalType === 'daily'
                        ? 'bg-[#B9375E] text-white'
                        : 'text-[#6E5660] hover:text-[#23191E]'
                    }">
                      รายวัน (+1 แสตมป์)
                    </button>
                  </div>
                </div>
              </div>

              <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label class="block text-xs text-[#6E5660] mb-1.5">วันที่รับกล้อง</label>
                  <input id="booking-date-input" type="date" min="${getTodayDateKey()}" value="${escapeHtml(this.dateKey)}" class="w-full rounded-xl border border-[#DFB9C7] bg-[#FFFDFD] px-3.5 py-2.5 text-sm text-[#23191E] tabular-nums" />
                </div>
                <div>
                  <label class="block text-xs text-[#6E5660] mb-1.5">เวลารับกล้อง (00:00 – เที่ยงคืน)</label>
                  <div class="grid grid-cols-2 gap-1.5">
                    <select id="booking-start-hour" aria-label="ชั่วโมงที่รับกล้อง" class="w-full rounded-xl border border-[#DFB9C7] bg-[#FFFDFD] px-2.5 py-2.5 text-sm text-[#23191E] tabular-nums">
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
                    <select id="booking-start-minute" aria-label="นาทีที่รับกล้อง" class="w-full rounded-xl border border-[#DFB9C7] bg-[#FFFDFD] px-2.5 py-2.5 text-sm text-[#23191E] tabular-nums">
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
                <div>
                  <label class="block text-xs text-[#6E5660] mb-1.5">${this.rentalType === 'hourly' ? 'แพ็กเกจรายชั่วโมง' : 'แพ็กเกจรายวัน'}</label>
                  <select id="booking-duration-select" class="w-full rounded-xl border border-[#DFB9C7] bg-[#FFFDFD] px-3.5 py-2.5 text-sm text-[#23191E] tabular-nums">
                    ${(this.rentalType === 'hourly'
                      ? HOURLY_PACKAGE_DURATIONS
                      : [...DAILY_PACKAGE_DURATIONS, 10, 14]
                    )
                      .map((d) => {
                        const pkgPrice = computeCameraRentalPrice(selectedCam, this.rentalType, d);
                        const unitLabel = this.rentalType === 'hourly' ? 'ชม.' : 'วัน';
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
                        return `<option value="${d}" ${this.durationCount === d ? 'selected' : ''} ${isDurFull ? 'disabled' : ''}>${d} ${unitLabel} — ${formatTHB(pkgPrice)}${isDurFull ? ' (เต็ม)' : !fitsAtCurrentStart ? ' (มีเวลาว่างอื่น)' : ''}</option>`;
                      })
                      .join('')}
                  </select>
                </div>
              </div>

              <!-- Selected Camera Package Tiers Strip -->
              <div class="rounded-xl border border-[#EBCBD6] bg-[#FFFDFD] px-3.5 py-2.5 text-[11px] space-y-1.5">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <span class="font-semibold text-[#9E2B4D]">เรทแพ็กเกจ ${escapeHtml(selectedCam.name)}</span>
                  <button type="button" data-open-poster-modal="1" class="text-[#B9375E] font-semibold underline underline-offset-2 hover:text-[#23191E]">
                    ดูโปสเตอร์ราคาทั้งหมด
                  </button>
                </div>
                <div class="flex flex-wrap gap-1.5 tabular-nums">
                  ${(this.rentalType === 'hourly' ? HOURLY_PACKAGE_DURATIONS : DAILY_PACKAGE_DURATIONS)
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
                      return `<button type="button" data-pick-duration="${d}" ${isDurFull ? 'disabled' : ''} class="rounded-lg border px-2.5 py-1 transition-colors ${
                        activePkg
                          ? isDurFull || !fitsAtCurrentStart
                            ? 'border-rose-600 bg-rose-600 text-white font-semibold'
                            : 'border-[#B9375E] bg-[#B9375E] text-white font-semibold'
                          : isDurFull
                            ? 'border-rose-200 bg-rose-50 text-rose-500 cursor-not-allowed opacity-85'
                            : 'border-[#EBCBD6] bg-[#FFF8FA] text-[#4A353F] hover:border-[#B9375E]'
                      }">${d} ${this.rentalType === 'hourly' ? 'ชม.' : 'วัน'} ${formatTHB(pkgPrice)}${isDurFull ? ' (เต็ม)' : ''}</button>`;
                    })
                    .join('')}
                </div>
              </div>

              <!-- 7-Day Upcoming Queue Strip -->
              <div class="space-y-1.5">
                <div class="flex items-center justify-between text-xs">
                  <span class="font-medium text-[#23191E]">ปฏิทินคิวจอง 7 วันข้างหน้า (${escapeHtml(selectedCam.name)})</span>
                  <span class="text-[11px] text-[#6E5660]">กดเลือกวันเพื่อดูเวลาว่าง</span>
                </div>
                <div class="grid grid-cols-4 sm:grid-cols-7 gap-1.5">
                  ${getUpcomingQueueDays(selectedCam, getTodayDateKey(), this.getSlots(), 7)
                    .map((qd) => {
                      const isPickedDay = qd.dateKey === this.dateKey;
                      return `
                        <button type="button" data-pick-queue-day="${escapeHtml(qd.dateKey)}" class="rounded-xl border px-2 py-1.5 text-center text-[11px] transition-colors tabular-nums ${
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

              <!-- Live 24-Hour Queue Grid -->
              <div class="space-y-2">
                <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span class="text-[#23191E] font-medium">ตารางคิว 24 ชม. วันที่ ${escapeHtml(this.dateKey)}</span>
                  <span class="tabular-nums font-semibold ${pricing.remainingUnitsForRange > 0 && !selectedCamLocked && !selectedCamClosed ? 'text-emerald-700' : 'text-rose-700'}">
                    ${
                      selectedCamClosed
                        ? 'รุ่นนี้ปิดรับคิวชั่วคราว'
                        : selectedCamLocked
                          ? 'กล้องกำลังเช่าอยู่ / รอร้านอัปเดตคืนกล้อง (เต็ม)'
                          : pricing.remainingUnitsForRange > 0
                            ? `ช่วงที่เลือกว่าง ${pricing.remainingUnitsForRange}/${selectedCam.totalUnits} เครื่อง`
                            : 'ช่วงเวลานี้คิวเต็มแล้ว (ลูกค้าจองแล้ว)'
                    }
                  </span>
                </div>
                <div class="grid grid-cols-4 sm:grid-cols-6 gap-2">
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
                      <button type="button" data-pick-hour="${h}" class="rounded-xl border px-2 py-2 text-center text-xs transition-colors tabular-nums ${
                        free === 0
                          ? 'border-rose-300 bg-rose-100/80 text-rose-700 font-semibold cursor-not-allowed'
                          : inSelectedRange
                            ? 'border-[#B9375E] bg-[#B9375E] text-white font-semibold'
                            : 'border-[#EBCBD6] bg-[#FFFDFD] text-[#23191E] hover:border-[#B9375E]'
                      }" ${free === 0 ? 'disabled' : ''}>
                        <div>${String(h).padStart(2, '0')}:00</div>
                        <div class="text-[10px] ${free === 0 ? 'font-bold text-rose-700' : 'opacity-85'}">${free === 0 ? 'เต็ม' : `ว่าง ${free}`}</div>
                      </button>
                    `;
                  }).join('')}
                </div>

                <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1 text-xs">
                  <div class="rounded-xl border border-emerald-200 bg-emerald-50/70 px-3.5 py-2.5 space-y-0.5">
                    <p class="font-semibold text-emerald-800">เวลาที่กล้องว่าง (${escapeHtml(this.dateKey)})</p>
                    <p class="text-emerald-900 tabular-nums">${escapeHtml(daySchedule.freeRangesLabel)}</p>
                  </div>
                  <div class="rounded-xl border border-rose-200 bg-rose-50/70 px-3.5 py-2.5 space-y-0.5">
                    <p class="font-semibold text-rose-800">คิวที่ลูกค้าจองไปแล้ว (เต็ม)</p>
                    <p class="text-rose-900 tabular-nums">${escapeHtml(daySchedule.bookedRangesLabel)}</p>
                  </div>
                </div>
              </div>
            </div>

            <!-- Right Add-ons, Handoff, Discounts & Live Price Card -->
            <div class="lg:col-span-5 rounded-2xl border border-[#EBCBD6] bg-[#FFF8FA] p-5 space-y-4 text-xs">
              <div class="space-y-3">
                <div>
                  ${(() => {
                    const maxExtraBat = Math.max(0, Math.min(4, selectedCam.batteriesAvailable - 1));
                    const safeBat = Math.min(this.extraBatteries, maxExtraBat);
                    return `
                      <label class="block text-[#6E5660] mb-1.5">แบตเตอรี่เสริม (+฿50/ก้อน · เสริมได้สูงสุด ${maxExtraBat} ก้อน)</label>
                      <select id="booking-extra-bat" class="w-full rounded-xl border border-[#DFB9C7] bg-white px-3.5 py-2.5 text-sm text-[#23191E] tabular-nums">
                        ${[0, 1, 2, 3, 4]
                          .map((b) => {
                            const disabledOpt = b > maxExtraBat;
                            return `<option value="${b}" ${safeBat === b ? 'selected' : ''} ${disabledOpt ? 'disabled' : ''}>${
                              b === 0
                                ? 'ไม่รับเพิ่ม (มีแบตมาตรฐานให้ 1 ก้อน)'
                                : disabledOpt
                                  ? `+${b} ก้อน (แบตสำรองไม่พอ)`
                                  : `+${b} ก้อน (+${formatTHB(b * 50)})`
                            }</option>`;
                          })
                          .join('')}
                      </select>
                    `;
                  })()}
                </div>

                <!-- Reflex Add-on & Over-2-Days Bonus Gift -->
                <div class="space-y-2">
                  <label class="flex items-center gap-3 rounded-xl border ${
                    pricing.effectiveRentReflex
                      ? 'border-[#B9375E] bg-white ring-1 ring-[#B9375E]/25'
                      : 'border-[#DFB9C7] bg-white'
                  } p-3 ${pricing.over2DaysBonus ? 'cursor-default' : 'cursor-pointer hover:border-[#B9375E]'} transition-colors">
                    <input id="booking-rent-reflex" type="checkbox" ${pricing.effectiveRentReflex ? 'checked' : ''} ${pricing.over2DaysBonus ? 'disabled' : ''} class="accent-[#B9375E] shrink-0" />
                    <div class="h-14 w-14 rounded-lg border border-[#EBCBD6] bg-[#FFF8FA] overflow-hidden shrink-0">
                      <img src="${escapeHtml(this.getReflexDisplayImage(settings))}" alt="Reflex รีเฟลกซ์สะท้อนแสง" referrerPolicy="no-referrer" class="h-full w-full object-cover" />
                    </div>
                    <div class="min-w-0 flex-1">
                      <div class="flex flex-wrap items-center justify-between gap-1">
                        <span class="font-semibold text-[#23191E]">
                          ${pricing.over2DaysBonus ? 'เช่า Reflex (รีเฟลกซ์) ฟรี! (คืนพร้อมกล้อง)' : 'เช่า Reflex (รีเฟลกซ์) เพิ่ม'}
                        </span>
                        <span class="font-semibold tabular-nums ${
                          this.rentalType === 'daily' && this.durationCount >= 2
                            ? 'text-emerald-700'
                            : 'text-[#B9375E]'
                        }">
                          ${
                            this.rentalType === 'hourly'
                              ? '+฿30 (เหมาทั้งช่วงรายชม.)'
                              : pricing.over2DaysBonus
                                ? 'เช่าฟรี ฿0 (คืนพร้อมกล้อง)'
                                : this.durationCount >= 2
                                  ? 'เช่าฟรี ฿0 (2 วันขึ้นไป)'
                                  : '+฿49 (1 วัน)'
                          }
                        </span>
                      </div>
                      <p class="text-[11px] text-[#6E5660] mt-0.5">รายชม. เหมา ฿30 · รายวัน 2 วัน+ เช่าฟรี · เกิน 2 วัน แถมพวงกุญแจสุ่มฟรี!</p>
                    </div>
                  </label>
                  ${
                    pricing.freeKeychainGift
                      ? `<div class="rounded-xl border border-emerald-300 bg-emerald-50 px-3.5 py-2.5 text-[11px] font-semibold text-emerald-900 flex items-center justify-between gap-2">
                          <span>โปรเช่าเกิน 2 วัน: เช่ารีเฟลกซ์ฟรี (คืนพร้อมกล้อง) + แถมพวงกุญแจแบบสุ่ม 1 ชิ้น</span>
                          <span class="text-emerald-700 shrink-0">ฟรี ฿0</span>
                        </div>`
                      : ''
                  }
                </div>

                <div>
                  <label class="block text-[#6E5660] mb-1.5">ใช้แต้มส่วนลด (มี ${loyalty?.points ?? 0} แต้ม · 1 แต้ม = ${formatTHB(pricing.pointValue)})</label>
                  <select id="booking-redeem-points-select" ${(loyalty?.points ?? 0) < 1 || pricing.activeFreeSixth || pricing.maxUsablePoints === 0 ? 'disabled' : ''} class="w-full min-h-[44px] rounded-xl border border-[#DFB9C7] bg-white px-3.5 py-2.5 text-base sm:text-sm text-[#23191E] tabular-nums disabled:opacity-50">
                    <option value="0" ${this.pointsToRedeem === 0 ? 'selected' : ''}>ไม่ใช้แต้ม</option>
                    ${Array.from({ length: pricing.maxUsablePoints }, (_, idx) => idx + 1)
                      .map((pts) => {
                        const afterPromo = Math.max(0, pricing.subtotal - pricing.promoDiscount);
                        const disc = Math.min(afterPromo, pts * pricing.pointValue);
                        return `<option value="${pts}" ${this.pointsToRedeem === pts ? 'selected' : ''}>ใช้ ${pts} แต้ม (-${formatTHB(disc)})</option>`;
                      })
                      .join('')}
                  </select>
                </div>

                <div class="rounded-xl border border-[#EBCBD6] bg-white p-3 space-y-2">
                  <p class="text-[11px] font-medium text-[#23191E]">มีแต้มสะสมอยู่แล้ว? เช็กแต้มด้วยเบอร์โทร</p>
                  <div class="flex flex-wrap gap-1.5">
                    <input id="step2-quick-phone-input" type="tel" value="${escapeHtml(this.loyaltyPhoneInput || effectivePhone)}" placeholder="กรอกเบอร์โทรเพื่อเช็กแต้ม / แสตมป์" class="flex-1 min-w-[140px] min-h-[44px] rounded-lg border border-[#DFB9C7] bg-[#FFFDFD] px-2.5 py-2 text-base sm:text-xs text-[#23191E] tabular-nums" />
                    <button id="step2-quick-phone-btn" type="button" ${this.isCheckingLoyalty ? 'disabled' : ''} class="min-h-[44px] rounded-lg bg-[#23191E] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[#B9375E] disabled:opacity-50 whitespace-nowrap">${this.isCheckingLoyalty ? 'กำลังเช็ก...' : 'เช็กแต้ม'}</button>
                  </div>
                  ${
                    loyalty
                      ? `<p class="text-[11px] font-semibold ${loyalty.found ? 'text-emerald-700' : 'text-[#6E5660]'} tabular-nums">
                          ${loyalty.found ? `พบสิทธิ์สมาชิก: มี ${loyalty.points} แต้ม · ${loyalty.stamps}/${pricing.stampsTarget} แสตมป์ (${escapeHtml(loyalty.tier)})` : 'ยังไม่พบแต้มสะสม (เช่า 1 วัน+ รับ +1 แต้มทันทีหลังจบงาน)'}
                        </p>`
                      : ''
                  }
                </div>

                ${
                  pricing.eligibleFreeSixth
                    ? `<label class="flex items-center gap-2.5 rounded-xl border border-emerald-300 bg-emerald-50 p-3 text-emerald-900 cursor-pointer">
                        <input id="booking-free-sixth" type="checkbox" ${this.useFreeSixth ? 'checked' : ''} class="accent-[#B9375E]" />
                        <span>สะสมครบ ${pricing.stampsTarget} แสตมป์แล้ว! ใช้สิทธิ์เช่าฟรีครั้งที่ ${pricing.stampsTarget + 1} (ค่าเช่า ฿0)</span>
                      </label>`
                    : ''
                }

                <div class="rounded-xl border border-[#EBCBD6] bg-white p-3 space-y-2">
                  <div class="flex flex-wrap items-center justify-between gap-1">
                    <span class="font-medium text-[#23191E]">โค้ดส่วนลด (ต้องขอโค้ดจากทางร้าน)</span>
                    <span class="text-[11px] text-[#9E2B4D]">ไม่มีลดอัตโนมัติ</span>
                  </div>
                  <div class="flex flex-wrap gap-2">
                    <input id="booking-promo-input" type="text" value="${escapeHtml(this.promoInput)}" ${pricing.activeFreeSixth ? 'disabled' : ''} placeholder="กรอกโค้ดส่วนลดที่ได้รับจากทางร้าน" class="flex-1 min-w-[140px] min-h-[44px] rounded-xl border border-[#DFB9C7] bg-[#FFFDFD] px-3 py-2 text-base sm:text-sm text-[#23191E] uppercase" />
                    <button id="booking-apply-promo-btn" type="button" ${pricing.activeFreeSixth || this.isApplyingPromo ? 'disabled' : ''} class="min-h-[44px] rounded-xl bg-[#B9375E] px-4 py-2 font-semibold text-white hover:bg-[#9E2B4D] disabled:opacity-40">${this.isApplyingPromo ? 'ตรวจ...' : 'ใช้โค้ด'}</button>
                    ${
                      this.appliedPromo
                        ? `<button id="booking-clear-promo-btn" type="button" class="min-h-[44px] rounded-xl border border-[#DFB9C7] px-3 py-2 text-[#6E5660] hover:text-[#23191E]">ล้าง</button>`
                        : ''
                    }
                  </div>
                  <a href="${lineUrl}" target="_blank" rel="noopener noreferrer" class="inline-block text-[11px] text-[#9E2B4D] hover:underline">
                    ทักขอโค้ดส่วนลดจากทางร้านทาง LINE ${escapeHtml(settings.lineId)} →
                  </a>
                </div>

                <div class="rounded-xl border border-[#EBCBD6] bg-white p-3 space-y-2">
                  <div class="flex flex-wrap items-center justify-between gap-2">
                    <span class="font-medium text-[#23191E]">วิธีรับ-ส่งกล้อง</span>
                    <a href="${escapeHtml(mapUrl)}" target="_blank" rel="noopener noreferrer" class="text-[11px] font-semibold text-[#B9375E] underline underline-offset-2 hover:text-[#23191E]">
                      ดูแผนที่รับกล้องเองฟรี (Maps) ↗
                    </a>
                  </div>
                  <div class="grid grid-cols-1 gap-1.5">
                    <button type="button" data-choose-booking-handoff="grab" class="flex items-center justify-between rounded-xl border px-3 py-2 text-left text-xs transition-colors ${
                      this.handoffMethod === 'grab'
                        ? 'border-[#B9375E] bg-[#FFF5F8] font-semibold text-[#23191E]'
                        : 'border-[#EBCBD6] bg-[#FFFDFD] text-[#5A444E] hover:border-[#B9375E]'
                    }">
                      <span>เรียก Grab (โคราช · จ่ายค่าส่งกับไรเดอร์)</span>
                      <span class="tabular-nums text-[#6E5660]">ปลายทาง</span>
                    </button>
                    <button type="button" data-choose-booking-handoff="pickup" class="flex items-center justify-between rounded-xl border px-3 py-2 text-left text-xs transition-colors ${
                      this.handoffMethod === 'pickup'
                        ? 'border-[#B9375E] bg-[#FFF5F8] font-semibold text-[#23191E]'
                        : 'border-[#EBCBD6] bg-[#FFFDFD] text-[#5A444E] hover:border-[#B9375E]'
                    }">
                      <span>มารับกล้องเอง (โคราช · ดูหมุด Maps)</span>
                      <span class="tabular-nums font-semibold text-emerald-700">ฟรี</span>
                    </button>
                    <button type="button" data-choose-booking-handoff="shipping" class="flex items-center justify-between rounded-xl border px-3 py-2 text-left text-xs transition-colors ${
                      this.handoffMethod === 'shipping'
                        ? 'border-[#B9375E] bg-[#FFF5F8] font-semibold text-[#23191E]'
                        : 'border-[#EBCBD6] bg-[#FFFDFD] text-[#5A444E] hover:border-[#B9375E]'
                    }">
                      <span>ส่งขนส่งต่างจังหวัด (ส่งล่วงหน้า 1 วัน)</span>
                      <span class="tabular-nums font-semibold text-[#B9375E]">
                        +${formatTHB(pricing.provincialShippingFee)}
                      </span>
                    </button>
                  </div>
                </div>
              </div>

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
                ${selectedCamClosed ? 'รุ่นนี้ปิดรับคิวชั่วคราว' : step1Unavailable ? 'คิวเต็ม (เปลี่ยนวัน/เวลา/รุ่นกล้อง)' : 'ถัดไป: กรอกข้อมูล & ออกตั๋ว →'}
              </button>
            </div>
          </div>
        </div>
      `;
    }

    // Step 2: Dedicated Customer Info & Camera Pickup / Handoff Page
    if (this.bookingStep === 2) {
      return `
        <form id="customer-booking-form" novalidate class="space-y-6">
          <div class="flex flex-wrap items-center justify-between gap-3 border-b border-[#F2DCE4] pb-4">
            <div class="flex items-center gap-3">
              ${
                getCameraDisplayImage(selectedCam)
                  ? `<img src="${escapeHtml(getCameraDisplayImage(selectedCam))}" alt="${escapeHtml(selectedCam.name)}" referrerPolicy="no-referrer" class="h-14 w-[82px] rounded-xl object-contain border border-[#EBCBD6] bg-[#FAF2F5] shrink-0" />`
                  : `<div class="h-14 w-[82px] rounded-xl border border-[#EBCBD6] overflow-hidden shrink-0">${renderCameraImageOrBlank(selectedCam, { hint: 'รอรูป' })}</div>`
              }
              <div>
                <h3 class="font-display text-lg sm:text-xl font-semibold text-[#23191E]">2. ข้อมูลผู้เช่า &amp; วิธีรับกล้อง</h3>
                <p class="text-xs text-[#6E5660] mt-0.5">${escapeHtml(selectedCam.name)} · ${this.durationCount} ${this.rentalType === 'hourly' ? 'ชม.' : 'วัน'} · กรอกให้ครบแล้วไปหน้ายืนยันบิลต่อ</p>
              </div>
            </div>
            <button type="button" data-go-step="1" class="rounded-full border border-[#DFB9C7] bg-white px-4 py-2 text-xs font-semibold text-[#9E2B4D] hover:border-[#B9375E]">
              ‹ แก้ไขรุ่น &amp; วันเวลา
            </button>
          </div>

          <!-- Pickup & Return Schedule Reminder Banner -->
          <div class="rounded-2xl border border-[#DFB9C7] bg-[#FFF5F8] overflow-hidden">
            <div class="grid grid-cols-1 sm:grid-cols-2 divide-y sm:divide-y-0 sm:divide-x divide-[#EBCBD6]">
              <div class="px-5 py-3.5 space-y-0.5">
                <p class="text-xs font-semibold text-[#9E2B4D]">รับกล้อง (${escapeHtml(selectedCam.name)} · ${this.durationCount} ${this.rentalType === 'hourly' ? 'ชม.' : 'วัน'})</p>
                <p class="font-display text-lg sm:text-xl font-bold text-[#23191E]">${escapeHtml(pickupDateInfo.fullText)} <span class="text-[#B9375E] font-extrabold tabular-nums">· ${escapeHtml(startHourText)} น.</span></p>
              </div>
              <div class="px-5 py-3.5 space-y-0.5">
                <p class="text-xs font-semibold text-[#9E2B4D]">กำหนดคืนกล้อง</p>
                <p class="font-display text-lg sm:text-xl font-bold text-[#23191E]">${escapeHtml(returnDateInfo.fullText)} <span class="text-[#B9375E] font-extrabold tabular-nums">· ${escapeHtml(pricing.returnHourLabel)} น.</span></p>
              </div>
            </div>
            ${
              this.handoffMethod === 'shipping'
                ? `<div class="border-t border-[#EBCBD6] bg-white/85 px-5 py-2.5 text-xs font-medium text-[#9E2B4D] tabular-nums space-y-1">
                    <p>ไทม์ไลน์ส่งต่างจังหวัด (+${formatTHB(pricing.shippingFee)}): ร้านส่งให้ <strong>${escapeHtml(formatThaiBookingDate(pricing.shippingTransit.shipOutDateKey).compactText)}</strong> (ถึง <strong>${escapeHtml(formatThaiBookingDate(pricing.shippingTransit.receiveDateKey).compactText)}</strong>) · ส่งคืน <strong>${escapeHtml(formatThaiBookingDate(pricing.shippingTransit.returnShipDateKey).compactText)}</strong> (ของถึงร้าน <strong>${escapeHtml(formatThaiBookingDate(pricing.shippingTransit.storeArriveDateKey).compactText)}</strong>)</p>
                    <p class="font-semibold text-[#B9375E]">⚠️ ${escapeHtml(PROVINCIAL_RETURN_CUTOFF_RULE)}</p>
                  </div>`
                : ''
            }
          </div>

          <div class="mx-auto max-w-3xl space-y-5">
            <!-- Section A: Handoff / Pickup Method -->
            <div class="rounded-2xl border border-[#EBCBD6] bg-[#FFF8FA] p-4 sm:p-5 space-y-3">
              <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span class="font-display text-base font-bold text-[#23191E]">เลือกวิธีรับ-ส่งกล้อง</span>
                <span class="font-semibold text-[#9E2B4D] tabular-nums">
                  ${
                    this.handoffMethod === 'shipping'
                      ? `ต่างจังหวัด: ค่าส่ง +${formatTHB(pricing.provincialShippingFee)}`
                      : this.handoffMethod === 'pickup'
                        ? 'มารับเองฟรีที่ร้าน'
                        : 'โคราช: เรียก Grab มารับ-ส่ง'
                  }
                </span>
              </div>
              <div class="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs">
                <button type="button" data-choose-booking-handoff="grab" class="rounded-xl border px-3.5 py-3 text-left transition-colors ${
                  this.handoffMethod === 'grab'
                    ? 'border-[#B9375E] bg-white font-semibold text-[#23191E] ring-2 ring-[#B9375E]/25'
                    : 'border-[#DFB9C7] bg-white/80 text-[#5A444E] hover:border-[#B9375E]'
                }">
                  <div class="text-sm font-semibold">เรียก Grab (โคราช)</div>
                  <div class="text-[11px] text-[#6E5660] mt-0.5">จ่ายค่าส่งกับไรเดอร์</div>
                </button>
                <button type="button" data-choose-booking-handoff="pickup" class="rounded-xl border px-3.5 py-3 text-left transition-colors ${
                  this.handoffMethod === 'pickup'
                    ? 'border-[#B9375E] bg-white font-semibold text-[#23191E] ring-2 ring-[#B9375E]/25'
                    : 'border-[#DFB9C7] bg-white/80 text-[#5A444E] hover:border-[#B9375E]'
                }">
                  <div class="text-sm font-semibold">มารับเอง (โคราช)</div>
                  <div class="text-[11px] text-emerald-700 mt-0.5">ฟรีค่าส่ง · มีแผนที่</div>
                </button>
                <button type="button" data-choose-booking-handoff="shipping" class="rounded-xl border px-3.5 py-3 text-left transition-colors ${
                  this.handoffMethod === 'shipping'
                    ? 'border-[#B9375E] bg-white font-semibold text-[#23191E] ring-2 ring-[#B9375E]/25'
                    : 'border-[#DFB9C7] bg-white/80 text-[#5A444E] hover:border-[#B9375E]'
                }">
                  <div class="text-sm font-semibold">ส่งขนส่งต่างจังหวัด</div>
                  <div class="text-[11px] font-semibold text-[#B9375E] tabular-nums mt-0.5">
                    +${formatTHB(pricing.provincialShippingFee)} (ส่งก่อน 1 วัน)
                  </div>
                </button>
              </div>
              <div class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#F2DCE4] bg-white px-3.5 py-2.5 text-xs">
                <span class="text-[#5A444E]">รับกล้องเองฟรี: <strong class="text-[#23191E]">บ้านเลขที่ 90/1</strong> ตรงข้ามร้านเคบับ</span>
                <div class="flex flex-wrap items-center gap-3">
                  <button type="button" data-open-pickup-map="1" class="font-semibold text-[#9E2B4D] underline underline-offset-2 hover:text-[#23191E] whitespace-nowrap">
                    ดูรูปแผนที่บ้าน 90/1
                  </button>
                  <a href="${escapeHtml(mapUrl)}" target="_blank" rel="noopener noreferrer" class="font-semibold text-[#B9375E] underline underline-offset-2 hover:text-[#23191E] whitespace-nowrap">
                    Google Maps ↗
                  </a>
                </div>
              </div>
            </div>

            <!-- Section B: Customer Details -->
            <div class="rounded-2xl border border-[#EBCBD6] bg-white p-4 sm:p-5 space-y-4">
              <p class="font-display text-base font-bold text-[#23191E]">ข้อมูลผู้เช่า</p>
              <div class="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div>
                  <label class="block text-xs text-[#6E5660] mb-1">${this.handoffMethod === 'shipping' ? 'ชื่อ-นามสกุลผู้รับ *' : 'ชื่อ-นามสกุล (ตรงบัตร) *'}</label>
                  <input type="text" name="customerName" required value="${escapeHtml(effectiveName)}" placeholder="เช่น นภัสสร ใจดี" class="w-full min-h-[44px] rounded-xl border border-[#DFB9C7] bg-[#FFFDFD] px-3.5 py-2.5 text-base sm:text-sm text-[#23191E]" />
                </div>
                <div>
                  <div class="flex items-center justify-between gap-2 mb-1">
                    <label class="block text-xs text-[#6E5660]">เบอร์โทรติดต่อ *</label>
                    <button type="button" id="step3-quick-phone-btn" class="text-[11px] font-semibold text-[#B9375E] underline underline-offset-2 hover:text-[#23191E]">เช็กแต้ม</button>
                  </div>
                  <input type="tel" name="phone" required minlength="8" maxlength="20" value="${escapeHtml(effectivePhone)}" placeholder="08x-xxx-xxxx" class="w-full min-h-[44px] rounded-xl border border-[#DFB9C7] bg-[#FFFDFD] px-3.5 py-2.5 text-base sm:text-sm text-[#23191E] tabular-nums" />
                </div>
                <div>
                  <label class="block text-xs text-[#9E2B4D] font-semibold mb-1">เบอร์ผู้ปกครอง 1 เบอร์ *</label>
                  <input type="tel" name="guardianPhone" required minlength="8" maxlength="20" value="${escapeHtml(this.guardianPhone)}" placeholder="เบอร์ผู้ปกครอง 08x-xxx-xxxx" class="w-full min-h-[44px] rounded-xl border border-[#B9375E]/50 bg-[#FFFDFD] px-3.5 py-2.5 text-base sm:text-sm text-[#23191E] tabular-nums" />
                </div>
              </div>

              <div>
                <label class="block text-xs text-[#6E5660] mb-1">${
                  this.handoffMethod === 'shipping'
                    ? 'ที่อยู่จัดส่งพัสดุต่างจังหวัด (บ้านเลขที่ / ซอย / ถนน / ตำบล / อำเภอ / จังหวัด / รหัสไปรษณีย์) *'
                    : this.handoffMethod === 'pickup'
                      ? 'หมายเหตุ / จุดนัดรับกล้องเอง (โคราช — เว้นว่างได้)'
                      : 'จุดรับ-ส่ง Grab / ที่อยู่ปัจจุบัน (โคราช) *'
                }</label>
                <textarea name="customerAddress" ${this.handoffMethod === 'pickup' ? '' : 'required'} minlength="${this.handoffMethod === 'shipping' ? '10' : this.handoffMethod === 'pickup' ? '0' : '2'}" maxlength="300" rows="${this.handoffMethod === 'shipping' ? '3' : '2'}" placeholder="${
                  this.handoffMethod === 'shipping'
                    ? 'เช่น 99/12 ถ.นิมมานเหมินท์ ต.สุเทพ อ.เมือง จ.เชียงใหม่ 50200 (ระบุจังหวัดและรหัสไปรษณีย์ให้ครบถ้วน)'
                    : this.handoffMethod === 'pickup'
                      ? 'มารับเองที่บ้านเลขที่ 90/1 ตรงข้ามร้านเคบับ (กรอกเวลาหรือหมายเหตุเพิ่มเติมได้ หรือเว้นว่างไว้เลย)'
                      : 'บ้านเลขที่ / หอพัก / คอนโด / จุดปักหมุด Grab ในตัวเมืองโคราช...'
                }" class="w-full rounded-xl border border-[#DFB9C7] bg-[#FFFDFD] px-3.5 py-2.5 text-base sm:text-sm text-[#23191E]">${escapeHtml(this.customerAddress)}</textarea>
              </div>

              <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <input type="hidden" name="socialPlatform" value="IG" />
                <div>
                  <label class="block text-xs text-[#9E2B4D] font-semibold mb-1">ชื่อบัญชี / ลิงก์ Instagram (IG) *</label>
                  <input type="text" name="socialHandle" required value="${escapeHtml(this.socialHandle)}" placeholder="เช่น @your_ig หรือ instagram.com/..." class="w-full min-h-[44px] rounded-xl border border-[#DFB9C7] bg-[#FFFDFD] px-3.5 py-2.5 text-base sm:text-sm text-[#23191E]" />
                </div>
                <div>
                  <label class="block text-xs text-[#9E2B4D] font-semibold mb-1">ชื่อบัญชี / ลิงก์ Facebook *</label>
                  <input type="text" name="facebookHandle" required value="${escapeHtml(this.facebookHandle)}" placeholder="เช่น ชื่อเฟซบุ๊ก หรือ facebook.com/..." class="w-full min-h-[44px] rounded-xl border border-[#DFB9C7] bg-[#FFFDFD] px-3.5 py-2.5 text-base sm:text-sm text-[#23191E]" />
                </div>
              </div>
            </div>

            ${
              pricing.remainingUnitsForRange === 0 || selectedCamLocked
                ? `<div id="step2-shipping-conflict-alert" role="alert" class="rounded-2xl border-2 border-rose-400 bg-rose-50 px-4 py-3 text-xs font-semibold text-rose-900 space-y-1">
                    <p>⚠️ ช่วงวันรับ-คืนที่เลือกซ้อนกับคิวอื่น${
                      this.handoffMethod === 'shipping'
                        ? ' (ส่งขนส่งต่างจังหวัดต้องเผื่อวันส่งก่อน 1 วันและวันส่งคืนกลับถึงร้าน +1 วัน)'
                        : ''
                    }</p>
                    <p class="font-medium">กรุณากด “ย้อนกลับเลือกวัน/เวลา” หรือเปลี่ยนวิธีรับกล้องเป็นเรียก Grab / มารับเองค่ะ</p>
                  </div>`
                : ''
            }

            ${
              this.step2SubmitError
                ? `<div id="step2-submit-alert" role="alert" class="rounded-2xl border-2 border-rose-400 bg-rose-50 px-4 py-3 text-xs font-semibold text-rose-900">
                    ⚠️ ${escapeHtml(this.step2SubmitError)}
                  </div>`
                : ''
            }

            <div class="flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-between gap-3">
              <button type="button" data-go-step="1" class="min-h-[48px] rounded-full border border-[#DFB9C7] bg-white px-6 py-3 text-sm font-semibold text-[#5A444E] hover:border-[#B9375E] touch-manipulation">
                ‹ ย้อนกลับเลือกวัน/เวลา
              </button>
              <button type="button" data-go-step="3" ${pricing.remainingUnitsForRange === 0 || selectedCamLocked ? 'disabled' : ''} class="min-h-[50px] flex-1 sm:flex-initial rounded-full bg-[#B9375E] px-8 py-3.5 text-sm font-semibold text-white hover:bg-[#9E2B4D] disabled:opacity-45 disabled:cursor-not-allowed shadow-sm touch-manipulation cursor-pointer">
                ถัดไป: ยืนยันบิล &amp; แนบสลิป →
              </button>
            </div>
          </div>
        </form>
      `;
    }

    // Step 3: Dedicated Bill Confirmation, Documents & Scan-to-Pay Page
    return `
      <form id="customer-booking-form" novalidate class="space-y-6">
        <div class="flex flex-wrap items-center justify-between gap-3 border-b border-[#F2DCE4] pb-4">
          <div class="flex items-center gap-3">
            ${
              getCameraDisplayImage(selectedCam)
                ? `<img src="${escapeHtml(getCameraDisplayImage(selectedCam))}" alt="${escapeHtml(selectedCam.name)}" referrerPolicy="no-referrer" class="h-14 w-[82px] rounded-xl object-contain border border-[#EBCBD6] bg-[#FAF2F5] shrink-0" />`
                : `<div class="h-14 w-[82px] rounded-xl border border-[#EBCBD6] overflow-hidden shrink-0">${renderCameraImageOrBlank(selectedCam, { hint: 'รอรูป' })}</div>`
            }
            <div>
              <h3 class="font-display text-lg sm:text-xl font-semibold text-[#23191E]">3. ยืนยันบิล · แนบสลิป &amp; ออกตั๋ว</h3>
              <p class="text-xs text-[#6E5660] mt-0.5">${escapeHtml(selectedCam.name)} · ${escapeHtml(getHandoffLabel(this.handoffMethod))} · ยอดรวม <strong class="text-[#B9375E] tabular-nums">${formatTHB(pricing.totalPrice)}</strong></p>
            </div>
          </div>
          <button type="button" data-go-step="2" class="rounded-full border border-[#DFB9C7] bg-white px-4 py-2 text-xs font-semibold text-[#9E2B4D] hover:border-[#B9375E]">
            ‹ แก้ไขข้อมูล / วิธีรับกล้อง
          </button>
        </div>

        <!-- Compact Summary of Selected Info (separate from Bill form so it stays clean) -->
        <div class="rounded-2xl border border-[#EBCBD6] bg-[#FFF8FA] px-4 py-3 text-xs grid grid-cols-1 sm:grid-cols-3 gap-2">
          <div>
            <span class="text-[#8B6F7A]">ผู้เช่า:</span>
            <strong class="text-[#23191E] ml-1">${escapeHtml(effectiveName || '-')}</strong>
            <span class="text-[#6E5660] tabular-nums block">${escapeHtml(effectivePhone || '-')}</span>
          </div>
          <div>
            <span class="text-[#8B6F7A]">รับ–คืน:</span>
            <strong class="text-[#23191E] ml-1 tabular-nums">${escapeHtml(pickupDateInfo.compactText)} ${escapeHtml(startHourText)}</strong>
            <span class="text-[#6E5660] tabular-nums block">คืน ${escapeHtml(returnDateInfo.compactText)} ${escapeHtml(pricing.returnHourLabel)} น.</span>
          </div>
          <div class="flex items-start justify-between gap-2">
            <div>
              <span class="text-[#8B6F7A]">วิธีรับกล้อง:</span>
              <strong class="text-[#9E2B4D] block">${escapeHtml(getHandoffLabel(this.handoffMethod))}</strong>
            </div>
            <button type="button" data-go-step="2" class="text-[11px] font-semibold text-[#B9375E] underline underline-offset-2 shrink-0">เปลี่ยน</button>
          </div>
        </div>

        <div class="rounded-2xl border border-amber-300 bg-amber-50 px-4 py-3 text-xs text-amber-950 flex flex-wrap items-center justify-between gap-2.5">
          <span class="leading-relaxed">
            <strong>สำคัญก่อนส่งเอกสาร:</strong> เพื่อไม่ให้ลงคิวไม่ติด กรุณาเปิดหน้าเว็บด้วย <strong>Safari (iPhone)</strong> หรือ <strong>Chrome (Android)</strong> — หลีกเลี่ยงการส่งเอกสารผ่านในแอป IG / LINE / Facebook / TikTok ค่ะ
          </span>
          ${this.renderBrowserBannerActions(true)}
        </div>

        <div class="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          <!-- Left: Liability Gate + Document Uploads + Rules & Checkboxes -->
          <div class="lg:col-span-7 space-y-4">
            <!-- Mandatory Damage Liability Gate -->
            <div id="damage-liability-gate-box" class="rounded-2xl border-2 ${this.damageLiabilityAccepted ? 'border-emerald-300 bg-emerald-50/50' : 'border-[#B9375E]/45 bg-[#FFF5F8]'} p-4 space-y-2.5 text-xs transition-all">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <p class="font-display text-sm font-bold text-[#9E2B4D]">ข้อตกลงความรับผิดชอบกล้องเสียหาย &amp; เช็กสภาพกล้อง</p>
                <span class="font-semibold ${this.damageLiabilityAccepted ? 'text-emerald-700' : 'text-[#B9375E]'}">
                  ${this.damageLiabilityAccepted ? 'ยืนยันแล้ว · เปิดช่องส่งเอกสารด้านล่าง ✓' : 'กรุณาติ๊กช่องด้านล่างก่อนส่งเอกสาร'}
                </span>
              </div>
              <ul class="space-y-1 text-[#4A353F] leading-relaxed">
                <li>• <strong class="text-[#23191E]">หากกล้องหรืออุปกรณ์เสียหาย ลูกค้าต้องรับผิดชอบชดใช้ค่าเสียหายทุกกรณี</strong></li>
                <li>• <strong class="text-[#23191E]">เช็กสภาพกล้องก่อนใช้และหลังใช้ (ก่อนส่ง–หลังส่ง) ตลอดทุกคิว</strong></li>
              </ul>
              <label class="flex items-start gap-3 cursor-pointer rounded-xl border ${this.damageLiabilityAccepted ? 'border-emerald-300 bg-white' : 'border-[#DFB9C7] bg-white'} p-3.5 touch-manipulation">
                <input type="checkbox" name="damageLiabilityAccepted" ${this.damageLiabilityAccepted ? 'checked' : ''} required class="mt-0.5 h-5 w-5 shrink-0 accent-[#B9375E]" />
                <span class="font-semibold text-[#23191E] leading-relaxed">
                  ฉันรับทราบและ<span class="text-[#B9375E]">ยินยอมชดใช้ค่าเสียหายในการเช่าทุกกรณีหากกล้องเสียหาย</span> รวมถึงยินยอมเช็กสภาพกล้องก่อน–หลังใช้ *
                </span>
              </label>
            </div>

            <!-- Document Uploads (Returning Verified Customers Only Need Payment Slip) -->
            <div id="doc-uploads-section" class="space-y-2">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <p class="text-xs font-medium text-[#23191E]">
                  ${
                    this.isReusingSavedKyc()
                      ? 'ลูกค้าเก่าที่ยืนยันบัตรแล้ว · แนบเฉพาะสลิปโอนเงินได้เลยค่ะ'
                      : 'ถ่ายรูป / แนบเอกสารยืนยันตัวตน &amp; สลิปโอนเงิน (ครบทั้ง 3 รูป)'
                  }
                </p>
                ${
                  !this.damageLiabilityAccepted
                    ? `<span class="text-[11px] font-semibold text-[#B9375E]">ล็อกอยู่ · ติ๊กยอมรับด้านบนก่อนเพื่อส่งเอกสาร</span>`
                    : this.isReusingSavedKyc()
                      ? `<span class="text-[11px] font-semibold text-emerald-700">✓ ใช้รูปบัตรเดิมที่ร้านบันทึกไว้ได้ทันที</span>`
                      : `<span class="text-[11px] font-semibold text-emerald-700">ปลดล็อกแล้ว · แตะเพื่อแนบครบทั้ง 3 รูปได้เลย</span>`
                }
              </div>
              ${
                this.isReusingSavedKyc()
                  ? `<div class="rounded-xl border border-emerald-300 bg-emerald-50/80 px-3.5 py-2.5 text-xs text-emerald-900 flex flex-wrap items-center justify-between gap-2">
                      <span><strong>✓ พบประวัติยืนยันบัตรประชาชนแล้ว</strong> — ไม่ต้องส่งบัตรและรูปคู่บัตรซ้ำ แนบแค่สลิปโอนเงินช่องที่ 3 ได้เลยค่ะ</span>
                      <button type="button" data-override-kyc="1" class="text-[11px] font-semibold text-emerald-800 underline underline-offset-2 hover:text-[#23191E] whitespace-nowrap">อัปโหลดรูปบัตรใหม่</button>
                    </div>`
                  : this.phoneKycVerified && this.overrideSavedKyc
                    ? `<div class="rounded-xl border border-[#DFB9C7] bg-[#FFF8FA] px-3.5 py-2 text-[11px] text-[#5A444E] flex flex-wrap items-center justify-between gap-2">
                        <span>กำลังอัปโหลดรูปบัตรชุดใหม่เพื่อใช้กับคิวนี้</span>
                        <button type="button" data-reuse-kyc="1" class="font-semibold text-[#9E2B4D] underline underline-offset-2 hover:text-[#23191E] whitespace-nowrap">ใช้รูปบัตรเดิมที่มีในระบบแทน</button>
                      </div>`
                    : ''
              }
              <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
                ${
                  this.isReusingSavedKyc()
                    ? `<div class="flex flex-col items-center justify-center rounded-2xl border-2 border-emerald-300 bg-emerald-50/60 p-3 text-center">
                         <div class="h-20 flex flex-col items-center justify-center text-emerald-800 space-y-1">
                           <span class="text-lg font-bold">✓</span>
                           <span class="text-[11px] font-semibold leading-tight">1. บัตรประชาชน</span>
                           <span class="text-[10px] text-emerald-700">บันทึกไว้แล้ว ไม่ต้องส่งซ้ำ</span>
                         </div>
                       </div>
                       <div class="flex flex-col items-center justify-center rounded-2xl border-2 border-emerald-300 bg-emerald-50/60 p-3 text-center">
                         <div class="h-20 flex flex-col items-center justify-center text-emerald-800 space-y-1">
                           <span class="text-lg font-bold">✓</span>
                           <span class="text-[11px] font-semibold leading-tight">2. รูปคู่บัตรประชาชน</span>
                           <span class="text-[10px] text-emerald-700">บันทึกไว้แล้ว ไม่ต้องส่งซ้ำ</span>
                         </div>
                       </div>`
                    : `${this.renderUploadCard('idCard', '1. ถ่ายรูป / แนบบัตรประชาชน', this.idCardImage, !this.damageLiabilityAccepted)}
                       ${this.renderUploadCard('selfie', '2. ถ่ายรูปคู่บัตรประชาชน', this.selfieWithIdImage, !this.damageLiabilityAccepted)}`
                }
                ${this.renderUploadCard('slip', '3. แนบสลิปโอนเงิน', this.paymentSlipImage, !this.damageLiabilityAccepted)}
              </div>
            </div>

            <!-- Rules & Checkboxes -->
            <div class="rounded-xl border border-[#EBCBD6] bg-[#FFF8FA] p-4 space-y-2 text-xs">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <span class="font-semibold text-[#9E2B4D]">กฎในการเช่า (thebunny cammy)</span>
                <span class="text-[#B9375E] font-medium">ส่งช้าได้ไม่เกิน 30 นาที • ปรับ 100 บาท</span>
              </div>
              <ol class="list-decimal pl-4 space-y-1 text-[#4A353F] leading-relaxed">
                ${rules.map((r) => `<li>${escapeHtml(r)}</li>`).join('')}
              </ol>
            </div>

            <div id="bottom-agreements-section" class="rounded-2xl border border-[#EBCBD6] bg-white p-3.5 sm:p-4 space-y-3 text-xs text-[#4A353F]">
              <div class="flex flex-wrap items-center justify-between gap-2 pb-1 border-b border-[#F2DCE4]">
                <span class="font-semibold text-[#23191E]">ยืนยันข้อตกลงก่อนออกตั๋ว (4 ข้อ)</span>
                <button
                  type="button"
                  id="accept-all-bottom-btn"
                  class="rounded-full border border-[#B9375E]/50 bg-[#FFF5F8] px-3.5 py-1.5 text-[11px] font-semibold text-[#9E2B4D] hover:bg-[#B9375E] hover:text-white transition-colors touch-manipulation cursor-pointer"
                >
                  ${
                    this.socialVerifiedAccepted &&
                    this.lineContacted &&
                    this.rulesAccepted &&
                    this.pdpaConsentAccepted
                      ? '✓ ติ๊กครบทั้ง 4 ข้อแล้ว'
                      : 'ติ๊กยอมรับทั้ง 4 ข้อ'
                  }
                </button>
              </div>
              <label class="flex items-start gap-3 cursor-pointer touch-manipulation">
                <input type="checkbox" name="socialVerifiedAccepted" ${this.socialVerifiedAccepted ? 'checked' : ''} required class="mt-0.5 h-5 w-5 shrink-0 accent-[#B9375E]" />
                <span class="leading-relaxed">ยืนยันว่าชื่อบัญชี IG, Facebook และเบอร์ผู้ปกครอง 1 เบอร์ด้านบนเป็นข้อมูลจริงที่ตรวจสอบและติดต่อได้</span>
              </label>
              <label class="flex items-start gap-3 cursor-pointer touch-manipulation">
                <input type="checkbox" name="lineContacted" ${this.lineContacted ? 'checked' : ''} required class="mt-0.5 h-5 w-5 shrink-0 accent-[#B9375E]" />
                <span class="leading-relaxed">ฉันพร้อมส่งตั๋วจองให้ร้านทาง LINE <strong class="text-[#9E2B4D]">${escapeHtml(settings.lineId)}</strong> หลังยืนยันตั๋ว</span>
              </label>
              <label class="flex items-start gap-3 cursor-pointer touch-manipulation">
                <input type="checkbox" name="rulesAccepted" ${this.rulesAccepted ? 'checked' : ''} required class="mt-0.5 h-5 w-5 shrink-0 accent-[#B9375E]" />
                <span class="leading-relaxed">ฉันอ่านและยอมรับกฎในการเช่าของร้าน thebunny cammy ครบถ้วนแล้ว</span>
              </label>
              <label class="flex items-start gap-3 cursor-pointer rounded-xl border border-[#EBCBD6] bg-[#FFF8FA] p-2.5 touch-manipulation">
                <input type="checkbox" name="pdpaConsentAccepted" ${this.pdpaConsentAccepted ? 'checked' : ''} required class="mt-0.5 h-5 w-5 shrink-0 accent-[#B9375E]" />
                <span class="leading-relaxed"><strong class="text-[#23191E]">PDPA Consent:</strong> ยินยอมให้ร้านใช้และเก็บภาพถ่ายบัตรประชาชนไว้เฉพาะในระบบแอดมินที่ปลอดภัยเพื่อยืนยันตัวตนในการเช่ากล้อง (ครั้งถัดไปไม่ต้องส่งซ้ำ) และแจ้งขอลบได้ทุกเมื่อทาง LINE ร้าน</span>
              </label>
            </div>
          </div>

          <!-- Right: Scan-to-Pay Box + Compact Ticket Summary + Confirm Submit -->
          <div class="lg:col-span-5 space-y-4">
            ${this.renderScanPayCard(settings, pricing.totalPrice, pricing.depositFee)}

            <!-- Compact Inline Ticket Summary -->
            <div class="relative rounded-2xl border-2 border-dashed border-[#D8A7B8] bg-[#FFF8FA] p-4 space-y-2 text-xs">
              <p class="font-display text-sm font-bold text-[#23191E]">สรุปบิลก่อนยืนยัน</p>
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
                  ? `<div class="flex justify-between gap-2 ${pricing.reflexFee === 0 ? 'text-emerald-700' : 'text-[#5A444E]'}"><span>รีเฟลกซ์สะท้อนแสง</span><span class="tabular-nums">${pricing.reflexFee === 0 ? 'ฟรี ฿0' : `+${formatTHB(pricing.reflexFee)}`}</span></div>`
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
                <span>ค่ามัดจำกล้อง (คืนเมื่อส่งคืนครบ)</span>
                <span class="font-semibold tabular-nums">+${formatTHB(pricing.depositFee)}</span>
              </div>
              <div class="flex justify-between border-t border-[#EBCBD6] pt-2 font-semibold text-[#23191E]">
                <span>ยอดโอนชำระรวม</span>
                <span class="font-display text-xl text-[#B9375E] tabular-nums">${formatTHB(pricing.totalPrice)}</span>
              </div>
              <p class="text-[11px] text-[#6E5660]">
                * เมื่อกดยืนยัน ระบบจะแยกหน้า <strong>บิลตั๋วคิว</strong> · <strong>วิธีรับกล้อง</strong> · <strong>รูปกล้องจริง</strong> ให้อ่านง่ายไม่ปนกันค่ะ
              </p>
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

        <!-- Always-visible Stable Browser Notice -->
        <div class="border-b border-amber-300 bg-amber-50 text-amber-950">
          <div class="mx-auto flex max-w-[1320px] flex-wrap items-center justify-between gap-2 px-4 sm:px-6 py-2.5 text-xs">
            <p class="leading-snug">
              <strong>⚠️ แนะนำให้เปิดผ่าน Safari (iPhone) หรือ Chrome (Android) เท่านั้น</strong>
              — เพื่อความเสถียรในการแนบรูปและจองคิว หากเปิดผ่านในแอป IG / LINE / Facebook / TikTok อาจลงคิวไม่ได้ค่ะ
            </p>
            ${this.renderBrowserBannerActions(false)}
          </div>
        </div>

        <!-- Editorial Boutique Hero Section -->
        <section class="border-b border-[#EBCBD6] bg-gradient-to-b from-[#FFF9FB] to-[#FCF0F4]">
          <div class="mx-auto grid max-w-[1320px] grid-cols-1 lg:grid-cols-12 items-stretch gap-8 px-6 py-10 lg:py-14">
            <div class="lg:col-span-6 flex flex-col justify-center space-y-6">
              <div class="flex items-center gap-2 text-xs font-semibold tracking-wide text-[#9E2B4D]">
                ${this.renderBunnyCrestSvg()}
                <span>เช่ากล้องดิจิทัล โคราช · Grab · ส่งทั่วไทย</span>
              </div>

              <h1 class="font-display text-3xl sm:text-5xl font-bold tracking-tight text-[#23191E] leading-[1.18] text-balance max-w-xl">
                ถ่ายรูปสวยฟีล Y2K ผิวใสเปิดแฟลชฉ่ำ พร้อมใช้งานทันที
              </h1>

              <p class="text-sm sm:text-base text-[#5A444E] leading-relaxed max-w-xl">
                รวมกล้อง Canon ดิจิทัล ${cameras.length} รุ่นยอดนิยมที่สายคาเฟ่และคอนเทนต์เลือกใช้ จัดเซ็ตพร้อมเมมโมรีการ์ด แบตเตอรี่ และสายคล้อง — เช็กคิวว่างแบบเรียลไทม์แล้วออกตั๋วส่ง LINE ร้านได้เลย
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
                  <p class="mt-1 font-display text-base sm:text-lg font-bold text-[#B9375E] tabular-nums">฿100 / 3 ชม. · ฿270 / วัน</p>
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
              <div class="flex items-center justify-between px-5 pt-4 pb-1 text-xs text-[#6E5660]">
                <span class="font-semibold text-[#9E2B4D]">คอลเลกชันกล้องของทางร้าน (Real Stock)</span>
                <span class="tabular-nums">${cameras.length} รุ่นพร้อมให้บริการ</span>
              </div>
              <div class="flex-1 flex items-center justify-center px-4 py-3 bg-[#FAF2F5]">
                <div class="w-full aspect-[16/9] overflow-hidden rounded-2xl border border-[#EBCBD6] bg-[#FAF2F5] flex items-center justify-center">
                  <img src="${escapeHtml(this.getStoreGroupDisplayImage(settings))}" alt="กล้องรวมของร้าน thebunny cammy" referrerPolicy="no-referrer" class="w-full h-full object-contain" />
                </div>
              </div>
              <div class="bg-[#23191E] px-5 py-4 flex flex-wrap items-center justify-between gap-3">
                <div>
                  <p class="text-[11px] text-[#F9D5E2]">โทนฟิล์ม · แฟลชผิวเนียน · เช็กสภาพก่อนส่งทุกเครื่อง</p>
                  <p class="font-display text-sm sm:text-base font-semibold text-white">Canon IXY / IXUS / PowerShot — แยกครบทุกเครื่องพร้อมถ่าย</p>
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

          <!-- Storefront Rental Perks Strip -->
          <div class="border-t border-[#EBCBD6] bg-white/75">
            <div class="mx-auto max-w-[1320px] grid grid-cols-2 lg:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-[#F2DCE4] px-6 py-4 text-xs">
              <div class="py-2 sm:pr-4 space-y-0.5">
                <p class="font-semibold text-[#23191E]">1. อุปกรณ์ครบชุดพร้อมถ่าย</p>
                <p class="text-[#6E5660]">ให้พร้อมเมมโมรีการ์ด แบตสำรอง และสายคล้อง</p>
              </div>
              <div class="py-2 sm:px-4 space-y-0.5">
                <p class="font-semibold text-[#23191E]">2. เกิน 2 วัน สิทธิพิเศษจัดเต็ม</p>
                <p class="text-[#6E5660]">เช่ารีเฟลกซ์ฟรี (คืนพร้อมกล้อง) + แถมพวงกุญแจสุ่ม 1 ชิ้น</p>
              </div>
              <div class="py-2 sm:px-4 space-y-0.5">
                <p class="font-semibold text-[#23191E]">3. รับ-ส่งสะดวก 3 ช่องทาง</p>
                <p class="text-[#6E5660]">รับเองฟรีโคราช · Grab Express · ส่ง ตจว. (+฿85)</p>
              </div>
              <div class="py-2 sm:pl-4 space-y-0.5">
                <p class="font-semibold text-[#23191E]">4. เช็กกล้องก่อน–หลังใช้ (มัดจำ ฿100)</p>
                <p class="text-[#6E5660]">เช็กสภาพกล้องก่อนใช้–หลังใช้ และก่อนส่ง–หลังส่งตลอด คืนมัดจำครบเมื่อส่งคืน</p>
              </div>
            </div>
          </div>
        </section>

        <!-- Camera Catalog Section -->
        <section id="catalog" class="mx-auto max-w-[1320px] px-6 py-12 space-y-8">
          <div class="flex flex-wrap items-end justify-between gap-4">
            <div>
              <p class="text-xs font-semibold text-[#9E2B4D]">Camera Lineup &amp; Real-Time Queue</p>
              <h2 class="font-display text-2xl sm:text-3xl font-bold text-[#23191E] mt-1">เลือกรุ่นกล้องคู่ใจที่เหมาะกับลุคของคุณ</h2>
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
                <h3 class="font-display text-lg sm:text-xl font-bold text-[#23191E]">ตารางราคาเช่ากล้อง (รายชั่วโมง &amp; รายวัน)</h3>
                <p class="text-xs text-[#6E5660]">แตะที่ช่องราคาแพ็กเกจที่ต้องการ เพื่อกดจองคิวด้วยเรทนั้นได้ทันที</p>
              </div>
              <button type="button" data-open-poster-modal="1" class="rounded-full border border-[#DFB9C7] bg-[#FFF8FA] px-4 py-2 text-xs font-semibold text-[#9E2B4D] hover:border-[#B9375E] transition-colors whitespace-nowrap shrink-0">
                เปิดดูโปสเตอร์ราคาฉบับเต็ม
              </button>
            </div>

            ${(() => {
              const selectedIs430F = selectedCam.id === 'cam_canon_ixy_430f' || selectedCam.name.toLowerCase().includes('430');
              const hourlyRows: [number, number, number][] = [
                [3, 100, 155],
                [4, 120, 169],
                [5, 150, 179],
                [6, 180, 215],
                [7, 200, 250],
              ];
              const dailyRows: [number, number, number, string][] = [
                [1, 270, 350, '+1 แต้มสมาชิก'],
                [2, 390, 470, '+1 แต้ม · เช่ารีเฟลกซ์ฟรี'],
                [3, 490, 600, 'เช่ารีเฟลกซ์ฟรี + แถมพวงกุญแจสุ่ม'],
                [4, 570, 650, 'เช่ารีเฟลกซ์ฟรี + แถมพวงกุญแจสุ่ม'],
                [5, 650, 700, 'เช่ารีเฟลกซ์ฟรี + แถมพวงกุญแจสุ่ม'],
                [6, 700, 750, 'เช่ารีเฟลกซ์ฟรี + แถมพวงกุญแจสุ่ม'],
                [7, 750, 800, 'เช่ารีเฟลกซ์ฟรี + แถมพวงกุญแจสุ่ม'],
              ];
              return `
                <div class="grid grid-cols-1 lg:grid-cols-12 gap-5 text-xs">
                  <!-- Hourly Rate Table -->
                  <div class="lg:col-span-5 rounded-2xl border border-[#EBCBD6] bg-[#FFF8FA] overflow-hidden flex flex-col">
                    <div class="flex items-center justify-between px-4 py-3 border-b border-[#F2DCE4] bg-white">
                      <div>
                        <p class="font-display text-sm font-bold text-[#23191E]">ตารางเช่ารายชั่วโมง</p>
                        <p class="text-[11px] text-[#6E5660]">ถ่ายคาเฟ่ / อีเวนต์ 3–7 ชั่วโมง</p>
                      </div>
                      <span class="text-[11px] font-semibold text-[#B9375E]">กดราคาเพื่อจอง</span>
                    </div>
                    <div class="overflow-x-auto flex-1">
                      <table class="w-full text-left border-collapse tabular-nums">
                        <thead>
                          <tr class="border-b border-[#F2DCE4] text-[11px] text-[#6E5660]">
                            <th class="py-2.5 px-4 font-semibold">ระยะเวลา</th>
                            <th class="py-2.5 px-3 font-semibold text-center">IXUS / A-Series<br /><span class="font-normal text-[10px]">(12 รุ่นมาตรฐาน)</span></th>
                            <th class="py-2.5 px-3 font-semibold text-center text-[#9E2B4D]">Canon IXY 430F<br /><span class="font-normal text-[10px]">(สีชมพู)</span></th>
                          </tr>
                        </thead>
                        <tbody class="divide-y divide-[#F2DCE4] bg-white">
                          ${hourlyRows
                            .map(([hrs, stdPrice, ixyPrice]) => {
                              const activeStd = this.rentalType === 'hourly' && this.durationCount === hrs && !selectedIs430F;
                              const activeIxy = this.rentalType === 'hourly' && this.durationCount === hrs && selectedIs430F;
                              return `
                                <tr class="hover:bg-[#FFF8FA]/60 transition-colors">
                                  <td class="py-2.5 px-4 font-semibold text-[#23191E] whitespace-nowrap">${hrs} ชม.</td>
                                  <td class="py-2 px-2 text-center">
                                    <button
                                      type="button"
                                      data-quick-book-rate="hourly"
                                      data-rate-tier="ixus"
                                      data-rate-duration="${hrs}"
                                      class="w-full rounded-lg border px-3 py-1.5 font-bold transition-colors whitespace-nowrap ${
                                        activeStd
                                          ? 'border-[#B9375E] bg-[#B9375E] text-white shadow-sm'
                                          : 'border-[#DFB9C7] bg-[#FFF8FA] text-[#23191E] hover:border-[#B9375E] hover:bg-[#B9375E] hover:text-white'
                                      }"
                                    >
                                      ฿${stdPrice} · จอง
                                    </button>
                                  </td>
                                  <td class="py-2 px-2 text-center">
                                    <button
                                      type="button"
                                      data-quick-book-rate="hourly"
                                      data-rate-tier="ixy430f"
                                      data-rate-duration="${hrs}"
                                      class="w-full rounded-lg border px-3 py-1.5 font-bold transition-colors whitespace-nowrap ${
                                        activeIxy
                                          ? 'border-[#B9375E] bg-[#B9375E] text-white shadow-sm'
                                          : 'border-[#EBCBD6] bg-white text-[#9E2B4D] hover:border-[#B9375E] hover:bg-[#B9375E] hover:text-white'
                                      }"
                                    >
                                      ฿${ixyPrice} · จอง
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
                          <tr class="border-b border-[#F2DCE4] text-[11px] text-[#6E5660]">
                            <th class="py-2.5 px-4 font-semibold">จำนวนวัน</th>
                            <th class="py-2.5 px-2.5 font-semibold text-center">IXUS / A-Series<br /><span class="font-normal text-[10px]">(12 รุ่นมาตรฐาน)</span></th>
                            <th class="py-2.5 px-2.5 font-semibold text-center text-[#9E2B4D]">Canon IXY 430F<br /><span class="font-normal text-[10px]">(สีชมพู)</span></th>
                            <th class="py-2.5 px-3 font-semibold hidden sm:table-cell">สิทธิพิเศษ &amp; ของแถม</th>
                          </tr>
                        </thead>
                        <tbody class="divide-y divide-[#F2DCE4] bg-white">
                          ${dailyRows
                            .map(([days, stdPrice, ixyPrice, perk]) => {
                              const activeStd = this.rentalType === 'daily' && this.durationCount === days && !selectedIs430F;
                              const activeIxy = this.rentalType === 'daily' && this.durationCount === days && selectedIs430F;
                              return `
                                <tr class="hover:bg-[#FFF8FA]/60 transition-colors">
                                  <td class="py-2 px-4 font-semibold text-[#23191E] whitespace-nowrap">${days} วัน</td>
                                  <td class="py-1.5 px-2 text-center">
                                    <button
                                      type="button"
                                      data-quick-book-rate="daily"
                                      data-rate-tier="ixus"
                                      data-rate-duration="${days}"
                                      class="w-full rounded-lg border px-3 py-1.5 font-bold transition-colors whitespace-nowrap ${
                                        activeStd
                                          ? 'border-[#B9375E] bg-[#B9375E] text-white shadow-sm'
                                          : 'border-[#DFB9C7] bg-[#FFF8FA] text-[#23191E] hover:border-[#B9375E] hover:bg-[#B9375E] hover:text-white'
                                      }"
                                    >
                                      ฿${stdPrice} · จอง
                                    </button>
                                  </td>
                                  <td class="py-1.5 px-2 text-center">
                                    <button
                                      type="button"
                                      data-quick-book-rate="daily"
                                      data-rate-tier="ixy430f"
                                      data-rate-duration="${days}"
                                      class="w-full rounded-lg border px-3 py-1.5 font-bold transition-colors whitespace-nowrap ${
                                        activeIxy
                                          ? 'border-[#B9375E] bg-[#B9375E] text-white shadow-sm'
                                          : 'border-[#EBCBD6] bg-white text-[#9E2B4D] hover:border-[#B9375E] hover:bg-[#B9375E] hover:text-white'
                                      }"
                                    >
                                      ฿${ixyPrice} · จอง
                                    </button>
                                  </td>
                                  <td class="py-2 px-3 text-[11px] hidden sm:table-cell ${days > 2 ? 'font-semibold text-emerald-700' : 'text-[#5A444E]'}">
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

            <!-- Swipeable What's Included Cards (Hourly vs Daily vs Add-ons) -->
            <div class="space-y-3 pt-2 border-t border-[#F2DCE4]">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p class="font-display text-sm sm:text-base font-bold text-[#23191E]">เลื่อนดูสิ่งที่ได้รับในเซ็ต (เช่ารายชั่วโมง · เช่ารายวัน · อุปกรณ์เสริม)</p>
                  <p class="text-[11px] text-[#6E5660]">เปรียบเทียบอุปกรณ์ที่ได้ครบทุกชิ้นก่อนเลือกจอง</p>
                </div>
                <span class="text-[11px] font-semibold text-[#B9375E] lg:hidden">ปัดซ้าย–ขวาเพื่อดูการ์ดถัดไป →</span>
              </div>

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
                        <p class="text-[11px] text-[#5A444E]">กดเลือกเพิ่มในขั้นตอนที่ 2 ได้เลย</p>
                      </div>
                      <span class="font-display text-xl font-extrabold text-[#B9375E] tabular-nums">+50.-</span>
                    </div>
                  </div>
                  <p class="text-[11px] text-[#6E5660]">* สามารถเลือกเพิ่มรีเฟล็กและแบตเตอรี่เสริมได้ทันทีตอนจองคิว</p>
                </div>
              </div>
            </div>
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
                    <span>เลื่อนดูกล้องทั้งหมด ${visibleCameras.length} รุ่นในแถวเดียว (แนวนอน) →</span>
                    <div class="flex items-center gap-1.5">
                      <button type="button" data-rail-scroll="#catalog-cam-rail" data-rail-dir="-1" aria-label="เลื่อนกล้องไปทางซ้าย" class="h-8 w-8 rounded-full border border-[#DFB9C7] bg-white text-sm font-bold text-[#23191E] hover:border-[#B9375E] shadow-xs">‹</button>
                      <button type="button" data-rail-scroll="#catalog-cam-rail" data-rail-dir="1" aria-label="เลื่อนกล้องไปทางขวา" class="h-8 w-8 rounded-full border border-[#DFB9C7] bg-white text-sm font-bold text-[#23191E] hover:border-[#B9375E] shadow-xs">›</button>
                    </div>
                  </div>
                  <div id="catalog-cam-rail" class="flex overflow-x-auto snap-x snap-mandatory gap-5 pb-3 scroll-smooth">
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
              <article class="w-[348px] sm:w-[468px] shrink-0 snap-start flex flex-row overflow-hidden rounded-2xl border ${
                isQueueClosed
                  ? 'border-stone-300 bg-stone-50/95'
                  : selectedCam.id === cam.id
                    ? 'border-[#B9375E] ring-1 ring-[#B9375E]/30 bg-white'
                    : isDayFull
                      ? 'border-rose-300 bg-white'
                      : 'border-[#EBCBD6] bg-white'
              } transition-all duration-200 hover:-translate-y-0.5 shadow-sm">
                <div class="relative w-[144px] sm:w-[196px] shrink-0 overflow-hidden bg-[#FAF2F5] flex items-center justify-center border-r border-[#F2DCE4]">
                  ${renderCameraImageOrBlank(cam, { hint: `รอรูป ${cam.name}`, imgClass: 'h-full w-full object-contain p-2.5' })}
                  <span class="absolute top-2 left-2 rounded-md px-2 py-0.5 text-[10px] font-semibold shadow-sm ${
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
                        ? 'ปิดรับคิวชั่วคราว'
                        : lockedOut
                          ? 'เต็ม · รอคืน'
                          : isDayFull
                            ? 'คิวเต็ม'
                            : hasPartialQueue
                              ? 'มีจองบางช่วง'
                              : 'ว่างพร้อมเช่า'
                    }
                  </span>
                </div>
                <div class="flex flex-1 min-w-0 flex-col p-3.5 sm:p-4 space-y-2">
                  <div>
                    <div class="text-[11px] text-[#6E5660] truncate">
                      <span>${escapeHtml(cam.brand)}</span>
                      <span aria-hidden="true"> · </span>
                      <span>${escapeHtml(cam.category)}</span>
                    </div>
                    <h3 class="font-display text-base sm:text-lg font-bold text-[#23191E] leading-snug truncate">${escapeHtml(cam.name)}</h3>
                  </div>
                  <p class="text-[11px] text-[#9E2B4D] font-medium leading-snug line-clamp-2">${escapeHtml(cam.toneNote || 'โทนผิวสวยเปิดแฟลชละมุน')}</p>
                  ${
                    cam.blemishNote?.trim()
                      ? `<p class="text-[11px] font-bold text-[#23191E] leading-snug line-clamp-1">ตำหนิ: ${escapeHtml(cam.blemishNote.trim())}</p>`
                      : `<p class="text-[11px] text-[#5A444E] leading-snug line-clamp-1">${escapeHtml(cam.description)}</p>`
                  }

                  <p class="text-[11px] font-medium tabular-nums truncate ${
                    isQueueClosed
                      ? 'text-stone-700 font-semibold'
                      : isDayFull
                        ? 'text-rose-700'
                        : hasPartialQueue
                          ? 'text-amber-800'
                          : 'text-emerald-700'
                  }">
                    ${
                      isQueueClosed
                        ? 'ปิดรับคิวหน้าเว็บชั่วคราว'
                        : lockedOut
                          ? 'กำลังเช่าอยู่ (รอร้านอัปเดตคืน)'
                          : isDayFull
                            ? `${escapeHtml(this.dateKey)}: คิวเต็มแล้ว`
                            : hasPartialQueue
                              ? `จองแล้ว ${escapeHtml(camSched.bookedRangesLabel)}`
                              : `${escapeHtml(this.dateKey)}: ว่างทั้งวัน`
                    }
                  </p>

                  <div class="mt-auto pt-2 border-t border-[#F2DCE4] space-y-2">
                    <div class="flex items-baseline justify-between gap-2 text-xs tabular-nums">
                      <span class="font-display text-sm sm:text-base font-bold text-[#23191E]">
                        ${formatTHB(summary.minHourlyPrice)}<span class="text-[11px] font-normal text-[#6E5660]">/${summary.minHourlyLabel}</span> · ${formatTHB(summary.oneDayPrice)}<span class="text-[11px] font-normal text-[#6E5660]">/วัน</span>
                      </span>
                      <span class="text-[11px] text-[#6E5660] hidden sm:inline">7 วัน ${formatTHB(summary.sevenDayPrice)}</span>
                    </div>

                    <div class="flex items-center justify-between gap-2 text-xs">
                      <div class="flex items-center gap-2 text-[#6E5660] text-[11px]">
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
                          ? `<button type="button" disabled class="rounded-full bg-stone-300 px-3 py-1.5 text-[11px] font-semibold text-stone-600 cursor-not-allowed whitespace-nowrap shrink-0">
                              ปิดรับคิว
                            </button>`
                          : `<button type="button" data-select-cam="${escapeHtml(cam.id)}" class="rounded-full ${
                              isDayFull ? 'bg-rose-600 hover:bg-rose-700' : 'bg-[#B9375E] hover:bg-[#9E2B4D]'
                            } px-3.5 py-1.5 text-[11px] font-semibold text-white transition-colors whitespace-nowrap shrink-0">
                              ${lockedOut ? 'เต็ม · รอคืน' : isDayFull ? 'เต็ม · ดูวันอื่น' : 'จองรุ่นนี้ →'}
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
              <h2 class="font-display text-3xl sm:text-4xl font-bold text-[#23191E]">จองคิว 2 ขั้นตอนง่ายๆ รับบิลตั๋วทันที</h2>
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
                      <span>จองสำเร็จเรียบร้อย! รหัสตั๋ว <strong class="font-mono">${escapeHtml(this.currentReceiptTicket.id.toUpperCase())}</strong> · กดเปิดตั๋วเพื่อส่งเข้าแชท LINE ร้านได้ทันที</span>
                      <button type="button" data-open-handoff="1" class="min-h-[40px] rounded-full bg-emerald-700 px-4 py-2 font-semibold text-white hover:bg-emerald-800 whitespace-nowrap shrink-0">
                        เปิดบิลตั๋วคิว &amp; ส่ง LINE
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
                <h3 class="font-display text-xl sm:text-2xl font-bold text-[#23191E]">บ้านเลขที่ 90/1 · ตรงข้ามร้านเคบับ</h3>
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
              <h3 class="font-display text-2xl font-bold text-[#23191E]">บัตรสะสมแสตมป์ &amp; แต้มสมาชิก</h3>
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
              <div class="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h3 class="font-display text-xl font-bold text-[#23191E]">อัปโหลดรูปเช็กสภาพกล้องก่อนใช้–หลังใช้ (และคืนมัดจำ ${formatTHB(pricing.depositFee)})</h3>
                  <p class="text-xs text-[#6E5660] mt-0.5">เพื่อความปลอดภัยของข้อมูลส่วนตัว ลูกค้ากรอก <strong>รหัสตั๋ว</strong> + <strong>เบอร์โทรที่ใช้จอง</strong> เพื่อส่งรูปสภาพกล้องได้ทันทีโดยไม่เปิดเผยข้อมูลบนหน้าเว็บ</p>
                </div>
                <span class="rounded-full border border-emerald-300 bg-emerald-50 px-3 py-1 text-[11px] font-semibold text-emerald-800 whitespace-nowrap">
                  Privacy Protected ✓
                </span>
              </div>

              <div class="rounded-2xl border border-[#F2DCE4] bg-[#FFF8FA] p-4 space-y-2 text-xs text-[#4A353F]">
                <p class="font-semibold text-[#9E2B4D]">ขั้นตอนรับเงินมัดจำ ${formatTHB(pricing.depositFee)} คืน &amp; กติกาพัสดุ</p>
                <p>• แนบรูปสภาพกล้อง <strong>1) ก่อนใช้ / ก่อนส่ง</strong> และ <strong>2) หลังใช้ / หลังส่ง</strong> ให้ครบทั้ง 2 รูป (ทัก LINE ${escapeHtml(settings.lineId)} หากต้องการสอบถามสถานะพัสดุ)</p>
                <p class="font-semibold text-[#B9375E]">• ⚠️ กรณีส่งคืนต่างจังหวัด: ${escapeHtml(PROVINCIAL_RETURN_CUTOFF_RULE)}</p>
              </div>

              <form id="condition-photo-portal-form" class="space-y-4 text-xs">
                <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label class="block text-[#6E5660] mb-1">รหัสตั๋ว (Ticket ID) *</label>
                    <input
                      id="cond-ticket-input"
                      type="text"
                      required
                      value="${escapeHtml(this.condTicketId)}"
                      placeholder="เช่น #BK_XXXX"
                      class="w-full min-h-[44px] rounded-xl border border-[#DFB9C7] bg-[#FFFDFD] px-3.5 py-2 text-base sm:text-sm text-[#23191E] font-mono uppercase"
                    />
                  </div>
                  <div>
                    <label class="block text-[#6E5660] mb-1">เบอร์โทรที่ใช้จอง *</label>
                    <input
                      id="cond-phone-input"
                      type="tel"
                      required
                      minlength="8"
                      maxlength="20"
                      value="${escapeHtml(this.condPhone)}"
                      placeholder="08x-xxx-xxxx"
                      class="w-full min-h-[44px] rounded-xl border border-[#DFB9C7] bg-[#FFFDFD] px-3.5 py-2 text-base sm:text-sm text-[#23191E] tabular-nums"
                    />
                  </div>
                </div>

                <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <button type="button" data-cond-kind="pickup" class="min-h-[44px] rounded-xl border px-3.5 py-2.5 text-left transition-colors ${
                    this.condKind === 'pickup'
                      ? 'border-[#B9375E] bg-[#FFF5F8] font-semibold text-[#23191E]'
                      : 'border-[#DFB9C7] bg-white text-[#5A444E] hover:border-[#B9375E]'
                  }">
                    1. รูปเช็กกล้องก่อนใช้ / ก่อนส่ง
                  </button>
                  <button type="button" data-cond-kind="return" class="min-h-[44px] rounded-xl border px-3.5 py-2.5 text-left transition-colors ${
                    this.condKind === 'return'
                      ? 'border-[#B9375E] bg-[#FFF5F8] font-semibold text-[#23191E]'
                      : 'border-[#DFB9C7] bg-white text-[#5A444E] hover:border-[#B9375E]'
                  }">
                    2. รูปเช็กกล้องหลังใช้ / หลังส่ง
                  </button>
                </div>

                <label class="relative overflow-hidden touch-manipulation flex flex-col items-center justify-center rounded-2xl border-2 border-dashed border-[#DFB9C7] bg-[#FFFDFD] p-5 text-center cursor-pointer hover:border-[#B9375E] transition-colors ${this.isUploadingCondPhoto ? 'opacity-60 pointer-events-none' : ''}">
                  <input id="cond-portal-file-input" type="file" accept="image/*" ${this.isUploadingCondPhoto ? 'disabled' : ''} class="absolute inset-0 z-10 h-full w-full cursor-pointer opacity-0" />
                  <span class="text-sm font-semibold text-[#B9375E]">
                    ${this.isUploadingCondPhoto ? 'กำลังประทับเวลา & อัปโหลดรูป...' : `+ แตะเพื่อถ่ายหรือเลือกรูป (${this.condKind === 'pickup' ? 'ก่อนใช้ / ก่อนส่ง' : 'หลังใช้ / หลังส่ง'})`}
                  </span>
                  <span class="mt-1 text-[11px] text-[#6E5660]">ระบบจะประทับวัน–เวลาที่แนบลงในภาพและบันทึกเวลาให้แอดมินอัตโนมัติ</span>
                </label>

                ${
                  this.condPhotoStatusMsg
                    ? `<div class="rounded-xl border border-emerald-300 bg-emerald-50 px-4 py-2.5 text-xs font-semibold text-emerald-800">
                        ${escapeHtml(this.condPhotoStatusMsg)}
                      </div>`
                    : ''
                }
              </form>

              <!-- Admin Post-Booking Real Camera Unit Photo Lookup by Ticket ID -->
              <div class="pt-4 border-t border-[#F2DCE4] space-y-3 text-xs">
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

        <!-- Camera Usage Guide & Extension / Penalty Policy Section -->
        <section id="usage-guide" class="mx-auto max-w-[1320px] px-4 sm:px-6 pb-12 space-y-6">
          <div class="rounded-3xl border border-[#DFB9C7] bg-white p-5 sm:p-7 shadow-sm space-y-6">
            <div class="flex flex-wrap items-center justify-between gap-3 border-b border-[#F2DCE4] pb-4">
              <div>
                <p class="text-xs font-semibold text-[#9E2B4D]">yada THE BUNNY CAMMY · คู่มือลูกค้า</p>
                <h2 class="font-display text-2xl sm:text-3xl font-bold text-[#23191E] mt-0.5">วิธีการใช้งานกล้องดิจิตอล &amp; การต่อเวลา / ค่าปรับ</h2>
                <p class="text-xs text-[#6E5660] mt-1">อ่านวิธีใส่แบต–เมมการ์ด การกดถ่าย–ลบภาพ รวมถึงเงื่อนไขต่อเวลาและการเคลมแบตก่อนเริ่มใช้งาน</p>
              </div>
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
      ${this.renderPricePosterModal()}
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
            <h3 class="font-display text-base sm:text-lg font-bold text-[#23191E]">${escapeHtml(this.previewPhotoTitle || 'รูปจริงตัวกล้องของทางร้าน')}</h3>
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
              <h3 class="font-display text-lg font-bold text-[#23191E]">สแกนชำระเงิน · ${escapeHtml(settings.promptPayName)}</h3>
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

  private renderPricePosterModal(): string {
    if (!this.pricePosterModalOpen) return '';
    return `
      <div class="fixed inset-0 z-50 flex items-center justify-center bg-[#23191E]/80 backdrop-blur-sm p-3 sm:p-4 overflow-y-auto">
        <div class="w-full max-w-2xl max-h-[90dvh] overflow-y-auto rounded-3xl border border-[#EBCBD6] bg-white p-4 sm:p-6 my-4 space-y-4 shadow-2xl">
          <div class="flex items-start justify-between gap-3 border-b border-[#F2DCE4] pb-3">
            <div>
              <p class="text-xs font-semibold text-[#9E2B4D]">thebunny cammy · Official Rate Card</p>
              <h3 class="font-display text-lg sm:text-xl font-bold text-[#23191E]">ตารางราคาเช่ากล้องทั้งหมด (รายชั่วโมง &amp; รายวัน)</h3>
            </div>
            <button type="button" id="close-price-poster-btn" class="min-h-[40px] rounded-full border border-[#DFB9C7] px-4 py-1.5 text-xs font-medium text-[#6E5660] hover:text-[#23191E]">ปิด</button>
          </div>
          <div class="overflow-hidden rounded-2xl border border-[#EBCBD6] bg-[#FFF8FA]">
            <img src="${POSTER_IMAGE_PATH}" alt="ตารางราคาเช่ากล้อง thebunny cammy" class="w-full max-h-[72dvh] object-contain mx-auto" />
          </div>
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
              <h3 class="font-display text-lg sm:text-xl font-bold text-[#23191E]">บ้านเลขที่ 90/1 · ตรงข้ามร้านเคบับ ใกล้ มทร.</h3>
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
              <h3 class="font-display text-xl font-bold text-[#23191E]">${escapeHtml(cam.name)}</h3>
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
                ? `<div>
                    <p class="font-bold text-[#23191E]">ตำหนิตัวกล้อง</p>
                    <p class="font-bold text-[#23191E] leading-relaxed mt-0.5">${escapeHtml(cam.blemishNote.trim())}</p>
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
    const hasPickup = Boolean(ticket.pickupPhotoUrl);
    const hasReturn = Boolean(ticket.returnPhotoUrl);
    const pickupAtText = formatThaiTimestamp(ticket.pickupPhotoAt);
    const returnAtText = formatThaiTimestamp(ticket.returnPhotoAt);
    return `
      <div class="rounded-xl border border-[#EBCBD6] bg-white p-3.5 space-y-2.5 text-xs">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <span class="font-semibold text-[#23191E]">เช็กสภาพกล้องก่อนใช้–หลังใช้ &amp; มัดจำ ${formatTHB(ticket.depositAmount)}</span>
            <p class="text-[10px] text-[#6E5660]">ระบุวัน–เวลาแนบอัตโนมัติทั้งในรูปและในระบบ</p>
          </div>
          <span class="inline-block rounded-full border border-[#B9375E]/30 bg-[#FFF5F8] px-2.5 py-0.5 text-[11px] font-semibold text-[#9E2B4D]">
            ${hasPickup && hasReturn ? 'แนบครบ 2 รูปแล้ว ✓' : 'แนบได้ทั้งตอนนี้หรือภายหลัง'}
          </span>
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1">
          <label class="relative overflow-hidden touch-manipulation flex items-center gap-3 rounded-xl border-2 border-dashed ${
            hasPickup ? 'border-emerald-300 bg-emerald-50/60' : 'border-[#DFB9C7] bg-[#FFFDFD]'
          } p-2.5 cursor-pointer hover:border-[#B9375E] transition-colors">
            <input type="file" accept="image/*" data-upload-receipt-photo="pickup" class="sr-only" />
            ${
              hasPickup
                ? `<img src="${escapeHtml(ticket.pickupPhotoUrl!)}" alt="เช็กกล้องก่อนใช้" class="h-12 w-12 rounded-lg object-cover border border-emerald-300 shrink-0" />
                   <div class="min-w-0">
                     <p class="font-semibold text-emerald-800">1. ก่อนใช้ / ก่อนส่ง ✓</p>
                     <p class="text-[10px] text-emerald-700 tabular-nums">${pickupAtText ? `เวลาแนบ: ${escapeHtml(pickupAtText)}` : 'บันทึกแล้ว'}</p>
                   </div>`
                : `<div class="h-12 w-12 rounded-lg bg-[#FFF5F8] border border-[#EBCBD6] flex items-center justify-center font-bold text-[#B9375E] shrink-0">+</div>
                   <div class="min-w-0">
                     <p class="font-semibold text-[#23191E]">1. ก่อนใช้ / ก่อนส่ง</p>
                     <p class="text-[10px] text-[#6E5660]">แนบรูปสภาพกล้องก่อนเริ่มใช้ (ระบุเวลา)</p>
                   </div>`
            }
          </label>
          <label class="relative overflow-hidden touch-manipulation flex items-center gap-3 rounded-xl border-2 border-dashed ${
            hasReturn ? 'border-emerald-300 bg-emerald-50/60' : 'border-[#DFB9C7] bg-[#FFFDFD]'
          } p-2.5 cursor-pointer hover:border-[#B9375E] transition-colors">
            <input type="file" accept="image/*" data-upload-receipt-photo="return" class="sr-only" />
            ${
              hasReturn
                ? `<img src="${escapeHtml(ticket.returnPhotoUrl!)}" alt="เช็กกล้องหลังใช้" class="h-12 w-12 rounded-lg object-cover border border-emerald-300 shrink-0" />
                   <div class="min-w-0">
                     <p class="font-semibold text-emerald-800">2. หลังใช้ / หลังส่ง ✓</p>
                     <p class="text-[10px] text-emerald-700 tabular-nums">${returnAtText ? `เวลาแนบ: ${escapeHtml(returnAtText)}` : 'บันทึกแล้ว'}</p>
                   </div>`
                : `<div class="h-12 w-12 rounded-lg bg-[#FFF5F8] border border-[#EBCBD6] flex items-center justify-center font-bold text-[#B9375E] shrink-0">+</div>
                   <div class="min-w-0">
                     <p class="font-semibold text-[#23191E]">2. หลังใช้ / หลังส่ง</p>
                     <p class="text-[10px] text-[#6E5660]">แนบครบรับมัดจำคืน (ระบุเวลา)</p>
                   </div>`
            }
          </label>
        </div>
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
                <div class="rounded-xl bg-[#FFF5F8] p-2.5">
                  <p class="text-[11px] font-semibold text-[#9E2B4D]">รับกล้อง</p>
                  <p class="font-display text-sm sm:text-base font-bold text-[#23191E] mt-0.5">${escapeHtml(formatThaiBookingDate(startDatePart).fullText)}</p>
                  <p class="font-display text-base sm:text-lg font-extrabold text-[#B9375E] tabular-nums">เวลา ${escapeHtml(startTimePart)} น.</p>
                </div>
                <div class="rounded-xl bg-[#FFF5F8] p-2.5">
                  <p class="text-[11px] font-semibold text-[#9E2B4D]">กำหนดคืน</p>
                  <p class="font-display text-sm sm:text-base font-bold text-[#23191E] mt-0.5">${escapeHtml(formatThaiBookingDate(endDatePart).fullText)}</p>
                  <p class="font-display text-base sm:text-lg font-extrabold text-[#B9375E] tabular-nums">เวลา ${escapeHtml(endTimePart)} น.</p>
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

              <div class="pt-2 border-t border-dashed border-[#EBCBD6] text-[11px] text-[#6E5660]">
                เอกสารและสลิปส่งเข้าสู่ระบบแอดมินเรียบร้อยแล้ว (บันทึกรหัสตั๋ว #${escapeHtml(ticket.id.toUpperCase())} ไว้สำหรับเช็กรูปกล้อง)
              </div>
            </div>

            <div class="hidden sm:flex w-14 bg-[#B9375E] text-white items-center justify-center shrink-0">
              <span class="font-display text-[11px] tracking-[0.22em] font-semibold whitespace-nowrap -rotate-90">
                THEBUNNY CAMMY
              </span>
            </div>
          </div>
        </div>

        <div class="text-center space-y-2">
          <div class="flex flex-wrap items-center justify-center gap-2">
            <a href="${escapeHtml(ticket.lineTicketUrl)}" target="_blank" rel="noopener noreferrer" data-send-line-ticket="1" class="min-h-[44px] inline-flex items-center justify-center rounded-full bg-[#06C755] px-7 py-3 text-sm font-semibold text-white shadow-sm hover:opacity-90">
              ส่งตั๋วให้ร้านใน LINE ${escapeHtml(settings.lineId)} ทันที →
            </a>
            <button type="button" data-copy-line-ticket="1" class="min-h-[44px] rounded-full border border-[#DFB9C7] bg-white px-5 py-3 text-xs font-semibold text-[#23191E] hover:border-[#B9375E]">
              คัดลอกข้อความตั๋วคิว
            </button>
          </div>
          <p class="text-[11px] text-[#6E5660]">ระบบคัดลอกรายละเอียดตั๋วให้อัตโนมัติเมื่อกดส่ง LINE</p>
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
              <h3 class="font-display text-xl sm:text-2xl font-bold text-[#23191E]">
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
            <h2 class="font-display text-xl font-bold text-[#23191E]">
              กรุณาเปิดใน Safari หรือ Chrome
            </h2>
            <p class="text-xs text-[#5A444E] leading-relaxed">
              การเปิดผ่านเบราว์เซอร์ในแอป ${escapeHtml(appName)} อาจทำให้แนบรูปเอกสาร ย่อรูป หรือกดยืนยันคิวไม่ติดค่ะ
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

  private renderUploadCard(
    key: 'idCard' | 'selfie' | 'slip',
    label: string,
    dataUrl: string,
    locked = false,
  ): string {
    if (locked && !dataUrl) {
      return `
        <button type="button" data-locked-upload="1" class="flex flex-col items-center justify-center rounded-2xl border-2 border-dashed border-[#DFB9C7] bg-[#F7E5EC]/45 p-3 text-center opacity-70 cursor-not-allowed transition-colors">
          <div class="h-20 flex flex-col items-center justify-center text-[#8B6F7A] space-y-1">
            <span class="text-xs font-bold text-[#9E2B4D]">ล็อกอยู่</span>
            <span class="text-[11px] leading-tight">${escapeHtml(label)}</span>
            <span class="text-[10px] text-[#9E2B4D]">ติ๊กยอมชดใช้ด้านบนก่อน</span>
          </div>
        </button>
      `;
    }
    return `
      <label class="relative overflow-hidden touch-manipulation flex flex-col items-center justify-center rounded-2xl border-2 border-dashed ${
        dataUrl ? 'border-[#B9375E] bg-[#FFF5F8]' : 'border-[#DFB9C7] bg-[#FFFDFD]'
      } p-3 text-center cursor-pointer hover:border-[#B9375E] transition-colors">
        <input type="file" accept="image/*" data-upload-doc="${key}" ${locked ? 'disabled' : ''} class="absolute inset-0 z-10 h-full w-full cursor-pointer opacity-0" />
        ${
          dataUrl
            ? `<img src="${escapeHtml(dataUrl)}" alt="${escapeHtml(label)}" class="h-20 w-full rounded-xl object-cover mb-2 pointer-events-none" />
               <span class="text-[11px] font-semibold text-[#9E2B4D] pointer-events-none">อัปโหลดแล้ว (เปลี่ยนรูป)</span>`
            : `<div class="h-20 flex flex-col items-center justify-center text-[#6E5660] space-y-1 pointer-events-none">
                 <span class="text-lg font-bold text-[#B9375E]">+</span>
                 <span class="text-[11px] leading-tight">${escapeHtml(label)}</span>
               </div>`
        }
      </label>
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

  private getStep2MissingItems(): string[] {
    const missing: string[] = [];
    const digitsOnly = normalizeThaiPhone(this.phone).replace(/\D/g, '');
    const guardianDigitsOnly = normalizeThaiPhone(this.guardianPhone).replace(/\D/g, '');
    if (this.customerName.trim().length < 2) missing.push('ชื่อ-นามสกุลผู้เช่า');
    if (digitsOnly.length < 8) missing.push('เบอร์โทรติดต่อ (อย่างน้อย 8 หลัก)');
    if (guardianDigitsOnly.length < 8) missing.push('เบอร์ผู้ปกครอง 1 เบอร์ (อย่างน้อย 8 หลัก)');
    if (this.handoffMethod === 'shipping' && this.customerAddress.trim().length < 10) {
      missing.push('ที่อยู่จัดส่งต่างจังหวัด (พร้อมอำเภอ/จังหวัด/รหัสไปรษณีย์)');
    } else if (this.handoffMethod === 'grab' && this.customerAddress.trim().length < 2) {
      missing.push('จุดรับ-ส่ง Grab ในโคราช');
    }
    if (!this.socialHandle.trim() || !this.facebookHandle.trim()) {
      missing.push('ชื่อบัญชี Instagram (IG) และ Facebook');
    }
    if (!this.damageLiabilityAccepted) {
      missing.push('ติ๊กช่องยอมรับความรับผิดชอบความเสียหายก่อนแนบเอกสาร');
    }
    if (this.isReusingSavedKyc()) {
      if (!this.paymentSlipImage) {
        missing.push('แนบสลิปโอนเงิน (บัตรและรูปคู่บัตรใช้ข้อมูลเดิมได้เลย)');
      }
    } else {
      const attachedDocs =
        (this.idCardImage ? 1 : 0) + (this.selfieWithIdImage ? 1 : 0) + (this.paymentSlipImage ? 1 : 0);
      if (attachedDocs < 3) {
        missing.push(`แนบรูปบัตรประชาชน รูปคู่บัตร และสลิปโอนเงิน (${attachedDocs}/3 รูป)`);
      }
    }
    if (
      !this.socialVerifiedAccepted ||
      !this.lineContacted ||
      !this.rulesAccepted ||
      !this.pdpaConsentAccepted
    ) {
      missing.push('ติ๊กช่องยืนยันบัญชี IG/FB, ส่ง LINE, กฎการเช่า และ PDPA ด้านล่างให้ครบ 4 ช่อง');
    }
    return missing;
  }

  private renderStep2ChecklistBoxHtml(): string {
    const missingItems = this.getStep2MissingItems();
    const settings = this.getSettings();
    const fallbackLineUrl = `https://line.me/R/ti/p/${encodeURIComponent(settings.lineId)}`;
    return `
      ${
        this.step2SubmitError
          ? `<div id="step2-submit-alert" role="alert" class="rounded-2xl border-2 border-rose-400 bg-rose-50 px-4 py-3 text-xs font-semibold text-rose-900 space-y-2.5">
              <div class="space-y-1">
                <p>⚠️ ยังยืนยันคิวไม่ได้:</p>
                <p class="font-medium leading-relaxed break-words">${escapeHtml(this.step2SubmitError)}</p>
              </div>
              <div class="flex flex-wrap items-center gap-2 pt-1 border-t border-rose-200/80">
                <button type="button" data-fallback-line-booking="1" class="rounded-full bg-[#06C755] px-4 py-2 text-[11px] font-semibold text-white hover:bg-[#05b14c] touch-manipulation cursor-pointer">
                  คัดลอกข้อมูลส่งให้ร้านทาง LINE
                </button>
                <a href="${escapeHtml(fallbackLineUrl)}" target="_blank" rel="noopener noreferrer" class="rounded-full border border-[#06C755] bg-white px-3.5 py-2 text-[11px] font-semibold text-[#059440] hover:bg-emerald-50">
                  เปิด LINE ${escapeHtml(settings.lineId)} ↗
                </a>
              </div>
            </div>`
          : ''
      }
      <div class="rounded-xl border ${
        missingItems.length === 0
          ? 'border-emerald-300 bg-emerald-50/70 text-emerald-900'
          : 'border-[#EBCBD6] bg-[#FFF8FA] text-[#5A444E]'
      } px-3.5 py-2.5 text-[11px] space-y-1">
        ${
          missingItems.length === 0
            ? `<p class="font-semibold text-emerald-800">✓ กรอกข้อมูล ${
                this.isReusingSavedKyc() ? 'แนบสลิปโอนเงิน' : 'แนบรูป 3 ใบ'
              } และติ๊กยืนยันครบแล้ว กดยืนยันคิวได้เลย</p>`
            : `<p class="font-semibold text-[#9E2B4D]">สิ่งที่ต้องกรอก/แนบให้ครบก่อนกดยืนยัน (${missingItems.length} รายการ):</p>
               <ul class="space-y-1">${missingItems
                 .map((m) => {
                   const target = m.includes('ความเสียหาย')
                     ? '#damage-liability-gate-box'
                     : m.includes('แนบ')
                       ? '#doc-uploads-section'
                       : m.includes('4 ช่อง')
                         ? '#bottom-agreements-section'
                         : 'step2';
                   return `<li><button type="button" data-jump-missing="${target}" class="text-left underline decoration-[#B9375E]/50 underline-offset-2 hover:text-[#B9375E] touch-manipulation">• ${escapeHtml(m)}</button></li>`;
                 })
                 .join('')}</ul>`
        }
      </div>
    `;
  }

  private refreshStep2ChecklistDom(root: HTMLElement): void {
    this.step2SubmitError = '';
    const host = root.querySelector('#step2-checklist-container');
    if (host) {
      host.innerHTML = this.renderStep2ChecklistBoxHtml();
    }
  }

  private validateStep2CustomerInfo(): boolean {
    const digitsOnly = normalizeThaiPhone(this.phone).replace(/\D/g, '');
    const guardianDigitsOnly = normalizeThaiPhone(this.guardianPhone).replace(/\D/g, '');
    const minAddrLen = this.handoffMethod === 'shipping' ? 10 : this.handoffMethod === 'pickup' ? 0 : 2;
    if (this.customerName.trim().length < 2 || digitsOnly.length < 8 || this.customerAddress.trim().length < minAddrLen) {
      const msg =
        this.handoffMethod === 'shipping'
          ? 'ส่งขนส่งต่างจังหวัด: กรุณากรอกชื่อผู้รับ เบอร์โทร และที่อยู่จัดส่งพร้อมอำเภอ/จังหวัด/รหัสไปรษณีย์ให้ครบถ้วน'
          : this.handoffMethod === 'pickup'
            ? 'กรุณากรอกชื่อ-นามสกุล และเบอร์โทรศัพท์ติดต่อให้ครบถ้วน (อย่างน้อย 8 หลัก)'
            : 'กรุณากรอกชื่อ เบอร์โทรศัพท์ และจุดรับ-ส่ง Grab ให้ครบถ้วน';
      this.step2SubmitError = msg;
      showToast(msg, 'warning');
      return false;
    }
    if (guardianDigitsOnly.length < 8) {
      const msg = 'กรุณากรอกเบอร์ผู้ปกครอง 1 เบอร์ให้ครบถ้วน (อย่างน้อย 8 หลัก)';
      this.step2SubmitError = msg;
      showToast(msg, 'warning');
      return false;
    }
    if (!this.socialHandle.trim() || !this.facebookHandle.trim()) {
      const msg = 'กรุณากรอกชื่อบัญชีหรือลิงก์ทั้ง Instagram (IG) และ Facebook ให้ครบถ้วน';
      this.step2SubmitError = msg;
      showToast(msg, 'warning');
      return false;
    }
    this.step2SubmitError = '';
    return true;
  }

  private validateBookingInputs(settings: StorePublicSettings): boolean {
    if (!this.validateStep2CustomerInfo()) {
      return false;
    }
    if (!this.damageLiabilityAccepted) {
      const msg = 'กรุณาติ๊กยอมรับชดใช้ค่าเสียหายทุกกรณีหากกล้องเสียหายก่อนจึงจะส่งเอกสารได้';
      this.step2SubmitError = msg;
      showToast(msg, 'warning');
      return false;
    }
    const reusingKyc = this.isReusingSavedKyc();
    if (!this.paymentSlipImage || (!reusingKyc && (!this.idCardImage || !this.selfieWithIdImage))) {
      const msg = reusingKyc
        ? 'กรุณาแนบสลิปโอนเงินให้เรียบร้อยก่อนยืนยันคิวค่ะ (ไม่ต้องส่งบัตรซ้ำ)'
        : 'กรุณาถ่ายรูปหรือแนบรูปบัตรประชาชน รูปคู่บัตร และสลิปโอนเงินให้ครบทั้ง 3 รูป';
      this.step2SubmitError = msg;
      showToast(msg, 'warning');
      return false;
    }
    if (!this.socialVerifiedAccepted || !this.lineContacted || !this.rulesAccepted || !this.pdpaConsentAccepted) {
      const msg = `กรุณายืนยันบัญชี IG/Facebook ทักไลน์ ${settings.lineId} ยอมรับกฎในการเช่า และยินยอม PDPA ด้านล่างให้ครบ 4 ช่อง`;
      this.step2SubmitError = msg;
      showToast(msg, 'warning');
      return false;
    }
    this.step2SubmitError = '';
    return true;
  }

  private async submitFinalBookingOrder(settings: StorePublicSettings, triggerBtn?: HTMLButtonElement | null): Promise<void> {
    if (this.isSubmitting) return;
    if (this.isUploadingDocCount > 0) {
      const waitMsg = 'กรุณารอสักครู่ ระบบกำลังย่อขนาดรูปเอกสารให้เสร็จก่อนกดยืนยันค่ะ';
      this.step2SubmitError = waitMsg;
      const host = document.getElementById('step2-checklist-container');
      if (host) {
        host.innerHTML = this.renderStep2ChecklistBoxHtml();
      }
      showToast(waitMsg, 'warning');
      requestAnimationFrame(() => {
        document.getElementById('step2-submit-alert')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      });
      return;
    }
    if (!this.validateStep2CustomerInfo()) {
      this.bookingStep = 2;
      this.onStateChange();
      requestAnimationFrame(() => {
        document.getElementById('step2-submit-alert')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      });
      return;
    }
    if (!this.validateBookingInputs(settings)) {
      this.bookingStep = 3;
      this.onStateChange();
      requestAnimationFrame(() => {
        document.getElementById('step2-submit-alert')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      });
      return;
    }

    const cam = this.getSelectedCamera();
    if (cam.isActive === false) {
      this.step2SubmitError = `กล้อง ${cam.name} ปิดรับคิวหน้าเว็บชั่วคราว กรุณาเลือกรุ่นอื่นค่ะ`;
      showToast(this.step2SubmitError, 'warning');
      this.bookingStep = 1;
      this.onStateChange();
      return;
    }

    const maxExtraBat = Math.max(0, Math.min(4, cam.batteriesAvailable - 1));
    if (this.extraBatteries > maxExtraBat) {
      this.extraBatteries = maxExtraBat;
    }

    const pricing = this.computePricing(cam, this.loyaltySummary, settings);

    if (pricing.remainingUnitsForRange === 0 || isCameraLockedUntilReturned(cam, this.getSlots())) {
      this.step2SubmitError = 'กล้องหรือช่วงเวลานี้มีผู้จองเต็มแล้ว กรุณาเลือกวัน เวลา หรือรุ่นกล้องอื่น';
      showToast(this.step2SubmitError, 'error');
      this.bookingStep = 1;
      this.onStateChange();
      return;
    }

    this.step2SubmitError = '';
    this.isSubmitting = true;
    if (triggerBtn) {
      triggerBtn.disabled = true;
      triggerBtn.textContent = 'กำลังออกตั๋ว...';
    }
    try {
      const effectiveAddress =
        this.customerAddress.trim() ||
        (this.handoffMethod === 'pickup' ? 'มารับเองหน้าร้านโคราช (บ้านเลขที่ 90/1)' : '');

      const receipt = await createBookingOrder({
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
        idCardImage: this.isReusingSavedKyc() ? '' : this.idCardImage,
        selfieWithIdImage: this.isReusingSavedKyc() ? '' : this.selfieWithIdImage,
        reuseSavedKyc: this.isReusingSavedKyc(),
        paymentSlipImage: this.paymentSlipImage,
      });

      const wasShipping = this.handoffMethod === 'shipping';
      this.currentReceiptTicket = receipt;
      this.ticketModalTab = 'bill';
      this.handoffModalOpen = true;
      this.condTicketId = `#${receipt.id.toUpperCase()}`;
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
      this.idCardImage = '';
      this.selfieWithIdImage = '';
      this.paymentSlipImage = '';
      this.lastKycLookupPhone = '';
      this.phoneKycVerified = false;
      this.overrideSavedKyc = false;
      this.pointsToRedeem = 0;
      this.useFreeSixth = false;
      this.appliedPromo = null;
      this.promoInput = '';
      this.loyaltySummary = null;
      this.step2SubmitError = '';
      if (receipt.createdSlot) {
        this.onOptimisticSlotAdded?.(receipt.createdSlot);
      }
      void this.onRefreshAvailability?.();
      showToast(
        wasShipping
          ? `ออกตั๋ว ${receipt.id.toUpperCase()} สำเร็จ! บันทึกที่อยู่จัดส่งต่างจังหวัดเรียบร้อย`
          : `ออกตั๋ว ${receipt.id.toUpperCase()} สำเร็จ! ดูรูปจริงตัวกล้องและส่งตั๋ว LINE ได้ทันที`,
        'success',
      );
    } catch (err) {
      const friendly = formatFriendlyError(err, 'ส่งคำสั่งจองไม่สำเร็จ');
      if (
        friendly.includes('ไม่พบสถานะยืนยันบัตรเดิม') ||
        friendly.includes('ไม่พบประวัติยืนยันบัตร')
      ) {
        this.phoneKycVerified = false;
        this.overrideSavedKyc = true;
      }
      this.step2SubmitError = friendly;
      showToast(friendly, 'error');
    } finally {
      this.isSubmitting = false;
      if (triggerBtn) {
        triggerBtn.disabled = false;
      }
      this.onStateChange();
      if (this.step2SubmitError) {
        requestAnimationFrame(() => {
          document.getElementById('step2-submit-alert')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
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
    root.querySelector('#cond-ticket-input')?.addEventListener('input', (e) => {
      this.condTicketId = (e.currentTarget as HTMLInputElement).value;
    });
    root.querySelector('#cond-phone-input')?.addEventListener('input', (e) => {
      this.condPhone = (e.currentTarget as HTMLInputElement).value;
    });
    root.querySelectorAll<HTMLElement>('[data-cond-kind]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const kind = btn.dataset.condKind;
        if (kind === 'pickup' || kind === 'return') {
          this.condKind = kind;
          this.onStateChange();
        }
      });
    });

    const condFileInput = root.querySelector('#cond-portal-file-input') as HTMLInputElement | null;
    condFileInput?.addEventListener('change', async () => {
      if (this.isUploadingCondPhoto) return;
      const file = condFileInput.files?.[0];
      if (!file) return;
      if (!this.condTicketId.trim() || normalizeThaiPhone(this.condPhone).length < 8) {
        condFileInput.value = '';
        showToast('กรุณากรอกรหัสตั๋วและเบอร์โทรที่ใช้จองให้ครบก่อนอัปโหลดรูป', 'warning');
        return;
      }
      this.isUploadingCondPhoto = true;
      this.onStateChange();
      try {
        const { dataUrl, capturedAtIso } = await compressConditionPhotoWithTimestamp(
          file,
          this.condKind,
          560,
          0.48,
          90000,
        );
        const res = await submitConditionPhotoByTicketAndPhone(
          this.condTicketId,
          this.condPhone,
          this.condKind,
          dataUrl,
        );
        const atLabel = formatThaiTimestamp(res.submittedAtIso || capturedAtIso);
        const bothDone = res.hasPickupPhoto && res.hasReturnPhoto;
        this.condPhotoStatusMsg = bothDone
          ? `บันทึกรูปเช็กสภาพกล้องครบทั้ง 2 รูป (ก่อน–หลัง) เรียบร้อยแล้ว (ล่าสุด ${atLabel}) แอดมินจะตรวจคืนมัดจำให้อัตโนมัติ`
          : `บันทึกรูป${this.condKind === 'pickup' ? 'ก่อนใช้ / ก่อนส่ง' : 'หลังใช้ / หลังส่ง'}สำเร็จแล้ว! เวลาที่แนบ: ${atLabel}`;
        showToast(this.condPhotoStatusMsg, 'success');
      } catch (err) {
        showToast(formatFriendlyError(err, 'บันทึกรูปสภาพกล้องไม่สำเร็จ'), 'error');
      } finally {
        condFileInput.value = '';
        this.isUploadingCondPhoto = false;
        this.onStateChange();
      }
    });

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
        } else {
          const currentCam = this.getSelectedCamera();
          const currentIs430F =
            currentCam.id === 'cam_canon_ixy_430f' || currentCam.name.toLowerCase().includes('430');
          if (currentIs430F || !this.selectedCameraId || currentCam.isActive === false) {
            const stdCams = cameras.filter(
              (c) => c.isActive !== false && c.id !== 'cam_canon_ixy_430f' && !c.name.toLowerCase().includes('430'),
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

    // Clear 3-Step navigation (Dates -> Info & Pickup -> Bill Confirmation & Slip)
    root.querySelectorAll<HTMLElement>('[data-go-step]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const rawStep = Number(btn.dataset.goStep);
        const targetStep: 1 | 2 | 3 = rawStep === 3 ? 3 : rawStep === 2 ? 2 : 1;
        if (this.isFormStep()) {
          this.syncStep3FormFields(root);
        }
        if (targetStep >= 2) {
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
              this.handoffMethod === 'shipping' && targetStep === 3
                ? 'ช่วงวันส่งต่างจังหวัดซ้อนกับคิวอื่น (ต้องเผื่อวันส่งก่อน 1 วัน และวันคืน +1 วัน) กรุณาเปลี่ยนวันหรือเลือก Grab/รับเองค่ะ'
                : 'กล้องหรือช่วงวันและเวลาที่เลือกคิวเต็มแล้ว กรุณาเลือกวัน เวลา หรือรุ่นกล้องอื่น';
            this.step2SubmitError = conflictMsg;
            showToast(conflictMsg, 'warning');
            this.bookingStep = targetStep === 3 && this.handoffMethod === 'shipping' ? 2 : 1;
            this.onStateChange();
            return;
          }
        }
        if (targetStep === 3 && !this.validateStep2CustomerInfo()) {
          this.bookingStep = 2;
          this.onStateChange();
          requestAnimationFrame(() => {
            document.getElementById('step2-submit-alert')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
          });
          return;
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
      });
    });

    root.querySelector('#close-price-poster-btn')?.addEventListener('click', () => {
      this.pricePosterModalOpen = false;
      this.onStateChange();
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
        const durationsDesc = [...HOURLY_PACKAGE_DURATIONS].reverse();
        const minFirst = HOURLY_PACKAGE_DURATIONS;
        let pickedDur = 3;
        let snapped = this.findFirstAvailableStartForDuration(cam, this.dateKey, 'hourly', 3, slots);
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
          for (const d of [...HOURLY_PACKAGE_DURATIONS].reverse()) {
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
      formEl.querySelector<HTMLInputElement>('[name="damageLiabilityAccepted"]')?.addEventListener('change', (e) => {
        this.syncStep3FormFields(root);
        this.damageLiabilityAccepted = (e.currentTarget as HTMLInputElement).checked;
        this.step2SubmitError = '';
        this.onStateChange();
      });
      formEl.querySelector<HTMLInputElement>('[name="socialVerifiedAccepted"]')?.addEventListener('change', (e) => {
        this.socialVerifiedAccepted = (e.currentTarget as HTMLInputElement).checked;
        this.refreshStep2ChecklistDom(root);
      });
      formEl.querySelector<HTMLInputElement>('[name="lineContacted"]')?.addEventListener('change', (e) => {
        this.lineContacted = (e.currentTarget as HTMLInputElement).checked;
        this.refreshStep2ChecklistDom(root);
      });
      formEl.querySelector<HTMLInputElement>('[name="rulesAccepted"]')?.addEventListener('change', (e) => {
        this.rulesAccepted = (e.currentTarget as HTMLInputElement).checked;
        this.refreshStep2ChecklistDom(root);
      });
      formEl.querySelector<HTMLInputElement>('[name="pdpaConsentAccepted"]')?.addEventListener('change', (e) => {
        this.pdpaConsentAccepted = (e.currentTarget as HTMLInputElement).checked;
        this.refreshStep2ChecklistDom(root);
      });
      formEl.querySelector<HTMLButtonElement>('#accept-all-bottom-btn')?.addEventListener('click', () => {
        this.syncStep3FormFields(root);
        this.socialVerifiedAccepted = true;
        this.lineContacted = true;
        this.rulesAccepted = true;
        this.pdpaConsentAccepted = true;
        this.step2SubmitError = '';
        this.onStateChange();
      });
      root.querySelector('#step2-checklist-container')?.addEventListener('click', (ev) => {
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
            this.step2SubmitError ? `หมายเหตุระบบ: ${this.step2SubmitError}` : '',
          ].filter(Boolean);
          void copySafe(
            msgLines.join('\n'),
            `คัดลอกข้อมูลคิวแล้ว กดเปิด LINE ${settings.lineId} ส่งให้ร้านพร้อมรูปสลิปได้เลยค่ะ`,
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
        if (this.bookingStep === 2) {
          if (!this.validateStep2CustomerInfo()) {
            this.onStateChange();
            requestAnimationFrame(() => {
              document.getElementById('step2-submit-alert')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
            });
            return;
          }
          this.step2SubmitError = '';
          this.bookingStep = 3;
          this.onStateChange();
          requestAnimationFrame(() => {
            document.getElementById('booking')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
          });
          return;
        }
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

    const guideToLiabilityCheckbox = () => {
      const msg = 'กรุณาติ๊กยอมรับชดใช้ค่าเสียหายในการเช่าด้านบนก่อน จึงจะส่งเอกสารได้';
      this.step2SubmitError = msg;
      const checklistHost = root.querySelector('#step2-checklist-container');
      if (checklistHost) {
        checklistHost.innerHTML = this.renderStep2ChecklistBoxHtml();
      }
      showToast(msg, 'warning');
      const gateBox = root.querySelector('#damage-liability-gate-box') as HTMLElement | null;
      const checkbox = root.querySelector('[name="damageLiabilityAccepted"]') as HTMLInputElement | null;
      if (gateBox) {
        gateBox.scrollIntoView({ behavior: 'smooth', block: 'center' });
        gateBox.classList.add('ring-4', 'ring-[#B9375E]/40');
        setTimeout(() => {
          gateBox.classList.remove('ring-4', 'ring-[#B9375E]/40');
        }, 1800);
      }
      if (checkbox && typeof checkbox.focus === 'function') {
        try {
          checkbox.focus({ preventScroll: true });
        } catch {
          // Ignore focus errors on older WebViews
        }
      }
    };

    root.querySelectorAll<HTMLElement>('[data-locked-upload]').forEach((btn) => {
      btn.addEventListener('click', () => {
        guideToLiabilityCheckbox();
      });
    });

    // Document uploads (hardware-accelerated compression + cross-device WebView fallback)
    root.querySelectorAll<HTMLInputElement>('[data-upload-doc]').forEach((input) => {
      input.addEventListener('change', async () => {
        if (this.isFormStep()) {
          this.syncStep3FormFields(root);
        }
        if (!this.damageLiabilityAccepted) {
          input.value = '';
          guideToLiabilityCheckbox();
          return;
        }
        const file = input.files?.[0];
        if (!file) return;
        const docKey = input.dataset.uploadDoc as 'idCard' | 'selfie' | 'slip';
        const cardLabel = input.closest('label');
        const statusHost = cardLabel?.querySelector('div, span:last-child');
        const prevText = statusHost?.textContent ?? null;
        if (cardLabel) cardLabel.classList.add('opacity-70');
        if (statusHost) statusHost.textContent = 'กำลังย่อขนาดรูป...';
        this.isUploadingDocCount += 1;
        try {
          const compressed = await Promise.race([
            compressImageToDataUrl(file),
            new Promise<string>((_, reject) =>
              setTimeout(
                () =>
                  reject(
                    new Error('ใช้เวลาย่อรูปนานเกินไป กรุณาแคปหน้าจอรูปภาพหรือเลือกไฟล์ JPG แล้วลองใหม่ค่ะ'),
                  ),
                20000,
              ),
            ),
          ]);
          if (!compressed || compressed.length < 20 || !compressed.startsWith('data:image/')) {
            throw new Error('ไฟล์รูปไม่สมบูรณ์ กรุณาเลือกไฟล์ JPG หรือ PNG ใหม่อีกครั้งค่ะ');
          }
          if (docKey === 'idCard') this.idCardImage = compressed;
          if (docKey === 'selfie') this.selfieWithIdImage = compressed;
          if (docKey === 'slip') this.paymentSlipImage = compressed;
          this.step2SubmitError = '';
          showToast('แนบรูปสำเร็จ', 'success');
        } catch (err) {
          if (cardLabel) cardLabel.classList.remove('opacity-70');
          if (statusHost && prevText !== null) statusHost.textContent = prevText;
          const msg = formatFriendlyError(err, 'อัปโหลดรูปไม่สำเร็จ กรุณาลองเลือกไฟล์ JPG หรือ PNG');
          this.step2SubmitError = msg;
          showToast(msg, 'error');
        } finally {
          this.isUploadingDocCount = Math.max(0, this.isUploadingDocCount - 1);
          input.value = '';
          this.onStateChange();
        }
      });
    });

    // Ephemeral Receipt Condition Photo Uploads
    root.querySelectorAll<HTMLInputElement>('[data-upload-receipt-photo]').forEach((input) => {
      input.addEventListener('change', async () => {
        const file = input.files?.[0];
        const ticket = this.currentReceiptTicket;
        const kind = input.dataset.uploadReceiptPhoto as 'pickup' | 'return';
        if (!file || !ticket || (kind !== 'pickup' && kind !== 'return')) return;
        try {
          const { dataUrl, capturedAtIso } = await compressConditionPhotoWithTimestamp(
            file,
            kind,
            560,
            0.48,
            90000,
          );
          const updatedTicket = await uploadReceiptConditionPhotoCustomer(
            ticket.id,
            ticket.receiptToken,
            kind,
            dataUrl,
            ticket,
          );
          const atIso = kind === 'pickup' ? updatedTicket.pickupPhotoAt || capturedAtIso : updatedTicket.returnPhotoAt || capturedAtIso;
          if (kind === 'pickup') {
            updatedTicket.pickupPhotoAt = atIso;
          } else {
            updatedTicket.returnPhotoAt = atIso;
          }
          this.currentReceiptTicket = updatedTicket;
          const atLabel = formatThaiTimestamp(atIso);
          showToast(
            kind === 'pickup'
              ? `แนบรูปก่อนใช้ / ก่อนส่งเรียบร้อยแล้ว (${atLabel}) (อย่าลืมแนบรูปหลังใช้ / หลังส่งเพื่อรับมัดจำ ฿100 คืน)`
              : `แนบรูปหลังใช้ / หลังส่งเรียบร้อยแล้ว (${atLabel}) รอแอดมินตรวจสอบเพื่อโอนคืนมัดจำ ฿100`,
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
