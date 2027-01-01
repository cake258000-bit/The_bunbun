import * as THREE from 'three';
import * as xb from 'xrblocks';
import type { CameraItem } from '../types/pos';
import { getCameraRateSummary, showToast } from '../ui/helpers';

interface CameraPalette {
  body: number;
  accent: number;
  grip: number;
  roughness: number;
  metalness: number;
}

function getCameraModelPalette(cam: CameraItem): CameraPalette {
  const id = (cam.id || '').toLowerCase();
  const name = (cam.name || '').toLowerCase();

  if (id.includes('ixy_430f') || name.includes('430f')) {
    return { body: 0xe39eb4, accent: 0xf4cdd9, grip: 0xd1829b, roughness: 0.28, metalness: 0.62 };
  }
  if (id.includes('a2400') || name.includes('a2400')) {
    return { body: 0x1e1d22, accent: 0x35333c, grip: 0x131216, roughness: 0.42, metalness: 0.35 };
  }
  if (id.includes('ixus_115_hs_black') || (id.includes('115') && (name.includes('เทา') || name.includes('ดำ')))) {
    return { body: 0x3f3f46, accent: 0x71717a, grip: 0x27272a, roughness: 0.3, metalness: 0.62 };
  }
  if (id.includes('ixus_115') || name.includes('115')) {
    return { body: 0x1d4ed8, accent: 0x3b82f6, grip: 0x173da6, roughness: 0.24, metalness: 0.68 };
  }
  if (id.includes('ixus_80') || name.includes('80 is')) {
    return { body: 0xdab4c0, accent: 0xebd2da, grip: 0xc295a3, roughness: 0.3, metalness: 0.65 };
  }
  if (id.includes('ixus_900') || name.includes('900 ti')) {
    return { body: 0xc8beb0, accent: 0xe2dbd0, grip: 0xaba092, roughness: 0.26, metalness: 0.78 };
  }
  if (id.includes('a495') || name.includes('a495')) {
    return { body: 0xb91c1c, accent: 0xdc2626, grip: 0x222026, roughness: 0.28, metalness: 0.45 };
  }
  if (id.includes('470') || name.includes('470')) {
    return { body: 0xd5b8c2, accent: 0xead7de, grip: 0xbc9ba7, roughness: 0.28, metalness: 0.68 };
  }
  if (id.includes('ixus_160') || name.includes('160')) {
    return { body: 0x18181b, accent: 0x3f3f46, grip: 0x0f0f12, roughness: 0.32, metalness: 0.45 };
  }
  if (id.includes('a2300') || name.includes('2300')) {
    return { body: 0xe5e7eb, accent: 0xf4f4f5, grip: 0x3f3f46, roughness: 0.28, metalness: 0.6 };
  }
  if (id.includes('iphone_xr')) {
    return { body: 0xf4f4f5, accent: 0xd4d4d8, grip: 0xe4e4e7, roughness: 0.18, metalness: 0.4 };
  }
  if (id.includes('iphone_7')) {
    return { body: 0xe8c3ba, accent: 0xf5ddd7, grip: 0xd8a89d, roughness: 0.24, metalness: 0.65 };
  }
  if (
    id.includes('ixy_25') ||
    id.includes('ixy_digital_500') ||
    id.includes('500') ||
    id.includes('750') ||
    id.includes('970') ||
    id.includes('950')
  ) {
    return { body: 0xd1d5db, accent: 0xe5e7eb, grip: 0x9ca3af, roughness: 0.24, metalness: 0.78 };
  }
  if (cam.category === 'Retro Film-Look') {
    return { body: 0xd4d4d8, accent: 0xf4f4f5, grip: 0xa1a1aa, roughness: 0.25, metalness: 0.75 };
  }
  if (cam.category === 'Street Pocket') {
    return { body: 0x26242b, accent: 0xf472b6, grip: 0x18171c, roughness: 0.38, metalness: 0.45 };
  }
  return { body: 0xe39eb4, accent: 0xff4d8d, grip: 0x26202a, roughness: 0.3, metalness: 0.6 };
}

