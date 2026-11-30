import * as THREE from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { autoRig } from './auto-rig.js';

// An external glTF / GLB character for the player on foot, loaded from any URL (a CDN serving it with CORS headers).
// The model is scaled to a person's height with its feet on the ground and its front along +z (the way glTF models
// face), and its animation clips (idle / walk / run / jump, found by name) are blended by the walking speed.
// controllers.js hangs it under the walker's root, which follows the player's position & heading.

const CLIP_PATTERNS = {
  idle: /idle|stand|breath|rest|wait/i,
  walk: /walk/i,
  run: /run|jog|sprint/i,
  jump: /jump|fall|air|leap/i
};
// Above this many triangles the model casts no sun shadow (see below)
const SHADOW_TRIANGLE_LIMIT = 200000;
// Downloaded models are kept in the browser's Cache Storage (localStorage holds a few MB of text; models run to tens of
// MB), the last few by URL, so the next visit loads them from disk instead of the network
const CACHE_NAME = 'slop-miami-player-models';
const CACHE_KEEP = 5;
// Speeds (m/s) the clips are authored at, so their feet don't slide: playback rate = speed / authored speed
const AUTHORED_SPEED = { walk: 1.4, run: 5.0 };

async function openCache() {
  try {
    return typeof caches !== 'undefined' ? await caches.open(CACHE_NAME) : null; // (secure contexts only)
  } catch {
    return null;
  }
}

