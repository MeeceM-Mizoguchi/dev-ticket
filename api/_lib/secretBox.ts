// ============================================================
// 秘密の値（APIキー・Vercel のキー・DB の接続先など）を、暗号化して DB に入れるための処理。
//
// AES-256-GCM で暗号化する。暗号鍵はDBではなく Vercel の環境変数側から導出するので、
// DBのバックアップやダンプだけが漏れても値は復元できない。
//
// ⚠️ 暗号鍵の導出元・形式を変えると、保存してある値がすべて復号できなくなる。
// ============================================================
import crypto from "crypto";

/** 暗号文の形式バージョン。将来アルゴリズムを変える余地を残す */
const CIPHER_VERSION = "v1";

/** 何の値か。暗号鍵を分けて、別の用途の暗号文を取り違えても復号できないようにする */
export type SecretPurpose = "api-key" | "vercel-token" | "vercel-db" | "server-password" | "db-sql" | "db-relay";

/**
 * 暗号鍵。専用の環境変数があればそれを、無ければ service_role キーから導出する。
 * 後者にしているのは、Vercel 側に新しい環境変数を追加させないため
 * （api/project-files/[action].ts の DAV_TOKEN_SECRET と同じ考え方）。
 */
function encryptionKey(purpose: SecretPurpose): Buffer {
  const secret = process.env.API_KEY_ENC_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || "";
  if (!secret) throw new Error("暗号鍵を導出できません");
  return crypto.createHash("sha256").update(`dev-ticket:${purpose}-cipher:${secret}`).digest();
}

export function encryptSecret(plain: string, purpose: SecretPurpose): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey(purpose), iv);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [CIPHER_VERSION, iv.toString("base64url"), tag.toString("base64url"), body.toString("base64url")].join(".");
}

/** 復号できなければ null（暗号鍵を変えた／暗号化する前に保存された値） */
export function decryptSecret(payload: string | null, purpose: SecretPurpose): string | null {
  if (!payload) return null;
  const parts = payload.split(".");
  if (parts.length !== 4 || parts[0] !== CIPHER_VERSION) return null;
  try {
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      encryptionKey(purpose),
      Buffer.from(parts[1], "base64url"),
    );
    decipher.setAuthTag(Buffer.from(parts[2], "base64url"));
    const plain = Buffer.concat([decipher.update(Buffer.from(parts[3], "base64url")), decipher.final()]);
    return plain.toString("utf8");
  } catch {
    return null;
  }
}
