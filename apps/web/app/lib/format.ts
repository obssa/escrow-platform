import { formatMoney, fromJson, TERMS_CHECK_CODES, type TermsCheckCode } from "@escrow/domain";
import type { Lang } from "./i18n.js";

/** "ETB 58,000.00" from an API amount (whole santim as a string). Shows a dash for anything unreadable rather than a wrong number. */
export function birr(value: { readonly amount: string; readonly currency: string } | null | undefined): string {
  if (value === null || value === undefined) return "—";
  const money = fromJson(value);
  return money.ok ? formatMoney(money.value) : "—";
}

const GREGORIAN: Readonly<Record<Lang, Intl.DateTimeFormat>> = {
  en: new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Africa/Addis_Ababa" }),
  // In Amharic in figures only (30/11/2026, 10:00), so no Latin month name appears; the time stays on the 24-hour clock.
  am: new Intl.DateTimeFormat("en-GB", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone: "Africa/Addis_Ababa",
  }),
};
const ETHIOPIAN: Readonly<Record<Lang, Intl.DateTimeFormat>> = {
  en: new Intl.DateTimeFormat("en-GB-u-ca-ethiopic", { day: "numeric", month: "long", year: "numeric", timeZone: "Africa/Addis_Ababa" }),
  am: new Intl.DateTimeFormat("am-ET-u-ca-ethiopic", { day: "numeric", month: "long", year: "numeric", timeZone: "Africa/Addis_Ababa" }),
};

/**
 * A date in both calendars, as every date must be shown (docs/05, principle 10). Addis Ababa time. In Amharic the
 * Ethiopian month has its Amharic name; the time stays on the 24-hour international clock (docs/05, section 6).
 */
export function bothCalendars(at: number, lang: Lang = "en"): { readonly gregorian: string; readonly ethiopian: string } {
  const date = new Date(at);
  // The era name ("AM", Amete Mihret) is left out: next to a time it reads as "morning".
  const ethiopianDate = ETHIOPIAN[lang]
    .formatToParts(date)
    .filter((part) => part.type !== "era")
    .map((part) => part.value)
    .join("")
    .trim();
  return { gregorian: GREGORIAN[lang].format(date), ethiopian: ethiopianDate };
}

/** A date as one line of text, in both calendars: in English the Gregorian first, in Amharic the Ethiopian first. */
export function whenText(at: number, lang: Lang = "en"): string {
  const both = bothCalendars(at, lang);
  return lang === "am" ? `${both.ethiopian} (${both.gregorian})` : `${both.gregorian} (${both.ethiopian})`;
}

export type Tone = "held" | "ok" | "danger" | "info" | "muted";

const TONE: Readonly<Record<string, Tone>> = {
  DRAFT: "muted",
  PROPOSED: "info",
  AGREED: "info",
  ACTIVE: "held",
  DELIVERED: "held",
  INSPECTING: "held",
  RETURNING: "held",
  DISPUTED: "danger",
  ACCEPTED: "ok",
  COMPLETED: "ok",
  CANCELLED: "muted",
  EXPIRED: "muted",
};

/** One wording per deal state, the same on every screen (docs/05, status chip), in each language. */
export const STATUS_LABEL: Readonly<Record<Lang, Readonly<Record<string, string>>>> = {
  en: {
    DRAFT: "Draft",
    PROPOSED: "Waiting for agreement",
    AGREED: "Agreed, waiting for payment",
    ACTIVE: "Money held",
    DELIVERED: "Delivered",
    INSPECTING: "Buyer is checking",
    RETURNING: "Being returned",
    DISPUTED: "Problem reported, money frozen",
    ACCEPTED: "Money released",
    COMPLETED: "Completed",
    CANCELLED: "Cancelled",
    EXPIRED: "Expired",
  },
  am: {
    DRAFT: "ረቂቅ",
    PROPOSED: "ስምምነት እየተጠበቀ ነው",
    AGREED: "ተስማምተዋል፣ ክፍያ እየተጠበቀ ነው",
    ACTIVE: "ገንዘቡ ተይዟል",
    DELIVERED: "ደርሷል",
    INSPECTING: "ገዢው እየፈተሸ ነው",
    RETURNING: "እየተመለሰ ነው",
    DISPUTED: "ችግር ተነስቷል፣ ገንዘቡ ታግዷል",
    ACCEPTED: "ገንዘቡ ተለቋል",
    COMPLETED: "ተጠናቋል",
    CANCELLED: "ተሰርዟል",
    EXPIRED: "ጊዜው አልፏል",
  },
};

export function status(state: string, lang: Lang = "en"): { readonly label: string; readonly tone: Tone } {
  return { label: Object.hasOwn(STATUS_LABEL[lang], state) ? (STATUS_LABEL[lang][state] ?? state) : state, tone: TONE[state] ?? "muted" };
}