/** The model file's bytes, from the cache or downloaded (and then cached): { buffer, cached } */
async function fetchModelBytes(url, onProgress) {
  const cacheable = /^https?:/.test(url);
  const cache = cacheable ? await openCache() : null;
  const hit = cache ? await cache.match(url).catch(() => null) : null;
  if (hit) {
    const buffer = await hit.arrayBuffer();
    onProgress?.(buffer.byteLength, buffer.byteLength);
    return { buffer, cached: true };
  }
  const res = await fetch(url, { mode: 'cors', credentials: 'omit' });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`.trim());
  const total = Number(res.headers.get('content-length')) || 0;
  let buffer;
  if (res.body && onProgress) {
    const reader = res.body.getReader();
    const chunks = [];
    let loaded = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.byteLength;
      onProgress(loaded, total);
    }
    const bytes = new Uint8Array(loaded);
    let at = 0;
    for (const c of chunks) {
      bytes.set(c, at);
      at += c.byteLength;
    }
    buffer = bytes.buffer;
  } else {
    buffer = await res.arrayBuffer();
  }
  if (cache) {
    try {
      await cache.put(url, new Response(buffer, { headers: { 'content-type': res.headers.get('content-type') || 'model/gltf-binary' } }));
      // keep the most recent few (keys come back oldest first)
      const keys = await cache.keys();
      for (const k of keys.slice(0, Math.max(0, keys.length - CACHE_KEEP))) await cache.delete(k);
    } catch {
      /* out of quota or storage blocked: the model still loads, it just isn't kept */
    }
  }
  return { buffer, cached: false };
}

/** Empties the model cache. Resolves to the number of models removed. */
async function clearPlayerModelCache() {
  const cache = await openCache();
  if (!cache) return 0;
  const keys = await cache.keys();
  for (const k of keys) await cache.delete(k);
  return keys.length;
}

/**
 * Loads the model at `url`. Options: height (m), yaw (rotation in radians so the model faces +z; 'auto' turns a model
 * that is clearly deeper along x than along z, i.e. one facing sideways, by a quarter turn).
 * Resolves to { object, update(dt, speed, airborne), clips: [names], dispose() }.
 */
async function loadPlayerModel(url, { height = 1.78, yaw = 'auto', onProgress = null, rig = true } = {}) {
  const loader = new GLTFLoader();
  loader.setMeshoptDecoder(MeshoptDecoder);
  loader.setCrossOrigin('anonymous');
  const { buffer, cached } = await fetchModelBytes(url, onProgress);
  const gltf = await loader.parseAsync(buffer, THREE.LoaderUtils.extractUrlBase(url));
  const model = gltf.scene || gltf.scenes[0];
  if (!model) throw new Error('the file has no scene');

  // Fit: scale to the height, feet at y = 0, centred over the origin
  model.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(model, true);
  const size = box.getSize(new THREE.Vector3());
  if (!(size.y > 0)) throw new Error('the model has no size');
  const scale = height / size.y;
  const holder = new THREE.Group();
  holder.name = 'PlayerModel';
  const fit = new THREE.Group();
  fit.scale.setScalar(scale);
  fit.position.set(-(box.min.x + box.max.x) / 2 * scale, -box.min.y * scale, -(box.min.z + box.max.z) / 2 * scale);
  fit.add(model);
  const autoYaw = size.z > size.x * 1.5 ? -Math.PI / 2 : 0;
  holder.rotation.y = yaw === 'auto' || !Number.isFinite(yaw) ? autoYaw : yaw;
  holder.add(holder.userData.fit = fit);
  // Heavy models (AI-generated meshes run to millions of triangles) skip the sun's shadow passes, which would draw
  // them again for every cascade; the walker's contact shadow still grounds them
  let triangles = 0;
  model.traverse((o) => {
    if (o.isMesh && o.geometry) triangles += (o.geometry.index ? o.geometry.index.count : o.geometry.attributes.position.count) / 3;
  });
  const castShadow = triangles <= SHADOW_TRIANGLE_LIMIT;
  model.traverse((o) => {
    if (!o.isMesh) return;
    o.castShadow = castShadow;
    o.receiveShadow = true;
    o.frustumCulled = false; // skinned bounds don't follow the animation
  });

  // Animations: pick a clip per role by its name, else none (a static model still stands and turns)
  // A static model (no clips, no skeleton) gets a skeleton & procedural walk from its shape (auto-rig.js)
  let autoRigged = null;
  let hasSkin = false;
  model.traverse((o) => { if (o.isSkinnedMesh) hasSkin = true; });
  if (rig && !gltf.animations.length && !hasSkin) {
    try {
      // the way the model faces in the holder's space: +z, turned back by the holder's yaw
      const forward = new THREE.Vector3(Math.sin(-holder.rotation.y), 0, Math.cos(-holder.rotation.y));
      autoRigged = autoRig(holder, model, forward);
    } catch (e) {
      console.warn(`[player] auto-rig failed: ${e.message}`);
    }
  }
  const mixer = gltf.animations.length ? new THREE.AnimationMixer(model) : null;
  const actions = {};
  if (mixer) {
    for (const [role, re] of Object.entries(CLIP_PATTERNS)) {
      const clip = gltf.animations.find((c) => re.test(c.name) && !Object.values(actions).some((a) => a.getClip() === c));
      if (clip) actions[role] = mixer.clipAction(clip);
    }
    // A single unnamed clip: use it for walking
    if (!Object.keys(actions).length) actions.walk = mixer.clipAction(gltf.animations[0]);
    for (const a of Object.values(actions)) {
      a.enabled = true;
      a.setEffectiveWeight(0);
      a.play();
    }
  }
  const weights = { idle: 0, walk: 0, run: 0, jump: 0 };
  // Static models bob a little while moving so they don't glide
  let bobPhase = 0;

  function update(dt, speed, airborne) {
    const s = Math.abs(speed);
    if (autoRigged) {
      autoRigged.update(dt, speed, airborne);
      return;
    }
    if (!mixer) {
      bobPhase += dt * s * 2.2;
      fit.position.y = -box.min.y * scale + (s > 0.3 ? Math.abs(Math.sin(bobPhase)) * 0.05 : 0);
      return;
    }
    // Target weights: jump while airborne, else idle -> walk -> run by speed (falling back to whatever clips exist)
    const target = { idle: 0, walk: 0, run: 0, jump: 0 };
    if (airborne && actions.jump) target.jump = 1;
    else if (s < 0.3) target[actions.idle ? 'idle' : actions.walk ? 'walk' : 'run'] = 1;
    else if (s < 3.2 || !actions.run) target[actions.walk ? 'walk' : 'run'] = 1;
    else if (s < 4.2 && actions.walk) {
      const t = (s - 3.2) / 1.0;
      target.walk = 1 - t;
      target.run = t;
    } else target.run = 1;
    const k = 1 - Math.exp(-dt * 10);
    for (const role of Object.keys(weights)) {
      weights[role] += (target[role] - weights[role]) * k;
      const a = actions[role];
      if (!a) continue;
      a.setEffectiveWeight(weights[role]);
      if (role === 'walk' || role === 'run') a.timeScale = s > 0.3 ? Math.min(2.2, Math.max(0.5, s / AUTHORED_SPEED[role])) : 1;
    }
    // A model whose only clip stands in for walking: hold it still when standing
    if (!actions.idle && actions.walk && !actions.run) actions.walk.timeScale = s > 0.3 ? actions.walk.timeScale : 0;
    mixer.update(dt);
  }

  return {
    object: holder,
    update,
    clips: gltf.animations.map((c) => c.name),
    rigged: gltf.animations.length ? 'model' : autoRigged ? 'auto' : 'none',
    roles: Object.fromEntries(Object.entries(actions).map(([r, a]) => [r, a.getClip().name])),
    size: { height: size.y, scale },
    yaw: holder.rotation.y,
    triangles: Math.round(triangles),
    cached,
    castShadow,
    dispose() {
      if (mixer) mixer.stopAllAction();
      holder.removeFromParent();
    }
  };
}

export { loadPlayerModel, clearPlayerModelCache };