class BunnyCameraStageScript extends xb.Script {
  private cameraRig = new THREE.Group();
  private bodyMat?: THREE.MeshStandardMaterial;
  private accentMat?: THREE.MeshStandardMaterial;
  private gripMat?: THREE.MeshStandardMaterial;
  private infoCard?: xb.UICard;
  private titleText?: xb.UIText;
  private specText?: xb.UIText;
  private priceText?: xb.UIText;
  private statusText?: xb.UIText;
  private isDragging = false;
  private lastPointerX = 0;
  private lastPointerY = 0;
  private targetRotationY = 0.32;
  private targetRotationX = 0.04;
  private autoSpin = true;

  init() {
    this.add(new THREE.HemisphereLight(0xffe4ef, 0x1f1924, 2.4));

    const keyLight = new THREE.DirectionalLight(0xffffff, 2.6);
    keyLight.position.set(1.6, 2.6, 2.4);
    this.add(keyLight);

    const fillLight = new THREE.DirectionalLight(0xfff1f5, 1.3);
    fillLight.position.set(-1.8, 1.2, 1.8);
    this.add(fillLight);

    const pinkRim = new THREE.PointLight(0xff4d8d, 2.8, 6);
    pinkRim.position.set(-1.2, 1.5, -1.0);
    this.add(pinkRim);

    this.buildProceduralCamera();
    this.cameraRig.position.set(0, 1.38, -0.92);
    this.add(this.cameraRig);

    this.buildSpatialCard();
  }