/** The six key points and what confirming each one means (docs/08, section 5), in each language. */
export const KEY_POINTS_TEXT: Readonly<Record<Lang, Readonly<Record<string, { readonly title: string; readonly detail: string }>>>> = {
  en: {
    price: { title: "The price", detail: "I know what the buyer pays and what the seller receives after fees." },
    item: { title: "The item", detail: "I know exactly what must be delivered and that it must pass every point the buyer will check." },
    deadline: { title: "The deadline", detail: "I know the delivery deadline and what happens if it is missed." },
    release: { title: "When money is released", detail: "I know when and how the money is released, including when it is released automatically." },
    problem: { title: "If there is a problem", detail: "I know that reporting a problem freezes the money until it is decided." },
    safety: { title: "Staying safe", detail: "I will hand over only after the deal shows Money held, and I will never pay outside this service." },
  },
  am: {
    price: { title: "ዋጋው", detail: "ገዢው ምን እንደሚከፍልና ሻጩ ከአገልግሎት ክፍያው በኋላ ምን እንደሚቀበል አውቃለሁ።" },
    item: { title: "ዕቃው", detail: "በትክክል ምን መድረስ እንዳለበትና ገዢው የሚፈትሻቸውን ነጥቦች በሙሉ ማሟላት እንዳለበት አውቃለሁ።" },
    deadline: { title: "የመጨረሻ ቀኑ", detail: "የማድረሻውን የመጨረሻ ቀን፣ ካለፈም ምን እንደሚሆን አውቃለሁ።" },
    release: { title: "ገንዘቡ መቼ እንደሚለቀቅ", detail: "ገንዘቡ መቼና እንዴት እንደሚለቀቅ፣ በራሱ የሚለቀቅበትንም ጊዜ ጨምሮ አውቃለሁ።" },
    problem: { title: "ችግር ቢፈጠር", detail: "ችግር ማሳወቅ ውሳኔ እስኪሰጥ ድረስ ገንዘቡን እንደሚያግድ አውቃለሁ።" },
    safety: { title: "ደህንነትዎን መጠበቅ", detail: "ዕቃውን የማስረክበው ስምምነቱ «ገንዘቡ ተይዟል» ካሳየ በኋላ ብቻ ነው፤ ከዚህ አገልግሎት ውጭም ፈጽሞ አልከፍልም።" },
  },
};

/** The English text, for code not yet given the reader's language. */
export const KEY_POINT_TEXT = KEY_POINTS_TEXT.en;

