import * as THREE from 'three/webgpu';

// Automatic rig for a static humanoid model (an AI-generated character standing in an A- or T-pose, no skeleton): finds
// the crotch, knees, ankles, armpits, shoulders, hands, neck & head from the shape of the mesh, builds a skeleton there,
// skins every vertex to its nearest bones of the right body part, and walks / runs / idles it procedurally by speed.
//
// Works in the holder's space (player-model.js): metres, feet on y = 0, the body centred on x = z = 0, `forward` the way
// the model faces. Returns null when the mesh doesn't read as a person with separate legs (a long dress, a car...); the
// caller then falls back to bobbing it.

const MAX_SAMPLES = 90000;
const UP = new THREE.Vector3(0, 1, 0);

/**
 * @param {THREE.Object3D} holder the model's holder (its local space is the rig's space)
 * @param {THREE.Object3D} model the glTF scene under it
 * @param {THREE.Vector3} forward unit vector the model faces, in the holder's space (+z for glTF)
 */
function autoRig(holder, model, forward) {
  const t0 = performance.now();
  holder.updateMatrixWorld(true);
  const toHolder = new THREE.Matrix4().copy(holder.matrixWorld).invert();
  const F = forward.clone().normalize();
  const LAT = new THREE.Vector3().crossVectors(UP, F).normalize(); // rotating about LAT by + tips up toward forward

  const meshes = [];
  model.traverse((o) => {
    if (o.isMesh && !o.isSkinnedMesh && o.geometry?.attributes.position) meshes.push(o);
  });
  if (!meshes.length) return null;

  // ---------------------------------------------------------------------------------------------------------------
  // 1. Sample the surface: (lateral, up, forward) coordinates of up to MAX_SAMPLES vertices
  // ---------------------------------------------------------------------------------------------------------------
  let total = 0;
  for (const m of meshes) total += m.geometry.attributes.position.count;
  const every = Math.max(1, Math.floor(total / MAX_SAMPLES));
  const sa = [], su = [], sf = [];
  const v = new THREE.Vector3();
  const mats = meshes.map((m) => new THREE.Matrix4().multiplyMatrices(toHolder, m.matrixWorld));
  meshes.forEach((m, mi) => {
    const pos = m.geometry.attributes.position;
    for (let i = 0; i < pos.count; i += every) {
      v.fromBufferAttribute(pos, i).applyMatrix4(mats[mi]);
      sa.push(v.dot(LAT));
      su.push(v.y);
      sf.push(v.dot(F));
    }
  });
  const N = su.length;
  let H = 0;
  for (let i = 0; i < N; i++) H = Math.max(H, su[i]);
  if (!(H > 0)) return null;

  // Points bucketed by height (0.005 H bands)
  const BAND = 0.005 * H;
  const bands = Array.from({ length: Math.ceil(H / BAND) + 2 }, () => []);
  for (let i = 0; i < N; i++) bands[Math.max(0, Math.floor(su[i] / BAND))].push(i);
  const slice = (y, tol = 0.008 * H) => {
    const out = [];
    for (let k = Math.max(0, Math.floor((y - tol) / BAND)); k <= Math.min(bands.length - 1, Math.floor((y + tol) / BAND)); k++) {
      for (const i of bands[k]) if (Math.abs(su[i] - y) <= tol) out.push(i);
    }
    return out;
  };
  // Occupancy along the lateral axis (0.01 H bins over ±0.75 H)
  const BIN = 0.01 * H;
  const NB = Math.ceil(1.5 * H / BIN);
  const occupancy = (idx) => {
    const occ = new Uint16Array(NB);
    for (const i of idx) {
      const b = Math.floor((sa[i] + 0.75 * H) / BIN);
      if (b >= 0 && b < NB) occ[b]++;
    }
    return occ;
  };
  const binOf = (a) => Math.floor((a + 0.75 * H) / BIN);
  // The connected run of occupied bins around the body's centre line (one empty bin tolerated): [lo, hi] laterally
  const central = (y, tol) => {
    const occ = occupancy(slice(y, tol));
    const c = binOf(0);
    let start = c;
    if (!occ[c]) {
      let found = -1;
      for (let d = 1; d < 6 && found < 0; d++) {
        if (occ[c - d]) found = c - d;
        else if (occ[c + d]) found = c + d;
      }
      if (found < 0) return null;
      start = found;
    }
    let lo = start, hi = start;
    while (lo > 0 && (occ[lo - 1] || (lo > 1 && occ[lo - 2]))) lo--;
    while (hi < NB - 1 && (occ[hi + 1] || (hi < NB - 2 && occ[hi + 2]))) hi++;
    return { lo: lo * BIN - 0.75 * H, hi: (hi + 1) * BIN - 0.75 * H, half: ((hi - lo + 1) * BIN) / 2 };
  };
  const meanOf = (idx, arr) => (idx.length ? idx.reduce((t, i) => t + arr[i], 0) / idx.length : 0);

  // ---------------------------------------------------------------------------------------------------------------
  // 2. Landmarks
  // ---------------------------------------------------------------------------------------------------------------
  // Crotch: the highest height up from the shins at which the legs are still two (an empty gap on the centre line)
  const legGap = (y) => {
    const occ = occupancy(slice(y, 0.006 * H));
    const c = binOf(0);
    const gap = !occ[c] && !occ[c - 1] && !occ[c + 1];
    let left = 0, right = 0;
    for (let b = c - 18; b < c - 1; b++) left += occ[b] || 0;
    for (let b = c + 2; b <= c + 18; b++) right += occ[b] || 0;
    return gap && left > 0 && right > 0;
  };
  let crotchY = null;
  let run = 0;
  for (let y = 0.12 * H; y < 0.72 * H; y += 0.005 * H) {
    if (legGap(y)) {
      run++;
      crotchY = y;
    } else if (run >= 8) break;
    else run = 0;
  }
  if (!crotchY || run < 8 || crotchY < 0.3 * H) return null;

  const waist = central(crotchY + 0.08 * H, 0.01 * H);
  if (!waist) return null;
  const torsoHalf = waist.half;

  // Armpits: going up from the waist, the first height where the body's central run widens past the torso (the arms
  // join it). Below that, the arms stand apart: an A- or T-pose. No such jump: the arms hang against the body.
  let armpitY = null;
  for (let y = crotchY + 0.1 * H; y < 0.92 * H; y += 0.005 * H) {
    const c = central(y, 0.006 * H);
    if (c && c.half > torsoHalf * 1.45 + 0.03 * H) {
      armpitY = y;
      break;
    }
  }
  // Neck: the narrowest point above the shoulders
  let neckY = null;
  let neckHalf = Infinity;
  for (let y = (armpitY ?? crotchY + 0.35 * H) + 0.06 * H; y < 0.96 * H; y += 0.005 * H) {
    const c = central(y, 0.006 * H);
    if (c && c.half < neckHalf) {
      neckHalf = c.half;
      neckY = y;
    }
  }
  if (!neckY) neckY = 0.83 * H;
  const shoulderY = armpitY ? armpitY + 0.035 * H : neckY - 0.08 * H;
  const chestSlice = central(Math.min(shoulderY, neckY) - 0.06 * H, 0.008 * H) || waist;

  const centreF = (y) => {
    const idx = slice(y, 0.01 * H).filter((i) => Math.abs(sa[i]) < torsoHalf);
    return idx.length ? meanOf(idx, sf) : 0;
  };
  // A joint position in the holder's space from (lateral, up, forward)
  const P = (a, u, f) => new THREE.Vector3().addScaledVector(LAT, a).addScaledVector(UP, u).addScaledVector(F, f);

  const joints = {};
  const hipsY = crotchY + 0.04 * H;
  joints.hips = P(0, hipsY, centreF(hipsY));
  joints.spine = P(0, hipsY + 0.35 * (shoulderY - hipsY), centreF(hipsY + 0.35 * (shoulderY - hipsY)));
  joints.chest = P(0, hipsY + 0.75 * (shoulderY - hipsY), centreF(hipsY + 0.75 * (shoulderY - hipsY)));
  joints.neck = P(0, neckY - 0.015 * H, centreF(neckY));
  joints.head = P(0, neckY + 0.03 * H, centreF(neckY + 0.03 * H));
  joints.top = P(0, H, centreF(neckY + 0.06 * H));

  // Legs: the centre of each leg's cross-section at the hip, knee & ankle
  const legAt = (side, y) => {
    const idx = slice(y, 0.01 * H).filter((i) => sa[i] * side > 0.005 * H && Math.abs(sa[i]) < 0.25 * H);
    return idx.length ? { a: meanOf(idx, sa), f: meanOf(idx, sf) } : null;
  };
  for (const [side, s] of [['L', 1], ['R', -1]]) {
    const top = legAt(s, crotchY - 0.04 * H);
    const knee = legAt(s, crotchY * 0.5);
    const ankle = legAt(s, 0.07 * H);
    if (!top || !knee || !ankle) return null;
    joints[`thigh${side}`] = P(top.a, hipsY, joints.hips.dot(F));
    joints[`shin${side}`] = P(knee.a, crotchY * 0.5, knee.f);
    joints[`foot${side}`] = P(ankle.a, 0.07 * H, ankle.f);
    joints[`toe${side}`] = P(ankle.a, 0.015 * H, ankle.f + 0.075 * H);
  }

  // Arms (only when they stand apart from the body): shoulder at the top of the armpit, hand at the furthest point out
  let arms = false;
  const restArm = {}; // the rotation that lowers each upper arm from the modelled pose toward the body
  if (armpitY) {
    const shoulderLat = Math.max(chestSlice.half * 0.85, torsoHalf);
    for (const [side, s] of [['L', 1], ['R', -1]]) {
      let tip = -1;
      for (let i = 0; i < N; i++) {
        if (su[i] < crotchY * 0.6) continue;
        if (tip < 0 || sa[i] * s > sa[tip] * s) tip = i;
      }
      if (tip < 0 || sa[tip] * s < shoulderLat + 0.1 * H) return finishWithoutArms();
      const S = P(s * shoulderLat, shoulderY, centreF(shoulderY));
      const T = P(sa[tip], su[tip], sf[tip]);
      joints[`upperArm${side}`] = S;
      joints[`foreArm${side}`] = S.clone().lerp(T, 0.47);
      joints[`hand${side}`] = S.clone().lerp(T, 0.83);
      joints[`handTip${side}`] = T;
      // lower the arm to ~12° off the body, about the forward axis (Lat -> Up is positive)
      const d = T.clone().sub(S);
      const dl = d.dot(LAT), du = d.dot(UP);
      const tl = s * Math.sin(0.21), tu = -Math.cos(0.21);
      const angle = Math.atan2(dl * tu - du * tl, dl * tl + du * tu);
      restArm[side] = new THREE.Quaternion().setFromAxisAngle(F, angle * 0.8);
    }
    arms = true;
  }
  return build();

  function finishWithoutArms() {
    arms = false;
    for (const k of Object.keys(joints)) if (/Arm|hand/.test(k)) delete joints[k];
    return build();
  }

  // ---------------------------------------------------------------------------------------------------------------
  // 3. Skeleton (rest rotations all identity: every bone's axes are the holder's)
  // ---------------------------------------------------------------------------------------------------------------
  function build() {
    const parentOf = {
      hips: null, spine: 'hips', chest: 'spine', neck: 'chest', head: 'neck',
      thighL: 'hips', shinL: 'thighL', footL: 'shinL', thighR: 'hips', shinR: 'thighR', footR: 'shinR'
    };
    const segEnd = {
      hips: 'spine', spine: 'chest', chest: 'neck', neck: 'head', head: 'top',
      thighL: 'shinL', shinL: 'footL', footL: 'toeL', thighR: 'shinR', shinR: 'footR', footR: 'toeR'
    };
    if (arms) {
      Object.assign(parentOf, { upperArmL: 'chest', foreArmL: 'upperArmL', handL: 'foreArmL', upperArmR: 'chest', foreArmR: 'upperArmR', handR: 'foreArmR' });
      Object.assign(segEnd, { upperArmL: 'foreArmL', foreArmL: 'handL', handL: 'handTipL', upperArmR: 'foreArmR', foreArmR: 'handR', handR: 'handTipR' });
    }
    const names = Object.keys(parentOf);
    const bones = {};
    for (const name of names) {
      const b = new THREE.Bone();
      b.name = `auto_${name}`;
      bones[name] = b;
    }
    for (const name of names) {
      const parent = parentOf[name];
      const b = bones[name];
      if (parent) {
        bones[parent].add(b);
        b.position.copy(joints[name]).sub(joints[parent]);
      } else {
        holder.add(b);
        b.position.copy(joints[name]);
      }
    }
    const list = names.map((n) => bones[n]);
    // Body part of each bone, for the masks below
    const part = (n) => (/^(thigh|shin|foot)L/.test(n) ? 'legL' : /^(thigh|shin|foot)R/.test(n) ? 'legR'
      : /(upperArm|foreArm|hand)L/.test(n) ? 'armL' : /(upperArm|foreArm|hand)R/.test(n) ? 'armR' : /neck|head/.test(n) ? 'head' : 'torso');
    const segs = names.map((n) => {
      let a = joints[n], b = joints[segEnd[n]];
      if (n === 'hips') a = P(0, crotchY, joints.hips.dot(F)); // the pelvis reaches down to the crotch
      return { a: [a.dot(LAT), a.y, a.dot(F)], b: [b.dot(LAT), b.y, b.dot(F)], part: part(n) };
    });
    const shoulderLat = arms ? Math.abs(joints.upperArmL.dot(LAT)) : Infinity;

    // -------------------------------------------------------------------------------------------------------------
    // 4. Skin weights: inverse distance (^4) to the bones of the vertex's body part, best four, normalised
    // -------------------------------------------------------------------------------------------------------------
    const EPS = 0.015 * H;
    const allowed = (seg, a, u) => {
      switch (seg.part) {
        case 'legL': return u < crotchY + 0.07 * H && a > -0.01 * H;
        case 'legR': return u < crotchY + 0.07 * H && a < 0.01 * H;
        case 'armL': return a > shoulderLat * 0.72 && u > crotchY * 0.5;
        case 'armR': return a < -shoulderLat * 0.72 && u > crotchY * 0.5;
        case 'head': return u > (armpitY ?? neckY - 0.1 * H);
        default: return u > crotchY - 0.07 * H;
      }
    };
    const segDist = (s, a, u, f) => {
      const [ax, ay, az] = s.a, [bx, by, bz] = s.b;
      const dx = bx - ax, dy = by - ay, dz = bz - az;
      const L2 = dx * dx + dy * dy + dz * dz || 1e-9;
      const t = Math.max(0, Math.min(1, ((a - ax) * dx + (u - ay) * dy + (f - az) * dz) / L2));
      return Math.hypot(ax + dx * t - a, ay + dy * t - u, az + dz * t - f);
    };
    const skinned = [];
    meshes.forEach((m, mi) => {
      const pos = m.geometry.attributes.position;
      const n = pos.count;
      const idx = new Uint16Array(n * 4);
      const wts = new Float32Array(n * 4);
      const best = new Float32Array(4), bestI = new Int32Array(4);
      for (let i = 0; i < n; i++) {
        v.fromBufferAttribute(pos, i).applyMatrix4(mats[mi]);
        const a = v.dot(LAT), u = v.y, f = v.dot(F);
        best.fill(0);
        bestI.fill(-1);
        let nearest = -1, nearestD = Infinity;
        for (let s = 0; s < segs.length; s++) {
          const d = segDist(segs[s], a, u, f);
          if (d < nearestD) { nearestD = d; nearest = s; }
          if (!allowed(segs[s], a, u)) continue;
          const w = 1 / ((d + EPS) ** 4);
          // insert into the best four
          for (let k = 0; k < 4; k++) {
            if (w > best[k]) {
              for (let j = 3; j > k; j--) { best[j] = best[j - 1]; bestI[j] = bestI[j - 1]; }
              best[k] = w;
              bestI[k] = s;
              break;
            }
          }
        }
        if (bestI[0] < 0) { best[0] = 1; bestI[0] = nearest; }
        const sum = best[0] + best[1] + best[2] + best[3];
        for (let k = 0; k < 4; k++) {
          idx[i * 4 + k] = Math.max(0, bestI[k]);
          wts[i * 4 + k] = bestI[k] >= 0 ? best[k] / sum : 0;
        }
      }
      m.geometry.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(idx, 4));
      m.geometry.setAttribute('skinWeight', new THREE.Float32BufferAttribute(wts, 4));
      // The mesh becomes a skinned mesh in place
      const sm = new THREE.SkinnedMesh(m.geometry, m.material);
      sm.name = m.name;
      sm.position.copy(m.position);
      sm.quaternion.copy(m.quaternion);
      sm.scale.copy(m.scale);
      sm.castShadow = m.castShadow;
      sm.receiveShadow = m.receiveShadow;
      sm.frustumCulled = false;
      m.parent.add(sm);
      m.removeFromParent();
      skinned.push(sm);
    });
    holder.updateMatrixWorld(true);
    const skeleton = new THREE.Skeleton(list);
    for (const sm of skinned) sm.bind(skeleton, sm.matrixWorld);

    // -------------------------------------------------------------------------------------------------------------
    // 5. Procedural motion by speed: walk -> run cycle, idle breathing, a tuck in the air
    // -------------------------------------------------------------------------------------------------------------
    const legLen = joints.thighL.distanceTo(joints.footL);
    const hipsRest = bones.hips.position.clone();
    const scaleK = H / 1.78;
    const q = new THREE.Quaternion(), q2 = new THREE.Quaternion();
    const elbowAxis = {};
    if (arms) for (const side of ['L', 'R']) elbowAxis[side] = LAT.clone().applyQuaternion(restArm[side].clone().invert());
    let phase = 0, time = 0;
    let walkW = 0, runW = 0, airW = 0; // smoothed blends
    const rot = (bone, axis, angle, then = null) => {
      q.setFromAxisAngle(axis, angle);
      if (then) q.multiply(then);
      bone.quaternion.copy(q);
    };

    function update(dt, speed, airborne) {
      time += dt;
      const s = Math.abs(speed);
      const k = 1 - Math.exp(-dt * 8);
      walkW += (Math.min(1, s / 1.2) - walkW) * k;
      runW += (Math.min(1, Math.max(0, (s - 2.8) / 2.8)) - runW) * k;
      airW += ((airborne ? 1 : 0) - airW) * (1 - Math.exp(-dt * 12));
      const stride = (1.3 + 1.1 * runW) * scaleK; // metres per step
      phase += (dt * s / stride) * Math.PI * Math.sign(speed || 1);

      const swing = (0.42 + 0.3 * runW) * walkW; // thigh swing amplitude (rad)
      const sinP = Math.sin(phase), cosP = Math.cos(phase);
      for (const [side, ph] of [['L', 0], ['R', Math.PI]]) {
        const sp = Math.sin(phase + ph), cp = Math.cos(phase + ph);
        // thigh forward = negative about LAT; knee bends through the swing (foot back = positive)
        const thigh = -swing * sp - airW * 0.45;
        const knee = walkW * (0.12 + (0.75 + 0.6 * runW) * Math.max(0, cp) ** 1.6) + airW * 0.8;
        rot(bones[`thigh${side}`], LAT, thigh);
        rot(bones[`shin${side}`], LAT, knee);
        rot(bones[`foot${side}`], LAT, -(thigh + knee) * 0.55);
      }
      // the hips drop as the legs spread (so the planted foot stays on the ground) and bounce a little more when running
      const spread = Math.max(Math.abs(swing * sinP), Math.abs(swing * Math.sin(phase + Math.PI)));
      bones.hips.position.copy(hipsRest);
      bones.hips.position.y -= legLen * (1 - Math.cos(spread)) * 0.9 + runW * 0.025 * scaleK * Math.abs(cosP) + airW * 0.05 * scaleK;
      // torso: lean into a run, counter-twist the shoulders to the hips, breathe when standing
      const breathe = (1 - walkW) * Math.sin(time * 1.6) * 0.015;
      rot(bones.hips, UP, 0.08 * walkW * sinP);
      rot(bones.spine, LAT, 0.04 * walkW + 0.16 * runW);
      rot(bones.chest, UP, -0.14 * walkW * sinP, q2.setFromAxisAngle(LAT, breathe));
      rot(bones.neck, LAT, -0.1 * runW);
      if (arms) {
        for (const [side, ph] of [['L', Math.PI], ['R', 0]]) {
          const sp = Math.sin(phase + ph);
          // arms swing opposite their leg; forward = negative about LAT
          const armSwing = -(0.28 + 0.45 * runW) * walkW * sp - airW * 0.5;
          rot(bones[`upperArm${side}`], LAT, armSwing, restArm[side]);
          rot(bones[`foreArm${side}`], elbowAxis[side], -(0.18 + 0.9 * runW) * walkW - 0.08);
        }
      }
    }

    console.info(`[player] auto-rigged: ${names.length} bones (${arms ? 'arms apart' : 'arms against the body'}), crotch ${(crotchY / H * 100).toFixed(0)}%, armpits ${armpitY ? (armpitY / H * 100).toFixed(0) + '%' : '—'}, neck ${(neckY / H * 100).toFixed(0)}%, ${total.toLocaleString()} vertices in ${Math.round(performance.now() - t0)} ms`);
    return { update, bones, skeleton, arms, joints };
  }
}

export { autoRig };
