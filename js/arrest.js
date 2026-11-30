// The arrest cut-scene (police.js arrests the player). The controls go and the screen dips to black; it comes back on
// a camera beside the police car, black bars & "Arrested" over it: the player, out of their vehicle, has turned their
// back on the car, hands up. An officer gets out on their side and steps up behind them, the other walks round the
// front of the car to stand guard; the player's hands go behind their back and the officer's onto them. Then it fades
// to black, the police are gone, and the player stands there, free again.

import { PersonCrowd, PersonRig } from './pedestrians.js';
import { polygonContains } from './building-collision.js';

const UNIFORM = { top: 'TEE', topColor: 0x1b2538, legsColor: 0x161c2a, shoeColor: 0x121212 };
const WALK = 2.3; // m/s the officers walk at
const BEHIND = 0.72; // m behind the player the officer stops
const OUT = 2.5; // m from the police car's side the player stands
const FADE = 0.25; // s down to black at the start
const SHOT = 4.3; // m from the player to the camera

const ease = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));
const ground = (cm, x, z) => cm.getGroundHeight(x, z, 'person');

class ArrestScene {
  /**
   * scene: where the officers are drawn; controllers & cameraSystem: the player's (controls locked, camera taken over
   * while it plays); traffic: for the cars the player shouldn't be put down in; onModeChange(): the player was taken out
   * of their vehicle
   */
  constructor(scene, controllers, cameraSystem, traffic, { onModeChange } = {}) {
    this.controllers = controllers;
    this.cameraSystem = cameraSystem;
    this.traffic = traffic;
    this.onModeChange = onModeChange;
    // (drawn from the first frame, empty, so their shaders compile behind the loading screen)
    this.crowd = new PersonCrowd(2, { farDistance: Infinity });
    scene.add(...this.crowd.meshes);
    this.officers = [0, 1].map((k) => ({
      rig: new PersonRig({ seed: 31.7 + k * 12.9, scale: 1.02 - k * 0.03, girth: 1.06, hair: 0.05, uniform: UNIFORM }),
      x: 0, z: 0, heading: 0, face: 0, path: [], k: 0, start: 0, shown: false, arms: { mode: 'hold', w: 0 }
    }));
    this.active = false;
    this.t = 0;
    this.pose = { mode: 'up', w: 0 }; // the player's arms (controllers.js poseCharacters)
    this.shot = { pos: { x: 0, y: 0, z: 0 }, look: { x: 0, y: 0, z: 0 } };
    this.contact = { nx: 0, nz: 0, depth: 0 };
    this.el = document.getElementById('arrest-overlay');
    this.elFade = this.el?.querySelector('.cut-fade');
  }

  /** Play it, police car `car` (traffic.js vehicle) making the arrest; onDone() once the screen is black at the end */
  start(car, onDone) {
    if (this.active) return;
    this.active = true;
    this.t = 0;
    this.car = car;
    this.onDone = onDone;
    this.ready = false;
    this.finished = false;
    this.controllers.setInputLocked(true);
    document.body.classList.add('in-cutscene');
  }

