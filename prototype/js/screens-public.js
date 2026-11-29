/* Public pages, sign-in and hosted checkout. */
(() => {
  const P = window.P;
  const { T, icon, btn, act, banner, chip, kv, card, field, etb } = P;

  P.verifyResult = null;
  P.checkoutPaid = false;

  P.screen(
    "/home",
    "Public",
    () => T("Home", "መነሻ"),
    "public",
    () => `
    <div class="page wide">
      <section class="hero">
        ${chip("ok plain", `${T("Money held by a licensed payment provider", "ገንዘቡ ፈቃድ ባለው የክፍያ ተቋም ይያዛል")}`)}
        <h1 style="margin-top:var(--space-4)">${T("Pay and get paid safely.", "በአስተማማኝ ሁኔታ ይክፈሉ፣ ይከፈሉ።")}</h1>
        <p>${T(
          "The buyer's money is held until the item or work is delivered as agreed. Then the seller is paid. If something goes wrong, the money stays frozen until it is resolved.",
          "ዕቃው ወይም ሥራው በስምምነቱ መሠረት እስኪደርስ የገዢው ገንዘብ ተይዞ ይቆያል። ከዚያ ሻጩ ይከፈላል።",
        )}</p>
        <div class="row" style="margin-top:var(--space-6)">
          ${btn(T("Start a deal", "ስምምነት ጀምር"), "/signin", "btn-primary")}
          ${btn(T("Verify a deal or bot", "ስምምነት ወይም ቦት አረጋግጥ"), "/verify")}
        </div>
      </section>
      <section class="grid c3">
        ${card(`1. ${T("Agree", "ተስማሙ")}`, `<p class="muted small">${T("Buyer and seller agree the item, price and delivery in one clear page.", "ገዢና ሻጭ በዕቃው፣ በዋጋውና በአቅርቦቱ ይስማማሉ።")}</p>`)}
        ${card(`2. ${T("Pay into escrow", "ወደ ኤስክሮ ክፈል")}`, `<p class="muted small">${T("The buyer pays by telebirr, CBE Birr, M-PESA or bank. Neither side can take the money.", "ገዢው ይከፍላል። ማንም ወገን ገንዘቡን መውሰድ አይችልም።")}</p>`)}
        ${card(`3. ${T("Deliver and release", "አስረክብና ልቀቅ")}`, `<p class="muted small">${T("The buyer confirms, or gives a handover code in person. The seller is paid.", "ገዢው ያረጋግጣል ወይም የርክክብ ኮድ ይሰጣል። ሻጩ ይከፈላል።")}</p>`)}
      </section>
      <section class="grid c3" style="margin-top:var(--space-8)">
        ${card(T("For individuals", "ለግለሰቦች"), `<p class="muted small">${T("Buy from Telegram, Facebook or anyone you have not met, without paying first and hoping.", "ከማያውቁት ሰው ያለስጋት ይግዙ።")}</p>`, "flat")}
        ${card(T("For businesses", "ለንግዶች"), `<p class="muted small">${T("Payment links, a checkout button for your shop, milestones for large orders, statements for your accountant.", "የክፍያ ሊንኮች፣ የክፍያ ቁልፍ፣ ደረጃ በደረጃ ክፍያ፣ መግለጫዎች።")}</p>`, "flat")}
        ${card(T("For platforms", "ለመድረኮች"), `<p class="muted small">${T("Add escrow to your marketplace or app with one API, webhooks and a test mode.", "በአንድ API ኤስክሮን ወደ መድረክዎ ያክሉ።")}</p>`, "flat")}
      </section>
      <div style="margin-top:var(--space-8)">
        ${banner("warn", T("We never ask for your PIN, password or codes in chat. A deal is real only if it shows as funded here.", "ፒን፣ የይለፍ ቃል ወይም ኮድ በቻት በጭራሽ አንጠይቅም።"), "alert")}
      </div>
    </div>`,
  );

  P.screen(
    "/verify",
    "Public",
    () => T("Verify a deal or bot", "ስምምነት ወይም ቦት አረጋግጥ"),
    "public",
    () => {
      const real = `
        ${banner("ok", `<strong>${T("Genuine deal", "ትክክለኛ ስምምነት")}</strong><br>${P.deal.code} · ${P.deal.item}`, "check")}
        ${kv([
          [T("Status", "ሁኔታ"), P.dealChip("FUNDED")],
          [T("Amount held", "የተያዘ መጠን"), etb(P.deal.amount)],
          [T("Seller", "ሻጭ"), `${P.deal.seller} · ${T("ID verified", "ማንነቱ የተረጋገጠ")}`],
          [T("Checked", "የተረጋገጠበት"), P.when("29 Nov 2026, 10:42", 20)],
        ])}`;
      const fake = banner(
        "danger",
        `<strong>${T("Not ours", "የእኛ አይደለም")}</strong><br>${T(
          "@example_copy_bot is not our bot. Do not send it money, codes or documents. Our only bot is @your_official_bot.",
          "@example_copy_bot የእኛ ቦት አይደለም። ገንዘብ፣ ኮድ ወይም ሰነድ አይላኩለት።",
        )}`,
        "alert",
      );
      return `
      <div class="page stack">
        <h1>${T("Verify a deal or bot", "ስምምነት ወይም ቦት አረጋግጥ")}</h1>
        <p class="muted">${T("Paste a deal code, a link, or a Telegram bot name. We tell you if it is real.", "የስምምነት ኮድ፣ ሊንክ ወይም የቴሌግራም ቦት ስም ያስገቡ።")}</p>
        <div class="card stack">
          ${field(T("Deal code, link or bot name", "የስምምነት ኮድ፣ ሊንክ ወይም የቦት ስም"), `<input class="input" value="${P.verifyResult === "fake" ? "@example_copy_bot" : P.deal.code}" />`)}
          <div class="row">
            ${act(T("Check", "አረጋግጥ"), "verify-real", "btn-primary")}
            ${act(T("Try a fake bot name", "የሐሰት ቦት ስም ሞክር"), "verify-fake", "btn-ghost")}
          </div>
        </div>
        ${P.verifyResult === "real" ? `<div class="card stack">${real}</div>` : ""}
        ${P.verifyResult === "fake" ? fake : ""}
      </div>`;
    },
  );

  P.screen(
    "/d",
    "Public",
    () => T("Deal preview from a link", "ከሊንክ የተከፈተ ስምምነት"),
    "public",
    () => `
    <div class="page stack">
      <h1>${T("Protected deal", "የተጠበቀ ስምምነት")}</h1>
      ${banner("info", T("You opened a protected deal link. Check the address bar shows our real address before you continue.", "የተጠበቀ የስምምነት ሊንክ ከፍተዋል። ከመቀጠልዎ በፊት አድራሻውን ያረጋግጡ።"), "shield")}
      <div class="moneybox">
        <div class="row between"><span class="muted small">${P.deal.code}</span>${P.dealChip("PROPOSED")}</div>
        <div class="amount" style="margin-top:var(--space-3)">${etb(P.deal.amount)}</div>
        <div class="where">${P.deal.item}</div>
      </div>
      ${card(
        T("What you are agreeing to", "የሚስማሙበት"),
        kv([
          [T("Seller", "ሻጭ"), `${P.deal.seller} · ${T("ID verified", "ማንነቱ የተረጋገጠ")}`],
          [T("Delivery", "አቅርቦት"), T("In person, with handover code", "በአካል፣ በርክክብ ኮድ")],
          [T("Pay by", "የሚከፈልበት ቀን"), P.when("1 Dec 2026", 22)],
          [T("Inspection time", "የምርመራ ጊዜ"), T("48 hours", "48 ሰዓት")],
          [T("Escrow fee", "የኤስክሮ ክፍያ"), T("Paid by seller", "በሻጩ የሚከፈል")],
        ]),
      )}
      ${btn(T("Review and accept", "ገምግምና ተቀበል"), "/signin", "btn-primary btn-block")}
      <p class="small muted center"><a href="#/trust">${T("See this seller's trust page", "የሻጩን የታማኝነት ገጽ ይመልከቱ")}</a></p>
    </div>`,
  );

  P.screen(
    "/trust",
    "Public",
    () => T("Seller trust page", "የሻጭ የታማኝነት ገጽ"),
    "public",
    () => `
    <div class="page stack">
      <div class="card">
        <div class="row">
          <div class="avatar">DE</div>
          <div class="grow">
            <h1 style="font-size:var(--text-xl)">${P.deal.seller}</h1>
            <div class="row" style="margin-top:var(--space-2);gap:var(--space-2)">
              ${chip("ok", T("ID verified", "ማንነቱ የተረጋገጠ"))}
              ${chip("ok", T("Business verified", "ንግዱ የተረጋገጠ"))}
            </div>
          </div>
        </div>
      </div>
      <div class="grid c3">
        ${P.stat(T("Completed deals", "የተጠናቀቁ ስምምነቶች"), "128", T("Only funded, completed deals count", "የተከፈሉና የተጠናቀቁ ብቻ ይቆጠራሉ"))}
        ${P.stat(T("Dispute rate", "የክርክር መጠን"), "0.8%", T("1 dispute in 128 deals", "ከ128 ስምምነቶች 1 ክርክር"))}
        ${P.stat(T("Member since", "አባል ከሆነበት"), "2026", T("Addis Ababa", "አዲስ አበባ"))}
      </div>
      ${banner("info", T("This page is generated by us from real deals. A seller cannot edit these numbers.", "ይህ ገጽ ከእውነተኛ ስምምነቶች በእኛ የተዘጋጀ ነው። ሻጩ ቁጥሮቹን መቀየር አይችልም።"), "shield")}
      ${btn(T("Start a protected deal with this seller", "ከዚህ ሻጭ ጋር የተጠበቀ ስምምነት ጀምር"), "/signin", "btn-primary btn-block")}
    </div>`,
  );

  // Sign-in and onboarding
  P.screen(
    "/signin",
    "Onboarding",
    () => T("Sign in", "ግባ"),
    "bare",
    () => `
    <div class="bare stack">
      <a class="brand" href="#/home"><span class="mark">${icon("shield")}</span>${P.brand}</a>
      <h1>${T("Sign in or create an account", "ይግቡ ወይም መለያ ይፍጠሩ")}</h1>
      ${field(T("Phone number", "ስልክ ቁጥር"), `<input class="input" inputmode="tel" value="+251 9" />`, T("We send a 6-digit code by SMS.", "ባለ 6 አሃዝ ኮድ በኤስኤምኤስ እንልካለን።"))}
      ${btn(T("Continue", "ቀጥል"), "/signin-code", "btn-primary btn-block")}
      <p class="xs muted">${T("By continuing you accept the terms and the privacy notice.", "በመቀጠልዎ ውሎቹንና የግላዊነት ማስታወቂያውን ይቀበላሉ።")}</p>
    </div>`,
  );

  P.screen(
    "/signin-code",
    "Onboarding",
    () => T("Enter SMS code", "የኤስኤምኤስ ኮድ ያስገቡ"),
    "bare",
    () => `
    <div class="bare stack">
      <h1>${T("Enter the code", "ኮዱን ያስገቡ")}</h1>
      <p class="muted">${T("Sent to +251 9•• ••• 412", "ወደ +251 9•• ••• 412 ተልኳል")}</p>
      <div class="codebox" aria-label="${T("6-digit code", "ባለ 6 አሃዝ ኮድ")}">${[4, 1, 9, 0, 2, 7].map((d) => `<span>${d}</span>`).join("")}</div>
      ${btn(T("Continue", "ቀጥል"), "/identity", "btn-primary btn-block")}
      ${banner("info", T("This code only confirms your phone number. It can never release money or change your payout account.", "ይህ ኮድ ስልክ ቁጥርዎን ብቻ ያረጋግጣል። ገንዘብ መልቀቅ አይችልም።"), "lock")}
    </div>`,
  );

  P.screen(
    "/identity",
    "Onboarding",
    () => T("Identity check", "የማንነት ማረጋገጫ"),
    "bare",
    () => `
    <div class="bare stack">
      <h1>${T("Verify your identity", "ማንነትዎን ያረጋግጡ")}</h1>
      <p class="muted">${T("Needed before you can pay or be paid. It takes about a minute with your Fayda ID.", "ለመክፈል ወይም ለመከፈል ያስፈልጋል። በፋይዳ መታወቂያ አንድ ደቂቃ ያህል ይወስዳል።")}</p>
      ${card(
        T("What Fayda will share with us", "ፋይዳ የሚያጋራን"),
        `<ul class="small" style="margin:0;padding-left:1.2em"><li>${T("Full name", "ሙሉ ስም")}</li><li>${T("Date of birth", "የትውልድ ቀን")}</li><li>${T("Photo", "ፎቶ")}</li></ul>
         <p class="xs muted" style="margin-top:var(--space-3)">${T("Used only to confirm who you are and to match your payout account name. Stored encrypted in Ethiopia.", "ማንነትዎን ለማረጋገጥ ብቻ ይውላል። በኢትዮጵያ ውስጥ ተመስጥሮ ይቀመጣል።")}</p>`,
        "flat",
      )}
      ${btn(T("Continue with Fayda", "በፋይዳ ቀጥል"), "/security", "btn-primary btn-block")}
      ${btn(T("Do this later", "በኋላ አደርገዋለሁ"), "/app", "btn-ghost btn-block")}
    </div>`,
  );

  P.screen(
    "/security",
    "Onboarding",
    () => T("Security setup", "የደህንነት ዝግጅት"),
    "bare",
    () => `
    <div class="bare stack">
      <h1>${T("Protect your money actions", "የገንዘብ እርምጃዎችዎን ይጠብቁ")}</h1>
      <p class="muted">${T("You confirm with this each time you release money or change where you are paid.", "ገንዘብ በለቀቁ ወይም የክፍያ መለያ በቀየሩ ቁጥር በዚህ ያረጋግጣሉ።")}</p>
      <label class="choice"><input type="radio" name="sec" checked /><div><strong>${T("Fingerprint or face on this phone", "በዚህ ስልክ የጣት አሻራ ወይም ፊት")}</strong><div class="small muted">${T("Recommended. Works even if someone steals your SIM card.", "የሚመከር። ሲም ካርድዎ ቢሰረቅም ይሰራል።")}</div></div></label>
      <label class="choice"><input type="radio" name="sec" /><div><strong>${T("6-digit PIN", "ባለ 6 አሃዝ ፒን")}</strong><div class="small muted">${T("For phones without fingerprint or face. Lower limits apply.", "የጣት አሻራ ለሌላቸው ስልኮች። ዝቅተኛ ገደቦች ይተገበራሉ።")}</div></div></label>
      ${btn(T("Finish", "ጨርስ"), "/app", "btn-primary btn-block")}
    </div>`,
  );

  // Hosted checkout, as a shopper on a partner shop sees it
  P.screen(
    "/checkout",
    "Hosted checkout",
    () => T("Pay with escrow", "በኤስክሮ ክፈል"),
    "bare",
    () =>
      P.checkoutPaid
        ? `
    <div class="bare stack">
      <h1 style="font-size:var(--text-lg)">Demo Shop</h1>
      ${banner("ok", `<strong>${T("Payment received and held", "ክፍያው ደርሶ ተይዟል")}</strong><br>${T("Demo Shop is told to ship your order. You release the money after it arrives.", "ትዕዛዝዎን እንዲልክ ለሱቁ ተነግሯል። ሲደርስዎ ገንዘቡን ይለቃሉ።")}`, "check")}
      ${kv([
        [T("Order", "ትዕዛዝ"), "#10482"],
        [T("Held", "የተያዘ"), etb(1245000)],
        [T("Releases automatically", "በራሱ የሚለቀቅበት"), P.when("6 Dec 2026", 27)],
      ])}
      ${btn(T("Track this deal", "ስምምነቱን ተከታተል"), "/app/deal", "btn-primary btn-block")}
      ${act(T("Back to checkout (prototype)", "ወደ ክፍያ ተመለስ"), "checkout-reset", "btn-ghost btn-block")}
    </div>`
        : `
    <div class="bare stack">
      <div class="row between"><h1 style="font-size:var(--text-lg)">Demo Shop</h1><span class="xs muted">${T("Protected by", "የተጠበቀው በ")} ${P.brand}</span></div>
      <div class="moneybox">
        <div class="muted small">${T("Order #10482 · 2 items", "ትዕዛዝ #10482 · 2 ዕቃዎች")}</div>
        <div class="amount" style="margin-top:var(--space-2)">${etb(1245000)}</div>
        <div class="next"><div class="label">${T("How this works", "እንዴት ይሰራል")}</div><p class="small" style="margin-top:var(--space-1)">${T("Your money is held, not sent to the shop. You release it when your order arrives, or it releases after 7 days if you report no problem.", "ገንዘብዎ ይያዛል እንጂ ወደ ሱቁ አይላክም። ትዕዛዝዎ ሲደርስ ይለቁታል።")}</p></div>
      </div>
      <fieldset class="stack-sm" style="border:0;padding:0;margin:0">
        <legend class="small" style="font-weight:650;margin-bottom:var(--space-2)">${T("Pay with", "የክፍያ መንገድ")}</legend>
        ${["telebirr", "CBE Birr", "M-PESA", T("Bank transfer", "የባንክ ዝውውር")]
          .map((m, i) => `<label class="choice"><input type="radio" name="pm" ${i === 0 ? "checked" : ""} /><strong>${m}</strong></label>`)
          .join("")}
      </fieldset>
      ${act(`${T("Pay", "ክፈል")} ${etb(1245000)}`, "checkout-pay", "btn-primary btn-block")}
      <p class="xs muted center">${T("You confirm the payment on your provider's own page. We never see your PIN.", "ክፍያውን በአቅራቢዎ ገጽ ላይ ያረጋግጣሉ። ፒንዎን በጭራሽ አናይም።")}</p>
    </div>`,
  );
})();
