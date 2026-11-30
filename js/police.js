// Wanted level & police chases. Pulling a driver out of their car (carjack.js) or driving into a police car (traffic.js)
// earns a star, up to five. With stars, police cruisers from traffic come after the player: one close by leaves its lane,
// the rest are sent in from out of sight. They take the shortest way by road to where the player was last seen (one-way
// streets or not), drive straight at them once in sight and ram them. Traffic pulls over for them (traffic.js pullOver);
// out of the camera's sight they drive through it. Standing still (or stopped at the wheel) with a police car beside you
// gets you arrested (arrest.js plays it); keeping out of their sight long enough loses them.

const MAX_STARS = 5;
const CHASERS = [0, 2, 3, 4, 5, 6]; // police cars on the chase by stars (as many as the fleet has free)
const REPORT = 8; // s after each crime the police know where the player is, seen or not
const SIGHT = 100; // m a police car sees the player with no building in between
const NEAR_SIGHT = 30; // m it sees them anyway
const LOSE = [0, 14, 18, 22, 26, 30]; // s out of sight before the police give up, by stars
const RAM_SPEED = 2.5; // m/s: a slower knock into a police car is no crime
const RAM_COOLDOWN = 4; // s: one star per crash
const ARREST_REACH = 7; // m between the player and a police car that has (nearly) stopped
const ARREST_SPEED = 2.5; // m/s: the player standing (or stopped at the wheel) about as slowly as this...
const ARREST_TIME = 2; // s: ...for this long is arrested
const HIDDEN_ALTITUDE = 25; // m: a helicopter higher than this can't be seen from the street
// At the wheel: top speed (the player's taxi does 36 m/s), acceleration & braking (m/s²), the sideways acceleration
// the tyres hold, how far the front wheels turn (rad) and how fast (rad/s)
const TOP_SPEED = 30;
const ACCEL = 7;
const BRAKE = 10;
const GRIP = 9;
const LOCK = 0.62;
const STEER_RATE = 2.6;
const SLIDE_FRICTION = 7.5; // m/s² & rad/s², as traffic's
const SPIN_FRICTION = 6;
const DIRECT = 45; // m: within this, in sight, they drive straight at the player instead of along the streets
const SPAWN = [90, 220]; // m by road from the player that cars sent in from out of sight start
const DISPATCH_GAP = 2.5; // s between cars sent in
const TOO_FAR = 380; // m: a chaser left this far behind is sent in again

const wrap = (a) => a - Math.round(a / (Math.PI * 2)) * Math.PI * 2;
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
// The speed from which a chaser still stops in d m (braking well short of its hardest)
const stopping = (d) => Math.min(TOP_SPEED, Math.sqrt(2 * BRAKE * 0.6 * Math.max(0, d)));

// The street graph undirected (chasers ignore one-way signs): per node a flat list of neighbour, length pairs, and
// every street as a segment (node pairs) for "nearest street" questions
function buildGraph(network) {
  const { nodes, edges } = network;
  const index = new Map(nodes.map((n, i) => [n, i]));
  const links = nodes.map(() => []);
  const segs = [];
  const seen = new Set();
  for (const e of edges) {
    const i = index.get(e.from), j = index.get(e.to);
    if (i === undefined || j === undefined || i === j) continue;
    const key = Math.min(i, j) * nodes.length + Math.max(i, j);
    if (seen.has(key)) continue;
    seen.add(key);
    const len = Math.hypot(e.to.x - e.from.x, e.to.z - e.from.z);
    links[i].push(j, len);
    links[j].push(i, len);
    segs.push(i, j);
  }
  return { nodes, links, segs, dist: new Float64Array(nodes.length).fill(Infinity), heap: [] };
}

