/* Admin dashboard: overview, case handling with the agreement, approvals, customers, payouts, risk, staff and roles, audit log. */
(() => {
  const P = window.P;
  const { T, icon, btn, act, actArg, say, banner, chip, kv, card, field, etb, table, stat, timeline } = P;
  const d = P.deal;

  // Permissions for the screens kept from version 1 (defined in screens-bo.js).
  Object.assign(P.adminPerms, {
    "/admin/queue": { view: "queue.view", act: "payout.act" },
    "/admin/deal": { view: "ledger.view" },
    "/admin/identity": { view: "identity.view", act: "identity.decide" },
    "/admin/recon": { view: "recon.view", act: "recon.act" },
    "/admin/rules": { view: "rules.view", act: "rules.edit" },
  });

  P.adminScreen(
    "/admin",
    () => T("Admin overview", "የአስተዳደር አጠቃላይ እይታ"),
    "overview.view",
    null,
    () => `
    <div class="page wide stack">
      <div class="row between"><h1>${T("Overview", "አጠቃላይ እይታ")}</h1>${P.payoutsPaused ? chip("danger", T("Payouts paused", "ክፍያዎች ቆመዋል")) : chip("ok", T("Payouts running", "ክፍያዎች እየሄዱ ነው"))}</div>
      <div class="grid c4">
        ${stat(T("Customer money held", "የተያዘ የደንበኞች ገንዘብ"), etb(412800000), T("1,204 deals", "1,204 ስምምነቶች"))}
        ${stat(T("Coverage", "ሽፋን"), "100.6%", T("Provider balance over money owed", "የአቅራቢው ቀሪ ከሚገባው አንጻር"))}
        ${stat(T("Ledger checks", "የመዝገብ ፍተሻዎች"), T("All pass", "ሁሉም አልፈዋል"), T("Checked 4 minutes ago", "ከ4 ደቂቃ በፊት"))}
        ${stat(T("Open disputes", "ክፍት ክርክሮች"), "7", T("0.6% of active deals", "ከንቁ ስምምነቶች 0.6%"))}
      </div>
      <div class="grid c2">
        ${card(
          T("Deals by state", "ስምምነቶች በሁኔታ"),
          P.bars(
            [
              [T("Proposed", "ቀርቧል"), 86],
              [T("To pay", "ሊከፈል"), 142],
              [T("Held", "ተይዟል"), 611],
              [T("Checking", "ምርመራ"), 358],
              [T("Disputed", "ክርክር"), 7, true],
            ],
            T("Deals by state", "ስምምነቶች በሁኔታ"),
          ),
        )}
        ${card(
          T("Queues and response targets", "ወረፋዎችና የምላሽ ዒላማዎች"),
          table(
            [T("Queue", "ወረፋ"), T("Waiting", "በመጠበቅ ላይ"), T("Oldest", "የቆየው"), T("Target", "ዒላማ"), ""],
            [
              [T("Disputes to decide", "የሚወሰኑ ክርክሮች"), "3", "5h", "24h", chip("ok", T("On time", "በጊዜው"))],
              [T("Identity reviews", "የማንነት ግምገማዎች"), "4", "40m", "4h", chip("ok", T("On time", "በጊዜው"))],
              [T("Payout approvals", "የክፍያ ፈቃዶች"), "2", "1h", "2h", chip("held", T("Due soon", "ሊደርስ ነው"))],
              [T("Unmatched money", "ያልተጣጣመ ገንዘብ"), "2", "3h", "24h", chip("ok", T("On time", "በጊዜው"))],
              [T("Risk alerts", "የስጋት ማንቂያዎች"), "5", "26h", "24h", chip("danger", T("Late", "ዘግይቷል"))],
            ],
            [1],
          ),
        )}
      </div>
      ${card(
        T("Needs attention", "ትኩረት የሚፈልጉ"),
        `<div class="alertrow">${icon("alert")}<div class="grow"><strong>${T("A risk alert has waited 26 hours", "አንድ የስጋት ማንቂያ 26 ሰዓት ጠብቋል")}</strong><div class="muted">${T("Target is 24 hours.", "ዒላማው 24 ሰዓት ነው።")}</div></div>${btn(T("Open", "ክፈት"), "/admin/risk", "btn-sm")}</div>
         <div class="alertrow">${icon("clock")}<div class="grow"><strong>${T("A payout of ETB 96,000.00 waits for a second approval", "የ96,000.00 ብር ክፍያ ሁለተኛ ፈቃድ ይጠብቃል")}</strong><div class="muted">${T("Created by Finance Sample 1 hour ago.", "ከ1 ሰዓት በፊት ተፈጥሯል።")}</div></div>${btn(T("Open", "ክፈት"), "/admin/approvals", "btn-sm")}</div>
         <div class="alertrow">${icon("scale")}<div class="grow"><strong>${T("A dispute passed its negotiation deadline", "አንድ ክርክር የድርድር ቀነ ገደቡን አልፏል")}</strong><div class="muted">${d.code} · ${etb(d.amount)}</div></div>${btn(T("Open", "ክፈት"), "/admin/case", "btn-sm")}</div>`,
      )}
    </div>`,
  );

  // Case handling: the agreement both sides signed is the first thing staff see.
  P.adminScreen(
    "/admin/case",
    () => T("Case handling (dispute with agreement)", "የጉዳይ አያያዝ (ክርክር ከስምምነቱ ጋር)"),
    "case.view",
    "case.decide",
    () => {
      const tab = P.caseTab;
      const pts = P.points();
      const flagged = P.disputeTerm;
      const agreement = `
        ${banner("info", T("Decide from what both sides accepted. The disputed point is highlighted.", "ሁለቱም ወገኖች ከተቀበሉት ተነስተው ይወስኑ። የተከራከሩበት ነጥብ ደምቋል።"), "shield")}
        ${card(T("In plain words, as both sides saw it", "በግልጽ ቃላት፣ ሁለቱም ወገኖች እንዳዩት"), `<p class="plainwords">${P.plainWords()}</p>`)}
        ${card(
          T("Points the buyer was to check", "ገዢው ሊፈትሻቸው የነበሩ ነጥቦች"),
          table(
            ["#", T("Agreed point", "የተስማሙበት ነጥብ"), T("At handover", "በርክክብ ጊዜ")],
            pts.map((p, i) => [
              `${i + 1}`,
              i === flagged ? `<strong>${p}</strong>` : p,
              i === flagged ? chip("danger", T("Buyer says no", "ገዢው አይ ብሏል")) : chip("ok", T("Buyer says yes", "ገዢው አዎ ብሏል")),
            ]),
          ).replace(`<tr><td>${flagged + 1}</td>`, `<tr class="flag"><td>${flagged + 1}</td>`),
        )}
        ${card(
          T("Who accepted what, and when", "ማን ምን መቼ ተቀበለ"),
          table(
            [
              T("Party", "ወገን"),
              T("Version accepted", "የተቀበለው ስሪት"),
              T("Accepted", "የተቀበለበት"),
              T("Points confirmed", "የተረጋገጡ ነጥቦች"),
              T("Signed with", "የተፈረመበት"),
            ],
            [
              [
                `${d.buyer} · ${T("buyer", "ገዢ")}`,
                `v${P.terms.version} · <span class="mono">9f2c…a71e</span>`,
                "29 Nov 08:50",
                "6 / 6",
                T("Fingerprint", "የጣት አሻራ"),
              ],
              [
                `${d.seller} · ${T("seller", "ሻጭ")}`,
                `v${P.terms.version} · <span class="mono">9f2c…a71e</span>`,
                "29 Nov 09:12",
                "6 / 6",
                T("Fingerprint", "የጣት አሻራ"),
              ],
            ],
          ),
        )}
        ${card(
          T("Each point the seller confirmed", "ሻጩ ያረጋገጣቸው ነጥቦች"),
          table(
            [T("Point", "ነጥብ"), T("Confirmed at", "የተረጋገጠበት")],
            P.keyPoints().map(([, title], i) => [title, `29 Nov 09:${String(6 + i).padStart(2, "0")}`]),
          ),
        )}`;
      const summary = `
        <div class="grid c2">
          ${card(T("Buyer says", "ገዢው የሚለው"), `<p class="small">${T("The phone is 64 GB, not 128 GB as agreed. Photos of the storage screen attached.", "ስልኩ 64 ጂቢ ነው፣ 128 ጂቢ አይደለም።")}</p>`)}
          ${card(T("Seller says", "ሻጩ የሚለው"), `<p class="small">${T("The listing said 128 GB and that is what I sent. Chat export attached.", "ማስታወቂያው 128 ጂቢ ይል ነበር፤ የላክሁትም እሱን ነው።")}</p>`)}
        </div>
        ${card(
          T("Timeline", "የጊዜ ቅደም ተከተል"),
          timeline([
            { title: T("Terms accepted by both", "ውሎቹ በሁለቱም ጸድቀዋል"), sub: "29 Nov 09:12", state: "done" },
            { title: T("Buyer paid into escrow", "ገዢው ወደ ኤስክሮ ከፍሏል"), sub: "29 Nov 10:40 · telebirr", state: "done" },
            { title: T("Seller marked the item delivered", "ሻጩ ዕቃው እንደደረሰ ምልክት አድርጓል"), sub: "29 Nov 14:30", state: "done" },
            {
              title: T("Buyer failed point 1 at the checklist and opened a dispute", "ገዢው በፍተሻው ነጥብ 1ን ውድቅ አድርጎ ክርክር ከፍቷል"),
              sub: "29 Nov 15:02",
              state: "done",
            },
            { title: T("Seller offered a part refund; buyer declined", "ሻጩ ከፊል ተመላሽ አቅርቧል፤ ገዢው አልተቀበለም"), sub: "29 Nov 17:55", state: "done" },
            { title: T("Negotiation time ended, case opened", "የድርድር ጊዜ አልቋል፣ ጉዳዩ ተከፍቷል"), sub: "2 Dec 12:00", state: "current" },
          ]),
        )}
        ${banner("info", `<strong>${T("Summary for the handler (suggestion only)", "ለጉዳይ ተመልካቹ ማጠቃለያ (አስተያየት ብቻ)")}</strong><br>${T("The box label photo shows a model code ending 64. Agreed point 1 says 128 GB. The seller's chat export does not show the box. This summary cannot decide the case or move money.", "የሳጥኑ መለያ ፎቶ በ64 የሚያልቅ የሞዴል ኮድ ያሳያል። ይህ ማጠቃለያ ጉዳዩን መወሰን ወይም ገንዘብ ማንቀሳቀስ አይችልም።")}`)}`;
      const evidence = card(
        T("Evidence, linked to the agreed point", "ማስረጃ፣ ከተስማሙበት ነጥብ ጋር የተያያዘ"),
        table(
          [T("File", "ፋይል"), T("From", "ከ"), T("About point", "ስለ ነጥብ"), T("Added", "የታከለበት"), T("Fingerprint", "አሻራ")],
          [
            ["storage-screen.jpg", T("Buyer", "ገዢ"), `1 · ${pts[0]}`, "29 Nov 15:02", '<span class="mono">4be1…90cd</span>'],
            ["box-label.jpg", T("Buyer", "ገዢ"), `1 · ${pts[0]}`, "29 Nov 15:02", '<span class="mono">a07f…12e9</span>'],
            ["listing-chat.pdf", T("Seller", "ሻጭ"), `1 · ${pts[0]}`, "29 Nov 17:40", '<span class="mono">c3d0…77ab</span>'],
          ],
        ),
      );
      return `
      <div class="page wide stack">
        <div class="row between"><div><h1>${T("Dispute case", "የክርክር ጉዳይ")}</h1><div class="mono small muted">${d.code} · ${etb(d.amount)}</div></div><div class="row">${P.countdown(T("19 hours to target", "እስከ ዒላማው 19 ሰዓት"))}${chip("danger", T("Money frozen", "ገንዘቡ ታግዷል"))}</div></div>
        <div class="grid main-side">
          <div class="stack">
            ${P.tabs(
              [
                ["agreement", T("Agreement", "ስምምነት")],
                ["summary", T("Summary", "ማጠቃለያ")],
                ["evidence", T("Evidence", "ማስረጃ")],
              ],
              tab,
              "case-tab",
            )}
            ${tab === "agreement" ? agreement : tab === "summary" ? summary : evidence}
          </div>
          <section class="card stack">
            <h2>${T("Decision", "ውሳኔ")}</h2>
            ${
              P.can("case.decide")
                ? `<label class="choice"><input type="radio" name="dd" checked /><div><strong>${T("Refund the buyer in full", "ለገዢው ሙሉ ተመላሽ")}</strong><div class="small muted">${T("After the item is returned", "ዕቃው ከተመለሰ በኋላ")}</div></div></label>
                   <label class="choice"><input type="radio" name="dd" /><strong>${T("Release to the seller", "ለሻጩ ልቀቅ")}</strong></label>
                   <label class="choice"><input type="radio" name="dd" /><strong>${T("Split", "አካፍል")}</strong></label>
                   ${field(T("Which agreed point decides this", "ይህን የሚወስነው የትኛው ነጥብ ነው"), `<select class="input">${pts.map((p, i) => `<option ${i === flagged ? "selected" : ""}>${i + 1}. ${p}</option>`).join("")}</select>`)}
                   ${field(T("Reasons (both sides will read this)", "ምክንያቶች (ሁለቱም ወገኖች ያነቡታል)"), `<textarea class="input">${T("Evidence shows the item delivered does not meet agreed point 1.", "ማስረጃው የደረሰው ዕቃ ነጥብ 1ን እንደማያሟላ ያሳያል።")}</textarea>`)}
                   ${say(`${icon("lock")} ${T("Record decision", "ውሳኔውን መዝግብ")}`, T("Decision recorded. Sent for second approval.", "ውሳኔው ተመዝግቧል።"), "btn-primary btn-block")}
                   <p class="xs muted">${T("Money moves only after this is recorded. Above the threshold a second person must approve.", "ገንዘቡ የሚንቀሳቀሰው ይህ ከተመዘገበ በኋላ ብቻ ነው።")}</p>`
                : `<p class="small muted">${T("Your role can read this case but cannot decide it. A dispute handler or an administrator records the decision.", "የእርስዎ ሚና ይህን ጉዳይ ማንበብ ይችላል፤ መወሰን ግን አይችልም።")}</p>`
            }
          </section>
        </div>
      </div>`;
    },
  );

  P.adminScreen(
    "/admin/approvals",
    () => T("Approvals (second person)", "ፈቃዶች (ሁለተኛ ሰው)"),
    "approvals.view",
    "approvals.act",
    () => `
    <div class="page wide stack">
      <h1>${T("Approvals", "ፈቃዶች")}</h1>
      <p class="muted">${T("Sensitive actions need two people. The person who created an action can never approve it.", "ስሱ እርምጃዎች ሁለት ሰው ይፈልጋሉ። እርምጃውን የፈጠረው ሰው ራሱ ማጽደቅ አይችልም።")}</p>
      ${card(
        T("Waiting", "በመጠበቅ ላይ"),
        table(
          [T("Action", "እርምጃ"), T("Detail", "ዝርዝር"), T("Created by", "የፈጠረው"), T("Waiting", "የቆየበት"), ""],
          [
            [
              chip("held", T("Large payout", "ትልቅ ክፍያ")),
              `ESC-2QPL-88AD · ${etb(9600000)}`,
              "Finance Sample",
              "1h",
              `<div class="row">${say(T("Approve", "አጽድቅ"), T("Approved. Payout queued.", "ጸድቋል።"), "btn-sm btn-primary")}${say(T("Reject", "ውድቅ አድርግ"), T("Rejected with reason", "ውድቅ ተደርጓል"), "btn-sm")}</div>`,
            ],
            [
              chip("danger", T("Dispute decision", "የክርክር ውሳኔ")),
              `${d.code} · ${T("refund in full", "ሙሉ ተመላሽ")}`,
              "Dispute Sample",
              "20m",
              `<div class="row">${say(T("Approve", "አጽድቅ"), T("Approved. Refund queued.", "ጸድቋል።"), "btn-sm btn-primary")}${btn(T("Open case", "ጉዳዩን ክፈት"), "/admin/case", "btn-sm")}</div>`,
            ],
            [
              chip("info", T("Rule change", "የደንብ ለውጥ")),
              T("Rule set v8, starts 1 Dec 2026", "የደንብ ስብስብ v8፣ ከ1 Dec 2026"),
              T("You", "እርስዎ"),
              "3h",
              `<span class="small muted">${T("You created this. Another person must approve.", "ይህን እርስዎ ፈጥረዋል። ሌላ ሰው ማጽደቅ አለበት።")}</span>`,
            ],
            [
              chip("info", T("Ledger correction", "የመዝገብ እርማት")),
              `${etb(350000)} · unallocated_receipts → refund`,
              "Finance Sample",
              "2h",
              `<div class="row">${say(T("Approve", "አጽድቅ"), T("Approved. Entry posted.", "ጸድቋል።"), "btn-sm btn-primary")}${say(T("Reject", "ውድቅ አድርግ"), T("Rejected with reason", "ውድቅ ተደርጓል"), "btn-sm")}</div>`,
            ],
          ],
        ),
      )}
      ${card(
        T("Decided today", "ዛሬ የተወሰኑ"),
        table(
          [T("Action", "እርምጃ"), T("Created by", "የፈጠረው"), T("Approved by", "ያጸደቀው"), T("When", "መቼ")],
          [
            [`${T("Large payout", "ትልቅ ክፍያ")} · ${etb(18400000)}`, "Finance Sample", "Admin Sample", "09:14"],
            [T("Limit raised for a verified business", "ለተረጋገጠ ንግድ ገደብ ከፍ ተደርጓል"), "Compliance Sample", "Admin Sample", "08:02"],
          ],
        ),
      )}
    </div>`,
  );

  P.adminScreen(
    "/admin/customers",
    () => T("Customer view", "የደንበኛ እይታ"),
    "customer.view",
    null,
    () => {
      const personal = P.can("customer.personal");
      return `
      <div class="page wide stack">
        <div class="row between"><h1>${T("Customer", "ደንበኛ")}</h1><input class="input" style="max-width:280px" placeholder="${T("Search name, phone or deal code", "ስም፣ ስልክ ወይም የስምምነት ኮድ ፈልግ")}" /></div>
        <div class="card row"><div class="avatar">DE</div><div class="grow"><strong>${d.seller}</strong><div class="small muted">${T("Business · member since Mar 2026 · Addis Ababa", "ንግድ · ከመጋቢት 2026 ጀምሮ አባል · አዲስ አበባ")}</div></div>${chip("ok", T("Business verified (B1)", "ንግዱ የተረጋገጠ (B1)"))}</div>
        <div class="grid c4">
          ${stat(T("Completed deals", "የተጠናቀቁ ስምምነቶች"), "128")}
          ${stat(T("Held now", "አሁን የተያዘ"), etb(15400000))}
          ${stat(T("Disputes", "ክርክሮች"), "1", T("0.8%, none lost", "0.8%"))}
          ${stat(T("Risk flags", "የስጋት ምልክቶች"), "0")}
        </div>
        <div class="grid c2">
          ${card(
            T("Identity and payout", "ማንነትና የክፍያ ሒሳብ"),
            `${kv([
              [T("Trade licence", "የንግድ ፈቃድ"), personal ? "MT/AA/2/0012345/2015" : "••••••••••2345"],
              [T("Tax number", "የግብር ቁጥር"), personal ? "0012345678" : "••••••5678"],
              [T("Owner", "ባለቤት"), personal ? "Owner Sample (L1)" : "••••• •••••• (L1)"],
              [T("Payout account", "የክፍያ ሒሳብ"), "CBE ••••4821"],
            ])}${personal ? `<p class="xs muted" style="margin-top:var(--space-2)">${T("You are seeing full details. This view is recorded with your reason.", "ሙሉ ዝርዝር እያዩ ነው። ይህ እይታ ከምክንያትዎ ጋር ተመዝግቧል።")}</p>` : `<p class="xs muted" style="margin-top:var(--space-2)">${T("Your role sees masked details only.", "የእርስዎ ሚና የተሸፈነ ዝርዝር ብቻ ያያል።")}</p>`}`,
          )}
          ${card(
            T("Limits", "ገደቦች"),
            kv([
              [T("Level", "ደረጃ"), "B1"],
              [T("Largest deal", "ትልቁ ስምምነት"), etb(500000000)],
              [T("Used this month", "በዚህ ወር ጥቅም ላይ የዋለ"), `${etb(84250000)} / ${etb(5000000000)}`],
            ]),
          )}
        </div>
        ${card(
          T("Recent deals", "የቅርብ ጊዜ ስምምነቶች"),
          table(
            [T("Code", "ኮድ"), T("Item", "ዕቃ"), T("Other side", "ሌላው ወገን"), T("Amount", "መጠን"), T("Status", "ሁኔታ")],
            [
              [`<a class="mono" href="#/admin/case">${d.code}</a>`, d.item, d.buyer, etb(d.amount), P.dealChip("DISPUTED")],
              [`<a class="mono" href="#/admin/deal">ESC-9XTR-41MM</a>`, T("Samsung A55", "ሳምሰንግ A55"), "Meron G.", etb(3650000), P.dealChip("COMPLETED")],
              [
                `<a class="mono" href="#/admin/deal">ESC-2QPL-88AD</a>`,
                T("Office chairs x 12", "የቢሮ ወንበሮች x 12"),
                "Sample Trading PLC",
                etb(9600000),
                P.dealChip("INSPECTING"),
              ],
            ],
            [3],
          ),
        )}
      </div>`;
    },
  );

  P.adminScreen(
    "/admin/payouts",
    () => T("Payouts", "ክፍያዎች"),
    "payout.view",
    "payout.act",
    () => `
    <div class="page wide stack">
      <div class="row between"><h1>${T("Payouts", "ክፍያዎች")}</h1>${P.payoutsPaused ? chip("danger", T("Paused", "ቆሟል")) : chip("ok", T("Running", "እየሄደ ነው"))}</div>
      <div class="grid c4">
        ${stat(T("Queued", "በወረፋ"), "14", etb(128450000))}
        ${stat(T("In transit", "በመንገድ ላይ"), "6", T("Oldest: 9 minutes", "የቆየው፦ 9 ደቂቃ"))}
        ${stat(T("Paid today", "ዛሬ የተከፈለ"), "212", etb(1904300000))}
        ${stat(T("Failed", "ያልተሳኩ"), "1", T("Needs attention", "ትኩረት ይፈልጋል"))}
      </div>
      ${card(
        T("Needs attention", "ትኩረት የሚፈልጉ"),
        table(
          [T("Deal", "ስምምነት"), T("To", "ለ"), T("Amount", "መጠን"), T("Problem", "ችግር"), ""],
          [
            [
              "ESC-8LLW-20PA",
              "Abebe Sample · CBE ••••1190",
              etb(2150000),
              T("Bank rejected: account closed. Tried 3 times.", "ባንኩ ውድቅ አድርጓል፦ ሒሳቡ ተዘግቷል።"),
              say(T("Ask for a new account", "አዲስ ሒሳብ ጠይቅ"), T("The seller was asked to add a new account", "ሻጩ አዲስ ሒሳብ እንዲያክል ተጠይቋል"), "btn-sm"),
            ],
          ],
          [2],
        ),
      )}
      ${card(
        T("In transit", "በመንገድ ላይ"),
        table(
          [T("Deal", "ስምምነት"), T("To", "ለ"), T("Amount", "መጠን"), T("Sent", "የተላከበት"), T("Our reference", "የእኛ ማጣቀሻ")],
          [
            ["ESC-9XTR-41MM", `${d.seller} · CBE ••••4821`, etb(3587037), T("2 min ago", "ከ2 ደቂቃ በፊት"), '<span class="mono">TRF-8851-CD07</span>'],
            ["ESC-3RRT-55NB", "Meron G. · telebirr ••••412", etb(840000), T("9 min ago", "ከ9 ደቂቃ በፊት"), '<span class="mono">TRF-8850-BC41</span>'],
          ],
          [2],
        ),
      )}
      <section class="card stack act-only">
        <h2>${T("Emergency control", "የአደጋ ጊዜ መቆጣጠሪያ")}</h2>
        <p class="small muted">${T("Pausing stops every payout and refund from being sent. Deals, payments in and disputes keep working.", "ማቆም ሁሉንም ክፍያና ተመላሽ ከመላክ ያግዳል። ስምምነቶች፣ ገቢ ክፍያዎችና ክርክሮች ይቀጥላሉ።")}</p>
        <div>${act(P.payoutsPaused ? T("Resume payouts", "ክፍያዎችን ቀጥል") : T("Pause all payouts", "ሁሉንም ክፍያዎች አቁም"), "ask-pause", P.payoutsPaused ? "btn-primary" : "btn-danger")}</div>
      </section>
    </div>`,
  );

  P.adminScreen(
    "/admin/risk",
    () => T("Risk alerts", "የስጋት ማንቂያዎች"),
    "risk.view",
    "risk.act",
    () => `
    <div class="page wide stack">
      <h1>${T("Risk alerts", "የስጋት ማንቂያዎች")}</h1>
      ${banner("warn", T("Do not tell a customer that their account or deal is under review. Use the standard wording in the case notes.", "መለያቸው ወይም ስምምነታቸው በግምገማ ላይ መሆኑን ለደንበኛ አይንገሩ።"), "lock")}
      ${card(
        T("Open alerts", "ክፍት ማንቂያዎች"),
        table(
          [T("Rule", "ደንብ"), T("Subject", "ጉዳይ"), T("What was seen", "የታየው"), T("Waiting", "የቆየበት"), ""],
          [
            [
              T("Same two parties, back and forth", "ተመሳሳይ ሁለት ወገኖች፣ ወዲያ ወዲህ"),
              "Sample A ⇄ Sample B",
              T("6 deals in 3 days, each just under the L1 limit", "በ3 ቀን 6 ስምምነቶች፣ እያንዳንዱ ከL1 ገደብ ትንሽ በታች"),
              "26h",
              say(T("Freeze and review", "አግድና ገምግም"), T("Holdings frozen. Case opened.", "ገንዘቡ ታግዷል።"), "btn-sm btn-danger"),
            ],
            [
              T("New account, large deal", "አዲስ መለያ፣ ትልቅ ስምምነት"),
              "Sample C",
              T("Account 2 hours old, deal of ETB 190,000.00", "መለያው 2 ሰዓት፣ ስምምነቱ 190,000.00 ብር"),
              "5h",
              say(T("Ask for more checks", "ተጨማሪ ማረጋገጫ ጠይቅ"), T("The customer was asked for more information", "ደንበኛው ተጨማሪ መረጃ ተጠይቋል"), "btn-sm"),
            ],
            [
              T("Payer name does not match buyer", "የከፋዩ ስም ከገዢው ጋር አይመሳሰልም"),
              "ESC-6TTY-18QA",
              T("Paid from an account in another name", "በሌላ ስም ካለ ሒሳብ ተከፍሏል"),
              "3h",
              say(T("Hold and ask", "አቆይና ጠይቅ"), T("Holding kept frozen. Buyer asked to explain.", "ገንዘቡ ታግዶ ቆይቷል።"), "btn-sm"),
            ],
          ],
        ),
      )}
      ${card(
        T("Case notes", "የጉዳይ ማስታወሻዎች"),
        `${field(T("Note (staff only)", "ማስታወሻ (ለሠራተኞች ብቻ)"), `<textarea class="input">${T("Pattern looks like structuring. Checking whether the two accounts share a device.", "ንድፉ ገደብን ለማለፍ የተደረገ ይመስላል።")}</textarea>`)}
         <div class="row" style="margin-top:var(--space-3)">${say(T("Save note", "ማስታወሻ አስቀምጥ"), T("Note saved", "ማስታወሻው ተቀምጧል"), "btn-sm")}${say(T("Prepare a report for the authority", "ለባለሥልጣኑ ሪፖርት አዘጋጅ"), T("Report draft created for compliance review", "የሪፖርት ረቂቅ ተፈጥሯል"), "btn-sm")}</div>`,
      )}
    </div>`,
  );

  P.adminScreen(
    "/admin/staff",
    () => T("Staff and roles", "ሠራተኞችና ሚናዎች"),
    "staff.view",
    "staff.manage",
    () => {
      const roles = P.roles();
      const ids = Object.keys(roles);
      const rows = [
        [T("See queues and overview", "ወረፋዎችንና አጠቃላይ እይታን ማየት"), "queue.view", null],
        [T("Dispute cases", "የክርክር ጉዳዮች"), "case.view", "case.decide"],
        [T("Identity reviews", "የማንነት ግምገማዎች"), "identity.view", "identity.decide"],
        [T("Customer personal details", "የደንበኛ የግል ዝርዝር"), "customer.view", "customer.personal"],
        [T("Payouts and the pause switch", "ክፍያዎችና የማቆሚያ ቁልፍ"), "payout.view", "payout.act"],
        [T("Ledger and reconciliation", "መዝገብና ማስታረቅ"), "recon.view", "recon.act"],
        [T("Second-person approvals", "የሁለተኛ ሰው ፈቃዶች"), "approvals.view", "approvals.act"],
        [T("Risk alerts", "የስጋት ማንቂያዎች"), "risk.view", "risk.act"],
        [T("Rules: limits, fees, timers", "ደንቦች፦ ገደቦች፣ ክፍያዎች፣ ጊዜዎች"), "rules.view", "rules.edit"],
        [T("Staff and roles", "ሠራተኞችና ሚናዎች"), "staff.view", "staff.manage"],
        [T("Audit log", "የኦዲት መዝገብ"), "audit.view", null],
      ];
      const cell = (role, view, actPerm) => {
        if (actPerm && P.perms[actPerm].includes(role)) return `<span class="perm-act">${T("Act", "ተግባር")}</span>`;
        if (P.perms[view].includes(role)) return `<span class="perm-view">${T("View", "እይታ")}</span>`;
        return `<span class="perm-none">—</span>`;
      };
      return `
      <div class="page wide stack">
        <div class="row between"><h1>${T("Staff and roles", "ሠራተኞችና ሚናዎች")}</h1>${say(`${icon("plus")} ${T("Invite staff", "ሠራተኛ ጋብዝ")}`, T("Invitation sent", "ግብዣ ተልኳል"), "btn-primary btn-sm")}</div>
        ${card(
          T("Staff", "ሠራተኞች"),
          table(
            [T("Person", "ሰው"), T("Role", "ሚና"), T("Sign-in", "መግቢያ"), T("Last active", "መጨረሻ የነበረበት"), ""],
            [
              ["Admin Sample", chip("ok plain", roles.admin), T("Security key", "የደህንነት ቁልፍ"), T("Now", "አሁን"), ""],
              [
                "Dispute Sample",
                chip("plain", roles.disputes),
                T("Fingerprint", "የጣት አሻራ"),
                T("12 min ago", "ከ12 ደቂቃ በፊት"),
                say(T("Change role", "ሚና ቀይር"), T("Role change sent for approval", "የሚና ለውጥ ለፈቃድ ተልኳል"), "btn-sm"),
              ],
              [
                "Finance Sample",
                chip("plain", roles.finance),
                T("Fingerprint", "የጣት አሻራ"),
                T("1 hour ago", "ከ1 ሰዓት በፊት"),
                say(T("Change role", "ሚና ቀይር"), T("Role change sent for approval", "የሚና ለውጥ ለፈቃድ ተልኳል"), "btn-sm"),
              ],
              [
                "Compliance Sample",
                chip("plain", roles.compliance),
                T("Fingerprint", "የጣት አሻራ"),
                T("Yesterday", "ትናንት"),
                say(T("Change role", "ሚና ቀይር"), T("Role change sent for approval", "የሚና ለውጥ ለፈቃድ ተልኳል"), "btn-sm"),
              ],
              [
                "Support Sample",
                chip("plain", roles.support),
                T("Fingerprint", "የጣት አሻራ"),
                T("3 min ago", "ከ3 ደቂቃ በፊት"),
                say(T("Change role", "ሚና ቀይር"), T("Role change sent for approval", "የሚና ለውጥ ለፈቃድ ተልኳል"), "btn-sm"),
              ],
            ],
          ),
        )}
        <section class="card">
          <h2>${T("What each role can do", "እያንዳንዱ ሚና ማድረግ የሚችለው")}</h2>
          <p class="small muted">${T("View means read only. Act means the role can decide or change. Nobody can approve an action they created.", "እይታ ማለት ማንበብ ብቻ ነው። ተግባር ማለት ሚናው መወሰን ወይም መቀየር ይችላል።")}</p>
          <div class="tablewrap" style="margin-top:var(--space-3)"><table class="matrix">
            <thead><tr><th>${T("Area", "ክፍል")}</th>${ids.map((r) => `<th>${roles[r]}</th>`).join("")}</tr></thead>
            <tbody>${rows.map(([label, view, actPerm]) => `<tr><td>${label}</td>${ids.map((r) => `<td>${cell(r, view, actPerm)}</td>`).join("")}</tr>`).join("")}</tbody>
          </table></div>
        </section>
      </div>`;
    },
  );

  P.adminScreen(
    "/admin/audit",
    () => T("Audit log", "የኦዲት መዝገብ"),
    "audit.view",
    null,
    () => `
    <div class="page wide stack">
      <h1>${T("Audit log", "የኦዲት መዝገብ")}</h1>
      <div class="card stack">
        <div class="row">
          <input class="input grow" placeholder="${T("Search person, deal code or action", "ሰው፣ የስምምነት ኮድ ወይም እርምጃ ፈልግ")}" />
          <select class="input" style="width:auto"><option>${T("All actions", "ሁሉም እርምጃዎች")}</option><option>${T("Money", "ገንዘብ")}</option><option>${T("Personal data viewed", "የታየ የግል መረጃ")}</option><option>${T("Rules and roles", "ደንቦችና ሚናዎች")}</option></select>
          ${say(T("Export", "ላክ"), T("Export started", "መላክ ተጀምሯል"))}
        </div>
        ${table(
          [T("Time", "ጊዜ"), T("Who", "ማን"), T("Action", "እርምጃ"), T("Subject", "ጉዳይ"), T("Detail", "ዝርዝር")],
          [
            ["2 Dec 12:04", "Dispute Sample", T("Opened case", "ጉዳይ ከፍቷል"), d.code, T("Agreement tab viewed", "የስምምነት ትር ታይቷል")],
            [
              "2 Dec 11:52",
              "Identity Sample",
              T("Viewed personal data", "የግል መረጃ አይቷል"),
              "Kebede A.",
              T("Reason: payout account name mismatch", "ምክንያት፦ የሒሳብ ስም አለመመሳሰል"),
            ],
            ["2 Dec 11:30", "Finance Sample", T("Created payout approval", "የክፍያ ፈቃድ ፈጥሯል"), "ESC-2QPL-88AD", etb(9600000)],
            ["2 Dec 09:14", "Admin Sample", T("Approved payout", "ክፍያ አጽድቋል"), "ESC-7HHK-02LM", etb(18400000)],
            ["2 Dec 09:00", T("System", "ሥርዓቱ"), T("Ledger checks passed", "የመዝገብ ፍተሻዎች አልፈዋል"), "—", T("6 of 6", "ከ6 6")],
            ["1 Dec 17:20", "Admin Sample", T("Drafted rule set v8", "የደንብ ስብስብ v8 አርቅቋል"), "rules", T("Review threshold changed", "የግምገማ ገደብ ተለውጧል")],
          ],
        )}
        <p class="xs muted">${T("Each entry is chained to the one before it, so a removed or altered entry would be detected. Nobody, including administrators, can edit this log.", "እያንዳንዱ ግቤት ከቀደመው ጋር የተሳሰረ ስለሆነ የተወገደ ወይም የተቀየረ ግቤት ይታወቃል።")}</p>
      </div>
    </div>`,
  );
})();