  // Under the black: out of the vehicle, put down beside the police car, the officers at its doors, the camera set
  setUp() {
    const cm = this.controllers;
    const car = this.car;
    if (cm.activeMode !== 'person') {
      cm.getActiveEntity().speed = 0;
      cm.interact();
      this.onModeChange?.();
    }
    const p = cm.entities.person;
    const h = car.yaw + (car.yawOffset || 0);
    const fx = Math.sin(h), fz = Math.cos(h);
    const lx = fz, lz = -fx; // the car's left
    const at = (along, left) => [car.x + fx * along + lx * left, car.z + fz * along + lz * left];
    // the side the player is on, unless there's no room there
    let side = (p.position.x - car.x) * lx + (p.position.z - car.z) * lz >= 0 ? 1 : -1;
    if (!this.clearAt(...at(0.2, side * (car.halfWidth + OUT)), car) && this.clearAt(...at(0.2, -side * (car.halfWidth + OUT)), car)) side = -side;
    const [sx, sz] = at(0.2, side * (car.halfWidth + OUT));
    cm.teleportActiveTo(sx, sz, Math.atan2(sx - car.x, sz - car.z));
    const px = p.position.x, pz = p.position.z;
    let ax = px - car.x, az = pz - car.z;
    const d = Math.hypot(ax, az) || 1;
    ax /= d;
    az /= d;
    this.away = Math.atan2(ax, az);
    p.heading = this.away;
    p.speed = 0;
    p.armPose = this.pose;
    this.pose.mode = 'up';
    this.pose.w = 0;

    // Officer 1 out of the door on the player's side, up behind them; officer 2 out of the other, round the front of the
    // car (or the back, if there's no room in front) to stand guard beside them
    const [A, B] = this.officers;
    const behind = [px - ax * BEHIND, pz - az * BEHIND];
    this.walk(A, [at(0.35, side * (car.halfWidth + 0.5)), behind], this.away, 0.65);
    const end = this.clearAt(...at(car.half + 0.9, 0), car) || !this.clearAt(...at(-car.half - 0.9, 0), car) ? 1 : -1;
    const ex = end * (car.half + 0.9);
    const guard = [px + fx * end * 1.5 + ax * 0.4, pz + fz * end * 1.5 + az * 0.4];
    this.walk(B, [at(-0.1, -side * (car.halfWidth + 0.5)), at(ex, -side * (car.halfWidth + 0.4)),
      at(ex, side * (car.halfWidth + 0.4)), guard], Math.atan2(px - guard[0], pz - guard[1]), 0.75);
    A.arms.w = B.arms.w = 0;

    // When it all happens: officer 1 there, the hands come down & go behind the back, held a moment, fade out
    const reach = Math.hypot(behind[0] - A.path[0][0], behind[1] - A.path[0][1]);
    this.tUp = 0.45;
    this.tDown = Math.max(A.start + reach / WALK + 0.25, 1.5);
    this.tBack = this.tDown + 0.3;
    this.tOut = this.tBack + 1.9;
    this.tBlack = this.tOut + 0.7;
    this.tEnd = this.tBlack + 0.9;

    // The camera in front of the player and off to one side, to see their face & the officer behind them
    this.shotAngle = this.away + 1.1;
    for (const turn of [1.1, -1.1, 1.6, -1.6, 0.6, -0.6]) {
      const a = this.away + turn;
      const cx = px + Math.sin(a) * SHOT, cz = pz + Math.cos(a) * SHOT;
      if (this.clearAt(cx, cz, null, 0.6) && this.lineClear(cx, cz, px, pz)) {
        this.shotAngle = a;
        break;
      }
    }
    this.cameraSystem.cinematic = this.shot;
    this.placeShot();
    this.cameraSystem.initialized = false; // (a cut, not a glide)
    this.el?.classList.add('bars', 'title');
    this.ready = true;
  }

  walk(o, path, face, start) {
    o.path = path;
    o.k = 1;
    [o.x, o.z] = path[0];
    o.heading = Math.atan2(path[1][0] - o.x, path[1][1] - o.z);
    o.face = face;
    o.start = start;
    o.shown = true;
    o.rig.reset(o.x, o.z, o.heading, ground, this.controllers);
  }

  // No building, and no car but `except`, within r m of (x, z)
  clearAt(x, z, except = null, r = 1.2) {
    const cm = this.controllers;
    for (const c of cm.nearColliders(x, z, r)) {
      if (cm.sphereContact(c, x, 1, z, r, this.contact)) return false;
      if (c.polygon && polygonContains(c.polygon, x, z)) return false;
    }
    for (const v of this.traffic.cars) {
      if (v !== except && (v.edge || v.parked || v.chasing) && Math.hypot(v.x - x, v.z - z) < v.half + r) return false;
    }
    return true;
  }

