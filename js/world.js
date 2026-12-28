/* Ciel Libre - monde : terrain, rivière, piste, décor, ciel, météo, collisions.
 * Unités : mètres. Axes : Y vers le haut, piste le long de Z, décollage vers -Z.
 *
 *   var world = SKY.World.create(scene, { weather, time, quality });
 *     weather : 'sun' | 'rain' | 'snow'    time : 'morning' | 'day' | 'evening'
 *     quality : 'normal' (défaut) | 'low'
 *   world.update(dt, camera, elapsed)      après avoir placé la caméra
 *   world.heightAt(x, z)                   altitude du sol (eau comprise)
 *   world.surfaceAt(x, z)                  { height, type, normal, slope, roughness, landable }
 *   world.hitObstacle(position, radius)    null | 'tree' | 'house' | 'hangar' | 'tower'
 *   world.spawn                            { x, y, z, heading } au seuil de piste
 *   world.conditions                       { wind:{x,z}, turbulence, grip, rain, snow }
 *   world.viewDistance                     valeur conseillée pour camera.far
 *   world.dispose()
 */
(function () {
  'use strict';
  var SKY = window.SKY = window.SKY || {};

  var SIZE = 16000, HALF = SIZE / 2;
  var CELL = 80, N = SIZE / CELL;        // 200 x 200 cellules
  var CHUNK = 25;                        // cellules par bloc (culling)
  var WATER = -6;
  var RUNWAY = { x: 0, z: 0, width: 50, length: 1400, y: 0 };
  var STRIP = { x: -1600, z: -1600, width: 120, length: 640, y: 4 };

  var TIMES = {
    morning: { top: 0x5b8fd0, horizon: 0xf2c9a4, sun: 0xffd2a0, sunI: 2.0, hemi: 1.2, sunDir: [0.75, 0.28, -0.3], halo: 0.25, lamps: 0.55 },
    day:     { top: 0x3f86dc, horizon: 0xbfdcf2, sun: 0xfff6e8, sunI: 2.5, hemi: 1.5, sunDir: [0.35, 0.85, 0.25], halo: 0.08, lamps: 0.3 },
    evening: { top: 0x121c42, horizon: 0x9a5a5c, sun: 0xff8a4a, sunI: 0.9, hemi: 0.55, sunDir: [-0.8, 0.12, -0.45], halo: 0.38, lamps: 1.0 }
  };

  var WEATHERS = {
    sun:  { fog: 0.00015, view: 12000, grey: 0.0,  light: 1.0,  wind: [1.5, 0.5], turbulence: 0.1, grip: 1.0,  cloud: 0xffffff, clouds: 26 },
    rain: { fog: 0.00036, view: 6500,  grey: 0.75, light: 0.6,  wind: [6, 2],     turbulence: 0.6, grip: 0.7,  cloud: 0x7d8794, clouds: 55 },
    snow: { fog: 0.00042, view: 5800,  grey: 0.65, light: 0.85, wind: [3, -1.5],  turbulence: 0.3, grip: 0.45, cloud: 0xd5dbe4, clouds: 48 }
  };

  // --- Bruit et hasard déterministes ---------------------------------------
  function hash(ix, iz) {
    var h = Math.imul(ix | 0, 374761393) ^ Math.imul(iz | 0, 668265263);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  }

  function noise(x, z) {
    var ix = Math.floor(x), iz = Math.floor(z);
    var fx = x - ix, fz = z - iz;
    var ux = fx * fx * (3 - 2 * fx), uz = fz * fz * (3 - 2 * fz);
    var a = hash(ix, iz), b = hash(ix + 1, iz), c = hash(ix, iz + 1), d = hash(ix + 1, iz + 1);
    return a + (b - a) * ux + (c - a) * uz + (a - b - c + d) * ux * uz;
  }

  function fbm(x, z, octaves) {
    var sum = 0, amp = 0.5, total = 0;
    for (var i = 0; i < octaves; i++) {
      sum += noise(x, z) * amp;
      total += amp;
      amp *= 0.5;
      x = x * 2.03 + 17.1;
      z = z * 2.03 + 9.7;
    }
    return sum / total;
  }

  function mulberry(seed) {
    return function () {
      seed = (seed + 0x6D2B79F5) | 0;
      var t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function smooth(a, b, v) {
    var t = Math.min(1, Math.max(0, (v - a) / (b - a)));
    return t * t * (3 - 2 * t);
  }
  function lerp(a, b, t) { return a + (b - a) * t; }

  function riverX(z) { return 750 + Math.sin(z * 0.0011) * 230 + Math.sin(z * 0.00037 + 2) * 180; }

  // Distance à un rectangle aligné sur les axes (0 à l'intérieur)
  function rectDist(x, z, cx, cz, hw, hl) {
    var dx = Math.max(0, Math.abs(x - cx) - hw);
    var dz = Math.max(0, Math.abs(z - cz) - hl);
    return Math.sqrt(dx * dx + dz * dz);
  }

  // Relief analytique, utilisé uniquement pour remplir la grille
  function rawHeight(x, z) {
    var h = 2 + fbm(x * 0.0016, z * 0.0016, 3) * 22;                // plaine ondulée
    var mask = Math.max(smooth(1500, 4200, Math.abs(x)), smooth(3800, 6800, Math.abs(z)));
    if (mask > 0) {
      var ridge = 1 - Math.abs(fbm(x * 0.00062 + 31, z * 0.00062 + 7, 4) * 2 - 1);
      h += mask * (Math.pow(ridge, 2.4) * 980 + fbm(x * 0.0035, z * 0.0035, 2) * 90 * mask);
    }
    var river = 1 - smooth(55, 260, Math.abs(x - riverX(z)));       // lit de la rivière
    h = lerp(h, -18, river);

    var strip = 1 - smooth(0, 280, rectDist(x, z, STRIP.x, STRIP.z, 140, 440));
    h = lerp(h, STRIP.y, strip);
    var airport = 1 - smooth(0, 320, rectDist(x, z, 0, 0, 260, 1100));
    return lerp(h, 0, airport);
  }

  // --- Création -------------------------------------------------------------
  function create(scene, options) {
    options = options || {};
    var weatherName = WEATHERS[options.weather] ? options.weather : 'sun';
    var timeName = TIMES[options.time] ? options.time : 'day';
    var W = WEATHERS[weatherName], T = TIMES[timeName];
    var low = options.quality === 'low';
    var rnd = mulberry(1337);
    var decoRnd = mulberry(4242);   // décor seul : ne déplace aucun obstacle

    var group = new THREE.Group();
    group.name = 'world';
    scene.add(group);

    // Couleurs du ciel, grisées selon la météo
    var dayFactor = timeName === 'evening' ? 0.45 : 1;
    var overcast = new THREE.Color(weatherName === 'snow' ? 0xc3ccd8 : 0x76828f).multiplyScalar(dayFactor);
    var topColor = new THREE.Color(T.top).lerp(overcast, W.grey);
    var horizonColor = new THREE.Color(T.horizon).lerp(overcast, W.grey);
    var sunDir = new THREE.Vector3().fromArray(T.sunDir).normalize();

    var previousFog = scene.fog, previousBackground = scene.background;
    scene.fog = new THREE.FogExp2(horizonColor.getHex(), W.fog);
    scene.background = horizonColor.clone();

    var hemi = new THREE.HemisphereLight(topColor.clone().lerp(new THREE.Color(0xffffff), 0.55), 0x4a4638, T.hemi * (0.55 + 0.45 * W.light));
    var sunLight = new THREE.DirectionalLight(T.sun, T.sunI * W.light);
    sunLight.position.copy(sunDir);
    group.add(hemi, sunLight);

    // ---------- Grille d'altitude ----------
    var heights = new Float32Array((N + 1) * (N + 1));
    var i, j;
    for (j = 0; j <= N; j++) {
      for (i = 0; i <= N; i++) {
        heights[j * (N + 1) + i] = rawHeight(-HALF + i * CELL, -HALF + j * CELL);
      }
    }
    function gridH(gi, gj) { return heights[gj * (N + 1) + gi]; }

    // Interpolation sur le même triangle que le maillage affiché
    function terrainAt(x, z, normalOut) {
      var gx = Math.min(N - 1e-4, Math.max(0, (x + HALF) / CELL));
      var gz = Math.min(N - 1e-4, Math.max(0, (z + HALF) / CELL));
      var ci = Math.floor(gx), cj = Math.floor(gz);
      var fx = gx - ci, fz = gz - cj;
      var a = gridH(ci, cj), b = gridH(ci + 1, cj), c = gridH(ci, cj + 1), d = gridH(ci + 1, cj + 1);
      var h, dx, dz;
      if (fx + fz <= 1) {
        h = a + (b - a) * fx + (c - a) * fz;
        dx = (b - a) / CELL; dz = (c - a) / CELL;
      } else {
        h = d + (c - d) * (1 - fx) + (b - d) * (1 - fz);
        dx = (d - c) / CELL; dz = (d - b) / CELL;
      }
      if (normalOut) normalOut.set(-dx, 1, -dz).normalize();
      return h;
    }

    // ---------- Maillage du terrain ----------
    var snowing = weatherName === 'snow';
    var palette = {
      fields: [0x6f9a3e, 0x8aab45, 0xc2a94f, 0x5d8a3c, 0x9b7b4a].map(function (c) { return new THREE.Color(c); }),
      grass: new THREE.Color(0x5f8f3f), forest: new THREE.Color(0x3f6a35),
      rock: new THREE.Color(0x77706a), snow: new THREE.Color(0xf1f5fb), sand: new THREE.Color(0xb3a277)
    };
    var tmpColor = new THREE.Color();

    function colorFor(x, z, h, steep) {
      if (h < WATER + 4) return tmpColor.copy(palette.sand);
      var jitter = fbm(x * 0.004, z * 0.004, 2);
      if (h > 430 + jitter * 160 && steep < 1.3) return tmpColor.copy(palette.snow);
      if (steep > 0.75 || h > 340 + jitter * 120) tmpColor.copy(palette.rock);
      else if (h > 45) tmpColor.copy(palette.forest).lerp(palette.grass, jitter);
      else { // parcelles agricoles
        var pick = hash(Math.floor((x + 8000) / 320), Math.floor((z + 8000) / 240));
        tmpColor.copy(palette.fields[Math.floor(pick * palette.fields.length)]);
        if (rectDist(x, z, 0, 0, 260, 1100) < 80) tmpColor.copy(palette.grass);
      }
      var grain = noise(x * 0.011 + 3, z * 0.011 + 8);
      var relief = (0.94 + 0.14 * smooth(0, 400, h)) * (1 - 0.14 * smooth(0.35, 1.1, steep));
      if (steep > 0.75 || h > 340 + jitter * 120) relief *= 0.9 + 0.2 * noise(h * 0.045, (x + z) * 0.002);  // strates
      tmpColor.multiplyScalar((0.92 + jitter * 0.16) * (0.95 + grain * 0.1) * relief);
      tmpColor.lerp(palette.sand, 1 - smooth(WATER + 3, WATER + 11, h));               // rives fondues
      if (snowing) tmpColor.lerp(palette.snow, steep > 0.75 ? 0.45 : 0.72);
      return tmpColor;
    }

    var colors = new Float32Array((N + 1) * (N + 1) * 3);
    for (j = 0; j <= N; j++) {
      for (i = 0; i <= N; i++) {
        var h = gridH(i, j);
        var sx = (gridH(Math.min(N, i + 1), j) - gridH(Math.max(0, i - 1), j)) / (2 * CELL);
        var sz = (gridH(i, Math.min(N, j + 1)) - gridH(i, Math.max(0, j - 1))) / (2 * CELL);
        colorFor(-HALF + i * CELL, -HALF + j * CELL, h, Math.sqrt(sx * sx + sz * sz));
        tmpColor.toArray(colors, (j * (N + 1) + i) * 3);
      }
    }

    var terrainMat = new THREE.MeshLambertMaterial({ vertexColors: true, flatShading: true });
    var blocks = N / CHUNK;
    for (var bj = 0; bj < blocks; bj++) {
      for (var bi = 0; bi < blocks; bi++) {
        var side = CHUNK + 1;
        var pos = new Float32Array(side * side * 3), col = new Float32Array(side * side * 3), idx = [];
        for (j = 0; j < side; j++) {
          for (i = 0; i < side; i++) {
            var gi = bi * CHUNK + i, gj = bj * CHUNK + j, k = (j * side + i) * 3;
            pos[k] = -HALF + gi * CELL;
            pos[k + 1] = gridH(gi, gj);
            pos[k + 2] = -HALF + gj * CELL;
            var src = (gj * (N + 1) + gi) * 3;
            col[k] = colors[src]; col[k + 1] = colors[src + 1]; col[k + 2] = colors[src + 2];
          }
        }
        for (j = 0; j < CHUNK; j++) {
          for (i = 0; i < CHUNK; i++) {
            var a = j * side + i, b = a + 1, c = a + side, d = c + 1;
            idx.push(a, c, b, b, c, d);
          }
        }
        var geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
        geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
        geo.setIndex(idx);
        geo.computeVertexNormals();
        geo.computeBoundingSphere();
        group.add(new THREE.Mesh(geo, terrainMat));
      }
    }

    // ---------- Eau ----------
    var waves = low ? null : waveTexture();
    var waterParams = {
      color: snowing ? 0x7f9db5 : (weatherName === 'rain' ? 0x3d5668 : 0x2f6f9f),
      specular: new THREE.Color(T.sun).multiplyScalar(0.35 * (1 - W.grey)),
      shininess: 80
    };
    if (waves) { waterParams.normalMap = waves; waterParams.normalScale = new THREE.Vector2(0.3, 0.3); }
    var water = new THREE.Mesh(new THREE.PlaneGeometry(SIZE, SIZE), new THREE.MeshPhongMaterial(waterParams));
    water.rotation.x = -Math.PI / 2;
    water.position.y = WATER;
    group.add(water);

    // Vaguelettes : normal map raccordable, calculée sans hasard
    function waveTexture() {
      var n = 64, cv = document.createElement('canvas');
      cv.width = cv.height = n;
      var g = cv.getContext('2d'), img = g.createImageData(n, n), k = Math.PI * 2 / n;
      for (var y = 0; y < n; y++) {
        for (var x = 0; x < n; x++) {
          var dx = Math.cos((x * 2 + y) * k) * 0.3 + Math.cos((x * 5 - y * 3) * k) * 0.2;
          var dy = Math.cos((y * 3 - x) * k) * 0.3 + Math.cos((x * 2 + y * 6) * k) * 0.2;
          var o = (y * n + x) * 4;
          img.data[o] = 128 + dx * 127; img.data[o + 1] = 128 + dy * 127;
          img.data[o + 2] = 255; img.data[o + 3] = 255;
        }
      }
      g.putImageData(img, 0, 0);
      var tex = new THREE.CanvasTexture(cv);
      tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
      tex.repeat.set(200, 200);                        // un motif tous les 80 m
      return tex;
    }

    // ---------- Pistes ----------
    function runwayTexture() {
      var cv = document.createElement('canvas');
      cv.width = 128; cv.height = 2048;               // 50 m x 1400 m
      var g = cv.getContext('2d');
      g.fillStyle = weatherName === 'rain' ? '#24272c' : '#3a3d42';
      g.fillRect(0, 0, 128, 2048);
      for (var n = 0; n < 2500; n++) {                // grain de l'asphalte
        g.fillStyle = rnd() < 0.5 ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.12)';
        g.fillRect(rnd() * 128, rnd() * 2048, 2, 3);
      }
      g.fillStyle = '#e8e8e0';
      g.fillRect(4, 0, 3, 2048);
      g.fillRect(121, 0, 3, 2048);
      for (var y = 190; y < 1850; y += 90) g.fillRect(62, y, 4, 48);
      for (var s = 0; s < 8; s++) {                   // peignes de seuil
        var x = 14 + s * 13 + (s > 3 ? 4 : 0);
        g.fillRect(x, 14, 6, 80);
        g.fillRect(x, 1954, 6, 80);
      }
      [330, 1650].forEach(function (y) {              // points de toucher
        g.fillRect(28, y, 16, 72);
        g.fillRect(84, y, 16, 72);
      });
      g.font = 'bold 44px sans-serif';
      g.textAlign = 'center';
      g.fillText('36', 64, 1910);
      g.save(); g.translate(64, 138); g.rotate(Math.PI); g.fillText('18', 0, 0); g.restore();
      if (snowing) { g.fillStyle = 'rgba(235,240,248,0.28)'; g.fillRect(0, 0, 128, 2048); }
      var tex = new THREE.CanvasTexture(cv);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = 4;
      return tex;
    }

    function flatRect(w, l, x, y, z, material) {
      var m = new THREE.Mesh(new THREE.PlaneGeometry(w, l), material);
      m.rotation.x = -Math.PI / 2;
      m.position.set(x, y, z);
      group.add(m);
      return m;
    }
    function decal(params) {
      params.polygonOffset = true;
      params.polygonOffsetFactor = -2;
      params.polygonOffsetUnits = -4;
      return new THREE.MeshLambertMaterial(params);
    }

    flatRect(RUNWAY.width, RUNWAY.length, 0, 0.15, 0, decal({ map: runwayTexture() }));
    flatRect(20, 500, 115, 0.1, 250, decal({ color: 0x55585e }));   // parking
    flatRect(80, 16, 65, 0.1, 250, decal({ color: 0x55585e }));     // bretelle
    flatRect(STRIP.width, STRIP.length, STRIP.x, STRIP.y + 0.15, STRIP.z,
      decal({ color: snowing ? 0xc9d0d6 : 0xa9b35c }));             // piste en herbe

    // ---------- Obstacles (grille spatiale) ----------
    var obstacles = new Map(), BUCKET = 200;
    function addObstacle(x, z, r, top, type) {
      var o = { x: x, z: z, r: r, top: top, type: type };
      for (var bx = Math.floor((x - r) / BUCKET); bx <= Math.floor((x + r) / BUCKET); bx++) {
        for (var bz = Math.floor((z - r) / BUCKET); bz <= Math.floor((z + r) / BUCKET); bz++) {
          var key = bx + ':' + bz;
          if (!obstacles.has(key)) obstacles.set(key, []);
          obstacles.get(key).push(o);
        }
      }
    }

    // ---------- Instances ----------
    var dummy = new THREE.Object3D();
    function instanced(geometry, material, list) {
      var mesh = new THREE.InstancedMesh(geometry, material, Math.max(1, list.length));
      list.forEach(function (it, n) {
        dummy.position.set(it.x, it.y, it.z);
        dummy.rotation.set(0, it.ry || 0, 0);
        dummy.scale.set(it.sx, it.sy, it.sz);
        dummy.updateMatrix();
        mesh.setMatrixAt(n, dummy.matrix);
        if (it.color !== undefined) mesh.setColorAt(n, tmpColor.set(it.color));
      });
      mesh.count = list.length;
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
      group.add(mesh);
      return mesh;
    }

    function clearZone(x, z) {
      return rectDist(x, z, 0, 0, 260, 1100) < 120 ||
             (Math.abs(x) < 260 && Math.abs(z) < 3200) ||      // axe d'approche dégagé
             rectDist(x, z, STRIP.x, STRIP.z, 140, 440) < 100 ||
             (Math.abs(x - STRIP.x) < 160 && Math.abs(z - STRIP.z) < 1100);
    }

    // Forêts
    var trees = [], trunks = [], maxTrees = low ? 1200 : 2800;
    for (var tries = 0; tries < 40000 && trees.length < maxTrees; tries++) {
      var tx = (rnd() - 0.5) * 9000, tz = (rnd() - 0.5) * 10000;
      var th = terrainAt(tx, tz);
      if (th < WATER + 5 || th > 300 || clearZone(tx, tz)) continue;
      if (noise(tx * 0.0032 + 50, tz * 0.0032) < 0.56) continue;  // bosquets
      var hgt = 12 + rnd() * 12, rad = hgt * 0.28;
      var green = snowing ? (rnd() < 0.5 ? 0x8fa79a : 0x567561) : (rnd() < 0.5 ? 0x2f5d2e : 0x41723a);
      trunks.push({ x: tx, y: th + 1.5, z: tz, sx: 1, sy: 1, sz: 1 });
      trees.push({ x: tx, y: th + 2 + hgt / 2, z: tz, sx: rad, sy: hgt, sz: rad, color: green, ry: rnd() * 6 });
      addObstacle(tx, tz, rad * 0.8, th + 2 + hgt, 'tree');
    }
    // Deux étages fusionnés (un seul appel de dessin), dans le même volume que l'ancien cône
    function tieredTree() {
      var parts = [[1, 0.65, -0.175], [0.7, 0.6, 0.2]].map(function (t) {
        var cone = new THREE.ConeGeometry(t[0], t[1], 5);
        cone.translate(0, t[2], 0);
        return cone.toNonIndexed().attributes.position.array;
      });
      var merged = new Float32Array(parts[0].length + parts[1].length);
      merged.set(parts[0]);
      merged.set(parts[1], parts[0].length);
      var geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(merged, 3));
      geo.computeVertexNormals();
      return geo;
    }
    instanced(low ? new THREE.ConeGeometry(1, 1, 5) : tieredTree(), new THREE.MeshLambertMaterial({ flatShading: true }), trees);
    instanced(new THREE.CylinderGeometry(0.6, 0.8, 3, 4), new THREE.MeshLambertMaterial({ color: 0x5b4331 }), trunks);

    // Villages
    var walls = [], roofs = [];
    [[-700, 1500], [1350, -900], [-900, -3000], [1400, 2600]].forEach(function (v) {
      for (var n = 0; n < 18; n++) {
        var x = v[0] + (rnd() - 0.5) * 320, z = v[1] + (rnd() - 0.5) * 320;
        var y = terrainAt(x, z);
        if (y < WATER + 4 || clearZone(x, z)) continue;
        var w = 9 + rnd() * 6, l = 11 + rnd() * 8, ry = rnd() * Math.PI;
        walls.push({ x: x, y: y + 3, z: z, sx: w, sy: 7, sz: l, ry: ry, color: rnd() < 0.5 ? 0xe4d8c0 : 0xc9b8a4 });
        roofs.push({ x: x, y: y + 8.8, z: z, sx: w * 0.78, sy: 4.6, sz: l * 0.78, ry: ry, color: snowing ? 0xeef2f8 : 0x9c4a35 });
        addObstacle(x, z, Math.max(w, l) * 0.6, y + 11, 'house');
      }
    });
    var box = new THREE.BoxGeometry(1, 1, 1);
    var roofGeo = new THREE.ConeGeometry(1, 1, 4);
    roofGeo.rotateY(Math.PI / 4);
    instanced(box, new THREE.MeshLambertMaterial(), walls);
    instanced(roofGeo, new THREE.MeshLambertMaterial({ flatShading: true }), roofs);

    // Hangars et tour de contrôle
    var buildings = [];
    [80, 200, 320].forEach(function (z) {
      buildings.push({ x: 160, y: 7, z: z, sx: 36, sy: 14, sz: 44, color: 0x9aa6b4 });
      addObstacle(160, z, 25, 14, 'hangar');
    });
    buildings.push({ x: 140, y: 16, z: 450, sx: 9, sy: 32, sz: 9, color: 0xd9d3c4 });
    buildings.push({ x: 140, y: 35, z: 450, sx: 15, sy: 6, sz: 15, color: 0x35577a });
    addObstacle(140, 450, 9, 38, 'tower');
    instanced(box, new THREE.MeshLambertMaterial(), buildings);

    // Fenêtres allumées le soir (visuel seul, hasard decoRnd)
    if (timeName === 'evening') {
      var panes = [];
      var pane = function (cx, cy, cz, ry, dx, dz, w, h) {
        if (decoRnd() > 0.7) return;
        var c = Math.cos(ry), sn = Math.sin(ry);
        panes.push({ x: cx + dx * c + dz * sn, y: cy, z: cz - dx * sn + dz * c,
                     ry: ry + (dz < 0 ? Math.PI : 0), sx: w, sy: h, sz: 1 });
      };
      walls.forEach(function (m) {
        [-1, 1].forEach(function (face) {
          [-0.25, 0.25].forEach(function (k) {
            pane(m.x, m.y, m.z, m.ry, k * m.sx, face * (m.sz / 2 + 0.08), 1.6, 1.8);
          });
        });
      });
      for (var q = 0; q < 4; q++) pane(140, 35, 450, q * Math.PI / 2, 0, 7.58, 12, 2.6);  // tour
      instanced(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ color: 0xffd27a }), panes);
    }

    // Manche à air : indique la direction du vent
    var sock = new THREE.Mesh(new THREE.ConeGeometry(1.4, 8, 8, 1, true),
      new THREE.MeshBasicMaterial({ color: 0xff7a1a, side: THREE.DoubleSide }));
    sock.geometry.rotateZ(-Math.PI / 2);          // pointe vers +X
    sock.geometry.translate(4, 0, 0);
    sock.position.set(-55, 9, 420);
    sock.rotation.y = Math.atan2(-W.wind[1], W.wind[0]);
    var mast = new THREE.Mesh(new THREE.CylinderGeometry(0.25, 0.25, 9, 4), new THREE.MeshLambertMaterial({ color: 0xbbbbbb }));
    mast.position.set(-55, 4.5, 420);
    group.add(sock, mast);

    // ---------- Nuages ----------
    var puffs = [];
    var cloudCount = low ? Math.ceil(W.clouds / 2) : W.clouds;
    for (i = 0; i < cloudCount; i++) {
      var cx = (rnd() - 0.5) * 12000, cz = (rnd() - 0.5) * 12000, cy = 1100 + rnd() * 400;
      for (j = 0; j < 5; j++) {
        var s = 70 + rnd() * 110;
        puffs.push({ x: cx + (rnd() - 0.5) * 320, y: cy + rnd() * 40, z: cz + (rnd() - 0.5) * 220, sx: s * 1.5, sy: s * 0.55, sz: s });
      }
    }
    var cloudColor = new THREE.Color(W.cloud).multiplyScalar(dayFactor + 0.1);
    puffs.forEach(function (p) {
      p.ry = decoRnd() * Math.PI * 2;
      var k = 0.8 + decoRnd() * 0.4;
      p.sx *= k; p.sz *= 2 - k;
    });
    var puffGeo = new THREE.IcosahedronGeometry(1, low ? 0 : 1);
    var pv = puffGeo.attributes.position, shade = new Float32Array(pv.count * 3);
    for (i = 0; i < pv.count; i++) {
      var py = Math.max(-0.4, pv.getY(i));             // base aplatie
      pv.setY(i, py);
      shade.fill(0.62 + 0.38 * smooth(-0.4, 0.6, py), i * 3, i * 3 + 3);
    }
    puffGeo.setAttribute('color', new THREE.BufferAttribute(shade, 3));
    puffGeo.computeVertexNormals();
    instanced(puffGeo, new THREE.MeshLambertMaterial({
      vertexColors: true,
      color: cloudColor, emissive: cloudColor.clone().multiplyScalar(0.18),
      flatShading: true, transparent: true, opacity: 0.88, depthWrite: false
    }), puffs);

    // ---------- Balisage lumineux ----------
    function dotTexture() {
      var cv = document.createElement('canvas');
      cv.width = cv.height = 32;
      var g = cv.getContext('2d');
      var grad = g.createRadialGradient(16, 16, 0, 16, 16, 16);
      grad.addColorStop(0, 'rgba(255,255,255,1)');
      grad.addColorStop(0.4, 'rgba(255,255,255,0.9)');
      grad.addColorStop(1, 'rgba(255,255,255,0)');
      g.fillStyle = grad;
      g.fillRect(0, 0, 32, 32);
      return new THREE.CanvasTexture(cv);
    }
    var dot = dotTexture();
    var glow = Math.min(1, T.lamps + W.grey * 0.45);   // plus fort le soir ou par mauvais temps

    function lightPoints(list, size) {
      var pos = new Float32Array(list.length * 3), col = new Float32Array(list.length * 3);
      list.forEach(function (l, n) {
        pos[n * 3] = l[0]; pos[n * 3 + 1] = l[1]; pos[n * 3 + 2] = l[2];
        tmpColor.set(l[3]).toArray(col, n * 3);
      });
      var geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
      var pts = new THREE.Points(geo, new THREE.PointsMaterial({
        size: size, sizeAttenuation: false, map: dot, vertexColors: true,
        transparent: true, depthWrite: false, fog: false, opacity: 0.45 + 0.55 * glow
      }));
      group.add(pts);
      return pts;
    }

    var lamps = [], halfL = RUNWAY.length / 2;
    for (var z = -halfL; z <= halfL; z += 50) {                 // bords
      var edge = Math.abs(z) > halfL - 300 ? 0xffc94a : 0xfff4d6;
      lamps.push([-27, 0.8, z, edge], [27, 0.8, z, edge]);
    }
    for (var x = -24; x <= 24; x += 6) {                        // seuils
      lamps.push([x, 0.8, halfL + 4, 0x33ff77], [x, 0.8, -halfL - 4, 0xff3b30]);
    }
    for (z = halfL + 50; z <= halfL + 350; z += 50) {           // rampe d'approche
      lamps.push([0, 1.2, z, 0xffffff]);
    }
    lamps.push([140, 40, 450, 0xff3b30]);
    [-1, 1].forEach(function (sxn) {                            // coins de la piste en herbe
      for (var dz = -320; dz <= 320; dz += 160) {
        lamps.push([STRIP.x + sxn * 62, STRIP.y + 1, STRIP.z + dz, 0xffa040]);
      }
    });
    lightPoints(lamps, 2.5 + glow * 3.5);

    // PAPI : 4 feux, 2 blancs + 2 rouges = bonne pente (3°)
    var PAPI_Z = halfL - 220;
    var papi = lightPoints([0, 1, 2, 3].map(function (n) {
      return [-38 - n * 8, 1, PAPI_Z, 0xffffff];
    }), 5 + glow * 3);
    var PAPI_ANGLES = [3.5, 3.17, 2.83, 2.5];                   // du feu intérieur à l'extérieur

    // Feux à éclats qui "courent" vers le seuil
    var strobes = lightPoints([0, 1, 2, 3, 4].map(function (n) {
      return [0, 1.5, halfL + 600 - n * 50, 0xffffff];
    }), 8 + glow * 4);

    // Halo au sol le soir
    if (glow > 0.8) {
      var halo = new THREE.MeshBasicMaterial({
        color: 0xffc878, transparent: true, opacity: 0.07, blending: THREE.AdditiveBlending, depthWrite: false
      });
      flatRect(10, RUNWAY.length, -27, 0.3, 0, halo);
      flatRect(10, RUNWAY.length, 27, 0.3, 0, halo);
    }

    // ---------- Ciel (dôme dégradé + soleil) ----------
    var sky = new THREE.Mesh(
      new THREE.SphereGeometry(1, 20, 12),
      new THREE.ShaderMaterial({
        side: THREE.BackSide, depthWrite: false, fog: false,
        uniforms: {
          top: { value: topColor }, horizon: { value: horizonColor },
          sunDir: { value: sunDir }, sunColor: { value: new THREE.Color(T.sun) },
          sunAmount: { value: 1 - W.grey }, halo: { value: T.halo }
        },
        vertexShader: [
          'varying vec3 vDir;',
          'void main() {',
          '  vDir = position;',
          '  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);',
          '}'
        ].join('\n'),
        fragmentShader: [
          'uniform vec3 top; uniform vec3 horizon; uniform vec3 sunDir; uniform vec3 sunColor;',
          'uniform float sunAmount; uniform float halo;',
          'varying vec3 vDir;',
          'void main() {',
          '  vec3 d = normalize(vDir);',
          '  vec3 c = mix(horizon, top, pow(clamp(d.y, 0.0, 1.0), 0.55));',
          '  float s = max(dot(d, sunDir), 0.0);',
          '  c += sunColor * (pow(s, 900.0) * 1.5 + pow(s, 12.0) * 0.25) * sunAmount;',
          '  float az = max(dot(normalize(d.xz + 1e-5), normalize(sunDir.xz + 1e-5)), 0.0);',
          '  c += sunColor * pow(az, 4.0) * pow(1.0 - clamp(d.y, 0.0, 1.0), 6.0) * halo * sunAmount;',
          '  gl_FragColor = vec4(c, 1.0);',
          '  #include <colorspace_fragment>',
          '}'
        ].join('\n')
      })
    );
    sky.scale.setScalar(W.view * 0.9);
    sky.renderOrder = -1;
    sky.frustumCulled = false;
    group.add(sky);

    // Étoiles : le soir, par temps clair uniquement
    var stars = null;
    if (timeName === 'evening' && weatherName === 'sun') {
      var starCount = low ? 120 : 300, starPos = new Float32Array(starCount * 3);
      for (i = 0; i < starCount; i++) {
        var az = decoRnd() * Math.PI * 2, up = 0.18 + decoRnd() * 0.82;
        var flat = Math.sqrt(1 - up * up), dist = W.view * 0.85;
        starPos.set([Math.cos(az) * flat * dist, up * dist, Math.sin(az) * flat * dist], i * 3);
      }
      var starGeo = new THREE.BufferGeometry();
      starGeo.setAttribute('position', new THREE.BufferAttribute(starPos, 3));
      stars = new THREE.Points(starGeo, new THREE.PointsMaterial({
        color: 0xdfe8ff, size: 1.8, sizeAttenuation: false, fog: false,
        transparent: true, opacity: 0.8, depthWrite: false
      }));
      stars.frustumCulled = false;
      group.add(stars);
    }

    // ---------- Précipitations ----------
    var precip = null;
    if (weatherName !== 'sun') {
      var isRain = weatherName === 'rain';
      var count = (isRain ? 900 : 1400) * (low ? 0.5 : 1);
      var BOXP = 120;
      var seeds = new Float32Array(count * 3);
      for (i = 0; i < seeds.length; i++) seeds[i] = rnd() * BOXP;
      var verts = new Float32Array(count * (isRain ? 6 : 3));
      var pgeo = new THREE.BufferGeometry();
      pgeo.setAttribute('position', new THREE.BufferAttribute(verts, 3).setUsage(THREE.DynamicDrawUsage));
      var obj = isRain
        ? new THREE.LineSegments(pgeo, new THREE.LineBasicMaterial({ color: 0xaac4dd, transparent: true, opacity: 0.45, depthWrite: false }))
        : new THREE.Points(pgeo, new THREE.PointsMaterial({ color: 0xffffff, size: 0.45, map: dot, transparent: true, opacity: 0.9, depthWrite: false }));
      obj.frustumCulled = false;
      group.add(obj);
      precip = { rain: isRain, count: count, box: BOXP, seeds: seeds, verts: verts, geo: pgeo,
                 fall: isRain ? 28 : 2.2, last: null, vel: new THREE.Vector3() };
    }

    function wrap(v, size) { return v - Math.floor(v / size) * size; }

    function updatePrecip(dt, cam, elapsed) {
      var p = precip, s = p.seeds, v = p.verts, size = p.box, half = size / 2;
      // Vitesse de la caméra, pour incliner les gouttes en vol
      if (!p.last) p.last = cam.clone();
      if (dt > 0) p.vel.copy(cam).sub(p.last).divideScalar(dt);
      if (p.vel.lengthSq() > 250000) p.vel.set(0, 0, 0);       // téléportation (redémarrage)
      p.last.copy(cam);

      var windX = W.wind[0], windZ = W.wind[1];
      var tailX = 0, tailY = 0, tailZ = 0;
      if (p.rain) {
        tailX = (p.vel.x - windX) * 0.03;
        tailY = (p.vel.y + p.fall) * 0.03;
        tailZ = (p.vel.z - windZ) * 0.03;
        var len = Math.sqrt(tailX * tailX + tailY * tailY + tailZ * tailZ);
        if (len > 4) { tailX *= 4 / len; tailY *= 4 / len; tailZ *= 4 / len; }
      }
      for (var n = 0; n < p.count; n++) {
        var k = n * 3;
        var sway = p.rain ? 0 : Math.sin(elapsed * 1.3 + n) * 0.8;
        var x = cam.x - half + wrap(s[k] + windX * elapsed + sway - cam.x, size);
        var y = cam.y - half + wrap(s[k + 1] - p.fall * elapsed - cam.y, size);
        var zz = cam.z - half + wrap(s[k + 2] + windZ * elapsed - cam.z, size);
        if (p.rain) {
          var o = n * 6;
          v[o] = x; v[o + 1] = y; v[o + 2] = zz;
          v[o + 3] = x + tailX; v[o + 4] = y + tailY; v[o + 5] = zz + tailZ;
        } else {
          v[k] = x; v[k + 1] = y; v[k + 2] = zz;
        }
      }
      p.geo.attributes.position.needsUpdate = true;
    }

    var lastWhite = [-1, -1, -1, -1];
    function updatePapi(cam) {
      var dist = cam.z - PAPI_Z;
      var angle = dist > 1 ? Math.atan2(cam.y - 1, dist) * 180 / Math.PI : 3;
      var attr = papi.geometry.attributes.color, changed = false;
      for (var n = 0; n < 4; n++) {
        var white = angle > PAPI_ANGLES[n] ? 1 : 0;
        if (white !== lastWhite[n]) {
          lastWhite[n] = white;
          tmpColor.set(white ? 0xffffff : 0xff2a1f).toArray(attr.array, n * 3);
          changed = true;
        }
      }
      if (changed) attr.needsUpdate = true;
    }

    var flashColor = new THREE.Color();
    function updateStrobes(elapsed) {
      var attr = strobes.geometry.attributes.color;
      var lit = Math.floor((elapsed * 10) % 10);   // 5 éclats puis une pause
      for (var n = 0; n < 5; n++) {
        flashColor.setScalar(n === lit ? 1 : 0.04).toArray(attr.array, n * 3);
      }
      attr.needsUpdate = true;
    }

    // ---------- API ----------
    var normalTmp = new THREE.Vector3();

    function heightAt(x, z) { return Math.max(WATER, terrainAt(x, z)); }

    function surfaceAt(x, z) {
      var ground = terrainAt(x, z, normalTmp);
      var normal = normalTmp.clone();
      var type, roughness;
      if (ground < WATER) { type = 'water'; roughness = 1; ground = WATER; normal.set(0, 1, 0); }
      else if (rectDist(x, z, 0, 0, RUNWAY.width / 2, halfL) === 0) { type = 'runway'; roughness = 0; }
      else if (rectDist(x, z, STRIP.x, STRIP.z, STRIP.width / 2, STRIP.length / 2) === 0) { type = 'strip'; roughness = 0.2; }
      else if (ground < 45) { type = 'field'; roughness = 0.5; }
      else { type = 'terrain'; roughness = 1; }
      var slope = Math.acos(Math.min(1, normal.y));
      return {
        height: ground, type: type, normal: normal, slope: slope, roughness: roughness,
        landable: type !== 'water' && slope < 0.07          // environ 4°
      };
    }

    function hitObstacle(position, radius) {
      radius = radius || 0;
      var x0 = Math.floor((position.x - radius) / BUCKET), x1 = Math.floor((position.x + radius) / BUCKET);
      var z0 = Math.floor((position.z - radius) / BUCKET), z1 = Math.floor((position.z + radius) / BUCKET);
      for (var bx = x0; bx <= x1; bx++) {
        for (var bz = z0; bz <= z1; bz++) {
          var list = obstacles.get(bx + ':' + bz);
          if (!list) continue;
          for (var n = 0; n < list.length; n++) {
            var o = list[n], dx = position.x - o.x, dz = position.z - o.z, r = o.r + radius;
            if (position.y - radius * 0.3 < o.top && dx * dx + dz * dz < r * r) return o.type;
          }
        }
      }
      return null;
    }

    function update(dt, camera, elapsed) {
      var cam = camera.position;
      sky.position.copy(cam);
      if (stars) stars.position.copy(cam);
      if (waves) waves.offset.set((elapsed * 0.02) % 1, (elapsed * 0.013) % 1);
      updatePapi(cam);
      updateStrobes(elapsed);
      if (precip) updatePrecip(dt, cam, elapsed);
    }

    function dispose() {
      group.traverse(function (o) {
        if (o.geometry) o.geometry.dispose();
        if (o.material) {
          if (o.material.map) o.material.map.dispose();
          if (o.material.normalMap) o.material.normalMap.dispose();
          o.material.dispose();
        }
        if (o.isInstancedMesh) o.dispose();
      });
      scene.remove(group);
      scene.fog = previousFog;
      scene.background = previousBackground;
      obstacles.clear();
    }

    return {
      group: group,
      heightAt: heightAt,
      surfaceAt: surfaceAt,
      hitObstacle: hitObstacle,
      update: update,
      dispose: dispose,
      runway: RUNWAY,
      strip: STRIP,
      waterLevel: WATER,
      halfSize: HALF,
      viewDistance: W.view,
      spawn: { x: 0, y: 0.15, z: halfL - 80, heading: 0 },  // heading 0 = vers -Z
      weather: weatherName,
      time: timeName,
      needsLandingLights: glow > 0.7,
      conditions: {
        wind: { x: W.wind[0], z: W.wind[1] },
        turbulence: W.turbulence,
        grip: W.grip,
        rain: weatherName === 'rain' ? 1 : 0,
        snow: snowing ? 1 : 0
      }
    };
  }

  SKY.World = { create: create };
})();
