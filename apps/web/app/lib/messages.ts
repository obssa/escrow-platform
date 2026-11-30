import type { Lang } from "./i18n.js";

/**
 * The words on each screen, in every language. English defines the shape; every other language must give every
 * message (the type checks it, and a test checks none is empty or left in English). Messages that need a value are
 * functions. The Amharic is a draft until a native speaker has reviewed it.
 */

const en = {
  shell: {
    brand: "Escrow",
    signedInAs: (name: string) => `Signed in as ${name}`,
    signOut: "Sign out",
    testMode: "Test mode: no real money. Payments go to a simulated provider.",
    language: "Language",
  },
  errors: {
    notFoundTitle: "Not found",
    notFoundText: "There is nothing at this address, or it is not yours to see.",
    brokenTitle: "Something went wrong",
    brokenText: "Try again in a moment. Nothing was paid or released by this error.",
    toStart: "Go to the start",
  },
  home: {
    title: "Escrow: pay safely",
    heading: "Pay safely. The money waits in the middle.",
    intro:
      "The buyer pays into escrow. The seller is paid only when the buyer has the item and is happy with it, or when the agreed checking time ends. Both sides agree the terms first, point by point.",
    signInToStart: "Sign in to start",
    startDeal: "Start a deal",
    openHeading: "Open a deal you were sent",
    dealNumber: "Deal number",
    open: "Open",
  },
  signIn: {
    title: "Sign in (test mode)",
    heading: "Sign in",
    testNote: "Test mode. Choose any name; nothing is checked and no real money can move. Use a second name in another browser to play the other side.",
    yourName: "Your name",
    submit: "Sign in",
    badName: "Use 1 to 100 letters, numbers, hyphens or underscores.",
  },
  terms: {
    category: {
      phone_electronics: "Phone or electronics",
      vehicle: "Vehicle",
      service_stages: "Service in stages",
      bulk_supply: "Bulk supply",
      other: "Something else",
    } as Readonly<Record<string, string>>,
    delivery: {
      in_person_code: "Handed over in person",
      shipped: "Sent by courier or post",
      digital: "Delivered online",
    } as Readonly<Record<string, string>>,
    returnRule: {
      return_for_refund: "If a point fails, the item can be returned for a full refund",
      no_returns: "No returns; a problem is decided as a dispute",
    } as Readonly<Record<string, string>>,
    feePayer: {
      buyer: "The buyer pays the fee",
      seller: "The seller pays the fee",
      split: "The fee is shared equally",
    } as Readonly<Record<string, string>>,
    /** Suggested points to check, per kind of deal (docs/08, templates). The writer can change them. */
    suggestedPoints: {
      phone_electronics: ["It is the model described", "It switches on and works", "The screen has no cracks", "It is not locked to another account"],
      vehicle: ["The papers are in the seller's name", "The chassis number matches the papers", "It starts and drives"],
      service_stages: ["The work described is finished", "It matches what was agreed"],
      bulk_supply: ["The quantity is as agreed", "The quality matches the sample"],
      other: ["It is as described"],
    } as Readonly<Record<string, readonly string[]>>,
  },
  newDeal: {
    title: "Start a deal",
    intro: "Write the terms once. The other side reads them, confirms each key point and accepts before anyone pays.",
    kindLegend: "Kind of deal",
    kindQuestion: "What kind of deal is it?",
    kindHint: "Choosing a kind fills in suggested points to check.",
    useKind: "Use this kind",
    sideLegend: "Are you buying or selling?",
    buying: "I am buying",
    selling: "I am selling",
    otherPerson: "The other person",
    otherPersonHint: "Their name in this service.",
    whatIsSold: "Exactly what is sold",
    whatIsSoldExample: "Samsung Galaxy A54, 128 GB, black",
    condition: "Condition",
    conditionExample: "Used, like new",
    included: "What comes with it",
    includedExample: "Charger and box",
    price: "Price in birr",
    deadline: "Delivered by",
    feeLegend: "Who pays the escrow fee?",
    method: "How it is delivered",
    checkTime: "Time for the buyer to check it",
    days: (n: number) => (n === 1 ? "1 day" : `${n} days`),
    points: "The buyer accepts the item when all of these are true",
    pointsHint: 'One point per line. Short and checkable, for example "The screen has no cracks".',
    returnLegend: "If a point fails",
    send: "Send the terms",
    sendNote: "Sending counts as your acceptance of these terms. Nothing is paid until the other side accepts too.",
    badPrice: "Write the price in birr, for example 58,000 or 58000.50.",
    noDeadline: "Choose the delivery date.",
  },
};