// The street nearest (x, z): its end nodes, how far along it from i (0-1), its length and the distance to it
const nearestStreet = { i: -1, j: -1, t: 0, len: 0, d: Infinity };
function streetNear(graph, x, z) {
  const { nodes, segs } = graph;
  nearestStreet.i = -1;
  nearestStreet.d = Infinity;
  for (let k = 0; k < segs.length; k += 2) {
    const a = nodes[segs[k]], b = nodes[segs[k + 1]];
    const ex = b.x - a.x, ez = b.z - a.z;
    const len2 = ex * ex + ez * ez;
    const t = clamp(((x - a.x) * ex + (z - a.z) * ez) / len2, 0, 1);
    const d = Math.hypot(a.x + ex * t - x, a.z + ez * t - z);
    if (d < nearestStreet.d) {
      Object.assign(nearestStreet, { i: segs[k], j: segs[k + 1], t, len: Math.sqrt(len2), d });
    }
  }
  return nearestStreet;
}

class Police {
  /**
   * controllers: the player (controllers.js); traffic: traffic.js's system, whose police cars give chase.
   * onArrest(car): the player has been arrested by police car `car`: play it, then call finishArrest(). The police
   * stand still meanwhile. (Without it the stars just go.)
   */
  constructor(controllers, traffic, { onArrest } = {}) {
    this.controllers = controllers;
    this.traffic = traffic;
    this.onArrest = onArrest;
    this.graph = buildGraph(traffic.network);
    this.stars = 0;
    this.arresting = false;
    this.chasers = []; // { v, prev, next, after, roam, direct, clear, losAt, stuck, reverse, body }
    this.clock = 0;
    this.reportUntil = -Infinity; // until when they know where the player is, seen or not (after a crime)
    this.unseen = 0; // s out of every police car's sight
    this.seen = false;
    this.lastX = 0; // where the player was last seen
    this.lastZ = 0;
    this.routeX = Infinity; // where the chasers' way (graph.dist) leads to, and when it was worked out
    this.routeZ = Infinity;
    this.routeAt = -Infinity;
    this.dispatchIn = 0;
    this.arrest = 0;
    this.lastRam = -Infinity;
    this.contact = { nx: 0, nz: 0, depth: 0 };
    this.blocker = { o: null, along: 0, across: 0 };
    traffic.setPoliceHitListener((v, speed, rammed) => {
      if (rammed && speed > RAM_SPEED && this.clock - this.lastRam > RAM_COOLDOWN) {
        this.lastRam = this.clock;
        this.crime('ram');
      }
    });
    // The HUD: stars under the toolbar while wanted (flashing while they search), and what just happened under them
    this.elWanted = document.getElementById('hud-wanted');
    this.elStars = this.elWanted ? [...this.elWanted.querySelectorAll('.wanted-star')] : [];
    this.elNote = document.getElementById('hud-wanted-note');
    this.noteUntil = 0;
    this.shown = { stars: -1, searching: null };
  }

  /** A crime the police hear of: 'carjack' or 'ram' (a police car). One more star, and they know where the player is */
  crime(kind) {
    const was = this.stars;
    this.stars = Math.min(MAX_STARS, this.stars + 1);
    this.reportUntil = this.clock + REPORT;
    this.unseen = 0;
    if (!was) this.dispatchIn = 0.8;
    this.note(kind === 'ram' ? 'Hit a police car' : 'Car theft', true);
  }

  /** The arrest is over (with the screen black): no stars, and the police cars on the chase gone */
  finishArrest() {
    this.arresting = false;
    this.stars = 0;
    this.arrest = 0;
    for (const c of this.chasers) if (c.v.chasing) this.traffic.release(c.v);
    this.chasers.length = 0;
  }

  /** No more stars: the police go back to their rounds */
  clear() {
    this.stars = 0;
    this.arrest = 0;
    for (const c of this.chasers) c.leaving = c.roam = true;
  }

