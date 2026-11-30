# Slop Miami

A free-roam Downtown Miami & Brickell built on [Slop New York](https://github.com/mrdoob/slop-newyork) by mrdoob: the
same [three.js](https://threejs.org/) WebGPURenderer & TSL engine, ported to real Miami streets, buildings and water
from OpenStreetMap. Walk, drive, cycle or fly from the Omni and the Venetian Causeway down to Brickell, across the Miami
River and out over Biscayne Bay.

## Run it

It's plain ES modules, no build step: serve the folder and open it in a browser with WebGPU (a recent Chrome, Edge or
Safari).

```sh
python3 tools/serve.py        # http://127.0.0.1:8765/ (any static server works; this one disables caching so
                              # a reload always picks up edited code)
```

## Embedding & a custom player model

Load the city in an `<iframe>` and swap the player on foot for any glTF / GLB model by URL (the server must send CORS
headers). The model downloads alongside the city, so send the URL right after creating the iframe.

```js
const city = document.querySelector('iframe');
// set (url null / '' = back to the built-in person); height in metres & yaw in radians are optional
city.contentWindow.postMessage({ target: 'slop-miami', type: 'setPlayerModel', url: MODEL_URL, requestId: 1 }, '*');
// read
city.contentWindow.postMessage({ target: 'slop-miami', type: 'getPlayerModel', requestId: 2 }, '*');
// the city reports { source: 'slop-miami', type: 'ready' | 'playerModel', url, status, progress, error, ... }
window.addEventListener('message', (e) => {
  if (e.data?.source === 'slop-miami') console.log(e.data);
});
```

- `status` is `default`, `loading` (with `progress` 0–1), `loaded` or `error` (with `error`).
- Or give it in the URL: `index.html?player=<model url>` (or `?model=`), with optional `&playerHeight=1.78&playerYaw=0`.
- `?embedOrigin=https://your.site` limits which parent pages may set the model.
- Models with clips named idle / walk / run / jump are animated by the walking speed. A static model (no skeleton,
  e.g. an AI-generated character in an A- or T-pose) is rigged automatically (`js/auto-rig.js`): joints are found from
  its shape, every vertex is skinned to its body part's bones, and it walks, runs, breathes and jumps procedurally
  (`status` reports `rigged: 'auto'`; `rig: false` in the message or `&playerRig=0` turns it off). Shapes that don't
  read as a person with separate legs fall back to a gentle bob.
  Models over 200k triangles skip the sun shadow to keep the frame rate.
- `embed-demo.html` is a working example page; `embed-demo.html?model=<model url>` opens it with that model on the
  player. Its model controls are hidden unless you add `&controls=1`; setting a model there keeps it in the address bar.
  The city's messages show as toasts top right for 3 s (and in full in the console).
- Downloaded models are kept in the browser's Cache Storage (the last 5, by URL), so the next visit loads them from
  disk (`status` comes with `cached: true`). `{ target: 'slop-miami', type: 'clearModelCache' }` empties it.
- The keyboard reaches the city only while its frame has focus. Call `iframe.focus()` once it's loaded (and after
  your own controls), and pass on keys your page receives so it plays without a click:
  `{ target: 'slop-miami', type: 'key', code: e.code, key: e.key, down: true | false, repeat: e.repeat }` for each
  keydown / keyup (see `embed-demo.html`). Clicking into the city also takes the keyboard; while neither happens the
  city shows "Click the city to use the keyboard".
- While a model downloads, the game shows "Loading your character… N%" under the logo; the built-in person stands in
  until it's ready.

### Keep player models small

Generated models are often tens of MB (a 63.6 MB, 1.9M-triangle Tripo model took over 10 minutes from the CDN and
halved the frame rate). Compress them before serving; the game reads meshopt geometry & WebP textures:

```sh
npx @gltf-transform/cli optimize in.glb out.glb --compress meshopt --texture-compress webp \
  --texture-size 1024 --simplify-ratio 0.04 --simplify-error 0.002
```

That model came out at 0.7 MB (75k triangles, 1K WebP textures), looks the same at play distance and runs at 60 fps.

## Regenerating the city

All geography is generated ahead of time into `js/` from OpenStreetMap:

```sh
# buildings & trees (the original engine's generator), in the Miami frame
node tools/build-osm.mjs --bbox 25.7550,-80.2050,25.7930,-80.1780 --origin 25.77427,-80.19366 --bearing 0 \
  --default-year 1965 --input tools/data/miami/osm_buildings_trees.json
# land, water, blocks, roads, the street graph, parks, landmarks & transit
node tools/build-miami.mjs
```

The Overpass queries are in `tools/data/miami/*.overpassql`. The world frame is metres, x east, z south, with the origin
at Flagler St & Miami Ave (where Miami's street numbering starts) and true north up.

What changed from the New York original (see [PORTING.md](PORTING.md) for the map of the engine):

- `tools/build-miami.mjs` (+ `tools/miami/`): the coastline flood-filled into a land mask, the Miami River cut out,
  curb islands from every at-grade road at its width (the original's block rasteriser, reused), the street centreline
  graph the traffic drives on, parks, named buildings, elevated freeways and the Metromover / Metrorail guideways.
- `js/city-config.js`, `js/city-grid.js`, `js/boroughs.js`, `js/landmarks.js`: rewritten for Miami (same exports).
- `js/palms.js`: palm trees in the parks and along the streets.
- Get in & out of the taxi, bike & helicopter with E. The mode bar's Drive / Cycle / Fly buttons float an arrow over
  the player pointing at that vehicle, its distance over the button (`js/vehicle-guide.js`).
- Carjacking: on foot, E at a car stopped in traffic (or crawling, under 4 m/s) pulls its driver out onto the road and
  you drive off in it, police cruisers included (`js/carjack.js`). Your car is always the last one you drove: the one
  before stays parked where you left it, and you can get back in, until you're far enough away for traffic to take it.
- Wanted level: pulling a driver out of their car, or driving into a police car, earns a star (up to five, top right).
  Police cruisers then come after you, more with each star: one nearby leaves its rounds, the rest are sent in from out
  of sight, taking the shortest way by road and ramming you once they see you; traffic pulls over for them and they
  show on the radar. Stop with a police car beside you and you're arrested, in a short cut-scene: hands up, an officer
  gets out and cuffs you, then you're free again with no stars (`js/arrest.js`). Stay out of their sight long enough
  (14 s at one star, 4 s more per star) and you lose them (`js/police.js`).
- Biscayne Bay's turquoise water, Miami Beach across the bay, Miami teleports and scenic cameras.

## License and data

The project code is available under the [MIT License](LICENSE) (© the Slop New York authors).

Geographic data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright) (ODbL). Third-party data and
dependencies retain their respective licenses.
