/**
 * The mistakes the API can find in a set of terms, as codes: the API sends them (beside its English) and each client
 * words them in its reader's language (docs/05, section 6). One list for both, so a code added in the API without words
 * in the web app fails the type check (review of #94).
 */
export const TERMS_CHECK_CODES = [
  "CATEGORY_UNKNOWN",
  "TITLE_LENGTH",
  "CONDITION_LENGTH",
  "INCLUDED_LENGTH",
  "PRICE_INVALID",
  "FEE_PAYER_UNKNOWN",
  "DELIVERY_METHOD_UNKNOWN",
  "DEADLINE_PAST",
  "DELIVERY_TIME",
  "CHECKING_TIME",
  "POINTS_COUNT",
  "POINT_LENGTH",
  "POINTS_REPEAT",
  "RETURN_RULE_UNKNOWN",
  "REASON_LENGTH",
] as const;

export type TermsCheckCode = (typeof TERMS_CHECK_CODES)[number];
