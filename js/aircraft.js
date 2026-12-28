/* Ciel Libre - avions : modèles low-poly, moteur, vol, train, atterrissage, dégâts.
 *
 *   var plane = SKY.Aircraft.create(scene, type, world);    type : 'fighter' | 'light' | 'liner'
 *   plane.update(dt, input, elapsed)
 *     input = { pitch, roll, yaw : -1..1 (pitch +1 = cabrer), throttle : -1|0|1, boost, brake : bool }
 *   plane.toggleEngine()  plane.toggleGear()
 *   plane.takeEvents()    événements depuis le dernier appel : [{ name, ... }]
 *   plane.reset()         retour au seuil de piste, moteur coupé
 *
 * Repère local : nez vers -Z, aile droite vers +X, Y vers le haut.
 */
(function () {
  'use strict';
  var SKY = window.SKY = window.SKY || {};
  var G = 9.81;

  // Vitesses en m/s. sink* = vitesse d'impact verticale (douce / fatale).
  var SPECS = {
    fighter: {
      label: 'Chasseur', thrust: 26, maxSpeed: 230, boostMul: 1.6, stall: 55, landMax: 100,
      pitch: 1.25, roll: 2.6, yaw: 0.5, response: 6, align: 4.0, turnGain: 1.8,
      sinkSoft: 6, sinkCrash: 14, gearH: 2.3, bellyH: 1.0, radius: 4, startTime: 2.0, heat: 1.0,
      camera: { back: 22, up: 6, seat: [0, 1.35, -3.2] }
    },
    light: {
      label: 'Avion léger', thrust: 7, maxSpeed: 75, boostMul: 1.6, stall: 26, landMax: 48,
      pitch: 0.95, roll: 1.8, yaw: 0.6, response: 5, align: 4.0, turnGain: 1.3,
      sinkSoft: 4, sinkCrash: 10, gearH: 1.7, bellyH: 0.8, radius: 3.5, startTime: 2.2, heat: 0.8,
      camera: { back: 17, up: 4.5, seat: [0, 0.95, -0.9] }
    },
    liner: {
      label: 'Avion de ligne', thrust: 8, maxSpeed: 160, boostMul: 1.35, stall: 60, landMax: 92,
      pitch: 0.45, roll: 0.75, yaw: 0.25, response: 2, align: 2.2, turnGain: 1.5,
      sinkSoft: 5, sinkCrash: 11, gearH: 5.0, bellyH: 2.6, radius: 12, startTime: 3.4, heat: 0.9,
      camera: { back: 62, up: 17, seat: [0, 1.3, -19.5] }
    }
  };

  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function approach(v, target, step) { return v < target ? Math.min(target, v + step) : Math.max(target, v - step); }
  function damp(v, target, rate, dt) { return v + (target - v) * (1 - Math.exp(-rate * dt)); }

  // ======================= MODÈLES ========================================
  function mat(color, extra) {
    var p = { color: color, flatShading: true };
    for (var k in extra) p[k] = extra[k];
    return new THREE.MeshLambertMaterial(p);
  }

  function add(parent, geometry, material, x, y, z) {
    var m = new THREE.Mesh(geometry, material);
    m.position.set(x || 0, y || 0, z || 0);
    parent.add(m);
    return m;
  }

  // Tronçon de fuselage le long de Z (rFront côté nez)
  function tube(parent, material, rFront, rBack, length, z, y, sides) {
    var geo = new THREE.CylinderGeometry(rFront, rBack, length, sides || 8);
    geo.rotateX(-Math.PI / 2);
    return add(parent, geo, material, 0, y || 0, z);
  }

  // Surface horizontale définie par son contour [x, z]
  function slab(parent, material, points, thickness, y) {
    var shape = new THREE.Shape();
    points.forEach(function (p, i) { shape[i ? 'lineTo' : 'moveTo'](p[0], -p[1]); });
    var geo = new THREE.ExtrudeGeometry(shape, { depth: thickness, bevelEnabled: false });
    geo.rotateX(-Math.PI / 2);
    return add(parent, geo, material, 0, y, 0);
  }

  // Dérive verticale définie par son contour [z, y]
  function fin(parent, material, points, thickness, x) {
    var shape = new THREE.Shape();
    points.forEach(function (p, i) { shape[i ? 'lineTo' : 'moveTo'](-p[0], p[1]); });
    var geo = new THREE.ExtrudeGeometry(shape, { depth: thickness, bevelEnabled: false });
    geo.rotateY(Math.PI / 2);
    return add(parent, geo, material, x - thickness / 2, 0, 0);
  }

  // Aile symétrique à partir du demi-contour droit
  function wing(parent, material, half, thickness, y) {
    var left = half.slice().reverse().map(function (p) { return [-p[0], p[1]]; });
    return slab(parent, material, half.concat(left), thickness, y);
  }

  function glassMat() {
    return new THREE.MeshPhongMaterial({ color: 0x2f5f8a, emissive: 0x0a1a2a, specular: 0xbfe0ff, shininess: 90, flatShading: true });
  }

  // Même forme posée de chaque côté (sans traverser le fuselage)
  function slabPair(parent, material, points, thickness, y) {
    [1, -1].forEach(function (s) {
      slab(parent, material, points.map(function (p) { return [p[0] * s, p[1]]; }), thickness, y);
    });
  }

  function gearLeg(parent, x, z, attachY, groundY, wheelR, dark, metal) {
    var leg = new THREE.Group();
    leg.position.set(x, attachY, z);
    var len = attachY - groundY - wheelR;
    add(leg, new THREE.CylinderGeometry(wheelR * 0.18, wheelR * 0.18, len, 5), metal, 0, -len / 2, 0);
    var wheel = new THREE.CylinderGeometry(wheelR, wheelR, wheelR * 0.7, 10);
    wheel.rotateZ(Math.PI / 2);
    add(leg, wheel, dark, 0, -len, 0);
    parent.add(leg);
    return leg;
  }

  function navLights(parent, x, y, z) {
    var geo = new THREE.SphereGeometry(0.18, 6, 4);
    add(parent, geo, new THREE.MeshBasicMaterial({ color: 0xff2a1f }), -x, y, z);
    add(parent, geo, new THREE.MeshBasicMaterial({ color: 0x22ff66 }), x, y, z);
  }

  function buildFighter() {
    var g = new THREE.Group();
    var body = mat(0x7d8794), trim = mat(0x4b5563), dark = mat(0x1c1f24), metal = mat(0xb8bec7);
    tube(g, body, 0.85, 0.95, 7, 0.5);
    tube(g, body, 0.05, 0.85, 4.5, -5.25);
    tube(g, dark, 0.8, 0.6, 1.2, 4.6);
    var canopy = add(g, new THREE.SphereGeometry(0.7, 8, 6), glassMat(), 0, 0.75, -2.8);
    canopy.scale.set(0.85, 0.75, 2.2);
    wing(g, body, [[0.7, -2], [5.6, 2.2], [5.6, 3.2], [0.7, 3.4]], 0.14, -0.15);
    wing(g, trim, [[0.6, 2.8], [2.9, 4.6], [2.9, 5.1], [0.6, 4.8]], 0.1, 0);
    var stripe = mat(0xf2b233);
    slabPair(g, stripe, [[4.6, 1.34], [5.62, 2.21], [5.62, 3.21], [4.6, 3.24]], 0.17, -0.165);
    tube(g, stripe, 0.945, 0.95, 0.35, 2.8);
    var frame = add(g, new THREE.TorusGeometry(0.7, 0.05, 4, 10, Math.PI), dark, 0, 0.75, -2.5);
    frame.scale.set(0.85, 0.75, 1);
    [-1, 1].forEach(function (s) {                        // entrées d'air
      add(g, new THREE.BoxGeometry(0.4, 0.55, 1.8), trim, s * 0.95, -0.2, -1.2);
      add(g, new THREE.BoxGeometry(0.3, 0.42, 0.05), dark, s * 0.97, -0.2, -2.12);
    });
    [-0.9, 0.9].forEach(function (x) {
      var f = fin(g, trim, [[1.6, 0.6], [4.0, 3.0], [4.9, 3.0], [4.6, 0.6]], 0.12, x);
      f.rotation.z = x > 0 ? -0.18 : 0.18;
      f.position.x += x > 0 ? -0.1 : 0.1;
      var band = fin(g, stripe, [[3.4, 2.4], [3.7, 2.7], [4.86, 2.7], [4.83, 2.4]], 0.16, x);
      band.rotation.z = f.rotation.z;
      band.position.x = f.position.x - 0.02;
    });
    var flameGeo = new THREE.ConeGeometry(0.55, 3.2, 8, 1, true);
    flameGeo.rotateX(Math.PI / 2);
    flameGeo.translate(0, 0, 1.6);
    var flame = add(g, flameGeo, new THREE.MeshBasicMaterial({
      color: 0xff8a2a, transparent: true, opacity: 0.85, blending: THREE.AdditiveBlending, depthWrite: false
    }), 0, 0, 5.1);
    navLights(g, 5.6, -0.08, 2.7);
    var gear = [
      gearLeg(g, 0, -4.2, -0.5, -2.3, 0.4, dark, metal),
      gearLeg(g, -1.5, 1.4, -0.5, -2.3, 0.5, dark, metal),
      gearLeg(g, 1.5, 1.4, -0.5, -2.3, 0.5, dark, metal)
    ];
    return {
      group: g, gear: gear, flame: flame, prop: null,
      anchors: { tips: [[-5.6, -0.1, 2.7], [5.6, -0.1, 2.7]], engines: [[0, 0, 5.2]], belly: [[0, -1, 0]] }
    };
  }

  function buildLight() {
    var g = new THREE.Group();
    var body = mat(0xf2efe6), accent = mat(0xc8382e), dark = mat(0x1c1f24), metal = mat(0xb8bec7);
    tube(g, accent, 0.55, 0.72, 1.3, -2.45);
    tube(g, body, 0.72, 0.72, 2.0, -0.8);
    tube(g, body, 0.72, 0.2, 3.8, 2.1);
    var cab = add(g, new THREE.BoxGeometry(1.15, 0.65, 1.6), glassMat(), 0, 0.68, -0.9);
    cab.scale.set(1, 1, 1);
    wing(g, body, [[0, -1.6], [5.4, -1.45], [5.4, -0.2], [0, 0.05]], 0.16, 1.05);
    slabPair(g, accent, [[4.5, -1.47], [5.45, -1.45], [5.45, -0.2], [4.5, -0.18]], 0.18, 1.04);
    fin(g, body, [[3.26, 1.25], [3.36, 1.45], [4.17, 1.45], [4.16, 1.25]], 0.13, 0);
    tube(g, accent, 0.581, 0.533, 0.35, 1.5);
    [-0.585, 0.585].forEach(function (x) {                // montants de verrière
      [-1.68, -0.95, -0.12].forEach(function (z) {
        add(g, new THREE.BoxGeometry(0.05, 0.65, 0.07), body, x, 0.68, z);
      });
    });
    wing(g, body, [[0, 3.0], [2.1, 3.3], [2.1, 3.9], [0, 4.0]], 0.1, 0.15);
    fin(g, accent, [[2.7, 0.2], [3.6, 1.9], [4.2, 1.9], [4.1, 0.2]], 0.1, 0);
    [-1, 1].forEach(function (s) {
      var strut = add(g, new THREE.BoxGeometry(0.09, 1.9, 0.12), metal, s * 1.55, 0.45, -0.8);
      strut.rotation.z = -s * 1.02;
    });
    var prop = new THREE.Group();
    prop.position.set(0, 0, -3.2);
    add(prop, new THREE.ConeGeometry(0.28, 0.5, 8), dark).rotation.x = -Math.PI / 2;
    var blades = add(prop, new THREE.BoxGeometry(0.16, 2.5, 0.06), dark);
    var disc = add(prop, new THREE.CircleGeometry(1.25, 20), new THREE.MeshBasicMaterial({
      color: 0x222222, transparent: true, opacity: 0.18, side: THREE.DoubleSide, depthWrite: false
    }));
    disc.visible = false;
    g.add(prop);
    navLights(g, 5.45, 1.13, -0.8);
    var gear = [
      gearLeg(g, 0, -2.2, -0.4, -1.7, 0.32, dark, metal),
      gearLeg(g, -1.2, -0.3, -0.4, -1.7, 0.38, dark, metal),
      gearLeg(g, 1.2, -0.3, -0.4, -1.7, 0.38, dark, metal)
    ];
    return {
      group: g, gear: gear, flame: null, prop: { hub: prop, blades: blades, disc: disc },
      anchors: { tips: [[-5.4, 1.1, -0.8], [5.4, 1.1, -0.8]], engines: [[0, -0.2, -2.6]], belly: [[0, -0.7, 0]] }
    };
  }

  function buildLiner() {
    var g = new THREE.Group();
    var body = mat(0xf4f6f9), blue = mat(0x1f4e8c), dark = mat(0x1c1f24), metal = mat(0xb8bec7);
    var glass = glassMat();
    tube(g, body, 2.4, 2.4, 30, 0, 0, 12);
    tube(g, body, 0.6, 2.4, 6, -18, 0, 12);
    tube(g, body, 2.4, 0.5, 9, 19.5, 0, 12);
    add(g, new THREE.BoxGeometry(2.6, 0.7, 1.2), glass, 0, 1.25, -18.3);
    var portholes = new THREE.InstancedMesh(new THREE.BoxGeometry(0.34, 0.46, 0.5), glass, 56);
    var spot = new THREE.Matrix4();
    for (var n = 0; n < 56; n++) {                        // 28 hublots par côté
      portholes.setMatrixAt(n, spot.makeTranslation(n % 2 ? 2.14 : -2.14, 0.6, -13 + Math.floor(n / 2) * 0.96));
    }
    g.add(portholes);
    [-2.38, 2.38].forEach(function (x) { add(g, new THREE.BoxGeometry(0.08, 0.22, 30), blue, x, -0.1, 0); });
    fin(g, body, [[19.18, 7], [19.99, 8], [24.45, 8], [24.23, 7]], 0.46, 0);
    [-20.9, 20.9].forEach(function (x) {                  // ailettes de bout d'aile
      fin(g, blue, [[5, -0.9], [6.4, 0.6], [7.2, 0.6], [7.2, -0.9]], 0.15, x);
    });
    wing(g, metal, [[2, -5], [21, 5], [21, 7.2], [8, 4.2], [2, 4.2]], 0.45, -1.1);
    wing(g, metal, [[1, 17], [8.5, 22], [8.5, 23.4], [1, 22]], 0.3, 0.5);
    fin(g, blue, [[15, 1.8], [22, 10.5], [25, 10.5], [23, 1.4]], 0.4, 0);
    [-7.5, 7.5].forEach(function (x) {
      var nacelle = new THREE.CylinderGeometry(1.35, 1.1, 4.6, 10);
      nacelle.rotateX(-Math.PI / 2);
      add(g, nacelle, blue, x, -2.4, -1);
      var intake = new THREE.CircleGeometry(1.1, 10);
      intake.rotateY(Math.PI);
      add(g, intake, dark, x, -2.4, -3.32);
    });
    navLights(g, 21, -0.85, 6);
    var gear = [
      gearLeg(g, 0, -14, -1.8, -5, 0.8, dark, metal),
      gearLeg(g, -3.6, 2, -1.2, -5, 1.0, dark, metal),
      gearLeg(g, 3.6, 2, -1.2, -5, 1.0, dark, metal)
    ];
    return {
      group: g, gear: gear, flame: null, prop: null,
      anchors: { tips: [[-21, -0.8, 6], [21, -0.8, 6]], engines: [[-7.5, -2.4, 1.6], [7.5, -2.4, 1.6]], belly: [[0, -2.5, 0]] }
    };
  }

  var BUILDERS = { fighter: buildFighter, light: buildLight, liner: buildLiner };

  // ======================= SIMULATION =====================================
  function create(scene, type, world) {
    type = SPECS[type] ? type : 'fighter';
    var spec = SPECS[type];
    var model = BUILDERS[type]();
    scene.add(model.group);

    var events = [];
    function emit(name, data) {
      var e = data || {};
      e.name = name;
      events.push(e);
    }

    var X = new THREE.Vector3(1, 0, 0), Y = new THREE.Vector3(0, 1, 0), Z = new THREE.Vector3(0, 0, 1);
    var f = new THREE.Vector3(), r = new THREE.Vector3(), u = new THREE.Vector3();
    var dir = new THREE.Vector3(), axis = new THREE.Vector3(), probe = new THREE.Vector3();
    var q = new THREE.Quaternion(), euler = new THREE.Euler();

    var s = {
      type: type, spec: spec, group: model.group, anchors: model.anchors,
      position: new THREE.Vector3(), velocity: new THREE.Vector3(), quaternion: new THREE.Quaternion()
    };

    function axes() {
      f.set(0, 0, -1).applyQuaternion(s.quaternion);
      r.set(1, 0, 0).applyQuaternion(s.quaternion);
      u.set(0, 1, 0).applyQuaternion(s.quaternion);
    }
    function heading() { return Math.atan2(f.x, -f.z); }
    function bankAngle() { return Math.atan2(-r.y, u.y); }        // + = aile droite basse
    function pitchAngle() { return Math.asin(clamp(f.y, -1, 1)); }
    function rotateLocal(a, angle) { s.quaternion.multiply(q.setFromAxisAngle(a, angle)); }
    function rotateWorld(a, angle) { s.quaternion.premultiply(q.setFromAxisAngle(a, angle)); }
    function setAttitude(head, pitch) {
      s.quaternion.setFromEuler(euler.set(pitch, -head, 0, 'YXZ'));
      axes();
    }
    function clearance() { return s.gearProgress > 0.95 ? spec.gearH : spec.bellyH; }

    function reset() {
      var sp = world.spawn;
      s.velocity.set(0, 0, 0);
      s.position.set(sp.x, world.heightAt(sp.x, sp.z) + spec.gearH, sp.z);
      setAttitude(sp.heading, 0);
      s.ctrl = { pitch: 0, roll: 0, yaw: 0 };
      s.engine = 'off';          // 'off' | 'starting' | 'running' | 'failed'
      s.startTimer = 0;
      s.throttle = 0;
      s.rpm = 0;
      s.temp = 0;
      s.overheatTime = 0;
      s.health = 100;
      s.boost = 1;
      s.boosting = false;
      s.boostLocked = false;
      s.boostDelay = 0;
      s.boostUsed = false;
      s.gearDown = true;
      s.gearProgress = 1;
      s.onGround = true;
      s.groundPitch = 0;
      s.groundTime = 10;
      s.surface = 'runway';
      s.crashed = false;
      s.flown = false;
      s.landingPending = false;
      s.speed = 0;
      s.altitude = 0;
      s.agl = 0;
      s.alerts = { collision: false, overheat: false, stall: false, gear: false, failure: false };
      s.boundaryWarned = false;
      events.length = 0;
      model.group.visible = true;
      syncModel(0, 0);
    }

    function crash(reason) {
      if (s.crashed) return;
      s.crashed = true;
      s.health = 0;
      s.boosting = false;
      s.engine = 'off';
      s.rpm = 0;
      s.speed = 0;
      for (var k in s.alerts) s.alerts[k] = false;
      emit('crash', {
        reason: reason, position: s.position.clone(), velocity: s.velocity.clone(),
        water: s.surface === 'water'
      });
      s.velocity.set(0, 0, 0);
    }

    function damage(amount, reason) {
      if (s.crashed || amount <= 0) return;
      s.health = Math.max(0, s.health - amount);
      if (s.health <= 0) crash(reason);
    }

    function failEngine(message) {
      if (s.engine !== 'running') return;
      s.engine = 'failed';
      s.boosting = false;
      emit('engineFail');
      emit('message', { text: message });
    }

    function toggleEngine() {
      if (s.crashed) return;
      if (s.engine === 'off' || s.engine === 'failed') {
        if (s.engine === 'failed' && (s.temp > 0.5 || s.health < 15)) {
          emit('message', { text: s.health < 15 ? 'Moteur irréparable : plane jusqu’au sol' : 'Moteur trop chaud, attends un peu' });
          return;
        }
        s.engine = 'starting';
        s.startTimer = spec.startTime;
        emit('engineStart');
        emit('message', { text: 'Démarrage du moteur…' });
      } else {
        s.engine = 'off';
        emit('message', { text: 'Moteur coupé' });
      }
    }

    function toggleGear() {
      if (s.crashed) return;
      if (s.onGround) {
        emit('message', { text: 'Impossible de rentrer le train au sol' });
        return;
      }
      s.gearDown = !s.gearDown;
      emit('gear');
    }

    // ---------- Moteur, température, boost ----------
    function updateEngine(dt, input) {
      s.throttle = clamp(s.throttle + input.throttle * 0.55 * dt, 0, 1);

      if (s.engine === 'starting') {
        s.startTimer -= dt;
        if (s.startTimer <= 0) {
          s.engine = 'running';
          emit('message', { text: 'Moteur prêt : R pour les gaz' });
        }
      }

      var running = s.engine === 'running';
      var wantsBoost = input.boost && running && !s.boostLocked && s.boost > 0;
      s.boosting = wantsBoost;
      if (wantsBoost) {
        s.boost = Math.max(0, s.boost - 0.22 * dt);
        s.boostDelay = 1;
        s.boostUsed = true;
        if (s.boost === 0) s.boostLocked = true;
      } else {
        s.boostDelay -= dt;
        if (s.boostDelay <= 0) s.boost = Math.min(1, s.boost + 0.09 * dt);
        if (s.boost > 0.25) s.boostLocked = false;
        if (s.boost === 1 && s.boostUsed) {
          s.boostUsed = false;
          emit('boostReady');
        }
      }

      var target = running ? 0.18 + 0.82 * s.throttle : (s.engine === 'starting' ? 0.12 : 0);
      s.rpm = damp(s.rpm, target, type === 'liner' ? 0.9 : 1.8, dt);
      if (s.rpm < 0.005) s.rpm = 0;

      // Équilibre thermique : 0.72 plein gaz, le boost et les dégâts font déborder
      var heatTarget = running ? (0.28 + 0.44 * s.throttle + (s.health < 50 ? 0.22 : 0)) * spec.heat : 0;
      if (world.conditions.snow) heatTarget *= 0.92;
      s.temp = damp(s.temp, heatTarget, running ? 0.09 : 0.14, dt);
      if (s.boosting) s.temp += 0.1 * spec.heat * dt;
      s.temp = clamp(s.temp, 0, 1);

      if (running && s.temp > 0.98) {
        s.overheatTime += dt;
        damage(3 * dt, 'Moteur détruit par la surchauffe');
        if (s.overheatTime > 2.2) failEngine('Surchauffe : panne moteur. Laisse refroidir puis I');
      } else {
        s.overheatTime = Math.max(0, s.overheatTime - dt);
      }
      // Ratés aléatoires quand la cellule est très abîmée
      if (running && s.health < 30 && Math.random() < dt * 0.04) failEngine('Panne moteur ! I pour relancer');
    }

    function thrust() {
      if (s.engine !== 'running') return 0;
      var cold = s.temp < 0.15 ? 0.8 : 1;                       // moteur froid
      var wounded = 0.55 + 0.45 * s.health / 100;
      var altitude = 1 - clamp((s.position.y - 2500) / 1500, 0, 0.8);
      var power = clamp((s.rpm - 0.18) / 0.82, 0, 1);
      if (s.boosting) power = Math.max(power, 0.8) * spec.boostMul;
      return spec.thrust * power * cold * wounded * altitude;
    }

    function drag(speed) {
      var k = spec.thrust / (spec.maxSpeed * spec.maxSpeed);
      return k * speed * speed * (1 + 0.45 * s.gearProgress);
    }

    // ---------- Au sol ----------
    function updateGround(dt, input) {
      var speed = Math.hypot(s.velocity.x, s.velocity.z);
      var head = heading();
      var belly = s.gearProgress < 0.95;
      s.groundTime += dt;

      head += s.ctrl.yaw * 0.9 * clamp(speed / 6, 0, 1) / (1 + speed / 45) * dt;

      var friction = speed > 0.01 ? 0.35 : 0;
      if (input.brake) friction += 9 * world.conditions.grip * (type === 'liner' ? 0.7 : 1);
      if (belly) friction += 7;
      speed = Math.max(0, speed + (thrust() - drag(speed) - friction) * dt);

      // Rotation : le nez ne se lève qu'avec assez de vitesse
      if (s.ctrl.pitch > 0.1 && speed > spec.stall * 0.85 && !belly) {
        s.groundPitch = Math.min(0.2, s.groundPitch + spec.pitch * 0.35 * s.ctrl.pitch * dt);
      } else {
        s.groundPitch = approach(s.groundPitch, 0, 0.18 * dt);
      }
      setAttitude(head, s.groundPitch);
      s.velocity.set(Math.sin(head) * speed, 0, -Math.cos(head) * speed);
      s.position.addScaledVector(s.velocity, dt);

      var surf = world.surfaceAt(s.position.x, s.position.z);
      s.surface = surf.type;
      if (surf.type === 'water') { crash('Amerrissage fatal dans la rivière'); return; }

      // Décollage
      if (!belly && speed >= spec.stall && s.groundPitch > 0.035 && s.ctrl.pitch > 0.1 && s.groundTime > 1) {
        s.onGround = false;
        s.flown = true;
        s.landingPending = false;
        s.position.y += 0.2;
        s.velocity.y = Math.max(1.5, speed * Math.sin(s.groundPitch));
        emit('liftoff');
        return;
      }

      var floor = surf.height + clearance();
      if (s.position.y - floor > 1.5) { s.onGround = false; return; }   // le sol se dérobe
      s.position.y = floor;

      // Terrain impraticable : dégâts progressifs ou crash
      if (!surf.landable && speed > 1) {
        if (surf.slope > 0.3 && speed > 15) { crash('Percuté un relief au roulage'); return; }
        damage((3 + speed * 0.9) * dt, 'Appareil détruit sur un sol accidenté');
      } else if (surf.roughness > 0.3 && speed > spec.stall * 0.6) {
        damage(surf.roughness * (speed / spec.landMax) * 4 * dt, 'Train détruit dans les champs');
      }
      if (belly && speed > 3) emit('scrape', { speed: speed });

      if (s.landingPending && speed < 1.5) {
        s.landingPending = false;
        emit('landed');
        emit('message', { text: 'Atterrissage réussi !' });
      }
    }

    // ---------- Contact air -> sol ----------
    function touchdown(surf) {
      var v = s.velocity;
      var impact = -v.dot(surf.normal);                 // vitesse vers le sol
      var speed = v.length();
      var bank = Math.abs(bankAngle()) * 180 / Math.PI;
      var pitch = pitchAngle() * 180 / Math.PI;
      var belly = s.gearProgress < 0.95;
      var head = heading();

      if (surf.type === 'water') return crash('Impact dans l’eau');
      if (!surf.landable && (speed > spec.stall * 0.6 || surf.slope > 0.25)) return crash('Collision avec le relief');
      if (impact > spec.sinkCrash) return crash('Impact trop violent (vitesse verticale)');
      if (bank > 30) return crash('Atterrissage trop incliné : l’aile a touché');
      if (pitch < -14) return crash('Atterrissage sur le nez');
      if (speed > spec.landMax * 1.35) return crash('Beaucoup trop rapide pour se poser');

      var hurt = 0, notes = [];
      if (impact > spec.sinkSoft) {
        hurt += (impact - spec.sinkSoft) / (spec.sinkCrash - spec.sinkSoft) * 60;
        notes.push('trop dur');
      }
      if (speed > spec.landMax) {
        hurt += (speed - spec.landMax) / spec.landMax * 90;
        notes.push('trop rapide');
      }
      if (bank > 10) { hurt += (bank - 10) * 1.5; notes.push('incliné'); }
      if (belly) { hurt += 40 + speed / spec.landMax * 15; notes.push('train rentré'); }
      if (!surf.landable) { hurt += 35; notes.push('terrain non plat'); }
      else hurt += surf.roughness * 5 * speed / spec.landMax;

      s.onGround = true;
      s.groundTime = 0;
      s.groundPitch = belly ? 0 : clamp(pitch * Math.PI / 180, 0, 0.2);
      s.position.y = surf.height + clearance();
      v.y = 0;
      v.setLength(speed);
      setAttitude(head, s.groundPitch);
      s.landingPending = s.flown;

      emit('touchdown', { force: clamp(impact / spec.sinkCrash, 0, 1), damage: hurt, belly: belly, surface: surf.type });
      if (notes.length) emit('message', { text: 'Atterrissage ' + notes.join(', ') + ' (−' + Math.round(hurt) + ' %)' });
      else emit('message', { text: 'Bel atterrissage. B pour freiner' });
      damage(hurt, 'Appareil brisé à l’atterrissage');
    }

    // ---------- En vol ----------
    function updateAir(dt, input, elapsed) {
      axes();
      var speed = s.velocity.length();
      var lift = clamp(Math.pow(speed / spec.stall, 2), 0, 1);
      var authority = clamp(speed / (spec.stall * 1.15), 0.15, 1) * (0.6 + 0.4 * s.health / 100);

      rotateLocal(X, s.ctrl.pitch * spec.pitch * authority * dt);
      rotateLocal(Z, -s.ctrl.roll * spec.roll * authority * dt);
      rotateLocal(Y, -s.ctrl.yaw * spec.yaw * authority * dt);
      axes();

      // Ailes ramenées à plat quand on lâche le roulis
      var bank = bankAngle();
      if (Math.abs(input.roll) < 0.05 && Math.abs(bank) < 1.25 && u.y > 0) rotateLocal(Z, bank * 0.7 * dt);

      // Virage incliné
      if (u.y > 0) rotateWorld(Y, clamp(G * r.y / Math.max(speed, spec.stall), -0.6, 0.6) * spec.turnGain * dt);

      // Décrochage : le nez tombe
      if (lift < 1) {
        axis.set(f.z, 0, -f.x);                        // f x (0,-1,0)
        if (axis.lengthSq() > 1e-5) rotateWorld(axis.normalize(), (1 - lift) * 1.3 * dt);
      }

      // Turbulences
      var turb = world.conditions.turbulence * (type === 'liner' ? 0.35 : 1);
      rotateLocal(Z, Math.sin(elapsed * 2.3) * Math.sin(elapsed * 0.9) * turb * 0.05 * dt * 3);
      rotateLocal(X, Math.sin(elapsed * 3.1 + 1) * turb * 0.02 * dt);
      s.quaternion.normalize();
      axes();

      // La trajectoire suit le nez tant que l'aile porte
      if (speed > 0.5) dir.copy(s.velocity).divideScalar(speed); else dir.copy(f);
      var newSpeed = Math.max(0, speed + (thrust() - drag(speed) - G * dir.y) * dt);
      dir.lerp(f, 1 - Math.exp(-spec.align * lift * dt)).normalize();
      s.velocity.copy(dir).multiplyScalar(newSpeed);
      s.velocity.y -= G * (1 - lift) * dt;

      s.position.addScaledVector(s.velocity, dt);
      s.position.x += world.conditions.wind.x * 0.4 * dt;
      s.position.z += world.conditions.wind.z * 0.4 * dt;

      keepInside(dt);

      var surf = world.surfaceAt(s.position.x, s.position.z);
      s.surface = surf.type;
      if (s.position.y - clearance() <= surf.height) {
        if (s.velocity.dot(surf.normal) < 0) touchdown(surf);
        else s.position.y = surf.height + clearance();
      }
    }

    // Bord de carte : demi-tour assisté
    function keepInside(dt) {
      var limit = world.halfSize - 900;
      var outside = Math.abs(s.position.x) > limit || Math.abs(s.position.z) > limit;
      if (outside) {
        axes();
        var toCenter = Math.atan2(-s.position.x, s.position.z);
        var diff = Math.atan2(Math.sin(toCenter - heading()), Math.cos(toCenter - heading()));
        rotateWorld(Y, -clamp(diff, -0.8, 0.8) * dt);
        if (!s.boundaryWarned) emit('message', { text: 'Limite de la zone : demi-tour automatique' });
      }
      s.boundaryWarned = outside;
      // Sécurité absolue : on ne sort jamais de la grille
      s.position.x = clamp(s.position.x, -world.halfSize + 50, world.halfSize - 50);
      s.position.z = clamp(s.position.z, -world.halfSize + 50, world.halfSize - 50);
    }

    // ---------- Alarmes ----------
    function updateAlerts() {
      var a = s.alerts;
      a.overheat = s.temp > 0.85;
      a.failure = s.engine === 'failed';
      a.stall = !s.onGround && s.speed < spec.stall * 1.08;
      a.gear = !s.onGround && !s.gearDown && s.agl < 120 && s.velocity.y < -1 && s.speed < spec.landMax * 1.3;
      a.collision = false;
      if (s.onGround) return;

      for (var t = 0.6; t <= 3.01; t += 0.6) {
        probe.copy(s.position).addScaledVector(s.velocity, t);
        if (world.hitObstacle(probe, spec.radius)) { a.collision = true; return; }
        var surf = world.surfaceAt(probe.x, probe.z);
        if (probe.y - clearance() < surf.height) {
          // Pas d'alarme pour une approche correcte
          var gentle = surf.landable && s.gearDown && -s.velocity.y < spec.sinkSoft * 1.2 && s.speed < spec.landMax * 1.2;
          a.collision = !gentle;
          return;
        }
      }
    }

    // ---------- Apparence ----------
    function syncModel(dt, elapsed) {
      model.group.position.copy(s.position);
      model.group.quaternion.copy(s.quaternion);
      var p = s.gearProgress;
      model.gear.forEach(function (leg) {
        leg.visible = p > 0.03;
        leg.scale.y = Math.max(0.05, p);
      });
      if (model.prop) {
        model.prop.hub.rotation.z += s.rpm * 55 * dt;
        model.prop.disc.visible = s.rpm > 0.3;
        model.prop.blades.visible = s.rpm < 0.6;
      }
      if (model.flame) {
        var power = s.engine === 'running' ? (s.boosting ? 1.6 : s.throttle * 0.8) : 0;
        model.flame.visible = power > 0.05;
        model.flame.scale.set(1, 1, power * (0.9 + 0.15 * Math.sin(elapsed * 60)));
      }
    }

    function update(dt, input, elapsed) {
      if (s.crashed) return;
      var c = s.ctrl;
      c.pitch = damp(c.pitch, input.pitch, spec.response, dt);
      c.roll = damp(c.roll, input.roll, spec.response, dt);
      c.yaw = damp(c.yaw, input.yaw, spec.response, dt);

      updateEngine(dt, input);
      if (s.crashed) return;
      s.gearProgress = approach(s.gearProgress, s.gearDown ? 1 : 0, dt / 1.6);

      axes();
      if (s.onGround) updateGround(dt, input);
      else updateAir(dt, input, elapsed);

      if (!s.crashed) {
        var hit = world.hitObstacle(s.position, spec.radius);
        if (hit) {
          var names = { tree: 'un arbre', house: 'une maison', hangar: 'un hangar', tower: 'la tour de contrôle' };
          crash('Collision avec ' + names[hit]);
        }
      }

      s.speed = s.crashed ? 0 : s.velocity.length();
      s.altitude = Math.max(0, s.position.y - spec.gearH);
      s.agl = Math.max(0, s.position.y - clearance() - world.heightAt(s.position.x, s.position.z));
      if (!s.crashed) updateAlerts();
      syncModel(dt, elapsed);
    }

    // Point local (tableau [x,y,z]) converti en coordonnées monde
    s.localToWorld = function (local, out) {
      return out.fromArray(local).applyQuaternion(s.quaternion).add(s.position);
    };
    s.update = update;
    s.reset = reset;
    s.toggleEngine = toggleEngine;
    s.toggleGear = toggleGear;
    s.takeEvents = function () { return events.splice(0, events.length); };
    s.dispose = function () {
      model.group.traverse(function (o) {
        if (o.geometry) o.geometry.dispose();
        if (o.material) o.material.dispose();
      });
      scene.remove(model.group);
    };

    reset();
    return s;
  }

  SKY.Aircraft = { create: create, SPECS: SPECS };
})();
