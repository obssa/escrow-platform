/* Business dashboard: deals, payment links, checkout button, developers, team, statements. */
(() => {
  const P = window.P;
  const { T, icon, btn, act, banner, chip, kv, card, field, etb, table, stat } = P;

  const dealsRows = () => [
    ["ESC-7K4M-29QX", P.deal.item, "Hana T.", etb(5800000), P.dealChip(P.state)],
    ["ESC-2QPL-88AD", T("Office chairs x 12", "የቢሮ ወንበሮች x 12"), "Sample Trading PLC", etb(9600000), P.dealChip("INSPECTING")],
    ["ESC-9XTR-41MM", T("Samsung A55", "ሳምሰንግ A55"), "Meron G.", etb(3650000), P.dealChip("COMPLETED")],
    ["ESC-5HHB-07KV", T("Laptop stand x 40", "የላፕቶፕ ማስቀመጫ x 40"), "Sample Stationery", etb(2200000), P.dealChip("AGREED")],
    ["ESC-1DWE-63ZN", T("Router, dual band", "ራውተር"), "Yonas B.", etb(480000), P.dealChip("DISPUTED")],
  ];

  P.screen(
    "/biz",
    "Business",
    () => T("Business dashboard", "የንግድ ዳሽቦርድ"),
    "biz",
    () => `
    <div class="page wide stack">
      <div class="row between"><h1>${T("Dashboard", "ዳሽቦርድ")}</h1><div class="row">${chip("info plain", T("Live mode", "ቀጥታ ሁነታ"))}${btn(`${icon("plus")} ${T("New deal", "አዲስ ስምምነት")}`, "/app/new", "btn-primary btn-sm")}</div></div>
      <div class="grid c4">
        ${stat(T("Held for you now", "አሁን የተያዘልዎ"), etb(15400000), T("3 deals", "3 ስምምነቶች"))}
        ${stat(T("Paid out this month", "በዚህ ወር የተከፈለ"), etb(84250000), T("41 deals", "41 ስምምነቶች"))}
        ${stat(T("Waiting for payment", "ክፍያ በመጠበቅ ላይ"), etb(2200000), T("1 deal", "1 ስምምነት"))}
        ${stat(T("Dispute rate", "የክርክር መጠን"), "0.8%", T("Last 90 days", "ባለፉት 90 ቀናት"))}
      </div>
      ${card(
        T("Paid out per week, thousand birr", "በሳምንት የተከፈለ፣ በሺህ ብር"),
        P.bars(
          [
            ["W43", 96],
            ["W44", 128],
            ["W45", 150],
            ["W46", 190],
            ["W47", 236],
            ["W48", 266],
          ],
          T("Paid out per week", "በሳምንት የተከፈለ"),
        ),
      )}
      ${card(T("Recent deals", "የቅርብ ጊዜ ስምምነቶች"), table([T("Code", "ኮድ"), T("Item", "ዕቃ"), T("Buyer", "ገዢ"), T("Amount", "መጠን"), T("Status", "ሁኔታ")], dealsRows().slice(0, 4), [3]))}
      <div class="grid c3">
        ${card(T("Payment links", "የክፍያ ሊንኮች"), `<p class="small muted">${T("Sell anywhere with a link or QR code.", "በሊንክ ወይም በQR ኮድ የትም ይሽጡ።")}</p><div style="margin-top:var(--space-3)">${btn(T("Create a link", "ሊንክ ፍጠር"), "/biz/links", "btn-sm")}</div>`, "flat")}
        ${card(T("Checkout button", "የክፍያ ቁልፍ"), `<p class="small muted">${T("Add Pay with escrow to your shop.", "በኤስክሮ ክፈል የሚለውን ወደ ሱቅዎ ያክሉ።")}</p><div style="margin-top:var(--space-3)">${btn(T("Set up", "አዘጋጅ"), "/biz/checkout", "btn-sm")}</div>`, "flat")}
        ${card(T("Statements", "መግለጫዎች"), `<p class="small muted">${T("Export for your accountant.", "ለሒሳብ ባለሙያዎ ይላኩ።")}</p><div style="margin-top:var(--space-3)">${btn(T("Export", "ላክ"), "/biz/statements", "btn-sm")}</div>`, "flat")}
      </div>
    </div>`,
  );

  P.screen(
    "/biz/deals",
    "Business",
    () => T("Deals table", "የስምምነቶች ሰንጠረዥ"),
    "biz",
    () => `
    <div class="page wide stack">
      <h1>${T("Deals", "ስምምነቶች")}</h1>
      <div class="card stack">
        <div class="row">
          <input class="input grow" placeholder="${T("Search code, item or buyer", "ኮድ፣ ዕቃ ወይም ገዢ ፈልግ")}" />
          <select class="input" style="width:auto"><option>${T("All statuses", "ሁሉም ሁኔታዎች")}</option><option>${T("Money held", "ገንዘቡ ተይዟል")}</option><option>${T("Disputed", "በክርክር ላይ")}</option></select>
          ${act(T("Export CSV", "CSV ላክ"), "noop")}
        </div>
        ${table(
          [T("Code", "ኮድ"), T("Item", "ዕቃ"), T("Buyer", "ገዢ"), T("Amount", "መጠን"), T("Status", "ሁኔታ")],
          dealsRows().map((r) => [`<a href="#/app/deal" class="mono">${r[0]}</a>`, ...r.slice(1)]),
          [3],
        )}
      </div>
    </div>`,
  );

  P.screen(
    "/biz/links",
    "Business",
    () => T("Payment links", "የክፍያ ሊንኮች"),
    "biz",
    () => `
    <div class="page wide stack">
      <h1>${T("Payment links", "የክፍያ ሊንኮች")}</h1>
      <div class="grid main-side">
        ${card(
          T("Your links", "ሊንኮችዎ"),
          table(
            [T("Name", "ስም"), T("Price", "ዋጋ"), T("Paid", "የተከፈለ"), T("Link", "ሊንክ")],
            [
              [T("Samsung A55, sealed", "ሳምሰንግ A55"), etb(3650000), "14", '<span class="mono">escrow.example/l/a55</span>'],
              [T("Phone repair deposit", "የስልክ ጥገና ቅድመ ክፍያ"), etb(150000), "63", '<span class="mono">escrow.example/l/repair</span>'],
              [T("Any amount", "ማንኛውም መጠን"), T("Buyer enters", "ገዢው ያስገባል"), "9", '<span class="mono">escrow.example/l/pay-demo</span>'],
            ],
            [1, 2],
          ),
        )}
        <section class="card stack">
          <h2>${T("New link", "አዲስ ሊንክ")}</h2>
          ${field(T("What you are selling", "የሚሸጡት"), `<input class="input" value="${T("Samsung A55, sealed", "ሳምሰንግ A55")}" />`)}
          ${field(T("Price in birr", "ዋጋ በብር"), `<input class="input num" value="36,500.00" />`)}
          ${field(T("Inspection time", "የምርመራ ጊዜ"), `<select class="input"><option>${T("48 hours", "48 ሰዓት")}</option><option>${T("7 days", "7 ቀን")}</option></select>`)}
          ${act(T("Create link and QR", "ሊንክና QR ፍጠር"), "noop", "btn-primary btn-block")}
          ${P.qr("link-a55")}
        </section>
      </div>
    </div>`,
  );

  P.screen(
    "/biz/checkout",
    "Business",
    () => T("Checkout button setup", "የክፍያ ቁልፍ ዝግጅት"),
    "biz",
    () => `
    <div class="page wide stack">
      <h1>${T("Checkout button", "የክፍያ ቁልፍ")}</h1>
      <div class="grid c2">
        <section class="card stack">
          <h2>${T("1. Add this to your shop", "1. ይህን ወደ ሱቅዎ ያክሉ")}</h2>
          <pre class="code">&lt;script src="https://js.escrow.example/v1.js"&gt;&lt;/script&gt;
&lt;button data-escrow-checkout
        data-key="pk_live_••••"
        data-amount="1245000"
        data-order="10482"&gt;
  Pay with escrow
&lt;/button&gt;</pre>
          <p class="small muted">${T("Amounts are whole santim. 1245000 is ETB 12,450.00.", "መጠኖች በሳንቲም ናቸው። 1245000 ማለት 12,450.00 ብር ነው።")}</p>
          <h2>${T("2. Brand the payment page", "2. የክፍያ ገጹን በስምዎ ያድርጉ")}</h2>
          ${field(T("Shop name shown to buyers", "ለገዢዎች የሚታይ የሱቅ ስም"), `<input class="input" value="Demo Shop" />`)}
          ${field(T("Return address after payment", "ከክፍያ በኋላ የሚመለሱበት አድራሻ"), `<input class="input mono" value="https://shop.example/thanks" />`)}
        </section>
        <section class="card stack">
          <h2>${T("Preview", "ቅድመ እይታ")}</h2>
          <div class="center" style="padding:var(--space-8) 0;background:var(--surface-2);border-radius:var(--radius-md)">
            ${btn(`${icon("shield")} ${T("Pay with escrow", "በኤስክሮ ክፈል")}`, "/checkout", "btn-primary")}
          </div>
          <p class="small muted">${T("Click the button to see the page your shopper sees.", "ገዢዎ የሚያየውን ገጽ ለማየት ቁልፉን ይጫኑ።")}</p>
          ${banner("info", T("Your shop is told the result by a signed message to your server, not by the shopper's browser.", "ውጤቱ ለሱቅዎ በተፈረመ መልእክት ወደ ሰርቨርዎ ይላካል።"), "lock")}
        </section>
      </div>
    </div>`,
  );

  P.screen(
    "/biz/dev",
    "Business",
    () => T("Developers: API keys and webhooks", "ገንቢዎች፦ የAPI ቁልፎችና ዌብሁኮች"),
    "biz",
    () => `
    <div class="page wide stack">
      <div class="row between"><h1>${T("Developers", "ገንቢዎች")}</h1><div class="segmented" role="group"><button type="button" aria-pressed="true">${T("Test mode", "የሙከራ ሁነታ")}</button><button type="button" aria-pressed="false">${T("Live mode", "ቀጥታ ሁነታ")}</button></div></div>
      ${banner("info", T("Test mode uses a simulated payment provider. No real money moves and test data never mixes with live data.", "የሙከራ ሁነታ የማስመሰያ የክፍያ አቅራቢ ይጠቀማል። እውነተኛ ገንዘብ አይንቀሳቀስም።"))}
      ${card(
        T("API keys", "የAPI ቁልፎች"),
        `${table(
          [T("Name", "ስም"), T("Key", "ቁልፍ"), T("Can do", "ፈቃድ"), T("Last used", "መጨረሻ ጥቅም ላይ የዋለው")],
          [
            [T("Shop server", "የሱቅ ሰርቨር"), '<span class="mono">sk_test_••••4f2a</span>', T("Deals, checkout", "ስምምነቶች፣ ክፍያ"), T("2 minutes ago", "ከ2 ደቂቃ በፊት")],
            [T("Accounting export", "የሒሳብ መላኪያ"), '<span class="mono">sk_test_••••91bc</span>', T("Read only", "ማንበብ ብቻ"), T("Yesterday", "ትናንት")],
          ],
        )}<div style="margin-top:var(--space-3)">${act(T("Create key", "ቁልፍ ፍጠር"), "noop", "btn-sm")}</div>`,
      )}
      <div class="grid c2">
        ${card(
          T("Webhooks", "ዌብሁኮች"),
          `${kv([
            [T("Address", "አድራሻ"), '<span class="mono">https://shop.example/hooks/escrow</span>'],
            [T("Events", "ክስተቶች"), "deal.funded, deal.released, dispute.opened"],
            [T("Last 24 hours", "ባለፉት 24 ሰዓታት"), T("212 delivered, 0 failed", "212 ደርሰዋል፣ 0 አልተሳኩም")],
          ])}<div class="row" style="margin-top:var(--space-3)">${act(T("Send test event", "የሙከራ ክስተት ላክ"), "noop", "btn-sm")}${act(T("Delivery log", "የመላኪያ መዝገብ"), "noop", "btn-sm btn-ghost")}</div>`,
        )}
        ${card(
          T("Create a deal", "ስምምነት ፍጠር"),
          `<pre class="code">POST /v1/deals
Authorization: Bearer sk_test_••••
Idempotency-Key: order-10482

{
  "amount": 1245000,
  "currency": "ETB",
  "title": "Order #10482",
  "buyer": { "phone": "+2519••••••12" },
  "inspection_hours": 168,
  "fee_payer": "seller"
}</pre>`,
        )}
      </div>
    </div>`,
  );

  P.screen(
    "/biz/team",
    "Business",
    () => T("Team and roles", "ቡድንና ሚናዎች"),
    "biz",
    () => `
    <div class="page wide stack">
      <div class="row between"><h1>${T("Team", "ቡድን")}</h1>${act(`${icon("plus")} ${T("Invite", "ጋብዝ")}`, "noop", "btn-primary btn-sm")}</div>
      ${card(
        "",
        table(
          [T("Person", "ሰው"), T("Role", "ሚና"), T("Can do", "ፈቃድ"), T("Sign-in", "መግቢያ")],
          [
            ["Owner Sample", chip("ok plain", T("Owner", "ባለቤት")), T("Everything", "ሁሉንም"), T("Fingerprint", "የጣት አሻራ")],
            ["Finance Sample", chip("plain", T("Finance", "ፋይናንስ")), T("Statements, payout account", "መግለጫዎች፣ የክፍያ ሒሳብ"), T("Fingerprint", "የጣት አሻራ")],
            ["Sales Sample", chip("plain", T("Sales", "ሽያጭ")), T("Create deals and links", "ስምምነትና ሊንክ መፍጠር"), "PIN"],
            ["Dev Sample", chip("plain", T("Developer", "ገንቢ")), T("API keys, webhooks, test mode", "የAPI ቁልፎች፣ ዌብሁኮች"), T("Fingerprint", "የጣት አሻራ")],
          ],
        ),
      )}
      ${banner("info", T("Only the owner and finance can change where the business is paid. Every change is recorded.", "የንግዱን የክፍያ ሒሳብ መቀየር የሚችሉት ባለቤቱና ፋይናንስ ብቻ ናቸው።"), "lock")}
    </div>`,
  );

  P.screen(
    "/biz/statements",
    "Business",
    () => T("Statements and export", "መግለጫዎችና መላኪያ"),
    "biz",
    () => `
    <div class="page wide stack">
      <h1>${T("Statements", "መግለጫዎች")}</h1>
      <div class="grid main-side">
        <section class="card stack">
          <div class="row">${field(T("Period", "ጊዜ"), `<select class="input"><option>${T("November 2026 (Hidar 2019)", "ኅዳር 2019")}</option><option>${T("October 2026", "ጥቅምት 2019")}</option></select>`)}</div>
          ${kv([
            [T("Deals completed", "የተጠናቀቁ ስምምነቶች"), "41"],
            [T("Gross sales", "ጠቅላላ ሽያጭ"), etb(86900000)],
            [T("Escrow fees (example)", "የኤስክሮ ክፍያዎች (ምሳሌ)"), `− ${etb(1303500)}`],
            [T("VAT on fees (example)", "በክፍያዎች ላይ ተ.እ.ታ (ምሳሌ)"), `− ${etb(195525)}`],
            [T("Refunds", "ተመላሾች"), `− ${etb(1150975)}`],
            [T("Paid to your account", "ወደ ሒሳብዎ የተከፈለ"), etb(84250000), "total"],
          ])}
        </section>
        <section class="card stack">
          <h2>${T("Export", "ላክ")}</h2>
          ${act("CSV", "noop", "btn-block")}
          ${act("Excel", "noop", "btn-block")}
          ${act(T("PDF statement", "የPDF መግለጫ"), "noop", "btn-block")}
          <label class="choice"><input type="checkbox" checked /><div class="small">${T("Email this to my accountant on the 1st of each month", "በየወሩ መጀመሪያ ለሒሳብ ባለሙያዬ በኢሜይል ላክ")}</div></label>
        </section>
      </div>
    </div>`,
  );
})();
