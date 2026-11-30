import { err, ok, type Result } from "@escrow/domain";

/**
 * Sending a text message (docs/adr/0005-sign-in.md). The real provider is a paid account the owner chooses; until then
 * test mode uses the simulator below. A message carries only a sign-in code, never anything about money.
 */
export interface SmsSender {
  send(phone: string, text: string): Promise<Result<null, { readonly code: "SMS_UNAVAILABLE" }>>;
}

/** Test mode: keeps the last message to each number so a test, or a person trying the sandbox, can read the code. */
export class SimulatedSms implements SmsSender {
  private readonly sent = new Map<string, string>();
  /** Set to make every send fail, as a real provider might. */
  failing = false;

  send(phone: string, text: string): Promise<Result<null, { readonly code: "SMS_UNAVAILABLE" }>> {
    if (this.failing) return Promise.resolve(err({ code: "SMS_UNAVAILABLE" }));
    this.sent.set(phone, text);
    return Promise.resolve(ok(null));
  }

  lastTo(phone: string): string | null {
    return this.sent.get(phone) ?? null;
  }

  /** The six-digit code in the last message to a number. */
  lastCodeTo(phone: string): string | null {
    return /\b(\d{6})\b/.exec(this.lastTo(phone) ?? "")?.[1] ?? null;
  }
}

/** The text of a sign-in code message, in both languages: we do not know the reader's language before they sign in. */
export function codeMessage(code: string): string {
  return `${code} is your Escrow code. Never share it, not even with our staff.\n${code} የEscrow ኮድዎ ነው። ለማንም፣ ለሰራተኞቻችንም ቢሆን አያጋሩት።`;
}
