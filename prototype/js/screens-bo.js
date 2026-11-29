/* Back-office for operators: queue, deal inspector, identity review, disputes, reconciliation, rules. */
(() => {
  const P = window.P;
  const { T, icon, btn, act, banner, chip, kv, card, field, etb, table, stat, timeline } = P;
  const d = P.deal;

  P.payoutsPaused = false;

  P.screen(
    "/bo",
    "Back-office",
    () => T("Work queue", "የሥራ ወረፋ"),
    "bo",
    () => `
    <div class="page wide stack">
      <div class="row between"><h1>${T("Work queue", "የሥራ ወረፋ")}</h1>${P.payoutsPaused ? chip("danger", T("Payouts paused", "ክፍያዎች ቆመዋል")) : chip("ok", T("Payouts running", "ክፍያዎች እየሄዱ ነው"))}</div>
      <div class="grid c4">
        ${stat(T("Customer money held", "የተያዘ የደንበኞች ገንዘብ"), etb(412800000), T("1,204 deals", "1,204 ስምምነቶች"))}
        ${stat(T("Coverage", "ሽፋን"), "100.6%", T("Provider balance over money owed", "የአቅራቢው ቀሪ ከሚገባው ገንዘብ አንጻር"))}
        ${stat(T("Ledger checks", "የመዝገብ ፍተሻዎች"), T("All pass", "ሁሉም አልፈዋል"), T("Checked 4 minutes ago", "ከ4 ደቂቃ በፊት ተፈትሿል"))}
        ${stat(T("Unmatched items", "ያልተጣጣሙ ነገሮች"), "2", T("Oldest: 3 hours", "የቆየው፦ 3 ሰዓት"))}
      </div>
      ${card(
        T("Waiting for you", "እርስዎን የሚጠብቁ"),
        table(
          [T("Type", "ዓይነት"), T("Subject", "ጉዳይ"), T("Why it is here", "ለምን እዚህ መጣ"), T("Waiting", "የቆየበት"), ""],
          [
            [
              chip("danger", T("Dispute", "ክርክር")),
              `${d.code} · ${etb(d.amount)}`,
              T("No agreement before the deadline", "ከቀነ ገደቡ በፊት ስምምነት የለም"),
              "5h",
              btn(T("Open", "ክፈት"), "/bo/dispute", "btn-sm"),
            ],
            [
              chip("held", T("Payout approval", "የክፍያ ፈቃድ")),
              `ESC-2QPL-88AD · ${etb(9600000)}`,
              T("Above the review threshold", "ከግምገማ ገደቡ በላይ"),
              "1h",
              btn(T("Open", "ክፈት"), "/bo/deal", "btn-sm"),
            ],
            [
              chip("info", T("Identity", "ማንነት")),
              "Kebede A.",
              T("Payout account name does not match ID", "የሒሳቡ ስም ከመታወቂያው ጋር አይመሳሰልም"),
              "40m",
              btn(T("Open", "ክፈት"), "/bo/identity", "btn-sm"),
            ],
            [
              chip("info", T("Reconciliation", "ማስታረቅ")),
              etb(350000),
              T("Payment at provider with no matching deal", "በአቅራቢው ዘንድ ያለ ተዛማጅ ስምምነት የሌለው ክፍያ"),
              "3h",
              btn(T("Open", "ክፈት"), "/bo/recon", "btn-sm"),
            ],
          ],
        ),
      )}
      <section class="card stack">
        <h2>${T("Emergency controls", "የአደጋ ጊዜ መቆጣጠሪያዎች")}</h2>
        <p class="small muted">${T("Pausing stops every payout and refund from being sent. Deals, funding and disputes keep working. Payouts also pause by themselves if a ledger check fails.", "ማቆም ሁሉንም ክፍያና ተመላሽ ከመላክ ያግዳል። የመዝገብ ፍተሻ ከወደቀ ክፍያዎች በራሳቸው ይቆማሉ።")}</p>
        <div>${act(P.payoutsPaused ? T("Resume payouts", "ክፍያዎችን ቀጥል") : T("Pause all payouts", "ሁሉንም ክፍያዎች አቁም"), "toggle-pause", P.payoutsPaused ? "btn-primary" : "btn-danger")}</div>
      </section>
    </div>`,
  );

  P.screen(
    "/bo/deal",
    "Back-office",
    () => T("Deal inspector with ledger", "የስምምነት መርማሪ ከመዝገብ ጋር"),
    "bo",
    () => `
    <div class="page wide stack">
      <div class="row between"><div><h1>${T("Deal inspector", "የስምምነት መርማሪ")}</h1><div class="mono small muted">${d.code}</div></div>${P.dealChip("COMPLETED")}</div>
      <div class="grid c4">
        ${stat(T("Deal", "ስምምነት"), "COMPLETED")}
        ${stat(T("Holding", "የተያዘ ገንዘብ"), "RELEASED")}
        ${stat(T("Payment", "ክፍያ"), "SUCCEEDED")}
        ${stat(T("Payout", "ለሻጭ ክፍያ"), "CONFIRMED")}
      </div>
      ${card(
        T("Ledger entries for this deal", "የዚህ ስምምነት የመዝገብ ግቤቶች"),
        `${table(
          [T("Time", "ጊዜ"), T("Event", "ክስተት"), T("Debit", "ዴቢት"), T("Credit", "ክሬዲት"), T("Amount", "መጠን")],
          [
            ["29 Nov 10:40", T("Funding confirmed", "ክፍያ ተረጋግጧል"), "provider_balance", "deal_held", etb(5713000)],
            ["29 Nov 10:40", T("Provider charge", "የአቅራቢ ክፍያ"), "provider_charges", "deal_held", etb(87000)],
            ["2 Dec 14:00", T("Release decided", "መልቀቅ ተወስኗል"), "deal_held", "seller_payable", etb(d.sellerGets)],
            ["2 Dec 14:00", T("Escrow fee", "የኤስክሮ ክፍያ"), "deal_held", "fee_revenue", etb(d.fee)],
            ["2 Dec 14:00", T("VAT on fee", "በክፍያው ላይ ተ.እ.ታ"), "deal_held", "vat_payable", etb(d.vat)],
            ["2 Dec 14:01", T("Payout submitted", "ክፍያ ተልኳል"), "seller_payable", "payout_in_transit", etb(d.sellerGets)],
            ["2 Dec 14:06", T("Payout confirmed", "ክፍያ ተረጋግጧል"), "payout_in_transit", "provider_balance", etb(d.sellerGets)],
          ].map((r) => [r[0], r[1], `<span class="mono">${r[2]}</span>`, `<span class="mono">${r[3]}</span>`, r[4]]),
          [4],
        )}<p class="xs muted" style="margin-top:var(--space-3)">${T("Entries cannot be edited or deleted. A correction is a new entry that reverses an old one. Amounts are examples.", "ግቤቶች ሊቀየሩ ወይም ሊሰረዙ አይችሉም። እርማት የቆየውን የሚቀለብስ አዲስ ግቤት ነው።")}</p>`,
      )}
      <div class="grid c2">
        ${card(
          T("Why did the money move?", "ገንዘቡ ለምን ተንቀሳቀሰ?"),
          kv([
            [T("Trigger", "ቀስቃሽ"), T("Correct handover code entered by seller", "ሻጩ ትክክለኛ የርክክብ ኮድ አስገብቷል")],
            [T("Rule set", "የደንብ ስብስብ"), "v7 · 1 Nov 2026"],
            [T("Decided by", "የወሰነው"), T("Automatic rule, no person", "ራስ-ሰር ደንብ")],
            [T("Provider reference", "የአቅራቢ ማጣቀሻ"), '<span class="mono">TRF-8842-AA19</span>'],
          ]),
        )}
        ${card(
          T("Audit trail", "የኦዲት መዝገብ"),
          timeline([
            { title: T("Terms v1 accepted by both", "ውል ስሪት 1 በሁለቱም ጸድቋል"), sub: "29 Nov 09:12", state: "done" },
            { title: T("Provider callback verified", "የአቅራቢ ጥሪ ተረጋግጧል"), sub: "29 Nov 10:40 · signature ok, verify call ok", state: "done" },
            { title: T("Handover code accepted", "የርክክብ ኮድ ተቀባይነት አግኝቷል"), sub: "2 Dec 14:00 · 1st try", state: "done" },
            { title: T("Payout confirmed by provider", "ክፍያው በአቅራቢው ተረጋግጧል"), sub: "2 Dec 14:06", state: "done" },
          ]),
        )}
      </div>
    </div>`,
  );

  P.screen(
    "/bo/identity",
    "Back-office",
    () => T("Identity review", "የማንነት ግምገማ"),
    "bo",
    () => `
    <div class="page wide stack">
      <h1>${T("Identity review", "የማንነት ግምገማ")}</h1>
      ${banner("warn", T("You are viewing personal data. Reason recorded: payout account name mismatch. This view is logged.", "የግል መረጃ እያዩ ነው። የተመዘገበ ምክንያት፦ የሒሳብ ስም አለመመሳሰል። ይህ እይታ ተመዝግቧል።"), "lock")}
      <div class="grid c2">
        ${card(
          T("From Fayda", "ከፋይዳ"),
          kv([
            [T("Name", "ስም"), "Kebede Alemu Sample"],
            [T("Result", "ውጤት"), chip("ok", T("Verified", "ተረጋግጧል"))],
            [T("Checked", "የተረጋገጠበት"), "28 Nov 2026"],
          ]),
        )}
        ${card(
          T("Payout account", "የክፍያ ሒሳብ"),
          kv([
            [T("Account", "ሒሳብ"), "CBE ••••7730"],
            [T("Name at bank", "በባንክ ያለ ስም"), "Kebede A. Trading"],
            [T("Match", "መመሳሰል"), chip("danger", T("Does not match", "አይመሳሰልም"))],
          ]),
        )}
      </div>
      <section class="card stack">
        <h2>${T("Decision", "ውሳኔ")}</h2>
        <label class="choice"><input type="radio" name="idd" /><div><strong>${T("Reject this account", "ይህን ሒሳብ ውድቅ አድርግ")}</strong><div class="small muted">${T("The user is asked to add an account in their own name.", "ተጠቃሚው በራሱ ስም ሒሳብ እንዲያክል ይጠየቃል።")}</div></div></label>
        <label class="choice"><input type="radio" name="idd" checked /><div><strong>${T("Ask for business verification", "የንግድ ማረጋገጫ ጠይቅ")}</strong><div class="small muted">${T("The account looks like a business. Payouts stay on hold until it is verified.", "ሒሳቡ የንግድ ይመስላል። እስኪረጋገጥ ክፍያዎች ይቆያሉ።")}</div></div></label>
        ${field(T("Reason (required, the user sees a plain version)", "ምክንያት (ግዴታ)"), `<textarea class="input">${T("Account is in a business name. Individual accounts must match the ID.", "ሒሳቡ በንግድ ስም ነው።")}</textarea>`)}
        <div>${act(T("Record decision", "ውሳኔውን መዝግብ"), "noop", "btn-primary")}</div>
      </section>
    </div>`,
  );

  P.screen(
    "/bo/dispute",
    "Back-office",
    () => T("Dispute case", "የክርክር ጉዳይ"),
    "bo",
    () => `
    <div class="page wide stack">
      <div class="row between"><div><h1>${T("Dispute case", "የክርክር ጉዳይ")}</h1><div class="mono small muted">${d.code} · ${etb(d.amount)}</div></div>${chip("danger", T("Money frozen", "ገንዘቡ ታግዷል"))}</div>
      <div class="grid main-side">
        <div class="stack">
          ${card(
            T("What was agreed", "የተስማሙበት"),
            kv([
              [T("Item", "ዕቃ"), d.item],
              [T("Terms", "ውሎች"), `v1 · <span class="mono">9f2c…a71e</span>`],
              [T("Delivery", "አቅርቦት"), T("Shipped", "በመላኪያ")],
            ]),
          )}
          <div class="grid c2">
            ${card(T("Buyer says", "ገዢው የሚለው"), `<p class="small">${T("The phone is 64 GB, not 128 GB as agreed. Photos of the storage screen attached.", "ስልኩ 64 ጂቢ ነው፣ 128 ጂቢ አይደለም።")}</p>`)}
            ${card(T("Seller says", "ሻጩ የሚለው"), `<p class="small">${T("The listing said 128 GB and that is what I sent. Chat export attached.", "ማስታወቂያው 128 ጂቢ ይል ነበር፤ የላክሁትም እሱን ነው።")}</p>`)}
          </div>
          ${card(
            T("Evidence", "ማስረጃ"),
            table(
              [T("File", "ፋይል"), T("From", "ከ"), T("Added", "የታከለበት"), T("Fingerprint", "አሻራ")],
              [
                ["storage-screen.jpg", T("Buyer", "ገዢ"), "29 Nov 15:02", '<span class="mono">4be1…90cd</span>'],
                ["box-label.jpg", T("Buyer", "ገዢ"), "29 Nov 15:02", '<span class="mono">a07f…12e9</span>'],
                ["listing-chat.pdf", T("Seller", "ሻጭ"), "29 Nov 17:40", '<span class="mono">c3d0…77ab</span>'],
              ],
            ),
          )}
          ${banner("info", `<strong>${T("Summary for the handler (suggestion only)", "ለጉዳይ ተመልካቹ ማጠቃለያ (አስተያየት ብቻ)")}</strong><br>${T("The box label photo shows model code ending 64. The agreed terms say 128 GB. The seller's chat export does not show the box. This summary cannot decide the case or move money.", "የሳጥኑ መለያ ፎቶ በ64 የሚያልቅ የሞዴል ኮድ ያሳያል። ይህ ማጠቃለያ ጉዳዩን መወሰን ወይም ገንዘብ ማንቀሳቀስ አይችልም።")}`)}
        </div>
        <section class="card stack">
          <h2>${T("Decision", "ውሳኔ")}</h2>
          <label class="choice"><input type="radio" name="dd" checked /><div><strong>${T("Refund the buyer in full", "ለገዢው ሙሉ ተመላሽ")}</strong><div class="small muted">${T("After the item is returned", "ዕቃው ከተመለሰ በኋላ")}</div></div></label>
          <label class="choice"><input type="radio" name="dd" /><strong>${T("Release to the seller", "ለሻጩ ልቀቅ")}</strong></label>
          <label class="choice"><input type="radio" name="dd" /><strong>${T("Split", "አካፍል")}</strong></label>
          ${field(T("Reasons (both sides will read this)", "ምክንያቶች (ሁለቱም ወገኖች ያነቡታል)"), `<textarea class="input">${T("Evidence shows the item delivered differs from the agreed terms.", "ማስረጃው የደረሰው ዕቃ ከውሉ እንደሚለይ ያሳያል።")}</textarea>`)}
          ${act(`${icon("lock")} ${T("Record decision", "ውሳኔውን መዝግብ")}`, "noop", "btn-primary btn-block")}
          <p class="xs muted">${T("Money moves only after this is recorded. Above the threshold a second person must approve.", "ገንዘቡ የሚንቀሳቀሰው ይህ ከተመዘገበ በኋላ ብቻ ነው።")}</p>
        </section>
      </div>
    </div>`,
  );

  P.screen(
    "/bo/recon",
    "Back-office",
    () => T("Reconciliation and coverage", "ማስታረቅና ሽፋን"),
    "bo",
    () => `
    <div class="page wide stack">
      <h1>${T("Reconciliation", "ማስታረቅ")}</h1>
      <div class="grid c3">
        ${stat(T("Provider says we have", "አቅራቢው አለን የሚለው"), etb(415276800), T("Report for 28 Nov 2026", "የ28 Nov 2026 ሪፖርት"))}
        ${stat(T("We owe customers", "ለደንበኞች የሚገባን"), etb(412800000), T("Held, payable and in transit", "የተያዘ፣ የሚከፈልና በመንገድ ላይ ያለ"))}
        ${stat(T("Coverage", "ሽፋን"), "100.6%", T("Must stay at or above 100%", "ከ100% በታች መውረድ የለበትም"))}
      </div>
      ${card(
        T("Yesterday's match", "የትናንት ማጣጣም"),
        kv([
          [T("Lines in provider report", "በአቅራቢው ሪፖርት ያሉ መስመሮች"), "1,482"],
          [T("Matched", "የተጣጣሙ"), "1,480"],
          [T("At provider, not in our ledger", "በአቅራቢው ያለ፣ በመዝገባችን የሌለ"), "1"],
          [T("In our ledger, not at provider", "በመዝገባችን ያለ፣ በአቅራቢው የሌለ"), "1"],
        ]),
      )}
      ${card(
        T("Unmatched items", "ያልተጣጣሙ ነገሮች"),
        `${table(
          [T("Provider reference", "የአቅራቢ ማጣቀሻ"), T("What", "ምን"), T("Amount", "መጠን"), T("Age", "ዕድሜ"), ""],
          [
            [
              '<span class="mono">COL-7719-QP02</span>',
              T("Payment with no matching deal", "ተዛማጅ ስምምነት የሌለው ክፍያ"),
              etb(350000),
              "3h",
              act(T("Investigate", "መርምር"), "noop", "btn-sm"),
            ],
            [
              '<span class="mono">TRF-8850-BC41</span>',
              T("Payout we sent, not yet in report", "የላክነው ክፍያ፣ በሪፖርቱ ገና የሌለ"),
              etb(1820000),
              "2h",
              act(T("Investigate", "መርምር"), "noop", "btn-sm"),
            ],
          ],
          [2],
        )}<p class="xs muted" style="margin-top:var(--space-3)">${T("Nothing is corrected automatically. A person posts the correcting entry with a reason.", "ምንም ነገር በራሱ አይታረምም። ሰው የእርማት ግቤቱን ከምክንያት ጋር ያስገባል።")}</p>`,
      )}
    </div>`,
  );

  P.screen(
    "/bo/rules",
    "Back-office",
    () => T("Rules: limits, fees and timers", "ደንቦች፦ ገደቦች፣ ክፍያዎችና ጊዜዎች"),
    "bo",
    () => `
    <div class="page wide stack">
      <div class="row between"><h1>${T("Rules", "ደንቦች")}</h1><div class="row">${chip("ok", `v7 · ${T("active", "ንቁ")}`)}${chip("info", `v8 · ${T("draft", "ረቂቅ")}`)}</div></div>
      ${banner("warn", T("All numbers below are placeholders. Real limits and fees need legal sign-off before going live.", "ከታች ያሉት ቁጥሮች በሙሉ ጊዜያዊ ናቸው። ትክክለኛ ገደቦችና ክፍያዎች የሕግ ማረጋገጫ ይፈልጋሉ።"), "alert")}
      ${card(
        T("Limits by verification level", "በማረጋገጫ ደረጃ ገደቦች"),
        table(
          [T("Level", "ደረጃ"), T("Who", "ማን"), T("Largest deal", "ትልቁ ስምምነት"), T("Per month", "በወር")],
          [
            ["L0", T("Phone only", "ስልክ ብቻ"), "—", "—"],
            ["L1", T("ID verified", "ማንነቱ የተረጋገጠ"), etb(20000000), etb(100000000)],
            ["L2", T("Enhanced check", "የተጠናከረ ማረጋገጫ"), etb(200000000), etb(1000000000)],
            ["B1", T("Verified business", "የተረጋገጠ ንግድ"), etb(500000000), etb(5000000000)],
          ],
          [2, 3],
        ),
      )}
      <div class="grid c2">
        ${card(
          T("Timers", "ጊዜዎች"),
          kv([
            [T("Accept within", "የመቀበያ ጊዜ"), T("48 hours", "48 ሰዓት")],
            [T("Pay within", "የመክፈያ ጊዜ"), T("48 hours", "48 ሰዓት")],
            [T("Inspection, goods", "ምርመራ፣ ዕቃ"), T("48 hours", "48 ሰዓት")],
            [T("Auto-release when no problem reported", "ችግር ካልተነገረ በራሱ መልቀቅ"), T("On", "በርቷል")],
          ]),
        )}
        ${card(
          T("Safety", "ደህንነት"),
          kv([
            [T("Platform cap per deal", "በአንድ ስምምነት የመድረኩ ጣሪያ"), etb(50000000)],
            [T("Payout needs approval above", "ከዚህ በላይ ክፍያ ፈቃድ ይፈልጋል"), etb(10000000)],
            [T("Delay on large payouts", "በትልቅ ክፍያ ላይ መዘግየት"), T("2 hours", "2 ሰዓት")],
            [T("Wait after payout account change", "የክፍያ ሒሳብ ከተቀየረ በኋላ ጥበቃ"), T("48 hours", "48 ሰዓት")],
          ]),
        )}
      </div>
      <section class="card stack">
        <h2>${T("Draft v8: what would change", "ረቂቅ v8፦ ምን ይቀየራል")}</h2>
        <p class="small">${T("Tested against the last 30 days: 14 deals would have needed approval instead of 9. No completed deal would have been blocked.", "ባለፉት 30 ቀናት ላይ ተፈትኗል፦ ከ9 ይልቅ 14 ስምምነቶች ፈቃድ ይፈልጉ ነበር።")}</p>
        <div class="row">${act(T("Activate v8 from 1 Dec 2026", "v8ን ከ1 Dec 2026 አንቃ"), "noop", "btn-primary")}${btn(T("Back to queue", "ወደ ወረፋ ተመለስ"), "/bo", "btn-ghost")}</div>
      </section>
    </div>`,
  );
})();
