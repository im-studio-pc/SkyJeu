/* Ciel Libre - point d'entrée : rendu, clavier, caméra, boucle de jeu. */
(function () {
  'use strict';
  var SKY = window.SKY = window.SKY || {};
  if (!window.THREE || !SKY.World || !SKY.Aircraft || !SKY.FX || !SKY.UI || !SKY.Audio) return;

  var MAX_DT = 0.05;            // au-delà (onglet figé), le jeu ralentit au lieu de sauter
  var STEP = 1 / 60;            // pas maximal de la physique
  var BASE_FOV = 65;
  var MAX_RATIO = 1.25;         // plafond du pixelRatio
  var MIN_RATIO = 0.65;
  var MAX_PIXELS = 1600 * 900;  // plafond absolu de pixels rendus

  var canvas = document.getElementById('game-canvas');
  var lowEnd = (navigator.hardwareConcurrency || 4) <= 4 || (navigator.deviceMemory || 8) <= 4;
  var quality = lowEnd ? 'low' : 'normal';

  var ui = SKY.UI.create({ onStart: start, onResume: resume, onRestart: restart, onMenu: toMenu });

  var renderer;
  try {
    renderer = new THREE.WebGLRenderer({
      canvas: canvas,
      antialias: !lowEnd && (window.devicePixelRatio || 1) < 1.5,
      powerPreference: 'high-performance'
    });
  } catch (e) {
    ui.setStatus('WebGL est indisponible sur cet appareil ou désactivé dans le navigateur.');
    return;
  }

  var scene = new THREE.Scene();
  var camera = new THREE.PerspectiveCamera(BASE_FOV, 1, 1, 12000);

  // ---------- Résolution : plafond fixe + adaptation aux FPS ----------
  var ratio = 1, ratioLimit = 1;
  var frameSum = 0, frameCount = 0, goodWindows = 0;

  function computeLimit() {
    var w = window.innerWidth, h = window.innerHeight;
    return Math.min(window.devicePixelRatio || 1, lowEnd ? 1 : MAX_RATIO, Math.sqrt(MAX_PIXELS / (w * h)));
  }

  function applySize() {
    renderer.setPixelRatio(ratio);
    renderer.setSize(window.innerWidth, window.innerHeight, false);
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
  }

  function onResize() {
    ratioLimit = computeLimit();
    ratio = ratioLimit;
    applySize();
    if (state === 'paused' && world) renderer.render(scene, camera);
  }

  // Moyenne sur 2 s : baisse vite, remonte prudemment
  function adaptResolution(frameTime) {
    if (frameTime > 0.25) return;                   // saccade isolée ignorée
    frameSum += frameTime;
    frameCount++;
    if (frameSum < 2) return;
    var avg = frameSum / frameCount;
    frameSum = frameCount = 0;
    var next = ratio;
    if (avg > 1 / 45) {
      next = Math.max(Math.min(MIN_RATIO, ratioLimit), ratio - 0.12);
      goodWindows = 0;
    } else if (avg < 1 / 57 && ++goodWindows >= 4) {
      next = Math.min(ratioLimit, ratio + 0.08);
      goodWindows = 0;
    }
    if (Math.abs(next - ratio) > 0.01) { ratio = next; applySize(); }
  }

  // ---------- Clavier ----------
  // On lit la lettre tapée (e.key) pour correspondre aux touches affichées (AZERTY)
  var BINDINGS = {
    z: 'pitchDown', s: 'pitchUp', q: 'rollLeft', d: 'rollRight', a: 'yawLeft', e: 'yawRight',
    arrowup: 'pitchDown', arrowdown: 'pitchUp', arrowleft: 'rollLeft', arrowright: 'rollRight',
    r: 'throttleUp', f: 'throttleDown', ' ': 'boost', b: 'brake'
  };
  var held = {};                // code physique -> action, pour ne jamais rester bloqué

  function isHeld(action) {
    for (var code in held) if (held[code] === action) return 1;
    return 0;
  }

  function readInput() {
    return {
      pitch: isHeld('pitchUp') - isHeld('pitchDown'),
      roll: isHeld('rollRight') - isHeld('rollLeft'),
      yaw: isHeld('yawRight') - isHeld('yawLeft'),
      throttle: isHeld('throttleUp') - isHeld('throttleDown'),
      boost: !!isHeld('boost'),
      brake: !!isHeld('brake')
    };
  }

  window.addEventListener('keydown', function (e) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;     // raccourcis du système
    if (state !== 'playing' && state !== 'paused') return;
    var key = e.key.toLowerCase();

    if (key === 'p' || key === 'escape') {
      e.preventDefault();
      if (!e.repeat) { if (state === 'playing') pause(); else resume(); }
      return;
    }
    if (state !== 'playing') return;

    var action = BINDINGS[key];
    if (action) {
      held[e.code || key] = action;
      e.preventDefault();
      return;
    }
    if (e.repeat) return;
    if (key === 'i') plane.toggleEngine();
    else if (key === 'g') plane.toggleGear();
    else if (key === 'c') cameraMode = (cameraMode + 1) % 3;
    else if (key === 'h') ui.toggleHelp();
    else if (key === 'n') ui.message(SKY.Audio.toggleMute() ? 'Son coupé' : 'Son activé', 2);
  });

  window.addEventListener('keyup', function (e) {
    delete held[e.code || e.key.toLowerCase()];
    if (state === 'playing' && e.key === ' ') e.preventDefault();
  });

  window.addEventListener('blur', function () { held = {}; });
  document.addEventListener('visibilitychange', function () {
    if (document.hidden && state === 'playing') pause();
  });

  // ---------- Caméra ----------
  var cameraMode = 0;           // 0 poursuite, 1 large, 2 cockpit
  var camQuat = new THREE.Quaternion(), camOffset = new THREE.Vector3(), camTarget = new THREE.Vector3();
  var camUp = new THREE.Vector3(), orbit = 0, crashPoint = new THREE.Vector3();

  function updateCamera(dt) {
    var cfg = plane.spec.camera;
    if (plane.crashed) {                                 // tourne autour de l'épave
      orbit += dt * 0.35;
      var d = cfg.back * 2.2;
      camTarget.copy(crashPoint).add(camOffset.set(Math.sin(orbit) * d, d * 0.45, Math.cos(orbit) * d));
      camera.position.lerp(camTarget, 1 - Math.exp(-2.5 * dt));
      camera.up.set(0, 1, 0);
    } else if (cameraMode === 2) {
      plane.localToWorld(cfg.seat, camera.position);
      camera.quaternion.copy(plane.quaternion);
      plane.group.visible = false;
      return;
    } else {
      var far = cameraMode === 1 ? 2.1 : 1;
      camQuat.slerp(plane.quaternion, 1 - Math.exp(-6 * dt));
      camOffset.set(0, cfg.up * far, cfg.back * far).applyQuaternion(camQuat);
      camera.position.copy(plane.position).add(camOffset);
      // L'horizon reste en partie stable pour limiter le mal des transports
      camUp.set(0, 1, 0).applyQuaternion(camQuat).multiplyScalar(0.4).y += 0.6;
      camera.up.copy(camUp.normalize());
      plane.group.visible = true;
    }
    var floor = world.heightAt(camera.position.x, camera.position.z) + 2;
    if (camera.position.y < floor) camera.position.y = floor;
    if (plane.crashed) camera.lookAt(crashPoint);
    else {
      camTarget.set(0, cfg.up * 0.35, -cfg.back).applyQuaternion(camQuat).add(plane.position);
      camera.lookAt(camTarget);
    }
  }

  // ---------- États du jeu ----------
  var state = 'menu';           // 'menu' | 'playing' | 'paused' | 'crashed'
  var world = null, plane = null, fx = null, worldKey = '';
  var elapsed = 0, lastTime = 0, crashTime = 0, crashStage = 0, crashReason = '';

  function disposeFlight() {
    if (fx) { fx.dispose(); fx = null; }
    if (plane) { plane.dispose(); plane = null; }
  }

  function start(selection) {
    SKY.Audio.init();                     // dans le geste utilisateur
    var key = selection.weather + '|' + selection.time;
    ui.setStatus('Construction du monde…');
    try {
      disposeFlight();
      if (key !== worldKey) {
        if (world) world.dispose();
        worldKey = '';
        world = SKY.World.create(scene, { weather: selection.weather, time: selection.time, quality: quality });
        worldKey = key;
      }
      plane = SKY.Aircraft.create(scene, selection.plane, world);
      fx = SKY.FX.create(scene, camera, { quality: quality, baseFov: BASE_FOV });
    } catch (e) {
      console.error(e);
      ui.setStatus('Erreur au lancement : ' + e.message);
      return;
    }
    ui.setStatus('');
    camera.far = world.viewDistance;
    camera.updateProjectionMatrix();
    cameraMode = 0;
    beginFlight();
  }

  function beginFlight() {
    held = {};
    elapsed = 0;
    crashStage = 0;
    crashTime = 0;
    lastTime = 0;
    frameSum = frameCount = goodWindows = 0;
    fx.reset();
    camQuat.copy(plane.quaternion);
    SKY.Audio.resume();
    SKY.Audio.startFlight(plane.type);
    state = 'playing';
    ui.showGame();
    ui.resetHud();
    ui.message('I pour démarrer le moteur, puis R pour les gaz', 8);
  }

  function restart() {
    if (!plane) return;
    plane.reset();
    beginFlight();
  }

  function pause() {
    state = 'paused';
    held = {};
    SKY.Audio.pause();
    ui.showPause();
  }

  function resume() {
    if (state !== 'paused') return;
    state = 'playing';
    lastTime = 0;
    SKY.Audio.resume();
    ui.showGame();
  }

  function toMenu() {
    state = 'menu';
    held = {};
    SKY.Audio.stopFlight();
    if (fx) fx.reset();
    ui.showMenu();
  }

  // ---------- Événements de l'avion vers son, effets et interface ----------
  function dispatch(e) {
    fx.emit(e.name, e);
    switch (e.name) {
      case 'engineStart': SKY.Audio.engineStart(); break;
      case 'engineFail':  SKY.Audio.engineFail(); break;
      case 'boostReady':  SKY.Audio.boostReady(); ui.message('Boost prêt', 1.5); break;
      case 'gear':        SKY.Audio.gearMove(); break;
      case 'touchdown':   SKY.Audio.touchdown(e.force); break;
      case 'message':     ui.message(e.text); break;
      case 'crash':
        state = 'crashed';
        crashReason = e.reason;
        crashPoint.copy(e.position);
        orbit = Math.atan2(camera.position.x - e.position.x, camera.position.z - e.position.z);
        crashTime = 0;
        crashStage = 0;
        held = {};
        plane.group.visible = false;
        ui.resetHud();                  // affiche tout de suite intégrité 0 %
        SKY.Audio.explosion();
        break;
    }
  }

  function updateAudio() {
    SKY.Audio.setAlarm('collision', plane.alerts.collision);
    SKY.Audio.setAlarm('overheat', plane.alerts.overheat);
    SKY.Audio.setAlarm('stall', plane.alerts.stall);
    SKY.Audio.update({
      rpm: plane.rpm * (plane.boosting ? 1.2 : 1),
      speed: plane.crashed ? 0 : plane.speed,
      boost: plane.boosting,
      onGround: plane.onGround && !plane.crashed,
      surface: plane.surface,
      rain: world.conditions.rain,
      damage: 1 - plane.health / 100
    });
  }

  // ---------- Boucle ----------
  function frame(now) {
    requestAnimationFrame(frame);
    if (state === 'menu' || state === 'paused') { lastTime = 0; return; }

    var raw = lastTime ? (now - lastTime) / 1000 : STEP;
    lastTime = now;
    var dt = Math.min(Math.max(raw, 0), MAX_DT);
    elapsed += dt;
    adaptResolution(raw);

    if (state === 'playing') {
      var input = readInput();
      var steps = Math.max(1, Math.ceil(dt / STEP - 0.01));
      for (var i = 0; i < steps && !plane.crashed; i++) plane.update(dt / steps, input, elapsed);
      plane.takeEvents().forEach(dispatch);
      ui.updateHud(plane, dt);
      updateAudio();
    } else if (state === 'crashed') {
      crashTime += dt;
      if (crashStage === 0 && crashTime > 1.6) { crashStage = 1; fx.emit('fadeOut'); }
      if (crashStage === 1 && crashTime > 3.3) { crashStage = 2; ui.showCrash(crashReason); }
      updateAudio();
    }

    updateCamera(dt);
    fx.update(dt, { aircraft: plane, world: world, time: elapsed, viewHeight: canvas.height });
    world.update(dt, camera, elapsed);
    renderer.render(scene, camera);
  }

  canvas.addEventListener('webglcontextlost', function (e) {
    e.preventDefault();
    if (state === 'playing') pause();
  });
  window.addEventListener('resize', onResize);
  onResize();
  requestAnimationFrame(frame);
  ui.enableStart();

  SKY.Main = {
    // Utile pour le débogage depuis la console
    getState: function () {
      return { state: state, plane: plane, world: world, pixelRatio: ratio, renderInfo: renderer.info };
    }
  };
})();
