import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { isoBase64URL, isoCBOR } from "@simplewebauthn/server/helpers";

/**
 * A passkey authenticator in software, for tests: it makes a P-256 key and answers registration and sign-in exactly as
 * a phone would (attestation "none", user verified), so the API's real checks run against real signatures.
 */
export class SoftAuthenticator {
  readonly credentialId: Buffer;
  private readonly keys = generateKeyPairSync("ec", { namedCurve: "P-256" });
  counter = 0;

  /** A given credential id makes an impostor: the same id as someone's passkey, with a key of its own. */
  constructor(
    readonly origin: string,
    readonly rpID: string,
    credentialId: Buffer = randomBytes(16),
  ) {
    this.credentialId = credentialId;
  }

  get id(): string {
    return isoBase64URL.fromBuffer(bytes(this.credentialId));
  }

  private coseKey(): Uint8Array {
    const jwk = this.keys.publicKey.export({ format: "jwk" });
    const x = Buffer.from(jwk.x ?? "", "base64url");
    const y = Buffer.from(jwk.y ?? "", "base64url");
    // kty EC2, alg ES256, crv P-256, x, y.
    return isoCBOR.encode(
      new Map<number, number | Uint8Array>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, new Uint8Array(x)],
        [-3, new Uint8Array(y)],
      ]),
    );
  }

  private authData(flags: number, withCredential: boolean, rpID = this.rpID): Buffer {
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(this.counter);
    const parts = [createHash("sha256").update(rpID).digest(), Buffer.from([flags]), counter];
    if (withCredential) {
      const length = Buffer.alloc(2);
      length.writeUInt16BE(this.credentialId.length);
      parts.push(Buffer.alloc(16), length, Buffer.from(this.credentialId), Buffer.from(this.coseKey()));
    }
    return Buffer.concat(parts);
  }

  private clientData(type: string, challenge: string, origin: string): Buffer {
    return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  }

  /** Makes the passkey: what the browser would send back from navigator.credentials.create(). */
  register(options: PublicKeyCredentialCreationOptionsJSON, change: { readonly origin?: string; readonly verified?: boolean } = {}): RegistrationResponseJSON {
    // User present, user verified (unless told not), attested credential data included.
    const flags = 0x01 | (change.verified === false ? 0 : 0x04) | 0x40;
    const attestationObject = isoCBOR.encode(
      new Map<string, unknown>([
        ["fmt", "none"],
        ["attStmt", new Map()],
        ["authData", new Uint8Array(this.authData(flags, true))],
      ]) as unknown as Parameters<typeof isoCBOR.encode>[0],
    );
    return {
      id: this.id,
      rawId: this.id,
      type: "public-key",
      response: {
        clientDataJSON: isoBase64URL.fromBuffer(bytes(this.clientData("webauthn.create", options.challenge, change.origin ?? this.origin))),
        attestationObject: isoBase64URL.fromBuffer(attestationObject),
        transports: ["internal"],
      },
      clientExtensionResults: {},
      authenticatorAttachment: "platform",
    };
  }

  /** Signs in: what the browser would send back from navigator.credentials.get(). */
  authenticate(
    options: PublicKeyCredentialRequestOptionsJSON,
    change: { readonly origin?: string; readonly verified?: boolean; readonly counterStep?: number; readonly rpID?: string } = {},
  ): AuthenticationResponseJSON {
    this.counter += change.counterStep ?? 1;
    const authenticatorData = this.authData(0x01 | (change.verified === false ? 0 : 0x04), false, change.rpID ?? this.rpID);
    const clientDataJSON = this.clientData("webauthn.get", options.challenge, change.origin ?? this.origin);
    const signature = sign("sha256", Buffer.concat([authenticatorData, createHash("sha256").update(clientDataJSON).digest()]), this.keys.privateKey);
    return {
      id: this.id,
      rawId: this.id,
      type: "public-key",
      response: {
        clientDataJSON: isoBase64URL.fromBuffer(bytes(clientDataJSON)),
        authenticatorData: isoBase64URL.fromBuffer(bytes(authenticatorData)),
        signature: isoBase64URL.fromBuffer(bytes(signature)),
      },
      clientExtensionResults: {},
      authenticatorAttachment: "platform",
    };
  }
}

/** A plain Uint8Array copy, as the passkey helpers want. */
function bytes(buffer: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(buffer);
}
