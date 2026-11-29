/* The agreement: guided terms, plain-language summary, point-by-point acceptance, change requests, the signed record. */
(() => {
  const P = window.P;
  const { T, icon, btn, act, actArg, say, banner, chip, kv, card, field, etb, table, timeline } = P;
  const d = P.deal;

  const back = (href, label) => `<a class="small" href="#${href}">← ${label || T("Back", "ተመለስ")}</a>`;
  const listen = () =>
    say(
      `${icon("bell")} ${T("Listen to the terms", "ውሎቹን ያዳምጡ")}`,
      T("Audio is planned. This button shows where it will be.", "ድምጽ ታቅዷል።"),
      "btn-sm btn-ghost",
    );

  const termsRows = () => {
    const v2 = P.terms.version === 2;
    return [
      [T("Item", "ዕቃ"), d.item],
      [T("Condition", "ሁኔታ"), T("Used, like new", "ያገለገለ፣ እንደ አዲስ")],
      [T("Included", "የተካተቱ"), T("Charger and original box", "ቻርጀርና ዋናው ሳጥን")],
      [T("Price", "ዋጋ"), etb(d.amount)],
      [T("Escrow fee paid by", "የኤስክሮ ክፍያውን የሚከፍለው"), T("Seller", "ሻጭ")],
      [T("Delivery", "አቅርቦት"), T("In person, with handover code", "በአካል፣ በርክክብ ኮድ")],
      [T("Hand over by", "የማስረከቢያ ቀን"), P.when("3 Dec 2026", 24)],
      [T("Time to check", "የምርመራ ጊዜ"), v2 ? T("72 hours", "72 ሰዓት") : T("48 hours", "48 ሰዓት")],
      [T("Return", "መመለስ"), T("Allowed during the checking time if an agreed point fails", "የተስማሙበት ነጥብ ካልተሟላ በምርመራ ጊዜ ውስጥ ይፈቀዳል")],
    ];
  };

  const pointsList = () =>
    `<ol class="small" style="margin:0;padding-left:1.4em">${P.points()
      .map((p) => `<li style="padding:var(--space-1) 0">${p}</li>`)
      .join("")}</ol>`;

  const costRows = () => [
    [T("Price agreed", "የተስማሙበት ዋጋ"), etb(d.amount)],
    [T("Escrow fee (example), seller pays", "የኤስክሮ ክፍያ (ምሳሌ)፣ ሻጭ ይከፍላል"), `− ${etb(d.fee)}`],
    [T("VAT on the fee (example)", "በክፍያው ላይ ተ.እ.ታ (ምሳሌ)"), `− ${etb(d.vat)}`],
    [T("Buyer pays", "ገዢው የሚከፍለው"), etb(d.amount), "total"],
    [T("Seller receives", "ሻጩ የሚቀበለው"), etb(d.sellerGets), "total"],
  ];

  const whatIfTable = () => table([T("If this happens", "ይህ ከሆነ"), T("Then", "ከዚያ")], P.whatIf());

  // Terms builder: four guided steps.
  P.screen(
    "/app/new",
    "Agreement",
    () => T("Terms builder (create a deal)", "የውል አዘጋጅ (ስምምነት ፍጠር)"),
    "app",
    () => {
      const step = P.newStep;
      const tpls = P.templates();
      const names = [T("Type", "ዓይነት"), T("What and price", "ምንና ዋጋ"), T("Delivery and time", "አቅርቦትና ጊዜ"), T("Check and send", "አረጋግጥና ላክ")];
      const s1 = `
        <h2>${T("What kind of deal is this?", "ይህ ምን ዓይነት ስምምነት ነው?")}</h2>
        <p class="small muted">${T("We start you with the right questions and checks for this kind of deal.", "ለዚህ ዓይነት ስምምነት ትክክለኛ ጥያቄዎችና ፍተሻዎችን እናቀርባለን።")}</p>
        <div class="template-grid">${Object.entries(tpls)
          .map(
            ([id, t]) =>
              `<button type="button" data-act="template" data-arg="${id}" aria-pressed="${id === P.terms.template}">${icon(t.icon)}<strong>${t.name}</strong></button>`,
          )
          .join("")}</div>
        <div class="grid c2">
          <label class="choice"><input type="radio" name="side" checked /><div><strong>${T("I am buying", "እኔ ገዢ ነኝ")}</strong></div></label>
          <label class="choice"><input type="radio" name="side" /><div><strong>${T("I am selling", "እኔ ሻጭ ነኝ")}</strong></div></label>
        </div>`;
      const s2 = `
        <h2>${T("What exactly is being sold?", "በትክክል የሚሸጠው ምንድን ነው?")}</h2>
        ${field(T("Item", "ዕቃ"), `<input class="input" value="${d.item}" />`, T("Model, size, colour. Be exact: this is what a case handler reads if there is a problem.", "ሞዴል፣ መጠን፣ ቀለም። በትክክል ይጻፉ።"))}
        <div class="grid c2">
          ${field(T("Condition", "ሁኔታ"), `<select class="input"><option>${T("Used, like new", "ያገለገለ፣ እንደ አዲስ")}</option><option>${T("New, sealed", "አዲስ፣ የታሸገ")}</option><option>${T("Used, visible wear", "ያገለገለ፣ የሚታይ ማለቅ")}</option></select>`)}
          ${field(T("Price in birr", "ዋጋ በብር"), `<input class="input num" inputmode="decimal" value="58,000.00" />`)}
        </div>
        ${field(T("What is included", "የተካተቱ ነገሮች"), `<input class="input" value="${T("Charger and original box", "ቻርጀርና ዋናው ሳጥን")}" />`)}
        <div>
          <div class="small" style="font-weight:650">${T("Points the buyer will check", "ገዢው የሚፈትሻቸው ነጥቦች")}</div>
          <p class="xs muted">${T("Suggested for this kind of deal. The item is acceptable when all of these are true.", "ለዚህ ዓይነት ስምምነት የተጠቆሙ። እነዚህ ሁሉ እውነት ሲሆኑ ዕቃው ተቀባይነት አለው።")}</p>
          <div class="stack-sm" style="margin-top:var(--space-2)">${P.points()
            .map((p) => `<label class="choice"><input type="checkbox" checked /><div>${p}</div></label>`)
            .join("")}</div>
          <div style="margin-top:var(--space-2)">${say(`${icon("plus")} ${T("Add your own point", "የራስዎን ነጥብ ያክሉ")}`, T("Point added", "ነጥቡ ታክሏል"), "btn-sm")}</div>
        </div>`;
      const s3 = `
        <h2>${T("How and when?", "እንዴትና መቼ?")}</h2>
        <label class="choice"><input type="radio" name="del" checked /><div><strong>${T("In person, with a handover code", "በአካል፣ በርክክብ ኮድ")}</strong><div class="small muted">${T("The buyer gives the seller a code when satisfied.", "ገዢው ሲረካ ለሻጩ ኮድ ይሰጣል።")}</div></div></label>
        <label class="choice"><input type="radio" name="del" /><div><strong>${T("Shipped or delivered", "በመላኪያ")}</strong><div class="small muted">${T("The checking time starts when it arrives.", "የምርመራ ጊዜው ሲደርስ ይጀምራል።")}</div></div></label>
        <div class="grid c2">
          ${field(T("Hand over by", "የማስረከቢያ ቀን"), `<input class="input" value="${P.when("3 Dec 2026", 24)}" />`)}
          ${field(T("Time for the buyer to check", "ለገዢው የምርመራ ጊዜ"), `<select class="input"><option>${T("48 hours", "48 ሰዓት")}</option><option>${T("24 hours", "24 ሰዓት")}</option><option>${T("72 hours", "72 ሰዓት")}</option><option>${T("7 days", "7 ቀን")}</option></select>`)}
          ${field(T("Who pays the escrow fee", "የኤስክሮ ክፍያውን ማን ይከፍላል"), `<select class="input"><option>${T("Seller", "ሻጭ")}</option><option>${T("Buyer", "ገዢ")}</option><option>${T("Half each", "እኩል መካፈል")}</option></select>`)}
          ${field(T("If the item fails a point", "ዕቃው አንድ ነጥብ ካላሟላ"), `<select class="input"><option>${T("Buyer may return it for a full refund", "ገዢው መልሶ ሙሉ ገንዘቡን ያገኛል")}</option><option>${T("No returns, dispute only", "መመለስ የለም፣ ክርክር ብቻ")}</option></select>`)}
        </div>`;
      const s4 = `
        <div class="row between"><h2>${T("In plain words", "በግልጽ ቃላት")}</h2>${listen()}</div>
        <p class="plainwords">${P.plainWords()}</p>
        <h2>${T("The money", "ገንዘቡ")}</h2>
        ${kv(costRows())}
        <h2>${T("What happens if", "ምን ይሆናል")}</h2>
        ${whatIfTable()}
        ${field(T("Other party's phone number", "የሌላው ወገን ስልክ ቁጥር"), `<input class="input" inputmode="tel" value="+251 9" />`, T("Or skip this and share a link after creating.", "ወይም ከፈጠሩ በኋላ ሊንክ ያጋሩ።"))}
        ${banner("info", T("Nothing is paid yet. The other side must read and confirm these exact terms. If they ask for a change, you both accept the new version before any money moves.", "እስካሁን ምንም አልተከፈለም። ሌላው ወገን እነዚህን ውሎች አንብቦ ማረጋገጥ አለበት።"))}`;
      return `
      <div class="page stack">
        ${back("/app")}
        <h1>${T("Create a deal", "ስምምነት ፍጠር")}</h1>
        <div>
          <ol class="stepper" aria-label="${T("Step", "ደረጃ")} ${step} / 4">${[1, 2, 3, 4].map((n) => `<li class="${n <= step ? "on" : ""}"></li>`).join("")}</ol>
          <div class="small muted" style="margin-top:var(--space-2)">${T("Step", "ደረጃ")} ${step} / 4 · ${names[step - 1]}</div>
        </div>
        <div class="card stack">${[s1, s2, s3, s4][step - 1]}</div>
        <div class="actionbar">
          ${step > 1 ? act(T("Back", "ተመለስ"), "new-back") : ""}
          ${step < 4 ? act(T("Continue", "ቀጥል"), "new-next", "btn-primary grow") : act(T("Send for acceptance", "ለማጽደቅ ላክ"), "create-deal", "btn-primary grow")}
        </div>
      </div>`;
    },
  );

  // The other side reads, confirms each key point, then signs.
  P.screen(
    "/app/review",
    "Agreement",
    () => T("Review and accept the terms", "ውሎቹን ገምግመው ይቀበሉ"),
    "app",
    () => {
      const pts = P.keyPoints();
      const done = P.agree.acks.length;
      const ready = done === pts.length;
      return `
      <div class="page stack">
        <div class="row between"><h1>${T("Review the terms", "ውሎቹን ይገምግሙ")}</h1>${chip("info", `${T("Version", "ስሪት")} ${P.terms.version}`)}</div>
        <p class="muted">${T("Hana T. proposed this deal to you, Demo Electronics. Read it, then confirm each point. Nothing is binding and nothing is paid until you accept.", "ሐና ቲ. ይህን ስምምነት አቅርባልዎታለች። አንብበው እያንዳንዱን ነጥብ ያረጋግጡ። እስኪቀበሉ ምንም አስገዳጅ አይደለም።")}</p>
        <section class="card stack">
          <div class="row between"><h2>${T("In plain words", "በግልጽ ቃላት")}</h2>${listen()}</div>
          <p class="plainwords">${P.plainWords()}</p>
        </section>
        <div class="grid c2">
          ${card(T("All terms", "ሁሉም ውሎች"), kv(termsRows()))}
          <div class="stack">
            ${card(T("Points the buyer will check", "ገዢው የሚፈትሻቸው ነጥቦች"), pointsList())}
            ${card(T("The money", "ገንዘቡ"), kv(costRows()))}
          </div>
        </div>
        ${card(T("What happens if", "ምን ይሆናል"), whatIfTable())}
        <section class="card stack">
          <h2>${T("Confirm each point", "እያንዳንዱን ነጥብ ያረጋግጡ")}</h2>
          ${P.progress(done, pts.length, T("Points confirmed", "የተረጋገጡ ነጥቦች"))}
          ${pts
            .map(([id, title, text]) => {
              const ok = P.agree.acks.includes(id);
              return `<div class="ack ${ok ? "done" : ""}"><div class="body"><h3>${title}</h3><p>${text}</p></div>${
                ok ? chip("ok", T("Confirmed", "ተረጋግጧል")) : actArg(T("I understand", "ገብቶኛል"), "ack", id, "btn-sm")
              }</div>`;
            })
            .join("")}
        </section>
        <div class="actionbar">
          ${btn(T("Ask for a change", "ለውጥ ጠይቅ"), "/app/change")}
          <button type="button" class="btn btn-primary grow" data-act="accept-terms" ${ready ? "" : "disabled"}>${icon("lock")} ${ready ? T("Accept and sign", "ተቀበልና ፈርም") : T("Confirm all points to accept", "ለመቀበል ሁሉንም ነጥቦች ያረጋግጡ")}</button>
        </div>
        <p class="xs muted center">${say(T("Decline this deal", "ይህን ስምምነት አትቀበል"), T("Deal declined. Nothing was paid.", "ስምምነቱ አልተቀበለም።"), "btn-ghost btn-sm")}</p>
      </div>`;
    },
  );

  P.screen(
    "/app/change",
    "Agreement",
    () => T("Ask for a change (compare versions)", "ለውጥ ጠይቅ (ስሪቶችን አወዳድር)"),
    "app",
    () => {
      const sent = P.agree.changeSent;
      const diff = `
        <div class="tablewrap"><table>
          <thead><tr><th>${T("Term", "ውል")}</th><th>${T("Version 1", "ስሪት 1")}</th><th>${T("Version 2", "ስሪት 2")}</th></tr></thead>
          <tbody>
            <tr><td>${T("Price", "ዋጋ")}</td><td>${etb(d.amount)}</td><td>${T("No change", "ለውጥ የለም")}</td></tr>
            <tr><td>${T("Hand over by", "የማስረከቢያ ቀን")}</td><td>3 Dec 2026</td><td>${T("No change", "ለውጥ የለም")}</td></tr>
            <tr><td><strong>${T("Time to check", "የምርመራ ጊዜ")}</strong></td><td class="old">${T("48 hours", "48 ሰዓት")}</td><td class="new">${T("72 hours", "72 ሰዓት")}</td></tr>
            <tr><td>${T("Fee paid by", "ክፍያውን የሚከፍለው")}</td><td>${T("Seller", "ሻጭ")}</td><td>${T("No change", "ለውጥ የለም")}</td></tr>
          </tbody>
        </table></div>`;
      return sent
        ? `
      <div class="page stack">
        ${back("/app/review")}
        <h1>${T("Change requested", "ለውጥ ተጠይቋል")}</h1>
        ${banner("info", `<strong>${T("One term is different in version 2.", "በስሪት 2 አንድ ውል ተለውጧል።")}</strong> ${T("Version 1 is no longer valid. Both of you must accept version 2. No money can be paid until then.", "ስሪት 1 ከእንግዲህ አይሰራም። ሁለታችሁም ስሪት 2ን መቀበል አለባችሁ።")}`)}
        ${card(T("What changed", "የተለወጠው"), diff)}
        ${card(
          T("Who has accepted version 2", "ስሪት 2ን የተቀበለው"),
          kv([
            [`${d.seller} (${T("asked for the change", "ለውጡን የጠየቀ")})`, chip("ok", T("Accepted", "ተቀብሏል"))],
            [d.buyer, chip("info", T("Waiting", "በመጠበቅ ላይ"))],
          ]),
        )}
        ${act(T("Prototype: buyer accepts version 2", "ገዢው ስሪት 2ን ይቀበላል (ማሳያ)"), "change-accepted", "btn-primary btn-block")}
      </div>`
        : `
      <div class="page stack">
        ${back("/app/review")}
        <h1>${T("Ask for a change", "ለውጥ ይጠይቁ")}</h1>
        <p class="muted">${T("Change only what you need. The other side sees exactly what is different and must accept it.", "የሚፈልጉትን ብቻ ይለውጡ። ሌላው ወገን ልዩነቱን በትክክል አይቶ መቀበል አለበት።")}</p>
        <div class="card stack">
          <div class="grid c2">
            ${field(T("Price in birr", "ዋጋ በብር"), `<input class="input num" value="58,000.00" />`)}
            ${field(T("Hand over by", "የማስረከቢያ ቀን"), `<input class="input" value="${P.when("3 Dec 2026", 24)}" />`)}
            ${field(T("Time to check", "የምርመራ ጊዜ"), `<select class="input"><option>${T("72 hours", "72 ሰዓት")}</option><option>${T("48 hours", "48 ሰዓት")}</option></select>`, T("Changed from 48 hours", "ከ48 ሰዓት ተለውጧል"))}
            ${field(T("Who pays the escrow fee", "የኤስክሮ ክፍያውን ማን ይከፍላል"), `<select class="input"><option>${T("Seller", "ሻጭ")}</option><option>${T("Buyer", "ገዢ")}</option></select>`)}
          </div>
          ${field(T("Why (the other side reads this)", "ለምን (ሌላው ወገን ያነበዋል)"), `<textarea class="input">${T("I travel on the 4th, so I would like the buyer to have one more day to check.", "በ4ኛው እጓዛለሁ፤ ስለዚህ ገዢው አንድ ተጨማሪ ቀን ቢኖረው እወዳለሁ።")}</textarea>`)}
        </div>
        ${card(T("Preview of the difference", "የልዩነቱ ቅድመ እይታ"), diff)}
        ${act(T("Send change request", "የለውጥ ጥያቄ ላክ"), "change-send", "btn-primary btn-block")}
      </div>`;
    },
  );

  // The record both sides and staff can rely on.
  P.screen(
    "/app/agreement",
    "Agreement",
    () => T("Agreement record (signed by both)", "የስምምነት መዝገብ (በሁለቱም የተፈረመ)"),
    "app",
    () => {
      const v = P.terms.version;
      const history =
        v === 2
          ? [
              { title: T("Version 1 proposed by Hana T.", "ስሪት 1 በሐና ቲ. ቀርቧል"), sub: P.when("29 Nov 2026, 08:50", 20), state: "done" },
              {
                title: T("Demo Electronics asked to change the time to check", "ዴሞ ኤሌክትሮኒክስ የምርመራ ጊዜው እንዲለወጥ ጠይቋል"),
                sub: P.when("29 Nov 2026, 09:02", 20),
                state: "done",
              },
              { title: T("Version 2 accepted by both", "ስሪት 2 በሁለቱም ጸድቋል"), sub: P.when("29 Nov 2026, 09:12", 20), state: "done" },
            ]
          : [
              { title: T("Version 1 proposed by Hana T.", "ስሪት 1 በሐና ቲ. ቀርቧል"), sub: P.when("29 Nov 2026, 08:50", 20), state: "done" },
              { title: T("Version 1 accepted by Demo Electronics", "ስሪት 1 በዴሞ ኤሌክትሮኒክስ ጸድቋል"), sub: P.when("29 Nov 2026, 09:12", 20), state: "done" },
            ];
      return `
      <div class="page stack">
        ${back("/app/deal", T("Back to the deal", "ወደ ስምምነቱ ተመለስ"))}
        <article class="cert stack">
          <div class="cert-head">
            <div><div class="eyebrow">${T("Agreement record", "የስምምነት መዝገብ")}</div><h1 style="font-size:var(--text-xl);margin-top:var(--space-1)">${d.item}</h1><div class="mono small muted">${d.code} · ${T("version", "ስሪት")} ${v}</div></div>
            ${chip("ok", T("Accepted by both", "በሁለቱም ጸድቋል"))}
          </div>
          <p class="plainwords">${P.plainWords()}</p>
          <h2>${T("Who agreed", "የተስማሙት")}</h2>
          ${table(
            [T("Party", "ወገን"), T("Verified", "ማረጋገጫ"), T("Accepted", "የተቀበለበት"), T("Points confirmed", "የተረጋገጡ ነጥቦች"), T("Signed with", "የተፈረመበት")],
            [
              [`${d.buyer} · ${T("buyer", "ገዢ")}`, T("ID verified", "ማንነቱ የተረጋገጠ"), "29 Nov 2026, 08:50", "6 / 6", T("Fingerprint", "የጣት አሻራ")],
              [`${d.seller} · ${T("seller", "ሻጭ")}`, T("Business verified", "ንግዱ የተረጋገጠ"), "29 Nov 2026, 09:12", "6 / 6", T("Fingerprint", "የጣት አሻራ")],
            ],
          )}
          <div class="grid c2">
            <div><h2>${T("Terms", "ውሎች")}</h2>${kv(termsRows())}</div>
            <div class="stack"><div><h2>${T("Points the buyer will check", "ገዢው የሚፈትሻቸው ነጥቦች")}</h2><div style="margin-top:var(--space-2)">${pointsList()}</div></div><div><h2>${T("The money", "ገንዘቡ")}</h2>${kv(costRows())}</div></div>
          </div>
          <h2>${T("What happens if", "ምን ይሆናል")}</h2>
          ${whatIfTable()}
          <h2>${T("History", "ታሪክ")}</h2>
          ${timeline(history)}
          <div class="row between" style="border-top:1px solid var(--border);padding-top:var(--space-4)">
            <div class="small"><div class="muted">${T("Fingerprint of these terms", "የእነዚህ ውሎች አሻራ")}</div><div class="mono">${v === 2 ? "3ab7…e04c" : "9f2c…a71e"}</div><div class="xs muted" style="margin-top:var(--space-1)">${T("If one word changed, this code would change.", "አንድ ቃል ቢለወጥ ይህ ኮድ ይለወጥ ነበር።")}</div></div>
            ${P.qr(`${d.code}-v${v}`)}
          </div>
        </article>
        <div class="row">${say(T("Download PDF", "PDF አውርድ"), T("Download started", "ማውረድ ተጀምሯል"), "grow")}${listen()}</div>
        ${banner("info", T("Staff see this same record if there is ever a dispute. Decisions are made from these terms, not from chat messages.", "ክርክር ቢፈጠር ሠራተኞች ይህንኑ መዝገብ ያያሉ። ውሳኔዎች የሚሰጡት ከእነዚህ ውሎች ነው።"), "shield")}
      </div>`;
    },
  );
})();