/** Plain-language messages for each refusal code the API can give, in each language (a test checks both are complete). */
export const PROBLEMS: Readonly<Record<Lang, Readonly<Record<string, string>>>> = {
  en: {
    POINTS_NOT_CONFIRMED: "Confirm every key point before accepting.",
    ACCEPTANCE_WINDOW_CLOSED: "The time to accept these terms has passed.",
    FUNDING_WINDOW_CLOSED: "The time to pay for this deal has passed.",
    FUNDING_PAUSED: "Paying is paused for a while. Nothing was taken; try again later.",
    INVALID_TERMS: "Some of the terms need fixing.",
    OVER_LIMITS: "This deal is over a limit.",
    UNKNOWN_PARTY: "We could not find the other person. Check the name.",
    SAME_PARTY: "You cannot make a deal with yourself.",
    COUNTERPARTY_IS_ORGANISATION: "To buy from a business, use its payment link.",
    ORGANISATION_SELLS_ONLY: "A business can only sell in a deal.",
    NOT_FOR_ORGANISATIONS: "This cannot be done for a business.",
    ORGANISATIONS_TEST_ONLY: "Businesses can be made only in test mode for now.",
    LINK_DISABLED: "This payment link is switched off, so it cannot be changed.",
    LINK_UNAVAILABLE: "This payment link is not taking new deals.",
    QUOTE_CHANGED: "What you would pay has changed. Read it again before you buy.",
    UNPAID_DEAL_OPEN: "You already have a deal from this link that is not paid yet. Pay or cancel that one first.",
    LINK_TERMS_FIXED: "A deal made from a payment link keeps the link's terms. If they do not suit you, cancel it before paying.",
    QUOTE_REFUSED: "After the fee, the seller would receive nothing. Raise the price.",
    WRONG_STATE: "This deal has moved on. The page now shows where it is.",
    PROVIDER_UNAVAILABLE: "The payment service did not answer. Try again in a moment.",
    API_UNAVAILABLE: "The service could not be reached. Try again in a moment.",
    IDEMPOTENCY_KEY_REUSED: "This form was already used. Reload the page and try again.",
    INVALID_REQUEST: "Some of the details are not in the expected form.",
    TERMS_CHANGED: "The terms changed since you opened this page. Read them again before you confirm.",
    ONLY_THE_BUYER_PAYS: "Only the buyer can pay for this deal.",
    ONLY_THE_SELLER_DELIVERS: "Only the seller can mark the deal delivered.",
    ONLY_THE_BUYER_ACCEPTS: "Only the buyer can accept the delivery.",
    UNAUTHENTICATED: "Sign in again.",
    NOT_FOUND: "This deal could not be found.",
    NEEDS_BOTH_SIDES: "The money is already held. Ask the other side to agree to cancel.",
    MONEY_NOT_SIMPLY_HELD: "Part of the money is under review, so the deal cannot be cancelled this way.",
    NOT_CANCELLABLE: "This deal can no longer be cancelled.",
    PROVIDER_UNANSWERED: "We could not check with the payment provider whether the buyer has paid. Try again in a minute.",
    PAYMENT_JUST_STARTED: "A payment was just started. Try again in a moment.",
    OTHER_SIDE_ASKED: "The other side has already asked to cancel. Answer their request above.",
    REQUEST_CLOSED: "This request to cancel is no longer open.",
    REQUEST_NOT_FOUND: "This request to cancel could not be found.",
    ONLY_THE_OTHER_SIDE_ANSWERS: "Only the other side can answer this request.",
    ONLY_THE_ASKER_WITHDRAWS: "Only the side that asked can withdraw this request.",
    HANDOVER_LOCKED: "Too many wrong codes. The buyer needs to get a new code.",
    HANDOVER_CODES_EXHAUSTED: "Too many codes were asked for on this deal. We will look at it and contact you.",
    NO_CODE_ISSUED: "The buyer has not got a handover code yet.",
    USE_THE_HANDOVER_CODE: "This deal is handed over in person: enter the buyer's code instead.",
    NOT_IN_PERSON: "This deal is not handed over in person.",
    ONLY_THE_BUYER_GETS_THE_CODE: "Only the buyer can get the handover code.",
    ONLY_THE_SELLER_ENTERS_THE_CODE: "Only the seller can enter the handover code.",
    // Disputes: say what changed, never "try again", so nobody answers something they have not read.
    OFFER_CLOSED: "That offer changed or was withdrawn. Read what is on offer now before you answer.",
    OFFER_NOT_FOUND: "That offer is no longer open. Read what is on offer now before you answer.",
    ONLY_THE_MAKER_WITHDRAWS: "Only the side that made the offer can withdraw it.",
    NO_DISPUTE_TO_SETTLE: "The time to agree is over. A case handler is deciding.",
    NEGOTIATION_OVER: "The time to agree is over. A case handler is deciding.",
    NOT_NEGOTIATING: "The time to agree is over. A case handler is deciding.",
    MONEY_NOT_FROZEN: "The money is no longer held for this dispute. The page now shows where it is.",
    NOT_DISPUTABLE: "This deal cannot be disputed now: it is not paid, it is settled, or a dispute is already open.",
    ONLY_THE_BUYER_NOW: "While the buyer checks the item, only the buyer can report a problem.",
    CHECKING_TIME_OVER: "The time to check the item is over, and the money is released to the seller by itself.",
    MONEY_NOT_HELD: "Part of the money is not simply held, so a problem cannot be reported this way.",
    REASON_NOT_FOR_YOUR_SIDE: "Choose one of the reasons offered to you.",
    UNKNOWN_POINT: "Choose one of the agreed points.",
    NO_DECISION_TO_APPEAL: "There is no decision to appeal yet.",
    NOT_APPEALABLE: "This decision can no longer be appealed.",
    APPEAL_TIME_OVER: "The time to appeal is over. The decision is being carried out.",
    APPEALS_NOT_ALLOWED: "Decisions on this deal cannot be appealed.",
    // Agreeing and paying.
    ALREADY_ACCEPTED: "You have already accepted these terms.",
    UNKNOWN_KEY_POINT: "That key point is not one of the six.",
    SAME_TERMS: "These are the terms already agreed. Change something first.",
    PROVIDER_REFUSED: "The payment service refused. Try another way to pay, or try later.",
    RULES_UNAVAILABLE: "The service is not ready for this right now. Try again in a few minutes.",
    NOT_READY: "The service is starting. Try again in a moment.",
    FORBIDDEN: "You are not allowed to do this.",
    NOT_LOCAL: "This test service answers only on the computer it runs on.",
    ALREADY_MEMBER: "You are already a member of this business.",
    INVITE_INVALID: "This invitation does not work: it was used, withdrawn or has run out. Ask for a new one.",
    STATEMENT_TOO_LARGE: "That period has too many rows for one file. Choose a shorter period.",
    NOT_FOR_API_KEYS: "An API key cannot do this. Sign in and do it yourself.",
    WEBHOOKS_UNAVAILABLE: "Webhooks are not set up on this service yet.",
    TELEGRAM_UNAVAILABLE: "Telegram is not set up on this service yet.",
    TOO_MANY_LINK_CODES: "Too many Telegram links were asked for. Wait ten minutes, then try again.",
    TELEGRAM_DATA_INVALID: "Telegram's details could not be checked. Open the app from the bot again.",
    TELEGRAM_NOT_LINKED: "This Telegram account is not linked yet. Link it from your account page in the web app.",
    WEBHOOK_ADDRESS_REFUSED: "That address cannot receive webhooks. Use an https address, by name, on the public internet.",
    WEBHOOK_LIMIT: "Your organisation has as many webhook addresses as it may. Switch one off first.",
    LAST_OWNER: "A business always keeps at least one owner. Make someone else an owner first.",
    IDEMPOTENCY_KEY_INVALID: "This form is out of date. Reload the page and try again.",
    TEST_ACTION_REFUSED: "The test payment service refused this.",
    // Signing in (docs/adr/0005-sign-in.md).
    DEVICE_UNKNOWN: "This device is not signed up yet. Sign in with your phone number.",
    INVALID_PHONE: "Enter an Ethiopian mobile number, for example 0911 23 45 67.",
    TOO_MANY_CODES: "Too many codes were asked for this number. Wait a few minutes, then ask again.",
    SMS_UNAVAILABLE: "The code could not be sent just now. Try again in a minute.",
    CODE_WRONG: "That code is not right. Check the SMS and try again.",
    CODE_EXPIRED: "That code has expired or been used up. Ask for a new one.",
    PROOF_INVALID: "Too much time has passed. Ask for a new code.",
    WEAK_PIN: "Choose six digits that are not easy to guess, not 123456 or 111111.",
    PIN_WRONG: "That PIN is not right.",
    PIN_LOCKED: "Too many wrong PINs. Wait 15 minutes, then try again.",
    PIN_BLOCKED: "Your PIN is blocked after too many wrong tries. Contact support to unblock it.",
    NO_SESSION: "Sign in with your phone number and PIN to do this.",
    STEP_UP_NEEDED: "Enter your PIN to confirm this.",
    PASSKEY_REFUSED: "That passkey could not be checked. Try again, or sign in with your phone number.",
    CHALLENGE_EXPIRED: "That took too long. Try again.",
    TOO_MANY_REQUESTS: "Too many tries from here. Wait a few minutes, then try again.",
    MISCONFIGURED: "Signing in is not working just now. Try again later.",
  },
  am: {
    POINTS_NOT_CONFIRMED: "ከመቀበልዎ በፊት እያንዳንዱን ዋና ነጥብ ያረጋግጡ።",
    ACCEPTANCE_WINDOW_CLOSED: "እነዚህን ውሎች የመቀበያ ጊዜው አልፏል።",
    FUNDING_WINDOW_CLOSED: "ለዚህ ስምምነት የመክፈያ ጊዜው አልፏል።",
    FUNDING_PAUSED: "ክፍያ ለጊዜው ቆሟል። ምንም አልተወሰደም፤ ቆይተው እንደገና ይሞክሩ።",
    INVALID_TERMS: "አንዳንድ ውሎች መስተካከል አለባቸው።",
    OVER_LIMITS: "ይህ ስምምነት ከገደብ በላይ ነው።",
    UNKNOWN_PARTY: "ሌላኛውን ሰው ማግኘት አልቻልንም። ስሙን ያረጋግጡ።",
    SAME_PARTY: "ከራስዎ ጋር ስምምነት ማድረግ አይችሉም።",
    COUNTERPARTY_IS_ORGANISATION: "ከንግድ ለመግዛት የክፍያ ማስፈንጠሪያውን ይጠቀሙ።",
    ORGANISATION_SELLS_ONLY: "ንግድ በስምምነት ውስጥ ሻጭ ብቻ ሊሆን ይችላል።",
    NOT_FOR_ORGANISATIONS: "ይህ ለንግድ ሊደረግ አይችልም።",
    ORGANISATIONS_TEST_ONLY: "ለአሁን ንግዶች የሚፈጠሩት በሙከራ ሁነታ ብቻ ነው።",
    LINK_DISABLED: "ይህ የክፍያ ማስፈንጠሪያ ጠፍቷል፤ ሊቀየር አይችልም።",
    LINK_UNAVAILABLE: "ይህ የክፍያ ማስፈንጠሪያ አዲስ ስምምነቶችን አይቀበልም።",
    QUOTE_CHANGED: "የሚከፍሉት መጠን ተቀይሯል። ከመግዛትዎ በፊት እንደገና ያንብቡት።",
    UNPAID_DEAL_OPEN: "ከዚህ ማስፈንጠሪያ ያልተከፈለ ስምምነት አለዎት። መጀመሪያ ያንን ይክፈሉ ወይም ይሰርዙ።",
    LINK_TERMS_FIXED: "ከክፍያ ማስፈንጠሪያ የተደረገ ስምምነት የማስፈንጠሪያውን ውሎች ይይዛል። ካልተስማሙዎት ከመክፈልዎ በፊት ይሰርዙት።",
    QUOTE_REFUSED: "ከአገልግሎት ክፍያው በኋላ ሻጩ ምንም አይቀበልም ነበር። ዋጋውን ከፍ ያድርጉ።",
    WRONG_STATE: "ይህ ስምምነት ወደፊት ተሻግሯል። ገጹ አሁን ያለበትን ያሳያል።",
    PROVIDER_UNAVAILABLE: "የክፍያ አገልግሎቱ አልመለሰም። ትንሽ ቆይተው እንደገና ይሞክሩ።",
    API_UNAVAILABLE: "አገልግሎቱን ማግኘት አልተቻለም። ትንሽ ቆይተው እንደገና ይሞክሩ።",
    IDEMPOTENCY_KEY_REUSED: "ይህ ቅጽ አስቀድሞ ጥቅም ላይ ውሏል። ገጹን እንደገና ጭነው ይሞክሩ።",
    INVALID_REQUEST: "አንዳንድ ዝርዝሮች በሚጠበቀው መልክ አይደሉም።",
    TERMS_CHANGED: "ይህን ገጽ ከከፈቱ በኋላ ውሎቹ ተለውጠዋል። ከማረጋገጥዎ በፊት እንደገና ያንብቧቸው።",
    ONLY_THE_BUYER_PAYS: "ለዚህ ስምምነት መክፈል የሚችለው ገዢው ብቻ ነው።",
    ONLY_THE_SELLER_DELIVERS: "ስምምነቱን እንደደረሰ ምልክት ማድረግ የሚችለው ሻጩ ብቻ ነው።",
    ONLY_THE_BUYER_ACCEPTS: "ዕቃውን መቀበል የሚችለው ገዢው ብቻ ነው።",
    UNAUTHENTICATED: "እንደገና ይግቡ።",
    NOT_FOUND: "ይህ ስምምነት አልተገኘም።",
    NEEDS_BOTH_SIDES: "ገንዘቡ አስቀድሞ ተይዟል። ለመሰረዝ ሌላኛው ወገን እንዲስማማ ይጠይቁ።",
    MONEY_NOT_SIMPLY_HELD: "ከገንዘቡ የተወሰነው በግምገማ ላይ ስለሆነ ስምምነቱን በዚህ መንገድ መሰረዝ አይቻልም።",
    NOT_CANCELLABLE: "ይህን ስምምነት ከእንግዲህ መሰረዝ አይቻልም።",
    PROVIDER_UNANSWERED: "ገዢው መክፈሉን ከክፍያ አቅራቢው ጋር ማረጋገጥ አልቻልንም። ከአንድ ደቂቃ በኋላ እንደገና ይሞክሩ።",
    PAYMENT_JUST_STARTED: "ክፍያ አሁን ተጀምሯል። ትንሽ ቆይተው እንደገና ይሞክሩ።",
    OTHER_SIDE_ASKED: "ሌላኛው ወገን ለመሰረዝ አስቀድሞ ጠይቋል። ከላይ ላለው ጥያቄ መልስ ይስጡ።",
    REQUEST_CLOSED: "ይህ የመሰረዝ ጥያቄ ከእንግዲህ ክፍት አይደለም።",
    REQUEST_NOT_FOUND: "ይህ የመሰረዝ ጥያቄ አልተገኘም።",
    ONLY_THE_OTHER_SIDE_ANSWERS: "ለዚህ ጥያቄ መልስ መስጠት የሚችለው ሌላኛው ወገን ብቻ ነው።",
    ONLY_THE_ASKER_WITHDRAWS: "ይህን ጥያቄ ማንሳት የሚችለው የጠየቀው ወገን ብቻ ነው።",
    HANDOVER_LOCKED: "በጣም ብዙ የተሳሳቱ ኮዶች ገብተዋል። ገዢው አዲስ ኮድ ማግኘት አለበት።",
    HANDOVER_CODES_EXHAUSTED: "በዚህ ስምምነት ላይ በጣም ብዙ ኮዶች ተጠይቀዋል። እንመለከተዋለን፣ እናገኝዎታለን።",
    NO_CODE_ISSUED: "ገዢው እስካሁን የማስረከቢያ ኮድ አላገኘም።",
    USE_THE_HANDOVER_CODE: "ይህ ስምምነት በአካል ይረከባል፦ በምትኩ የገዢውን ኮድ ያስገቡ።",
    NOT_IN_PERSON: "ይህ ስምምነት በአካል የሚረከብ አይደለም።",
    ONLY_THE_BUYER_GETS_THE_CODE: "የማስረከቢያ ኮዱን ማግኘት የሚችለው ገዢው ብቻ ነው።",
    ONLY_THE_SELLER_ENTERS_THE_CODE: "የማስረከቢያ ኮዱን ማስገባት የሚችለው ሻጩ ብቻ ነው።",
    OFFER_CLOSED: "ያ ቅናሽ ተለውጧል ወይም ተነስቷል። ከመመለስዎ በፊት አሁን የቀረበውን ያንብቡ።",
    OFFER_NOT_FOUND: "ያ ቅናሽ ከእንግዲህ ክፍት አይደለም። ከመመለስዎ በፊት አሁን የቀረበውን ያንብቡ።",
    ONLY_THE_MAKER_WITHDRAWS: "ቅናሹን ማንሳት የሚችለው ያቀረበው ወገን ብቻ ነው።",
    NO_DISPUTE_TO_SETTLE: "የመስማሚያ ጊዜው አልቋል። የጉዳይ ተመልካች እየወሰነ ነው።",
    NEGOTIATION_OVER: "የመስማሚያ ጊዜው አልቋል። የጉዳይ ተመልካች እየወሰነ ነው።",
    NOT_NEGOTIATING: "የመስማሚያ ጊዜው አልቋል። የጉዳይ ተመልካች እየወሰነ ነው።",
    MONEY_NOT_FROZEN: "ገንዘቡ ለዚህ ክርክር ከእንግዲህ አልተያዘም። ገጹ አሁን ያለበትን ያሳያል።",
    NOT_DISPUTABLE: "ይህ ስምምነት አሁን ሊከራከርበት አይችልም፦ አልተከፈለም፣ ተጠናቋል፣ ወይም ክርክር አስቀድሞ ተከፍቷል።",
    ONLY_THE_BUYER_NOW: "ገዢው ዕቃውን እየፈተሸ ሳለ ችግር ማሳወቅ የሚችለው ገዢው ብቻ ነው።",
    CHECKING_TIME_OVER: "ዕቃውን የመፈተሻ ጊዜው አልቋል፣ ገንዘቡም በራሱ ለሻጩ ይለቀቃል።",
    MONEY_NOT_HELD: "ከገንዘቡ የተወሰነው በቀላሉ የተያዘ ስላልሆነ ችግርን በዚህ መንገድ ማሳወቅ አይቻልም።",
    REASON_NOT_FOR_YOUR_SIDE: "ለእርስዎ ከቀረቡት ምክንያቶች አንዱን ይምረጡ።",
    UNKNOWN_POINT: "ከተስማሙባቸው ነጥቦች አንዱን ይምረጡ።",
    NO_DECISION_TO_APPEAL: "ይግባኝ የሚባልበት ውሳኔ እስካሁን የለም።",
    NOT_APPEALABLE: "በዚህ ውሳኔ ላይ ከእንግዲህ ይግባኝ ማለት አይቻልም።",
    APPEAL_TIME_OVER: "የይግባኝ ጊዜው አልቋል። ውሳኔው እየተፈጸመ ነው።",
    APPEALS_NOT_ALLOWED: "በዚህ ስምምነት ላይ በተሰጡ ውሳኔዎች ይግባኝ ማለት አይቻልም።",
    ALREADY_ACCEPTED: "እነዚህን ውሎች አስቀድመው ተቀብለዋል።",
    UNKNOWN_KEY_POINT: "ያ ዋና ነጥብ ከስድስቱ አንዱ አይደለም።",
    SAME_TERMS: "እነዚህ አስቀድሞ የተስማሙባቸው ውሎች ናቸው። መጀመሪያ አንድ ነገር ይቀይሩ።",
    PROVIDER_REFUSED: "የክፍያ አገልግሎቱ አልተቀበለም። በሌላ መንገድ ይክፈሉ፣ ወይም ቆይተው ይሞክሩ።",
    RULES_UNAVAILABLE: "አገልግሎቱ አሁን ለዚህ ዝግጁ አይደለም። ከጥቂት ደቂቃዎች በኋላ እንደገና ይሞክሩ።",
    NOT_READY: "አገልግሎቱ እየጀመረ ነው። ትንሽ ቆይተው እንደገና ይሞክሩ።",
    FORBIDDEN: "ይህን ለማድረግ አልተፈቀደልዎትም።",
    NOT_LOCAL: "ይህ የሙከራ አገልግሎት የሚመልሰው በሚሠራበት ኮምፒውተር ላይ ብቻ ነው።",
    ALREADY_MEMBER: "የዚህ ንግድ አባል ነዎት።",
    INVITE_INVALID: "ይህ ግብዣ አይሰራም፤ ጥቅም ላይ ውሏል፣ ተነስቷል ወይም ጊዜው አልፏል። አዲስ ይጠይቁ።",
    STATEMENT_TOO_LARGE: "ያ ጊዜ ለአንድ ፋይል በጣም ብዙ ረድፎች አሉት። አጠር ያለ ጊዜ ይምረጡ።",
    NOT_FOR_API_KEYS: "የኤፒአይ ቁልፍ ይህን ማድረግ አይችልም። ገብተው ራስዎ ያድርጉት።",
    WEBHOOKS_UNAVAILABLE: "ዌብሁኮች በዚህ አገልግሎት ላይ ገና አልተዘጋጁም።",
    TELEGRAM_UNAVAILABLE: "ቴሌግራም በዚህ አገልግሎት ላይ ገና አልተዘጋጀም።",
    TOO_MANY_LINK_CODES: "በጣም ብዙ የቴሌግራም ማገናኛዎች ተጠይቀዋል። አሥር ደቂቃ ቆይተው እንደገና ይሞክሩ።",
    TELEGRAM_DATA_INVALID: "የቴሌግራም መረጃው ሊረጋገጥ አልቻለም። መተግበሪያውን ከቦቱ እንደገና ይክፈቱ።",
    TELEGRAM_NOT_LINKED: "ይህ የቴሌግራም መለያ ገና አልተገናኘም። በድረ ገጹ ላይ ከመለያዎ ገጽ ያገናኙት።",
    WEBHOOK_ADDRESS_REFUSED: "ያ አድራሻ ዌብሁኮችን መቀበል አይችልም። በስም የሆነ፣ በሕዝብ በይነመረብ ላይ ያለ የhttps አድራሻ ይጠቀሙ።",
    WEBHOOK_LIMIT: "ድርጅትዎ የሚፈቀደውን ያህል የዌብሁክ አድራሻዎች አሉት። መጀመሪያ አንዱን ያጥፉ።",
    LAST_OWNER: "አንድ ንግድ ቢያንስ አንድ ባለቤት ሊኖረው ይገባል። መጀመሪያ ሌላ ሰው ባለቤት ያድርጉ።",
    IDEMPOTENCY_KEY_INVALID: "ይህ ቅጽ ጊዜው ያለፈበት ነው። ገጹን እንደገና ጭነው ይሞክሩ።",
    TEST_ACTION_REFUSED: "የሙከራ ክፍያ አገልግሎቱ ይህን አልተቀበለም።",
    DEVICE_UNKNOWN: "ይህ መሳሪያ ገና አልተመዘገበም። በስልክ ቁጥርዎ ይግቡ።",
    INVALID_PHONE: "የኢትዮጵያ የሞባይል ቁጥር ያስገቡ፣ ለምሳሌ 0911 23 45 67።",
    TOO_MANY_CODES: "ለዚህ ቁጥር በጣም ብዙ ኮዶች ተጠይቀዋል። ጥቂት ደቂቃዎች ጠብቀው እንደገና ይጠይቁ።",
    SMS_UNAVAILABLE: "ኮዱ አሁን መላክ አልተቻለም። ከአንድ ደቂቃ በኋላ እንደገና ይሞክሩ።",
    CODE_WRONG: "ያ ኮድ ትክክል አይደለም። መልዕክቱን አይተው እንደገና ይሞክሩ።",
    CODE_EXPIRED: "ያ ኮድ ጊዜው አልፏል ወይም ተጠቅመውበታል። አዲስ ኮድ ይጠይቁ።",
    PROOF_INVALID: "በጣም ብዙ ጊዜ አልፏል። አዲስ ኮድ ይጠይቁ።",
    WEAK_PIN: "ለመገመት የማይቀሉ ስድስት አሃዞችን ይምረጡ፤ 123456 ወይም 111111 አይሆንም።",
    PIN_WRONG: "ያ ፒን ትክክል አይደለም።",
    PIN_LOCKED: "በጣም ብዙ የተሳሳቱ ፒኖች ገብተዋል። 15 ደቂቃ ጠብቀው እንደገና ይሞክሩ።",
    PIN_BLOCKED: "በብዙ የተሳሳቱ ሙከራዎች ምክንያት ፒንዎ ታግዷል። ለማስከፈት ድጋፍ ሰጪን ያግኙ።",
    NO_SESSION: "ይህን ለማድረግ በስልክ ቁጥርዎና በፒንዎ ይግቡ።",
    STEP_UP_NEEDED: "ይህን ለማረጋገጥ ፒንዎን ያስገቡ።",
    PASSKEY_REFUSED: "ያንን የይለፍ ቁልፍ ማረጋገጥ አልተቻለም። እንደገና ይሞክሩ፣ ወይም በስልክ ቁጥርዎ ይግቡ።",
    CHALLENGE_EXPIRED: "በጣም ብዙ ጊዜ ወስዷል። እንደገና ይሞክሩ።",
    TOO_MANY_REQUESTS: "ከዚህ በጣም ብዙ ሙከራዎች ተደርገዋል። ጥቂት ደቂቃዎች ጠብቀው እንደገና ይሞክሩ።",
    MISCONFIGURED: "መግባት አሁን እየሰራ አይደለም። ቆይተው እንደገና ይሞክሩ።",
  },
};

