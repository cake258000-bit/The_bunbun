import { waitForAuthReady } from './firebase/config';
import {
  clearTransientCachesSafe,
  DEFAULT_CAMERAS,
  DEFAULT_STORE_SETTINGS,
  fetchAllSlotsAdmin,
  fetchCamerasOnce,
  fetchPromosAdmin,
  fetchPublicAvailabilitySlots,
  fetchStoreSettingsOnce,
  isAdminSessionUnlocked,
  subscribePublicAvailabilitySlots,
  subscribePublicCameras,
  subscribePublicSettings,
} from './services/posService';
import type {
  AvailabilitySlot,
  CameraItem,
  PromoCode,
  PublicAvailabilitySlot,
  StorePublicSettings,
} from './types/pos';
import { AdminController } from './ui/AdminView';
import { CustomerController } from './ui/CustomerView';
import { escapeHtml, formatFriendlyError, showToast } from './ui/helpers';
import { disposeCameraXRStage } from './xr/CameraStage';

function installGlobalErrorBoundary(onCleanup?: () => void): void {
  if (typeof window === 'undefined') return;
  let lastToastAt = 0;

  const notifyOnce = (err: unknown) => {
    const now = Date.now();
    if (now - lastToastAt < 3500) return;
    lastToastAt = now;
    showToast(formatFriendlyError(err, 'เกิดข้อผิดพลาดชั่วคราว กรุณาลองใหม่อีกครั้ง'), 'warning');
  };

  window.addEventListener('error', (event) => {
    notifyOnce(event.error || event.message);
  });

  window.addEventListener('unhandledrejection', (event) => {
    event.preventDefault();
    notifyOnce(event.reason);
  });

  window.addEventListener('beforeunload', () => {
    disposeCameraXRStage();
    onCleanup?.();
  });
}

class BunnyCammyPOSApp {
  private root: HTMLElement;
  private cameras: CameraItem[] = DEFAULT_CAMERAS;
  private camerasSeeded = true;
  private publicSlots: PublicAvailabilitySlot[] = [];
  private adminSlots: AvailabilitySlot[] = [];
  private adminPromos: PromoCode[] = [];
  private settings: StorePublicSettings = DEFAULT_STORE_SETTINGS;

  private adminCtrl: AdminController;
  private customerCtrl: CustomerController;
  private renderScheduled = false;
  private liveUnsubscribers: Array<() => void> = [];

  constructor(root: HTMLElement) {
    this.root = root;

    this.adminCtrl = new AdminController(
      () => this.cameras,
      () =>
        isAdminSessionUnlocked()
          ? this.adminSlots
          : (this.publicSlots as unknown as AvailabilitySlot[]),
      () => this.settings,
      () => (isAdminSessionUnlocked() ? this.adminPromos : []),
      () => this.scheduleRender(),
      (opts) => this.loadPublicData(opts),
    );

    this.customerCtrl = new CustomerController(
      () => this.cameras,
      () => this.camerasSeeded,
      () => this.publicSlots,
      () => this.settings,
      () => {
        void this.adminCtrl.openHiddenGate();
      },
      () => this.scheduleRender(),
      () => this.loadPublicData({ availability: true }),
      (slot) => this.addOptimisticPublicSlot(slot),
    );

    installGlobalErrorBoundary(() => this.disposeLiveSubscriptions());
    this.startLivePublicSubscriptions();
    void this.loadPublicData();
    this.bindHiddenAdminShortcut();
    this.bindForegroundRefresh();
    this.scheduleRender();
  }

  private addOptimisticPublicSlot(slot: PublicAvailabilitySlot): void {
    if (!this.publicSlots.some((s) => s.id === slot.id)) {
      this.publicSlots = [slot, ...this.publicSlots];
    }
    this.scheduleRender();
  }