  private buildProceduralCamera() {
    this.bodyMat = new THREE.MeshStandardMaterial({
      color: 0xe39eb4,
      roughness: 0.28,
      metalness: 0.62,
    });
    this.accentMat = new THREE.MeshStandardMaterial({
      color: 0xf4cdd9,
      roughness: 0.25,
      metalness: 0.7,
    });
    this.gripMat = new THREE.MeshStandardMaterial({
      color: 0xd1829b,
      roughness: 0.45,
      metalness: 0.3,
    });
    const chromeMat = new THREE.MeshStandardMaterial({
      color: 0xefefef,
      roughness: 0.16,
      metalness: 0.9,
    });
    const darkMetalMat = new THREE.MeshStandardMaterial({
      color: 0x18181b,
      roughness: 0.38,
      metalness: 0.45,
    });
    const flashMat = new THREE.MeshStandardMaterial({
      color: 0xfefce8,
      emissive: 0xfff7ed,
      emissiveIntensity: 0.45,
      roughness: 0.15,
      metalness: 0.1,
    });
    const lcdMat = new THREE.MeshStandardMaterial({
      color: 0x1f2937,
      emissive: 0x3b1e2e,
      emissiveIntensity: 0.55,
      roughness: 0.1,
      metalness: 0.2,
    });
    const glassMat = new THREE.MeshPhysicalMaterial({
      color: 0x090d1c,
      roughness: 0.04,
      metalness: 0.15,
      transmission: 0.28,
      clearcoat: 1.0,
    });

    // Horizontal compact body core + rounded left/right edges
    const mainW = 0.27;
    const mainH = 0.195;
    const mainD = 0.082;
    const edgeRadius = mainD / 2;

    const coreBody = new THREE.Mesh(new THREE.BoxGeometry(mainW, mainH, mainD), this.bodyMat);
    this.cameraRig.add(coreBody);

    const leftRound = new THREE.Mesh(
      new THREE.CylinderGeometry(edgeRadius, edgeRadius, mainH, 28),
      this.bodyMat,
    );
    leftRound.position.set(-mainW / 2, 0, 0);
    this.cameraRig.add(leftRound);

    const rightRound = new THREE.Mesh(
      new THREE.CylinderGeometry(edgeRadius, edgeRadius, mainH, 28),
      this.gripMat,
    );
    rightRound.position.set(mainW / 2, 0, 0);
    this.cameraRig.add(rightRound);

    // Top trim plate
    const topTrim = new THREE.Mesh(
      new THREE.BoxGeometry(mainW + 0.02, 0.016, mainD * 0.92),
      this.accentMat,
    );
    topTrim.position.set(0, mainH / 2 + 0.004, 0);
    this.cameraRig.add(topTrim);

    // Subtle front finger grip strip
    const gripBar = new THREE.Mesh(
      new THREE.BoxGeometry(0.018, 0.125, 0.014),
      chromeMat,
    );
    gripBar.position.set(-0.115, -0.005, mainD / 2 + 0.003);
    this.cameraRig.add(gripBar);

    // Telescoping Canon Zoom Lens (horizontal right-of-center / centered classic look)
    const lensX = 0.028;
    const lensY = -0.006;
    const baseRing = new THREE.Mesh(
      new THREE.CylinderGeometry(0.072, 0.074, 0.018, 48),
      chromeMat,
    );
    baseRing.rotation.x = Math.PI / 2;
    baseRing.position.set(lensX, lensY, mainD / 2 + 0.007);
    this.cameraRig.add(baseRing);

    const outerBarrel = new THREE.Mesh(
      new THREE.CylinderGeometry(0.058, 0.06, 0.038, 44),
      chromeMat,
    );
    outerBarrel.rotation.x = Math.PI / 2;
    outerBarrel.position.set(lensX, lensY, mainD / 2 + 0.024);
    this.cameraRig.add(outerBarrel);

    const accentRing = new THREE.Mesh(
      new THREE.TorusGeometry(0.058, 0.004, 16, 48),
      this.accentMat,
    );
    accentRing.position.set(lensX, lensY, mainD / 2 + 0.042);
    this.cameraRig.add(accentRing);

    const innerBarrel = new THREE.Mesh(
      new THREE.CylinderGeometry(0.046, 0.048, 0.026, 40),
      darkMetalMat,
    );
    innerBarrel.rotation.x = Math.PI / 2;
    innerBarrel.position.set(lensX, lensY, mainD / 2 + 0.039);
    this.cameraRig.add(innerBarrel);

    const lensGlass = new THREE.Mesh(
      new THREE.SphereGeometry(0.038, 32, 24, 0, Math.PI * 2, 0, Math.PI * 0.35),
      glassMat,
    );
    lensGlass.rotation.x = Math.PI / 2;
    lensGlass.position.set(lensX, lensY, mainD / 2 + 0.036);
    this.cameraRig.add(lensGlass);

    // Front Xenon Flash + AF Assist + Viewfinder
    const flashWindow = new THREE.Mesh(new THREE.BoxGeometry(0.052, 0.022, 0.008), flashMat);
    flashWindow.position.set(0.095, 0.068, mainD / 2 + 0.002);
    this.cameraRig.add(flashWindow);

    const flashFrame = new THREE.Mesh(
      new THREE.BoxGeometry(0.056, 0.026, 0.004),
      chromeMat,
    );
    flashFrame.position.set(0.095, 0.068, mainD / 2 + 0.0005);
    this.cameraRig.add(flashFrame);

    const afSensor = new THREE.Mesh(new THREE.CylinderGeometry(0.008, 0.008, 0.006, 20), darkMetalMat);
    afSensor.rotation.x = Math.PI / 2;
    afSensor.position.set(-0.048, 0.066, mainD / 2 + 0.002);
    this.cameraRig.add(afSensor);

    // Top Shutter Button + Zoom Lever + Power Button
    const shutterBase = new THREE.Mesh(
      new THREE.CylinderGeometry(0.022, 0.024, 0.008, 28),
      chromeMat,
    );
    shutterBase.position.set(-0.088, mainH / 2 + 0.013, 0.006);
    this.cameraRig.add(shutterBase);

    const shutterBtn = new THREE.Mesh(
      new THREE.CylinderGeometry(0.015, 0.015, 0.012, 28),
      chromeMat,
    );
    shutterBtn.position.set(-0.088, mainH / 2 + 0.018, 0.006);
    this.cameraRig.add(shutterBtn);

    const powerBtn = new THREE.Mesh(
      new THREE.CylinderGeometry(0.01, 0.01, 0.008, 24),
      darkMetalMat,
    );
    powerBtn.position.set(-0.036, mainH / 2 + 0.013, -0.008);
    this.cameraRig.add(powerBtn);

    // Rear 3.0" LCD Screen + Control Dial (visible when rotated to the back)
    const lcdBezel = new THREE.Mesh(new THREE.BoxGeometry(0.185, 0.135, 0.006), darkMetalMat);
    lcdBezel.position.set(-0.035, -0.004, -mainD / 2 - 0.002);
    this.cameraRig.add(lcdBezel);

    const lcdScreen = new THREE.Mesh(new THREE.PlaneGeometry(0.172, 0.122), lcdMat);
    lcdScreen.rotation.y = Math.PI;
    lcdScreen.position.set(-0.035, -0.004, -mainD / 2 - 0.0055);
    this.cameraRig.add(lcdScreen);

    const controlWheel = new THREE.Mesh(
      new THREE.CylinderGeometry(0.03, 0.03, 0.008, 28),
      chromeMat,
    );
    controlWheel.rotation.x = Math.PI / 2;
    controlWheel.position.set(0.105, -0.012, -mainD / 2 - 0.003);
    this.cameraRig.add(controlWheel);

    // Sleek Turntable Pedestal
    const pedestal = new THREE.Mesh(
      new THREE.CylinderGeometry(0.24, 0.26, 0.018, 48),
      new THREE.MeshStandardMaterial({
        color: 0x1a1520,
        roughness: 0.28,
        metalness: 0.48,
      }),
    );
    pedestal.position.set(0, -0.128, 0);
    this.cameraRig.add(pedestal);
  }