const SOMETHING_WRONG: Readonly<Record<Lang, string>> = { en: "Something went wrong. Try again.", am: "ችግር ተፈጥሯል። እንደገና ይሞክሩ።" };

export function problemMessage(code: string, lang: Lang = "en"): string {
  return PROBLEMS[lang][code] ?? SOMETHING_WRONG[lang];
}

/** Plain-language messages for each limit a deal can break. */
export function limitMessage(reason: { readonly code: string; readonly side?: string }, lang: Lang = "en"): string {
  if (lang === "am") {
    const who = reason.side === "buyer" ? "ገዢው" : reason.side === "seller" ? "ሻጩ" : "ይህ ስምምነት";
    const messages: Readonly<Record<string, string>> = {
      BELOW_MINIMUM: "ዋጋው ከሚፈቀደው ዝቅተኛ ስምምነት በታች ነው።",
      OVER_CATEGORY_LIMIT: "ዋጋው ለዚህ ዓይነት ዕቃ ከተወሰነው ገደብ በላይ ነው።",
      LEVEL_CANNOT_TRANSACT: `${who} እስካሁን ማንነቱን አላረጋገጠም።`,
      OVER_DEAL_LIMIT: `${who} በማረጋገጫ ደረጃው ይህን ያህል ትልቅ ስምምነት ማድረግ አይችልም።`,
      OVER_DAILY_LIMIT: `${who} የዛሬ ገደቡ ላይ ደርሷል።`,
      OVER_MONTHLY_LIMIT: `${who} የዚህ ወር ገደቡ ላይ ደርሷል።`,
      OVER_LAUNCH_CAP_DEAL: "አገልግሎቱ አዲስ እያለ ይህን ያህል ትልቅ ስምምነት ገና አይቀበልም።",
      OVER_LAUNCH_CAP_DAY: "አገልግሎቱ አዲስ እያለ የሁሉም ሰው የዕለት ድምር ገደብ ተደርሷል። ነገ እንደገና ይሞክሩ።",
    };
    return messages[reason.code] ?? "ይህ ስምምነት ከገደብ በላይ ነው።";
  }
  const who = reason.side === "buyer" ? "The buyer" : reason.side === "seller" ? "The seller" : "This deal";
  const messages: Readonly<Record<string, string>> = {
    BELOW_MINIMUM: "The price is below the smallest deal allowed.",
    OVER_CATEGORY_LIMIT: "The price is above the limit for this kind of item.",
    LEVEL_CANNOT_TRANSACT: `${who} has not verified their identity yet.`,
    OVER_DEAL_LIMIT: `${who} cannot make a deal this large at their verification level.`,
    OVER_DAILY_LIMIT: `${who} has reached their limit for today.`,
    OVER_MONTHLY_LIMIT: `${who} has reached their limit for this month.`,
    OVER_LAUNCH_CAP_DEAL: "While the service is new, deals this large are not accepted yet.",
    OVER_LAUNCH_CAP_DAY: "While the service is new, the daily total for everyone has been reached. Try again tomorrow.",
  };
  return messages[reason.code] ?? "This deal is over a limit.";
}

