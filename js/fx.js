/* Ciel Libre - effets visuels, organisés en modules enfichables.
 *
 *   var fx = SKY.FX.create(scene, camera, { quality, baseFov });
 *   fx.emit(nom, données)        diffusé à tous les effets (crash, touchdown, scrape, fadeOut…)
 *   fx.update(dt, frame)         frame = { aircraft, world, time, viewHeight }
 *                                à appeler APRÈS le placement de la caméra (shake, FOV)
 *   fx.reset()   fx.dispose()
 *
 * Ajouter un effet (depuis n'importe quel fichier chargé après celui-ci) :
 *
 *   SKY.FX.register('eclairs', function (api) {
 *     return {
 *       update: function (dt, frame) {},   // facultatif
 *       on: function (name, data) {},      // facultatif
 *       reset: function () {},             // facultatif
 *       dispose: function () {}            // facultatif
 *     };
 *   });
 *
 * api = { scene, camera, smoke, fire, shake(force), flash(force), low }
 * api.smoke / api.fire : pools de particules à taille fixe, .spawn({...})
 */
(function () {
  'use strict';
  var SKY = window.SKY = window.SKY || {};
  var registry = [];

  function register(name, factory) { registry.push({ name: name, factory: factory }); }
  function rand(a, b) { return a + Math.random() * (b - a); }

  // --- Pool de particules : un seul appel de dessin, taille plafonnée -------
  function makePool(scene, max, blending) {
    var pos = new Float32Array(max * 3), col = new Float32Array(max * 3);
    var size = new Float32Array(max), alpha = new Float32Array(max);
    var items = [], cursor = 0, alive = 0;
    for (var i = 0; i < max; i++) items.push({ life: 0 });

    var geo = new THREE.BufferGeometry();
    function attr(name, array, n) {
      var a = new THREE.BufferAttribute(array, n).setUsage(THREE.DynamicDrawUsage);
      geo.setAttribute(name, a);
      return a;
    }
    var aPos = attr('position', pos, 3), aCol = attr('color', col, 3);
    var aSize = attr('size', size, 1), aAlpha = attr('alpha', alpha, 1);

    var material = new THREE.ShaderMaterial({
      uniforms: { scale: { value: 500 } },
      transparent: true, depthWrite: false, blending: blending, vertexColors: true,
      vertexShader: [
        'attribute float size; attribute float alpha;',
        'uniform float scale;',
        'varying vec3 vColor; varying float vAlpha;',
        'void main() {',
        '  vColor = color; vAlpha = alpha;',
        '  vec4 mv = modelViewMatrix * vec4(position, 1.0);',
        '  gl_PointSize = min(256.0, size * scale / max(1.0, -mv.z));',
        '  gl_Position = projectionMatrix * mv;',
        '}'
      ].join('\n'),
      fragmentShader: [
        'varying vec3 vColor; varying float vAlpha;',
        'void main() {',
        '  float d = length(gl_PointCoord - 0.5) * 2.0;',
        '  float a = vAlpha * (1.0 - smoothstep(0.55, 1.0, d));',
        '  if (a < 0.01) discard;',
        '  gl_FragColor = vec4(vColor, a);',
        '  #include <colorspace_fragment>',
        '}'
      ].join('\n')
    });
    var points = new THREE.Points(geo, material);
    points.frustumCulled = false;
    scene.add(points);
    var tmp = new THREE.Color();

    return {
      material: material,
      // o = { x,y,z, vx,vy,vz, life, size, grow, color, alpha, gravity, drag }
      spawn: function (o) {
        var p = items[cursor];             // le plus ancien est recyclé
        if (p.life <= 0) alive++;
        p.x = o.x; p.y = o.y; p.z = o.z;
        p.vx = o.vx || 0; p.vy = o.vy || 0; p.vz = o.vz || 0;
        p.life = p.max = o.life || 1;
        p.size = o.size || 1; p.grow = o.grow || 0;
        p.alpha = o.alpha === undefined ? 1 : o.alpha;
        p.gravity = o.gravity || 0; p.drag = o.drag || 0;
        tmp.set(o.color === undefined ? 0xffffff : o.color).toArray(col, cursor * 3);
        aCol.needsUpdate = true;
        cursor = (cursor + 1) % max;
      },
      update: function (dt) {
        if (!alive) return;
        for (var i = 0; i < max; i++) {
          var p = items[i];
          if (p.life <= 0) { alpha[i] = 0; continue; }
          p.life -= dt;
          if (p.life <= 0) { alive--; alpha[i] = 0; continue; }
          var k = Math.max(0, 1 - p.drag * dt);
          p.vx *= k; p.vy = p.vy * k - p.gravity * dt; p.vz *= k;
          p.x += p.vx * dt; p.y += p.vy * dt; p.z += p.vz * dt;
          pos[i * 3] = p.x; pos[i * 3 + 1] = p.y; pos[i * 3 + 2] = p.z;
          size[i] = p.size + p.grow * (p.max - p.life);
          alpha[i] = p.alpha * Math.min(1, p.life / p.max * 2);
        }
        aPos.needsUpdate = aSize.needsUpdate = aAlpha.needsUpdate = true;
      },
      clear: function () {
        items.forEach(function (p) { p.life = 0; });
        alpha.fill(0);
        aAlpha.needsUpdate = true;
        alive = 0;
      },
      dispose: function () {
        scene.remove(points);
        geo.dispose();
        material.dispose();
      }
    };
  }

  // ======================= EFFETS INTÉGRÉS ================================

  // Fumée moteur : légère si abîmé, noire et épaisse en panne ou surchauffe
  register('engineSmoke', function (api) {
    var acc = 0, p = new THREE.Vector3();
    return {
      update: function (dt, frame) {
        var a = frame.aircraft;
        if (a.crashed) return;
        var bad = a.engine === 'failed' || a.temp > 0.92;
        var rate = bad ? 28 : (a.health < 60 ? (60 - a.health) * 0.35 : 0);
        if (a.engine === 'starting') rate = 12;
        acc += rate * dt * (api.low ? 0.5 : 1);
        var size = a.type === 'liner' ? 3 : 1.4;
        while (acc >= 1) {
          acc -= 1;
          var list = a.anchors.engines;
          a.localToWorld(list[Math.floor(Math.random() * list.length)], p);
          api.smoke.spawn({
            x: p.x, y: p.y, z: p.z,
            vx: a.velocity.x * 0.15 + rand(-1, 1), vy: rand(0.5, 2.5), vz: a.velocity.z * 0.15 + rand(-1, 1),
            life: rand(1.4, 2.4), size: size, grow: size * 2.2, drag: 0.6, alpha: 0.55,
            color: bad ? 0x1d1d20 : (a.engine === 'starting' ? 0xaaaaaa : 0x6b6b70)
          });
        }
      },
      reset: function () { acc = 0; }
    };
  });

  // Traînées en bout d'ailes : deux lignes à longueur fixe qui s'estompent
  register('contrails', function (api) {
    var N = 70, tmp = new THREE.Vector3();
    var trails = [0, 1].map(function () {
      var pos = new Float32Array(N * 3), col = new Float32Array(N * 4);
      var geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
      geo.setAttribute('color', new THREE.BufferAttribute(col, 4).setUsage(THREE.DynamicDrawUsage));
      var line = new THREE.Line(geo, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false }));
      line.frustumCulled = false;
      line.visible = false;
      api.scene.add(line);
      return { pos: pos, col: col, geo: geo, line: line };
    });
    var timer = 0, started = false;

    return {
      update: function (dt, frame) {
        var a = frame.aircraft;
        var strong = !a.onGround && !a.crashed &&
          (a.boosting || Math.abs(a.ctrl.pitch) > 0.6 || Math.abs(a.ctrl.roll) > 0.7 || a.altitude > 700) &&
          a.speed > a.spec.stall * 1.3;
        timer += dt;
        var push = timer > 0.035;          // cadence indépendante des FPS
        if (push) timer = 0;
        trails.forEach(function (t, side) {
          a.localToWorld(a.anchors.tips[side], tmp);
          if (!started) for (var k = 0; k < N; k++) { tmp.toArray(t.pos, k * 3); t.col[k * 4 + 3] = 0; }
          if (push) {
            t.pos.copyWithin(3, 0, (N - 1) * 3);
            for (var i = N - 1; i > 0; i--) t.col[i * 4 + 3] = t.col[(i - 1) * 4 + 3] * 0.955;
            t.col[3 + 4] = strong ? 0.55 : 0;
          }
          tmp.toArray(t.pos, 0);
          t.col[3] = strong ? 0.55 : 0;
          for (var j = 0; j < N; j++) t.col[j * 4] = t.col[j * 4 + 1] = t.col[j * 4 + 2] = 1;
          t.geo.attributes.position.needsUpdate = true;
          t.geo.attributes.color.needsUpdate = true;
          t.line.visible = !a.crashed;
        });
        started = true;
      },
      reset: function () {
        started = false;
        trails.forEach(function (t) { t.col.fill(0); t.line.visible = false; });
      },
      dispose: function () {
        trails.forEach(function (t) { api.scene.remove(t.line); t.geo.dispose(); t.line.material.dispose(); });
      }
    };
  });

  // Étincelles (ventre, impact dur) et fumée de pneus / projections au toucher
  register('sparks', function (api) {
    var scraping = 0, p = new THREE.Vector3();
    function sparks(a, n) {
      a.localToWorld(a.anchors.belly[0], p);
      var y = p.y - (a.onGround ? Math.max(0, a.spec.bellyH - 0.8) : 0);
      for (var i = 0; i < (api.low ? n / 2 : n); i++) {
        api.fire.spawn({
          x: p.x + rand(-1, 1), y: y, z: p.z + rand(-1, 1),
          vx: a.velocity.x * 0.5 + rand(-6, 6), vy: rand(1, 8), vz: a.velocity.z * 0.5 + rand(-6, 6),
          life: rand(0.25, 0.7), size: rand(0.3, 0.7), gravity: 18,
          color: Math.random() < 0.5 ? 0xffd45a : 0xff8a1f
        });
      }
    }
    var last = null;
    return {
      update: function (dt, frame) {
        last = frame.aircraft;
        if (scraping > 0) { sparks(last, 5); scraping -= dt; }
      },
      on: function (name, data) {
        if (name === 'scrape') scraping = 0.1;
        if (name !== 'touchdown' || !last) return;
        if (data.belly || data.damage > 15) sparks(last, 40);
        var soft = data.surface !== 'runway';
        for (var i = 0; i < 14; i++) {
          last.localToWorld([rand(-2, 2), -last.spec.gearH + 0.4, rand(-1, 2)], p);
          api.smoke.spawn({
            x: p.x, y: p.y, z: p.z, vx: rand(-3, 3), vy: rand(0.5, 2), vz: rand(-3, 3),
            life: rand(0.6, 1.3), size: 1.2, grow: 4, drag: 1.5, alpha: 0.45,
            color: soft ? 0x8a7a55 : 0xd8d8d8
          });
        }
        api.shake(0.2 + data.force * 1.2);
      },
      reset: function () { scraping = 0; last = null; }
    };
  });

  // Explosion (ou gerbe d'eau) : flammes, fumée, débris instanciés
  register('explosion', function (api) {
    var COUNT = api.low ? 14 : 26;
    var debris = new THREE.InstancedMesh(
      new THREE.TetrahedronGeometry(1),
      new THREE.MeshLambertMaterial({ color: 0x33363b, flatShading: true }), COUNT);
    debris.visible = false;
    debris.frustumCulled = false;
    api.scene.add(debris);
    var bits = [], dummy = new THREE.Object3D(), active = 0, world = null, emitter = null, acc = 0;

    function explode(d) {
      var p = d.position, v = d.velocity, i;
      var big = d.size || 1;
      if (d.water) {
        for (i = 0; i < 90; i++) {
          api.smoke.spawn({ x: p.x, y: p.y, z: p.z, vx: rand(-14, 14), vy: rand(6, 30), vz: rand(-14, 14),
            life: rand(0.8, 2), size: 3 * big, grow: 2, gravity: 16, alpha: 0.8, color: 0xdcecf5 });
        }
        api.shake(2);
        return;
      }
      api.fire.spawn({ x: p.x, y: p.y + 2, z: p.z, life: 0.35, size: 45 * big, grow: 120, color: 0xffe0a0 });
      for (i = 0; i < (api.low ? 50 : 100); i++) {
        api.fire.spawn({
          x: p.x, y: p.y, z: p.z, vx: rand(-22, 22) * big, vy: rand(0, 28) * big, vz: rand(-22, 22) * big,
          life: rand(0.4, 1.4), size: rand(3, 8) * big, grow: 4, drag: 1.8,
          color: Math.random() < 0.5 ? 0xff5a14 : 0xffa62b
        });
      }
      active = 3.5;
      emitter = p.clone();
      bits.length = 0;
      for (i = 0; i < COUNT; i++) {
        bits.push({
          x: p.x, y: p.y + 1, z: p.z,
          vx: v.x * 0.2 + rand(-25, 25), vy: rand(8, 35), vz: v.z * 0.2 + rand(-25, 25),
          rx: rand(0, 6), ry: rand(0, 6), s: rand(0.4, 1.5) * big
        });
      }
      debris.visible = true;
      api.shake(3);
      api.flash(1);
    }

    return {
      update: function (dt, frame) {
        world = frame.world;
        if (active <= 0 && !bits.length) return;
        if (active > 0 && emitter) {          // colonne de fumée
          active -= dt;
          acc += dt * 18;
          while (acc >= 1) {
            acc -= 1;
            api.smoke.spawn({ x: emitter.x + rand(-4, 4), y: emitter.y, z: emitter.z + rand(-4, 4),
              vx: rand(-2, 2), vy: rand(5, 12), vz: rand(-2, 2), life: rand(2, 3.5),
              size: 6, grow: 8, drag: 0.5, alpha: 0.7, color: 0x222226 });
          }
        }
        bits.forEach(function (b, n) {
          b.vy -= 20 * dt;
          b.x += b.vx * dt; b.y += b.vy * dt; b.z += b.vz * dt;
          var floor = world.heightAt(b.x, b.z) + 0.4;
          if (b.y < floor) { b.y = floor; b.vx *= 0.6; b.vz *= 0.6; b.vy = Math.abs(b.vy) > 4 ? -b.vy * 0.3 : 0; }
          else { b.rx += dt * 6; b.ry += dt * 4; }
          dummy.position.set(b.x, b.y, b.z);
          dummy.rotation.set(b.rx, b.ry, 0);
          dummy.scale.setScalar(b.s);
          dummy.updateMatrix();
          debris.setMatrixAt(n, dummy.matrix);
        });
        debris.instanceMatrix.needsUpdate = true;
      },
      on: function (name, data) { if (name === 'crash') explode(data); },
      reset: function () { bits.length = 0; active = 0; acc = 0; debris.visible = false; },
      dispose: function () {
        api.scene.remove(debris);
        debris.geometry.dispose();
        debris.material.dispose();
        debris.dispose();
      }
    };
  });

  // Ombre portée simplifiée : précieuse pour juger la hauteur à l'atterrissage
  register('blobShadow', function (api) {
    var cv = document.createElement('canvas');
    cv.width = cv.height = 64;
    var g = cv.getContext('2d');
    var grad = g.createRadialGradient(32, 32, 4, 32, 32, 32);
    grad.addColorStop(0, 'rgba(0,0,0,0.9)');
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, 64, 64);
    var mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({
      map: new THREE.CanvasTexture(cv), transparent: true, depthWrite: false,
      polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -8
    }));
    var up = new THREE.Vector3(0, 0, 1), nose = new THREE.Vector3(), yaw = new THREE.Quaternion();
    var zAxis = new THREE.Vector3(0, 0, 1);
    api.scene.add(mesh);
    return {
      update: function (dt, frame) {
        var a = frame.aircraft;
        var fade = 1 - a.agl / 250;
        mesh.visible = !a.crashed && fade > 0;
        if (!mesh.visible) return;
        var surf = frame.world.surfaceAt(a.position.x, a.position.z);
        var span = Math.abs(a.anchors.tips[1][0]) * 2;
        mesh.position.set(a.position.x, surf.height + 0.3, a.position.z);
        nose.set(0, 0, -1).applyQuaternion(a.quaternion);
        mesh.quaternion.setFromUnitVectors(up, surf.normal);
        yaw.setFromAxisAngle(zAxis, Math.atan2(-nose.x, -nose.z));
        mesh.quaternion.multiply(yaw);
        mesh.scale.set(span * 1.1, span * 1.1, 1);
        mesh.material.opacity = 0.55 * fade;
      },
      reset: function () { mesh.visible = false; },
      dispose: function () {
        api.scene.remove(mesh);
        mesh.geometry.dispose();
        mesh.material.map.dispose();
        mesh.material.dispose();
      }
    };
  });

  // Fondu au noir (élément #fade de index.html)
  register('fade', function () {
    var el = document.getElementById('fade');
    return {
      on: function (name) { if (name === 'fadeOut' && el) el.classList.add('active'); },
      reset: function () { if (el) el.classList.remove('active'); }
    };
  });

  // ======================= GESTIONNAIRE ===================================
  function create(scene, camera, options) {
    options = options || {};
    var low = options.quality === 'low';
    var baseFov = options.baseFov || 65;
    var shakeAmount = 0, flashAmount = 0, rumble = 0, fovExtra = 0;
    var reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    var flashEl = document.createElement('div');
    flashEl.id = 'fx-flash';
    flashEl.style.cssText = 'position:fixed;inset:0;background:#fff3d6;opacity:0;pointer-events:none;z-index:14';
    document.body.appendChild(flashEl);

    var api = {
      scene: scene, camera: camera, low: low,
      smoke: makePool(scene, low ? 220 : 420, THREE.NormalBlending),
      fire: makePool(scene, low ? 180 : 320, THREE.AdditiveBlending),
      shake: function (force) { shakeAmount = Math.min(3, Math.max(shakeAmount, force)); },
      flash: function (force) { if (!reduceMotion) flashAmount = Math.min(1, force); }
    };

    var effects = registry.map(function (entry) { return entry.factory(api) || {}; });

    function each(method, a, b) {
      for (var i = 0; i < effects.length; i++) if (effects[i][method]) effects[i][method](a, b);
    }

    function update(dt, frame) {
      each('update', dt, frame);
      api.smoke.update(dt);
      api.fire.update(dt);

      var a = frame.aircraft;
      var scale = frame.viewHeight / (2 * Math.tan(camera.fov * Math.PI / 360));
      api.smoke.material.uniforms.scale.value = scale;
      api.fire.material.uniforms.scale.value = scale;

      // Vibrations continues : boost, roulage, décrochage
      rumble = 0;
      if (!a.crashed) {
        if (a.boosting) rumble = 0.12;
        if (a.alerts.stall) rumble = 0.18;
        if (a.onGround && a.speed > 8) rumble = Math.max(rumble, Math.min(0.14, a.speed / 600) * (a.surface === 'runway' ? 0.5 : 1.6));
      }
      shakeAmount = Math.max(0, shakeAmount - dt * 1.8);
      var s = (shakeAmount * shakeAmount * 0.5 + rumble) * (reduceMotion ? 0.15 : 1);
      if (s > 0.001) {
        camera.position.x += rand(-s, s);
        camera.position.y += rand(-s, s);
        camera.rotateZ(rand(-s, s) * 0.012);
      }

      // Champ de vision élargi avec la vitesse et le boost
      var target = a.crashed ? 0 : (a.boosting ? 13 : 0) + Math.min(5, a.speed / a.spec.maxSpeed * 5);
      fovExtra += (target - fovExtra) * (1 - Math.exp(-4 * dt));
      var fov = baseFov + (reduceMotion ? 0 : fovExtra);
      if (Math.abs(camera.fov - fov) > 0.02) {
        camera.fov = fov;
        camera.updateProjectionMatrix();
      }

      if (flashAmount > 0) {
        flashAmount = Math.max(0, flashAmount - dt * 3);
        flashEl.style.opacity = (flashAmount * 0.85).toFixed(2);
      }
    }

    function reset() {
      shakeAmount = flashAmount = fovExtra = 0;
      flashEl.style.opacity = '0';
      api.smoke.clear();
      api.fire.clear();
      each('reset');
    }

    return {
      emit: function (name, data) { each('on', name, data || {}); },
      update: update,
      reset: reset,
      dispose: function () {
        reset();
        each('dispose');
        api.smoke.dispose();
        api.fire.dispose();
        flashEl.remove();
      }
    };
  }

  SKY.FX = { create: create, register: register };
})();
