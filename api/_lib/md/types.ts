// ★ src/app/lib/markdown/types.ts の写し（KAIZEN202612-090-1）★
//   API（api/ 配下）は src/ を読み込めない（Vercel の関数に同梱されない）ため、同じ中身をここに置いている。
//   AI が API で取り込んだ MD を、画面の MD 取り込みと同じ中身にするための写し。
//   ⚠️ 元のファイルを変えたら、ここも同じに直すこと（読み込みの拡張子 .js のほかは同じにしておく）。

// 貼り付けた Markdown テキストの中間表現(IR)。
//
// 出口が2つある（リッチエディタ用の HTML / ホワイトボード用の Excalidraw 要素）ため、
// 記事エクスポート(articleExport/htmlToDoc.ts)と同じく「パース → IR → 各レンダラー」に分ける。
// 対応範囲は TipTap のスキーマ（＝既存の htmlToMarkdown / clipboardTextSerializer が出力する範囲）
// に合わせてある。これにより dev-ticket → 外部 → dev-ticket のコピペが往復しても崩れない。

/** インライン要素。text は装飾フラグを持つ葉、link だけが子を持つ。 */
export type MdInline =
  | { t: "text"; v: string; bold?: boolean; italic?: boolean; strike?: boolean; code?: boolean }
  | { t: "link"; href: string; children: MdInline[] }
  | { t: "image"; src: string; alt: string };

export interface MdListItem {
  /** 項目の本文（1行目＋継続行） */
  children: MdInline[];
  /** チェックボックス付き項目（- [ ] / - [x]）。付いていなければ undefined */
  checked?: boolean;
  /** 入れ子のブロック（ほぼ入れ子リスト） */
  sub: MdBlock[];
}

export type MdBlock =
  | { t: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; children: MdInline[] }
  | { t: "para"; children: MdInline[] }
  | { t: "list"; ordered: boolean; start: number; items: MdListItem[] }
  | { t: "quote"; blocks: MdBlock[] }
  | { t: "code"; lang: string; code: string }
  | { t: "mermaid"; code: string }
  | { t: "table"; header: MdInline[][]; rows: MdInline[][][] }
  | { t: "hr" };
