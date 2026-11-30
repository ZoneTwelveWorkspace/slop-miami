import * as THREE from 'three/webgpu';

// "Where's my car?": a taxi-yellow arrow floating over the player's head (or over the vehicle they're in) that points
// at one of their vehicles: the taxi, the bike or the helicopter, wherever it was left. main.js sets the target from the
// mode bar's buttons; the arrow steps aside once the vehicle is within reach (the [E] prompt takes over) and the
// guidance ends when the player gets in.

const REACH = 4.5; // m: closer than this, the arrow hides
// Height of the arrow over each entity's origin (m): over a head, a taxi's roof, a rider's helmet, a rotor
const HEIGHT = { person: 2.35, car: 2.6, cyclist: 2.45, helicopter: 4.6 };

function arrowShape() {
  // Flat arrow pointing along +y in the shape's plane (turned to +z below): head 0.5 m wide, 0.95 m long overall
  const s = new THREE.Shape();
  s.moveTo(0, 0.55);
  s.lineTo(0.25, 0.12);
  s.lineTo(0.1, 0.12);
  s.lineTo(0.1, -0.4);
  s.lineTo(-0.1, -0.4);
  s.lineTo(-0.1, 0.12);
  s.lineTo(-0.25, 0.12);
  s.closePath();
  return s;
}

class VehicleGuide {
  constructor(scene, controllerManager) {
    this.controllers = controllerManager;
    this.target = null;
    this.distance = null;
    this.time = 0;

    const geo = new THREE.ExtrudeGeometry(arrowShape(), { depth: 0.08, bevelEnabled: false });
    geo.translate(0, 0, -0.04); // (tip toward +y, faces toward +z: update() turns them each frame)
    const overlay = (color, opacity) => new THREE.MeshBasicNodeMaterial({
      color, transparent: true, opacity, depthTest: false, depthWrite: false
    });
    this.group = new THREE.Group();
    this.group.name = 'VehicleGuideArrow';
    this._basis = new THREE.Matrix4();
    this._dir = new THREE.Vector3();
    this._face = new THREE.Vector3();
    this._side = new THREE.Vector3();
    const outline = new THREE.Mesh(geo, overlay(0x16181d, 0.7));
    outline.scale.setScalar(1.14);
    outline.renderOrder = 998;
    const fill = new THREE.Mesh(geo, overlay(0xffbe14, 0.96));
    fill.renderOrder = 999;
    for (const m of [outline, fill]) {
      m.castShadow = m.receiveShadow = false;
      m.frustumCulled = false;
    }
    this.group.add(outline, fill);
    this.group.visible = false;
    scene.add(this.group);
  }

  /** Point at the taxi ('car'), the bike ('cyclist') or the helicopter; null hides the arrow */
  setTarget(type) {
    this.target = type && this.controllers.entities[type] ? type : null;
    this.distance = null;
    if (!this.target) this.group.visible = false;
  }

  update(dt, camera) {
    this.time += dt;
    const cm = this.controllers;
    // In the vehicle it pointed at: arrived
    if (this.target && cm.activeMode === this.target) this.setTarget(null);
    if (!this.target) return;
    const from = cm.getActiveEntity();
    const to = cm.entities[this.target];
    const dx = to.position.x - from.position.x;
    const dz = to.position.z - from.position.z;
    const flat = Math.hypot(dx, dz);
    this.distance = Math.hypot(flat, to.position.y - from.position.y);
    // Within reach on foot the [E] prompt shows the way; otherwise float over the player and point
    const near = cm.activeMode === 'person' && cm.nearestVehicle()?.type === this.target;
    this.group.visible = !near && this.distance > REACH;
    if (!this.group.visible) return;
    const y = from.position.y + (HEIGHT[cm.activeMode] ?? 2.4) + Math.sin(this.time * 3.2) * 0.07;
    this.group.position.set(from.position.x, y, from.position.z);
    // The tip points at the vehicle (tilting down toward one well below, e.g. the helicopter seen from the air); the
    // arrow turns about that line to face the camera as squarely as it can, so it reads from the chase camera behind
    // the player rather than showing its thin edge
    const pitch = Math.max(-1.0, Math.min(1.0, Math.atan2(to.position.y - y + 1.0, Math.max(flat, 1))));
    const d = this._dir.set(dx / flat * Math.cos(pitch), Math.sin(pitch), dz / flat * Math.cos(pitch));
    const n = this._face.copy(camera.position).sub(this.group.position);
    n.addScaledVector(d, -n.dot(d));
    if (n.lengthSq() < 0.04) n.set(0, 1, 0).addScaledVector(d, -d.y); // looking straight down the arrow: lie flat
    n.normalize();
    const side = this._side.crossVectors(d, n);
    this.group.quaternion.setFromRotationMatrix(this._basis.makeBasis(side, d, n));
    const pulse = 1 + Math.sin(this.time * 6.4) * 0.05;
    this.group.scale.setScalar(pulse * (cm.activeMode === 'helicopter' ? 2.2 : cm.activeMode === 'car' ? 1.4 : 1));
    // (main.js turns the scene's automatic matrix updates off and updates only the moving objects it knows of)
    this.group.updateMatrixWorld(true);
  }
}

export { VehicleGuide };
