import { Capacitor } from "@capacitor/core";

// Mac/iPad のネイティブアプリ(Capacitor)かどうかを判定する。
// タブ機能は Mac/iPad 版のみが対象で、Web版・iPhone版は対象外。
//  - Web(ブラウザ)はそもそもブラウザのタブが使えるため対象外。
//  - iPhone は画面が小さくタブUIが現実的でないため対象外(チケット対象端末も Mac/iPad のみ)。
// 判定は main.tsx の viewport 補正と同じく userAgent の iPhone 除外で行う。
export function isNativeTabletApp(): boolean {
  if (!Capacitor.isNativePlatform()) return false;
  if (/iPhone/.test(navigator.userAgent)) return false;
  return true;
}

/** ENHA2-059 PCのブラウザでもアプリ内タブを出す幅（これより狭い画面は今のまま） */
const WEB_TAB_MIN_WIDTH = 768;

/**
 * ENHA2-059 PCのブラウザでアプリ内タブを使うか。
 * Capacitor ではなく、iPhone・Android のスマホでもなく、幅 768px 以上のとき。
 * 判定はログイン後のシェルを選ぶときの1回だけ（幅を変えても途中で切り替えない。
 * 切り替えると開いていた画面がすべて作り直されるため）。
 */
export function isWebTabShell(): boolean {
  if (Capacitor.isNativePlatform()) return false;
  const ua = navigator.userAgent;
  if (/iPhone|iPod/.test(ua) || (/Android/.test(ua) && /Mobile/.test(ua))) return false;
  return window.innerWidth >= WEB_TAB_MIN_WIDTH;
}
