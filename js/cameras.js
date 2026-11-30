import * as THREE from 'three/webgpu';
import { NYC_LANDMARKS } from './city-config.js';

// Scenic cameras frame Miami landmarks by their positions (city-config.js)
const LM = (id) => NYC_LANDMARKS.find((l) => l.id === id) || { x: 0, z: 0 };

// Chase, action, cockpit, fixed-location and aerial cameras, with mouse/touch orbit and zoom.

const CAMERA_PRESETS = [
  { id: 'chase',       name: '3rd-Person Chase',         category: 'follow', fov: 56 },
  { id: 'action',      name: 'Low-Angle Action',         category: 'follow', fov: 60 },
  { id: 'pov',         name: 'First-Person / Cockpit',   category: 'follow', fov: 68 },
  { id: 'centralPark', name: 'Bayfront Park & the Bay',       category: 'scenic', fov: 52 },
  { id: 'fifthAve',    name: 'Biscayne Blvd Palms',   category: 'scenic', fov: 48 },
  { id: 'timesSquare', name: 'Brickell Ave Canyon',  category: 'scenic', fov: 58 },
  { id: 'chryslerGCT', name: 'Freedom Tower', category: 'scenic', fov: 50 },
  { id: 'observatory', name: 'Panorama Tower Rooftop',   category: 'scenic', fov: 52 },
  { id: 'bryantPark',  name: 'Miami River Mouth',       category: 'scenic', fov: 52 },
  { id: 'waterfront',  name: 'Skyline from Biscayne Bay',     category: 'scenic', fov: 46 },
  { id: 'drone',       name: 'Auto-Director Aerial',     category: 'scenic', fov: 50 }
];

// Degrees the chase & action cameras widen their field of view by per m/s, and at most (reached at 40 m/s, a little
// over the taxi's top speed)
const SPEED_FOV = 0.35;
const SPEED_FOV_MAX = 14;

class CameraSystem {
  constructor(domElement, controllerManager) {
    this.domElement = domElement;
    this.controllerManager = controllerManager;

    this.camera = new THREE.PerspectiveCamera(
      56,
      window.innerWidth / window.innerHeight,
      0.35,
      60000 // at 1:1 the boroughs & harbor run out ~20-40 km to the fogged horizon (reversed float depth keeps precision)
    );

    this.activePresetId = 'chase';
    this.orbitYawOffset = 0.0;
    this.orbitPitchOffset = 0.09;
    this.zoomMultiplier = 1.0;
    this.isDragging = false;
    this.userOrbitTimer = 0;

    this.currentPos = new THREE.Vector3(0, 10, 380);
    this.currentLookAt = new THREE.Vector3(0, 8, 440);
    this.initialized = false;

    // Follow cameras (chase / action) are smoothed relative to the followed entity, see update()
    this.followEntity = null;
    this.followOffset = new THREE.Vector3();
    this.followLookOffset = new THREE.Vector3();
    this.followBaseY = 0;
    this.smoothedSpeed = 0;
    this._desiredPos = new THREE.Vector3();
    this._desiredLook = new THREE.Vector3();

    this.bindPointerControls();
  }

