/* More customer features: handover checklist, milestones, paying in parts, activity, empty and error states, business templates. */
(() => {
  const P = window.P;
  const { T, icon, btn, act, actArg, say, banner, chip, kv, card, etb, table, timeline } = P;
  const d = P.deal;

  const back = (href, label) => `<a class="small" href="#${href}">← ${label || T("Back", "ተመለስ")}</a>`;

  P.screen(
    "/app/checklist",
    "Deals",
    () => T("Check the item against the agreed points", "ዕቃውን ከተስማሙባቸው ነጥቦች አንጻር ይፈትሹ"),
    "app",
    () => {
      const pts = P.points();
      const marks = pts.map((_p, i) => P.checks[i]);
      const failed = marks.indexOf("fail");
      const allPass = marks.every((m) => m === "pass");
      return `
      <div class="page stack">
        ${back("/app/deal")}
        <h1>${T("Check the item", "ዕቃውን ይፈትሹ")}</h1>
        <p class="muted">${T("These are the points you both agreed. Go through them with the item in your hands.", "እነዚህ ሁለታችሁም የተስማማችሁባቸው ነጥቦች ናቸው። ዕቃውን በእጅዎ ይዘው አንድ በአንድ ይፈትሹ።")}</p>
        <section class="card">
          ${pts
            .map(
              (p, i) => `<div class="checkrow"><div class="grow">${i + 1}. ${p}</div><div class="segmented" role="group" aria-label="${p}">
                <button type="button" data-act="check" data-arg="${i}:pass" aria-pressed="${marks[i] === "pass"}">${T("Yes", "አዎ")}</button>
                <button type="button" data-act="check" data-arg="${i}:fail" aria-pressed="${marks[i] === "fail"}">${T("No", "አይ")}</button>
              </div></div>`,
            )
            .join("")}
        </section>
        ${
          failed >= 0
            ? `${banner("danger", `<strong>${T("This point does not match:", "ይህ ነጥብ አይመሳሰልም፦")}</strong> ${pts[failed]}<br>${T("Do not give your handover code. You can return the item or report a problem tied to this point.", "የርክክብ ኮድዎን አይስጡ። ዕቃውን መመለስ ወይም ከዚህ ነጥብ ጋር የተያያዘ ችግር ማሳወቅ ይችላሉ።")}`, "alert")}
               <div class="row">${actArg(T("Report a problem with this point", "በዚህ ነጥብ ላይ ችግር አሳውቅ"), "dispute-term", failed, "btn-danger grow")}${btn(T("Return item", "ዕቃውን መልስ"), "/app/return", "grow")}</div>`
            : allPass
              ? `${banner("ok", T("Everything matches what you agreed.", "ሁሉም ነገር ከተስማማችሁበት ጋር ይመሳሰላል።"), "check")}${btn(T("Release money now", "ገንዘቡን አሁን ልቀቅ"), "/app/release", "btn-primary btn-block")}`
              : banner("info", T("Answer every point to continue. The money stays held while you check.", "ለመቀጠል ሁሉንም ነጥቦች ይመልሱ። በሚፈትሹበት ጊዜ ገንዘቡ ተይዞ ይቆያል።"))
        }
      </div>`;
    },
  );

  P.screen(
    "/app/milestones",
    "Deals",
    () => T("Milestone deal (paid in stages)", "የደረጃ ስምምነት (በደረጃ የሚከፈል)"),
    "app",
    () => `
    <div class="page stack">
      ${back("/app")}
      <div class="row between"><div><h1 style="font-size:var(--text-xl)">${T("Company website, 3 stages", "የድርጅት ድረ-ገጽ፣ 3 ደረጃዎች")}</h1><div class="small muted mono">ESC-4MST-71LD</div></div>${chip("held", T("Stage 2 in review", "ደረጃ 2 በግምገማ ላይ"))}</div>
      <section class="moneybox">
        <div class="row between"><span class="xs muted" style="font-weight:700;letter-spacing:.06em;text-transform:uppercase">${T("Where is the money?", "ገንዘቡ የት ነው?")}</span>${P.countdown(T("3 days left to review", "ለግምገማ 3 ቀን ቀርቷል"))}</div>
        <div class="amount" style="margin-top:var(--space-2)">${etb(15000000)}</div>
        <div class="where">${T("ETB 45,000.00 paid out · ETB 60,000.00 held for stage 2 · ETB 45,000.00 not yet paid in", "45,000.00 ብር ተከፍሏል · 60,000.00 ብር ለደረጃ 2 ተይዟል · 45,000.00 ብር ገና አልገባም")}</div>
        <div style="margin-top:var(--space-4)">${P.progress(1, 3, T("Stages completed", "የተጠናቀቁ ደረጃዎች"))}</div>
      </section>
      ${card(
        T("Stages", "ደረጃዎች"),
        table(
          [T("Stage", "ደረጃ"), T("What is delivered", "የሚቀርበው"), T("Amount", "መጠን"), T("Status", "ሁኔታ")],
          [
            ["1", T("Design approved in writing", "ዲዛይኑ በጽሑፍ ጸድቋል"), etb(4500000), chip("ok", T("Paid out", "ተከፍሏል"))],
            ["2", T("Working site on a test address", "በሙከራ አድራሻ የሚሰራ ድረ-ገጽ"), etb(6000000), chip("held", T("Delivered, your review", "ቀርቧል፣ የእርስዎ ግምገማ"))],
            ["3", T("Live site and source files handed over", "ቀጥታ ድረ-ገጽና የምንጭ ፋይሎች"), etb(4500000), chip("", T("Not started", "አልተጀመረም"))],
          ],
          [2],
        ),
      )}
      <div class="actionbar">
        ${say(T("Ask for changes", "ማሻሻያ ጠይቅ"), T("Change request sent to the seller", "የማሻሻያ ጥያቄ ለሻጩ ተልኳል"), "grow")}
        ${say(T("Approve stage 2 and release", "ደረጃ 2ን አጽድቅና ልቀቅ"), T("Stage 2 approved. ETB 60,000.00 released.", "ደረጃ 2 ጸድቋል።"), "btn-primary grow")}
      </div>
      <p class="xs muted">${T("Each stage is its own small escrow: paid in, delivered, checked, released. A problem with one stage never unfreezes another.", "እያንዳንዱ ደረጃ የራሱ ትንሽ ኤስክሮ ነው።")}</p>
    </div>`,
  );

  P.screen(
    "/app/fund-parts",
    "Deals",
    () => T("Paying a large deal in parts", "ትልቅ ስምምነትን በክፍል መክፈል"),
    "app",
    () => `
    <div class="page stack">
      ${back("/app")}
      <h1>${T("Pay in parts", "በክፍል ይክፈሉ")}</h1>
      <p class="muted">${T("Wallets limit how much you can send at once, so a large deal can be paid in several payments. The deal starts only when the full amount is held.", "ቦርሳዎች በአንድ ጊዜ የሚላከውን መጠን ስለሚገድቡ ትልቅ ስምምነት በብዙ ክፍያ ሊከፈል ይችላል። ስምምነቱ የሚጀምረው ሙሉ መጠኑ ሲያዝ ብቻ ነው።")}</p>
      <section class="moneybox">
        <div class="row between"><span class="small muted">${T("Used car, Toyota Vitz 2015", "ያገለገለ መኪና፣ ቶዮታ ቪትዝ 2015")}</span>${chip("info", T("Partly paid", "በከፊል ተከፍሏል"))}</div>
        <div class="amount" style="margin-top:var(--space-2)">${etb(80000000)} <small>/ ${etb(120000000)}</small></div>
        <div style="margin-top:var(--space-4)">${P.progress(2, 3, T("Payments received", "የደረሱ ክፍያዎች"))}</div>
        <div class="next"><div class="label">${T("What happens next", "ቀጣይ ደረጃ")}</div><div style="margin-top:var(--space-1)">${T("Pay the remaining ETB 400,000.00", "ቀሪውን 400,000.00 ብር ይክፈሉ")}</div><div class="small muted" style="margin-top:var(--space-1)">${P.countdown(`${T("By", "እስከ")} ${P.when("2 Dec 2026, 18:00", 23)}`)}</div></div>
        <div style="margin-top:var(--space-4)">${say(`${T("Pay", "ክፈል")} ${etb(40000000)}`, T("Payment page would open here", "የክፍያ ገጹ እዚህ ይከፈታል"), "btn-primary btn-block")}</div>
      </section>
      ${card(
        T("Payments so far", "እስካሁን የተከፈሉ"),
        table(
          [T("When", "መቼ"), T("How", "እንዴት"), T("Amount", "መጠን"), T("Status", "ሁኔታ")],
          [
            ["29 Nov, 10:12", T("Bank transfer", "የባንክ ዝውውር"), etb(40000000), chip("ok", T("Held", "ተይዟል"))],
            ["29 Nov, 16:40", T("Bank transfer", "የባንክ ዝውውር"), etb(40000000), chip("ok", T("Held", "ተይዟል"))],
          ],
          [2],
        ),
      )}
      ${banner("info", T("If the full amount is not paid by the deadline, everything you paid is refunded automatically.", "ሙሉ መጠኑ እስከ ቀነ ገደቡ ካልተከፈለ የከፈሉት ሁሉ በራሱ ይመለሳል።"), "lock")}
    </div>`,
  );

  P.screen(
    "/app/activity",
    "Deals",
    () => T("Activity and reminders", "እንቅስቃሴና ማስታወሻዎች"),
    "app",
    () => `
    <div class="page stack">
      <h1>${T("Activity", "እንቅስቃሴ")}</h1>
      ${card(
        T("Coming up", "የሚመጡ"),
        `<div class="alertrow">${icon("clock")}<div class="grow"><strong>${T("Hand over by", "የማስረከቢያ ቀን")} ${P.when("3 Dec 2026", 24)}</strong><div class="muted">${d.item} · ${T("We remind both of you 24 hours and 2 hours before, by SMS and in the app.", "ለሁለታችሁም ከ24 ሰዓትና ከ2 ሰዓት በፊት በኤስኤምኤስና በመተግበሪያው እናስታውሳለን።")}</div></div></div>
         <div class="alertrow">${icon("clock")}<div class="grow"><strong>${T("Review stage 2 within 3 days", "ደረጃ 2ን በ3 ቀን ውስጥ ይገምግሙ")}</strong><div class="muted">${T("Company website, 3 stages", "የድርጅት ድረ-ገጽ፣ 3 ደረጃዎች")}</div></div></div>`,
      )}
      ${card(
        T("What happened", "የሆነው"),
        timeline([
          {
            title: T("You paid ETB 58,000.00 into escrow", "58,000.00 ብር ወደ ኤስክሮ ከፍለዋል"),
            sub: `telebirr · ${P.when("29 Nov 2026, 10:40", 20)}`,
            state: "done",
          },
          { title: T("Demo Electronics accepted the terms", "ዴሞ ኤሌክትሮኒክስ ውሎቹን ተቀብሏል"), sub: P.when("29 Nov 2026, 09:12", 20), state: "done" },
          { title: T("You proposed a deal", "ስምምነት አቅርበዋል"), sub: P.when("29 Nov 2026, 08:50", 20), state: "done" },
          { title: T("New sign-in from this phone", "ከዚህ ስልክ አዲስ መግቢያ"), sub: P.when("29 Nov 2026, 08:41", 20), state: "done" },
        ]),
      )}
    </div>`,
  );

  P.screen(
    "/app/empty",
    "States",
    () => T("Empty state: no deals yet", "ባዶ ሁኔታ፦ እስካሁን ስምምነት የለም"),
    "app",
    () => `
    <div class="page stack">
      <h1>${T("My deals", "ስምምነቶቼ")}</h1>
      <div class="card empty">${icon("shield")}<h2>${T("No deals yet", "እስካሁን ስምምነት የለም")}</h2><p style="margin-top:var(--space-2)">${T("Create your first protected deal, or open a link someone sent you.", "የመጀመሪያ የተጠበቀ ስምምነትዎን ይፍጠሩ ወይም የተላከልዎትን ሊንክ ይክፈቱ።")}</p><div class="row" style="justify-content:center;margin-top:var(--space-4)">${btn(T("Create a deal", "ስምምነት ፍጠር"), "/how-it-works", "btn-primary")}${btn(T("How it works", "እንዴት ይሰራል"), "/how-it-works")}</div></div>
    </div>`,
  );

  P.screen(
    "/app/error",
    "States",
    () => T("Error state: payment did not go through", "የስህተት ሁኔታ፦ ክፍያው አልተሳካም"),
    "app",
    () => `
    <div class="page stack">
      ${back("/app/deal")}
      <h1>${T("Payment did not go through", "ክፍያው አልተሳካም")}</h1>
      ${banner("danger", `<strong>${T("No money was taken.", "ምንም ገንዘብ አልተወሰደም።")}</strong> ${T("telebirr told us the payment was not completed. The deal is still waiting for payment.", "ቴሌብር ክፍያው እንዳልተጠናቀቀ ነግሮናል። ስምምነቱ አሁንም ክፍያ እየጠበቀ ነው።")}`, "alert")}
      ${card(
        T("What you can do", "ማድረግ የሚችሉት"),
        `<ul class="small" style="margin:0;padding-left:1.2em"><li>${T("Check your balance and daily limit, then try again.", "ቀሪ ሂሳብዎንና ዕለታዊ ገደብዎን አረጋግጠው እንደገና ይሞክሩ።")}</li><li>${T("Use another method, or pay a large amount in parts by bank transfer.", "ሌላ መንገድ ይጠቀሙ ወይም ትልቅ መጠንን በባንክ ዝውውር በክፍል ይክፈሉ።")}</li><li>${T("If money left your account but the deal is not funded, it is returned automatically. You do not need to do anything.", "ገንዘብ ከሒሳብዎ ወጥቶ ስምምነቱ ካልተከፈለ በራሱ ይመለሳል።")}</li></ul>`,
      )}
      <div class="row">${btn(T("Try again", "እንደገና ሞክር"), "/app/fund", "btn-primary grow")}${btn(T("Pay in parts", "በክፍል ክፈል"), "/app/fund-parts", "grow")}</div>
      <p class="xs muted">${T("Reference for support", "ለድጋፍ ማጣቀሻ")}: <span class="mono">PAY-20261129-7Q2M</span></p>
    </div>`,
  );

  P.screen(
    "/biz/templates",
    "Business",
    () => T("Saved terms templates", "የተቀመጡ የውል አብነቶች"),
    "biz",
    () => `
    <div class="page wide stack">
      <div class="row between"><h1>${T("Terms templates", "የውል አብነቶች")}</h1>${say(`${icon("plus")} ${T("New template", "አዲስ አብነት")}`, T("Template editor would open here", "የአብነት አርታዒ እዚህ ይከፈታል"), "btn-primary btn-sm")}</div>
      <p class="muted">${T("Save the terms you use often. Every deal and payment link you create starts from them, so buyers always see the same clear rules.", "ብዙ ጊዜ የሚጠቀሙባቸውን ውሎች ያስቀምጡ። የሚፈጥሩት እያንዳንዱ ስምምነትና የክፍያ ሊንክ ከእነሱ ይጀምራል።")}</p>
      <div class="grid main-side">
        ${card(
          T("Your templates", "አብነቶችዎ"),
          table(
            [T("Name", "ስም"), T("Time to check", "የምርመራ ጊዜ"), T("Points", "ነጥቦች"), T("Used", "ጥቅም ላይ የዋለ")],
            [
              [T("Phones, sealed", "ስልኮች፣ የታሸጉ"), T("48 hours", "48 ሰዓት"), "4", "212"],
              [T("Phones, used", "ስልኮች፣ ያገለገሉ"), T("72 hours", "72 ሰዓት"), "6", "88"],
              [T("Repair deposit", "የጥገና ቅድመ ክፍያ"), T("24 hours", "24 ሰዓት"), "2", "63"],
            ],
            [2, 3],
          ),
        )}
        <section class="card stack">
          <h2>${T("Phones, sealed", "ስልኮች፣ የታሸጉ")}</h2>
          ${kv([
            [T("Delivery", "አቅርቦት"), T("In person or courier", "በአካል ወይም በመላኪያ")],
            [T("Fee paid by", "ክፍያውን የሚከፍለው"), T("Seller", "ሻጭ")],
            [T("Return", "መመለስ"), T("Full refund if a point fails", "ነጥብ ካልተሟላ ሙሉ ተመላሽ")],
          ])}
          <div><div class="small" style="font-weight:650">${T("Points the buyer checks", "ገዢው የሚፈትሻቸው ነጥቦች")}</div><ol class="small" style="margin:var(--space-2) 0 0;padding-left:1.4em">${P.templates()
            .phone.points.map((p) => `<li>${p}</li>`)
            .join("")}</ol></div>
          ${act(T("Use for a new deal", "ለአዲስ ስምምነት ተጠቀም"), "use-template", "btn-block")}
        </section>
      </div>
    </div>`,
  );
})();
