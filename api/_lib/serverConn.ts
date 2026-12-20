// ============================================================
// レンタルサーバーへの接続（SFTP・FTPS）と、ファイルを置く処理（KAIZEN202612-052）。
//
// ・社内のアドレスや自分自身にはつながない。名前を引いた IP で確かめ、確かめた IP にそのままつなぐ
//   （確かめたあとに名前の向き先を変えられても、つなぎ先が変わらないように）
// ・FTPS は、サーバーの証明書が正しいときだけつなぐ。暗号化しない FTP は使わない
// ・SFTP は、サーバーの鍵を確かめてからパスワードを送る
// ・置き場所のフォルダの外には書かない。途中のフォルダがリンクなら止める
// ・パスワードと、サーバーから返ってきた文は、エラーの文に入れない
// ============================================================
import crypto from "crypto";
import dns from "dns";
import net from "net";
import { Readable } from "stream";

export type Protocol = "sftp" | "ftps";
export interface ConnInfo {
  protocol: Protocol; host: string; port: number; username: string; password: string;
  /** 確かめてある鍵の指紋（SFTP） */
  hostKey: string | null;
}

/** address … つないではいけない／connect … つながらない／login／key … 鍵がまだ・違う／dir … 置き場所が無い／file … 1つのファイルの失敗 */
export type ConnErrorKind = "address" | "connect" | "cert" | "login" | "key" | "dir" | "file";
export class ConnError extends Error {
  constructor(readonly kind: ConnErrorKind, message: string, /** サーバーが出した鍵の指紋 */ readonly fingerprint?: string) { super(message); }
}

const IP_HINT = "サーバー側で接続元の IP アドレスを制限していると、つながりません。";
const CONNECT_MS = 15_000;

// ── つなぎ先の確かめ ──────────────────────────────────────────

