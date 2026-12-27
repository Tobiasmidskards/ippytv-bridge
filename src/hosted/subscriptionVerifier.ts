import { X509Certificate, verify as verifySignature } from "node:crypto";
import { APPLE_ROOT_CA_G3_DER_BASE64 } from "./appleRootCA.js";

/**
 * Verifies a StoreKit 2 signed transaction (`Transaction.jwsRepresentation`) offline.
 *
 * Written with node:crypto instead of Apple's `@apple/app-store-server-library`: the
 * bridge needs only this one check, the library pulls in jsrsasign and jsonwebtoken
 * and an `@types/node` that conflicts with the bridge's Node 22 types, and every step
 * below mirrors what the library does with online checks turned off:
 *
 * 1. The header is ES256 with an `x5c` chain of exactly three certificates.
 * 2. The intermediate is issued and signed by the pinned Apple Root CA G3, and the
 *    leaf by the intermediate. The root in `x5c` itself is never trusted.
 * 3. The leaf carries Apple's App Store receipt-signing OID 1.2.840.113635.100.6.11.1
 *    and the intermediate Apple's WWDR OID 1.2.840.113635.100.6.2.1.
 * 4. All certificates are valid at the transaction's `signedDate`.
 * 5. The ES256 signature over `header.payload` matches the leaf's key.
 * 6. The payload is for this app (bundle id, and the App Apple ID in Production), an
 *    allowed environment and product, an auto-renewable subscription, not revoked,
 *    and not expired.
 */

export type StoreEnvironment = "Production" | "Sandbox";

export const STORE_ENVIRONMENTS: readonly StoreEnvironment[] = ["Production", "Sandbox"];

export interface SubscriptionVerifierOptions {
  bundleId: string;
  /** The app's Apple ID in App Store Connect; required for Production transactions. */
  appAppleId: number;
  environments: readonly StoreEnvironment[];
  productIds: readonly string[];
  /** DER of the trusted roots. Defaults to Apple Root CA G3; tests inject their own. */
  trustedRootsDer?: Buffer[];
  now?: () => number;
}

export interface VerifiedSubscription {
  environment: StoreEnvironment;
  originalTransactionId: string;
  productId: string;
  /** Milliseconds since 1970. */
  expiresDate: number;
}

export type VerificationFailure =
  | "malformed"
  | "invalid_signature"
  | "invalid_chain"
  | "wrong_app"
  | "wrong_environment"
  | "wrong_product"
  | "not_subscription"
  | "revoked"
  | "expired";

export type VerificationResult = { ok: true; subscription: VerifiedSubscription } | { ok: false; reason: VerificationFailure };

/** Max size of a signed transaction we accept (Apple's are about 3–6 KB). */
export const MAX_SIGNED_TRANSACTION_BYTES = 32 * 1024;

const LEAF_OID = Buffer.from([0x06, 0x0a, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x63, 0x64, 0x06, 0x0b, 0x01]);
const INTERMEDIATE_OID = Buffer.from([0x06, 0x0a, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x63, 0x64, 0x06, 0x02, 0x01]);

function decodeSegment(segment: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function validAt(certificate: X509Certificate, at: number): boolean {
  return Date.parse(certificate.validFrom) <= at && at <= Date.parse(certificate.validTo);
}

export class SubscriptionVerifier {
  private readonly roots: X509Certificate[];
  private readonly now: () => number;

  constructor(private readonly options: SubscriptionVerifierOptions) {
    const roots = options.trustedRootsDer ?? [Buffer.from(APPLE_ROOT_CA_G3_DER_BASE64, "base64")];
    this.roots = roots.map((der) => new X509Certificate(der));
    this.now = options.now ?? Date.now;
  }

  verify(signedTransaction: unknown): VerificationResult {
    const fail = (reason: VerificationFailure): VerificationResult => ({ ok: false, reason });
    if (typeof signedTransaction !== "string" || signedTransaction.length > MAX_SIGNED_TRANSACTION_BYTES) {
      return fail("malformed");
    }
    const parts = signedTransaction.split(".");
    if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]+$/.test(part))) return fail("malformed");
    const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
    const header = decodeSegment(headerPart);
    const payload = decodeSegment(payloadPart);
    if (!header || !payload) return fail("malformed");
    if (header.alg !== "ES256") return fail("invalid_signature");
    const x5c = header.x5c;
    if (!Array.isArray(x5c) || x5c.length !== 3 || !x5c.every((entry) => typeof entry === "string")) {
      return fail("invalid_chain");
    }

    let leaf: X509Certificate;
    let intermediate: X509Certificate;
    try {
      leaf = new X509Certificate(Buffer.from(x5c[0] as string, "base64"));
      intermediate = new X509Certificate(Buffer.from(x5c[1] as string, "base64"));
    } catch {
      return fail("invalid_chain");
    }

    const signedDate = typeof payload.signedDate === "number" ? payload.signedDate : this.now();
    const root = this.roots.find((candidate) => intermediate.checkIssued(candidate) && intermediate.verify(candidate.publicKey));
    if (!root) return fail("invalid_chain");
    if (!leaf.checkIssued(intermediate) || !leaf.verify(intermediate.publicKey)) return fail("invalid_chain");
    if (!leaf.raw.includes(LEAF_OID) || !intermediate.raw.includes(INTERMEDIATE_OID)) return fail("invalid_chain");
    if (![leaf, intermediate, root].every((certificate) => validAt(certificate, signedDate))) return fail("invalid_chain");

    let signatureOK = false;
    try {
      signatureOK = verifySignature(
        "sha256",
        Buffer.from(`${headerPart}.${payloadPart}`, "utf8"),
        { key: leaf.publicKey, dsaEncoding: "ieee-p1363" },
        Buffer.from(signaturePart, "base64url"),
      );
    } catch {
      signatureOK = false;
    }
    if (!signatureOK) return fail("invalid_signature");

    if (payload.bundleId !== this.options.bundleId) return fail("wrong_app");
    const environment = payload.environment;
    if (typeof environment !== "string" || !this.options.environments.includes(environment as StoreEnvironment)) {
      return fail("wrong_environment");
    }
    if (environment === "Production" && payload.appAppleId !== undefined && payload.appAppleId !== this.options.appAppleId) {
      return fail("wrong_app");
    }
    if (typeof payload.productId !== "string" || !this.options.productIds.includes(payload.productId)) {
      return fail("wrong_product");
    }
    if (payload.type !== "Auto-Renewable Subscription") return fail("not_subscription");
    if (payload.revocationDate !== undefined && payload.revocationDate !== null) return fail("revoked");
    const originalTransactionId = payload.originalTransactionId;
    if (typeof originalTransactionId !== "string" || !originalTransactionId) return fail("malformed");
    const expiresDate = payload.expiresDate;
    if (typeof expiresDate !== "number" || !Number.isFinite(expiresDate)) return fail("malformed");
    if (expiresDate <= this.now()) return fail("expired");

    return {
      ok: true,
      subscription: {
        environment: environment as StoreEnvironment,
        originalTransactionId,
        productId: payload.productId,
        expiresDate,
      },
    };
  }
}
