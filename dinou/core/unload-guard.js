// dinou/core/unload-guard.js
// Unified tentative/confirmed document unload controller shared across:
// - Inline bootstrap scripts (handler.js, ppr-runtime.js)
// - Client runtimes (client.jsx, client-webpack.jsx)
// - Server Function proxies (server-function-proxy.js, server-function-proxy-webpack.js)
// - Fallback redirects (client-redirect.jsx)

const FALLBACK_RESET_MS = 2000;
const MODAL_BLOCK_THRESHOLD_MS = 150;
const INTERACTION_EVENTS = ["pointerdown", "keydown", "click", "input", "submit"];

/**
 * Minified, idempotent inline bootstrap script injected into SSR/ISG/PPR HTML
 * before main.js loads. Installs `window.__DINOU_UNLOAD_CTRL__` so pre-hydration
 * clicks, `beforeunload`, `pagehide`, and bfcache `pageshow` all share one state
 * machine and never leave `window.__DINOU_STATIC_EXPORT_UNLOADING__` stuck `true`
 * after a cancelled `beforeunload` confirmation dialog.
 */
export const INLINE_UNLOAD_GUARD_SCRIPT = String.raw`(function(){if(window.__DINOU_UNLOAD_CTRL__)return;window.__DINOU_UNLOAD_GUARD__=1;var confirmed=false,tentative=false,promptTimer=null,fallbackTimer=null,armTimer=null,armed=false,hooks=[];var evs=["pointerdown","keydown","click","input","submit"];function clearTimers(){if(promptTimer!==null){clearTimeout(promptTimer);promptTimer=null;}if(fallbackTimer!==null){clearTimeout(fallbackTimer);fallbackTimer=null;}}function disarm(){if(armTimer!==null){clearTimeout(armTimer);armTimer=null;}if(!armed)return;armed=false;for(var i=0;i<evs.length;i++)window.removeEventListener(evs[i],onAct,true);}function reset(){if(confirmed)return;tentative=false;clearTimers();disarm();window.__DINOU_STATIC_EXPORT_UNLOADING__=false;}function onAct(){if(!confirmed&&tentative)reset();}function armNow(){if(armTimer!==null){clearTimeout(armTimer);armTimer=null;}if(confirmed||!tentative||armed)return;armed=true;for(var i=0;i<evs.length;i++)window.addEventListener(evs[i],onAct,true);}function arm(defer){if(confirmed||!tentative||armed)return;if(defer){if(armTimer===null)armTimer=setTimeout(function(){armTimer=null;armNow();},0);}else{armNow();}}function markTentative(reason,ev){if(confirmed){window.__DINOU_STATIC_EXPORT_UNLOADING__=true;return;}tentative=true;window.__DINOU_STATIC_EXPORT_UNLOADING__=true;clearTimers();var isBu=reason==="beforeunload";arm(!isBu);var t0=Date.now();if(isBu){promptTimer=setTimeout(function(){promptTimer=null;if(confirmed||!tentative)return;var hasLegacy=false;try{hasLegacy=typeof window.onbeforeunload==="function";}catch(_){}var prompted=Boolean((ev&&(ev.defaultPrevented||ev.returnValue))||hasLegacy||(Date.now()-t0>=150));if(prompted)reset();},0);}fallbackTimer=setTimeout(function(){fallbackTimer=null;if(!confirmed&&tentative)reset();},2000);}function markConfirmed(){confirmed=true;tentative=false;clearTimers();disarm();window.__DINOU_STATIC_EXPORT_UNLOADING__=true;var list=hooks.slice();for(var i=0;i<list.length;i++){try{list[i]();}catch(_){}}}function onConfirmedUnload(fn){if(typeof fn!=="function")return function(){};if(hooks.indexOf(fn)===-1)hooks.push(fn);return function(){var idx=hooks.indexOf(fn);if(idx!==-1)hooks.splice(idx,1);};}window.__DINOU_UNLOAD_CTRL__={markTentative:markTentative,markConfirmed:markConfirmed,reset:reset,onConfirmedUnload:onConfirmedUnload};window.addEventListener("beforeunload",function(e){markTentative("beforeunload",e);});window.addEventListener("pagehide",markConfirmed);window.addEventListener("pageshow",function(e){if(e&&e.persisted){confirmed=false;tentative=false;clearTimers();disarm();window.__DINOU_STATIC_EXPORT_UNLOADING__=false;}});window.addEventListener("click",function(e){if(e.defaultPrevented||window.__DINOU_ROUTER_NAVIGATE__||e.button!==0||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;var a=e.target&&e.target.closest&&e.target.closest("a");if(!a||(a.target&&a.target!=="_self")||a.hasAttribute("download"))return;var h=a.getAttribute("href");if(!h||/^(?:mailto:|tel:|javascript:|#)/i.test(h.trim()))return;try{var t=new URL(h,location.href);if(t.origin===location.origin&&t.pathname.replace(/\/$/,"")===location.pathname.replace(/\/$/,"")&&t.search===location.search&&t.hash)return;}catch(_){}markTentative("click");});})();`;

/**
 * Ensures the singleton unload controller exists on `window` (reusing the
 * instance installed by `INLINE_UNLOAD_GUARD_SCRIPT` when present, or creating
 * one lazily for static HTML / test environments / stale cached shells).
 */
