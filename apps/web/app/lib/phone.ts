/**
 * Ethiopian mobile numbers in E.164 form, as the API reads them (apps/api/src/accounts/phone.ts): +251, then 9 or 7,
 * then eight digits. 0911 23 45 67, 911234567 and +251-911-234567 all become +251911234567.
 */
export function normalizePhone(input: string): string | null {
  const digits = input.replace(/[\s().-]/g, "");
  const local = /^(?:\+?251|0)?([79]\d{8})$/.exec(digits);
  return local?.[1] === undefined ? null : `+251${local[1]}`;
}
