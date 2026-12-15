// 貼り付けてよいリンクを、対象プロジェクトのものだけに絞る TipTap の拡張（ENHA2-060-4）。
//
// RichEditor に linkScope を渡した画面（依頼リスト）だけで働く。渡さない画面では scope が null のままで、
// 貼り付けた中身にいっさい手を加えない。
//
// 貼り付けとドロップは、HTML・文字・Markdown のどの経路でも最後に ProseMirror の Slice になるので、
// そこで1回だけ見れば足りる（transformPasted）。
import { Extension } from "@tiptap/core";
import { Fragment, Slice } from "@tiptap/pm/model";
import type { Node as PMNode, Schema } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { isLinkAllowed, removeBlockedUrls, type LinkScopeKeys } from "@/app/lib/requestLinkScope";

export const LINK_SCOPE_GUARD_NAME = "linkScopeGuard";

export interface LinkScope {
  /** 対象プロジェクトの識別子と ID。対象プロジェクトが無い（未選択・その他）ときは null */
  keys: LinkScopeKeys;
}

export interface LinkScopeGuardStorage {
  scope: LinkScope | null;
  /** 取り除いたものがあったとき */
  onBlocked?: () => void;
}

interface Candidates {
  people: { id: string; name: string }[];
  tickets: { wbs: string }[];
  backlogItems: { id: string }[]; wikiItems: { id: string }[]; minuteItems: { id: string }[]; fileItems: { id: string }[];
}

/** 対象プロジェクトの候補にある # % $ のメンションか */
function isMentionAllowed(char: string, id: string, keys: LinkScopeKeys, c: Candidates): boolean {
  if (!keys) return false;
  if (char === "#") return c.tickets.some(t => t.wbs === id);
  if (char === "%") return c.fileItems.some(f => f.id === id);
  const i = id.indexOf(":");
  const type = id.slice(0, i);
  const list = type === "wiki" ? c.wikiItems : type === "minute" ? c.minuteItems : type === "backlog" ? c.backlogItems : [];
  return list.some(x => x.id === id.slice(i + 1));
}

function filterFragment(fragment: Fragment, schema: Schema, keys: LinkScopeKeys, c: Candidates, onBlock: () => void): Fragment {
  const nodes: PMNode[] = [];
  fragment.forEach(node => {
    if (node.isText) {
      const href = node.marks.find(m => m.type.name === "link")?.attrs.href as string | undefined;
      if (href && !isLinkAllowed(href, keys)) { onBlock(); return; }
      const { text, blocked } = removeBlockedUrls(node.text ?? "", keys);
      if (!blocked) { nodes.push(node); return; }
      onBlock();
      if (text) nodes.push(schema.text(text, node.marks));
      return;
    }
    if (node.type.name === "internalLink") {
      if (isLinkAllowed(String(node.attrs.href ?? ""), keys)) nodes.push(node);
      else onBlock();
      return;
    }
    if (node.type.name === "mention") {
      const char = String(node.attrs.mentionSuggestionChar ?? "@");
      const id = String(node.attrs.id ?? "");
      if (char !== "@") {
        if (isMentionAllowed(char, id, keys, c)) nodes.push(node);
        else onBlock();
        return;
      }
      // ほかの画面の @ は名前だけを持っていて、だれのことか決められない。候補にいない人も含めて、ただの文字にする
      if (c.people.some(p => p.id === id)) nodes.push(node);
      else nodes.push(schema.text(`@${node.attrs.label ?? id} `));
      return;
    }
    nodes.push(node.isLeaf ? node : node.copy(filterFragment(node.content, schema, keys, c, onBlock)));
  });
  return Fragment.fromArray(nodes);
}

export const LinkScopeGuard = Extension.create<Record<string, never>, LinkScopeGuardStorage>({
  name: LINK_SCOPE_GUARD_NAME,

  addStorage() {
    return { scope: null };
  },

  addProseMirrorPlugins() {
    const { editor } = this;
    // 貼り付けた中身がすべて取り除かれたときの目印。選んでいた文字まで消えないよう、貼り付け自体をやめる
    let nothingLeft = false;
    const takeNothingLeft = () => { const v = nothingLeft; nothingLeft = false; return v; };
    return [
      new Plugin({
        key: new PluginKey(LINK_SCOPE_GUARD_NAME),
        props: {
          transformPasted: slice => {
            nothingLeft = false;
            const { scope, onBlocked } = (editor.storage as any)[LINK_SCOPE_GUARD_NAME] as LinkScopeGuardStorage;
            if (!scope) return slice;
            let blocked = false;
            const candidates = (editor.storage as any).suggestionStore as Candidates;
            const content = filterFragment(slice.content, editor.schema, scope.keys, candidates, () => { blocked = true; });
            if (!blocked) return new Slice(content, slice.openStart, slice.openEnd);
            onBlocked?.();
            let rest = false;
            content.descendants(n => { if (n.isText ? !!n.text?.trim() : n.isLeaf && n.type.name !== "hardBreak") rest = true; });
            nothingLeft = !rest;
            return rest ? new Slice(content, slice.openStart, slice.openEnd) : Slice.empty;
          },
          handlePaste: takeNothingLeft,
          handleDrop: takeNothingLeft,
        },
      }),
    ];
  },
});
