struct Frame {
  center: vec2f, focus: vec2f,
  extent: vec2f, zoom: f32, lens: f32,
  light: vec3f, samples: f32,
  yaw: f32, pitch: f32, rise: f32, wallHeight: f32,
  inkWidth: f32, flatness: f32,
  lamp: vec3f,               // x, z, strength
  rod: vec4f,                // z, from, to, radius
  routes: array<vec4f, 8>,   // steps travelled, ink, strength, strength ahead
  gates: array<vec4f, 8>,
  marbles: array<vec4f, 4>,  // x, y, z, radius
  inks: vec4f,
}
// Greys from 0 to 1, except `blue`, which the page's own line has to match.
struct Tone {
  blue: vec3f, page: f32,
  top: f32, side: f32, floor: f32, shade: f32,
  rim: f32, route: f32, path: f32, marble: f32,
  gateTop: f32, gateSide: f32, shadow: f32, gloss: f32,
  tint: f32, glow: f32, lamp: f32,
}
struct Hit { t: f32, cell: vec2f, n: vec3f }

@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var cells: texture_2d<f32>;
@group(0) @binding(2) var<uniform> tone: Tone;

const PLINTH = 0.9;
const NONE = 1e9;
const UP = vec3f(0.0, 1.0, 0.0);
// Neighbours closer in height than this are one surface while the walls move.
const LEVEL = 0.03;
// Walls lower than this fade into the floor they come out of.
const SUNK = 0.1;
const BEVEL = 0.16;
// Rays start this far in front of the focus.
const BACK = 45.0;

fn ink(kind: f32) -> vec3f {
  if (kind > 1.5) { return vec3f(0.898, 0.282, 0.302); }
  if (kind > 0.5) { return tone.blue; }
  return vec3f(tone.path);
}

fn cellAt(c: vec2f) -> vec4f {
  if (any(c < vec2f(0.0)) || any(c >= frame.extent)) { return vec4f(0.0); }
  return textureLoad(cells, vec2i(c), 0);
}

fn byte(x: f32) -> u32 { return u32(round(x * 255.0)); }
fn gateOf(cell: vec4f) -> u32 { return byte(cell.a) & 15u; }
// Position along the route, counted from 1. 0 is off every route.
fn stepOf(cell: vec4f) -> f32 { return f32(byte(cell.g) + ((byte(cell.a) >> 4u) << 8u)); }