  private bindForegroundRefresh(): void {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    window.addEventListener('online', () => {
      void this.loadPublicData({ cameras: true, availability: true, settings: true });
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        void this.loadPublicData({ cameras: true, availability: true, settings: true });
      }
    });
  }

  private scheduleBackgroundRender(): void {
    if (!this.adminCtrl.isAdminConsoleActive() && this.customerCtrl.shouldDeferBackgroundRender()) {
      return;
    }
    this.scheduleRender();
  }

  private startLivePublicSubscriptions(): void {
    this.disposeLiveSubscriptions();

    const unsubCams = subscribePublicCameras(
      (res) => {
        this.cameras = res.cameras;
        this.camerasSeeded = res.seeded;
        this.scheduleBackgroundRender();
      },
      (err) => {
        showToast(formatFriendlyError(err, 'ซิงก์ข้อมูลกล้องเรียลไทม์ไม่สำเร็จ'), 'warning');
      },
    );

    const unsubSlots = subscribePublicAvailabilitySlots(
      (slots, rawSlots) => {
        this.publicSlots = slots;
        if (isAdminSessionUnlocked()) {
          this.adminSlots = rawSlots;
        }
        this.customerCtrl.ensureValidInitialSlot();
        this.scheduleBackgroundRender();
      },
      (err) => {
        showToast(formatFriendlyError(err, 'ซิงก์ตารางคิวเรียลไทม์ไม่สำเร็จ'), 'warning');
      },
    );

    const unsubSettings = subscribePublicSettings(
      (settings) => {
        this.settings = settings;
        this.scheduleBackgroundRender();
      },
      (err) => {
        showToast(formatFriendlyError(err, 'ซิงก์ตั้งค่าร้านเรียลไทม์ไม่สำเร็จ'), 'warning');
      },
    );

    this.liveUnsubscribers = [unsubCams, unsubSlots, unsubSettings];
  }

  private disposeLiveSubscriptions(): void {
    this.customerCtrl.dispose();
    for (const unsub of this.liveUnsubscribers) {
      try {
        unsub();
      } catch {
        // Ignore cleanup errors
      }
    }
    this.liveUnsubscribers = [];
  }

  private async loadPublicData(force?: {
    cameras?: boolean;
    availability?: boolean;
    settings?: boolean;
    promos?: boolean;
  }): Promise<void> {
    const tasks: Promise<void>[] = [];

    if (!force || force.cameras) {
      tasks.push(
        fetchCamerasOnce()
          .then((res) => {
            this.cameras = res.cameras;
            this.camerasSeeded = res.seeded;
          })
          .catch((e) => {
            showToast(formatFriendlyError(e, 'โหลดข้อมูลกล้องไม่สำเร็จ'), 'warning');
          }),
      );
    }

    if (!force || force.availability) {
      tasks.push(
        fetchPublicAvailabilitySlots()
          .then((slots) => {
            this.publicSlots = slots;
          })
          .catch((e) => {
            showToast(formatFriendlyError(e, 'โหลดตารางคิวว่างไม่สำเร็จ'), 'warning');
          }),
      );
      if (isAdminSessionUnlocked()) {
        tasks.push(
          fetchAllSlotsAdmin()
            .then((slots) => {
              this.adminSlots = slots;
            })
            .catch(() => {
              this.adminSlots = [];
            }),
        );
      } else {
        this.adminSlots = [];
      }
    }

    if (!force || force.settings) {
      tasks.push(
        fetchStoreSettingsOnce()
          .then((settings) => {
            this.settings = settings;
          })
          .catch((e) => {
            showToast(formatFriendlyError(e, 'โหลดตั้งค่าร้านไม่สำเร็จ'), 'warning');
          }),
      );
    }

    if (force?.promos || isAdminSessionUnlocked()) {
      if (isAdminSessionUnlocked()) {
        tasks.push(
          fetchPromosAdmin()
            .then((promos) => {
              this.adminPromos = promos;
            })
            .catch(() => {
              this.adminPromos = [];
            }),
        );
      } else {
        this.adminPromos = [];
      }
    }

    await Promise.all(tasks);
    this.scheduleBackgroundRender();
  }

  private bindHiddenAdminShortcut() {
    window.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.altKey) && e.shiftKey && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        void this.adminCtrl.openHiddenGate();
      }
    });

    const params = new URLSearchParams(window.location.search);
    if (params.get('portal') === 'staff' || window.location.hash === '#bunny-admin') {
      void waitForAuthReady().then(() => this.adminCtrl.openHiddenGate());
    }
  }

  private scheduleRender() {
    if (this.renderScheduled) return;
    this.renderScheduled = true;
    requestAnimationFrame(() => {
      this.renderScheduled = false;
      this.render();
    });
  }

  private renderFallbackBoundary(err: unknown) {
    const message = formatFriendlyError(err, 'ระบบแสดงผลขัดข้องชั่วคราว');
    this.root.innerHTML = `
      <div class="min-h-screen bg-[#FCF0F4] text-[#23191E] flex items-center justify-center p-4">
        <div class="w-full max-w-md rounded-3xl border border-[#DFB9C7] bg-white p-6 space-y-4 text-center shadow-lg">
          <p class="text-xs font-semibold text-[#9E2B4D]">thebunny cammy · ระบบป้องกันหน้าจอค้าง</p>
          <h1 class="font-display text-xl font-bold text-[#23191E]">ขออภัย หน้าเว็บขัดข้องชั่วคราว</h1>
          <p class="text-xs text-[#5A444E] leading-relaxed break-words">${escapeHtml(message)}</p>
          <div class="flex flex-col sm:flex-row gap-2.5 pt-2">
            <button type="button" id="boundary-reload-btn" class="flex-1 min-h-[44px] rounded-full bg-[#B9375E] px-4 py-2.5 text-xs font-semibold text-white hover:bg-[#9E2B4D]">
              โหลดหน้าใหม่
            </button>
            <button type="button" id="boundary-clear-cache-btn" class="flex-1 min-h-[44px] rounded-full border border-[#DFB9C7] bg-white px-4 py-2.5 text-xs font-semibold text-[#23191E] hover:border-[#B9375E]">
              ล้างแคชชั่วคราว (ไม่ลบคิว)
            </button>
          </div>
        </div>
      </div>
    `;
    this.root.querySelector('#boundary-reload-btn')?.addEventListener('click', () => {
      window.location.reload();
    });
    this.root.querySelector('#boundary-clear-cache-btn')?.addEventListener('click', () => {
      clearTransientCachesSafe();
      window.location.reload();
    });
  }

  private render() {
    try {
      if (this.adminCtrl.isAdminConsoleActive()) {
        this.root.innerHTML = this.adminCtrl.renderAdminConsole();
        this.adminCtrl.bindEvents(this.root);
      } else {
        this.customerCtrl.syncActiveFormState(this.root);
        const activeEl = document.activeElement as HTMLInputElement | HTMLTextAreaElement | null;
        const focusName =
          activeEl &&
          this.root.contains(activeEl) &&
          (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA') &&
          activeEl.getAttribute('type') !== 'file' &&
          activeEl.getAttribute('type') !== 'checkbox'
            ? activeEl.getAttribute('name')
            : null;
        const focusId = !focusName && activeEl && this.root.contains(activeEl) ? activeEl.id || null : null;
        const selStart =
          activeEl && typeof activeEl.selectionStart === 'number' ? activeEl.selectionStart : null;
        const selEnd =
          activeEl && typeof activeEl.selectionEnd === 'number' ? activeEl.selectionEnd : null;

        this.root.innerHTML =
          this.customerCtrl.render() + this.adminCtrl.renderGateModal();
        this.customerCtrl.bindEvents(this.root);
        this.adminCtrl.bindEvents(this.root);

        if (focusName || focusId) {
          const nextEl = (
            focusName
              ? this.root.querySelector(`[name="${focusName}"]`)
              : this.root.querySelector(`#${focusId}`)
          ) as HTMLInputElement | HTMLTextAreaElement | null;
          if (nextEl && typeof nextEl.focus === 'function') {
            nextEl.focus({ preventScroll: true });
            if (selStart !== null && selEnd !== null && typeof nextEl.setSelectionRange === 'function') {
              try {
                nextEl.setSelectionRange(selStart, selEnd);
              } catch {
                // Ignore selection errors on tel/number inputs
              }
            }
          }
        }
      }
    } catch (err) {
      this.renderFallbackBoundary(err);
    }
  }
}

document.addEventListener('DOMContentLoaded', () => {
  const appRoot = document.getElementById('app');
  if (appRoot) {
    new BunnyCammyPOSApp(appRoot);
  }
});
