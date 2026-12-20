// レンタルサーバーの環境へ、GitHub のファイルを送る機能（KAIZEN202612-052）のフロント側クライアント。
// 処理と権限の判定はサーバー（api/_lib/serverDeploy.ts）で行う。保存したパスワードは、応答に入らない。
import { callGithub } from "@/app/lib/github";

export type Protocol = "sftp" | "ftps";
export const PROTOCOL_LABEL: Record<Protocol, string> = { sftp: "SFTP", ftps: "FTPS" };
export const DEFAULT_PORT: Record<Protocol, number> = { sftp: 22, ftps: 21 };

export interface ServerEnv { projectId: string; repo: string; branch: string }
export interface ServerTarget {
  protocol: Protocol; host: string; port: number; username: string; remoteDir: string; sourceDir: string;
  /** 確かめてある、サーバーの鍵の指紋（SFTP だけ） */
  hostKey: string | null;
  /** 最後に接続を確かめた日時。接続先を変えると空になる */
  checkedAt: string | null;
  updatedByName: string | null; updatedAt: string;
}
export interface FailedFile { p: string; why: string }
export interface ServerSend {
  id: string; state: "running" | "done" | "failed" | "stopped";
  commit: string; commitMessage: string;
  /** 前回送ったコミット。null なら全部を送った */
  base: string | null;
  total: number; processed: number; sent: number; failed: FailedFile[];
  message: string | null; by: string | null; startedAt: string; finishedAt: string | null;
}
export interface ServerState { ready: true; target: ServerTarget | null; sends: ServerSend[] }

export interface SendPlan {
  commit: string; message: string; committedAt: string | null;
  base: string | null; baseAt: string | null; canDiff: boolean; baseLost: boolean;
  files: { path: string; size: number; added: boolean }[];
  /** GitHub では消えたが、サーバーに残るファイル */
  left: string[];
  unsendable: FailedFile[]; excluded: number; needsBuild: boolean; to: string; isProd: boolean;
}

export type CheckResult =
  | ({ ok: true } & ServerState)
  | { ok: false; kind: string; error: string }
  /** 鍵をまだ確かめていない（savedKey が null）か、前と変わっている */
  | { ok: false; key: string; savedKey: string | null };

const call = <T>(op: string, env: ServerEnv, body: Record<string, unknown> = {}) => callGithub<T>(`server-${op}`, { body: { ...env, ...body } });

/** DB の準備（add_server_deploy_KAIZEN202612-052.sql）がまだなら null。isProd … 本番の環境として扱うか */
export const fetchServerState = (env: ServerEnv) =>
  call<(ServerState & { isProd: boolean }) | { ready: false }>("state", env).then(r => (r.ready ? r : null));
export const saveServerTarget = (env: ServerEnv, p: {
  protocol: Protocol; host: string; port: number; username: string; password: string; remoteDir: string; sourceDir: string; before: string;
}) => call<ServerState>("target", env, p);
export const deleteServerTarget = (env: ServerEnv) => call<ServerState>("delete", env);
/** acceptKey … 画面で確かめた、サーバーの鍵の指紋 */
export const checkServer = (env: ServerEnv, acceptKey?: string) => call<CheckResult>("check", env, { acceptKey });
export const planServerSend = (env: ServerEnv, all: boolean) => call<SendPlan>("plan", env, { all });

type Sent = { send: ServerSend; busy?: boolean };
export const startServerSend = (env: ServerEnv, plan: SendPlan, all: boolean, confirmProd: boolean) =>
  call<Sent>("send", env, { commit: plan.commit, base: plan.base ?? "", count: plan.files.length, all, confirmProd });
/** 続きを少し送る。state が running のあいだ、くり返し呼ぶ */
export const stepServerSend = (env: ServerEnv, sendId: string) => call<Sent>("step", env, { sendId });
/** 送らずに、今の件数だけを読む */
export const peekServerSend = (env: ServerEnv, sendId: string) => call<Sent>("step", env, { sendId, peek: true });
export const resumeServerSend = (env: ServerEnv, sendId: string, confirmProd: boolean) => call<Sent>("resume", env, { sendId, confirmProd });
export const stopServerSend = (env: ServerEnv, sendId: string) => call<Sent>("stop", env, { sendId });
