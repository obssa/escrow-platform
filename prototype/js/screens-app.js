/* The customer app: deals, funding, handover, release, disputes, account. */
(() => {
  const P = window.P;
  const { T, icon, btn, act, banner, chip, kv, card, field, etb, timeline } = P;
  const d = P.deal;

  const back = (href, label) => `<a class="small" href="#${href}">← ${label || T("Back", "ተመለስ")}</a>`;

  P.screen(
    "/app",
    "Deals",
    () => T("My deals", "ስምምነቶቼ"),
    "app",
    () => `
    <div class="page stack">
      <div class="row between"><h1>${T("My deals", "ስምምነቶቼ")}</h1>${btn(`${icon("plus")} ${T("New deal", "አዲስ ስምምነት")}`, "/app/new", "btn-primary btn-sm")}</div>
      <section class="card">
        <div class="row between"><h2>${T("Needs your action", "የእርስዎን እርምጃ የሚጠብቅ")}</h2>${P.dealChip(P.state)}</div>
        <a class="item row" href="#/app/deal" style="text-decoration:none;color:inherit;margin-top:var(--space-3)">
          <div class="grow"><strong>${d.item}</strong><div class="small muted">${d.seller} · ${d.code}</div></div>
          <strong class="num">${etb(d.amount)}</strong>
        </a>
      </section>
      <section class="card">
        <h2>${T("All deals", "ሁሉም ስምምነቶች")}</h2>
        <ul class="list">
          ${[
            [T("Logo design, 3 milestones", "የሎጎ ዲዛይን፣ 3 ደረጃዎች"), "Studio Sample", 1500000, "FUNDED"],
            [T("Office chairs x 12", "የቢሮ ወንበሮች x 12"), "Sample Furniture", 9600000, "COMPLETED"],
            [T("Laptop, used", "ላፕቶፕ፣ ያገለገለ"), "Kebede A.", 4200000, "REFUNDED"],
          ]
            .map(
              ([title, who, amt, st]) =>
                `<li><a class="item" href="#/app/deal"><div class="grow"><strong>${title}</strong><div class="small muted">${who}</div></div><div class="right"><div class="num"><strong>${etb(amt)}</strong></div>${P.dealChip(st)}</div></a></li>`,
            )
            .join("")}
        </ul>
      </section>
    </div>`,
  );

  P.screen(
    "/app/new",
    "Deals",
    () => T("Create a deal", "ስምምነት ፍጠር"),
    "app",
    () => {
      const step = P.newStep;
      const steps = `<ol class="stepper" aria-label="${T("Step", "ደረጃ")} ${step} / 3">${[1, 2, 3].map((n) => `<li class="${n <= step ? "on" : ""}"></li>`).join("")}</ol>`;
      const s1 = `
        <h2>${T("What is the deal?", "ስምምነቱ ምንድን ነው?")}</h2>
        <div class="grid c2">
          <label class="choice"><input type="radio" name="side" checked /><div><strong>${T("I am buying", "እኔ ገዢ ነኝ")}</strong></div></label>
          <label class="choice"><input type="radio" name="side" /><div><strong>${T("I am selling", "እኔ ሻጭ ነኝ")}</strong></div></label>
        </div>
        ${field(T("What is being sold", "የሚሸጠው ነገር"), `<input class="input" value="${d.item}" />`, T("Be specific: model, size, colour, condition.", "በዝርዝር ይጻፉ፦ ሞዴል፣ መጠን፣ ቀለም፣ ሁኔታ።"))}
        ${field(T("Category", "ምድብ"), `<select class="input"><option>${T("Phones and electronics", "ስልኮችና ኤሌክትሮኒክስ")}</option><option>${T("Services and freelance", "አገልግሎቶች")}</option><option>${T("Vehicles", "ተሽከርካሪዎች")}</option><option>${T("Business supply", "የንግድ አቅርቦት")}</option></select>`)}
        ${field(T("Price in birr", "ዋጋ በብር"), `<input class="input num" inputmode="decimal" value="58,000.00" />`)}`;
      const s2 = `
        <h2>${T("How will it be delivered?", "እንዴት ይደርሳል?")}</h2>
        <label class="choice"><input type="radio" name="del" checked /><div><strong>${T("In person, with a handover code", "በአካል፣ በርክክብ ኮድ")}</strong><div class="small muted">${T("The buyer gives the seller a code when satisfied.", "ገዢው ሲረካ ለሻጩ ኮድ ይሰጣል።")}</div></div></label>
        <label class="choice"><input type="radio" name="del" /><div><strong>${T("Shipped or delivered", "በመላኪያ")}</strong><div class="small muted">${T("The buyer has an inspection period after delivery.", "ገዢው ከደረሰው በኋላ የምርመራ ጊዜ አለው።")}</div></div></label>
        <label class="choice"><input type="radio" name="del" /><div><strong>${T("Service or digital, in milestones", "አገልግሎት ወይም ዲጂታል፣ ደረጃ በደረጃ")}</strong><div class="small muted">${T("Pay stage by stage as work is approved.", "ሥራው ሲጸድቅ ደረጃ በደረጃ ይክፈሉ።")}</div></div></label>
        <div class="grid c2">
          ${field(T("Inspection time", "የምርመራ ጊዜ"), `<select class="input"><option>${T("48 hours", "48 ሰዓት")}</option><option>${T("24 hours", "24 ሰዓት")}</option><option>${T("7 days", "7 ቀን")}</option></select>`)}
          ${field(T("Who pays the escrow fee", "የኤስክሮ ክፍያውን ማን ይከፍላል"), `<select class="input"><option>${T("Seller", "ሻጭ")}</option><option>${T("Buyer", "ገዢ")}</option><option>${T("Split 50 / 50", "እኩል መካፈል")}</option></select>`)}
        </div>`;
      const s3 = `
        <h2>${T("Check and send", "ያረጋግጡና ይላኩ")}</h2>
        ${kv([
          [T("Item", "ዕቃ"), d.item],
          [T("Price", "ዋጋ"), etb(d.amount)],
          [T("Escrow fee (example)", "የኤስክሮ ክፍያ (ምሳሌ)"), `${etb(d.fee)} · ${T("seller pays", "ሻጭ ይከፍላል")}`],
          [T("VAT on fee (example)", "በክፍያው ላይ ተ.እ.ታ (ምሳሌ)"), etb(d.vat)],
          [T("Buyer pays", "ገዢው የሚከፍለው"), etb(d.amount), "total"],
          [T("Seller receives", "ሻጩ የሚቀበለው"), etb(d.sellerGets), "total"],
        ])}
        ${field(T("Other party's phone number", "የሌላው ወገን ስልክ ቁጥር"), `<input class="input" inputmode="tel" value="+251 9" />`, T("Or skip this and share a link after creating.", "ወይም ከፈጠሩ በኋላ ሊንክ ያጋሩ።"))}
        ${banner("info", T("Nothing is paid yet. The other party must accept these exact terms first.", "እስካሁን ምንም አልተከፈለም። ሌላው ወገን መጀመሪያ ውሎቹን መቀበል አለበት።"))}`;
      return `
      <div class="page stack">
        ${back("/app")}
        <h1>${T("Create a deal", "ስምምነት ፍጠር")}</h1>
        ${steps}
        <div class="card stack">${step === 1 ? s1 : step === 2 ? s2 : s3}</div>
        <div class="row between">
          ${step > 1 ? act(T("Back", "ተመለስ"), "new-back") : "<span></span>"}
          ${step < 3 ? act(T("Continue", "ቀጥል"), "new-next", "btn-primary") : act(T("Create deal", "ስምምነት ፍጠር"), "create-deal", "btn-primary")}
        </div>
      </div>`;
    },
  );

  P.screen(
    "/app/share",
    "Deals",
    () => T("Deal created, share it", "ስምምነቱ ተፈጥሯል፣ ያጋሩት"),
    "app",
    () => `
    <div class="page stack">
      <h1>${T("Share your deal", "ስምምነትዎን ያጋሩ")}</h1>
      ${banner("ok", `<strong>${T("Deal created", "ስምምነቱ ተፈጥሯል")}</strong><br>${T("Send this link to the seller. They accept, then you pay.", "ይህን ሊንክ ለሻጩ ይላኩ። እነሱ ይቀበላሉ፣ ከዚያ ይከፍላሉ።")}`, "check")}
      <div class="card stack center">
        ${P.qr(d.code)}
        <div class="mono small">escrow.example/d/${d.code}</div>
        <div class="row" style="justify-content:center">
          ${act(`${icon("copy")} ${T("Copy link", "ሊንኩን ቅዳ")}`, "noop")}
          ${act(T("Share on Telegram", "በቴሌግራም አጋራ"), "noop")}
        </div>
      </div>
      ${btn(T("Open the deal", "ስምምነቱን ክፈት"), "/app/deal", "btn-primary btn-block")}
    </div>`,
  );

  // The deal page: the most important screen in the product.
  P.screen(
    "/app/deal",
    "Deals",
    () => T("Deal detail and money timeline", "የስምምነት ዝርዝርና የገንዘብ ሂደት"),
    "app",
    () => {
      const s = P.state;
      const buyer = P.role === "buyer";
      const order = ["PROPOSED", "AGREED", "FUNDED", "INSPECTING", "COMPLETED"];
      const at = order.indexOf(s === "DISPUTED" ? "INSPECTING" : s);
      const st = (i) => (i < at ? "done" : i === at ? (s === "COMPLETED" ? "done" : "current") : "todo");

      const where = {
        PROPOSED: T("No money has been paid yet.", "እስካሁን ምንም ገንዘብ አልተከፈለም።"),
        AGREED: T("No money has been paid yet.", "እስካሁን ምንም ገንዘብ አልተከፈለም።"),
        FUNDED: T("Held safely with the payment provider. Neither side can take it.", "በክፍያ ተቋሙ በጥንቃቄ ተይዟል። ማንም ወገን መውሰድ አይችልም።"),
        INSPECTING: T("Still held. The buyer is checking the item.", "አሁንም ተይዟል። ገዢው ዕቃውን እየመረመረ ነው።"),
        COMPLETED: T("Paid to the seller's bank account ending 4821.", "በ4821 ወደሚያልቀው የሻጩ የባንክ ሒሳብ ተከፍሏል።"),
        DISPUTED: T("Frozen. Nobody can move it until the dispute is resolved.", "ታግዷል። ክርክሩ እስኪፈታ ማንም ማንቀሳቀስ አይችልም።"),
      }[s];

      const next = {
        PROPOSED: [T("Seller accepts the terms", "ሻጩ ውሎቹን ይቀበላል"), P.when("30 Nov 2026, 18:00", 21)],
        AGREED: buyer
          ? [T("You pay into escrow", "ወደ ኤስክሮ ይከፍላሉ"), P.when("1 Dec 2026, 18:00", 22)]
          : [T("Buyer pays. Do not hand over anything yet.", "ገዢው ይከፍላል። እስካሁን ምንም አያስረክቡ።"), P.when("1 Dec 2026, 18:00", 22)],
        FUNDED: buyer
          ? [T("Meet the seller. Give your handover code only when you are satisfied.", "ሻጩን ያግኙ። ሲረኩ ብቻ የርክክብ ኮድዎን ይስጡ።"), P.when("3 Dec 2026", 24)]
          : [T("Deliver the item, then enter the buyer's handover code.", "ዕቃውን ያስረክቡ፣ ከዚያ የገዢውን የርክክብ ኮድ ያስገቡ።"), P.when("3 Dec 2026", 24)],
        INSPECTING: buyer
          ? [
              T("Release the money, or report a problem. It releases automatically if you do nothing.", "ገንዘቡን ይልቀቁ ወይም ችግር ያሳውቁ። ምንም ካላደረጉ በራሱ ይለቀቃል።"),
              P.when("4 Dec 2026, 14:00", 25),
            ]
          : [
              T("Buyer checks the item. Money releases automatically if no problem is reported.", "ገዢው ዕቃውን ይመረምራል። ችግር ካልተነገረ ገንዘቡ በራሱ ይለቀቃል።"),
              P.when("4 Dec 2026, 14:00", 25),
            ],
        COMPLETED: [T("Nothing. This deal is finished.", "ምንም የለም። ይህ ስምምነት ተጠናቋል።"), ""],
        DISPUTED: [T("Respond to the offer in the dispute", "በክርክሩ ላይ ላለው ጥያቄ ምላሽ ይስጡ"), P.when("2 Dec 2026, 12:00", 23)],
      }[s];

      const actions = {
        PROPOSED: act(T("Prototype: seller accepts", "ሻጩ ይቀበላል (ማሳያ)"), "set-state", "btn-block").replace("data-act", 'data-arg="AGREED" data-act'),
        AGREED: buyer ? btn(`${T("Pay", "ክፈል")} ${etb(d.amount)}`, "/app/fund", "btn-primary btn-block") : "",
        FUNDED: buyer
          ? btn(T("Show my handover code", "የርክክብ ኮዴን አሳይ"), "/app/handover", "btn-primary btn-block")
          : `${btn(T("Enter handover code", "የርክክብ ኮድ አስገባ"), "/app/handover-seller", "btn-primary btn-block")}<div style="margin-top:var(--space-2)">${act(T("Mark as shipped instead", "እንደተላከ ምልክት አድርግ"), "deliver", "btn-block")}</div>`,
        INSPECTING: buyer
          ? `${btn(T("Release money now", "ገንዘቡን አሁን ልቀቅ"), "/app/release", "btn-primary btn-block")}<div class="row" style="margin-top:var(--space-2)">${btn(T("Report a problem", "ችግር አሳውቅ"), "/app/dispute-new", "grow")}${btn(T("Return item", "ዕቃውን መልስ"), "/app/return", "grow")}</div>`
          : "",
        COMPLETED: act(T("Download receipt", "ደረሰኝ አውርድ"), "noop", "btn-block"),
        DISPUTED: btn(T("Open the dispute", "ክርክሩን ክፈት"), "/app/dispute", "btn-primary btn-block"),
      }[s];

      return `
      <div class="page stack">
        ${back("/app", T("My deals", "ስምምነቶቼ"))}
        <div class="row between">
          <div><h1 style="font-size:var(--text-xl)">${d.item}</h1><div class="small muted mono">${d.code}</div></div>
          <div class="segmented" role="group" aria-label="${T("View as", "እንደ")}">
            <button type="button" data-act="role" data-arg="buyer" aria-pressed="${buyer}">${T("Buyer", "ገዢ")}</button>
            <button type="button" data-act="role" data-arg="seller" aria-pressed="${!buyer}">${T("Seller", "ሻጭ")}</button>
          </div>
        </div>
        <section class="moneybox" aria-label="${T("Where is the money", "ገንዘቡ የት ነው")}">
          <div class="row between"><span class="xs muted" style="font-weight:700;letter-spacing:.06em;text-transform:uppercase">${T("Where is the money?", "ገንዘቡ የት ነው?")}</span>${P.dealChip(s)}</div>
          <div class="amount" style="margin-top:var(--space-2)">${etb(d.amount)}</div>
          <div class="where">${where}</div>
          <div class="next">
            <div class="label">${T("What happens next", "ቀጣይ ደረጃ")}</div>
            <div style="margin-top:var(--space-1)">${next[0]}</div>
            ${next[1] ? `<div class="small muted row" style="gap:var(--space-2);margin-top:var(--space-1)">${icon("clock")} ${T("By", "እስከ")} ${next[1]}</div>` : ""}
          </div>
          ${actions ? `<div style="margin-top:var(--space-4)">${actions}</div>` : ""}
        </section>
        ${s === "AGREED" || s === "FUNDED" ? banner("warn", T("Never pay or accept payment outside this page. A screenshot is not proof of payment.", "ከዚህ ገጽ ውጭ በጭራሽ አይክፈሉ ወይም ክፍያ አይቀበሉ። ስክሪንሾት የክፍያ ማረጋገጫ አይደለም።"), "alert") : ""}
        <div class="grid main-side">
          ${card(
            T("Progress", "ሂደት"),
            timeline([
              {
                title: T("Terms agreed by both sides", "ውሎቹ በሁለቱም ወገን ጸድቀዋል"),
                sub: s === "PROPOSED" ? T("Waiting for the seller", "ሻጩን በመጠበቅ ላይ") : P.when("29 Nov 2026, 09:12", 20),
                state: s === "PROPOSED" ? "current" : "done",
              },
              {
                title: T("Buyer paid into escrow", "ገዢው ወደ ኤስክሮ ከፍሏል"),
                sub: at >= 2 ? `telebirr · ${P.when("29 Nov 2026, 10:40", 20)}` : "",
                state: at >= 2 ? "done" : st(1),
              },
              { title: T("Item handed over", "ዕቃው ተረክቧል"), sub: at >= 3 ? P.when("2 Dec 2026, 14:00", 23) : "", state: at >= 3 ? "done" : st(2) },
              {
                title: s === "DISPUTED" ? T("Dispute opened, money frozen", "ክርክር ተከፍቷል፣ ገንዘቡ ታግዷል") : T("Buyer checks the item", "ገዢው ዕቃውን ይመረምራል"),
                sub: "",
                state: s === "COMPLETED" ? "done" : st(3),
              },
              {
                title: T("Seller paid", "ሻጩ ተከፍሏል"),
                sub: s === "COMPLETED" ? P.when("2 Dec 2026, 14:06", 23) : "",
                state: s === "COMPLETED" ? "done" : "todo",
              },
            ]),
          )}
          ${card(
            T("Agreed terms", "የተስማሙባቸው ውሎች"),
            `${kv([
              [T("Buyer", "ገዢ"), `${d.buyer} ✓`],
              [T("Seller", "ሻጭ"), `${d.seller} ✓`],
              [T("Delivery", "አቅርቦት"), T("In person", "በአካል")],
              [T("Inspection", "ምርመራ"), T("48 hours", "48 ሰዓት")],
              [T("Fee paid by", "ክፍያውን የሚከፍለው"), T("Seller", "ሻጭ")],
            ])}<p class="xs muted" style="margin-top:var(--space-3)">${T("Terms version 1, accepted by both. Fingerprint", "የውል ስሪት 1፣ በሁለቱም የጸደቀ። አሻራ")} <span class="mono">9f2c…a71e</span></p>`,
          )}
        </div>
        <div class="protoctl">
          <strong>${T("Prototype controls (not part of the product)", "የማሳያ መቆጣጠሪያ (የምርቱ አካል አይደለም)")}</strong>
          <div class="row" style="margin-top:var(--space-2);gap:var(--space-2)">
            ${["PROPOSED", "AGREED", "FUNDED", "INSPECTING", "COMPLETED", "DISPUTED"].map((x) => `<button type="button" class="btn btn-sm" data-act="set-state" data-arg="${x}" aria-pressed="${x === s}">${x}</button>`).join("")}
          </div>
        </div>
      </div>`;
    },
  );

  P.screen(
    "/app/fund",
    "Deals",
    () => T("Pay into escrow", "ወደ ኤስክሮ ክፈል"),
    "app",
    () => `
    <div class="page stack">
      ${back("/app/deal")}
      <h1>${T("Pay into escrow", "ወደ ኤስክሮ ክፈል")}</h1>
      <div class="card">${kv([
        [d.item, etb(d.amount)],
        [T("Escrow fee", "የኤስክሮ ክፍያ"), T("Paid by seller", "በሻጩ የሚከፈል")],
        [T("You pay", "የሚከፍሉት"), etb(d.amount), "total"],
      ])}</div>
      <fieldset class="stack-sm" style="border:0;padding:0;margin:0">
        <legend class="small" style="font-weight:650;margin-bottom:var(--space-2)">${T("Pay with", "የክፍያ መንገድ")}</legend>
        ${[
          ["telebirr", T("Confirm on telebirr with your PIN", "በቴሌብር በፒንዎ ያረጋግጡ")],
          ["CBE Birr", ""],
          ["M-PESA", ""],
          [T("Bank transfer", "የባንክ ዝውውር"), T("Best for large amounts. Can be paid in several parts.", "ለትልቅ መጠን ተመራጭ። በብዙ ክፍል መክፈል ይቻላል።")],
        ]
          .map(
            ([m, hint], i) =>
              `<label class="choice"><input type="radio" name="pm" ${i === 0 ? "checked" : ""} /><div><strong>${m}</strong>${hint ? `<div class="small muted">${hint}</div>` : ""}</div></label>`,
          )
          .join("")}
      </fieldset>
      ${act(`${T("Pay", "ክፈል")} ${etb(d.amount)}`, "fund", "btn-primary btn-block")}
      ${banner("info", T("The deal shows as funded only after the payment provider confirms to us directly. This usually takes a few seconds.", "የክፍያ ተቋሙ በቀጥታ ሲያረጋግጥልን ብቻ ስምምነቱ እንደተከፈለ ይታያል።"), "lock")}
    </div>`,
  );

  P.screen(
    "/app/handover",
    "Deals",
    () => T("Handover code (buyer)", "የርክክብ ኮድ (ገዢ)"),
    "app",
    () => `
    <div class="page stack">
      ${back("/app/deal")}
      <h1>${T("Your handover code", "የርክክብ ኮድዎ")}</h1>
      ${banner("warn", `<strong>${T("Give this code only when you have the item and you are satisfied.", "ዕቃውን ተረክበው ሲረኩ ብቻ ይህን ኮድ ይስጡ።")}</strong><br>${T("The code releases the money to the seller. Never send it by message before you meet.", "ኮዱ ገንዘቡን ለሻጩ ይለቃል። ከመገናኘታችሁ በፊት በመልእክት በጭራሽ አይላኩ።")}`, "alert")}
      <div class="card stack center">
        <div class="codebox" aria-label="${T("Handover code", "የርክክብ ኮድ")}">${[5, 8, 2, 0, 4, 7].map((n) => `<span>${n}</span>`).join("")}</div>
        ${P.qr(`${d.code}-handover`)}
        <p class="small muted">${T("The seller types the code or scans this.", "ሻጩ ኮዱን ይጽፋል ወይም ይህን ስካን ያደርጋል።")}</p>
      </div>
      ${act(T("Get a new code", "አዲስ ኮድ አግኝ"), "noop", "btn-block")}
    </div>`,
  );

  P.screen(
    "/app/handover-seller",
    "Deals",
    () => T("Enter handover code (seller)", "የርክክብ ኮድ አስገባ (ሻጭ)"),
    "app",
    () => `
    <div class="page stack">
      ${back("/app/deal")}
      <h1>${T("Enter the buyer's code", "የገዢውን ኮድ ያስገቡ")}</h1>
      <p class="muted">${T("Ask the buyer for the 6-digit code after they have checked the item.", "ገዢው ዕቃውን ከመረመረ በኋላ ባለ 6 አሃዝ ኮዱን ይጠይቁ።")}</p>
      <div class="card stack">
        <div class="codebox">${[5, 8, 2, 0, 4, 7].map((n) => `<input inputmode="numeric" maxlength="1" value="${n}" aria-label="${T("Digit", "አሃዝ")}" />`).join("")}</div>
        ${act(T("Confirm handover", "ርክክቡን አረጋግጥ"), "code-ok", "btn-primary btn-block")}
        ${act(T("Scan QR instead", "QR ስካን አድርግ"), "noop", "btn-ghost btn-block")}
      </div>
      <p class="xs muted">${T("Five wrong tries lock the code and alert both of you.", "አምስት የተሳሳቱ ሙከራዎች ኮዱን ይቆልፋሉ።")}</p>
    </div>`,
  );

  P.screen(
    "/app/release",
    "Deals",
    () => T("Confirm release", "መልቀቅን አረጋግጥ"),
    "app",
    () => `
    <div class="page stack">
      ${back("/app/deal")}
      <h1>${T("Release the money?", "ገንዘቡ ይለቀቅ?")}</h1>
      <div class="card">${kv([
        [T("To", "ለ"), d.seller],
        [T("Amount", "መጠን"), etb(d.amount), "total"],
      ])}</div>
      ${banner("danger", `<strong>${T("This cannot be undone.", "ይህ ሊመለስ አይችልም።")}</strong> ${T("After release we cannot get the money back for you.", "ከተለቀቀ በኋላ ገንዘቡን ማስመለስ አንችልም።")}`, "alert")}
      <label class="choice"><input type="checkbox" checked /><div>${T("I have the item and it is as agreed.", "ዕቃውን ተረክቤያለሁ፤ በስምምነቱ መሠረት ነው።")}</div></label>
      ${act(`${icon("lock")} ${T("Confirm with fingerprint", "በጣት አሻራ አረጋግጥ")}`, "release", "btn-primary btn-block")}
      ${btn(T("Not yet", "ገና ነው"), "/app/deal", "btn-block")}
    </div>`,
  );

  P.screen(
    "/app/return",
    "Deals",
    () => T("Return an item", "ዕቃ መመለስ"),
    "app",
    () => `
    <div class="page stack">
      ${back("/app/deal")}
      <h1>${T("Return the item", "ዕቃውን ይመልሱ")}</h1>
      <p class="muted">${T("Your money stays held until the seller confirms the item is back.", "ሻጩ ዕቃው መመለሱን እስኪያረጋግጥ ገንዘብዎ ተይዞ ይቆያል።")}</p>
      ${card(
        T("How a return works", "መመለስ እንዴት ይሰራል"),
        timeline([
          { title: T("You ask for a return and say why", "መመለስ ይጠይቃሉ፣ ምክንያቱን ይገልጻሉ"), state: "current" },
          { title: T("Seller accepts, or answers within 24 hours", "ሻጩ ይቀበላል ወይም በ24 ሰዓት ውስጥ ይመልሳል"), state: "todo" },
          { title: T("You hand the item back and add proof", "ዕቃውን መልሰው ማስረጃ ያክላሉ"), state: "todo" },
          { title: T("Seller confirms. You are refunded in full.", "ሻጩ ያረጋግጣል። ሙሉ ገንዘብዎ ይመለሳል።"), state: "todo" },
        ]),
      )}
      ${field(T("Reason", "ምክንያት"), `<select class="input"><option>${T("Not as described", "እንደተገለጸው አይደለም")}</option><option>${T("Damaged or faulty", "የተበላሸ")}</option><option>${T("Wrong item", "የተሳሳተ ዕቃ")}</option></select>`)}
      ${act(T("Ask for a return", "መመለስ ጠይቅ"), "noop", "btn-primary btn-block")}
    </div>`,
  );

  P.screen(
    "/app/dispute-new",
    "Disputes",
    () => T("Report a problem", "ችግር አሳውቅ"),
    "app",
    () => `
    <div class="page stack">
      ${back("/app/deal")}
      <h1>${T("Report a problem", "ችግር ያሳውቁ")}</h1>
      ${banner("info", T("The money is frozen the moment you submit. Nobody can move it until this is resolved.", "እንዳስገቡ ገንዘቡ ይታገዳል። እስኪፈታ ማንም ማንቀሳቀስ አይችልም።"), "lock")}
      <fieldset class="stack-sm" style="border:0;padding:0;margin:0">
        <legend class="small" style="font-weight:650;margin-bottom:var(--space-2)">${T("What went wrong?", "ምን ችግር ተፈጠረ?")}</legend>
        ${[
          T("Item not as described", "ዕቃው እንደተገለጸው አይደለም"),
          T("Item damaged or not working", "ዕቃው የተበላሸ ወይም የማይሰራ"),
          T("Item not received", "ዕቃው አልደረሰኝም"),
          T("Something else", "ሌላ"),
        ]
          .map((r, i) => `<label class="choice"><input type="radio" name="reason" ${i === 0 ? "checked" : ""} /><strong>${r}</strong></label>`)
          .join("")}
      </fieldset>
      ${field(T("Describe what happened", "የሆነውን ይግለጹ"), `<textarea class="input">${T("The phone is 64 GB, not 128 GB as agreed.", "ስልኩ 64 ጂቢ ነው፣ እንደተስማማነው 128 ጂቢ አይደለም።")}</textarea>`)}
      ${card(
        T("Evidence", "ማስረጃ"),
        `<p class="small muted">${T("Photos, video, documents. Each file is time-stamped and cannot be changed after you submit.", "ፎቶ፣ ቪዲዮ፣ ሰነዶች። እያንዳንዱ ፋይል ጊዜ ይመዘገብበታል፤ ካስገቡ በኋላ ሊቀየር አይችልም።")}</p>
         <div class="row" style="margin-top:var(--space-3)">${chip("plain", "storage-screen.jpg")}${chip("plain", "box-label.jpg")}${act(`${icon("plus")} ${T("Add file", "ፋይል አክል")}`, "noop", "btn-sm")}</div>`,
        "flat",
      )}
      ${act(T("Submit and freeze the money", "አስገባና ገንዘቡን አግድ"), "dispute", "btn-danger btn-block")}
    </div>`,
  );

  P.screen(
    "/app/dispute",
    "Disputes",
    () => T("Dispute: offers and decision", "ክርክር፦ ጥያቄዎችና ውሳኔ"),
    "app",
    () => `
    <div class="page stack">
      ${back("/app/deal")}
      <div class="row between"><h1>${T("Dispute", "ክርክር")}</h1>${chip("danger", T("Money frozen", "ገንዘቡ ታግዷል"))}</div>
      <div class="moneybox">
        <div class="amount">${etb(d.amount)}</div>
        <div class="where">${T("Frozen. Talk it out below first. If you cannot agree, a case handler decides.", "ታግዷል። መጀመሪያ ከታች ተወያዩ። ካልተስማማችሁ ጉዳይ ተመልካች ይወስናል።")}</div>
        <div class="next"><div class="label">${T("Time left to agree", "ለመስማማት የቀረ ጊዜ")}</div><div style="margin-top:var(--space-1)">${T("2 days 4 hours", "2 ቀን 4 ሰዓት")} · ${P.when("2 Dec 2026, 12:00", 23)}</div></div>
      </div>
      ${card(
        T("Offer from the seller", "ከሻጩ የቀረበ ጥያቄ"),
        `<p>${T("Keep the phone. Seller refunds part of the price.", "ስልኩን ያስቀሩ። ሻጩ ከዋጋው ከፊሉን ይመልሳል።")}</p>
         ${kv([
           [T("Refund to buyer", "ለገዢው ተመላሽ"), etb(1200000)],
           [T("Released to seller", "ለሻጩ የሚለቀቅ"), etb(4600000)],
         ])}
         <div class="row" style="margin-top:var(--space-4)">${act(T("Accept offer", "ጥያቄውን ተቀበል"), "accept-offer", "btn-primary grow")}${act(T("Make a different offer", "ሌላ ጥያቄ አቅርብ"), "noop", "grow")}</div>
         <p class="xs muted" style="margin-top:var(--space-3)">${T("If you accept, the split happens automatically. Both of you agreed, so no review is needed.", "ከተቀበሉ ክፍፍሉ በራሱ ይፈጸማል።")}</p>`,
      )}
      ${card(
        T("Evidence on file", "የተመዘገበ ማስረጃ"),
        P.table(
          [T("File", "ፋይል"), T("From", "ከ"), T("Added", "የታከለበት"), T("Fingerprint", "አሻራ")],
          [
            ["storage-screen.jpg", T("Buyer", "ገዢ"), "29 Nov, 15:02", '<span class="mono">4be1…90cd</span>'],
            ["box-label.jpg", T("Buyer", "ገዢ"), "29 Nov, 15:02", '<span class="mono">a07f…12e9</span>'],
            ["listing-chat.pdf", T("Seller", "ሻጭ"), "29 Nov, 17:40", '<span class="mono">c3d0…77ab</span>'],
          ],
        ),
      )}
    </div>`,
  );

  P.screen(
    "/app/account",
    "Account",
    () => T("Account, payout and security", "መለያ፣ ክፍያ መቀበያና ደህንነት"),
    "app",
    () => `
    <div class="page stack">
      <h1>${T("Account", "መለያ")}</h1>
      <div class="card row"><div class="avatar">HT</div><div class="grow"><strong>${d.buyer}</strong><div class="small muted">+251 9•• ••• 412</div></div>${chip("ok", T("ID verified", "ማንነቱ የተረጋገጠ"))}</div>
      ${card(
        T("Where you get paid", "የሚከፈሉበት"),
        `${kv([
          [T("Account", "ሒሳብ"), "CBE ••••4821"],
          [T("Name on account", "በሒሳቡ ላይ ያለ ስም"), `${d.buyer} · ${T("matches your ID", "ከመታወቂያዎ ጋር ይመሳሰላል")}`],
        ])}
         <div style="margin-top:var(--space-3)">${act(T("Change payout account", "የክፍያ ሒሳብ ቀይር"), "noop", "btn-sm")}</div>
         <p class="xs muted" style="margin-top:var(--space-2)">${T("A change needs your fingerprint and starts a waiting period before the new account can receive money.", "ለውጥ የጣት አሻራዎን ይፈልጋል፤ አዲሱ ሒሳብ ገንዘብ ከመቀበሉ በፊት የጥበቃ ጊዜ ይጀምራል።")}</p>`,
      )}
      ${card(
        T("Security", "ደህንነት"),
        kv([
          [T("Money actions confirmed by", "የገንዘብ እርምጃዎች የሚረጋገጡት በ"), T("Fingerprint on this phone", "በዚህ ስልክ የጣት አሻራ")],
          [T("Signed-in devices", "የገቡ መሣሪያዎች"), "2"],
          [T("Telegram linked", "ቴሌግራም ተገናኝቷል"), T("Yes", "አዎ")],
        ]),
      )}
      ${card(
        T("Limits at your level", "በደረጃዎ ያሉ ገደቦች"),
        `<p class="small muted">${T("Example values. Real limits are set after legal review.", "የምሳሌ ዋጋዎች። ትክክለኛ ገደቦች ከሕግ ግምገማ በኋላ ይወሰናሉ።")}</p>${kv([
          [T("Largest single deal", "ትልቁ አንድ ስምምነት"), etb(20000000)],
          [T("Per month", "በወር"), etb(100000000)],
        ])}`,
      )}
    </div>`,
  );
})();