fn hash(p: vec2f) -> f32 {
  var q = fract(vec3f(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}

fn heightAt(c: vec2f) -> f32 {
  let cell = cellAt(c);
  var h = cell.r * frame.wallHeight;
  if (h <= 0.0) { return 0.0; }
  let gate = gateOf(cell);
  if (gate > 0u) { h *= frame.gates[gate - 1u].x; }
  let away = abs(c.y + 0.5 - frame.rod.x);
  if (frame.rod.w > 0.0) {
    let reached = 1.0 - smoothstep(frame.rod.z - 0.5, frame.rod.z + 5.0, c.x + 0.5);
    h *= 1.0 - reached * (1.0 - smoothstep(0.9, 4.0, away));
  }
  if (frame.rise < 1.0) {
    // Walls beside the rod rise last and sink first, each a little out of step.
    let late = 0.75 * (1.0 - away / frame.extent.y * 1.6) + 0.25 * hash(c + 7.0);
    h *= smoothstep(0.0, 1.0, clamp(frame.rise * 1.8 - 0.8 * late, 0.0, 1.0));
  }
  return h;
}

fn box2(p: vec2f, half: vec2f) -> f32 { let q = abs(p) - half; return length(max(q, vec2f(0.0))) + min(max(q.x, q.y), 0.0); }

// How much of a pixel `width` wide the sphere covers, and the distance to it.
fn sphere(ro: vec3f, rd: vec3f, c: vec3f, r: f32, width: f32) -> vec2f {
  let o = ro - c; let b = dot(o, rd);
  let miss = length(o - rd * b);
  return vec2f(clamp((r - miss) / width + 0.5, 0.0, 1.0), -b - sqrt(max(r * r - miss * miss, 0.0)));
}

// Walks the columns a ray crosses, from `start` until it lands or leaves the board.
fn march(ro: vec3f, rd: vec3f, start: f32, facing: vec3f, steps: i32) -> Hit {
  let inv = 1.0 / rd.xz; let dir = sign(rd.xz);
  var c = floor((ro + rd * start).xz); var t = start; var n = facing;
  for (var i = 0; i < steps; i++) {
    if (any(c < vec2f(0.0)) || any(c >= frame.extent)) { break; }
    let h = heightAt(c);
    let y = ro.y + rd.y * t;
    if (y < h - LEVEL) { return Hit(t, c, n); }
    if (rd.y > 0.0 && y > frame.wallHeight) { break; }
    let edge = (c + max(dir, vec2f(0.0)) - ro.xz) * inv;
    let next = min(edge.x, edge.y);
    if (rd.y < 0.0) {
      let land = (h - ro.y) / rd.y;
      if (land <= next) { return Hit(land, c, UP); }
    }
    if (edge.x < edge.y) { c.x += dir.x; n = vec3f(-dir.x, 0.0, 0.0); } else { c.y += dir.y; n = vec3f(0.0, 0.0, -dir.y); }
    t = next + 0.0002;
  }
  return Hit(NONE, c, UP);
}

// A ray parallel to the grid would never cross into the next column.
fn slanted(d: vec3f) -> vec3f { return normalize(select(d, vec3f(-1e-4, d.y, d.z), abs(d.x) < 1e-4)); }

// 1 is lit. The penumbra widens with the distance to the wall that casts it.
fn sunlight(p: vec3f, l: vec3f) -> f32 {
  let inv = 1.0 / l.xz; let dir = sign(l.xz);
  var c = floor(p.xz); var lit = 1.0;
  for (var i = 0; i < 8; i++) {
    let edge = (c + max(dir, vec2f(0.0)) - p.xz) * inv;
    let s = min(edge.x, edge.y);
    let y = p.y + l.y * s;
    if (y > frame.wallHeight + 0.1) { break; }
    if (edge.x < edge.y) { c.x += dir.x; } else { c.y += dir.y; }
    let soft = 0.02 + 0.10 * s;
    lit = min(lit, smoothstep(-soft, soft, y - heightAt(c)));
  }
  for (var i = 0; i < 4; i++) {
    let m = frame.marbles[i];
    if (m.w * frame.zoom < 2.0) { continue; }
    let o = m.xyz - p; let along = dot(o, l);
    if (along > 0.0) { lit = min(lit, smoothstep(m.w * 0.75, m.w * 1.2, length(o - l * along))); }
  }
  return lit;
}

// Light that reaches a surface from the rod, 0 to 1.
fn rodLight(p: vec3f, n: vec3f) -> f32 {
  if (frame.rod.w <= 0.0) { return 0.0; }
  let v = vec3f(clamp(p.x, frame.rod.y, frame.rod.z), 0.3, frame.rod.x) - p;
  let d2 = dot(v, v); let d = sqrt(d2);
  return clamp(dot(n, v) / d * 0.7 + 0.3, 0.0, 1.0) / (1.0 + 0.55 * d2) * smoothstep(5.5, 1.5, d) * (1.0 - frame.flatness);
}

// The rod's light on flat ground that has no walls around it.
fn halo(p: vec2f) -> f32 {
  if (frame.rod.w <= 0.0) { return 0.0; }
  let dz = p.y - frame.rod.x; let past = max(max(frame.rod.y - p.x, p.x - frame.rod.z), 0.0);
  return 0.35 * exp(-(dz * dz * 0.5 + past * past * 0.35)) * (1.0 - frame.flatness);
}

// A wide pool of extra light on the board.
fn lamplight(p: vec3f) -> f32 {
  let d = p.xz - frame.lamp.xy;
  return 1.0 + tone.lamp * frame.lamp.z * exp(-dot(d, d) / 110.0);
}

fn tinted(grey: f32, light: f32) -> vec3f { return vec3f(grey) * (1.0 - tone.tint * light * (1.0 - tone.blue)) + tone.blue * tone.glow * light; }

// Distance to one exit of a route cell, and how far along the route that point is.
fn exitAt(q: vec2f, d: vec2f, c: vec2f, own: f32) -> vec2f {
  let along = clamp(dot(q, d), 0.0, 0.5);
  let next = stepOf(cellAt(c + d));
  return vec2f(length(q - d * along), mix(own, select(own, next, next > 0.0), along));
}

fn nearer(a: vec2f, b: vec2f) -> vec2f { return select(b, a, a.x < b.x); }

fn trail(color: vec3f, c: vec2f, f: vec2f) -> vec3f {
  let cell = cellAt(c); let own = stepOf(cell);
  if (own < 1.0) { return color; }
  let bits = byte(cell.b); let route = frame.routes[bits >> 4u]; let g = f - 0.5;
  var line = vec2f(1e3, 0.0);
  if ((bits & 1u) != 0u) { line = nearer(line, exitAt(g, vec2f(-1.0, 0.0), c, own)); }
  if ((bits & 2u) != 0u) { line = nearer(line, exitAt(g, vec2f(1.0, 0.0), c, own)); }
  if ((bits & 4u) != 0u) { line = nearer(line, exitAt(g, vec2f(0.0, -1.0), c, own)); }
  if ((bits & 8u) != 0u) { line = nearer(line, exitAt(g, vec2f(0.0, 1.0), c, own)); }
  let soft = 0.7 / frame.zoom;
  let mark = smoothstep(frame.inkWidth + soft, frame.inkWidth - soft, line.x) * route.z;
  let travelled = clamp((route.x - line.y) / soft + 1.0, 0.0, 1.0);
  return mix(color, mix(vec3f(tone.route), ink(route.y), travelled), mark * mix(route.w, 1.0, travelled));
}

// Neighbour heights west, east, north and south.
fn around(c: vec2f) -> vec4f {
  return vec4f(heightAt(c + vec2f(-1.0, 0.0)), heightAt(c + vec2f(1.0, 0.0)), heightAt(c + vec2f(0.0, -1.0)), heightAt(c + vec2f(0.0, 1.0)));
}

fn floorOcclusion(c: vec2f, f: vec2f) -> f32 {
  let near = around(c);
  let gaps = vec4f(f.x, 1.0 - f.x, f.y, 1.0 - f.y);
  let walls = 1.0 - 0.34 * min(near / 0.45, vec4f(1.0)) * exp(-gaps * 3.2);
  let diagonal = vec4f(heightAt(c + vec2f(-1.0, -1.0)), heightAt(c + vec2f(1.0, -1.0)), heightAt(c + vec2f(-1.0, 1.0)), heightAt(c + vec2f(1.0, 1.0)));
  let reach = vec4f(length(gaps.xz), length(gaps.yz), length(gaps.xw), length(gaps.yw));
  let hidden = vec4f(max(near.x, near.z), max(near.y, near.z), max(near.x, near.w), max(near.y, near.w));
  let corners = min(diagonal / 0.45, vec4f(1.0)) * exp(-reach * 3.2) * step(hidden, vec4f(0.05));
  return walls.x * walls.y * walls.z * walls.w * (1.0 - 0.30 * max(max(corners.x, corners.y), max(corners.z, corners.w)));
}

fn floorColor(p: vec3f, c: vec2f, sun: f32) -> vec3f {
  let f = clamp(p.xz - c, vec2f(0.0), vec2f(1.0));
  var grey = tone.floor * mix(tone.shade, 1.0, sun) * floorOcclusion(c, f);
  for (var i = 0; i < 4; i++) {
    let m = frame.marbles[i];
    if (m.w * frame.zoom < 2.0) { continue; }
    let d = distance(p.xz, m.xz) / m.w;
    grey *= 1.0 - 0.55 * exp(-d * d * 1.6) * exp(-3.0 * max(m.y - m.w, 0.0));
  }
  // As the board sinks its floor has to end up as plain page, or its outline would show.
  let built = smoothstep(0.0, 0.5, frame.rise);
  return trail(tinted(mix(tone.page, grey * lamplight(p), built), mix(halo(p.xz), rodLight(p, UP), built)), c, f);
}

fn surface(p: vec3f, hit: Hit, l: vec3f, shadows: bool) -> vec3f {
  let c = hit.cell; let h = heightAt(c); let level = hit.n.y > 0.5;
  var lit = 1.0;
  if (shadows) { lit = sunlight(p + hit.n * 0.012, l); }
  if (level && h < 0.002) { return floorColor(p, c, smoothstep(-0.15, 0.55, l.y) * lit); }

  let f = clamp(p.xz - c, vec2f(0.0), vec2f(1.0));
  var n = hit.n; var edge = 0.0; var occlusion = 1.0;
  if (level) {
    let bend = select(vec4f(0.0), max(1.0 - vec4f(f.x, 1.0 - f.x, f.y, 1.0 - f.y) / BEVEL, vec4f(0.0)), around(c) < vec4f(h - LEVEL));
    n = normalize(vec3f(bend.y - bend.x, 1.0, bend.w - bend.z));
    edge = max(max(bend.x, bend.y), max(bend.z, bend.w));
  } else {
    let axis = abs(hit.n.zx); let u = dot(f, axis);
    let before = select(0.0, max(0.0, 1.0 - u / BEVEL), heightAt(c - axis) < p.y - LEVEL);
    let after = select(0.0, max(0.0, 1.0 - (1.0 - u) / BEVEL), heightAt(c + axis) < p.y - LEVEL);
    let lip = max(0.0, 1.0 - (h - p.y) / BEVEL);
    n = normalize(hit.n + UP * lip + vec3f(axis.x, 0.0, axis.y) * (after - before));
    edge = max(lip, max(before, after));
    let front = c + hit.n.xz;
    if (all(front >= vec2f(0.0)) && all(front < frame.extent)) { occlusion = mix(0.66, 1.0, smoothstep(0.0, 0.5, p.y)); }
  }
  let sun = smoothstep(-0.15, 0.55, dot(n, l)) * lit;
  let gate = gateOf(cellAt(c)) > 0u;
  var grey = mix(select(tone.side, tone.gateSide, gate), select(tone.top, tone.gateTop, gate), n.y * n.y);
  grey = grey * mix(tone.shade, 1.0, sun) * occlusion + tone.rim * edge * edge * (0.35 + 0.65 * sun);
  let color = tinted(grey * lamplight(p), rodLight(p, n));
  if (h >= SUNK) { return color; }
  return mix(floorColor(p, c, smoothstep(-0.15, 0.55, l.y) * lit), color, smoothstep(0.0, SUNK, h));
}

// A softbox and a strip light over the board, seen only in the marbles and the floor.
fn studio(d: vec3f) -> vec3f {
  var e = mix(0.35, 0.95, smoothstep(-0.2, 0.8, d.y)) * mix(0.10, 0.85, tone.page);
  if (d.y > 0.02) {
    let q = d.xz / d.y;
    e += 7.0 * smoothstep(0.12, -0.12, box2(q - vec2f(-0.55, 0.35), vec2f(0.42, 0.26)));
    e += 2.2 * smoothstep(0.10, -0.10, box2(q - vec2f(1.25, -0.1), vec2f(0.10, 0.9)));
  }
  return vec3f(e);
}

// How much of the pixel the rod covers, at what depth, and the height across it from -1 to 1.
fn rod(ro: vec3f, rd: vec3f, pixel: f32) -> vec3f {
  let r = frame.rod.w;
  if (r <= 0.0) { return vec3f(0.0, NONE, 0.0); }
  // A flat rod lies halfway into the floor, so its axis is where the page draws its line.
  let o = vec2f(ro.y - r * (1.0 - frame.flatness), ro.z - frame.rod.x); let d = rd.yz;
  let s = -dot(o, d) / dot(d, d);
  let q = o + d * s; let x = ro.x + rd.x * s;
  let ends = smoothstep(-pixel, pixel, x - frame.rod.y) * smoothstep(pixel, -pixel, x - frame.rod.z);
  let across = length(q) / r * sign(q.x * d.y - q.y * d.x);
  return vec3f(smoothstep(r + pixel * 0.7, r - pixel * 0.7, length(q)) * ends, s, across);
}

fn rodColor(across: f32) -> vec3f {
  let core = pow(max(0.0, 1.0 - abs(across + 0.15)), 1.5);
  let lit = tone.blue * mix(0.72, 1.0, 1.0 - across * across) + vec3f(0.62, 0.72, 0.8) * core * 0.75;
  return mix(lit, tone.blue, frame.flatness);
}

// The ball as globals.css draws it in `.thread-tip`, which takes over from this one. `q` is the place on its disc, from -1 to 1.
fn bead(q: vec2f) -> vec3f {
  let d = distance(q, vec2f(-0.32, -0.40)) / 1.924;
  var color = mix(vec3f(0.812, 0.890, 1.0), vec3f(0.231, 0.553, 1.0), clamp((d - 0.06) / 0.16, 0.0, 1.0));
  color = mix(color, vec3f(0.0, 0.420, 1.0), clamp((d - 0.22) / 0.30, 0.0, 1.0));
  return mix(color, vec3f(0.0, 0.310, 0.769), clamp((d - 0.52) / 0.48, 0.0, 1.0));
}

fn reflected(p: vec3f, d: vec3f, l: vec3f) -> vec3f {
  let hit = march(p, d, 0.0, UP, 9);
  var color = studio(d);
  if (hit.t < NONE) { color = surface(p + d * hit.t, hit, l, false); }
  let line = rod(p, d, 0.02);
  if (line.y > 0.0 && line.y < hit.t) { color = mix(color, rodColor(line.z) * 1.3, line.x); }
  return color;
}

// The page around the board, and the distance to the board's edge.
fn pageColor(ro: vec3f, rd: vec3f, l: vec3f) -> vec4f {
  let weight = smoothstep(0.0, 1.0, frame.rise);
  let drop = PLINTH * weight;
  let p = (ro + rd * ((-drop - ro.y) / rd.y)).xz;
  let slab = frame.extent * 0.5;
  let umbra = box2(p - slab + l.xz / l.y * (drop + 0.35), slab);
  let contact = box2(p - slab, slab);
  let grey = tone.page * (1.0 - tone.shadow * weight * smoothstep(3.6, -1.2, umbra)) * (1.0 - 0.9 * tone.shadow * weight * exp(-max(contact, 0.0) * 1.5));
  return vec4f(tinted(grey, halo(p)), contact);
}

// Colour, and whether the pixel is worth more than one ray.
fn look(pixel: vec2f, noise: f32) -> vec4f {
  var q = (pixel - frame.center) / frame.zoom; q.y = -q.y;
  let ahead = -vec3f(sin(frame.yaw) * cos(frame.pitch), sin(frame.pitch), cos(frame.yaw) * cos(frame.pitch));
  let right = vec3f(cos(frame.yaw), 0.0, -sin(frame.yaw));
  let up = cross(right, ahead);
  let aim = right * q.x + up * q.y;
  let rd = slanted(ahead + aim * frame.lens);
  let ro = vec3f(frame.focus.x, 0.0, frame.focus.y) + aim - rd * BACK;
  let angle = noise * 6.2832;
  let l = normalize(frame.light + 0.16 * sqrt(fract(noise * 7.31)) * vec3f(cos(angle), 0.0, sin(angle)));

  let inv = 1.0 / rd;
  let a = -ro.xz * inv.xz; let b = (frame.extent - ro.xz) * inv.xz;
  let near = min(a, b); let far = max(a, b);
  let enter = max(near.x, near.y); let leave = min(far.x, far.y);
  let facing = select(vec3f(0.0, 0.0, -sign(rd.z)), vec3f(-sign(rd.x), 0.0, 0.0), near.x > near.y);
  let start = max(enter, (frame.wallHeight - ro.y) * inv.y) + 0.0005;

  var color: vec3f; var depth = NONE; var busy = 1.0;
  var hit = Hit(NONE, vec2f(0.0), UP);
  if (start < min(leave, -ro.y * inv.y)) { hit = march(ro, rd, start, facing, 24); }
  if (hit.t < NONE) {
    let p = ro + rd * hit.t; depth = hit.t;
    color = surface(p, hit, l, true);
    if (hit.n.y > 0.5 && p.y < 0.01) {
      let mirror = tone.gloss * (0.25 + 0.75 * pow(1.0 + rd.y, 2.0)) * smoothstep(0.3, 0.9, frame.rise);
      if (mirror > 0.01) { color = mix(color, min(reflected(p + UP * 0.004, reflect(rd, UP), l), vec3f(1.2)), mirror); }
    }
  } else {
    let drop = PLINTH * smoothstep(0.0, 1.0, frame.rise);
    let p = ro + rd * enter;
    if (enter < leave && p.y < 0.002 && p.y > -drop) {
      let sun = smoothstep(-0.15, 0.55, dot(facing, l));
      let grey = tone.side * mix(tone.shade, 1.0, sun) * mix(0.86, 1.0, smoothstep(-drop, 0.0, p.y));
      color = tinted(grey * lamplight(p), rodLight(p, facing)); depth = enter;
    } else {
      let page = pageColor(ro, rd, l);
      color = page.rgb; busy = step(page.a, 2.5);
    }
  }

  for (var i = 0; i < 4; i++) {
    let m = frame.marbles[i];
    if (m.w * frame.zoom < 2.0) { continue; }
    let ball = sphere(ro, rd, m.xyz, m.w, 1.0 / frame.zoom);
    if (ball.x <= 0.0 || ball.y > depth) { continue; }
    let p = ro + rd * ball.y; let n = normalize(p - m.xyz);
    let grazing = 1.0 - max(dot(n, -rd), 0.0);
    let sun = smoothstep(-0.2, 1.0, dot(n, l));
    var body = vec3f(tone.marble) * (0.35 + 0.65 * sun) + tone.blue * tone.glow * 0.25 * rodLight(p, n);
    if (frame.inks[i] > 0.5) { body = ink(frame.inks[i]) * (0.62 + 0.38 * sun) + vec3f(0.15, 0.24, 0.3) * grazing * grazing; }
    let mirror = reflected(p + n * 0.004, slanted(reflect(rd, n)), l);
    let glass = mix(body, mirror, 0.0425 + 0.8075 * pow(grazing, 5.0)) + mirror * 0.03;
    color = mix(color, mix(glass, bead(vec2f(dot(n, right), -dot(n, up))), frame.flatness), ball.x);
    depth = ball.y; busy = 1.0;
  }

  let line = rod(ro, rd, 1.0 / frame.zoom);
  if (line.x > 0.0 && line.y - frame.rod.w < depth) { color = mix(color, rodColor(line.z), line.x); busy = 1.0; }
  return vec4f(clamp(color, vec3f(0.0), vec3f(1.0)), busy);
}

@fragment
fn fs_main(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  // Interleaved gradient noise: each pixel looks at a different part of the sun, which softens the shadows.
  let noise = fract(52.9829189 * fract(dot(pos.xy, vec2f(0.06711056, 0.00583715))));
  let count = max(i32(frame.samples), 1);
  var sum = vec3f(0.0); var taken = 0.0;
  for (var i = 0; i < count; i++) {
    let k = f32(i);
    let shift = fract(vec2f(0.5) + k * vec2f(0.7548777, 0.5698403)) - 0.5;
    let seen = look(pos.xy + shift, fract(noise + k * 0.6180340));
    sum += seen.rgb; taken += 1.0;
    if (seen.a < 0.5) { break; }
  }
  return vec4f(sum / taken + (hash(pos.xy) - 0.5) / 255.0, 1.0);
}