/**
 * An acceptance refused for a limit (S2: limits are checked when both sides agree): each reason, and that the proposal
 * is still open, so it can be accepted once there is room.
 */
export function acceptRefusedMessage(reasons: readonly { readonly code: string; readonly side?: string }[], lang: Lang = "en"): string {
  const why =
    reasons.length > 0 ? reasons.map((reason) => limitMessage(reason, lang)) : [lang === "am" ? "ይህ ስምምነት ከገደብ በላይ ነው።" : "This deal is over a limit."];
  const open = lang === "am" ? "ሐሳቡ ክፍት ሆኖ ይቆያል፤ ቦታ ሲኖር መቀበል ይችላሉ።" : "The proposal stays open: you can accept it once there is room.";
  return [...why, open].join(" ");
}

/** A mistake in the terms, from its code, in the reader's language; null for a code this app does not know. */
export function termsCheckMessage(check: { readonly code: string; readonly min?: number; readonly max?: number }, lang: Lang = "en"): string | null {
  if (!(TERMS_CHECK_CODES as readonly string[]).includes(check.code)) return null;
  const max = String(check.max ?? "");
  const min = String(check.min ?? "");
  // Every code has words in every language: a code added in the API without them fails the type check (review of #94).
  const en: Readonly<Record<TermsCheckCode, string>> = {
    CATEGORY_UNKNOWN: "Choose the kind of deal.",
    TITLE_LENGTH: `Say exactly what is sold, in 1 to ${max} characters.`,
    CONDITION_LENGTH: `Say its condition, in 1 to ${max} characters.`,
    INCLUDED_LENGTH: `Keep what comes with it to ${max} characters.`,
    PRICE_INVALID: "Write the price in birr, for example 58,000 or 58000.50.",
    FEE_PAYER_UNKNOWN: "Choose who pays the escrow fee.",
    DELIVERY_METHOD_UNKNOWN: "Choose how it is delivered.",
    DEADLINE_PAST: "Choose a delivery date that is still ahead.",
    DELIVERY_TIME: `The time to deliver after buying must be ${min} to ${max} hours.`,
    CHECKING_TIME: `The time for the buyer to check it must be ${min} to ${max} hours.`,
    POINTS_COUNT: `Write ${min} to ${max} points to check, one per line.`,
    POINT_LENGTH: `Write each point in ${min} to ${max} characters, one per line.`,
    POINTS_REPEAT: "Write each point only once.",
    RETURN_RULE_UNKNOWN: "Choose what happens if a point fails.",
    REASON_LENGTH: `Say why you change the terms, in 1 to ${max} characters.`,
  };
  const am: Readonly<Record<TermsCheckCode, string>> = {
    CATEGORY_UNKNOWN: "የስምምነቱን ዓይነት ይምረጡ።",
    TITLE_LENGTH: `የሚሸጠውን በትክክል ከ1 እስከ ${max} ፊደላት ይግለጹ።`,
    CONDITION_LENGTH: `ሁኔታውን ከ1 እስከ ${max} ፊደላት ይግለጹ።`,
    INCLUDED_LENGTH: `አብሮ የሚመጣውን ከ${max} ፊደላት በማይበልጥ ይጻፉ።`,
    PRICE_INVALID: "ዋጋውን በብር ይጻፉ፣ ለምሳሌ 58,000 ወይም 58000.50።",
    FEE_PAYER_UNKNOWN: "የescrow የአገልግሎት ክፍያውን ማን እንደሚከፍል ይምረጡ።",
    DELIVERY_METHOD_UNKNOWN: "እንዴት እንደሚደርስ ይምረጡ።",
    DEADLINE_PAST: "ገና ያላለፈ የሚደርስበትን ቀን ይምረጡ።",
    DELIVERY_TIME: `ከግዢ በኋላ የሚደርስበት ጊዜ ከ${min} እስከ ${max} ሰዓት መሆን አለበት።`,
    CHECKING_TIME: `ገዢው የሚፈትሽበት ጊዜ ከ${min} እስከ ${max} ሰዓት መሆን አለበት።`,
    POINTS_COUNT: `የሚፈተሹ ነጥቦችን ከ${min} እስከ ${max} ይጻፉ፤ በአንድ መስመር አንድ ነጥብ።`,
    POINT_LENGTH: `እያንዳንዱን ነጥብ ከ${min} እስከ ${max} ፊደላት በአንድ መስመር ይጻፉ።`,
    POINTS_REPEAT: "እያንዳንዱን ነጥብ አንድ ጊዜ ብቻ ይጻፉ።",
    RETURN_RULE_UNKNOWN: "አንድ ነጥብ ካልተሟላ ምን እንደሚሆን ይምረጡ።",
    REASON_LENGTH: `ውሉን የሚቀይሩበትን ምክንያት ከ1 እስከ ${max} ፊደላት ይግለጹ።`,
  };
  return (lang === "am" ? am : en)[check.code as TermsCheckCode];
}

/** Which form field a request's path names, as the new-deal form calls it; null for one it does not know. */
export function fieldOfPath(path: string): string | null {
  const fields: readonly [prefix: string, field: string][] = [
    ["counterpartyId", "otherPerson"],
    ["terms.category", "kindLegend"],
    ["side", "sideLegend"],
    ["terms.item.title", "whatIsSold"],
    ["terms.item.condition", "condition"],
    ["terms.item.included", "included"],
    ["terms.price", "price"],
    ["terms.delivery.deadline", "deadline"],
    ["terms.delivery.method", "method"],
    ["terms.inspectionHours", "checkTime"],
    ["terms.acceptancePoints", "points"],
    ["terms.feePayer", "feeLegend"],
    ["terms.returnRule", "returnLegend"],
  ];
  return fields.find(([prefix]) => path === prefix || path.startsWith(`${prefix}.`))?.[1] ?? null;
}
