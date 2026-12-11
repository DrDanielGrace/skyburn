/* Creative Grace unified app shell — self-contained build for the /openui
   showcase. Same chrome as hackathon.creativegrace.tech: brand rail, cg-theme
   cookie + localStorage, collapsible rail, mobile drawer, card spotlight. */
(function () {
  "use strict";

  var esc = function (s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  };

  /* ---------- theme ---------- */
  function getTheme() {
    var t = document.documentElement.dataset.theme;
    if (t === "light" || t === "dark") return t;
    try { t = localStorage.getItem("cg-theme"); } catch (e) {}
    if (t === "light" || t === "dark") return t;
    return "dark";
  }
  function setTheme(next) {
    next = next === "light" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem("cg-theme", next); } catch (e) {}
    var cookie = "cg-theme=" + next + "; Path=/; Max-Age=31536000; SameSite=Lax";
    if (/creativegrace\.tech$/.test(location.hostname)) cookie += "; Domain=.creativegrace.tech";
    document.cookie = cookie;
    document.querySelectorAll("[data-theme-toggle]").forEach(function (b) {
      b.setAttribute("aria-label", next === "dark" ? "Switch to light mode" : "Switch to dark mode");
      b.textContent = next === "dark" ? "\u2600" : "\u263E";
    });
  }
  function toggleTheme() { setTheme(getTheme() === "dark" ? "light" : "dark"); }

  /* ---------- clipboard ---------- */
  function copyText(text, btn) {
    var done = function () {
      if (!btn) return;
      if (btn.dataset.origLabel === undefined) btn.dataset.origLabel = btn.textContent;
      btn.classList.add("is-copied");
      btn.textContent = "Copied";
      clearTimeout(btn._cgCopyTimer);
      btn._cgCopyTimer = setTimeout(function () {
        btn.classList.remove("is-copied");
        btn.textContent = btn.dataset.origLabel;
      }, 1400);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () { legacyCopy(text); done(); });
    } else { legacyCopy(text); done(); }
  }
  function legacyCopy(text) {
    var ta = document.createElement("textarea");
    ta.value = text;
    ta.style.cssText = "position:fixed;opacity:0;inset-inline-start:-9999px";
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); } catch (e) {}
    ta.remove();
  }
  document.addEventListener("click", function (ev) {
    var btn = ev.target.closest && ev.target.closest("[data-copy]");
    if (!btn) return;
    copyText(btn.getAttribute("data-copy") || "", btn);
  });

  /* ---------- drawer ---------- */
  function rail() { return document.querySelector(".cg-rail"); }
  function scrim() { return document.getElementById("cgScrim"); }
  function openDrawer() {
    var r = rail(); if (!r) return;
    r.classList.add("is-open");
    if (scrim()) scrim().classList.add("is-open");
  }
  function closeDrawer() {
    var r = rail(); if (!r) return;
    r.classList.remove("is-open");
    if (scrim()) scrim().classList.remove("is-open");
  }
  document.addEventListener("keydown", function (ev) {
    if (ev.key === "Escape") closeDrawer();
  });

  /* ---------- floating tooltips (collapsed rail only) ---------- */
  var tipEl = null;
  function railCollapsed() {
    var app = document.querySelector(".cg-app");
    return !!(app && app.classList.contains("is-collapsed"));
  }
  function hideTip() { if (tipEl) tipEl.classList.remove("on"); }
  function showTip(target) {
    if (!railCollapsed()) { hideTip(); return; }
    var r = target.getBoundingClientRect();
    if (!tipEl) {
      tipEl = document.createElement("div");
      tipEl.className = "cg-float-tip";
      document.body.appendChild(tipEl);
    }
    tipEl.textContent = target.getAttribute("data-tip") || "";
    tipEl.style.left = Math.round(r.right + 10) + "px";
    tipEl.style.top = Math.round(r.top + r.height / 2) + "px";
    tipEl.classList.add("on");
  }
  function tipTargetOf(el) {
    return el && el.closest && el.closest(".cg-rail [data-tip]");
  }
  document.addEventListener("mouseover", function (ev) {
    var t = tipTargetOf(ev.target);
    if (t) showTip(t);
  });
  document.addEventListener("mouseout", function (ev) {
    var t = tipTargetOf(ev.target);
    if (t && tipTargetOf(ev.relatedTarget) !== t) hideTip();
  });
  document.addEventListener("focusin", function (ev) {
    var t = tipTargetOf(ev.target);
    if (t) showTip(t);
  });
  document.addEventListener("focusout", hideTip);
  window.addEventListener("scroll", hideTip, true);

  /* ---------- shell chrome ---------- */
  var PAGE_LABELS = {
    "/openui": "OpenUI Showcase",
    "/openui/": "OpenUI Showcase",
    "/openui/agentshield": "AgentShield",
    "/openui/agentshield/": "AgentShield",
    "/openui/skyburn": "SkyBurn",
    "/openui/skyburn/": "SkyBurn",
  };
  function pageLabel() {
    var p = location.pathname.replace(/\/+$/, "") || "/";
    return PAGE_LABELS[p] || PAGE_LABELS[location.pathname] || "CG Research";
  }

  function renderTopbar() {
    var tb = document.getElementById("cgTopbar");
    if (!tb) return;
    tb.innerHTML =
      '<button class="cg-icon-btn" id="cgMenuBtn" aria-label="Open navigation">&#9776;</button>' +
      '<a href="/openui" style="display:flex;align-items:center;text-decoration:none">' +
      '<span class="cg-wordmark" role="img" aria-label="Creative Grace Studios"></span></a>' +
      '<span class="cg-topbar-page">' + esc(pageLabel()) + '</span>' +
      '<button class="cg-icon-btn" data-theme-toggle aria-label="Toggle theme"></button>';
    setTheme(getTheme());
  }

  /* ---------- rail icons ---------- */
  var NAV_ICONS = {
    dashboard: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
    shield: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/>',
    compass: '<circle cx="12" cy="12" r="10"/><polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76"/>',
    clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
    lock: '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
    bolt: '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>',
    globe: '<circle cx="10.5" cy="14" r="7.5"/><path d="M3 14h15"/><path d="M10.5 6.5c1.4 1.3 2.6 4.3 2.6 7.5s-1.2 6.2-2.6 7.5c-1.4-1.3-2.6-4.3-2.6-7.5S9.1 7.8 10.5 6.5z"/><path d="M16 3h5v5"/><path d="M21 3l-5.5 5.5"/>',
    layers: '<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/>',
    cube: '<path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/>',
    cpu: '<rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><line x1="9" y1="1" x2="9" y2="4"/><line x1="15" y1="1" x2="15" y2="4"/><line x1="9" y1="20" x2="9" y2="23"/><line x1="15" y1="20" x2="15" y2="23"/><line x1="20" y1="9" x2="23" y2="9"/><line x1="20" y1="14" x2="23" y2="14"/><line x1="1" y1="9" x2="4" y2="9"/><line x1="1" y1="14" x2="4" y2="14"/>',
    radar: '<circle cx="12" cy="12" r="2"/><path d="M16.24 7.76a6 6 0 0 1 0 8.49"/><path d="M7.76 16.24a6 6 0 0 1 0-8.49"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/><path d="M4.93 19.07a10 10 0 0 1 0-14.14"/>',
    mint: '<circle cx="12" cy="12" r="10"/><path d="M8 12h8"/><path d="M12 8v8"/>',
  };
  function navIcon(name) {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      (NAV_ICONS[name] || NAV_ICONS.bolt) + "</svg>";
  }

  var NAV = [
    { section: "Navigate" },
    { href: "https://hackathon.creativegrace.tech/", label: "Hackathon Hub", icon: "dashboard" },
    { href: "/openui", label: "OpenUI Showcase", icon: "layers", match: ["/openui", "/openui/"] },
    { section: "Burn The Chat" },
    { href: "/openui/agentshield", label: "AgentShield", icon: "shield", live: true, match: ["/openui/agentshield", "/openui/agentshield/"] },
    { href: "/openui/skyburn", label: "SkyBurn", icon: "radar", live: true, match: ["/openui/skyburn", "/openui/skyburn/"] },
    { href: "/openui/godot", label: "openui-godot", icon: "cube", live: true },
    { label: "UE5 Live World Director", icon: "cpu", queued: true },
    { section: "Ecosystem" },
    { href: "https://hackathon.creativegrace.tech/concordium", label: "Concordium", icon: "bolt" },
    { href: "https://hackathon.creativegrace.tech/aevum", label: "VeriMint · Aevum", icon: "mint" },
    { href: "https://creativegrace.tech", label: "Creative Grace", icon: "globe" },
  ];

  function navItem(item, path) {
    var current = item.match ? item.match.indexOf(path) > -1 : false;
    var inner =
      '<span class="cg-nav-ic">' + navIcon(item.icon) +
      (item.live ? '<span class="cg-pip live"></span>' : item.queued ? '<span class="cg-pip planned"></span>' : "") +
      '</span><span class="cg-nav-text">' + esc(item.label) + "</span>";
    if (!item.href) {
      return '<span class="cg-nav is-queued" style="cursor:default" title="' + esc(item.label) + '" data-tip="' + esc(item.label) + '">' + inner + "</span>";
    }
    return '<a class="cg-nav ' + (item.live ? "is-live" : item.queued ? "is-queued" : "") + '" href="' + esc(item.href) + '" title="' + esc(item.label) + '" data-tip="' + esc(item.label) + '"' +
      (current ? ' aria-current="page"' : "") +
      (/^https?:/.test(item.href) ? ' target="_blank" rel="noopener"' : "") + ">" + inner + "</a>";
  }

  function renderRail() {
    var r = rail();
    if (!r) return;
    var path = location.pathname.replace(/\/+$/, "") || "/";

    var html =
      '<div class="cg-brand">' +
        '<a href="/openui" style="display:flex;align-items:center;gap:10px;text-decoration:none">' +
          '<span class="cg-wordmark" role="img" aria-label="Creative Grace Studios"></span>' +
          '<img class="cg-mark" src="/openui/assets/favicon.svg" alt="CG">' +
        '</a>' +
        '<span class="cg-brand-cap">CG RESEARCH · /openui</span>' +
      '</div>' +
      '<div class="cg-rail-btns">' +
        '<button class="cg-icon-btn" id="cgRailClose" aria-label="Close navigation" data-tip="Close navigation">&times;</button>' +
        '<button class="cg-icon-btn" data-theme-toggle aria-label="Toggle theme" data-tip="Theme"></button>' +
        '<button class="cg-icon-btn" id="cgRailCollapse" aria-label="Collapse sidebar" data-tip="Collapse sidebar" style="margin-inline-start:auto">&#8249;</button>' +
      '</div>';

    NAV.forEach(function (item) {
      if (item.section) {
        html += '<div class="cg-nav-label">' + esc(item.section) + "</div>";
      } else {
        html += navItem(item, path);
      }
    });

    html += '<div class="cg-rail-foot">' +
      '<a class="cg-foot-link" href="https://creativegrace.tech" target="_blank" rel="noopener">creativegrace.tech &#8599;</a>' +
      '<a class="cg-foot-link" href="https://hackathon.creativegrace.tech/" target="_blank" rel="noopener">hackathon.creativegrace.tech &#8599;</a>' +
      '<a class="cg-foot-icon cg-icon-btn" href="https://creativegrace.tech" target="_blank" rel="noopener" title="creativegrace.tech" data-tip="creativegrace.tech" aria-label="Visit creativegrace.tech">' + navIcon("globe") + '</a>' +
      '</div>';

    r.innerHTML = html;

    var closeBtn = document.getElementById("cgRailClose");
    if (closeBtn) closeBtn.addEventListener("click", closeDrawer);
    var collapse = document.getElementById("cgRailCollapse");
    if (collapse) collapse.addEventListener("click", function () {
      var app = document.querySelector(".cg-app");
      if (!app) return;
      app.classList.toggle("is-collapsed");
      try { localStorage.setItem("cg-rail-collapsed", app.classList.contains("is-collapsed") ? "1" : "0"); } catch (e) {}
      var nowCollapsed = app.classList.contains("is-collapsed");
      collapse.innerHTML = nowCollapsed ? "&#8250;" : "&#8249;";
      collapse.setAttribute("data-tip", nowCollapsed ? "Expand sidebar" : "Collapse sidebar");
      hideTip();
    });
    setTheme(getTheme());
  }

  function boot() {
    setTheme(getTheme());
    try {
      if (localStorage.getItem("cg-rail-collapsed") === "1") {
        var app = document.querySelector(".cg-app");
        if (app) app.classList.add("is-collapsed");
      }
    } catch (e) {}
    renderTopbar();
    renderRail();
    var menu = document.getElementById("cgMenuBtn");
    if (menu) menu.addEventListener("click", openDrawer);
    var sc = scrim();
    if (sc) sc.addEventListener("click", closeDrawer);
    var rl = rail();
    if (rl) rl.addEventListener("click", function (ev) {
      if (ev.target && ev.target.closest && ev.target.closest("a.cg-nav")) closeDrawer();
    });
    document.addEventListener("click", function (ev) {
      var t = ev.target.closest && ev.target.closest("[data-theme-toggle]");
      if (t) toggleTheme();
    });
    try {
      var cards = document.querySelectorAll(".cg-canvas > *, .cg-canvas .card, .cg-canvas .track-card");
      for (var i = 0; i < cards.length; i++) {
        cards[i].style.setProperty("--stagger", String(Math.min(i, 12)));
      }
    } catch (e) {}
    try {
      var fine = window.matchMedia && matchMedia("(pointer: fine)").matches;
      var noMotion = window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (fine && !noMotion) {
        document.addEventListener("pointermove", function (ev) {
          var t = ev.target.closest && ev.target.closest(".card, .cg-tile, .track-card, .kpi");
          if (!t) return;
          var r = t.getBoundingClientRect();
          t.style.setProperty("--mx", (ev.clientX - r.left) + "px");
          t.style.setProperty("--my", (ev.clientY - r.top) + "px");
        }, { passive: true });
      }
    } catch (e) {}
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }

  window.CGShell = {
    esc: esc,
    copyText: copyText,
    openDrawer: openDrawer,
    closeDrawer: closeDrawer,
    setTheme: setTheme,
    getTheme: getTheme,
    navIcon: navIcon,
  };
})();
