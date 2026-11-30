// Carjacking: on foot, [E] at a car in traffic that has stopped (or is crawling) pulls its driver out and throws them
// down on the road, and the player drives off in it; a car the player left parked is simply got back into. The
// player's car (controllers.js) is always the one they drove last, wearing that car's body (traffic.js carBody): the
// one they had before stays parked where they left it, in its own traffic slot (or, for the cab they start in, a spare
// cab's), until they are far enough away for traffic to take it back.

const REACH = 1.6; // m from the car's body
const JACK_SPEED = 4; // m/s: a car going faster than this can't be got into
const NAMES = { taxi: 'Miami Taxi', sedan: 'Sedan', suv: 'SUV', minivan: 'Minivan', pickup: 'Pickup', van: 'Van' };

const carName = (v) => (v.isPolice ? (v.bodyType === 'suv' ? 'Police SUV' : 'Police cruiser') : NAMES[v.bodyType] || 'Car');

class Carjacker {
  constructor(controllers, traffic) {
    this.controllers = controllers;
    this.traffic = traffic;
    this.slot = null; // the traffic car whose body the player's car wears (null: the cab they started in)
  }

  /** The car on foot the player could take: { car, dist, label, parked } (parked: no driver to pull out), or null */
  nearest() {
    const cm = this.controllers;
    const p = cm.entities.person;
    if (cm.activeMode !== 'person' || p.jumping) return null;
    const hit = this.traffic.carNear(p.position.x, p.position.z, REACH);
    if (!hit || (!hit.car.parked && hit.car.speed > JACK_SPEED)) return null;
    return { car: hit.car, dist: hit.dist, label: carName(hit.car), parked: hit.car.parked };
  }

  /** Into car `target.car` (from nearest()), pulling its driver out if it has one: returns controllers.interact()'s */
  take(target) {
    const cm = this.controllers;
    const traffic = this.traffic;
    const v = target.car;
    const mine = cm.entities.car;
    const x = v.x, z = v.z, heading = v.yaw + v.yawOffset, speed = target.parked ? 0 : v.speed;
    traffic.takeCar(v);
    // The car they had stays where they left it
    const old = this.slot ?? traffic.spareCar('taxi');
    if (old) traffic.parkCar(old, mine.position.x, mine.position.z, mine.heading);
    this.slot = v;
    // (any cab gets the player cab's own body back, with its door decals)
    cm.setCarLook(v.bodyType === 'taxi' ? null : { ...traffic.carBody(v), label: carName(v) });
    return { ...cm.takeWheel(x, z, heading, speed), jacked: !target.parked };
  }
}

export { Carjacker };
