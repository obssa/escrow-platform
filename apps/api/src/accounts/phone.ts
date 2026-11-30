/**
 * Ethiopian mobile numbers in E.164 form: +251, then 9 (Ethio Telecom) or 7 (Safaricom), then eight digits.
 * People write them many ways: 0911 23 45 67, 911234567, +251-911-234567, 251911234567. All become +251911234567.
 */
export function normalizePhone(input: string): string | null {
  const digits = input.replace(/[\s().-]/g, "");
  const local = /^(?:\+?251|0)?([79]\d{8})$/.exec(digits);
  return local?.[1] === undefined ? null : `+251${local[1]}`;
}