  private buildSpatialCard() {
    this.infoCard = new xb.UICard({
      size: { width: 0.56, height: 'auto' },
      manipulation: true,
      edge: true,
      style: {
        flexDirection: 'column',
        gap: 10,
        padding: 20,
        backgroundColor: '#141218',
        borderRadius: 20,
      },
    });
    this.infoCard.position.set(0, 1.04, -0.92);

    this.titleText = new xb.UIText({
      text: 'thebunny cammy',
      style: { fontSize: 24, color: '#ff4d8d' },
    });
    this.specText = new xb.UIText({
      text: 'Digital Camera Showcase',
      style: { fontSize: 15, color: '#e4d8e0' },
    });
    this.priceText = new xb.UIText({
      text: 'Hourly & Daily Rental',
      style: { fontSize: 18, color: '#ffffff' },
    });
    this.statusText = new xb.UIText({
      text: 'Turntable: Rotating',
      style: { fontSize: 14, color: '#a1a1aa' },
    });

    const toggleSpinBtn = new xb.UIButton({
      label: 'Toggle Turntable',
      style: {
        backgroundColor: '#ff4d8d',
        color: '#09090b',
        borderRadius: 10,
      },
      onClick: () => {
        this.toggleSpin();
      },
    });

    this.infoCard.add(
      this.titleText,
      this.specText,
      this.priceText,
      this.statusText,
      toggleSpinBtn,
    );
    this.add(this.infoCard);
  }

  setCamera(cam: CameraItem) {
    if (this.titleText) this.titleText.text = cam.name;
    if (this.specText) this.specText.text = cam.specs;
    if (this.priceText) {
      const summary = getCameraRateSummary(cam);
      this.priceText.text = `${summary.minHourlyPrice} THB/${summary.minHourlyLabel}  |  ${summary.oneDayPrice} THB/day`;
    }
    if (this.statusText) {
      this.statusText.text =
        cam.isActive === false
          ? 'Status: Queue Paused (Closed)'
          : `Stock: ${cam.availableUnits}/${cam.totalUnits} units  |  Batteries: ${cam.batteriesAvailable}/${cam.batteriesTotal}`;
    }

    const pal = getCameraModelPalette(cam);
    if (this.bodyMat) {
      this.bodyMat.color.set(pal.body);
      this.bodyMat.roughness = pal.roughness;
      this.bodyMat.metalness = pal.metalness;
    }
    if (this.accentMat) {
      this.accentMat.color.set(pal.accent);
    }
    if (this.gripMat) {
      this.gripMat.color.set(pal.grip);
    }
  }

  setPresetAngle(view: 'front' | 'back') {
    this.autoSpin = false;
    this.targetRotationY = view === 'front' ? 0.28 : Math.PI + 0.2;
    this.targetRotationX = 0.05;
  }

  toggleSpin(): boolean {
    this.autoSpin = !this.autoSpin;
    if (this.statusText) {
      this.statusText.text = this.autoSpin ? 'Turntable: Rotating' : 'Turntable: Paused';
    }
    return this.autoSpin;
  }

  bindPointer(canvas: HTMLCanvasElement, signal: AbortSignal) {
    canvas.addEventListener(
      'pointerdown',
      (e) => {
        this.isDragging = true;
        this.lastPointerX = e.clientX;
        this.lastPointerY = e.clientY;
        this.autoSpin = false;
      },
      { signal },
    );
    window.addEventListener(
      'pointermove',
      (e) => {
        if (!this.isDragging) return;
        const dx = e.clientX - this.lastPointerX;
        const dy = e.clientY - this.lastPointerY;
        this.lastPointerX = e.clientX;
        this.lastPointerY = e.clientY;
        this.targetRotationY += dx * 0.012;
        this.targetRotationX = Math.max(-0.45, Math.min(0.45, this.targetRotationX + dy * 0.008));
      },
      { signal },
    );
    window.addEventListener(
      'pointerup',
      () => {
        this.isDragging = false;
      },
      { signal },
    );
  }

