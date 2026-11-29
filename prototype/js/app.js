/* Router, page shells and click handling. */
(() => {
  const P = window.P;
  const { T, icon } = P;
  const root = document.getElementById("app");

  // [path, icon, label, show in the phone bottom bar?]
  const navs = {
    app: () => [
      ["/app", "list", T("Deals", "ስምምነቶች"), true],
      ["/app/new", "plus", T("New deal", "አዲስ ስምምነት"), true],
      ["/app/activity", "bell", T("Activity", "እንቅስቃሴ"), true],
      ["/app/dispute", "scale", T("Disputes", "ክርክሮች"), false],
      ["/app/account", "user", T("Account", "መለያ"), true],
    ],
    biz: () => [
      ["/biz", "chart", T("Dashboard", "ዳሽቦርድ")],
      ["/biz/deals", "list", T("Deals", "ስምምነቶች")],
      ["/biz/links", "link", T("Payment links", "የክፍያ ሊንኮች")],
      ["/biz/checkout", "cart", T("Checkout button", "የክፍያ ቁልፍ")],
      ["/biz/templates", "file", T("Terms templates", "የውል አብነቶች")],
      ["/biz/dev", "code", T("Developers", "ገንቢዎች")],
      ["/biz/team", "users", T("Team", "ቡድን")],
      ["/biz/statements", "file", T("Statements", "መግለጫዎች")],
    ],
    // Admin items are filtered by what the current staff role may open.
    admin: () =>
      [
        ["/admin", "chart", T("Overview", "አጠቃላይ እይታ")],
        ["/admin/queue", "inbox", T("Work queue", "የሥራ ወረፋ")],
        ["/admin/case", "scale", T("Cases", "ጉዳዮች")],
        ["/admin/approvals", "check", T("Approvals", "ፈቃዶች")],
        ["/admin/customers", "users", T("Customers", "ደንበኞች")],
        ["/admin/payouts", "arrow", T("Payouts", "ክፍያዎች")],
        ["/admin/deal", "list", T("Deal inspector", "የስምምነት መርማሪ")],
        ["/admin/identity", "id", T("Identity", "ማንነት")],
        ["/admin/risk", "alert", T("Risk alerts", "የስጋት ማንቂያዎች")],
        ["/admin/recon", "chart", T("Reconciliation", "ማስታረቅ")],
        ["/admin/rules", "sliders", T("Rules", "ደንቦች")],
        ["/admin/staff", "users", T("Staff and roles", "ሠራተኞችና ሚናዎች")],
        ["/admin/audit", "file", T("Audit log", "የኦዲት መዝገብ")],
      ].filter(([href]) => P.can(P.adminPerms[href].view)),
  };

  const brand = () => `<a class="brand" href="#/home"><span class="mark">${icon("shield")}</span>${P.brand}</a>`;

  // The nav item to highlight: an exact match, otherwise the section's first item.
  const currentIn = (items, path) => (items.some(([href]) => href === path) ? path : items[0][0]);

  const links = (items, path, withIcon) => {
    const cur = currentIn(items, path);
    return items
      .map(([href, ic, label]) => `<a href="#${href}"${href === cur ? ' aria-current="page"' : ""}>${withIcon ? icon(ic) : ""}<span>${label}</span></a>`)
      .join("");
  };

  const adminBody = (html, path) => {
    const perm = P.adminPerms[path];
    const roleName = P.roles()[P.staffRole];
    if (!P.can(perm.view)) {
      const allowed = P.perms[perm.view].map((r) => P.roles()[r]).join(", ");
      return `<main id="main"><div class="page stack"><h1>${T("No access", "መዳረሻ የለም")}</h1>${P.banner("warn", `${T("Your role", "የእርስዎ ሚና")} (<strong>${roleName}</strong>) ${T("cannot open this page.", "ይህን ገጽ መክፈት አይችልም።")}<br>${T("Roles that can:", "መክፈት የሚችሉ ሚናዎች፦")} ${allowed}.`, "lock")}<div>${P.btn(T("Back to overview", "ወደ አጠቃላይ እይታ ተመለስ"), "/admin", "btn-primary")}</div></div></main>`;
    }
    if (perm.act && !P.can(perm.act)) {
      return `<main id="main" class="readonly"><div class="page wide" style="padding-bottom:0">${P.banner("info", `${T("Your role", "የእርስዎ ሚና")} (<strong>${roleName}</strong>) ${T("can view this page but cannot act on it.", "ይህን ገጽ ማየት ይችላል፤ እርምጃ መውሰድ ግን አይችልም።")}`, "lock")}</div>${html}</main>`;
    }
    return `<main id="main">${html}</main>`;
  };

  const shells = {
    public: (html) => `
      <header class="topbar">
        ${brand()}
        <nav aria-label="${T("Main", "ዋና")}">
          <a href="#/how-it-works">${T("How it works", "እንዴት ይሰራል")}</a>
          <a href="#/verify">${T("Verify", "አረጋግጥ")}</a>
          <a class="btn btn-sm" href="#/signin">${T("Sign in", "ግባ")}</a>
        </nav>
      </header>
      <main id="main">${html}</main>`,
    bare: (html) => `<main id="main">${html}</main>`,
    app: (html, path) => `
      <div class="shell has-bottomnav">
        <aside class="sidebar">${brand()}<nav aria-label="${T("App", "መተግበሪያ")}">${links(navs.app(), path, true)}</nav></aside>
        <div>
          <header class="topbar mobile-only">${brand()}<a href="#/app/account" aria-label="${T("Account", "መለያ")}">${icon("user")}</a></header>
          <main id="main">${html}</main>
        </div>
        <nav class="bottomnav" aria-label="${T("App", "መተግበሪያ")}">${links(
          navs.app().filter((i) => i[3]),
          path,
          true,
        )}</nav>
      </div>`,
    biz: (html, path) => `
      <div class="shell">
        <aside class="sidebar">${brand()}<div class="shell-label">Demo Electronics</div><nav aria-label="${T("Business", "ንግድ")}">${links(navs.biz(), path, true)}</nav></aside>
        <div>
          <header class="topbar mobile-only">${brand()}<span class="small muted">Demo Electronics</span></header>
          <nav class="scrollnav" aria-label="${T("Business", "ንግድ")}">${links(navs.biz(), path, false)}</nav>
          <main id="main">${html}</main>
        </div>
      </div>`,
    admin: (html, path) => {
      const roles = P.roles();
      return `
      <div class="shell">
        <aside class="sidebar">${brand()}<div class="shell-label">${T("Admin", "አስተዳደር")}</div><nav aria-label="${T("Admin", "አስተዳደር")}">${links(navs.admin(), path, true)}</nav></aside>
        <div>
          <header class="topbar mobile-only">${brand()}<span class="small muted">${T("Admin", "አስተዳደር")}</span></header>
          <div class="rolebar">
            <label for="roleSelect"><strong>${T("Signed in as", "የገቡት እንደ")}</strong></label>
            <select id="roleSelect" class="input" data-change="staff-role">${Object.entries(roles)
              .map(([id, name]) => `<option value="${id}" ${id === P.staffRole ? "selected" : ""}>${name}</option>`)
              .join("")}</select>
            <span class="muted">${T("Switch role to see what each one can open and do.", "እያንዳንዱ ሚና ምን መክፈትና ማድረግ እንደሚችል ለማየት ሚና ይቀይሩ።")}</span>
          </div>
          <nav class="scrollnav" aria-label="${T("Admin", "አስተዳደር")}">${links(navs.admin(), path, false)}</nav>
          ${adminBody(html, path)}
        </div>
      </div>`;
    },
  };

  // The screen index: every screen, grouped, for review.
  const indexPage = () => {
    const groups = {};
    for (const s of Object.values(P.screens)) {
      if (!groups[s.group]) groups[s.group] = [];
      groups[s.group].push(s);
    }
    return `
      <main id="main"><div class="page wide stack">
        <h1>${P.brand}: ${T("design prototype", "የዲዛይን ማሳያ")}</h1>
        <p class="muted">${T(
          "Every screen of the product with sample data. Nothing here is connected to real money. Use the bar at the top to switch language and light or dark.",
          "የምርቱ እያንዳንዱ ገጽ ከናሙና መረጃ ጋር። እዚህ ያለ ምንም ነገር ከእውነተኛ ገንዘብ ጋር አልተገናኘም።",
        )}</p>
        <section class="card"><h2>${T("Suggested walk-through", "የሚመከር ቅደም ተከተል")}</h2>
          <p class="small muted" style="margin-top:var(--space-2)">${T(
            "Home → How escrow works → Create a deal (4 steps) → Share → the seller reviews and confirms each point → Agreement record → Pay → Check the item → Release. Then try Ask for a change, Report a problem, the business tools, and the admin dashboard with different roles.",
            "መነሻ → ኤስክሮ እንዴት ይሰራል → ስምምነት ፍጠር → አጋራ → ሻጩ እያንዳንዱን ነጥብ ያረጋግጣል → የስምምነት መዝገብ → ክፈል → ዕቃውን ፈትሽ → ልቀቅ።",
          )}</p>
          <div class="row" style="margin-top:var(--space-3)"><a class="btn btn-primary" href="#/home">${T("Start", "ጀምር")}</a><a class="btn" href="#/app/review">${T("The agreement step", "የስምምነት ደረጃ")}</a><a class="btn" href="#/admin">${T("Admin dashboard", "የአስተዳደር ዳሽቦርድ")}</a></div>
        </section>
        <div class="grid c3">
          ${Object.entries(groups)
            .map(
              ([g, list]) =>
                `<section class="card index-group"><h2>${g} <span class="muted small">(${list.length})</span></h2>${list.map((s) => `<a href="#${s.path}">${s.title()}</a>`).join("")}</section>`,
            )
            .join("")}
        </div>
      </div></main>`;
  };

  const applySettings = () => {
    document.documentElement.lang = P.lang;
    if (P.theme) document.documentElement.setAttribute("data-theme", P.theme);
    else document.documentElement.removeAttribute("data-theme");
    document.getElementById("langBtn").textContent = P.lang === "am" ? "English" : "አማርኛ";
    const dark = P.theme ? P.theme === "dark" : window.matchMedia("(prefers-color-scheme: dark)").matches;
    document.getElementById("themeBtn").textContent = dark ? T("Light", "ብርሃን") : T("Dark", "ጨለማ");
    document.getElementById("screensLink").textContent = T("All screens", "ሁሉም ገጾች");
  };

  const render = () => {
    const path = location.hash.replace(/^#/, "") || "/";
    const screen = P.screens[path];
    applySettings();
    if (!screen) {
      root.innerHTML = indexPage();
      document.title = `${P.brand} prototype`;
      return;
    }
    root.innerHTML = shells[screen.shell](screen.render(), path);
    document.title = `${screen.title()} · ${P.brand} prototype`;
  };

  const go = (path) => {
    if (location.hash === `#${path}`) render();
    else location.hash = path;
  };

  const setState = (s) => {
    P.state = s;
    P.write("dealState", s);
  };

  const closeSheet = () => document.getElementById("sheet").close();

  const actions = {
    lang: () => {
      P.lang = P.lang === "am" ? "en" : "am";
      P.write("lang", P.lang);
      render();
    },
    theme: () => {
      const dark = P.theme ? P.theme === "dark" : window.matchMedia("(prefers-color-scheme: dark)").matches;
      P.theme = dark ? "light" : "dark";
      P.write("theme", P.theme);
      render();
    },
    toast: (arg) => P.toast(arg),
    role: (arg) => {
      P.role = arg;
      P.write("role", arg);
      render();
    },
    "set-state": (arg) => {
      setState(arg);
      render();
    },

    // Creating and agreeing a deal
    "start-deal": () => go(P.read("seenHow", false) ? "/app/new" : "/how-it-works"),
    "seen-how": () => {
      P.write("seenHow", true);
      go("/app/new");
    },
    template: (arg) => {
      P.terms.template = arg;
      render();
    },
    "use-template": () => {
      P.terms.template = "phone";
      P.newStep = 2;
      go("/app/new");
    },
    "new-next": () => {
      P.newStep = Math.min(4, P.newStep + 1);
      render();
      window.scrollTo(0, 0);
    },
    "new-back": () => {
      P.newStep = Math.max(1, P.newStep - 1);
      render();
      window.scrollTo(0, 0);
    },
    "create-deal": () => {
      P.newStep = 1;
      P.terms.version = 1;
      P.agree = { acks: [], changeSent: false };
      setState("PROPOSED");
      go("/app/share");
    },
    ack: (arg) => {
      if (!P.agree.acks.includes(arg)) P.agree.acks.push(arg);
      render();
    },
    "accept-terms": () => {
      setState("AGREED");
      go("/app/agreement");
      P.toast(T("Accepted and signed. The buyer can now pay.", "ተቀብለው ፈርመዋል። ገዢው አሁን መክፈል ይችላል።"));
    },
    "change-send": () => {
      P.agree.changeSent = true;
      render();
      P.toast(T("Change request sent", "የለውጥ ጥያቄ ተልኳል"));
    },
    "change-accepted": () => {
      P.terms.version = 2;
      P.agree = { acks: P.keyPoints().map((k) => k[0]), changeSent: false };
      setState("AGREED");
      go("/app/agreement");
      P.toast(T("Version 2 accepted by both", "ስሪት 2 በሁለቱም ጸድቋል"));
    },

    // Money steps
    fund: () => {
      setState("FUNDED");
      go("/app/deal");
    },
    deliver: () => {
      setState("INSPECTING");
      go("/app/deal");
    },
    "code-ok": () => {
      setState("COMPLETED");
      go("/app/deal");
    },
    release: () => {
      setState("COMPLETED");
      go("/app/deal");
    },
    check: (arg) => {
      const [i, mark] = arg.split(":");
      P.checks[i] = mark;
      render();
    },
    "dispute-term": (arg) => {
      P.disputeTerm = Number(arg);
      go("/app/dispute-new");
    },
    dispute: () => {
      setState("DISPUTED");
      go("/app/dispute");
    },
    "accept-offer": () => {
      setState("COMPLETED");
      go("/app/deal");
    },

    // Other
    "verify-real": () => {
      P.verifyResult = "real";
      render();
    },
    "verify-fake": () => {
      P.verifyResult = "fake";
      render();
    },
    "checkout-pay": () => {
      P.checkoutPaid = true;
      render();
    },
    "checkout-reset": () => {
      P.checkoutPaid = false;
      render();
    },
    "case-tab": (arg) => {
      P.caseTab = arg;
      render();
    },
    "ask-pause": () =>
      P.sheet(
        P.payoutsPaused
          ? {
              title: T("Resume payouts?", "ክፍያዎች ይቀጥሉ?"),
              body: T("Queued payouts and refunds will start to be sent again.", "በወረፋ ያሉ ክፍያዎችና ተመላሾች እንደገና መላክ ይጀምራሉ።"),
              ok: T("Resume", "ቀጥል"),
              action: "toggle-pause",
            }
          : {
              title: T("Pause all payouts?", "ሁሉም ክፍያዎች ይቁሙ?"),
              body: T(
                "No payout or refund will be sent until someone resumes. Deals, payments in and disputes keep working. This is recorded in the audit log.",
                "አንድ ሰው እስኪቀጥል ድረስ ምንም ክፍያ ወይም ተመላሽ አይላክም። ይህ በኦዲት መዝገብ ይመዘገባል።",
              ),
              ok: T("Pause payouts", "ክፍያዎችን አቁም"),
              action: "toggle-pause",
              danger: true,
            },
      ),
    "toggle-pause": () => {
      P.payoutsPaused = !P.payoutsPaused;
      closeSheet();
      render();
      P.toast(P.payoutsPaused ? T("Payouts paused", "ክፍያዎች ቆመዋል") : T("Payouts running again", "ክፍያዎች እንደገና እየሄዱ ነው"));
    },
    "sheet-close": closeSheet,
    noop: () => {},
  };

  const changes = {
    "staff-role": (value) => {
      P.staffRole = value;
      P.write("staffRole", value);
      render();
    },
  };

  document.addEventListener("click", (e) => {
    const el = e.target.closest("[data-act]");
    if (!el || el.disabled) return;
    const fn = actions[el.dataset.act];
    if (fn) fn(el.dataset.arg);
  });

  document.addEventListener("change", (e) => {
    const el = e.target.closest("[data-change]");
    if (!el) return;
    const fn = changes[el.dataset.change];
    if (fn) fn(el.value);
  });

  window.addEventListener("hashchange", () => {
    render();
    window.scrollTo(0, 0);
  });

  render();
})();
