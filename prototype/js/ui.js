/* Version 2 helpers: feedback, tabs, charts, the terms model and staff permissions. */
(() => {
  const P = window.P;
  const { T, icon } = P;

  P.actArg = (label, action, arg, cls = "") => `<button type="button" class="btn ${cls}" data-act="${action}" data-arg="${arg}">${label}</button>`;

  // A button whose only job in the prototype is to show a short confirmation.
  P.say = (label, message, cls = "") => P.actArg(label, "toast", message, cls);

  P.tabs = (items, current, action) =>
    `<div class="tabs" role="tablist">${items
      .map(([id, label]) => `<button type="button" role="tab" aria-selected="${id === current}" data-act="${action}" data-arg="${id}">${label}</button>`)
      .join("")}</div>`;

  P.progress = (done, total, label) =>
    `<div><div class="row between small"><span>${label}</span><strong class="num">${done} / ${total}</strong></div><div class="progress" role="progressbar" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${done}" aria-label="${label}" style="margin-top:var(--space-2)"><span style="width:${Math.round((done / total) * 100)}%"></span></div></div>`;

  P.countdown = (text) => `<span class="countdown">${icon("clock")} ${text}</span>`;

  // Simple vertical bar chart. rows: [label, value, altColour?]
  P.bars = (rows, title) => {
    const w = 320;
    const h = 150;
    const max = Math.max(...rows.map((r) => r[1]));
    const slot = w / rows.length;
    const bars = rows
      .map(([label, value, alt], i) => {
        const bh = Math.round((value / max) * 100);
        const x = i * slot + slot * 0.2;
        return `<rect class="bar${alt ? " alt" : ""}" x="${x}" y="${120 - bh}" width="${slot * 0.6}" height="${bh}" rx="3"/><text x="${i * slot + slot / 2}" y="${114 - bh}" text-anchor="middle">${value}</text><text x="${i * slot + slot / 2}" y="136" text-anchor="middle">${label}</text>`;
      })
      .join("");
    return `<svg class="chart" viewBox="0 0 ${w} ${h}" role="img" aria-label="${title}"><line class="axis" x1="0" y1="120.5" x2="${w}" y2="120.5"/>${bars}</svg>`;
  };

  P.toast = (message) => {
    const old = document.querySelector(".toast");
    if (old) old.remove();
    const el = document.createElement("div");
    el.className = "toast";
    el.setAttribute("role", "status");
    el.textContent = message;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 2600);
  };

  // Confirmation sheet for actions that deserve a second look.
  P.sheet = ({ title, body, ok, action, danger }) => {
    const dlg = document.getElementById("sheet");
    dlg.innerHTML = `<div class="stack"><h2>${title}</h2><p class="muted">${body}</p><div class="row"><button type="button" class="btn grow" data-act="sheet-close">${T("Cancel", "ሰርዝ")}</button><button type="button" class="btn ${danger ? "btn-danger" : "btn-primary"} grow" data-act="${action}">${ok}</button></div></div>`;
    dlg.showModal();
  };

  /* ---- The terms model (sample values) ---- */

  P.templates = () => ({
    phone: {
      icon: "id",
      name: T("Phone or electronics", "ስልክ ወይም ኤሌክትሮኒክስ"),
      points: [
        T("Storage is 128 GB", "ማከማቻው 128 ጂቢ ነው"),
        T("Turns on and the screen has no cracks", "ይበራል፤ ስክሪኑ ስንጥቅ የለውም"),
        T("Not locked to another person's account", "በሌላ ሰው መለያ አልተቆለፈም"),
        T("Battery health is 85% or more", "የባትሪ ጤንነት 85% ወይም በላይ ነው"),
      ],
    },
    vehicle: {
      icon: "cart",
      name: T("Vehicle", "ተሽከርካሪ"),
      points: [
        T("Ownership booklet matches the seller's ID", "የባለቤትነት ደብተሩ ከሻጩ መታወቂያ ጋር ይመሳሰላል"),
        T("Engine and chassis numbers match the booklet", "የሞተርና የሻንሲ ቁጥሮች ከደብተሩ ጋር ይመሳሰላሉ"),
        T("No unpaid fines or loans on the vehicle", "በተሽከርካሪው ላይ ያልተከፈለ ቅጣት ወይም ብድር የለም"),
        T("Test drive completed", "የሙከራ መንዳት ተጠናቋል"),
      ],
    },
    service: {
      icon: "file",
      name: T("Service in stages", "አገልግሎት በደረጃ"),
      points: [
        T("Each stage has a written deliverable", "እያንዳንዱ ደረጃ በጽሑፍ የተገለጸ ውጤት አለው"),
        T("Two rounds of changes are included", "ሁለት ዙር ማሻሻያ ተካቷል"),
        T("Source files are handed over at the end", "የምንጭ ፋይሎች በመጨረሻ ይተላለፋሉ"),
      ],
    },
    supply: {
      icon: "inbox",
      name: T("Bulk supply", "የጅምላ አቅርቦት"),
      points: [
        T("Quantity matches the order", "ብዛቱ ከትዕዛዙ ጋር ይመሳሰላል"),
        T("Items match the approved sample", "ዕቃዎቹ ከጸደቀው ናሙና ጋር ይመሳሰላሉ"),
        T("Delivered to the agreed address", "ወደተስማሙበት አድራሻ ደርሷል"),
      ],
    },
    other: { icon: "plus", name: T("Something else", "ሌላ"), points: [T("Matches the description above", "ከላይ ካለው መግለጫ ጋር ይመሳሰላል")] },
  });

  P.terms = { template: "phone", version: 1 };
  P.agree = { acks: [], changeSent: false };
  P.points = () => P.templates()[P.terms.template].points;
  P.checks = {};
  P.disputeTerm = 0;
  P.caseTab = "agreement";

  P.plainWords = () => {
    const v2 = P.terms.version === 2;
    return P.T(
      `Hana T. buys an iPhone 13, 128 GB, blue (used, like new, with charger and box) from Demo Electronics for ${P.etb(P.deal.amount)}. Hana pays the money into escrow first. Demo Electronics hands the phone over in person by 3 Dec 2026 (24 Hidar 2019). Hana then has ${v2 ? "72" : "48"} hours to check it against the ${P.points().length} agreed points. If everything matches, Demo Electronics is paid ${P.etb(P.deal.sellerGets)}. If something does not match, Hana can return it or report a problem, and the money stays frozen until it is resolved.`,
      `ሐና ቲ. አይፎን 13፣ 128 ጂቢ፣ ሰማያዊ (ያገለገለ፣ እንደ አዲስ፣ ከቻርጀርና ሳጥን ጋር) ከዴሞ ኤሌክትሮኒክስ በ${P.etb(P.deal.amount)} ትገዛለች። ሐና መጀመሪያ ገንዘቡን ወደ ኤስክሮ ትከፍላለች። ሻጩ ስልኩን እስከ ኅዳር 24፣ 2019 በአካል ያስረክባል። ከዚያ ሐና ከተስማሙባቸው ${P.points().length} ነጥቦች አንጻር ለመመርመር ${v2 ? "72" : "48"} ሰዓት አላት። ሁሉም ከተስማማ ሻጩ ${P.etb(P.deal.sellerGets)} ይከፈለዋል። የማይስማማ ነገር ካለ ሐና መመለስ ወይም ችግር ማሳወቅ ትችላለች፤ እስኪፈታ ገንዘቡ ታግዶ ይቆያል።`,
    );
  };

  P.whatIf = () => [
    [
      T("The seller does not hand over by the deadline", "ሻጩ እስከ ቀነ ገደቡ ካላስረከበ"),
      T("The buyer can cancel. Full refund to the buyer.", "ገዢው መሰረዝ ይችላል። ሙሉ ገንዘቡ ለገዢው ይመለሳል።"),
    ],
    [T("The buyer does not pay by the deadline", "ገዢው እስከ ቀነ ገደቡ ካልከፈለ"), T("The deal ends. Nobody owes anything.", "ስምምነቱ ያበቃል። ማንም ዕዳ የለበትም።")],
    [
      T("The buyer does nothing after delivery", "ገዢው ከተረከበ በኋላ ምንም ካላደረገ"),
      T("The money is released to the seller when the checking time ends.", "የምርመራ ጊዜው ሲያልቅ ገንዘቡ ለሻጩ ይለቀቃል።"),
    ],
    [
      T("The item does not match an agreed point", "ዕቃው ከተስማሙበት ነጥብ ጋር ካልተመሳሰለ"),
      T("The buyer returns it for a full refund, or reports a problem. The money stays frozen.", "ገዢው መልሶ ሙሉ ገንዘቡን ያገኛል ወይም ችግር ያሳውቃል። ገንዘቡ ታግዶ ይቆያል።"),
    ],
    [T("Both of you agree to cancel after payment", "ከክፍያ በኋላ ሁለታችሁም ለመሰረዝ ከተስማማችሁ"), T("Full refund to the buyer.", "ሙሉ ገንዘቡ ለገዢው ይመለሳል።")],
    [
      T("You cannot agree in a dispute", "በክርክር ውስጥ መስማማት ካልቻላችሁ"),
      T("A case handler decides from these terms and the evidence.", "ጉዳይ ተመልካች ከእነዚህ ውሎችና ከማስረጃው ተነስቶ ይወስናል።"),
    ],
  ];

  // The points the accepting side must confirm one by one. Written for the seller, who is accepting in this sample.
  P.keyPoints = () => {
    const v2 = P.terms.version === 2;
    return [
      [
        "price",
        T("Price and what you receive", "ዋጋውና የሚቀበሉት"),
        T(
          `The buyer pays ${P.etb(P.deal.amount)}. You receive ${P.etb(P.deal.sellerGets)} after the escrow fee and VAT.`,
          `ገዢው ${P.etb(P.deal.amount)} ይከፍላል። ከኤስክሮ ክፍያና ከተ.እ.ታ በኋላ ${P.etb(P.deal.sellerGets)} ይቀበላሉ።`,
        ),
      ],
      [
        "item",
        T("What you must deliver", "ማስረከብ ያለብዎት"),
        T(
          `iPhone 13, 128 GB, blue. Used, like new, with charger and box. It must pass all ${P.points().length} agreed points.`,
          `አይፎን 13፣ 128 ጂቢ፣ ሰማያዊ። ያገለገለ፣ እንደ አዲስ፣ ከቻርጀርና ሳጥን ጋር። ሁሉንም ${P.points().length} ነጥቦች ማለፍ አለበት።`,
        ),
      ],
      [
        "deadline",
        T("The deadline", "ቀነ ገደቡ"),
        T(
          "Hand over in person by 3 Dec 2026 (24 Hidar 2019). If you miss it, the buyer can cancel and is refunded in full.",
          "እስከ ኅዳር 24፣ 2019 በአካል ያስረክቡ። ካለፈ ገዢው መሰረዝ ይችላል፤ ሙሉ ገንዘቡም ይመለስለታል።",
        ),
      ],
      [
        "release",
        T("When you are paid", "መቼ ይከፈልዎታል"),
        T(
          `You are paid when the buyer gives the handover code or confirms. The buyer has ${v2 ? "72" : "48"} hours to check; if no problem is reported, you are paid automatically when that time ends.`,
          `ገዢው የርክክብ ኮዱን ሲሰጥ ወይም ሲያረጋግጥ ይከፈልዎታል። ገዢው ለመመርመር ${v2 ? "72" : "48"} ሰዓት አለው፤ ችግር ካልተነገረ ጊዜው ሲያልቅ በራሱ ይከፈልዎታል።`,
        ),
      ],
      [
        "problem",
        T("If there is a problem", "ችግር ከተፈጠረ"),
        T(
          "The money is frozen. You both get time to agree. If you cannot, a case handler decides using these exact terms and the evidence.",
          "ገንዘቡ ይታገዳል። ለመስማማት ጊዜ ይሰጣችኋል። ካልቻላችሁ ጉዳይ ተመልካች በእነዚህ ውሎችና በማስረጃው ይወስናል።",
        ),
      ],
      [
        "safety",
        T("Keeping the deal safe", "ስምምነቱን በደህና መጠበቅ"),
        T(
          "Hand over only after this page shows Money held. Never accept payment outside the platform. A screenshot is not proof.",
          "ይህ ገጽ ገንዘቡ ተይዟል ካለ በኋላ ብቻ ያስረክቡ። ከመድረኩ ውጭ ክፍያ አይቀበሉ። ስክሪንሾት ማረጋገጫ አይደለም።",
        ),
      ],
    ];
  };

  /* ---- Staff roles and permissions ---- */

  P.staffRole = P.read("staffRole", "admin");
  P.roles = () => ({
    admin: T("Administrator", "አስተዳዳሪ"),
    support: T("Support", "ድጋፍ"),
    identity: T("Identity reviewer", "የማንነት ገምጋሚ"),
    disputes: T("Dispute handler", "የክርክር ተመልካች"),
    finance: T("Finance", "ፋይናንስ"),
    compliance: T("Compliance", "ተገዢነት"),
  });
  const all = ["admin", "support", "identity", "disputes", "finance", "compliance"];
  P.perms = {
    "overview.view": all,
    "queue.view": all,
    "case.view": ["admin", "support", "disputes", "compliance"],
    "case.decide": ["admin", "disputes"],
    "identity.view": ["admin", "identity", "compliance"],
    "identity.decide": ["admin", "identity"],
    "customer.view": ["admin", "support", "identity", "disputes", "compliance"],
    "customer.personal": ["admin", "identity", "compliance"],
    "payout.view": ["admin", "finance", "support", "compliance"],
    "payout.act": ["admin", "finance"],
    "ledger.view": ["admin", "finance", "compliance"],
    "recon.view": ["admin", "finance", "compliance"],
    "recon.act": ["admin", "finance"],
    "approvals.view": ["admin", "finance", "compliance"],
    "approvals.act": ["admin", "finance", "compliance"],
    "risk.view": ["admin", "compliance"],
    "risk.act": ["admin", "compliance"],
    "rules.view": ["admin", "finance", "compliance"],
    "rules.edit": ["admin"],
    "staff.view": ["admin"],
    "staff.manage": ["admin"],
    "audit.view": ["admin", "compliance"],
  };
  P.can = (perm) => (P.perms[perm] || []).includes(P.staffRole);

  // Which permission each admin screen needs to open, and to act.
  P.adminPerms = {};
  P.adminScreen = (path, title, view, act, render) => {
    P.adminPerms[path] = { view, act };
    P.screen(path, "Admin", title, "admin", render);
  };
})();