  update() {
    if (this.autoSpin) {
      this.targetRotationY += 0.008;
    }
    this.cameraRig.rotation.y += (this.targetRotationY - this.cameraRig.rotation.y) * 0.12;
    this.cameraRig.rotation.x += (this.targetRotationX - this.cameraRig.rotation.x) * 0.12;
  }
}

let initialized = false;
let stageScript: BunnyCameraStageScript | null = null;
let modalEl: HTMLElement | null = null;
let canvasEl: HTMLCanvasElement | null = null;
let titleEl: HTMLElement | null = null;
let stageAbortController: AbortController | null = null;

function ensurePersistentModal() {
  if (modalEl && canvasEl && titleEl) return;
  modalEl = document.createElement('div');
  modalEl.id = 'xr-studio-persistent-modal';
  modalEl.className =
    'fixed inset-0 z-50 hidden items-center justify-center bg-black/85 backdrop-blur-sm p-3 sm:p-4';
  modalEl.innerHTML = `
    <div class="w-full max-w-4xl max-h-[92dvh] overflow-y-auto rounded-2xl border border-[#FF4D8D]/40 bg-[#121015] p-4 sm:p-5 shadow-2xl space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-3">
        <div class="min-w-0">
          <p class="text-xs text-[#FF4D8D]">โมเดลกล้อง 3D &amp; WebXR (สีตามรุ่นจริง)</p>
          <h3 id="xr-persistent-title" class="font-display text-base sm:text-lg font-semibold text-white truncate">thebunny cammy</h3>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <button id="xr-view-front-btn" class="min-h-[38px] rounded-xl border border-white/15 px-3 py-1.5 text-xs text-zinc-200 hover:border-[#FF4D8D]">
            ด้านหน้า
          </button>
          <button id="xr-view-back-btn" class="min-h-[38px] rounded-xl border border-white/15 px-3 py-1.5 text-xs text-zinc-200 hover:border-[#FF4D8D]">
            ด้านหลังจอ
          </button>
          <button id="xr-toggle-spin-btn" class="min-h-[38px] rounded-xl border border-white/15 px-3 py-1.5 text-xs text-zinc-200 hover:border-[#FF4D8D]">
            หมุน/หยุด
          </button>
          <button id="xr-persistent-enter-btn" class="min-h-[38px] rounded-xl bg-[#FF4D8D] px-4 py-1.5 text-xs font-semibold text-[#09090B] hover:bg-[#FF6BA0]">
            เปิดโหมด WebXR
          </button>
          <button id="xr-persistent-close-btn" class="min-h-[38px] rounded-xl border border-white/15 px-3.5 py-1.5 text-xs text-zinc-300 hover:text-white">
            ปิด
          </button>
        </div>
      </div>
      <div class="relative h-[320px] sm:h-[440px] w-full overflow-hidden rounded-xl border border-white/10 bg-[#070609]">
        <canvas id="xr-persistent-canvas" class="h-full w-full block cursor-grab active:cursor-grabbing touch-none"></canvas>
        <p class="pointer-events-none absolute bottom-3 left-4 right-4 text-xs text-zinc-400">
          ใช้นิ้วหรือเมาส์ลากเพื่อหมุนชมรอบตัวโมเดลกล้อง 3D (ด้านหน้า-ด้านหลังจอ LCD)
        </p>
      </div>
    </div>
  `;
  document.body.appendChild(modalEl);

  canvasEl = modalEl.querySelector('#xr-persistent-canvas') as HTMLCanvasElement;
  titleEl = modalEl.querySelector('#xr-persistent-title') as HTMLElement;

  modalEl.querySelector('#xr-view-front-btn')?.addEventListener('click', () => {
    stageScript?.setPresetAngle('front');
  });

  modalEl.querySelector('#xr-view-back-btn')?.addEventListener('click', () => {
    stageScript?.setPresetAngle('back');
  });

  modalEl.querySelector('#xr-toggle-spin-btn')?.addEventListener('click', () => {
    const spinning = stageScript?.toggleSpin();
    showToast(spinning ? 'กำลังหมุนโชว์โมเดลกล้องอัตโนมัติ' : 'หยุดหมุนอัตโนมัติ (ลากหมุนเองได้)', 'pink');
  });

  modalEl.querySelector('#xr-persistent-close-btn')?.addEventListener('click', () => {
    modalEl?.classList.add('hidden');
    modalEl?.classList.remove('flex');
    try {
      xb.core.renderer?.setAnimationLoop(null);
    } catch {
      // Ignore renderer pause errors
    }
  });

  modalEl.querySelector('#xr-persistent-enter-btn')?.addEventListener('click', async () => {
    const res = await startWebXRSessionFromStage();
    showToast(res.message, res.ok ? 'success' : 'pink');
  });
}

