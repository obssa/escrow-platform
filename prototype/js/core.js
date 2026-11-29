/*
  Prototype core: settings, sample data and shared components.
  Plain scripts with no build step, so the prototype opens from a file or any static host.
  Everything here is sample data. No real people, businesses, fees or limits.
*/
(() => {
  const P = {};
  window.P = P;

  P.brand = "Escrow"; // placeholder product name

  // Per-viewer settings. Storage can be blocked, so every access is guarded.
  P.read = (key, fallback) => {
    try {
      const raw = localStorage.getItem(`proto_${key}`);
      return raw === null ? fallback : JSON.parse(raw);
    } catch (_e) {
      return fallback;
    }
  };
  P.write = (key, value) => {
    try {
      localStorage.setItem(`proto_${key}`, JSON.stringify(value));
    } catch (_e) {
      // Ignore: the prototype works without storage.
    }
  };

  P.lang = P.read("lang", "en");
  P.theme = P.read("theme", null);
  P.state = P.read("dealState", "AGREED");
  P.role = P.read("role", "buyer");
  P.newStep = 1;

  // Text helper: English first, Amharic when chosen and available.
  P.T = (en, am) => (P.lang === "am" && am ? am : en);

  // Dates are always shown in both calendars.
  P.when = (gregorian, ethDay) => (P.lang === "am" ? `ኅዳር ${ethDay}፣ 2019 (${gregorian})` : `${gregorian} (${ethDay} Hidar 2019)`);

  P.etb = (santim) => `ETB ${(santim / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  P.deal = {
    code: "ESC-7K4M-29QX",
    amount: 5800000,
    fee: 87000,
    vat: 13050,
    buyer: "Hana T.",
    seller: "Demo Electronics",
    get item() {
      return P.T("iPhone 13, 128 GB, blue", "አይፎን 13፣ 128 ጂቢ፣ ሰማያዊ");
    },
    get sellerGets() {
      return this.amount - this.fee - this.vat;
    },
  };

  const ICONS = {
    shield: "M12 3l7 3v5c0 4.5-3 8.5-7 10-4-1.5-7-5.5-7-10V6l7-3z",
    check: "M5 12.5l4.5 4.5L19 7.5",
    lock: "M7 11V8a5 5 0 0110 0v3M6 11h12v9H6z",
    clock: "M12 7v5l3 2M12 3a9 9 0 100 18 9 9 0 000-18z",
    alert: "M12 8v5M12 16.5v.5M10.3 3.9L2.5 17.5a2 2 0 001.7 3h15.6a2 2 0 001.7-3L13.7 3.9a2 2 0 00-3.4 0z",
    info: "M12 11v6M12 7.5v.5M12 3a9 9 0 100 18 9 9 0 000-18z",
    plus: "M12 5v14M5 12h14",
    list: "M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01",
    user: "M12 12a4 4 0 100-8 4 4 0 000 8zM4.5 20a7.5 7.5 0 0115 0",
    bell: "M6 16v-5a6 6 0 1112 0v5l1.5 2h-15L6 16zM10 20a2 2 0 004 0",
    arrow: "M5 12h14M13 6l6 6-6 6",
    link: "M10 14a4 4 0 005.7 0l3-3a4 4 0 00-5.7-5.7l-1 1M14 10a4 4 0 00-5.7 0l-3 3a4 4 0 005.7 5.7l1-1",
    chart: "M4 20V10M10 20V4M16 20v-7M21 20H3",
    code: "M8 8l-4 4 4 4M16 8l4 4-4 4M13.5 5l-3 14",
    users: "M9 11a3.5 3.5 0 100-7 3.5 3.5 0 000 7zM2.5 20a6.5 6.5 0 0113 0M16 4.5a3.5 3.5 0 010 6.5M18 14.5a6.5 6.5 0 013.5 5.5",
    file: "M7 3h7l5 5v13H7zM14 3v5h5M10 13h6M10 17h6",
    cart: "M4 5h2l2 10h9l2-7H7M9.5 19.5h.01M16.5 19.5h.01",
    inbox: "M4 13l2.5-8h11L20 13v6H4zM4 13h5l1 2h4l1-2h5",
    scale: "M12 4v16M7 20h10M5 8h14M5 8l-2.5 6a3 3 0 005 0L5 8zM19 8l-2.5 6a3 3 0 005 0L19 8z",
    sliders: "M5 6h9M18 6h1M5 12h2M11 12h8M5 18h8M17 18h2M16 4v4M9 10v4M15 16v4",
    id: "M3 6h18v12H3zM8 13a2 2 0 100-4 2 2 0 000 4zM5.5 16a2.5 2.5 0 015 0M14 10h4M14 14h3",
    copy: "M9 9h10v11H9zM5 15V4h10",
  };

  P.icon = (name) =>
    `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${ICONS[name] || ICONS.info}"/></svg>`;

  P.chip = (kind, text) => `<span class="chip ${kind}">${text}</span>`;

  P.btn = (label, href, cls = "") => `<a class="btn ${cls}" href="#${href}">${label}</a>`;

  P.act = (label, action, cls = "") => `<button type="button" class="btn ${cls}" data-act="${action}">${label}</button>`;

  P.banner = (kind, html, icon = "info") => `<div class="banner ${kind}" role="note">${P.icon(icon)}<div>${html}</div></div>`;

  P.kv = (rows) => `<dl class="kv">${rows.map(([k, v, cls]) => `<div class="${cls || ""}"><dt>${k}</dt><dd class="num">${v}</dd></div>`).join("")}</dl>`;

  P.timeline = (steps) =>
    `<ol class="timeline">${steps
      .map(
        (s) =>
          `<li class="${s.state}"><span class="dot">${s.state === "done" ? P.icon("check") : ""}</span><div class="title">${s.title}</div>${
            s.sub ? `<div class="small muted">${s.sub}</div>` : ""
          }</li>`,
      )
      .join("")}</ol>`;

  P.table = (head, rows, rightCols = []) =>
    `<div class="tablewrap"><table><thead><tr>${head
      .map((h, i) => `<th${rightCols.includes(i) ? ' class="right"' : ""}>${h}</th>`)
      .join("")}</tr></thead><tbody>${rows
      .map((r) => `<tr>${r.map((c, i) => `<td${rightCols.includes(i) ? ' class="right num"' : ""}>${c}</td>`).join("")}</tr>`)
      .join("")}</tbody></table></div>`;

  P.stat = (label, value, sub = "") =>
    `<div class="card stat"><div class="label">${label}</div><div class="value">${value}</div><div class="sub">${sub}</div></div>`;

  P.field = (label, control, hint = "") => `<label class="field"><span>${label}</span>${control}${hint ? `<small>${hint}</small>` : ""}</label>`;

  P.card = (title, body, cls = "") => `<section class="card ${cls}">${title ? `<h2>${title}</h2>` : ""}<div>${body}</div></section>`;

  // A QR-looking pattern for the mock-up. It does not encode anything.
  P.qr = (seed) => {
    const n = 21;
    let x = 0;
    for (const ch of seed) x = (x * 31 + ch.charCodeAt(0)) >>> 0;
    const rnd = () => {
      x = (x * 1664525 + 1013904223) >>> 0;
      return x / 4294967296;
    };
    const finder = (r, c) => {
      const inBox = (r0, c0) => r >= r0 && r < r0 + 7 && c >= c0 && c < c0 + 7;
      const ring = (r0, c0) => {
        const dr = r - r0;
        const dc = c - c0;
        const edge = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const core = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        return edge || core;
      };
      for (const [r0, c0] of [
        [0, 0],
        [0, n - 7],
        [n - 7, 0],
      ]) {
        if (inBox(r0, c0)) return ring(r0, c0) ? 1 : 0;
      }
      return -1;
    };
    let rects = "";
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        const f = finder(r, c);
        const on = f === -1 ? rnd() > 0.52 : f === 1;
        if (on) rects += `<rect x="${c}" y="${r}" width="1" height="1"/>`;
      }
    }
    return `<div class="qr" role="img" aria-label="${P.T("QR code", "የQR ኮድ")}"><svg viewBox="0 0 ${n} ${n}" fill="#111827" shape-rendering="crispEdges">${rects}</svg></div>`;
  };

  // Deal status chip, the same wording on every screen.
  P.dealChip = (state) => {
    const map = {
      PROPOSED: ["info", P.T("Waiting for acceptance", "መቀበልን በመጠበቅ ላይ")],
      AGREED: ["info", P.T("Awaiting payment", "ክፍያ በመጠበቅ ላይ")],
      FUNDED: ["held", P.T("Money held", "ገንዘቡ ተይዟል")],
      INSPECTING: ["held", P.T("In inspection", "በምርመራ ላይ")],
      COMPLETED: ["ok", P.T("Released", "ተለቋል")],
      DISPUTED: ["danger", P.T("Disputed, money frozen", "በክርክር ላይ፣ ገንዘቡ ታግዷል")],
      REFUNDED: ["", P.T("Refunded", "ተመላሽ ሆኗል")],
      CANCELLED: ["", P.T("Cancelled", "ተሰርዟል")],
    };
    const [kind, text] = map[state] || ["", state];
    return P.chip(kind, text);
  };

  P.screens = {};
  // Register a screen: path, group for the index page, title and a render function.
  P.screen = (path, group, title, shell, render) => {
    P.screens[path] = { path, group, title, shell, render };
  };
})();