  // Nothing solid about head height on the line between two points
  lineClear(ax, az, bx, bz) {
    const cm = this.controllers;
    const n = Math.ceil(Math.hypot(bx - ax, bz - az) / 0.75);
    for (let k = 1; k < n; k++) {
      const x = ax + ((bx - ax) * k) / n, z = az + ((bz - az) * k) / n;
      for (const c of cm.nearColliders(x, z, 0.5)) if (cm.sphereContact(c, x, 1.6, z, 0.3, this.contact)) return false;
    }
    return true;
  }

  // The camera drifting slowly round and in on the player
  placeShot() {
    const p = this.controllers.entities.person.position;
    const s = Math.max(0, this.t - FADE);
    const a = this.shotAngle + 0.03 * s;
    const dist = SHOT - 0.12 * s;
    this.shot.pos.x = p.x + Math.sin(a) * dist;
    this.shot.pos.y = p.y + 1.55 - 0.04 * s;
    this.shot.pos.z = p.z + Math.cos(a) * dist;
    this.shot.look.x = p.x - Math.sin(this.away) * 0.4;
    this.shot.look.y = p.y + 0.75;
    this.shot.look.z = p.z - Math.cos(this.away) * 0.4;
  }

  // Each frame, after the controllers have posed the player
  update(dt) {
    const crowd = this.crowd;
    crowd.begin();
    if (this.active) this.play(Math.min(dt, 0.05));
    if (this.active && this.ready) {
      for (const o of this.officers) {
        if (!o.shown) continue;
        if (this.t >= o.start) {
          // along the path, then turning to face
          let step = WALK * Math.min(dt, 0.05);
          while (step > 0 && o.k < o.path.length) {
            const [tx, tz] = o.path[o.k];
            const dx = tx - o.x, dz = tz - o.z, d = Math.hypot(dx, dz);
            if (d <= step) {
              o.x = tx;
              o.z = tz;
              o.k++;
              step -= d;
            } else {
              o.x += (dx / d) * step;
              o.z += (dz / d) * step;
              o.heading = Math.atan2(dx, dz);
              step = 0;
            }
          }
          if (o.k >= o.path.length) o.heading = o.face;
        }
        o.rig.update(dt, o.x, o.z, o.heading, ground, this.controllers);
        o.rig.holdArms(o.arms.mode, o.arms.w);
        crowd.add(o.rig, 0);
      }
    }
    crowd.end();
  }

  play(dt) {
    this.t += dt;
    const t = this.t;
    if (!this.ready && t >= FADE) this.setUp();
    if (this.ready && !this.finished) {
      // Hands up, then down and behind the back; the officer's hands onto them
      const back = ease((t - this.tBack) / 0.5);
      if (back > 0) {
        this.pose.mode = 'back';
        this.pose.w = back;
      } else {
        this.pose.mode = 'up';
        this.pose.w = ease((t - this.tUp) / 0.55) * (1 - ease((t - this.tDown) / 0.3));
      }
      this.officers[0].arms.w = ease((t - this.tBack + 0.1) / 0.5);
      this.placeShot();
      if (t >= this.tBlack) this.finish();
    }
    // Black at the start and the end, the scene in between
    let black;
    if (t < FADE) black = t / FADE;
    else if (t < FADE + 0.35) black = 1 - (t - FADE) / 0.35;
    else if (!this.finished) black = this.ready ? ease((t - this.tOut) / (this.tBlack - this.tOut)) : 1;
    else black = t < this.tBlack + 0.3 ? 1 : 1 - (t - this.tBlack - 0.3) / 0.6;
    if (this.elFade) this.elFade.style.opacity = Math.max(0, Math.min(1, black)).toFixed(3);
    if (this.finished && t >= this.tEnd) {
      this.active = false;
      if (this.elFade) this.elFade.style.opacity = '0';
    }
  }

  // Under the black at the end: the officers gone, the player's own again
  finish() {
    this.finished = true;
    for (const o of this.officers) o.shown = false;
    const p = this.controllers.entities.person;
    p.armPose = null;
    this.cameraSystem.cinematic = null;
    this.cameraSystem.initialized = false;
    this.el?.classList.remove('bars', 'title');
    document.body.classList.remove('in-cutscene');
    this.controllers.setInputLocked(false);
    this.onDone?.();
  }
}

export { ArrestScene };