  bindPointerControls() {
    const canvas = this.domElement;
    const pointers = new Map();
    canvas.style.touchAction = 'none';
    // Pressing on the city must take the keyboard: preventDefault() below also cancels the browser's focus change, which
    // inside an <iframe> would leave the keys going to the embedding page
    canvas.tabIndex = -1;
    canvas.style.outline = 'none';
    canvas.addEventListener('pointerdown', () => {
      if (document.activeElement !== canvas) canvas.focus({ preventScroll: true });
    });

    canvas.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || pointers.size >= 2) return;
      // Only two touch pointers may share a gesture; mouse and pen drags stay independent.
      if (pointers.size && (e.pointerType !== 'touch' || pointers.values().next().value.type !== 'touch')) return;
      e.preventDefault();
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });
      canvas.setPointerCapture(e.pointerId);
      this.isDragging = true;
      this.userOrbitTimer = 4.0;
    });

    canvas.addEventListener('pointermove', (e) => {
      const pointer = pointers.get(e.pointerId);
      if (!pointer) return;
      e.preventDefault();
      const dx = e.clientX - pointer.x;
      const dy = e.clientY - pointer.y;
      const pair = pointers.size === 2 ? [...pointers.values()] : null;
      const previousDistance = pair ? Math.hypot(pair[0].x - pair[1].x, pair[0].y - pair[1].y) : 0;
      pointer.x = e.clientX;
      pointer.y = e.clientY;

      if (pair) {
        const distance = Math.hypot(pair[0].x - pair[1].x, pair[0].y - pair[1].y);
        if (previousDistance > 1 && distance > 1) {
          this.zoomMultiplier = Math.max(0.45, Math.min(2.4, this.zoomMultiplier * previousDistance / distance));
        }
      } else {
        this.orbitYawOffset -= dx * 0.0065;
        this.orbitPitchOffset = Math.max(-0.32, Math.min(0.68, this.orbitPitchOffset + dy * 0.005));
      }
      this.userOrbitTimer = 4.0;
    });

    const releasePointer = (id) => {
      if (!pointers.delete(id)) return;
      this.isDragging = pointers.size > 0;
      if (canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
    };
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      canvas.addEventListener(type, (e) => releasePointer(e.pointerId));
    }
    const clearPointers = () => {
      for (const id of pointers.keys()) releasePointer(id);
    };
    this._clearPointers = clearPointers;
    window.addEventListener('blur', clearPointers);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) clearPointers();
    });

    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.zoomMultiplier = Math.max(0.45, Math.min(2.4, this.zoomMultiplier + e.deltaY * 0.001));
    }, { passive: false });
  }

  setCameraPreset(presetId, snapImmediately = false) {
    const preset = CAMERA_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    this.activePresetId = preset.id;
    this.camera.fov = preset.fov;
    this.camera.updateProjectionMatrix();
    if (snapImmediately) {
      this.initialized = false;
    }
  }

  applyGamepadInput(lookX, lookY, zoom, dt) {
    if (!(dt > 0) || !Number.isFinite(dt)) return;
    if (this.activePresetId !== 'chase' && this.activePresetId !== 'pov') return;
    // POV uses the orbit angles, but only chase renders a zoomed camera distance.
    if (this.activePresetId !== 'chase') zoom = 0;
    if (!lookX && !lookY && !zoom) return;
    this.orbitYawOffset -= lookX * 2.0 * dt;
    this.orbitPitchOffset = Math.max(-0.32, Math.min(0.68, this.orbitPitchOffset + lookY * 1.25 * dt));
    this.zoomMultiplier = Math.max(0.45, Math.min(2.4, this.zoomMultiplier + zoom * 0.9 * dt));
    this.userOrbitTimer = 4.0;
  }

  resetOrbit() {
    this.orbitYawOffset = 0;
    this.orbitPitchOffset = 0.09;
    this.zoomMultiplier = 1;
    this.userOrbitTimer = 0;
  }

  resetForTeleport() {
    // Arrive with a fresh chase view, without carrying a previous drive or gesture into the destination.
    this._clearPointers();
    this.isDragging = false;
    this.resetOrbit();
    this.smoothedSpeed = 0;
    this.followEntity = null;
    this.followOffset.set(0, 0, 0);
    this.followLookOffset.set(0, 0, 0);
    this.followBaseY = 0;
    this.setCameraPreset('chase', true);
  }

  getActivePreset() {
    return CAMERA_PRESETS.find((p) => p.id === this.activePresetId) || CAMERA_PRESETS[0];
  }

  onResize(width, height) {
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
  }

  update(dt, elapsed) {
    const entity = this.controllerManager.getActiveEntity();
    const desiredPos = this._desiredPos;
    const desiredLook = this._desiredLook;

    if (this.userOrbitTimer > 0 && !this.isDragging) {
      this.userOrbitTimer = Math.max(0, this.userOrbitTimer - dt);
    }

    if (!this.isDragging && this.userOrbitTimer <= 0 && Math.abs(entity.speed) > 0.5) {
      this.orbitYawOffset -= Math.round(this.orbitYawOffset / (Math.PI * 2)) * (Math.PI * 2);
      this.orbitYawOffset += (0.0 - this.orbitYawOffset) * (1 - Math.exp(-dt * 2.2));
    }

    // The follow cameras keep their distance and widen their field of view with speed instead, eased so that it
    // opens as the entity speeds up (and narrows as it slows down)
    this.smoothedSpeed += (Math.abs(entity.speed) - this.smoothedSpeed) * (1 - Math.exp(-dt * 3.0));
    const preset = this.getActivePreset();
    const speedFov = this.activePresetId === 'chase' || this.activePresetId === 'action'
      ? Math.min(SPEED_FOV_MAX, this.smoothedSpeed * SPEED_FOV) : 0;
    if (Math.abs(this.camera.fov - (preset.fov + speedFov)) > 0.02) {
      this.camera.fov = preset.fov + speedFov;
      this.camera.updateProjectionMatrix();
    }

    const totalYaw = entity.heading + this.orbitYawOffset;

    switch (this.activePresetId) {
      case 'chase': {
        const dist = entity.chaseDistance * this.zoomMultiplier;
        const height = entity.chaseHeight * this.zoomMultiplier + Math.sin(this.orbitPitchOffset) * dist * 0.85;
        const horizDist = Math.cos(this.orbitPitchOffset) * dist;

        desiredPos.set(
          entity.position.x - Math.sin(totalYaw) * horizDist,
          Math.max(0.65, entity.position.y + height),
          entity.position.z - Math.cos(totalYaw) * horizDist
        );

        // Looks past the entity along the camera's own orbit direction, so dragging the camera around keeps the
        // entity centred (without a drag that is straight ahead of it)
        const lookUpBias = entity.type === 'helicopter' ? 0.2 : (entity.type === 'car' ? 0.52 : 1.55);
        desiredLook.set(
          entity.position.x + Math.sin(totalYaw) * 5.2,
          entity.position.y + entity.cameraTargetOffset.y + lookUpBias,
          entity.position.z + Math.cos(totalYaw) * 5.2
        );
        break;
      }

      case 'action': {
        const sideOffset = entity.type === 'car' ? 2.65 : (entity.type === 'helicopter' ? 4.2 : 0.95);
        const backDist = entity.type === 'car' ? 3.6 : (entity.type === 'helicopter' ? 8.5 : 2.8);
        const lowY = entity.type === 'helicopter' ? entity.position.y + 1.2 : entity.position.y + 0.92;

        desiredPos.set(
          entity.position.x - Math.sin(entity.heading) * backDist + Math.cos(entity.heading) * sideOffset,
          Math.max(0.55, lowY),
          entity.position.z - Math.cos(entity.heading) * backDist - Math.sin(entity.heading) * sideOffset
        );
        desiredLook.set(
          entity.position.x + Math.sin(entity.heading) * 3.2,
          entity.position.y + 1.05,
          entity.position.z + Math.cos(entity.heading) * 3.2
        );
        break;
      }

      case 'pov': {
        let fwdOffset = 0.35;
        let eyeY = 1.68;
        if (entity.type === 'car') {
          fwdOffset = 0.55;
          eyeY = 1.52;
        } else if (entity.type === 'cyclist') {
          fwdOffset = 0.35;
          eyeY = 1.55;
        } else if (entity.type === 'helicopter') {
          fwdOffset = 1.65;
          eyeY = 1.65;
        }

        desiredPos.set(
          entity.position.x + Math.sin(entity.heading) * fwdOffset,
          entity.position.y + eyeY,
          entity.position.z + Math.cos(entity.heading) * fwdOffset
        );
        desiredLook.set(
          entity.position.x + Math.sin(totalYaw) * 40.0,
          entity.position.y + eyeY + Math.sin(-this.orbitPitchOffset) * 18.0 + 1.5,
          entity.position.z + Math.cos(totalYaw) * 40.0
        );
        break;
      }

      case 'centralPark': {
        // Above Bayfront Park's palms, looking east over the lawn to Biscayne Bay
        const sway = Math.sin(elapsed * 0.22) * 3.5;
        const p = LM('bayfront');
        desiredPos.set(p.x - 160 + sway, 24.0, p.z + 40);
        desiredLook.set(p.x + 400, 4.0, p.z - 120);
        break;
      }

      case 'fifthAve': {
        // Biscayne Blvd at street level, looking south down the palm-lined boulevard into Downtown
        const sway = Math.sin(elapsed * 0.25) * 1.8;
        const p = LM('freedom');
        desiredPos.set(p.x - 70 + sway, 6.5, p.z + 40);
        desiredLook.set(p.x - 120, 60.0, p.z + 900);
        break;
      }

      case 'timesSquare': {
        // Brickell Ave between its towers, looking north toward the river and Downtown
        const sway = Math.sin(elapsed * 0.3) * 3.0;
        const p = LM('panorama');
        desiredPos.set(p.x - 60 + sway, 5.5, p.z + 260);
        desiredLook.set(p.x - 260, 70.0, p.z - 600);
        break;
      }

      case 'chryslerGCT': {
        // Looking up at the Freedom Tower from across Biscayne Blvd
        const sway = Math.cos(elapsed * 0.22) * 2.5;
        const p = LM('freedom');
        desiredPos.set(p.x + 110 + sway, 9.5, p.z + 60);
        desiredLook.set(p.x, 45.0, p.z);
        break;
      }

      case 'observatory': {
        // Panorama Tower's roof, panning across Downtown, the river and the bay to the north
        const pan = Math.sin(elapsed * 0.18) * 260.0;
        const p = LM('panorama');
        desiredPos.set(p.x, 262.0, p.z);
        desiredLook.set(p.x + pan, 90.0, p.z - 1400);
        break;
      }

      case 'bryantPark': {
        // Over the Miami River near its mouth, looking upriver between Downtown and Brickell
        const sway = Math.sin(elapsed * 0.25) * 1.5;
        const p = LM('riverwalk');
        desiredPos.set(p.x + 420, 14.0 + sway, p.z + 40);
        desiredLook.set(p.x - 300, 30.0, p.z - 20);
        break;
      }

      case 'waterfront': {
        // Out over Biscayne Bay, looking back west at the Downtown & Brickell skyline
        const drift = Math.sin(elapsed * 0.15) * 60.0;
        const p = LM('bayfront');
        desiredPos.set(p.x + 1500, 45.0, p.z + 500 + drift);
        desiredLook.set(p.x - 400, 110.0, p.z + 300);
        break;
      }

      case 'drone': {
        const angle = elapsed * 0.07 + 0.65;
        const radius = 900.0 + Math.sin(elapsed * 0.23) * 160.0;
        const alt = 300.0 + Math.cos(elapsed * 0.19) * 80.0;
        const c = LM('miamitower');
        desiredPos.set(Math.cos(angle) * radius + c.x, alt, Math.sin(angle) * radius + c.z + 300);
        desiredLook.set(c.x, 110.0, c.z + 300);
        break;
      }
    }

    // A cut-scene's shot (arrest.js): { pos, look } in place of the camera's own framing
    if (this.cinematic) {
      desiredPos.copy(this.cinematic.pos);
      desiredLook.copy(this.cinematic.look);
    }

    if (!this.initialized || this.activePresetId === 'pov') {
      this.currentPos.copy(desiredPos);
      this.currentLookAt.copy(desiredLook);
      this.initialized = true;
      this.followEntity = null; // the follow cameras re-anchor from here
    } else if (this.activePresetId === 'chase' || this.activePresetId === 'action') {
      // Smoothed in the followed entity's frame rather than in world space. A world-space follower trails a moving
      // target by a distance that depends on the frame time (about speed x dt), so with uneven frame times the camera
      // surged back and forth behind an accelerating or fast car. Relative to the entity a steady drive keeps the
      // camera steady, while turns, orbit drags & zoom are still eased. The entity's height is eased in world space
      // (curbs, park lawns, jumps, the helicopter climbing).
      if (this.followEntity !== entity) {
        // preset or mode switch: start from where the camera is and glide over to the new framing
        this.followEntity = entity;
        this.followBaseY = entity.position.y;
        this.followOffset.subVectors(this.currentPos, entity.position);
        this.followLookOffset.subVectors(this.currentLookAt, entity.position);
      }
      const k = 1 - Math.exp(-dt * 8.5);
      this.followBaseY += (entity.position.y - this.followBaseY) * k;
      this.followOffset.lerp(desiredPos.sub(entity.position), k);
      this.followLookOffset.lerp(desiredLook.sub(entity.position), k);
      this.currentPos.set(entity.position.x, this.followBaseY, entity.position.z).add(this.followOffset);
      this.currentLookAt.set(entity.position.x, this.followBaseY, entity.position.z).add(this.followLookOffset);
      this.currentPos.y = Math.max(0.55, this.currentPos.y);
    } else {
      this.followEntity = null;
      const k = 1 - Math.exp(-dt * 8.5);
      this.currentPos.lerp(desiredPos, k);
      this.currentLookAt.lerp(desiredLook, k);
    }

    this.camera.position.copy(this.currentPos);
    this.camera.lookAt(this.currentLookAt);
  }
}

export { CAMERA_PRESETS, CameraSystem };