export type Messages = typeof en;

const am: Messages = {
  shell: {
    brand: "Escrow",
    signedInAs: (name: string) => `የገቡት በ${name} ስም ነው`,
    signOut: "ውጣ",
    testMode: "የሙከራ ሁኔታ፦ እውነተኛ ገንዘብ የለም። ክፍያዎች ወደ ሙከራ አገልግሎት ይሄዳሉ።",
    language: "ቋንቋ",
  },
  errors: {
    notFoundTitle: "አልተገኘም",
    notFoundText: "በዚህ አድራሻ ምንም የለም፣ ወይም እርስዎ እንዲያዩት አልተፈቀደም።",
    brokenTitle: "ችግር ተፈጥሯል",
    brokenText: "ትንሽ ቆይተው እንደገና ይሞክሩ። በዚህ ስህተት ምንም ገንዘብ አልተከፈለም ወይም አልተለቀቀም።",
    toStart: "ወደ መጀመሪያው ይሂዱ",
  },
  home: {
    title: "Escrow፦ በጥንቃቄ ይክፈሉ",
    heading: "በጥንቃቄ ይክፈሉ። ገንዘቡ መሃል ላይ ይጠብቃል።",
    intro: "ገዢው ገንዘቡን ወደ escrow ይከፍላል። ሻጩ የሚከፈለው ገዢው ዕቃውን ተቀብሎ ሲረካ ወይም የተስማሙበት የማጣሪያ ጊዜ ሲያልቅ ብቻ ነው። ሁለቱም ወገኖች መጀመሪያ ውሉን ነጥብ በነጥብ ይስማማሉ።",
    signInToStart: "ለመጀመር ይግቡ",
    startDeal: "ስምምነት ይጀምሩ",
    openHeading: "የተላከልዎትን ስምምነት ይክፈቱ",
    dealNumber: "የስምምነት ቁጥር",
    open: "ክፈት",
  },
  signIn: {
    title: "ይግቡ (የሙከራ ሁኔታ)",
    heading: "ይግቡ",
    testNote: "የሙከራ ሁኔታ። ማንኛውንም ስም ይምረጡ፤ ምንም አይረጋገጥም፣ እውነተኛ ገንዘብም አይንቀሳቀስም። ሌላኛውን ወገን ለመጫወት በሌላ አሳሽ ሁለተኛ ስም ይጠቀሙ።",
    yourName: "ስምዎ",
    submit: "ግባ",
    badName: "ከ1 እስከ 100 ፊደላት፣ ቁጥሮች፣ ሰረዝ (-) ወይም ስር ሰረዝ (_) ይጠቀሙ።",
  },
  terms: {
    category: {
      phone_electronics: "ስልክ ወይም ኤሌክትሮኒክስ",
      vehicle: "ተሽከርካሪ",
      service_stages: "በደረጃ የሚሰጥ አገልግሎት",
      bulk_supply: "የጅምላ አቅርቦት",
      other: "ሌላ ነገር",
    },
    delivery: {
      in_person_code: "በአካል የሚረከብ",
      shipped: "በመልዕክተኛ ወይም በፖስታ የሚላክ",
      digital: "በኦንላይን የሚደርስ",
    },
    returnRule: {
      return_for_refund: "አንድ ነጥብ ካልተሟላ ዕቃው ተመልሶ ሙሉ ገንዘቡ ይመለሳል",
      no_returns: "መመለስ የለም፤ ችግር እንደ ክርክር ይወሰናል",
    },
    feePayer: {
      buyer: "ክፍያውን ገዢው ይከፍላል",
      seller: "ክፍያውን ሻጩ ይከፍላል",
      split: "ክፍያው እኩል ይካፈላል",
    },
    suggestedPoints: {
      phone_electronics: ["የተገለጸው ሞዴል ነው", "ይበራል፣ ይሰራል", "ስክሪኑ ስንጥቅ የለውም", "በሌላ አካውንት አልተቆለፈም"],
      vehicle: ["ሰነዶቹ በሻጩ ስም ናቸው", "የሻንሲ ቁጥሩ ከሰነዶቹ ጋር ይመሳሰላል", "ይነሳል፣ ይነዳል"],
      service_stages: ["የተገለጸው ሥራ ተጠናቋል", "ከተስማማንበት ጋር ይመሳሰላል"],
      bulk_supply: ["ብዛቱ እንደተስማማንበት ነው", "ጥራቱ ከናሙናው ጋር ይመሳሰላል"],
      other: ["እንደተገለጸው ነው"],
    },
  },
  newDeal: {
    title: "ስምምነት ይጀምሩ",
    intro: "ውሉን አንድ ጊዜ ይጻፉ። ማንም ከመክፈሉ በፊት ሌላኛው ወገን ያነበዋል፣ እያንዳንዱን ዋና ነጥብ ያረጋግጣል፣ ይቀበላል።",
    kindLegend: "የስምምነቱ ዓይነት",
    kindQuestion: "ስምምነቱ ምን ዓይነት ነው?",
    kindHint: "ዓይነት መምረጥ የሚፈተሹ የተጠቆሙ ነጥቦችን ይሞላል።",
    useKind: "ይህን ዓይነት ተጠቀም",
    sideLegend: "እየገዙ ነው ወይስ እየሸጡ?",
    buying: "እየገዛሁ ነው",
    selling: "እየሸጥኩ ነው",
    otherPerson: "ሌላኛው ሰው",
    otherPersonHint: "በዚህ አገልግሎት ውስጥ ያላቸው ስም።",
    whatIsSold: "በትክክል የሚሸጠው",
    whatIsSoldExample: "Samsung Galaxy A54፣ 128 GB፣ ጥቁር",
    condition: "ሁኔታ",
    conditionExample: "ያገለገለ፣ እንደ አዲስ",
    included: "አብሮ የሚመጣው",
    includedExample: "ቻርጀር እና ሳጥን",
    price: "ዋጋ በብር",
    deadline: "የሚደርስበት ቀን",
    feeLegend: "የescrow ክፍያውን ማን ይከፍላል?",
    method: "እንዴት እንደሚደርስ",
    checkTime: "ገዢው የሚፈትሽበት ጊዜ",
    days: (n: number) => `${n} ቀን`,
    points: "እነዚህ ሁሉ እውነት ሲሆኑ ገዢው ዕቃውን ይቀበላል",
    pointsHint: "በአንድ መስመር አንድ ነጥብ። አጭርና ሊፈተሽ የሚችል፣ ለምሳሌ «ስክሪኑ ስንጥቅ የለውም»።",
    returnLegend: "አንድ ነጥብ ካልተሟላ",
    send: "ውሉን ላክ",
    sendNote: "መላክ እነዚህን ውሎች እንደተቀበሉ ይቆጠራል። ሌላኛው ወገን እስኪቀበል ድረስ ምንም አይከፈልም።",
    badPrice: "ዋጋውን በብር ይጻፉ፣ ለምሳሌ 58,000 ወይም 58000.50።",
    noDeadline: "የሚደርስበትን ቀን ይምረጡ።",
  },
};

export const MESSAGES: Readonly<Record<Lang, Messages>> = { en, am };

export function messagesFor(lang: Lang): Messages {
  return MESSAGES[lang];
}