export function ensureUnloadGuard() {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
    return null;
  }
  if (window.__DINOU_UNLOAD_CTRL__) {
    return window.__DINOU_UNLOAD_CTRL__;
  }

  window.__DINOU_UNLOAD_GUARD__ = 1;
  let confirmed = false;
  let tentative = false;
  let promptTimer = null;
  let fallbackTimer = null;
  let armTimer = null;
  let armed = false;
  const hooks = [];

  const clearTimers = () => {
    if (promptTimer !== null) {
      clearTimeout(promptTimer);
      promptTimer = null;
    }
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
  };

  const disarm = () => {
    if (armTimer !== null) {
      clearTimeout(armTimer);
      armTimer = null;
    }
    if (!armed) return;
    armed = false;
    for (let i = 0; i < INTERACTION_EVENTS.length; i++) {
      window.removeEventListener(INTERACTION_EVENTS[i], onUserInteraction, true);
    }
  };

  const reset = () => {
    if (confirmed) return;
    tentative = false;
    clearTimers();
    disarm();
    window.__DINOU_STATIC_EXPORT_UNLOADING__ = false;
  };

  function onUserInteraction() {
    if (!confirmed && tentative) {
      reset();
    }
  }

  const armNow = () => {
    if (armTimer !== null) {
      clearTimeout(armTimer);
      armTimer = null;
    }
    if (confirmed || !tentative || armed) return;
    armed = true;
    for (let i = 0; i < INTERACTION_EVENTS.length; i++) {
      window.addEventListener(INTERACTION_EVENTS[i], onUserInteraction, true);
    }
  };

  const arm = (defer) => {
    if (confirmed || !tentative || armed) return;
    if (defer) {
      if (armTimer === null) {
        armTimer = setTimeout(() => {
          armTimer = null;
          armNow();
        }, 0);
      }
    } else {
      armNow();
    }
  };

  const markTentative = (reason, beforeUnloadEvent) => {
    if (confirmed) {
      window.__DINOU_STATIC_EXPORT_UNLOADING__ = true;
      return;
    }
    tentative = true;
    window.__DINOU_STATIC_EXPORT_UNLOADING__ = true;
    clearTimers();

    const isBeforeUnload = reason === "beforeunload";
    arm(!isBeforeUnload);
    const startedAt = Date.now();

    if (isBeforeUnload) {
      promptTimer = setTimeout(() => {
        promptTimer = null;
        if (confirmed || !tentative) return;
        let hasLegacy = false;
        try {
          hasLegacy = typeof window.onbeforeunload === "function";
        } catch {}
        const prompted = Boolean(
          (beforeUnloadEvent &&
            (beforeUnloadEvent.defaultPrevented || beforeUnloadEvent.returnValue)) ||
            hasLegacy ||
            Date.now() - startedAt >= MODAL_BLOCK_THRESHOLD_MS
        );
        if (prompted) {
          reset();
        }
      }, 0);
    }

    fallbackTimer = setTimeout(() => {
      fallbackTimer = null;
      if (!confirmed && tentative) {
        reset();
      }
    }, FALLBACK_RESET_MS);
  };

  const markConfirmed = () => {
    confirmed = true;
    tentative = false;
    clearTimers();
    disarm();
    window.__DINOU_STATIC_EXPORT_UNLOADING__ = true;
    const snapshot = hooks.slice();
    for (let i = 0; i < snapshot.length; i++) {
      try {
        snapshot[i]();
      } catch {}
    }
  };

  const onConfirmedUnload = (fn) => {
    if (typeof fn !== "function") return () => {};
    if (!hooks.includes(fn)) {
      hooks.push(fn);
    }
    return () => {
      const idx = hooks.indexOf(fn);
      if (idx !== -1) hooks.splice(idx, 1);
    };
  };

  const ctrl = {
    markTentative,
    markConfirmed,
    reset,
    onConfirmedUnload,
  };
  window.__DINOU_UNLOAD_CTRL__ = ctrl;

  window.addEventListener("beforeunload", (event) => {
    markTentative("beforeunload", event);
  });
  window.addEventListener("pagehide", markConfirmed);
  window.addEventListener("pageshow", (event) => {
    if (event && event.persisted) {
      confirmed = false;
      tentative = false;
      clearTimers();
      disarm();
      window.__DINOU_STATIC_EXPORT_UNLOADING__ = false;
    }
  });

  return ctrl;
}

export function markTentativeUnload(reason = "navigation", beforeUnloadEvent = null) {
  const ctrl = ensureUnloadGuard();
  if (ctrl) {
    ctrl.markTentative(reason, beforeUnloadEvent);
  } else if (typeof window !== "undefined") {
    window.__DINOU_STATIC_EXPORT_UNLOADING__ = true;
  }
}

export function registerConfirmedUnloadHook(fn) {
  const ctrl = ensureUnloadGuard();
  return ctrl ? ctrl.onConfirmedUnload(fn) : () => {};
}

export function resetTentativeUnload() {
  if (typeof window !== "undefined" && window.__DINOU_UNLOAD_CTRL__) {
    window.__DINOU_UNLOAD_CTRL__.reset();
  }
}
