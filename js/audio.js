/* Ciel Libre - audio 100 % synthétisé (Web Audio API).
 * Toutes les méthodes sont sans effet si l'audio est indisponible ou bloqué.
 *
 *   SKY.Audio.init()                  à appeler dans un clic (renvoie Promise<boolean>)
 *   SKY.Audio.startFlight(type)       'fighter' | 'light' | 'liner'
 *   SKY.Audio.update(state)           à chaque image, voir update()
 *   SKY.Audio.setAlarm(nom, actif)    'collision' | 'overheat' | 'stall'
 *   SKY.Audio.engineStart() engineFail() boostReady() gearMove() touchdown(f) explosion()
 *   SKY.Audio.pause() resume() setMuted(b) toggleMute() stopFlight()
 */
(function () {
  'use strict';
  var SKY = window.SKY = window.SKY || {};

  var ctx = null;
  var master = null;      // volume général + coupure
  var flightBus = null;   // tous les sons continus du vol
  var noiseBuffer = null;
  var nodes = null;       // graphe des sons continus
  var muted = false;
  var paused = false;
  var unlockArmed = false;
  var alarms = { collision: false, overheat: false, stall: false };
  var nextBeep = { collision: 0, overheat: 0, stall: 0 };

  var PROFILES = {
    // whine : sifflement ; rumble : souffle grave ; prop : battement d'hélice
    fighter: { base: 110, span: 420, oscType: 'sawtooth', oscGain: 0.05, noiseBase: 500, noiseSpan: 2600, noiseGain: 0.30, prop: 0 },
    light:   { base: 38,  span: 70,  oscType: 'sawtooth', oscGain: 0.22, noiseBase: 250, noiseSpan: 500,  noiseGain: 0.08, prop: 1 },
    liner:   { base: 70,  span: 190, oscType: 'triangle', oscGain: 0.09, noiseBase: 220, noiseSpan: 900,  noiseGain: 0.34, prop: 0 }
  };

  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function usable() { return ctx !== null && ctx.state === 'running' && !paused; }

  // Lissage : évite les clics quand un paramètre change à chaque image
  function ramp(param, value, tau) {
    param.setTargetAtTime(value, ctx.currentTime, tau || 0.08);
  }

  function makeNoiseBuffer() {
    var len = ctx.sampleRate * 2;
    var buf = ctx.createBuffer(1, len, ctx.sampleRate);
    var data = buf.getChannelData(0);
    for (var i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    return buf;
  }

  function noiseSource() {
    var src = ctx.createBufferSource();
    src.buffer = noiseBuffer;
    src.loop = true;
    return src;
  }

  function gainNode(value, dest) {
    var g = ctx.createGain();
    g.gain.value = value;
    if (dest) g.connect(dest);
    return g;
  }

  function filterNode(type, freq, q, dest) {
    var f = ctx.createBiquadFilter();
    f.type = type;
    f.frequency.value = freq;
    f.Q.value = q;
    if (dest) f.connect(dest);
    return f;
  }

  // Chaîne bruit -> filtre -> gain (vent, pluie, roulage, boost)
  function noiseLayer(type, freq, q) {
    var out = gainNode(0, flightBus);
    var filter = filterNode(type, freq, q, out);
    var src = noiseSource();
    src.connect(filter);
    src.start(ctx.currentTime, Math.random());
    return { src: src, filter: filter, gain: out };
  }

  // Si le navigateur bloque la lecture, on réessaie au prochain geste
  function armUnlock() {
    if (unlockArmed) return;
    unlockArmed = true;
    function unlock() {
      if (!ctx || paused) return;
      ctx.resume().then(function () {
        if (ctx.state !== 'running') return;
        window.removeEventListener('pointerdown', unlock);
        window.removeEventListener('keydown', unlock);
        unlockArmed = false;
      }).catch(function () {});
    }
    window.addEventListener('pointerdown', unlock);
    window.addEventListener('keydown', unlock);
  }

  function init() {
    try {
      if (!ctx) {
        var AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return Promise.resolve(false);
        ctx = new AC();
        var comp = ctx.createDynamicsCompressor(); // protège contre la saturation
        comp.connect(ctx.destination);
        master = gainNode(muted ? 0 : 0.7, comp);
        noiseBuffer = makeNoiseBuffer();
      }
      paused = false;
      if (ctx.state !== 'running') {
        armUnlock();
        // resume() peut rester en attente si l'audio est bloqué : délai maximal
        var timeout = new Promise(function (res) { setTimeout(res, 400); });
        return Promise.race([ctx.resume(), timeout])
          .then(function () { return ctx.state === 'running'; })
          .catch(function () { return false; });
      }
      return Promise.resolve(true);
    } catch (e) {
      console.warn('Audio indisponible :', e);
      ctx = null;
      return Promise.resolve(false);
    }
  }

  function stopFlight() {
    alarms.collision = alarms.overheat = alarms.stall = false;
    if (!nodes) return;
    nodes.sources.forEach(function (s) { try { s.stop(); } catch (e) { /* déjà arrêté */ } });
    flightBus.disconnect();
    flightBus = null;
    nodes = null;
  }

  function startFlight(type) {
    if (!ctx) return;
    stopFlight();
    var p = PROFILES[type] || PROFILES.fighter;
    flightBus = gainNode(1, master);

    // Moteur : deux oscillateurs légèrement désaccordés + souffle
    var engineGain = gainNode(0, flightBus);
    var engineFilter = filterNode('lowpass', 900, 0.8, engineGain);
    var oscA = ctx.createOscillator();
    var oscB = ctx.createOscillator();
    oscA.type = oscB.type = p.oscType;
    oscA.frequency.value = p.base;
    oscB.frequency.value = p.base * 1.01;
    oscA.connect(engineFilter);
    oscB.connect(engineFilter);
    oscA.start();
    oscB.start();

    // Battement d'hélice : un LFO module le volume moteur
    var lfo = ctx.createOscillator();
    var lfoDepth = gainNode(0);
    lfo.frequency.value = 20;
    lfo.connect(lfoDepth);
    lfoDepth.connect(engineGain.gain);
    lfo.start();

    var jet = noiseLayer('bandpass', p.noiseBase, 0.7);
    var wind = noiseLayer('bandpass', 400, 0.4);
    var boost = noiseLayer('lowpass', 1600, 3);
    var roll = noiseLayer('lowpass', 140, 1.5);
    var rain = noiseLayer('highpass', 3200, 0.5);

    nodes = {
      profile: p, engineGain: engineGain, engineFilter: engineFilter,
      oscA: oscA, oscB: oscB, lfo: lfo, lfoDepth: lfoDepth,
      jet: jet, wind: wind, boost: boost, roll: roll, rain: rain,
      sources: [oscA, oscB, lfo, jet.src, wind.src, boost.src, roll.src, rain.src]
    };
  }

  /* state = {
   *   rpm: 0..1 (régime réel, 0 moteur coupé), speed: m/s, boost: bool,
   *   onGround: bool, surface: 'runway'|'strip'|'field'|..., rain: 0..1,
   *   damage: 0..1 (ratés moteur)
   * } */
  function update(state) {
    if (!usable()) return;
    scheduleAlarms();
    if (!nodes) return;

    var p = nodes.profile;
    var rpm = clamp(state.rpm || 0, 0, 1.3);
    var speed = Math.max(0, state.speed || 0);
    var damage = clamp(state.damage || 0, 0, 1);
    var on = rpm > 0.01 ? 1 : 0;
    // Moteur abîmé : fréquence et volume irréguliers
    var sputter = damage > 0.5 && Math.random() < damage * 0.25 ? 0.45 : 1;

    var freq = (p.base + p.span * rpm) * (state.boost ? 1.12 : 1) * sputter;
    ramp(nodes.oscA.frequency, freq, 0.06);
    ramp(nodes.oscB.frequency, freq * 1.013, 0.06);
    ramp(nodes.engineFilter.frequency, 300 + rpm * 1800);

    var level = on * p.oscGain * (0.5 + rpm * 0.7) * sputter;
    ramp(nodes.engineGain.gain, level * (p.prop ? 0.65 : 1));
    ramp(nodes.lfo.frequency, 9 + rpm * 36);
    ramp(nodes.lfoDepth.gain, p.prop ? level * 0.35 : 0);

    ramp(nodes.jet.filter.frequency, p.noiseBase + p.noiseSpan * rpm);
    ramp(nodes.jet.gain.gain, on * p.noiseGain * (0.15 + rpm * rpm) * sputter);

    var air = clamp(speed / 220, 0, 1);
    ramp(nodes.wind.filter.frequency, 250 + air * 1400, 0.2);
    ramp(nodes.wind.gain.gain, air * air * 0.45 + air * 0.08, 0.2);

    ramp(nodes.boost.gain.gain, state.boost ? 0.4 : 0, 0.12);

    var rough = state.surface === 'runway' ? 1 : 1.8;
    var rolling = state.onGround ? clamp(speed / 60, 0, 1) : 0;
    ramp(nodes.roll.filter.frequency, 80 + rolling * 260 * rough);
    ramp(nodes.roll.gain.gain, rolling * 0.45 * rough, 0.05);

    ramp(nodes.rain.gain.gain, clamp(state.rain || 0, 0, 1) * (0.07 + air * 0.08), 0.3);
  }

  // --- Sons ponctuels -------------------------------------------------------

  function tone(opts) {
    var t = ctx.currentTime + (opts.delay || 0);
    var osc = ctx.createOscillator();
    var g = ctx.createGain();
    osc.type = opts.type || 'sine';
    osc.frequency.setValueAtTime(opts.from, t);
    if (opts.to) osc.frequency.exponentialRampToValueAtTime(opts.to, t + opts.dur);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(opts.gain, t + Math.min(0.02, opts.dur / 3));
    g.gain.exponentialRampToValueAtTime(0.0001, t + opts.dur);
    osc.connect(g);
    g.connect(master);
    osc.start(t);
    osc.stop(t + opts.dur + 0.02);
  }

  function burst(opts) {
    var t = ctx.currentTime + (opts.delay || 0);
    var src = noiseSource();
    var f = filterNode(opts.filter || 'lowpass', opts.from, opts.q || 0.7);
    var g = ctx.createGain();
    f.frequency.setValueAtTime(opts.from, t);
    if (opts.to) f.frequency.exponentialRampToValueAtTime(opts.to, t + opts.dur);
    g.gain.setValueAtTime(opts.gain, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + opts.dur);
    src.connect(f);
    f.connect(g);
    g.connect(master);
    src.start(t, Math.random());
    src.stop(t + opts.dur + 0.02);
  }

  function engineStart() {
    if (!usable()) return;
    for (var i = 0; i < 7; i++) { // toussotements du démarreur
      burst({ delay: i * 0.16, dur: 0.12, from: 500 + i * 90, gain: 0.25 });
    }
    tone({ from: 40, to: 150, dur: 1.4, type: 'sawtooth', gain: 0.1 });
  }

  function engineFail() {
    if (!usable()) return;
    for (var i = 0; i < 6; i++) {
      burst({ delay: i * i * 0.06, dur: 0.14, from: 900 - i * 100, gain: 0.45 });
    }
    tone({ from: 180, to: 35, dur: 1.8, type: 'sawtooth', gain: 0.14 });
  }

  function boostReady() {
    if (!usable()) return;
    tone({ from: 880, dur: 0.09, type: 'square', gain: 0.07 });
    tone({ from: 1320, dur: 0.14, type: 'square', gain: 0.07, delay: 0.1 });
  }

  function gearMove() {
    if (!usable()) return;
    tone({ from: 220, to: 340, dur: 1.2, type: 'sawtooth', gain: 0.05 });
    burst({ delay: 1.2, dur: 0.15, from: 400, gain: 0.35 }); // verrouillage
  }

  // force 0..1 : douceur de l'impact
  function touchdown(force) {
    if (!usable()) return;
    var f = clamp(force === undefined ? 0.4 : force, 0, 1);
    burst({ filter: 'bandpass', from: 2200, to: 900, q: 6, dur: 0.22, gain: 0.25 + f * 0.3 }); // crissement
    tone({ from: 95, to: 40, dur: 0.3, gain: 0.25 + f * 0.6 });                                // choc
  }

  function explosion() {
    if (!usable()) return;
    stopFlight();
    burst({ from: 3500, to: 60, dur: 2.6, gain: 1.0 });
    burst({ from: 900, to: 40, dur: 3.4, gain: 0.8, delay: 0.12 });
    tone({ from: 90, to: 24, dur: 1.8, gain: 0.9 });
  }

  function setAlarm(name, active) {
    if (!(name in alarms)) return;
    if (active && !alarms[name]) nextBeep[name] = 0; // bip immédiat
    alarms[name] = !!active;
  }

  // Planifié depuis update() : aucun setInterval, la pause coupe tout
  function scheduleAlarms() {
    var now = ctx.currentTime;
    if (alarms.collision && now >= nextBeep.collision) {
      tone({ from: 1500, dur: 0.1, type: 'square', gain: 0.1 });
      tone({ from: 1100, dur: 0.1, type: 'square', gain: 0.1, delay: 0.13 });
      nextBeep.collision = now + 0.32;
    }
    if (alarms.overheat && now >= nextBeep.overheat) {
      tone({ from: 620, dur: 0.25, type: 'triangle', gain: 0.18 });
      nextBeep.overheat = now + 0.8;
    }
    if (alarms.stall && now >= nextBeep.stall) {
      tone({ from: 330, dur: 0.3, type: 'square', gain: 0.09 });
      nextBeep.stall = now + 0.45;
    }
  }

  function pause() {
    paused = true;
    if (ctx) ctx.suspend().catch(function () {});
  }

  function resume() {
    paused = false;
    if (ctx) ctx.resume().catch(function () {});
  }

  function setMuted(value) {
    muted = !!value;
    if (ctx && master) master.gain.setValueAtTime(muted ? 0 : 0.7, ctx.currentTime);
  }

  SKY.Audio = {
    init: init,
    startFlight: startFlight,
    stopFlight: stopFlight,
    update: update,
    setAlarm: setAlarm,
    engineStart: engineStart,
    engineFail: engineFail,
    boostReady: boostReady,
    gearMove: gearMove,
    touchdown: touchdown,
    explosion: explosion,
    pause: pause,
    resume: resume,
    setMuted: setMuted,
    toggleMute: function () { setMuted(!muted); return muted; },
    isMuted: function () { return muted; },
    isAvailable: function () { return ctx !== null && ctx.state === 'running'; }
  };
})();
