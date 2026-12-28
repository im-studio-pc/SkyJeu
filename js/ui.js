/* Ciel Libre - interface : menu, HUD, pause, écran de crash.
 *
 *   var ui = SKY.UI.create({ onStart(selection), onResume(), onRestart(), onMenu() });
 */
(function () {
  'use strict';
  var SKY = window.SKY = window.SKY || {};
  var STORE_KEY = 'ciel-libre-selection';

  function $(id) { return document.getElementById(id); }

  function create(handlers) {
    var els = {};
    ['menu', 'hud', 'pause-screen', 'crash-screen', 'crash-reason', 'menu-status',
     'btn-start', 'btn-resume', 'btn-pause-menu', 'btn-restart', 'btn-crash-menu',
     'hud-speed', 'hud-alt', 'hud-agl', 'hud-throttle', 'hud-throttle-val', 'hud-boost', 'hud-boost-val',
     'hud-health', 'hud-health-val', 'hud-temp', 'hud-temp-val', 'hud-gear', 'hud-engine',
     'hud-message', 'hud-help', 'alert-collision', 'alert-overheat', 'alert-stall', 'alert-gear',
     'alert-failure'].forEach(function (id) { els[id] = $(id); });

    var cache = {};
    var messageTime = 0, textTimer = 0;

    // N'écrit dans le DOM que si la valeur change
    function text(id, value) {
      if (cache[id] === value) return;
      cache[id] = value;
      els[id].textContent = value;
    }
    function bar(id, ratio) {
      var v = Math.round(Math.max(0, Math.min(1, ratio)) * 200) / 200;
      if (cache['b' + id] === v) return;
      cache['b' + id] = v;
      els[id].style.transform = 'scaleX(' + v + ')';
    }
    function flag(id, name, on) {
      var key = 'c' + id + name;
      if (cache[key] === on) return;
      cache[key] = on;
      els[id].classList.toggle(name, on);
    }
    function show(id, visible) { els[id].classList.toggle('hidden', !visible); }

    function getSelection() {
      function value(name) {
        var el = document.querySelector('input[name="' + name + '"]:checked');
        return el ? el.value : undefined;
      }
      return { plane: value('plane'), weather: value('weather'), time: value('time') };
    }

    function restoreSelection() {
      try {
        var saved = JSON.parse(localStorage.getItem(STORE_KEY) || '{}');
        Object.keys(saved).forEach(function (name) {
          var el = document.querySelector('input[name="' + name + '"][value="' + saved[name] + '"]');
          if (el) el.checked = true;
        });
      } catch (e) { /* stockage indisponible */ }
    }

    function blur() { if (document.activeElement) document.activeElement.blur(); }

    els['btn-start'].addEventListener('click', function () {
      var selection = getSelection();
      try { localStorage.setItem(STORE_KEY, JSON.stringify(selection)); } catch (e) { /* idem */ }
      blur();
      handlers.onStart(selection);
    });
    els['btn-resume'].addEventListener('click', function () { blur(); handlers.onResume(); });
    els['btn-restart'].addEventListener('click', function () { blur(); handlers.onRestart(); });
    els['btn-pause-menu'].addEventListener('click', function () { blur(); handlers.onMenu(); });
    els['btn-crash-menu'].addEventListener('click', function () { blur(); handlers.onMenu(); });

    restoreSelection();

    function message(value, seconds) {
      text('hud-message', value);
      messageTime = seconds || 4;
    }

    function updateHud(a, dt) {
      if (messageTime > 0) {
        messageTime -= dt;
        if (messageTime <= 0) text('hud-message', '');
      }

      // Chiffres rafraîchis à 10 Hz pour rester lisibles
      textTimer -= dt;
      if (textTimer <= 0) {
        textTimer = 0.1;
        text('hud-speed', String(Math.round(a.speed * 3.6)));
        text('hud-alt', String(Math.round(a.altitude)));
        text('hud-agl', String(Math.round(a.agl)));
        text('hud-throttle-val', Math.round(a.throttle * 100) + ' %');
        text('hud-boost-val', Math.round(a.boost * 100) + ' %');
        text('hud-health-val', Math.ceil(a.health) + ' %');
        text('hud-temp-val', a.temp < 0.15 ? 'froid' : (a.temp > 0.85 ? 'SURCH.' : (a.temp > 0.72 ? 'chaud' : 'normal')));
      }

      bar('hud-throttle', a.throttle);
      bar('hud-boost', a.boost);
      bar('hud-health', a.health / 100);
      bar('hud-temp', a.temp);
      flag('hud-boost', 'low', a.boostLocked);
      flag('hud-health', 'low', a.health < 35);
      flag('hud-temp', 'hot', a.temp > 0.85);

      var moving = a.gearProgress > 0 && a.gearProgress < 1;
      text('hud-gear', moving ? 'Train…' : (a.gearDown ? 'Train sorti' : 'Train rentré'));
      flag('hud-gear', 'moving', moving);
      flag('hud-gear', 'ok', !moving && a.gearDown);

      var engine = { off: 'Moteur coupé', starting: 'Démarrage…', running: 'Moteur en marche', failed: 'PANNE' };
      text('hud-engine', engine[a.engine]);
      flag('hud-engine', 'ok', a.engine === 'running');
      flag('hud-engine', 'moving', a.engine === 'starting');
      flag('hud-engine', 'bad', a.engine === 'failed');

      Object.keys(a.alerts).forEach(function (name) { flag('alert-' + name, 'hidden', !a.alerts[name]); });
    }

    return {
      getSelection: getSelection,
      enableStart: function () { els['btn-start'].disabled = false; text('menu-status', ''); },
      setStatus: function (value) { cache['menu-status'] = null; text('menu-status', value); },
      showMenu: function () {
        show('menu', true); show('hud', false); show('pause-screen', false); show('crash-screen', false);
        els['btn-start'].focus();
      },
      showGame: function () {
        show('menu', false); show('hud', true); show('pause-screen', false); show('crash-screen', false);
      },
      showPause: function () { show('pause-screen', true); els['btn-resume'].focus(); },
      showCrash: function (reason) {
        text('crash-reason', reason);
        show('hud', false);
        show('crash-screen', true);
        els['btn-restart'].focus();
      },
      resetHud: function () { messageTime = 0; textTimer = 0; text('hud-message', ''); },
      toggleHelp: function () { els['hud-help'].classList.toggle('hidden'); },
      message: message,
      updateHud: updateHud
    };
  }

  SKY.UI = { create: create };
})();