  note(text, crime = false) {
    if (!this.elNote) return;
    this.elNote.textContent = text;
    this.elNote.classList.toggle('crime', crime);
    this.elNote.hidden = false;
    this.noteUntil = this.clock + 3;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Where the player is, as the police see it
  // ---------------------------------------------------------------------------------------------------------------
  playerState() {
    const cm = this.controllers;
    const e = cm.getActiveEntity();
    const speed = e.speed || 0;
    const h = e.heading || 0;
    return {
      x: e.position.x, z: e.position.z,
      vx: Math.sin(h) * speed + (e.vx || 0), vz: Math.cos(h) * speed + (e.vz || 0),
      speed: Math.abs(speed),
      mode: cm.activeMode,
      hidden: cm.activeMode === 'helicopter' && e.position.y > HIDDEN_ALTITUDE
    };
  }

  // Nothing solid (a building) on the line from (ax, az) to (bx, bz), about head height
  lineClear(ax, az, bx, bz) {
    const cm = this.controllers;
    const len = Math.hypot(bx - ax, bz - az);
    const n = Math.ceil(len / 4);
    for (let k = 1; k < n; k++) {
      const x = ax + ((bx - ax) * k) / n, z = az + ((bz - az) * k) / n;
      for (const c of cm.nearColliders(x, z, 1)) {
        if ((c.maxY ?? Infinity) > 2.5 && cm.sphereContact(c, x, 1.4, z, 0.3, this.contact)) return false;
      }
    }
    return true;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // The way there: road distance from every node to (x, z) (Dijkstra, from the ends of the street nearest it)
  // ---------------------------------------------------------------------------------------------------------------
  route(x, z) {
    const g = this.graph;
    const { links, dist, heap } = g;
    dist.fill(Infinity);
    heap.length = 0;
    const s = streetNear(g, x, z);
    if (s.i < 0) return;
    const push = (i, d) => {
      if (d >= dist[i]) return;
      dist[i] = d;
      heap.push(d, i);
      // (a binary heap of [distance, node] pairs, flat)
      let k = heap.length / 2 - 1;
      while (k > 0) {
        const up = (k - 1) >> 1;
        if (heap[up * 2] <= heap[k * 2]) break;
        [heap[up * 2], heap[k * 2]] = [heap[k * 2], heap[up * 2]];
        [heap[up * 2 + 1], heap[k * 2 + 1]] = [heap[k * 2 + 1], heap[up * 2 + 1]];
        k = up;
      }
    };
    const pop = () => {
      const d = heap[0], i = heap[1];
      const lastI = heap.pop(), lastD = heap.pop();
      const n = heap.length / 2;
      if (n) {
        heap[0] = lastD;
        heap[1] = lastI;
        let k = 0;
        for (;;) {
          const l = k * 2 + 1, r = l + 1;
          let m = k;
          if (l < n && heap[l * 2] < heap[m * 2]) m = l;
          if (r < n && heap[r * 2] < heap[m * 2]) m = r;
          if (m === k) break;
          [heap[m * 2], heap[k * 2]] = [heap[k * 2], heap[m * 2]];
          [heap[m * 2 + 1], heap[k * 2 + 1]] = [heap[k * 2 + 1], heap[m * 2 + 1]];
          k = m;
        }
      }
      return [d, i];
    };
    push(s.i, s.t * s.len + s.d);
    push(s.j, (1 - s.t) * s.len + s.d);
    while (heap.length) {
      const [d, i] = pop();
      if (d > dist[i]) continue;
      const l = links[i];
      for (let k = 0; k < l.length; k += 2) push(l[k], d + l[k + 1]);
    }
    this.routeX = x;
    this.routeZ = z;
    this.routeAt = this.clock;
    for (const c of this.chasers) if (c.next >= 0 && !c.roam) c.after = this.choose(c.next, c.prev);
  }

  // The node to make for after node n (coming from prev): the next on the way, or (roaming) any but back; -1 where
  // the way leaves the streets for the target, on one of n's
  choose(n, prev, roam = false) {
    const { links, dist } = this.graph;
    const l = links[n];
    if (!l.length) return -1;
    if (roam) {
      const options = [];
      for (let k = 0; k < l.length; k += 2) if (l[k] !== prev) options.push(l[k]);
      return options.length ? options[Math.floor(Math.random() * options.length)] : l[0];
    }
    let best = -1, bestD = Infinity;
    for (let k = 0; k < l.length; k += 2) {
      const d = l[k + 1] + dist[l[k]];
      if (d < bestD) {
        best = l[k];
        bestD = d;
      }
    }
    // (the way on from n goes through the best neighbour, at no more than n's own distance)
    return bestD <= dist[n] + 0.5 ? best : -1;
  }

  // Back onto the streets: the better end of the street the chaser is on (ahead of it if it can)
  acquire(c) {
    const v = c.v;
    const { nodes, dist } = this.graph;
    const s = streetNear(this.graph, v.x, v.z);
    if (s.i < 0) return;
    const fx = Math.sin(v.yaw), fz = Math.cos(v.yaw);
    const cost = (i) => {
      const n = nodes[i];
      const behind = (n.x - v.x) * fx + (n.z - v.z) * fz < 0 ? 25 : 0;
      return Math.hypot(n.x - v.x, n.z - v.z) + (c.roam ? 0 : dist[i]) + behind;
    };
    const [next, prev] = cost(s.i) <= cost(s.j) ? [s.i, s.j] : [s.j, s.i];
    c.prev = prev;
    c.next = next;
    c.after = this.choose(next, prev, c.roam);
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Sending police cars after the player
  // ---------------------------------------------------------------------------------------------------------------
  dispatch(x, z) {
    const t = this.traffic;
    const free = t.cars.filter((v) => v.isPolice && v.edge && !v.chasing);
    if (!free.length) return false;
    // A patrol car close by turns to give chase...
    let near = null, nearD = 160;
    for (const v of free) {
      const d = Math.hypot(v.x - x, v.z - z);
      if (d < nearD) {
        near = v;
        nearD = d;
      }
    }
    if (near) {
      t.pursue(near);
      this.enlist(near);
      return true;
    }
    // ...or one comes from out of sight, at a node SPAWN m from there by road
    const away = free.filter((v) => !t.inView(v.x, v.z, 6, 400));
    if (!away.length) return false;
    const { nodes, links, dist } = this.graph;
    if (Math.hypot(this.routeX - x, this.routeZ - z) > 8) this.route(x, z);
    let start = -1, startD = Infinity;
    for (let i = 0; i < nodes.length; i++) {
      const d = dist[i];
      if (d < SPAWN[0] || d > SPAWN[1] || !links[i].length) continue;
      const n = nodes[i];
      if (Math.hypot(n.x - x, n.z - z) < 60 || t.inView(n.x, n.z, 8, 400)) continue;
      // (nearest by road, then a little at random so they come from all sides)
      const score = d + Math.random() * 60;
      if (score < startD) {
        start = i;
        startD = score;
      }
    }
    if (start < 0) return false;
    // (heading off along the way there)
    const v = away[Math.floor(Math.random() * away.length)];
    const next = this.choose(start, -1);
    const n = nodes[start], to = next >= 0 ? nodes[next] : { x, z };
    t.pursue(v, n.x, n.z, Math.atan2(to.x - n.x, to.z - n.z), 12);
    const c = this.enlist(v);
    c.prev = start;
    c.next = next;
    c.after = next >= 0 ? this.choose(next, start) : -1;
    return true;
  }

  enlist(v) {
    const c = {
      v, prev: -1, next: -1, after: -1, roam: false, leaving: false, direct: false, clear: false, losAt: 0,
      stuck: 0, reverse: 0, reverseAfter: 0, stucks: 0,
      // (stand-in for the player's car in controllers.js's building & seawall collisions)
      body: { type: 'car', position: { x: 0, y: 0, z: 0 }, heading: 0, speed: 0, vx: 0, vz: 0, angularVel: 0,
        pitchVel: 0, rollVel: 0, heaveVel: 0, halfW: v.halfWidth, halfL: v.halfL }
    };
    this.chasers.push(c);
    return c;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Each frame, before traffic.update (which collides & draws the chasers)
  // ---------------------------------------------------------------------------------------------------------------
  update(dt) {
    this.clock += dt;
    const p = this.playerState();
    if (this.arresting) {
      for (const c of this.chasers) this.drive(c, dt, p, p.x, p.z, true);
      return;
    }
    const wanted = this.stars > 0;

    // Seen? (a chaser near enough with nothing in the way, or a patrol car close by)
    let seen = false;
    if (wanted && !p.hidden) {
      for (const c of this.chasers) {
        if (c.leaving) continue;
        const d = Math.hypot(c.v.x - p.x, c.v.z - p.z);
        if (this.clock >= c.losAt) {
          c.losAt = this.clock + 0.25;
          c.clear = d < SIGHT && this.lineClear(c.v.x, c.v.z, p.x, p.z);
        }
        if (d < NEAR_SIGHT || (d < SIGHT && c.clear)) seen = true;
      }
      if (!seen) {
        for (const v of this.traffic.cars) {
          if (v.isPolice && v.edge && Math.hypot(v.x - p.x, v.z - p.z) < NEAR_SIGHT) seen = true;
        }
      }
    }
    const known = wanted && !p.hidden && (seen || this.clock < this.reportUntil);
    this.seen = known;
    if (known) {
      this.lastX = p.x;
      this.lastZ = p.z;
      this.unseen = 0;
    } else if (wanted) {
      this.unseen += dt;
      if (this.unseen > LOSE[this.stars]) {
        this.clear();
        this.note('You lost the police');
      }
    }

    // Arrested: standing still (or stopped at the wheel) with a police car stopped beside them
    if (this.stars > 0 && p.mode !== 'helicopter' && p.speed < ARREST_SPEED) {
      const by = this.chasers.find((c) => !c.leaving && Math.abs(c.v.speed) < 4
        && Math.hypot(c.v.x - p.x, c.v.z - p.z) < ARREST_REACH + c.v.half);
      this.arrest = by ? this.arrest + dt : Math.max(0, this.arrest - dt);
      if (this.arrest > ARREST_TIME && this.onArrest) {
        this.arresting = true;
        this.arrest = 0;
        this.onArrest(by.v);
        this.renderHud();
        return;
      }
      if (this.arrest > ARREST_TIME) {
        this.clear();
        this.note('Arrested');
      }
    } else {
      this.arrest = Math.max(0, this.arrest - dt);
    }

    // More cars on the chase (as many as the stars call for), to the player or to where they were last seen
    const tx = known ? p.x : this.lastX, tz = known ? p.z : this.lastZ;
    const active = this.chasers.filter((c) => !c.leaving).length;
    if (this.stars > 0 && active < CHASERS[this.stars]) {
      this.dispatchIn -= dt;
      if (this.dispatchIn <= 0) this.dispatchIn = this.dispatch(tx, tz) ? DISPATCH_GAP : 1;
    }

    // The way there
    if (this.stars > 0 && (Math.hypot(tx - this.routeX, tz - this.routeZ) > 8 || this.clock - this.routeAt > 1.5)) {
      this.route(tx, tz);
    }

    for (let k = this.chasers.length - 1; k >= 0; k--) {
      const c = this.chasers[k];
      const v = c.v;
      const d = Math.hypot(v.x - p.x, v.z - p.z);
      // Gone, out of sight: off the chase and driven off (back to traffic), or left far behind or stuck over and over
      // (sent in again)
      const gone = (c.leaving && (d > 50 || c.stucks > 1)) || d > TOO_FAR || c.stucks > 2.5;
      if (!v.chasing || (gone && !this.traffic.inView(v.x, v.z, 6, 300))) {
        if (v.chasing) this.traffic.release(v);
        this.chasers.splice(k, 1);
        continue;
      }
      if (!c.leaving) {
        // searching where the player was last seen: once there, cruising the streets round about
        const there = !known && Math.hypot(v.x - tx, v.z - tz) < 15;
        if (there && !c.roam) {
          c.roam = true;
          c.next = -1;
        } else if (known && c.roam) {
          c.roam = false;
          c.next = -1;
        }
      }
      // out of sight (and not right by the player) it drives through traffic, so the chase isn't lost to a jam
      v.ghost = d > 40 && !this.traffic.inView(v.x, v.z, 8, 400);
      this.drive(c, dt, p, tx, tz, known);
    }

    this.renderHud();
  }

  // ---------------------------------------------------------------------------------------------------------------
  // At the wheel of a chaser
  // ---------------------------------------------------------------------------------------------------------------
  drive(c, dt, p, tx, tz, known) {
    const v = c.v;
    const { nodes } = this.graph;
    v.prevX = v.x;
    v.prevZ = v.z;
    v.shaken = 0; // (no hazard lights after a crash: they carry on)
    const fx = Math.sin(v.yaw), fz = Math.cos(v.yaw);
    const speed = v.speed;
    let aimX, aimZ, want;
    const d = Math.hypot(tx - v.x, tz - v.z);

    c.direct = !c.leaving && !c.roam && known && d < DIRECT && c.clear;
    if (!c.direct && c.next < 0 && !c.leaving && !c.roam && d < DIRECT) c.direct = true; // (the way ends beside them)
    if (c.direct) {
      // Straight at them: where they will be when it gets there (to ram them), or, on foot, up beside them
      const lead = clamp(d / Math.max(Math.abs(speed), 8), 0, 1.2);
      aimX = tx + (known ? p.vx * lead : 0);
      aimZ = tz + (known ? p.vz * lead : 0);
      // (stopped at the wheel: pulled up beside, for the arrest)
      if (p.mode === 'person' || !known) want = stopping(d - 6);
      else if (p.speed < 3) want = stopping(d - v.half - 3);
      else want = clamp(p.speed + (d - 3) * 1.3, 6, TOP_SPEED);
      c.next = -1;
    } else {
      if (c.next < 0) this.acquire(c);
      if (c.next < 0) {
        aimX = tx;
        aimZ = tz;
        want = 8;
      } else {
        let n = nodes[c.next];
        let dn = Math.hypot(n.x - v.x, n.z - v.z);
        const look = Math.max(6, Math.abs(speed) * 0.6);
        // past the node (or about to turn at it): on to the next
        const inX = c.prev >= 0 ? n.x - nodes[c.prev].x : fx, inZ = c.prev >= 0 ? n.z - nodes[c.prev].z : fz;
        if (dn < 4 + 0.25 * Math.abs(speed) || (v.x - n.x) * inX + (v.z - n.z) * inZ > 0) {
          c.prev = c.next;
          c.next = c.after;
          c.after = c.next >= 0 ? this.choose(c.next, c.prev, c.roam) : -1;
          if (c.next >= 0) {
            n = nodes[c.next];
            dn = Math.hypot(n.x - v.x, n.z - v.z);
          }
        }
        if (c.next < 0) {
          // the way leaves the streets here: for the player
          aimX = tx;
          aimZ = tz;
          want = stopping(d - 6);
        } else {
          aimX = n.x;
          aimZ = n.z;
          want = c.leaving ? 9 : c.roam ? 14 : TOP_SPEED;
          if (c.after >= 0) {
            // round the corner: aim on into the next street once near, slowing for the turn
            const a = nodes[c.after];
            const ox = a.x - n.x, oz = a.z - n.z, ol = Math.hypot(ox, oz) || 1;
            const ix = n.x - v.x, iz = n.z - v.z, il = dn || 1;
            const turn = Math.acos(clamp((ix * ox + iz * oz) / (il * ol), -1, 1));
            if (dn < look) {
              const on = Math.min(look - dn, ol);
              aimX = n.x + (ox / ol) * on;
              aimZ = n.z + (oz / ol) * on;
            }
            const radius = turn < 0.3 ? Infinity : 9 / Math.tan(Math.min(turn, 3) / 2);
            const corner = clamp(Math.sqrt(GRIP * 0.8 * radius), 6, TOP_SPEED);
            want = Math.min(want, Math.sqrt(corner * corner + 2 * BRAKE * 0.7 * Math.max(0, dn - look * 0.5)));
          }
        }
      }
    }

    // Round traffic in the way (short of the player): aim beside the nearest car ahead, slowing if it's right in front
    const reach = Math.max(10, Math.abs(speed) * 1.4);
    const blocker = v.ghost ? null : this.ahead(v, fx, fz, c.direct ? Math.min(reach, d - 3) : reach);
    if (blocker) {
      const { o, along, across } = blocker;
      // past it on the other side from where it sits across the chaser's path ((fz, -fx) is to the left)
      const side = across >= 0 ? -1 : 1;
      const room = o.halfWidth + v.halfWidth + 1.4;
      if (along < Math.hypot(aimX - v.x, aimZ - v.z)) {
        aimX = o.x + fz * side * room + fx * (o.half + 2);
        aimZ = o.z - fx * side * room + fz * (o.half + 2);
      }
      if (Math.abs(across) < room * 0.6 && along < 9) want = Math.min(want, Math.max(3, (o.speed || 0) + along * 0.6));
    }

    if (this.arresting) {
      // (an arrest under way: standing still)
      aimX = v.x + fx * 10;
      aimZ = v.z + fz * 10;
      want = 0;
      c.reverse = 0;
    }

    // Steering & throttle (a bicycle model, as traffic's drivers), backing up to turn round or to get unstuck
    let err = wrap(Math.atan2(aimX - v.x, aimZ - v.z) - v.yaw);
    if (Math.abs(err) > 2.1 && Math.abs(speed) < 5 && c.reverse <= 0 && want > 2 && this.clock > c.reverseAfter) c.reverse = 1.1;
    if (want > 1.5 && Math.abs(speed) < 0.8) c.stuck += dt;
    else c.stuck = Math.max(0, c.stuck - dt * 2);
    c.stucks = Math.max(0, c.stucks - dt / 8);
    if (c.stuck > 1.2) {
      c.stuck = 0;
      c.reverse = 1.3;
      c.stucks++;
    }
    let wantDelta;
    if (c.reverse > 0) {
      c.reverse -= dt;
      want = -6;
      wantDelta = -Math.sign(err || 1) * LOCK;
      // (backed into something: forward again, for a while)
      if (c.reverse < 0.7 && Math.abs(speed) < 0.5) {
        c.reverse = 0;
        c.reverseAfter = this.clock + 2;
      }
    } else {
      // slower the further off it heads
      want = Math.min(want, Math.max(5, TOP_SPEED * Math.cos(Math.min(Math.abs(err), Math.PI / 2))));
      wantDelta = clamp(err * 1.6, -LOCK, LOCK);
    }
    v.delta += clamp(wantDelta - v.delta, -STEER_RATE * dt, STEER_RATE * dt);
    const acc = clamp((want - speed) / Math.max(dt, 1e-3), -BRAKE, ACCEL) * (v.impactTime > 0 ? 0.5 : 1);
    v.speed = speed + acc * dt;
    v.acc = acc;
    const wheelbase = 2 * v.axle;
    const slide = GRIP / Math.max(Math.abs(v.speed), 1);
    v.yawRate = clamp((v.speed * Math.tan(v.delta)) / wheelbase, -slide, slide);
    v.yaw = wrap(v.yaw + (v.yawRate + v.yawVel) * dt);
    v.yawVel -= Math.sign(v.yawVel) * Math.min(Math.abs(v.yawVel), SPIN_FRICTION * dt);
    v.steer = v.delta;
    v.impactTime = Math.max(0, v.impactTime - dt);
    const hx = Math.sin(v.yaw), hz = Math.cos(v.yaw);
    v.x += (hx * v.speed + v.vx) * dt;
    v.z += (hz * v.speed + v.vz) * dt;
    const k = Math.hypot(v.vx, v.vz);
    const keep = Math.max(0, k - SLIDE_FRICTION * dt) / (k || 1);
    v.vx *= keep;
    v.vz *= keep;
    v.tx = hx;
    v.tz = hz;
    v.blink = 0;

    // Kept out of buildings and the bay as the player's car is (controllers.js)
    const b = c.body;
    b.position.x = v.x;
    b.position.z = v.z;
    b.heading = v.yaw;
    b.speed = v.speed;
    b.vx = v.vx;
    b.vz = v.vz;
    b.angularVel = b.pitchVel = b.rollVel = b.heaveVel = 0;
    this.controllers.resolveHorizontalCollision(b.position, 1.35, b);
    v.x = b.position.x;
    v.z = b.position.z;
    v.speed = b.speed;
    v.vx = b.vx;
    v.vz = b.vz;
    v.yawVel += b.angularVel;
    v.pitchVel += b.pitchVel;
    v.rollVel += b.rollVel;

    // The body pitching under braking & acceleration and rolling in turns (as traffic's pose)
    v.pitchVel += ((-0.008 * v.acc - v.pitch) * 68.0 - v.pitchVel * 10.8) * dt;
    v.pitch = clamp(v.pitch + v.pitchVel * dt, -0.22, 0.22);
    v.rollVel += ((0.01 * v.speed * v.yawRate - v.roll) * 68.0 - v.rollVel * 10.8) * dt;
    v.roll = clamp(v.roll + v.rollVel * dt, -0.26, 0.26);
  }

  // The nearest vehicle in v's path within `reach` m (never the player's: that one they mean to hit):
  // { o, along, across (to the left) }
  ahead(v, fx, fz, reach) {
    const best = this.blocker;
    best.o = null;
    let bestAlong = reach;
    const consider = (o) => {
      if (o === v || !(o.edge || o.parked || o.chasing)) return;
      const dx = o.x - v.x, dz = o.z - v.z;
      if (Math.abs(dx) > reach + 5 || Math.abs(dz) > reach + 5) return;
      const along = dx * fx + dz * fz;
      if (along <= 0 || along >= bestAlong) return;
      const across = dx * fz - dz * fx;
      if (Math.abs(across) > v.halfWidth + o.halfWidth + 0.8) return;
      bestAlong = along;
      best.o = o;
      best.along = along;
      best.across = across;
    };
    for (const o of this.traffic.cars) consider(o);
    for (const o of this.traffic.buses) consider(o);
    return best.o ? best : null;
  }

  /** The police cars on the chase for the radar, flashing red & blue */
  blips() {
    const out = this.blipList ??= [];
    out.length = 0;
    const red = Math.floor(this.clock * 4) % 2 === 0;
    for (const c of this.chasers) {
      if (!c.leaving) out.push({ x: c.v.x, z: c.v.z, color: red ? '#ff3b3b' : '#3b7bff' });
    }
    return out;
  }

  renderHud() {
    if (this.elNote && !this.elNote.hidden && this.clock > this.noteUntil) this.elNote.hidden = true;
    if (!this.elWanted) return;
    const searching = this.stars > 0 && !this.seen;
    if (this.shown.stars === this.stars && this.shown.searching === searching) return;
    this.shown.stars = this.stars;
    this.shown.searching = searching;
    this.elWanted.classList.toggle('searching', searching);
    this.elWanted.classList.toggle('wanted-on', this.stars > 0);
    this.elStars.forEach((s, i) => s.classList.toggle('on', i < this.stars));
    this.elWanted.setAttribute('aria-label', this.stars ? `Wanted: ${this.stars} of ${MAX_STARS} stars` : 'Not wanted');
  }
}

export { Police };
