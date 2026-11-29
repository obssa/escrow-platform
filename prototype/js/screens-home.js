/* Home page, the introduction to escrow, and the public safeguarding statement. */
(() => {
  const P = window.P;
  const { T, icon, btn, banner, kv, card, etb, table, stat, timeline } = P;

  const flow = () => `
    <div class="flow" aria-label="${T("How the money moves", "ገንዘቡ እንዴት ይንቀሳቀሳል")}">
      <div class="node">${T("Buyer pays", "ገዢው ይከፍላል")}</div><div class="arrow">${icon("arrow")}</div>
      <div class="node hold">${T("Held safely", "በጥንቃቄ ይያዛል")}</div><div class="arrow">${icon("arrow")}</div>
      <div class="node">${T("Seller is paid", "ሻጩ ይከፈላል")}</div>
    </div>`;

  P.screen(
    "/home",
    "Public",
    () => T("Home", "መነሻ"),
    "public",
    () => `
    <section class="hero-band"><div class="inner">
      <div>
        <div class="eyebrow">${T("Escrow for Ethiopia", "ኤስክሮ ለኢትዮጵያ")}</div>
        <h1 style="margin-top:var(--space-3)">${T("Pay and get paid safely.", "በአስተማማኝ ሁኔታ ይክፈሉ፣ ይከፈሉ።")}</h1>
        <p class="lead">${T(
          "The buyer's money is held until the item or work is delivered as agreed. Then the seller is paid. If something goes wrong, the money stays frozen until it is resolved.",
          "ዕቃው ወይም ሥራው በስምምነቱ መሠረት እስኪደርስ የገዢው ገንዘብ ተይዞ ይቆያል። ከዚያ ሻጩ ይከፈላል። ችግር ከተፈጠረ እስኪፈታ ገንዘቡ ታግዶ ይቆያል።",
        )}</p>
        <div class="row" style="margin-top:var(--space-6)">
          ${btn(T("Start a deal", "ስምምነት ጀምር"), "/signin", "btn-accent")}
          ${btn(T("See how it works", "እንዴት እንደሚሰራ ይመልከቱ"), "/how-it-works", "btn-onnav")}
        </div>
        <div class="trustrow">
          <span>${icon("shield")} ${T("Held by a licensed payment provider", "ፈቃድ ባለው የክፍያ ተቋም ይያዛል")}</span>
          <span>${icon("check")} ${T("Both sides agree the terms first", "ሁለቱም ወገኖች መጀመሪያ በውሎቹ ይስማማሉ")}</span>
          <span>${icon("lock")} ${T("Identity verified with Fayda", "ማንነት በፋይዳ ይረጋገጣል")}</span>
        </div>
      </div>
      <div class="mock" aria-label="${T("Example deal", "የስምምነት ምሳሌ")}">
        <div class="row between"><span class="xs muted" style="font-weight:700;letter-spacing:.06em;text-transform:uppercase">${T("Where is the money?", "ገንዘቡ የት ነው?")}</span>${P.dealChip("FUNDED")}</div>
        <div style="font-size:var(--text-2xl);font-weight:750;margin-top:var(--space-2)" class="num">${etb(P.deal.amount)}</div>
        <div style="font-weight:600;margin-top:var(--space-1)">${P.deal.item}</div>
        <div style="margin-top:var(--space-4)">${timeline([
          { title: T("Terms agreed by both sides", "ውሎቹ በሁለቱም ወገን ጸድቀዋል"), state: "done" },
          { title: T("Buyer paid into escrow", "ገዢው ወደ ኤስክሮ ከፍሏል"), state: "done" },
          { title: T("Item handed over", "ዕቃው ተረክቧል"), state: "current" },
          { title: T("Seller paid", "ሻጩ ተከፍሏል"), state: "todo" },
        ])}</div>
      </div>
    </div></section>

    <section class="section">
      <div class="eyebrow">${T("How it works", "እንዴት ይሰራል")}</div>
      <h2>${T("Three steps. No one pays first and hopes.", "ሦስት ደረጃዎች። ማንም አስቀድሞ ከፍሎ ተስፋ አያደርግም።")}</h2>
      <div class="grid c3">
        <section class="card"><div class="stepnum">1</div><h3>${T("Agree in clear words", "በግልጽ ቃላት ተስማሙ")}</h3><p class="muted small" style="margin-top:var(--space-2)">${T("A guided form turns the deal into plain terms: what, how much, by when, and what happens if something goes wrong. Both sides confirm each point.", "የተመራ ቅጽ ስምምነቱን ወደ ግልጽ ውሎች ይቀይረዋል። ሁለቱም ወገኖች እያንዳንዱን ነጥብ ያረጋግጣሉ።")}</p></section>
        <section class="card"><div class="stepnum">2</div><h3>${T("Pay into escrow", "ወደ ኤስክሮ ክፈል")}</h3><p class="muted small" style="margin-top:var(--space-2)">${T("The buyer pays by telebirr, CBE Birr, M-PESA or bank. The money is held. Neither side can take it.", "ገዢው በቴሌብር፣ በሲቢኢ ብር፣ በኤም-ፔሳ ወይም በባንክ ይከፍላል። ገንዘቡ ይያዛል።")}</p></section>
        <section class="card"><div class="stepnum">3</div><h3>${T("Deliver, check, release", "አስረክብ፣ መርምር፣ ልቀቅ")}</h3><p class="muted small" style="margin-top:var(--space-2)">${T("The buyer checks the item against the agreed points and releases the money, in person with a handover code or from the app.", "ገዢው ዕቃውን ከተስማሙበት ነጥቦች አንጻር መርምሮ ገንዘቡን ይለቃል።")}</p></section>
      </div>
    </section>

    <section class="section">
      <div class="eyebrow">${T("Who it is for", "ለማን ነው")}</div>
      <h2>${T("One system for people, businesses and platforms", "ለግለሰቦች፣ ለንግዶችና ለመድረኮች አንድ ሥርዓት")}</h2>
      <div class="grid c3">
        ${card(T("Individuals", "ግለሰቦች"), `<p class="muted small">${T("Buy from Telegram, Facebook or someone you have never met. Sell without fear of fake payment screenshots.", "ከማያውቁት ሰው ያለስጋት ይግዙ። የሐሰት የክፍያ ስክሪንሾት ሳይፈሩ ይሽጡ።")}</p>`)}
        ${card(T("Businesses", "ንግዶች"), `<p class="muted small">${T("Payment links, a checkout button for your shop, saved terms, milestone payments for large orders, statements for your accountant.", "የክፍያ ሊንኮች፣ የክፍያ ቁልፍ፣ የተቀመጡ ውሎች፣ ደረጃ በደረጃ ክፍያ፣ መግለጫዎች።")}</p><div style="margin-top:var(--space-3)">${btn(T("Business tools", "የንግድ መሣሪያዎች"), "/biz", "btn-sm")}</div>`)}
        ${card(T("Platforms and developers", "መድረኮችና ገንቢዎች"), `<p class="muted small">${T("Add escrow to a marketplace or app with one API, signed webhooks and a full test mode.", "በአንድ API፣ በተፈረሙ ዌብሁኮችና በሙሉ የሙከራ ሁነታ ኤስክሮን ያክሉ።")}</p><div style="margin-top:var(--space-3)">${btn(T("Developer tools", "የገንቢ መሣሪያዎች"), "/biz/dev", "btn-sm")}</div>`)}
      </div>
    </section>

    <section class="section">
      <div class="grid c2">
        <div>
          <div class="eyebrow">${T("What it costs", "ምን ያህል ያስከፍላል")}</div>
          <h2 style="font-size:var(--text-xl);margin:var(--space-1) 0 var(--space-4)">${T("You see every birr before you agree", "ከመስማማትዎ በፊት እያንዳንዱን ብር ያያሉ")}</h2>
          <div class="card">${kv([
            [T("Price agreed", "የተስማሙበት ዋጋ"), etb(P.deal.amount)],
            [T("Escrow fee (example)", "የኤስክሮ ክፍያ (ምሳሌ)"), etb(P.deal.fee)],
            [T("VAT on the fee (example)", "በክፍያው ላይ ተ.እ.ታ (ምሳሌ)"), etb(P.deal.vat)],
            [T("Buyer pays", "ገዢው የሚከፍለው"), etb(P.deal.amount), "total"],
            [T("Seller receives", "ሻጩ የሚቀበለው"), etb(P.deal.sellerGets), "total"],
          ])}<p class="xs muted" style="margin-top:var(--space-3)">${T("Example only. You choose who pays the fee: buyer, seller or half each.", "ምሳሌ ብቻ። ክፍያውን ማን እንደሚከፍል እርስዎ ይመርጣሉ።")}</p></div>
        </div>
        <div>
          <div class="eyebrow">${T("Common questions", "ተደጋጋሚ ጥያቄዎች")}</div>
          <h2 style="font-size:var(--text-xl);margin:var(--space-1) 0 var(--space-4)">${T("Before you commit", "ከመወሰንዎ በፊት")}</h2>
          <details class="faq"><summary>${T("Who holds the money?", "ገንዘቡን ማን ይይዛል?")}</summary><p>${T("A licensed payment provider holds it. We keep the record of who it belongs to and publish a daily statement showing it is fully covered.", "ፈቃድ ያለው የክፍያ ተቋም ይይዘዋል። ሙሉ በሙሉ መሸፈኑን የሚያሳይ ዕለታዊ መግለጫ እናወጣለን።")} <a href="#/safeguarding">${T("See the statement", "መግለጫውን ይመልከቱ")}</a></p></details>
          <details class="faq"><summary>${T("What if the seller never delivers?", "ሻጩ ካላስረከበስ?")}</summary><p>${T("You cancel after the deadline and get a full refund. This is written in the terms both of you accept.", "ከቀነ ገደቡ በኋላ ሰርዘው ሙሉ ገንዘብዎን ያገኛሉ።")}</p></details>
          <details class="faq"><summary>${T("What if the buyer never confirms?", "ገዢው ካላረጋገጠስ?")}</summary><p>${T("The money is released to the seller automatically when the checking time ends, unless the buyer reports a problem.", "ገዢው ችግር ካላሳወቀ የምርመራ ጊዜው ሲያልቅ ገንዘቡ በራሱ ለሻጩ ይለቀቃል።")}</p></details>
          <details class="faq"><summary>${T("How do I know a deal or bot is real?", "ስምምነት ወይም ቦት እውነተኛ መሆኑን እንዴት አውቃለሁ?")}</summary><p><a href="#/verify">${T("Check it on the verify page", "በማረጋገጫ ገጹ ላይ ይፈትሹ")}</a>. ${T("We never ask for your PIN or codes in chat.", "ፒን ወይም ኮድ በቻት በጭራሽ አንጠይቅም።")}</p></details>
        </div>
      </div>
    </section>
    <footer class="footer">${P.brand} · ${T("Design prototype with sample data", "ከናሙና መረጃ ጋር የዲዛይን ማሳያ")} · <a href="#/safeguarding">${T("Safeguarding statement", "የጥበቃ መግለጫ")}</a> · <a href="#/verify">${T("Verify", "አረጋግጥ")}</a></footer>`,
  );

  P.screen(
    "/how-it-works",
    "Agreement",
    () => T("How escrow works (before your first deal)", "ኤስክሮ እንዴት ይሰራል (ከመጀመሪያ ስምምነትዎ በፊት)"),
    "bare",
    () => `
    <div class="bare stack">
      <h1>${T("Before your first deal", "ከመጀመሪያ ስምምነትዎ በፊት")}</h1>
      <p class="muted">${T("One minute. Four things to understand before you agree to anything.", "አንድ ደቂቃ። ከመስማማትዎ በፊት መረዳት ያለብዎት አራት ነገሮች።")}</p>
      <section class="card stack-sm"><div class="stepnum">1</div><h2>${T("The money waits in the middle", "ገንዘቡ በመሃል ይጠብቃል")}</h2>${flow()}<p class="small muted">${T("The buyer pays first, but the seller cannot touch the money yet. The buyer cannot take it back alone either.", "ገዢው መጀመሪያ ይከፍላል፤ ሻጩ ግን ገንዘቡን ገና መንካት አይችልም። ገዢውም ብቻውን መመለስ አይችልም።")}</p></section>
      <section class="card stack-sm"><div class="stepnum">2</div><h2>${T("You agree the terms first", "መጀመሪያ በውሎቹ ይስማማሉ")}</h2><p class="small muted">${T("What is sold, the price, the deadline, how long the buyer has to check, and what happens if something goes wrong. Nothing is paid until both of you accept the same terms.", "የሚሸጠው፣ ዋጋው፣ ቀነ ገደቡ፣ የምርመራ ጊዜውና ችግር ቢፈጠር የሚሆነው። ሁለታችሁም አንድ ዓይነት ውል እስክትቀበሉ ምንም አይከፈልም።")}</p></section>
      <section class="card stack-sm"><div class="stepnum">3</div><h2>${T("The money moves only for clear reasons", "ገንዘቡ የሚንቀሳቀሰው በግልጽ ምክንያት ብቻ ነው")}</h2><p class="small muted">${T("The buyer confirms, the handover code is used, the checking time ends with no problem reported, both of you cancel, or a case handler decides a dispute.", "ገዢው ሲያረጋግጥ፣ የርክክብ ኮዱ ሲጠቀም፣ የምርመራ ጊዜው ያለችግር ሲያልቅ፣ ሁለታችሁም ስትሰርዙ ወይም ጉዳይ ተመልካች ሲወስን።")}</p></section>
      <section class="card stack-sm"><div class="stepnum">4</div><h2>${T("You see the cost before you commit", "ከመወሰንዎ በፊት ወጪውን ያያሉ")}</h2><p class="small muted">${T("The fee, who pays it, and exactly what the seller receives are shown before anyone accepts.", "ክፍያው፣ ማን እንደሚከፍለውና ሻጩ በትክክል የሚቀበለው ማንም ከመቀበሉ በፊት ይታያል።")}</p></section>
      ${banner("warn", T("We never ask for your PIN, password or codes in chat. A deal is funded only when this app says Money held.", "ፒን፣ የይለፍ ቃል ወይም ኮድ በቻት በጭራሽ አንጠይቅም። መተግበሪያው ገንዘቡ ተይዟል ሲል ብቻ ስምምነቱ ተከፍሏል።"), "alert")}
      ${P.actArg(T("I understand, continue", "ገብቶኛል፣ ቀጥል"), "seen-how", "", "btn-primary btn-block")}
    </div>`,
  );

  P.screen(
    "/safeguarding",
    "Public",
    () => T("Safeguarding statement", "የጥበቃ መግለጫ"),
    "public",
    () => `
    <div class="page stack">
      <h1>${T("Safeguarding statement", "የጥበቃ መግለጫ")}</h1>
      <p class="muted">${T("Every day we compare what we owe customers with what the payment provider says it holds for us, and publish the result here.", "በየቀኑ ለደንበኞች የሚገባንን ገንዘብ የክፍያ ተቋሙ ከያዘልን ጋር አነጻጽረን ውጤቱን እዚህ እናወጣለን።")}</p>
      ${banner("ok", `<strong>${T("Customer money is fully covered", "የደንበኞች ገንዘብ ሙሉ በሙሉ ተሸፍኗል")}</strong><br>${T("Statement for", "መግለጫ ለ")} ${P.when("28 Nov 2026", 19)}`, "shield")}
      <div class="grid c3">
        ${stat(T("Owed to customers", "ለደንበኞች የሚገባ"), etb(412800000), T("Held, payable and in transit", "የተያዘ፣ የሚከፈልና በመንገድ ላይ ያለ"))}
        ${stat(T("Held at the provider", "በአቅራቢው የተያዘ"), etb(415276800), T("From the provider's own report", "ከአቅራቢው ሪፖርት"))}
        ${stat(T("Coverage", "ሽፋን"), "100.6%", T("Never below 100%", "ከ100% በታች አይወርድም"))}
      </div>
      ${card(
        T("Last 7 days", "ያለፉት 7 ቀናት"),
        table(
          [T("Date", "ቀን"), T("Owed", "የሚገባ"), T("Held", "የተያዘ"), T("Coverage", "ሽፋን")],
          [
            ["28 Nov", etb(412800000), etb(415276800), "100.6%"],
            ["27 Nov", etb(398450000), etb(400840700), "100.6%"],
            ["26 Nov", etb(405120000), etb(407955840), "100.7%"],
            ["25 Nov", etb(391300000), etb(393647800), "100.6%"],
          ],
          [1, 2, 3],
        ),
      )}
      <p class="xs muted">${T("Sample figures in this prototype. In the live product these numbers will come from the daily reconciliation.", "በዚህ ማሳያ ውስጥ ያሉት የናሙና ቁጥሮች ናቸው።")}</p>
    </div>`,
  );
})();