const blocked = new net.BlockList();
for (const [ip, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as [string, number][]) blocked.addSubnet(ip, bits, "ipv4");
// IPv6 は、インターネットで使う範囲（2000::/3）のうち、IPv4 を包むもの・説明用のものを除いて許す
const globalV6 = new net.BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
for (const [ip, bits] of [["2001::", 32], ["2001:db8::", 32], ["2002::", 16]] as [string, number][]) blocked.addSubnet(ip, bits, "ipv6");

export function isPublicIp(ip: string): boolean {
  if (net.isIPv4(ip)) return !blocked.check(ip, "ipv4");
  return net.isIPv6(ip) && globalV6.check(ip, "ipv6") && !blocked.check(ip, "ipv6");
}

const NOT_ALLOWED = "このサーバー名には接続できません。社内のアドレスや localhost ではなく、インターネットから見えるサーバーの名前を入れてください。";

/** サーバー名の形。おかしければ理由 */
export function hostError(host: string): string | null {
  if (net.isIP(host)) return isPublicIp(host) ? null : NOT_ALLOWED;
  if (/[:/@\s]/.test(host)) return "サーバー名だけを入れてください（ftp:// や、/ より後ろは要りません）。";
  // 数字だけの書き方（2130706433・0x7f.1 など）は、IP として読まれることがある
  if (host.length > 253 || !/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/i.test(host)) return "サーバー名の形が正しくありません。例：example.sakura.ne.jp";
  return /\.(localhost|local|internal|lan|home\.arpa)$/i.test(host) ? NOT_ALLOWED : null;
}

/** つなぐ IP。1つでも社内のアドレスが混ざっていたら、つながない */
export async function publicAddress(host: string): Promise<string> {
  const bad = hostError(host);
  if (bad) throw new ConnError("address", bad);
  if (net.isIP(host)) return host;
  let list: dns.LookupAddress[];
  try {
    list = await dns.promises.lookup(host, { all: true });
  } catch {
    throw new ConnError("connect", `サーバー「${host}」が見つかりません。サーバー名を確かめてください。`);
  }
  if (!list.length || list.some(a => !isPublicIp(a.address))) throw new ConnError("address", NOT_ALLOWED);
  return (list.find(a => a.family === 4) ?? list[0]).address;
}

// ── 接続 ──────────────────────────────────────────────────────

type EntryType = "dir" | "file" | "link";
/** 方式ごとの違い。パスは、サーバーに渡すそのままの形 */
interface Driver {
  /** フォルダがあって、開けるか。無ければ例外 */
  check(dir: string): Promise<unknown>;
  list(dir: string): Promise<Map<string, EntryType>>;
  mkdir(dir: string): Promise<void>;
  put(path: string, data: Buffer): Promise<void>;
  /** 同時に置ける数 */
  parallel: number;
  alive(): boolean;
  close(): void;
}

const LOGIN = "ログインできませんでした。ユーザー名とパスワードを確かめてください。";
const unreachable = (i: ConnInfo) => `サーバー「${i.host}」（ポート ${i.port}）につながりませんでした。サーバー名とポートを確かめてください。${IP_HINT}`;

/** OpenSSH と同じ書き方の指紋 */
export const fingerprintOf = (key: Buffer) => `SHA256:${crypto.createHash("sha256").update(key).digest("base64").replace(/=+$/, "")}`;

async function openSftp(i: ConnInfo, ip: string): Promise<Driver> {
  const mod = await import("ssh2");
  const { Client } = mod.default ?? mod;
  const conn = new Client();
  conn.setMaxListeners(0); // 返事を待つ数だけ、切れたときの知らせを受ける
  let seen = "";
  let open = true;
  const sftp = await new Promise<any>((resolve, reject) => {
    const fail = (e: Error) => { open = false; conn.end(); reject(e); };
    conn.on("ready", () => conn.sftp((e: unknown, s: any) => (e ? fail(new ConnError("login", "ログインはできましたが、このサーバーでは SFTP が使えませんでした。")) : resolve(s))));
    conn.on("error", (e: any) => {
      if (seen && seen !== i.hostKey) return fail(new ConnError("key", "サーバーの鍵を確かめてください。", seen));
      fail(e?.level === "client-authentication" ? new ConnError("login", LOGIN) : new ConnError("connect", unreachable(i)));
    });
    conn.on("close", () => { open = false; reject(new ConnError("connect", unreachable(i))); });
    // パスワードを、質問への答えとして受け取るサーバー
    conn.on("keyboard-interactive", (_n: string, _t: string, _l: string, prompts: any[], done: (a: string[]) => void) => done(prompts.map(() => i.password)));
    try {
      conn.connect({
        host: ip, port: i.port, username: i.username, password: i.password, tryKeyboard: true, readyTimeout: CONNECT_MS, keepaliveInterval: 10_000,
        // ここで false を返すと、パスワードを送る前に切れる
        hostVerifier: (key: Buffer) => { seen = fingerprintOf(key); return seen === i.hostKey; },
      } as any);
    } catch { fail(new ConnError("connect", unreachable(i))); }
  });
  const run = <T>(fn: (cb: (e: any, v?: T) => void) => void) => new Promise<T>((resolve, reject) => {
    // 途中で切れると、返事が来ないまま待ち続けることがある
    const lost = () => reject(new Error("closed"));
    if (!open) return lost();
    conn.once("close", lost);
    fn((e, v) => { conn.removeListener("close", lost); if (e) reject(e); else resolve(v as T); });
  });
  const CHUNK = 32 * 1024;
  return {
    parallel: 4,
    alive: () => open,
    close: () => { open = false; conn.end(); },
    check: dir => run(cb => sftp.readdir(dir, cb)),
    list: async dir => new Map((await run<any[]>(cb => sftp.readdir(dir, cb))).map(f => {
      const kind = f.attrs.mode & 0o170000;
      return [String(f.filename), kind === 0o040000 ? "dir" : kind === 0o120000 ? "link" : "file"] as [string, EntryType];
    })),
    mkdir: dir => run<void>(cb => sftp.mkdir(dir, cb)),
    put: async (path, data) => {
      const handle = await run<Buffer>(cb => sftp.open(path, "w", cb));
      try {
        // 1つずつ返事を待つと、遠いサーバーでは時間がかかるので、まとめて投げる
        let next = 0;
        await Promise.all(Array.from({ length: 16 }, async () => {
          for (let at = next; at < data.length; at = next) {
            next = at + CHUNK;
            await run<void>(cb => sftp.write(handle, data, at, Math.min(CHUNK, data.length - at), at, cb));
          }
        }));
      } finally {
        await run<void>(cb => sftp.close(handle, cb)).catch(() => undefined);
      }
    },
  };
}

async function openFtps(i: ConnInfo, ip: string): Promise<Driver> {
  const mod = await import("basic-ftp");
  const { Client } = (mod as any).default ?? mod;
  const c = new Client(CONNECT_MS);
  try {
    // 990 番は、最初から暗号化して話すポート。それ以外は、つないだあとに暗号化へ切り替える
    await c.access({
      host: ip, port: i.port, user: i.username, password: i.password, secure: i.port === 990 ? "implicit" : true,
      secureOptions: {
        host: i.host, ...(net.isIP(i.host) ? {} : { servername: i.host }),
        // 証明書はサーバー名で確かめ、つなぐ先は、確かめた IP のままにする（名前を引き直さない）
        lookup: (_h: string, o: any, cb: any) => (o?.all ? cb(null, [{ address: ip, family: net.isIP(ip) }]) : cb(null, ip, net.isIP(ip))),
      },
    });
  } catch (e: any) {
    c.close();
    const code = String(e?.code ?? "");
    if (code === "530" || code === "430") throw new ConnError("login", LOGIN);
    if (/CERT|SELF_SIGNED|ALTNAME|UNABLE_TO/.test(code)) {
      throw new ConnError("cert", `サーバーの証明書を確かめられませんでした。独自ドメインではなく、契約したときの「サーバー名（初期ドメイン）」を入れると、つながることがあります。`);
    }
    if (/^5\d\d$/.test(code)) throw new ConnError("connect", "サーバーが、暗号化した接続（FTPS）を受け付けませんでした。FTPS を使えるサーバーか、確かめてください。");
    throw new ConnError("connect", unreachable(i));
  }
  return {
    parallel: 1,
    alive: () => !c.closed,
    close: () => c.close(),
    // 無いフォルダの一覧を頼んでも、空の一覧を返すサーバーがあるので、中に入れるかで確かめる
    check: async dir => { const now = await c.pwd(); await c.cd(dir); await c.cd(now); },
    list: async dir => new Map((await c.list(dir)).filter((f: any) => f.name !== "." && f.name !== "..")
      .map((f: any) => [String(f.name), f.isSymbolicLink ? "link" : f.isDirectory ? "dir" : "file"] as [string, EntryType])),
    // . で始まるフォルダを一覧に出さないサーバーがあるので、作れなければ、もうあるかを確かめる
    mkdir: async dir => {
      try { await c.send(`MKD ${dir}`); } catch (e) {
        const now = await c.pwd();
        try { await c.cd(dir); } catch { throw e; }
        await c.cd(now);
      }
    },
    put: (path, data) => c.uploadFrom(Readable.from(data.length ? [data] : []), path).then(() => undefined),
  };
}

// ── パス ──────────────────────────────────────────────────────

/** 制御文字は、FTP では別の命令として読まれるおそれがある */
const hasControl = (s: string) => /[\u0000-\u001f\u007f]/.test(s);
export const safePath = (p: string) => !!p && !hasControl(p) && !p.includes("\\") && p.split("/").every(s => s && s !== "." && s !== "..");

/** 置き場所のフォルダを、決まった形（末尾の / なし）にする */
export function parseRemoteDir(raw: unknown): { dir: string } | { error: string } {
  const text = String(raw ?? "").trim();
  if (!text) return { error: "サーバーの置き場所のフォルダを入れてください。例：/home/ユーザー名/www" };
  const body = text.replace(/\/+/g, "/").replace(/^\//, "").replace(/\/$/, "");
  if (text.length > 500 || (body && !safePath(body))) return { error: "置き場所のフォルダに、「..」や使えない文字が入っています。" };
  return { dir: `${text.startsWith("/") ? "/" : ""}${body}` };
}

const join = (dir: string, name: string) => (dir.endsWith("/") ? dir + name : `${dir}/${name}`);

/** つないだサーバーの、置き場所のフォルダ。ここより外には書かない */
export class RemoteDir {
  /** 一度見たフォルダの中身 */
  private readonly seen = new Map<string, Promise<Map<string, EntryType>>>();
  private constructor(private readonly driver: Driver, private readonly root: string) {}

  static async open(info: ConnInfo, root: string): Promise<RemoteDir> {
    const ip = await publicAddress(info.host);
    const driver = await (info.protocol === "sftp" ? openSftp(info, ip) : openFtps(info, ip));
    const dir = new RemoteDir(driver, root);
    try {
      await driver.check(root);
    } catch {
      const lost = !driver.alive();
      driver.close();
      throw lost ? new ConnError("connect", unreachable(info))
        : new ConnError("dir", `ログインはできましたが、置き場所のフォルダ「${root}」がありません（または、開く権限がありません）。`);
    }
    return dir;
  }

  get parallel() { return this.driver.parallel; }
  get alive() { return this.driver.alive(); }
  close() { this.driver.close(); }

  private entries(dir: string) {
    let hit = this.seen.get(dir);
    if (!hit) {
      hit = this.driver.list(dir);
      this.seen.set(dir, hit);
      hit.catch(() => this.seen.delete(dir));
    }
    return hit;
  }

  /** 下のフォルダ。無ければ作る */
  private readonly making = new Map<string, Promise<void>>();
  private enter(parent: string, name: string): Promise<void> {
    const dir = join(parent, name);
    let hit = this.making.get(dir);
    if (!hit) {
      hit = (async () => {
        const list = await this.entries(parent);
        const type = list.get(name);
        if (type === "dir") return;
        if (type === "link") throw new ConnError("file", `サーバーの「${name}」はリンクで、置き場所の外を指しているおそれがあるため、送りませんでした`);
        if (type === "file") throw new ConnError("file", `サーバーに「${name}」という同じ名前のファイルがあり、フォルダを作れませんでした`);
        try { await this.driver.mkdir(dir); } catch (e) {
          if (!this.alive) throw e;
          throw new ConnError("file", `サーバーにフォルダ「${name}」を作れませんでした（書き込む権限を確かめてください）`);
        }
        list.set(name, "dir");
      })();
      this.making.set(dir, hit);
      hit.catch(() => this.making.delete(dir));
    }
    return hit;
  }

  /** ファイルを置く（同じ名前があれば上書き）。path は置き場所からの相対パス */
  async put(path: string, data: Buffer): Promise<void> {
    if (!safePath(path)) throw new ConnError("file", "ファイル名に、使えない文字が入っています");
    const parts = path.split("/");
    const name = parts.pop()!;
    let dir = this.root;
    for (const p of parts) { await this.enter(dir, p); dir = join(dir, p); }
    const list = await this.entries(dir);
    const type = list.get(name);
    if (type === "link") throw new ConnError("file", "サーバーの同じ名前のものがリンクで、置き場所の外を指しているおそれがあるため、送りませんでした");
    if (type === "dir") throw new ConnError("file", "サーバーに、同じ名前のフォルダがあります");
    try { await this.driver.put(join(dir, name), data); } catch (e) {
      if (!this.alive) throw e;
      throw new ConnError("file", "サーバーに書き込めませんでした（書き込む権限と、容量の空きを確かめてください）");
    }
    list.set(name, "file");
  }
}