export function disposeCameraXRStage(): void {
  stageAbortController?.abort();
  stageAbortController = null;
  try {
    xb.core.renderer?.setAnimationLoop(null);
  } catch {
    // Ignore renderer stop errors
  }
}

export async function openCameraXRModal(camera: CameraItem): Promise<void> {
  ensurePersistentModal();
  if (!modalEl || !canvasEl || !titleEl) return;

  titleEl.textContent = camera.name;
  modalEl.classList.remove('hidden');
  modalEl.classList.add('flex');

  try {
    if (!initialized) {
      initialized = true;
      stageAbortController?.abort();
      stageAbortController = new AbortController();

      stageScript = new BunnyCameraStageScript();
      xb.add(stageScript);

      const options = new xb.Options();
      options.canvas = canvasEl;
      options.xrButton.enabled = false;
      options.enableSimulator = false;
      options.reticles.enabled = true;
      await xb.init(options);
      stageScript.bindPointer(canvasEl, stageAbortController.signal);

      const resizeToContainer = () => {
        if (!modalEl || modalEl.classList.contains('hidden')) return;
        const parent = canvasEl?.parentElement;
        if (!parent || !xb.core.renderer) return;
        const width = Math.max(280, parent.clientWidth);
        const height = Math.max(220, parent.clientHeight);
        xb.core.camera.aspect = width / height;
        xb.core.camera.updateProjectionMatrix();
        xb.core.renderer.setSize(width, height, false);
      };
      resizeToContainer();
      window.addEventListener('resize', resizeToContainer, {
        signal: stageAbortController.signal,
      });
    } else if (xb.core.renderer && xb.core.scene && xb.core.camera) {
      xb.core.renderer.setAnimationLoop(() => {
        try {
          stageScript?.update();
          xb.core.renderer.render(xb.core.scene, xb.core.camera);
        } catch {
          // Ignore single frame errors
        }
      });
    }

    stageScript?.setCamera(camera);
    requestAnimationFrame(() => {
      if (!modalEl || modalEl.classList.contains('hidden')) return;
      const parent = canvasEl?.parentElement;
      if (parent && xb.core.renderer) {
        const width = Math.max(280, parent.clientWidth);
        const height = Math.max(220, parent.clientHeight);
        xb.core.camera.aspect = width / height;
        xb.core.camera.updateProjectionMatrix();
        xb.core.renderer.setSize(width, height, false);
      }
    });
  } catch {
    initialized = false;
    stageAbortController?.abort();
    stageAbortController = null;
    modalEl.classList.add('hidden');
    modalEl.classList.remove('flex');
    showToast('อุปกรณ์นี้ไม่รองรับโหมดแสดงผล 3D กรุณาดูรูปภาพและสเปกกล้องหน้าร้านแทนค่ะ', 'warning');
  }
}

export async function startWebXRSessionFromStage(): Promise<{ ok: boolean; message: string }> {
  try {
    const manager = xb.core.webXRSessionManager;
    if (!manager || manager.isXRSupported() !== true) {
      return {
        ok: false,
        message: 'เบราว์เซอร์หรืออุปกรณ์นี้ยังไม่รองรับ WebXR (สามารถหมุนชมโมเดล 3D ได้ทันที)',
      };
    }
    await manager.startSession();
    return { ok: true, message: 'กำลังเข้าสู่โหมด WebXR' };
  } catch {
    return {
      ok: false,
      message: 'ไม่สามารถเปิดโหมด WebXR บนอุปกรณ์นี้ได้',
    };
  }
}
