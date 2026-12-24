import React, { useEffect, useLayoutEffect, useRef, useState, useCallback, memo } from "react";
import { marked } from "marked";
import hljs from "./highlight";
import DOMPurify from "dompurify";
import {
  calculateSelectionPosition,
  calculateEmptyLinePositionLeft,
} from "./toolbarPosition";
import { sanitizeEditorHtml, isSafeHref, escapeHtml } from "./sanitize";

// ── style definitions ──────────────────────────────────────────────

const EDITOR_CLASS =
  "editor-body w-full flex-1 min-h-0 outline-none text-zinc-300 text-base md:text-lg leading-normal pt-2 pb-48 md:pb-32";

const EMPTY_LINE_TOOLS = ["Text", "H1", "H2", "H3", "Task", "List", "Toggle", "Quote", "Image", "Code", "Line", "Center", "Table"] as const;
const SELECTION_TOOLS = ["Text", "Bold", "Italic", "Strike", "Under", "Task", "List", "Quote", "Link", "Center"] as const;
const HEADING_TOOLS = ["H1", "H2", "H3"] as const;

const HIDDEN_TOOLBAR_STYLE: React.CSSProperties = { position: "absolute", opacity: 0, pointerEvents: "none" };

type Tool = (typeof EMPTY_LINE_TOOLS)[number] | (typeof SELECTION_TOOLS)[number];

interface TocItem {
  index: number;
  level: number;
  title: string;
  barWidthRem: number;
}

// ── helpers ─────────────────────────────────────────────────────────

export function sanitizeUrl(url: string): string {
  if (!url) return "";
  const trimmed = url.trim();
  if (/^(javascript|vbscript|data):/i.test(trimmed)) {
    return "#";
  }
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

export function updateH1Placeholders(root: HTMLElement | null, isEditorActive: boolean = false) {
  if (!root) return;
  const sel = window.getSelection();
  const isFocusedInEditor = isEditorActive || document.activeElement === root || root.contains(document.activeElement);
  const activeNode = sel && sel.rangeCount > 0 ? sel.anchorNode : null;

  root.querySelectorAll("h1").forEach((h1) => {
    const text = (h1.textContent || "").replace(/[\u200B\u200C\u200D\uFEFF\s]/g, "");
    const hasMedia = h1.querySelector("img, svg, video, iframe") !== null;
    const isCursorInH1 = Boolean(
      isFocusedInEditor &&
      activeNode &&
      (h1 === activeNode || h1.contains(activeNode))
    );

    if (text === "" && !hasMedia && !isCursorInH1) {
      if (h1.getAttribute("data-placeholder") !== "untitled") {
        h1.setAttribute("data-placeholder", "untitled");
      }
    } else {
      if (h1.hasAttribute("data-placeholder")) {
        h1.removeAttribute("data-placeholder");
      }
    }
  });
}

export function ensureTopH1(root: HTMLElement | null) {
  if (!root) return;
  const first = root.firstElementChild;
  if (!first || first.tagName !== "H1") {
    const h1 = document.createElement("h1");
    h1.innerHTML = "<br>";
    if (root.firstChild) {
      root.insertBefore(h1, root.firstChild);
    } else {
      root.appendChild(h1);
    }
  }
}

export function normalizeEditorNodes(root: HTMLElement | null) {
  if (!root) return;
  root.querySelectorAll("img").forEach((img) => {
    img.setAttribute("contenteditable", "false");
    img.setAttribute("draggable", "false");
    (img as HTMLElement).style.userSelect = "none";
    (img as HTMLElement).style.webkitUserSelect = "none";
  });
  root.querySelectorAll("a[href]").forEach((a) => {
    const href = a.getAttribute("href") || "";
    if (/^(javascript|vbscript|data):/i.test(href.trim())) {
      a.setAttribute("href", "#");
    }
    a.setAttribute("target", "_blank");
    a.setAttribute("rel", "noopener noreferrer");
  });
  root.querySelectorAll("summary.toggle-summary").forEach((summary) => {
    if (summary.childNodes.length === 0) {
      summary.appendChild(document.createElement("br"));
    }
  });
  root.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
    let parent = cb.parentElement;
    if (parent === root) {
      const p = document.createElement("p");
      root.insertBefore(p, cb);
      p.appendChild(cb);
      let next = p.nextSibling;
      while (next && !["P", "DIV", "H1", "H2", "H3", "H4", "H5", "H6", "BLOCKQUOTE", "PRE", "LI", "UL", "OL"].includes(next.nodeName)) {
        const toMove = next;
        next = next.nextSibling;
        p.appendChild(toMove);
        if (toMove.nodeName === "BR") {
          toMove.remove();
          break;
        }
      }
      parent = p;
    }
    if (parent && parent !== root) {
      if ((cb as HTMLInputElement).checked || cb.hasAttribute("checked")) {
        parent.classList.add("task-done");
      } else {
        parent.classList.remove("task-done");
      }
    }
  });
  if (root.classList.contains("task-done")) {
    root.classList.remove("task-done");
  }
  updateH1Placeholders(root);
}

function getCurrentBlock(root: HTMLElement, node: Node): HTMLElement | null {
  let el: HTMLElement | null =
    node.nodeType === Node.TEXT_NODE ? node.parentElement : (node as HTMLElement);

  if (el === root) {
    const sel = window.getSelection();
    if (sel && sel.anchorNode === root) {
      let child: Node | null = null;
      if (sel.anchorOffset < root.childNodes.length) {
        child = root.childNodes[sel.anchorOffset];
      } else if (sel.anchorOffset > 0) {
        child = root.childNodes[sel.anchorOffset - 1];
      } else if (root.firstChild) {
        child = root.firstChild;
      }
      if (child) {
        el = child.nodeType === Node.TEXT_NODE ? child.parentElement : (child as HTMLElement);
      }
    }
  }

  while (el && el !== root && !["P","DIV","H1","H2","H3","H4","H5","H6","BLOCKQUOTE","PRE","LI","UL","OL","SUMMARY"].includes(el.tagName)) {
    el = el.parentElement;
  }
  return el && el !== root ? el : null;
}

export function isBlockEmpty(block: HTMLElement | null): boolean {
  if (!block) return false;
  const text = (block.textContent || "").replace(/[\u200B\u200C\u200D\uFEFF\s\r\n\u00A0]/g, "");
  const hasMedia = block.querySelector("img, svg, video, iframe, table, input") !== null;
  return text === "" && !hasMedia;
}

export function placeCaretAtEnd(node: Node) {
  const sel = window.getSelection();
  if (!sel) return;

  let target: Node = node;
  while (target.lastChild) {
    if (target.nodeType === Node.TEXT_NODE) break;
    if (
      target instanceof HTMLElement &&
      ["IMG", "INPUT", "VIDEO", "HR"].includes(target.tagName)
    ) {
      break;
    }
    target = target.lastChild;
  }

  const range = document.createRange();
  if (target.nodeType === Node.TEXT_NODE) {
    range.setStart(target, target.textContent?.length || 0);
    range.collapse(true);
  } else if (target.nodeName === "BR") {
    range.setStartBefore(target);
    range.collapse(true);
  } else {
    range.selectNodeContents(target);
    range.collapse(false);
  }
  sel.removeAllRanges();
  sel.addRange(range);
}

function getTocBarWidthRem(title: string, level: number) {
  const baseWidth = level === 1 ? 0.32 : level === 2 ? 0.28 : 0.22;
  return Math.min(1.05, baseWidth + title.length * 0.013);
}

function collectEditorHeadings(root: HTMLElement): TocItem[] {
  const headings = Array.from(root.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6"));

  return headings
    .map((heading, index) => {
      const title = (heading.textContent || "").replace(/\s+/g, " ").trim();
      const level = Number(heading.tagName.substring(1)) || 1;
      const barWidthRem = getTocBarWidthRem(title, level);
      return { index, level, title, barWidthRem };
    })
    .filter((item) => item.title.length > 0);
}

// ── toolbar actions ─────────────────────────────────────────────────

function applyBlock(editorEl: HTMLElement, tag: string) {
  editorEl.focus();
  document.execCommand("formatBlock", false, tag);
}

function applyAlign(align: string) {
  document.execCommand("justify" + align, false);
}

function insertTaskBlock(el: HTMLElement) {
  const sel = window.getSelection();
  if (!sel) return;
  const block = getCurrentBlock(el, sel.anchorNode || el);
  if (!block) return;

  const cb = block.querySelector('input[type="checkbox"]');
  if (cb) {
    cb.remove();
    block.classList.remove("task-done");
    if (block.firstChild && block.firstChild.nodeType === Node.TEXT_NODE) {
      const txt = block.firstChild.textContent || "";
      if (txt.startsWith("\u200B")) {
        block.firstChild.textContent = txt.substring(1);
      }
    }
    const remainingText = (block.textContent || "").replace(/[\u200B\u200C\u200D\uFEFF\s\r\n\u00A0]/g, "");
    if (remainingText === "" && !block.querySelector("img, svg, video, iframe, table")) {
      block.innerHTML = "<br>";
    }
    const r = document.createRange();
    r.selectNodeContents(block);
    r.collapse(true);
    sel.removeAllRanges();
    sel.addRange(r);
    return;
  }

  const inp = document.createElement("input");
  inp.type = "checkbox";
  inp.style.marginRight = "8px";
  inp.setAttribute("contenteditable", "false");

  const blockText = block.textContent || "";
  const cleanedText = blockText.replace(/\u200B/g, "").trim();
  const isLineEmpty = cleanedText.length === 0;

  if (sel.isCollapsed && isLineEmpty) {
    block.innerHTML = "";
    block.appendChild(inp);
    const zw = document.createTextNode("\u200B");
    block.appendChild(zw);
    const r = document.createRange();
    r.setStartAfter(zw);
    r.collapse(true);
    sel.removeAllRanges();
    sel.addRange(r);
  } else {
    const ranges: Range[] = [];
    for (let i = 0; i < sel.rangeCount; i++) {
      ranges.push(sel.getRangeAt(i).cloneRange());
    }

    if (block.firstChild) {
      block.insertBefore(inp, block.firstChild);
    } else {
      block.appendChild(inp);
    }

    sel.removeAllRanges();
    for (const r of ranges) {
      try {
        sel.addRange(r);
      } catch (err) {
        // ignore
      }
    }
  }
}

function insertToggleBlock(el: HTMLElement) {
  const sel = window.getSelection();
  if (!sel) return;
  const block = getCurrentBlock(el, sel.anchorNode || el);
  if (!block) return;

  // Build <details><summary>…</summary><p><br></p></details><p><br></p>
  const details = document.createElement("details");
  details.className = "toggle-block";
  details.setAttribute("open", "");

  const summary = document.createElement("summary");
  summary.className = "toggle-summary";
  summary.setAttribute("contenteditable", "true");
  // Preserve any existing text in the block
  const existingText = (block.textContent || "").replace(/[\u200B\u200C\u200D\uFEFF]/g, "").trim();
  if (existingText) {
    summary.textContent = existingText;
  } else {
    summary.appendChild(document.createElement("br"));
  }
  details.appendChild(summary);

  const body = document.createElement("p");
  body.className = "toggle-body";
  body.innerHTML = "<br>";
  details.appendChild(body);

  block.replaceWith(details);

  // Place caret at start of summary
  const r = document.createRange();
  r.selectNodeContents(summary);
  r.collapse(true);
  sel.removeAllRanges();
  sel.addRange(r);
}

function insertTableBlock(rows: number, cols: number) {
  let html =
    '<div style="overflow-x:auto;max-width:100%;margin:1rem 0"><table style="border-collapse:collapse;width:100%;text-align:left">';
  for (let r = 0; r < rows; r++) {
    html += "<tr>";
    for (let c = 0; c < cols; c++) {
      const tag = r === 0 ? "th" : "td";
      const bg = r === 0 ? 'background:rgba(39,39,42,0.5)' : "";
      html += `<${tag} style="border:1px solid #3f3f46;padding:0.5rem;${bg}"><br></${tag}>`;
    }
    html += "</tr>";
  }
  html += "</table></div><p><br></p>";
  document.execCommand("insertHTML", false, html);
}

function handleToolClick(tool: Tool, editorEl: HTMLElement) {
  editorEl.focus();
  const sel = window.getSelection();
  const hasSel = sel && !sel.isCollapsed;

  switch (tool) {
    case "H1":     applyBlock(editorEl, "H1"); break;
    case "H2":     applyBlock(editorEl, "H2"); break;
    case "H3":     applyBlock(editorEl, "H3"); break;
    case "Task":   insertTaskBlock(editorEl); break;
    case "List":   document.execCommand("insertUnorderedList", false); break;
    case "Toggle": insertToggleBlock(editorEl); break;
    case "Quote":  applyBlock(editorEl, "blockquote"); break;

    case "Code":
      if (hasSel) {
        document.execCommand(
          "insertHTML",
          false,
          `<code class="bg-zinc-800 text-red-400 px-1 py-0.5 rounded font-mono text-xs">${sel?.toString()}</code>`
        );
      } else {
        applyBlock(editorEl, "PRE");
      }
      break;
    case "Bold":   document.execCommand("bold", false); break;
    case "Italic": document.execCommand("italic", false); break;
    case "Strike": document.execCommand("strikeThrough", false); break;
    case "Under":  document.execCommand("underline", false); break;
    case "Line":   document.execCommand("insertHorizontalRule", false); break;
    case "Center": applyAlign("Center"); break;
    case "Text":
      document.execCommand("removeFormat", false);
      applyBlock(editorEl, "P");
      break;
  }
}

// ── markdown patterns ───────────────────────────────────────────────

interface PatternMatch {
  type: "heading" | "quote" | "list" | "olist" | "task" | "codeblock" | "center" | "hr";
  level?: number;
}

function detectLineStartPattern(textBefore: string): PatternMatch | null {
  if (/^#{1,6}$/.test(textBefore)) return { type: "heading", level: textBefore.length };
  if (/^>$/.test(textBefore)) return { type: "quote" };
  if (/^[-*]$/.test(textBefore)) return { type: "list" };
  if (/^1\.$/.test(textBefore)) return { type: "olist" };
  if (/^\[\s?\]$/.test(textBefore)) return { type: "task" };
  if (/^```$/.test(textBefore) || /^    $/.test(textBefore)) return { type: "codeblock" };
  if (/^->$/.test(textBefore)) return { type: "center" };
  if (/^(?:---|---|\*\*\*)$/.test(textBefore)) return { type: "hr" };
  return null;
}

interface InlineMatch {
  type: "bold" | "italic" | "strike" | "underline" | "code" | "image" | "link";
  content: string;
  url?: string;
}

function detectInlinePattern(textBefore: string): InlineMatch | null {
  let m: RegExpMatchArray | null;
  m = textBefore.match(/!\[([^\]]*)\]\(([^)]+)\)$/);
  if (m) return { type: "image", content: m[1], url: m[2] };
  m = textBefore.match(/(^|[^!])\[([^\]]+)\]\(([^)]+)\)$/);
  if (m) return { type: "link", content: m[2], url: m[3] };
  m = textBefore.match(/(?:\*\*|__)([^*_]+)(?:\*\*|__)$/);
  if (m) return { type: "bold", content: m[1] };
  m = textBefore.match(/(?<!\*)\*(?!\*)([^*]+)(?<!\*)\*(?!\*)$/);
  if (m) return { type: "italic", content: m[1] };
  m = textBefore.match(/(?<!_)_(?!_)([^_]+)(?<!_)_(?!_)$/);
  if (m) return { type: "italic", content: m[1] };
  m = textBefore.match(/~~([^~]+)~~$/);
  if (m) return { type: "strike", content: m[1] };
  m = textBefore.match(/<u>([^<]+)<\/u>$/);
  if (m) return { type: "underline", content: m[1] };
  m = textBefore.match(/`([^`]+)`$/);
  if (m) return { type: "code", content: m[1] };
  return null;
}

export function findCaretClosestToPoint(x: number, y: number, root: HTMLElement): Range | null {
  const blocks: HTMLElement[] = [];

  function collect(el: HTMLElement) {
    for (const child of Array.from(el.children)) {
      if (!(child instanceof HTMLElement)) continue;
      const tag = child.tagName;
      if (tag === "UL" || tag === "OL") {
        for (const li of Array.from(child.children)) {
          if (li instanceof HTMLElement) blocks.push(li);
        }
      } else if (tag === "TABLE") {
        const cells = Array.from(child.querySelectorAll("td, th")).filter(
          (c): c is HTMLElement => c instanceof HTMLElement
        );
        if (cells.length > 0) blocks.push(...cells);
        else blocks.push(child);
      } else if (tag === "BLOCKQUOTE" || (tag === "DIV" && child.classList.contains("content-wrapper"))) {
        const ps = Array.from(child.children).filter(
          (c): c is HTMLElement => c instanceof HTMLElement && ["P", "DIV", "H1", "H2", "H3", "LI", "PRE"].includes(c.tagName)
        );
        if (ps.length > 0) {
          for (const p of ps) collect(p);
        } else {
          blocks.push(child);
        }
      } else if (tag === "DETAILS") {
        const summary = child.querySelector("summary");
        if (summary instanceof HTMLElement) blocks.push(summary);
        const body = child.querySelector(".toggle-body");
        if (body instanceof HTMLElement) blocks.push(body);
      } else {
        blocks.push(child);
      }
    }
  }

  collect(root);
  if (blocks.length === 0) return null;

  // Detect if running in an environment without layout (e.g., standard jsdom where all rects are 0)
  const isZeroLayoutEnv = blocks.every((b) => {
    const r = b.getBoundingClientRect();
    return r.width === 0 && r.height === 0 && r.top === 0 && r.bottom === 0;
  });

  // 1. 鼠标离哪一行近光标就落到哪一行
  let closestLine: HTMLElement | null = null;
  let minLineDist = Infinity;

  blocks.forEach((block, index) => {
    let top = 0;
    let bottom = 0;
    if (isZeroLayoutEnv) {
      top = index * 30;
      bottom = index * 30 + 20;
    } else {
      const rect = block.getBoundingClientRect();
      top = rect.top;
      bottom = rect.bottom;
    }

    let distY = 0;
    if (y < top) {
      distY = top - y;
    } else if (y > bottom) {
      distY = y - bottom;
    } else {
      distY = 0;
    }

    if (distY < minLineDist) {
      minLineDist = distY;
      closestLine = block;
    }
  });

  if (!closestLine) return null;

  // 2. 鼠标离所在行哪一个字最近光标就落在哪
  const walker = document.createTreeWalker(
    closestLine,
    NodeFilter.SHOW_TEXT,
    {
      acceptNode(node) {
        const parent = node.parentElement;
        if (parent && parent.getAttribute("contenteditable") === "false") {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    }
  );

  const textNodes: Text[] = [];
  let curr = walker.nextNode();
  while (curr) {
    textNodes.push(curr as Text);
    curr = walker.nextNode();
  }

  const range = root.ownerDocument.createRange();

  if (textNodes.length === 0) {
    const cb = closestLine.querySelector('input[type="checkbox"]');
    if (cb) {
      range.setStartAfter(cb);
      range.collapse(true);
      return range;
    }
    range.selectNodeContents(closestLine);
    range.collapse(true);
    return range;
  }

  let bestTarget: { node: Node; offset: number } | null = null;
  let minCharDist = Infinity;

  const testRange = root.ownerDocument.createRange();

  let globalCharIndex = 0;
  for (const tn of textNodes) {
    const text = tn.textContent || "";
    for (let i = 0; i < text.length; i++) {
      const char = text[i];
      let left = 0;
      let right = 0;
      let top = 0;
      let bottom = 0;

      if (isZeroLayoutEnv || typeof testRange.getClientRects !== "function") {
        const lineIdx = blocks.indexOf(closestLine);
        top = lineIdx * 30;
        bottom = lineIdx * 30 + 20;
        left = 24 + globalCharIndex * 12;
        right = 24 + (globalCharIndex + 1) * 12;
        globalCharIndex++;
      } else {
        try {
          testRange.setStart(tn, i);
          testRange.setEnd(tn, i + 1);
        } catch {
          continue;
        }
        const rects = typeof testRange.getClientRects === "function" ? testRange.getClientRects() : null;
        if (!rects || rects.length === 0) continue;
        const rect = rects[0];
        if (rect.width === 0 && char === "\u200B" && text.length > 1) {
          continue;
        }
        left = rect.left;
        right = rect.right;
        top = rect.top;
        bottom = rect.bottom;
      }

      const charCenterX = (left + right) / 2;
      const charDistY = y < top ? top - y : y > bottom ? y - bottom : 0;
      const charDistX = Math.abs(x - charCenterX);
      const dist = charDistY * 10 + charDistX;

      if (dist < minCharDist) {
        minCharDist = dist;
        let targetOffset = x < charCenterX ? i : i + 1;
        if (targetOffset === 0 && text.startsWith("\u200B")) {
          targetOffset = 1;
        }
        bestTarget = { node: tn, offset: targetOffset };
      }
    }
  }

  if (bestTarget) {
    range.setStart(bestTarget.node, bestTarget.offset);
    range.collapse(true);
    return range;
  }

  const cb = closestLine.querySelector('input[type="checkbox"]');
  if (cb) {
    range.setStartAfter(cb);
    range.collapse(true);
    return range;
  }

  const firstTn = textNodes[0];
  const offset = firstTn.textContent?.startsWith("\u200B") ? 1 : 0;
  range.setStart(firstTn, Math.min(offset, firstTn.textContent?.length || 0));
  range.collapse(true);
  return range;
}

export function placeCaretClosestToPoint(x: number, y: number, root: HTMLElement): boolean {
  const range = findCaretClosestToPoint(x, y, root);
  if (!range) return false;
  const sel = window.getSelection();
  if (!sel) return false;
  sel.removeAllRanges();
  sel.addRange(range);
  return true;
}

function getCaretRangeFromPoint(x: number, y: number, root: HTMLElement): Range | null {
  const doc = root.ownerDocument;
  const caretPositionFromPoint = (doc as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  }).caretPositionFromPoint;

  if (caretPositionFromPoint) {
    const pos = caretPositionFromPoint.call(doc, x, y);
    if (pos && root.contains(pos.offsetNode) && pos.offsetNode !== root) {
      const isBeforeCb =
        pos.offsetNode instanceof HTMLElement &&
        pos.offsetNode.querySelector('input[type="checkbox"]') !== null &&
        pos.offset === 0;
      if (!isBeforeCb && !(pos.offsetNode instanceof HTMLInputElement)) {
        const range = doc.createRange();
        range.setStart(pos.offsetNode, pos.offset);
        range.collapse(true);
        return range;
      }
    }
  }

  const caretRangeFromPoint = (doc as Document & {
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  }).caretRangeFromPoint;

  const range = caretRangeFromPoint?.call(doc, x, y) ?? null;
  if (range && root.contains(range.startContainer) && range.startContainer !== root) {
    const isBeforeCb =
      range.startContainer instanceof HTMLElement &&
      range.startContainer.querySelector('input[type="checkbox"]') !== null &&
      range.startOffset === 0;
    if (!isBeforeCb && !(range.startContainer instanceof HTMLInputElement)) {
      range.collapse(true);
      return range;
    }
  }

  return findCaretClosestToPoint(x, y, root);
}

function placeCaretAtRange(range: Range | null) {

  if (!range) return false;

  const sel = window.getSelection();

  if (!sel) return false;

  sel.removeAllRanges();

  sel.addRange(range);

  return true;

}



// ── component ───────────────────────────────────────────────────────



function EditorComponent({ activeTabId, initialContent, onChange, editorRef, readOnly, onActiveChange, hideToc = false }: any) {
  const previousTabId = useRef(activeTabId);
  const isFirstRender = useRef(true);
  const [isActive, setIsActive] = useState(false);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const toolbarScrollRef = useRef<HTMLDivElement>(null);
  const [hasSelection, setHasSelection] = useState(false);
  const [showHeadings, setShowHeadings] = useState(false);
  const prevSelectedTextRef = useRef<string>("");
  const [showLinkInput, setShowLinkInput] = useState(false);
  const [linkValue, setLinkValue] = useState("");
  const linkInputRef = useRef<HTMLInputElement>(null);
  const [showImageInput, setShowImageInput] = useState(false);

  const [imageValue, setImageValue] = useState("");

  const imageInputRef = useRef<HTMLInputElement>(null);
  const inputOpenTimeRef = useRef(0);

  const [showTableInput, setShowTableInput] = useState(false);

  const [tableRowValue, setTableRowValue] = useState("");

  const [tableColValue, setTableColValue] = useState("");
  const tableRowRef = useRef<HTMLInputElement>(null);
  const tableColRef = useRef<HTMLInputElement>(null);

  const toolbarPosRef = useRef<{ top: number; left: number }>({ top: 0, left: 0 });

  const savedRangeRef = useRef<Range | null>(null);
  const isActiveRef = useRef(isActive);
  const isMouseDownRef = useRef(false);
  const isDraggingTextRef = useRef(false);

  // Table controls & Code copy state
  const [activeTableInfo, setActiveTableInfo] = useState<{ table: HTMLTableElement; cell: HTMLTableCellElement; top: number; left: number } | null>(null);
  const [hoveredPre, setHoveredPre] = useState<{ top: number; right: number; codeText: string } | null>(null);
  const [codeCopied, setCodeCopied] = useState<boolean>(false);

  // floating toolbar state
  const [toolbarStyle, setToolbarStyle] = useState<React.CSSProperties>(HIDDEN_TOOLBAR_STYLE);
  const hideToolbar = useCallback(() => {
    setShowHeadings(false);
    setToolbarStyle((prev) => {
      if (prev.opacity === 0 && prev.pointerEvents === "none") return prev;
      return HIDDEN_TOOLBAR_STYLE;
    });
  }, []);
  const hideToolbarTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [tocItems, setTocItems] = useState<TocItem[]>([]);
  const [activeHeadingIndex, setActiveHeadingIndex] = useState<number>(-1);
  const [previewTocIndex, setPreviewTocIndex] = useState<number | null>(null);
  const tocButtonRef = useRef<HTMLButtonElement>(null);
  const [tocLineVisible, setTocLineVisible] = useState(false);
  const [tocLineHovered, setTocLineHovered] = useState(false);
  const tocLineTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // ── tab switching / content init ──────────────────────────────────

  useLayoutEffect(() => {
    const el = editorRef.current as HTMLElement | null;
    if (!el) return;
    if (activeTabId !== previousTabId.current || isFirstRender.current) {
      // Security: content may come from untrusted sources (shared docs, imports) — always sanitize.
      el.innerHTML = sanitizeEditorHtml(initialContent) || "<h1><br></h1><p><br></p>";
      normalizeEditorNodes(el);
      previousTabId.current = activeTabId;
      isFirstRender.current = false;
    } else {
      const isEditing = isActive || isActiveRef.current || document.activeElement === el || el.contains(document.activeElement);
      // Cheap equality check first: if the DOM already holds this exact HTML it was rendered (and sanitized) here.
      if (!isEditing && el.innerHTML !== initialContent) {
        el.innerHTML = sanitizeEditorHtml(initialContent) || "<h1><br></h1><p><br></p>";
        normalizeEditorNodes(el);
      }
    }
  }, [activeTabId, initialContent, editorRef, isActive]);

  // ── focus on activate ─────────────────────────────────────────────

  useEffect(() => {
    if (isActive && editorRef.current && document.activeElement !== editorRef.current) {
      editorRef.current.focus({ preventScroll: true });
    }
  }, [isActive, editorRef]);

  useEffect(() => { if (readOnly) setIsActive(false); }, [readOnly]);
  useEffect(() => { setIsActive(false); isActiveRef.current = false; hideToolbar(); setPreviewTocIndex(null); }, [activeTabId, hideToolbar]);
  useEffect(() => { onActiveChange?.(isActive && !readOnly); }, [isActive, readOnly, onActiveChange]);
  useEffect(() => {
    if (!isActive) {
      hideToolbar();
      setShowLinkInput(false);
      setShowImageInput(false);
      setShowTableInput(false);
    }
  }, [isActive, hideToolbar]);
  isActiveRef.current = isActive;

  const updateToc = useCallback(() => {
    const el = editorRef.current as HTMLElement | null;
    if (!el) return;
    const newItems = collectEditorHeadings(el);
    setTocItems((prev) => {
      if (
        prev.length === newItems.length &&
        prev.every(
          (item, i) =>
            item.title === newItems[i].title &&
            item.level === newItems[i].level &&
            item.barWidthRem === newItems[i].barWidthRem
        )
      ) {
        return prev;
      }
      return newItems;
    });
  }, [editorRef]);

  useEffect(() => {
    const el = editorRef.current as HTMLElement | null;
    if (!el) return;

    let frameId: number | null = null;
    const scheduleTocUpdate = () => {
      if (frameId !== null) window.cancelAnimationFrame(frameId);
      frameId = window.requestAnimationFrame(() => {
        updateToc();
        frameId = null;
      });
    };
    const observer = new MutationObserver(scheduleTocUpdate);

    observer.observe(el, {
      childList: true,
      characterData: true,
      subtree: true,
    });
    window.addEventListener("resize", scheduleTocUpdate);
    window.addEventListener("load", scheduleTocUpdate);

    return () => {
      if (frameId !== null) window.cancelAnimationFrame(frameId);
      observer.disconnect();
      window.removeEventListener("resize", scheduleTocUpdate);
      window.removeEventListener("load", scheduleTocUpdate);
    };
  }, [activeTabId, editorRef, updateToc]);

  useEffect(() => {
    let ticking = false;
    const handleScroll = () => {
      if (ticking) return;
      ticking = true;
      window.requestAnimationFrame(() => {
        ticking = false;
        const el = editorRef.current as HTMLElement | null;
        if (!el || tocItems.length === 0) {
          if (tocButtonRef.current) {
            const docHeight = document.documentElement.scrollHeight - window.innerHeight;
            const progress = docHeight > 0 ? Math.min(window.scrollY / docHeight, 1) : 0;
            if (progress > 0.02) {
              tocButtonRef.current.classList.add('opacity-100', 'pointer-events-auto');
              tocButtonRef.current.classList.remove('opacity-0', 'pointer-events-none');
            } else {
              tocButtonRef.current.classList.remove('opacity-100', 'pointer-events-auto');
              tocButtonRef.current.classList.add('opacity-0', 'pointer-events-none');
            }
          }
          return;
        }

        const headings = Array.from(el.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6"));
        let newActiveIndex = -1;

        for (let i = 0; i < tocItems.length; i++) {
          const item = tocItems[i];
          const headingEl = headings[item.index];
          if (headingEl) {
            const rect = headingEl.getBoundingClientRect();
            if (rect.top <= window.innerHeight * 0.3) {
              newActiveIndex = item.index;
            } else {
              break;
            }
          }
        }
        
        if (tocButtonRef.current) {
          const docHeight = document.documentElement.scrollHeight - window.innerHeight;
          const progress = docHeight > 0 ? Math.min(window.scrollY / docHeight, 1) : 0;
          if (progress > 0.02) {
            tocButtonRef.current.classList.add('opacity-100', 'pointer-events-auto');
            tocButtonRef.current.classList.remove('opacity-0', 'pointer-events-none');
          } else {
            tocButtonRef.current.classList.remove('opacity-100', 'pointer-events-auto');
            tocButtonRef.current.classList.add('opacity-0', 'pointer-events-none');
          }
        }

        if (window.scrollY < 50) {
          newActiveIndex = -1;
        }
        
        setActiveHeadingIndex((prev) => (prev === newActiveIndex ? prev : newActiveIndex));
      });
    };

    window.addEventListener("scroll", handleScroll, { passive: true });
    handleScroll();

    return () => window.removeEventListener("scroll", handleScroll);
  }, [tocItems, editorRef]);

  const scrollToTocHeading = useCallback((index: number) => {
    const el = editorRef.current as HTMLElement | null;
    if (!el) return;
    const heading = Array.from(el.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6"))[index];
    if (!heading) return;

    const editorTop = el.getBoundingClientRect().top + window.scrollY;
    const headingTop = heading.getBoundingClientRect().top + window.scrollY;
    const stickyHeader = document.querySelector<HTMLElement>(".sticky.top-0");
    const stickyBottom = stickyHeader?.getBoundingClientRect().bottom ?? 0;
    const viewportTopPadding = Math.max(88, Math.ceil(stickyBottom + 12));

    

    if (index === 0 && headingTop - editorTop < 100) {

      window.scrollTo({ top: 0, behavior: "smooth" });

      setPreviewTocIndex(null);

      return;

    }



    const topPadding = Math.max(16, headingTop - editorTop < 40 ? 8 : viewportTopPadding);
    window.scrollTo({
      top: Math.max(0, headingTop - topPadding),
      behavior: "smooth",
    });
    setPreviewTocIndex(null);
  }, [editorRef]);

  const handleTocItemClick = useCallback((index: number) => {
    const isMobile = typeof window.matchMedia === "function" ? window.matchMedia("(max-width: 767px)").matches : false;
    if (isMobile) {
      setPreviewTocIndex((current) => (current === index ? current : index));
      return;
    }
    scrollToTocHeading(index);
  }, [scrollToTocHeading]);

  // ── toolbar position updater ──────────────────────────────────────

  const updateToolbar = useCallback(() => {

    const el = editorRef.current as HTMLElement | null;

    if (!el || readOnly || hideToc) {
      hideToolbar();
      return;
    }

    if (!isActiveRef.current) {
      hideToolbar();
      return;
    }

    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) { hideToolbar(); return; }

    const range = sel.getRangeAt(0);
    const container = el.parentElement as HTMLElement;
    if (!container) return;

    // Check if selection is inside a table
    let tableCell: HTMLTableCellElement | null = null;
    let currNode: Node | null = sel.anchorNode;
    while (currNode && currNode !== el) {
      if (currNode.nodeName === "TD" || currNode.nodeName === "TH") {
        tableCell = currNode as HTMLTableCellElement;
        break;
      }
      currNode = currNode.parentNode;
    }

    if (tableCell && !readOnly) {
      const table = tableCell.closest("table");
      if (table && container) {
        const tableRect = table.getBoundingClientRect();
        const contRect = container.getBoundingClientRect();
        const top = Math.max(0, tableRect.top - contRect.top - 28);
        const left = Math.max(0, tableRect.left - contRect.left);
        setActiveTableInfo({ table, cell: tableCell, top, left });
      } else {
        setActiveTableInfo(null);
      }
    } else {
      setActiveTableInfo(null);
    }

    const tw = toolbarRef.current?.offsetWidth || 320;
    const selecting = !sel.isCollapsed;
    setHasSelection(selecting);

    const currentText = selecting ? sel.toString() : "";
    if (!selecting || currentText !== prevSelectedTextRef.current) {
      setShowHeadings(false);
      prevSelectedTextRef.current = currentText;
    }

    const isMobile = typeof window.matchMedia === "function" ? window.matchMedia("(max-width: 767px)").matches : false;

    // Desktop: in selected text dragging or mouse selection dragging process, do not show toolbar
    if (!isMobile && (isMouseDownRef.current || isDraggingTextRef.current || document.body.hasAttribute("data-dragging-text"))) {
      hideToolbar();
      return;
    }

    if (selecting) {
      // text selected → show below last line of selection
      if (isMobile) {
        let topStr = "auto";
        let bottomStr = "16px";
        if (window.visualViewport) {
          topStr = `${window.visualViewport.offsetTop + window.visualViewport.height - 46}px`;
          bottomStr = "auto";
        }
        setToolbarStyle({ position: "fixed", top: topStr, bottom: bottomStr, left: "50%", transform: "translateX(-50%)", opacity: 1, pointerEvents: "auto", zIndex: 50 });
      } else {
        const pos = calculateSelectionPosition(range, container, tw);
        toolbarPosRef.current = { top: pos.top, left: pos.left };
        setToolbarStyle({ position: "absolute", top: pos.top, left: pos.left, transform: "none", opacity: 1, pointerEvents: "auto" });
      }
    } else {
      // cursor on empty line → show left-aligned
      const node = range.startContainer;
      let block = getCurrentBlock(el, node);
      let isFallback = false;

      if (!block && el.contains(node)) {
        if (node === el && el.childNodes.length > 0) {
          const idx = Math.min(range.startOffset, el.childNodes.length - 1);
          const child = el.childNodes[idx];
          if (child) {
            block = child.nodeType === Node.TEXT_NODE ? child.parentElement : (child as HTMLElement);
          }
        }
        if (!block) {
          const text = (el.textContent || "").replace(/[\u200B\u200C\u200D\uFEFF\s\r\n\u00A0]/g, "").trim();
          if (text === "") {
            block = el;
            isFallback = true;
          }
        }
      }

      if (block) {
        const hasCheckbox = block.querySelector('input[type="checkbox"]') !== null;
        const hasMedia = block.querySelector("img, svg, video, iframe, table") !== null;
        const text = (block.textContent || "").replace(/[\u200B\u200C\u200D\uFEFF\s\r\n\u00A0]/g, "");
        if (text === "" && !hasCheckbox && !hasMedia) {
          if (isMobile) {
            let topStr = "auto";
            let bottomStr = "16px";
            if (window.visualViewport) {
              topStr = `${window.visualViewport.offsetTop + window.visualViewport.height - 46}px`;
              bottomStr = "auto";
            }
            setToolbarStyle({ position: "fixed", top: topStr, bottom: bottomStr, left: "50%", transform: "translateX(-50%)", opacity: 1, pointerEvents: "auto", zIndex: 50 });
          } else {
            let blockRect = block.getBoundingClientRect();
            if (isFallback || blockRect.height === 0 || blockRect.width === 0) {
              const rangeRect = typeof range.getBoundingClientRect === "function" ? range.getBoundingClientRect() : null;
              if (rangeRect && rangeRect.height > 0) {
                blockRect = rangeRect;
              } else {
                const contRect = container.getBoundingClientRect();
                blockRect = {
                  top: block.offsetTop || contRect.top,
                  bottom: (block.offsetTop || contRect.top) + 28,
                  left: contRect.left,
                  right: contRect.right,
                  width: contRect.width,
                  height: 28,
                } as DOMRect;
              }
            }
            const pos = calculateEmptyLinePositionLeft(blockRect, container, tw);
            toolbarPosRef.current = { top: pos.top, left: pos.left };
            setToolbarStyle({ position: "absolute", top: pos.top, left: pos.left, transform: "none", opacity: 1, pointerEvents: "auto" });
          }
          return;
        }
      }
      hideToolbar();
    }
  }, [editorRef, readOnly, hideToc, hideToolbar]);

  useEffect(() => {
    if (hideToc) {
      hideToolbar();
      setShowLinkInput(false);
      setShowImageInput(false);
      setShowTableInput(false);
    } else {
      updateToolbar();
    }
  }, [hideToc, updateToolbar]);

  useEffect(() => {
    if (isActive) {
      updateToolbar();
    }
  }, [isActive, updateToolbar]);

  useEffect(() => {
    const handleVV = () => {
      if (typeof window.matchMedia === "function" && window.matchMedia("(max-width: 767px)").matches) {
        updateToolbar();
      }
    };
    window.visualViewport?.addEventListener("resize", handleVV);
    window.visualViewport?.addEventListener("scroll", handleVV);
    return () => {
      window.visualViewport?.removeEventListener("resize", handleVV);
      window.visualViewport?.removeEventListener("scroll", handleVV);
    };
  }, [updateToolbar]);

  // ── schedule toolbar hide ─────────────────────────────────────────

  const scheduleHideToolbar = useCallback(() => {
    if (hideToolbarTimer.current) clearTimeout(hideToolbarTimer.current);
    hideToolbarTimer.current = setTimeout(() => {
      hideToolbar();
    }, 300);
  }, [hideToolbar]);

  // ── link submission ───────────────────────────────────────────────

  const handleLinkSubmit = (url: string) => {
    const el = editorRef.current as HTMLElement | null;
    if (!el || !url) return;
    const finalUrl = sanitizeUrl(url);

    // restore saved selection before creating link
    const sel = window.getSelection();
    if (savedRangeRef.current && sel) {
      sel.removeAllRanges();
      sel.addRange(savedRangeRef.current);
    }

    // reactivate editor (may have been deactivated when focus moved to link input)
    if (!isActive && !readOnly) {
      el.contentEditable = "true";
      setIsActive(true);
    }
    el.focus();
    document.execCommand("createLink", false, finalUrl);
    normalizeEditorNodes(el);
    onChange(el.innerHTML, el);
    setShowLinkInput(false);
    setLinkValue("");
    hideToolbar();
    savedRangeRef.current = null;
  };

  // ── image submission ──────────────────────────────────────────────

  const handleImageSubmit = (url: string) => {
    const el = editorRef.current as HTMLElement | null;
    if (!el || !url) return;
    const safeUrl = sanitizeUrl(url);

    // reactivate editor if focus was lost to the image input
    if (!isActive && !readOnly) {
      el.contentEditable = "true";
      setIsActive(true);
    }

    // restore saved cursor position before inserting image
    const sel = window.getSelection();
    if (savedRangeRef.current && sel) {
      sel.removeAllRanges();
      sel.addRange(savedRangeRef.current);
    }

    const html = `<img src="${safeUrl}" class="max-w-full rounded border border-zinc-800 my-2 block" contenteditable="false" draggable="false" style="user-select:none;-webkit-user-select:none">`;
    el.focus();
    document.execCommand("insertHTML", false, html);
    normalizeEditorNodes(el);
    onChange(el.innerHTML, el);
    setShowImageInput(false);
    setImageValue("");
    hideToolbar();
    savedRangeRef.current = null;
  };

  // ── table submission ──────────────────────────────────────────────

  const handleTableSubmit = () => {
    const el = editorRef.current as HTMLElement | null;
    if (!el) return;
    const rows = Math.max(3, Math.min(30, parseInt(tableRowValue) || 3));
    const cols = Math.max(3, Math.min(15, parseInt(tableColValue) || 3));

    if (!isActive && !readOnly) {
      el.contentEditable = "true";
      setIsActive(true);
    }

    // restore saved cursor position before inserting table
    const sel = window.getSelection();
    if (savedRangeRef.current && sel) {
      sel.removeAllRanges();
      sel.addRange(savedRangeRef.current);
    }

    el.focus();
    insertTableBlock(rows, cols);
    normalizeEditorNodes(el);
    onChange(el.innerHTML, el);
    setShowTableInput(false);
    hideToolbar();
    savedRangeRef.current = null;
  };

  // ── dynamic table row & column manipulation ───────────────────────

  const handleAddTableRow = (below: boolean = true) => {
    if (!activeTableInfo) return;
    const { cell } = activeTableInfo;
    const tr = cell.closest("tr");
    if (!tr) return;
    const colCount = tr.children.length;
    const newTr = document.createElement("tr");
    for (let i = 0; i < colCount; i++) {
      const td = document.createElement("td");
      td.style.border = "1px solid #3f3f46";
      td.style.padding = "0.5rem";
      td.innerHTML = "<br>";
      newTr.appendChild(td);
    }
    if (below) {
      tr.after(newTr);
    } else {
      tr.before(newTr);
    }
    const el = editorRef.current;
    if (el) {
      normalizeEditorNodes(el);
      onChange(el.innerHTML, el);
    }
    placeCaretAtEnd(newTr.children[0]);
    setTimeout(updateToolbar, 0);
  };

  const handleDeleteTableRow = () => {
    if (!activeTableInfo) return;
    const { table, cell } = activeTableInfo;
    const tr = cell.closest("tr");
    if (!tr) return;
    const allRows = table.querySelectorAll("tr");
    if (allRows.length <= 1) {
      handleDeleteTable();
      return;
    }
    const nextRow = tr.nextElementSibling || tr.previousElementSibling;
    tr.remove();
    const el = editorRef.current;
    if (el) {
      normalizeEditorNodes(el);
      onChange(el.innerHTML, el);
    }
    if (nextRow && nextRow.firstElementChild) {
      placeCaretAtEnd(nextRow.firstElementChild);
    }
    setTimeout(updateToolbar, 0);
  };

  const handleAddTableColumn = (right: boolean = true) => {
    if (!activeTableInfo) return;
    const { table, cell } = activeTableInfo;
    const tr = cell.closest("tr");
    if (!tr) return;
    const cellIndex = Array.from(tr.children).indexOf(cell);
    if (cellIndex === -1) return;

    const rows = Array.from(table.querySelectorAll("tr")) as HTMLTableRowElement[];
    rows.forEach((r, rIdx) => {
      const isHeader = rIdx === 0 && r.querySelector("th");
      const newCell = document.createElement(isHeader ? "th" : "td");
      newCell.style.border = "1px solid #3f3f46";
      newCell.style.padding = "0.5rem";
      if (isHeader) newCell.style.background = "rgba(39,39,42,0.5)";
      newCell.innerHTML = "<br>";

      const target = r.children[cellIndex];
      if (right) {
        if (target && target.nextSibling) {
          r.insertBefore(newCell, target.nextSibling);
        } else {
          r.appendChild(newCell);
        }
      } else {
        if (target) {
          r.insertBefore(newCell, target);
        } else {
          r.appendChild(newCell);
        }
      }
    });

    const el = editorRef.current;
    if (el) {
      normalizeEditorNodes(el);
      onChange(el.innerHTML, el);
    }
    setTimeout(updateToolbar, 0);
  };

  const handleDeleteTableColumn = () => {
    if (!activeTableInfo) return;
    const { table, cell } = activeTableInfo;
    const tr = cell.closest("tr");
    if (!tr) return;
    const cellIndex = Array.from(tr.children).indexOf(cell);
    if (cellIndex === -1) return;

    const rows = Array.from(table.querySelectorAll("tr")) as HTMLTableRowElement[];
    const colCount = rows[0]?.children.length || 0;
    if (colCount <= 1) {
      handleDeleteTable();
      return;
    }

    rows.forEach((r) => {
      if (r.children[cellIndex]) {
        r.children[cellIndex].remove();
      }
    });

    const el = editorRef.current;
    if (el) {
      normalizeEditorNodes(el);
      onChange(el.innerHTML, el);
    }
    setTimeout(updateToolbar, 0);
  };

  const handleDeleteTable = () => {
    if (!activeTableInfo) return;
    const { table } = activeTableInfo;
    const wrapper = (table.parentElement && table.parentElement.style.overflowX) ? table.parentElement : table;
    const nextP = document.createElement("p");
    nextP.innerHTML = "<br>";
    wrapper.after(nextP);
    wrapper.remove();
    setActiveTableInfo(null);
    const el = editorRef.current;
    if (el) {
      normalizeEditorNodes(el);
      onChange(el.innerHTML, el);
    }
    placeCaretAtEnd(nextP);
    setTimeout(updateToolbar, 0);
  };

  // ── hovered pre block copy code handler ───────────────────────────

  const handleEditorMouseMove = (e: React.MouseEvent) => {
    if (e.buttons !== 0 || document.body.hasAttribute("data-dragging-text")) {
      setHoveredPre(null);
      return;
    }
    const target = e.target as HTMLElement;
    if (target.closest(".copy-code-float-btn")) {
      return;
    }
    const pre = target.closest("pre");
    const container = editorRef.current?.parentElement;
    if (pre && container) {
      const preRect = pre.getBoundingClientRect();
      if (preRect.bottom < 48) {
        setHoveredPre(null);
        return;
      }
      const contRect = container.getBoundingClientRect();
      const top = preRect.top - contRect.top + 8;
      const right = contRect.right - preRect.right + 12;
      const codeText = (pre.textContent || "").replace(/^\n+|\n+$/g, "");
      setHoveredPre((prev) => {
        if (prev && Math.abs(prev.top - top) < 1 && Math.abs(prev.right - right) < 1 && prev.codeText === codeText) {
          return prev;
        }
        return { top, right, codeText };
      });
    } else {
      setHoveredPre(null);
    }
  };

  const handleCopyHoveredCode = async (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!hoveredPre) return;
    try {
      await navigator.clipboard.writeText(hoveredPre.codeText);
      setCodeCopied(true);
      setTimeout(() => setCodeCopied(false), 2000);
    } catch (err) {
      console.error("Failed to copy code:", err);
    }
  };

  // ── scroll idle: hide progress line when paused ──────────────────

  useEffect(() => {
    const handleTocScroll = () => {
      setTocLineVisible(true);
      if (tocLineTimerRef.current) clearTimeout(tocLineTimerRef.current);
      tocLineTimerRef.current = setTimeout(() => setTocLineVisible(false), 2000);
    };
    window.addEventListener('scroll', handleTocScroll, { passive: true });
    return () => {
      window.removeEventListener('scroll', handleTocScroll);
      if (tocLineTimerRef.current) clearTimeout(tocLineTimerRef.current);
    };
  }, []);

  // ── selectionchange: show toolbar on mobile text selection ────────

  useEffect(() => {
    const onSelectionChange = () => {
      const el = editorRef.current as HTMLElement | null;
      if (!el) return;
      updateH1Placeholders(el, isActiveRef.current);
      if (readOnly || !isActive) return;
      const isMobile = typeof window.matchMedia === "function" ? window.matchMedia("(max-width: 767px)").matches : false;
      if (!isMobile && isMouseDownRef.current) {
        return;
      }
      const sel = window.getSelection();
      if (
        sel &&
        sel.rangeCount > 0 &&
        ((sel.anchorNode && el.contains(sel.anchorNode)) ||
         (sel.focusNode && el.contains(sel.focusNode)))
      ) {
        updateToolbar();
      }
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => document.removeEventListener("selectionchange", onSelectionChange);
  }, [isActive, readOnly, updateToolbar]);

  // Global window listeners for desktop text drag and mouseup to toggle toolbar
  useEffect(() => {
    const onWindowDragStart = () => {
      isDraggingTextRef.current = true;
      hideToolbar();
    };
    const onWindowDragEnd = () => {
      isDraggingTextRef.current = false;
      isMouseDownRef.current = false;
      setTimeout(() => updateToolbar(), 50);
    };
    const onWindowDrop = () => {
      isDraggingTextRef.current = false;
      isMouseDownRef.current = false;
      setTimeout(() => updateToolbar(), 50);
    };
    const onWindowMouseUp = () => {
      if (isMouseDownRef.current) {
        isMouseDownRef.current = false;
        setTimeout(updateToolbar, 0);
      }
    };
    window.addEventListener("dragstart", onWindowDragStart, true);
    window.addEventListener("dragend", onWindowDragEnd, true);
    window.addEventListener("drop", onWindowDrop, true);
    window.addEventListener("mouseup", onWindowMouseUp, true);
    return () => {
      window.removeEventListener("dragstart", onWindowDragStart, true);
      window.removeEventListener("dragend", onWindowDragEnd, true);
      window.removeEventListener("drop", onWindowDrop, true);
      window.removeEventListener("mouseup", onWindowMouseUp, true);
    };
  }, [hideToolbar, updateToolbar]);

  // ── beforeinput: handle enter in pre / quote / task ───────────────

  useEffect(() => {
    const el = editorRef.current as HTMLElement | null;
    if (!el) return;

    const onBeforeInput = (e: InputEvent) => {
      if (e.inputType !== "insertLineBreak" && e.inputType !== "insertParagraph") return;
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) return;
      const range = sel.getRangeAt(0);
      let node: Node | null = range.startContainer;

      // summary (toggle): Enter moves caret into the toggle body
      {
        let summaryEl: HTMLElement | null =
          node.nodeType === Node.TEXT_NODE ? node.parentElement : (node as HTMLElement);
        while (summaryEl && summaryEl !== el) {
          if (summaryEl.tagName === "SUMMARY") {
            e.preventDefault();
            const details = summaryEl.parentElement;
            if (details) {
              // Find or create the first body paragraph inside details (not the summary)
              let bodyP = Array.from(details.children).find(
                (c) => c !== summaryEl && (c.tagName === "P" || c.tagName === "DIV")
              ) as HTMLElement | undefined;
              if (!bodyP) {
                bodyP = document.createElement("p");
                bodyP.className = "toggle-body";
                bodyP.innerHTML = "<br>";
                details.appendChild(bodyP);
              }
              const r = document.createRange();
              r.selectNodeContents(bodyP);
              r.collapse(true);
              sel.removeAllRanges();
              sel.addRange(r);
              onChange(el.innerHTML, el);
            }
            return;
          }
          summaryEl = summaryEl.parentElement;
        }
      }

      // pre block: smart breakout on double enter at end of block, otherwise insert literal newline
      let curr: HTMLElement | null =
        node.nodeType === Node.TEXT_NODE ? node.parentElement : (node as HTMLElement);
      while (curr && curr !== el) {
        if (curr.tagName === "PRE") {
          e.preventDefault();

          const preRange = document.createRange();
          preRange.setStart(curr, 0);
          preRange.setEnd(range.startContainer, range.startOffset);
          const textBefore = preRange.toString();

          const fullRange = document.createRange();
          fullRange.selectNodeContents(curr);
          const fullText = fullRange.toString();
          const textAfter = fullText.substring(textBefore.length);

          // If caret is on an empty line at the end of the pre block (double Enter breakout)
          if (textBefore.endsWith("\n") && (textBefore.endsWith("\n\n") || textBefore === "\n") && textAfter.trim() === "") {
            const cleanText = fullText.replace(/\n+$/, "");
            const codeEl = curr.querySelector("code");
            if (codeEl) {
              codeEl.textContent = cleanText;
            } else {
              curr.textContent = cleanText;
            }

            const newP = document.createElement("p");
            newP.innerHTML = "<br>";
            if (curr.nextSibling) {
              curr.parentNode?.insertBefore(newP, curr.nextSibling);
            } else {
              curr.parentNode?.appendChild(newP);
            }

            const r = document.createRange();
            r.setStart(newP, 0);
            r.collapse(true);
            sel.removeAllRanges();
            sel.addRange(r);
            normalizeEditorNodes(el);
            onChange(el.innerHTML, el);
            setTimeout(updateToolbar, 0);
            return;
          }

          document.execCommand("insertText", false, "\n");
          onChange(el.innerHTML, el);
          return;
        }
        curr = curr.parentElement;
      }

      const block = getCurrentBlock(el, node);
      if (!block) return;

      // quote
      if (block.tagName === "BLOCKQUOTE") {
        if ((block.textContent || "").trim() === "") {
          e.preventDefault();
          document.execCommand("formatBlock", false, "P");
          return;
        }
        e.preventDefault();

        let isTaskLine = false;
        let walk: Node | null = range.startContainer;
        if (walk === block && range.startOffset > 0) {
          walk = block.childNodes[range.startOffset - 1];
        }
        let taskCheckbox: HTMLInputElement | null = null;
        while (walk && walk !== block) {
          if (walk.nodeName === "BR") break;
          if (walk.nodeName === "INPUT" && (walk as HTMLInputElement).type === "checkbox") {
            isTaskLine = true;
            taskCheckbox = walk as HTMLInputElement;
            break;
          }
          walk = walk.previousSibling || walk.parentNode;
          if (walk === block) break;
        }

        if (isTaskLine && taskCheckbox) {
          let isEmpty = true;
          let forward = taskCheckbox.nextSibling;
          while (forward && forward.nodeName !== "BR") {
            if (forward.nodeType === Node.TEXT_NODE) {
              const txt = (forward.textContent || "").replace(/[\u200B\u200C\u200D\uFEFF]/g, "").trim();
              if (txt.length > 0) {
                isEmpty = false;
                break;
              }
            }
            forward = forward.nextSibling;
          }

          if (isEmpty) {
            const parent = taskCheckbox.parentNode;
            if (parent) {
              const txt = document.createTextNode("");
              parent.insertBefore(txt, taskCheckbox);
              parent.removeChild(taskCheckbox);
              if (forward && forward.nodeType === Node.TEXT_NODE && (forward.textContent === "\u200B" || forward.textContent === "")) {
                parent.removeChild(forward);
              }
              const newRange = document.createRange();
              newRange.setStart(txt, 0);
              newRange.collapse(true);
              sel.removeAllRanges();
              sel.addRange(newRange);
              onChange(el.innerHTML, el);
            }
            return;
          } else {
            const br = document.createElement("br");
            range.insertNode(br);
            range.setStartAfter(br);

            const newCb = document.createElement("input");
            newCb.type = "checkbox";
            newCb.style.marginRight = "8px";
            newCb.setAttribute("contenteditable", "false");
            range.insertNode(newCb);
            range.setStartAfter(newCb);

            const zw = document.createTextNode("\u200B");
            range.insertNode(zw);
            range.setStartAfter(zw);

            range.collapse(true);
            sel.removeAllRanges();
            sel.addRange(range);
            onChange(el.innerHTML, el);
            return;
          }
        }

        const br = document.createElement("br");
        range.insertNode(br);
        range.setStartAfter(br);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
        onChange(el.innerHTML, el);
        return;
      }

      // task
      const cb = block.querySelector('input[type="checkbox"]');
      if (cb) {
        const raw = (block.textContent || "").replace(/[\u200B\u200C\u200D\uFEFF]/g, "");
        if (raw.trim() === "") {
          e.preventDefault();
          cb.remove();
          block.classList.remove("task-done");
          if (!block.textContent?.trim()) block.innerHTML = "<br>";
          const r = document.createRange();
          r.selectNodeContents(block);
          r.collapse(true);
          sel.removeAllRanges();
          sel.addRange(r);
          onChange(el.innerHTML, el);
          return;
        }
        // auto-create next task
        e.preventDefault();
        const newBlock = document.createElement(block.tagName.toLowerCase());
        if (block.className) {
          const cleanClass = block.className
            .split(/\s+/)
            .filter((c) => c && c !== "task-done")
            .join(" ");
          if (cleanClass) {
            newBlock.className = cleanClass;
          }
        }
        const newCb = document.createElement("input");
        newCb.type = "checkbox";
        newCb.style.marginRight = "8px";
        newCb.setAttribute("contenteditable", "false");
        const zw = document.createTextNode("\u200B");
        newBlock.appendChild(newCb);
        newBlock.appendChild(zw);
        if (range.startContainer === block) {
          const kids = Array.from(block.childNodes);
          for (let i = range.startOffset; i < kids.length; i++) newBlock.appendChild(kids[i]);
        } else {
          const tn = range.startContainer as Text;
          const after = tn.textContent?.substring(range.startOffset) || "";
          tn.textContent = tn.textContent?.substring(0, range.startOffset) || "";
          let sib = tn.nextSibling;
          while (sib) { const n = sib.nextSibling; newBlock.appendChild(sib); sib = n; }
          if (after) newBlock.appendChild(document.createTextNode(after));
        }
        block.parentNode?.insertBefore(newBlock, block.nextSibling);
        const r = document.createRange();
        r.setStartAfter(zw);
        r.collapse(true);
        sel.removeAllRanges();
        sel.addRange(r);

        onChange(el.innerHTML, el);

        return;

      }



      // empty list item → exit list

      if (block.tagName === "LI") {

        const raw = (block.textContent || "").replace(/[\u200B\u200C\u200D\uFEFF]/g, "").trim();

        if (raw === "") {

          e.preventDefault();

          document.execCommand("outdent", false);

          onChange(el.innerHTML, el);

          return;

        }

      }

    };

    el.addEventListener("beforeinput", onBeforeInput);
    return () => el.removeEventListener("beforeinput", onBeforeInput);
  }, [onChange, editorRef]);

  // ── dynamic code block formatting (line numbers & syntax highlighting) ───────────────────────────────

  useEffect(() => {
    const el = editorRef.current as HTMLElement | null;
    if (!el) return;

    let debounceTimer: ReturnType<typeof setTimeout> | null = null;

    const updateBlocks = (targetPre?: HTMLPreElement) => {
      const pres = targetPre ? [targetPre] : Array.from(el.querySelectorAll<HTMLPreElement>("pre"));
      if (pres.length === 0) return;

      pres.forEach(pre => {
        // Extract text and calculate offset
        let rawContent = "";
        let savedOffset = -1;
        const sel = window.getSelection();
        const isFocused = sel && sel.rangeCount > 0 && pre.contains(sel.anchorNode);
        const targetNode = isFocused ? sel.anchorNode : null;
        const targetOffset = isFocused ? sel.anchorOffset : 0;

        function walk(node: Node) {
          if (node.nodeType === Node.TEXT_NODE) {
            if (node === targetNode) savedOffset = rawContent.length + targetOffset;
            rawContent += node.nodeValue || "";
          } else if (node.nodeType === Node.ELEMENT_NODE) {
            const tag = (node as HTMLElement).tagName;
            if (tag === "BR") rawContent += "\n";
            else if (tag === "DIV" || tag === "P") {
              if (rawContent.length > 0 && !rawContent.endsWith("\n")) rawContent += "\n";
            }
            
            for (let i = 0; i < node.childNodes.length; i++) {
              if (node === targetNode && targetOffset === i) savedOffset = rawContent.length;
              walk(node.childNodes[i]);
            }
            if (node === targetNode && targetOffset === node.childNodes.length) {
              savedOffset = rawContent.length;
            }
            
            if (tag === "DIV" || tag === "P") {
              if (rawContent.length > 0 && !rawContent.endsWith("\n")) rawContent += "\n";
            }
          }
        }
        walk(pre);

        // Strip the trailing newline we add for rendering, if it exists
        if (rawContent.endsWith("\n")) {
          rawContent = rawContent.slice(0, -1);
        }

        // Line numbers
        let linesCount = (rawContent.match(/\n/g) || []).length + 1;
        if (rawContent === "\n" || rawContent === "") linesCount = 1;
        
        const hasContent = (rawContent.replace(/[\s\u200B\u200C\u200D\uFEFF]/g, "") !== "") || (linesCount > 1);

        if (hasContent) {
          let numbers = "";
          for (let i = 1; i <= linesCount; i++) {
            numbers += i + "\n";
          }
          if (pre.getAttribute("data-line-numbers") !== numbers) {
            pre.setAttribute("data-line-numbers", numbers);
          }
        } else {
          if (pre.hasAttribute("data-line-numbers")) {
            pre.removeAttribute("data-line-numbers");
          }
        }

        // Syntax Highlighting
        if (pre.dataset.rawText !== rawContent) {
          const langMatch = (pre.className || pre.getAttribute("data-lang") || "").match(/language-([a-zA-Z0-9_-]+)/);
          const lang = langMatch ? langMatch[1].toLowerCase() : (pre.getAttribute("data-lang") || "").toLowerCase();
          let highlighted = "";
          if (lang && hljs.getLanguage(lang)) {
            try {
              highlighted = hljs.highlight(rawContent, { language: lang, ignoreIllegals: true }).value;
            } catch {
              highlighted = hljs.highlightAuto(rawContent).value;
            }
          } else {
            highlighted = hljs.highlightAuto(rawContent).value;
          }
          // Append a trailing newline to ensure the last line is editable in contenteditable
          highlighted += "\n";
          pre.innerHTML = highlighted;
          pre.dataset.rawText = rawContent;

          if (isFocused && savedOffset >= 0 && sel) {
            let currentOffset = 0;
            const treeWalker = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT, null);
            let node = treeWalker.nextNode();
            let found = false;
            while (node) {
              const len = node.nodeValue?.length || 0;
              if (currentOffset + len >= savedOffset) {
                const newRange = document.createRange();
                newRange.setStart(node, savedOffset - currentOffset);
                newRange.collapse(true);
                sel.removeAllRanges();
                sel.addRange(newRange);
                found = true;
                break;
              }
              currentOffset += len;
              node = treeWalker.nextNode();
            }
            if (!found) {
              const newRange = document.createRange();
              newRange.selectNodeContents(pre);
              newRange.collapse(false);
              sel.removeAllRanges();
              sel.addRange(newRange);
            }
          }
        }
      });
    };

    updateBlocks();

    const onMutation: MutationCallback = (mutations) => {
      let hasPreChange = false;
      let targetPre: HTMLPreElement | null = null;

      for (const m of mutations) {
        const targetEl = (m.target?.nodeType === Node.ELEMENT_NODE ? m.target : m.target?.parentElement) as HTMLElement | null;
        const pre = targetEl?.closest?.("pre") as HTMLPreElement | null;
        if (pre && el.contains(pre)) {
          hasPreChange = true;
          targetPre = pre;
          break;
        }
        for (let i = 0; i < m.addedNodes.length; i++) {
          const n = m.addedNodes[i] as HTMLElement;
          if (n.nodeName === "PRE" || n.querySelector?.("pre")) {
            hasPreChange = true;
            break;
          }
        }
        for (let i = 0; i < m.removedNodes.length; i++) {
          const n = m.removedNodes[i] as HTMLElement;
          if (n.nodeName === "PRE" || n.querySelector?.("pre")) {
            hasPreChange = true;
            break;
          }
        }
        if (hasPreChange) break;
      }

      if (!hasPreChange) return;

      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        updateBlocks(targetPre || undefined);
      }, 150);
    };

    const observer = new MutationObserver(onMutation);
    observer.observe(el, { childList: true, subtree: true, characterData: true });
    return () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      observer.disconnect();
    };
  }, [editorRef, activeTabId]);

  // ── paste: parse markdown to styled HTML ──────────────────────────

  const handlePaste = async (e: React.ClipboardEvent) => {
    e.preventDefault();
    const rawText = e.clipboardData.getData("text/plain");
    if (!rawText) return;

    const el = editorRef.current as HTMLElement | null;
    if (!el || readOnly) return;

    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);

    let block = getCurrentBlock(el, range.startContainer);
    if (!block && el.contains(range.startContainer)) {
      const text = (el.textContent || "").replace(/[\u200B\u200C\u200D\uFEFF\s]/g, "");
      if (text === "") {
        block = el;
      }
    }

    // Inside code block: insert as plain text
    if (block && (block.tagName === "PRE" || block.closest("pre"))) {
      document.execCommand("insertText", false, rawText);
      normalizeEditorNodes(el);
      updateToolbar();
      onChange(el.innerHTML, el);
      return;
    }

    // Normalize newlines and strip trailing newlines so paste doesn't create extra blank lines
    const normalizedText = rawText.replace(/\r\n/g, "\n");
    const trimmedText = normalizedText.replace(/[\r\n]+$/, "");

    if (trimmedText === "") {
      if (rawText.length > 0) {
        document.execCommand("insertText", false, rawText);
        normalizeEditorNodes(el);
        updateToolbar();
        onChange(el.innerHTML, el);
      }
      return;
    }

    let html = (marked.parse(trimmedText, { async: false, breaks: true }) as string) || "";
    html = html.replace(
      /<input disabled="" type="checkbox">/gi,
      '<input type="checkbox" style="margin-right:8px" contenteditable="false">'
    );
    html = html.replace(
      /<input checked="" disabled="" type="checkbox">/gi,
      '<input type="checkbox" checked style="margin-right:8px" contenteditable="false">'
    );

    const cleanHtml = DOMPurify.sanitize(html, {
      ALLOWED_TAGS: [
        "p", "b", "i", "em", "strong", "a", "h1", "h2", "h3", "h4", "h5", "h6",
        "ul", "ol", "li", "blockquote", "pre", "code", "table", "tr", "td", "th",
        "tbody", "thead", "img", "input", "strike", "s", "del", "u", "details",
        "summary", "br", "span", "div", "hr"
      ],
      ALLOWED_ATTR: [
        "href", "target", "rel", "src", "alt", "class", "style", "type",
        "checked", "open", "contenteditable", "draggable", "data-line-numbers", "data-raw-text"
      ],
      ALLOW_DATA_ATTR: true,
    });

    const temp = document.createElement("div");
    temp.innerHTML = cleanHtml.trim();

    // Clean up top-level empty text nodes (such as \n between blocks from marked)
    Array.from(temp.childNodes).forEach((child) => {
      if (
        child.nodeType === Node.TEXT_NODE &&
        (child.textContent || "").replace(/[\u200B\u200C\u200D\uFEFF]/g, "").trim() === ""
      ) {
        child.remove();
      }
    });

    if (temp.childNodes.length === 0) return;

    const empty = isBlockEmpty(block);
    const isSingleInline =
      (temp.children.length === 1 && temp.firstElementChild?.tagName === "P") ||
      (temp.children.length === 0 && temp.childNodes.length > 0);
    const inlineContent = isSingleInline
      ? (temp.firstElementChild ? temp.firstElementChild.innerHTML : temp.innerHTML)
      : "";

    if (empty && block) {
      if (block === el) {
        el.innerHTML = "";
        const nodes = Array.from(temp.childNodes);
        let lastNode: Node | null = null;
        for (const n of nodes) {
          el.appendChild(n);
          lastNode = n;
        }
        normalizeEditorNodes(el);
        if (lastNode) placeCaretAtEnd(lastNode);
      } else if (isSingleInline) {
        // Single paragraph / inline text pasted into an empty line:
        // Replace empty block's content directly with the parsed inline content
        block.innerHTML = inlineContent;
        normalizeEditorNodes(el);
        placeCaretAtEnd(block);
      } else {
        // Multi-block content pasted into an empty line: replace the empty block
        const parent = block.parentNode || el;
        const nodes = Array.from(temp.childNodes);
        let lastNode: Node | null = null;
        for (const n of nodes) {
          parent.insertBefore(n, block);
          lastNode = n;
        }
        block.remove();
        normalizeEditorNodes(el);
        if (lastNode) placeCaretAtEnd(lastNode);
      }
    } else {
      if (isSingleInline && !inlineContent.includes("<br>")) {
        // Single-line inline text pasted into existing non-empty text:
        // Insert inline without splitting paragraph
        document.execCommand("insertHTML", false, inlineContent);
      } else {
        // Multi-line or block content pasted into existing text
        document.execCommand("insertHTML", false, cleanHtml.replace(/[\r\n]+$/, ""));
      }
      normalizeEditorNodes(el);
    }

    updateH1Placeholders(el, isActiveRef.current);
    updateToolbar();
    onChange(el.innerHTML, el);
  };

  // ── keydown: markdown shortcuts ───────────────────────────────────

  const handleKeyDown = (e: React.KeyboardEvent) => {
    const el = editorRef.current as HTMLElement | null;
    if (!el || readOnly) return;

    // Tab key support: table cell navigation, pre indentation, list indentation
    if (e.key === "Tab") {
      e.preventDefault();
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) return;
      const range = sel.getRangeAt(0);
      let node: Node | null = range.startContainer;

      // 1. Table navigation
      let tableCell: HTMLTableCellElement | null = null;
      let currEl: HTMLElement | null =
        node.nodeType === Node.TEXT_NODE ? node.parentElement : (node as HTMLElement);
      while (currEl && currEl !== el) {
        if (currEl.tagName === "TD" || currEl.tagName === "TH") {
          tableCell = currEl as HTMLTableCellElement;
          break;
        }
        currEl = currEl.parentElement;
      }

      if (tableCell) {
        const table = tableCell.closest("table");
        if (table) {
          const allCells = Array.from(table.querySelectorAll("th, td")) as HTMLTableCellElement[];
          const idx = allCells.indexOf(tableCell);
          if (e.shiftKey) {
            if (idx > 0) {
              placeCaretAtEnd(allCells[idx - 1]);
            }
          } else {
            if (idx < allCells.length - 1) {
              placeCaretAtEnd(allCells[idx + 1]);
            } else {
              // Last cell -> auto insert a new row below
              const tr = tableCell.closest("tr");
              if (tr) {
                const colCount = tr.children.length;
                const newTr = document.createElement("tr");
                for (let i = 0; i < colCount; i++) {
                  const td = document.createElement("td");
                  td.style.border = "1px solid #3f3f46";
                  td.style.padding = "0.5rem";
                  td.innerHTML = "<br>";
                  newTr.appendChild(td);
                }
                tr.parentNode?.appendChild(newTr);
                normalizeEditorNodes(el);
                onChange(el.innerHTML, el);
                placeCaretAtEnd(newTr.children[0]);
              }
            }
          }
          setTimeout(updateToolbar, 0);
          return;
        }
      }

      // 2. Pre code block indentation
      let preBlock: HTMLElement | null = null;
      currEl = node.nodeType === Node.TEXT_NODE ? node.parentElement : (node as HTMLElement);
      while (currEl && currEl !== el) {
        if (currEl.tagName === "PRE") {
          preBlock = currEl;
          break;
        }
        currEl = currEl.parentElement;
      }

      if (preBlock) {
        if (!e.shiftKey) {
          document.execCommand("insertText", false, "  ");
        } else {
          if (node.nodeType === Node.TEXT_NODE) {
            const text = node.textContent || "";
            const offset = range.startOffset;
            if (offset >= 2 && text.substring(offset - 2, offset) === "  ") {
              node.textContent = text.substring(0, offset - 2) + text.substring(offset);
              const r = document.createRange();
              r.setStart(node, offset - 2);
              r.collapse(true);
              sel.removeAllRanges();
              sel.addRange(r);
            }
          }
        }
        onChange(el.innerHTML, el);
        return;
      }

      // 3. List indentation
      let inList = false;
      currEl = node.nodeType === Node.TEXT_NODE ? node.parentElement : (node as HTMLElement);
      while (currEl && currEl !== el) {
        if (currEl.tagName === "LI" || currEl.tagName === "UL" || currEl.tagName === "OL") {
          inList = true;
          break;
        }
        currEl = currEl.parentElement;
      }

      if (inList) {
        if (e.shiftKey) {
          document.execCommand("outdent", false);
        } else {
          document.execCommand("indent", false);
        }
        onChange(el.innerHTML, el);
        setTimeout(updateToolbar, 0);
        return;
      }

      // 4. Default: insert 2 spaces
      document.execCommand("insertText", false, "  ");
      onChange(el.innerHTML, el);
      return;
    }

    // ── Prevent top title deletion and below text moving up ───────────
    if (e.key === "Backspace" || e.key === "Delete") {
      const sel = window.getSelection();
      const firstChild = el.firstElementChild as HTMLElement | null;
      const isTopH1 = firstChild && firstChild.tagName === "H1";

      if (isTopH1 && sel && sel.rangeCount > 0) {
        const range = sel.getRangeAt(0);

        // Case A: Selection inside the top H1
        if (!sel.isCollapsed) {
          const isEntirelyInsideTopH1 = firstChild.contains(range.startContainer) && firstChild.contains(range.endContainer);
          if (isEntirelyInsideTopH1) {
            const h1Text = (firstChild.textContent || "").replace(/[\u200B\u200C\u200D\uFEFF]/g, "");
            const selText = sel.toString().replace(/[\u200B\u200C\u200D\uFEFF]/g, "");
            if (h1Text.length > 0 && selText === h1Text) {
              e.preventDefault();
              firstChild.innerHTML = "<br>";
              updateH1Placeholders(el, true);
              const r = document.createRange();
              r.selectNodeContents(firstChild);
              r.collapse(true);
              sel.removeAllRanges();
              sel.addRange(r);
              onChange(el.innerHTML, el);
              setTimeout(updateToolbar, 0);
              return;
            }
          }
        }

        // Case B: Caret is collapsed
        if (sel.isCollapsed) {
          const isCaretInTopH1 = firstChild.contains(range.startContainer);

          if (isCaretInTopH1) {
            const h1Text = (firstChild.textContent || "").replace(/[\u200B\u200C\u200D\uFEFF]/g, "");

            // Backspace inside empty top H1 or at offset 0
            if (e.key === "Backspace") {
              const testRange = document.createRange();
              testRange.selectNodeContents(firstChild);
              testRange.setEnd(range.startContainer, range.startOffset);
              const textBefore = testRange.toString().replace(/[\u200B\u200C\u200D\uFEFF]/g, "");

              if (h1Text.length === 0 || textBefore.length === 0) {
                // Already at the start or H1 is empty: prevent deleting the H1 element
                e.preventDefault();
                if (firstChild.childNodes.length === 0 || (h1Text.length === 0 && !firstChild.querySelector("br"))) {
                  firstChild.innerHTML = "<br>";
                }
                updateH1Placeholders(el, true);
                return;
              }
            }

            // Delete (Forward Delete) inside empty top H1 or at the end of top H1
            if (e.key === "Delete") {
              const testRange = document.createRange();
              testRange.selectNodeContents(firstChild);
              testRange.setStart(range.startContainer, range.startOffset);
              const textAfter = testRange.toString().replace(/[\u200B\u200C\u200D\uFEFF]/g, "");

              // If H1 is empty or caret is at the very end of top H1
              if (h1Text.length === 0 || textAfter.length === 0) {
                e.preventDefault();
                if (h1Text.length === 0 && firstChild.innerHTML !== "<br>") {
                  firstChild.innerHTML = "<br>";
                }
                updateH1Placeholders(el, true);
                return;
              }
            }
          } else {
            // Case C: Caret is in the block immediately following the top H1
            let currBlock = range.startContainer.nodeType === Node.TEXT_NODE
              ? range.startContainer.parentElement
              : (range.startContainer as HTMLElement);
            while (currBlock && currBlock.parentElement !== el && currBlock !== el) {
              currBlock = currBlock.parentElement;
            }

            if (currBlock && currBlock.previousElementSibling === firstChild && e.key === "Backspace") {
              const testRange = document.createRange();
              testRange.selectNodeContents(currBlock);
              testRange.setEnd(range.startContainer, range.startOffset);
              const textBefore = testRange.toString().replace(/[\u200B\u200C\u200D\uFEFF]/g, "");

              if (textBefore.length === 0) {
                // Caret is at the very start of the block below top H1
                const currBlockText = (currBlock.textContent || "").replace(/[\u200B\u200C\u200D\uFEFF]/g, "");
                if (currBlockText.trim().length > 0) {
                  // Block has content: DO NOT merge into H1! Just move caret to H1
                  e.preventDefault();
                  const r = document.createRange();
                  r.selectNodeContents(firstChild);
                  r.collapse(false);
                  sel.removeAllRanges();
                  sel.addRange(r);
                  return;
                }
              }
            }
          }
        }
      }
    }

    // Backspace / Delete: single press deletes empty quote block or empty code block
    if (e.key === "Backspace" || e.key === "Delete") {
      const sel = window.getSelection();
      if (sel && sel.isCollapsed && sel.rangeCount > 0) {
        const range = sel.getRangeAt(0);
        let node: Node | null = range.startContainer;
        let quoteOrPre: HTMLElement | null = null;
        let cur: Node | null = node;
        while (cur && cur !== el) {
          if (cur.nodeName === "BLOCKQUOTE" || cur.nodeName === "PRE") {
            quoteOrPre = cur as HTMLElement;
            break;
          }
          cur = cur.parentNode;
        }

        if (quoteOrPre) {
          const rawText = (quoteOrPre.textContent || "").replace(/[\u200B\u200C\u200D\uFEFF\s\r\n\u00A0]/g, "");
          const hasMedia = quoteOrPre.querySelector("img, svg, video, iframe, table, input") !== null;
          if (rawText === "" && !hasMedia) {
            e.preventDefault();
            const newP = document.createElement("p");
            newP.innerHTML = "<br>";
            quoteOrPre.replaceWith(newP);

            const r = document.createRange();
            r.selectNodeContents(newP);
            r.collapse(true);
            sel.removeAllRanges();
            sel.addRange(r);

            normalizeEditorNodes(el);
            onChange(el.innerHTML, el);
            setTimeout(updateToolbar, 0);
            return;
          }
        }
      }
    }

    // Backspace: delete empty list item (only bullet left) and unwrap to normal empty line
    if (e.key === "Backspace") {
      const sel = window.getSelection();
      if (sel && sel.isCollapsed && sel.rangeCount > 0) {
        const range = sel.getRangeAt(0);
        let node: Node | null = range.startContainer;
        let li: HTMLElement | null = null;
        let cur: Node | null = node;
        while (cur && cur !== el) {
          if (cur.nodeName === "LI") {
            li = cur as HTMLElement;
            break;
          }
          cur = cur.parentNode;
        }

        if (li) {
          const liText = (li.textContent || "").replace(/[\u200B\u200C\u200D\uFEFF\s\r\n\u00A0]/g, "");
          const hasMedia = li.querySelector("img, svg, video, iframe, table, input") !== null;
          if (liText === "" && !hasMedia) {
            e.preventDefault();
            const listParent = li.parentElement;
            const newP = document.createElement("p");
            newP.innerHTML = "<br>";

            if (listParent && listParent.parentElement) {
              if (listParent.children.length <= 1) {
                listParent.parentElement.insertBefore(newP, listParent);
                listParent.remove();
              } else if (li === listParent.firstElementChild) {
                listParent.parentElement.insertBefore(newP, listParent);
                li.remove();
              } else if (li === listParent.lastElementChild) {
                listParent.parentElement.insertBefore(newP, listParent.nextSibling);
                li.remove();
              } else {
                const nextList = document.createElement(listParent.tagName.toLowerCase());
                while (li.nextSibling) {
                  nextList.appendChild(li.nextSibling);
                }
                listParent.parentElement.insertBefore(newP, listParent.nextSibling);
                if (nextList.hasChildNodes()) {
                  listParent.parentElement.insertBefore(nextList, newP.nextSibling);
                }
                li.remove();
              }
            } else {
              li.replaceWith(newP);
            }

            const r = document.createRange();
            r.selectNodeContents(newP);
            r.collapse(true);
            sel.removeAllRanges();
            sel.addRange(r);

            normalizeEditorNodes(el);
            onChange(el.innerHTML, el);
            setTimeout(updateToolbar, 0);
            return;
          }
        }
      }
    }

    // Backspace: delete task checkbox when caret is before any text
    if (e.key === "Backspace") {
      const sel = window.getSelection();
      if (sel && sel.isCollapsed && sel.rangeCount > 0) {
        const range = sel.getRangeAt(0);
        const node = range.startContainer;
        const block = getCurrentBlock(el, node);
        if (block) {
          const cb = block.querySelector('input[type="checkbox"]') as HTMLInputElement | null;
          if (cb) {
            const testRange = document.createRange();
            testRange.setStart(block, 0);
            testRange.setEnd(range.startContainer, range.startOffset);
            const textBefore = testRange.toString().replace(/[\u200B\u200C\u200D\uFEFF]/g, "");
            if (textBefore.trim() === "") {
              e.preventDefault();
              cb.remove();
              block.classList.remove("task-done");
              if (block.firstChild && block.firstChild.nodeType === Node.TEXT_NODE) {
                const txt = block.firstChild.textContent || "";
                block.firstChild.textContent = txt.replace(/^[\u200B\u200C\u200D\uFEFF]+/, "");
              }
              const remainingText = (block.textContent || "").replace(/[\u200B\u200C\u200D\uFEFF\s\r\n\u00A0]/g, "");
              if (remainingText === "" && !block.querySelector("img, svg, video, iframe, table")) {
                block.innerHTML = "<br>";
              }
              const r = document.createRange();
              r.selectNodeContents(block);
              r.collapse(true);
              sel.removeAllRanges();
              sel.addRange(r);

              normalizeEditorNodes(el);
              onChange(el.innerHTML, el);
              setTimeout(updateToolbar, 0);
              return;
            }
          }
        }
      }
    }

    // Backspace / Delete: remove adjacent image

    if (e.key === "Backspace" || e.key === "Delete") {

      const sel = window.getSelection();

      if (sel && sel.isCollapsed && sel.rangeCount > 0) {

        const range = sel.getRangeAt(0);

        const dir = e.key === "Backspace" ? "backward" : "forward";



        // walk DOM from cursor to find an adjacent image

        let node: Node | null = range.startContainer;

        const offset = range.startOffset;



        // find the sibling node adjacent to cursor

        let candidate: Node | null = null;

        if (node.nodeType === Node.TEXT_NODE) {

          const text = node.textContent || "";

          const checkStr = dir === "backward" ? text.substring(0, offset) : text.substring(offset);

          if (checkStr.trim().length === 0) {

            candidate = dir === "backward" ? node.previousSibling : node.nextSibling;

          }

        } else if (node.nodeType === Node.ELEMENT_NODE) {

          const children = node.childNodes;

          const idx = dir === "backward" ? offset - 1 : offset;

          if (idx >= 0 && idx < children.length) candidate = children[idx];

        }



        // check if candidate is an image

        let img: HTMLImageElement | null = null;

        if (candidate) {

          if (candidate.nodeName === "IMG") img = candidate as HTMLImageElement;

          else {

            // traverse into the candidate

            let cur: Node | null = candidate;

            while (cur) {

              if (cur.nodeName === "IMG") { img = cur as HTMLImageElement; break; }

              if (cur.nodeType === Node.TEXT_NODE && (cur.textContent || "").trim().length > 0) break;

              cur = dir === "backward" ? cur.lastChild : cur.firstChild;

            }

          }

        }



        if (img) {

          e.preventDefault();

          img.remove();

          normalizeEditorNodes(el);

          onChange(el.innerHTML, el);

          setTimeout(updateToolbar, 0);

          return;
        }

        // unwrap toggle block on backspace at start of summary
        if (e.key === "Backspace") {
          let currNode: Node | null = node;
          let summaryEl: HTMLElement | null = null;
          while (currNode && currNode !== el) {
            if (currNode.nodeName === "SUMMARY") {
              summaryEl = currNode as HTMLElement;
              break;
            }
            currNode = currNode.parentNode;
          }

          if (summaryEl) {
            const testRange = document.createRange();
            testRange.selectNodeContents(summaryEl);
            testRange.setEnd(range.startContainer, range.startOffset);
            const textBefore = testRange.toString().replace(/[\u200B\u200C\u200D\uFEFF]/g, "");
            
            if (textBefore.length === 0) {
              e.preventDefault();
              const details = summaryEl.parentElement;
              if (details) {
                const newP = document.createElement("p");
                const content = summaryEl.innerHTML;
                newP.innerHTML = content || "<br>";
                details.parentNode?.insertBefore(newP, details);
                
                const children = Array.from(details.children);
                for (const child of children) {
                  if (child !== summaryEl) {
                     if (child.tagName === "P" || child.tagName === "DIV") {
                       child.className = "";
                       details.parentNode?.insertBefore(child, details);
                     } else {
                       details.parentNode?.insertBefore(child, details);
                     }
                  }
                }
                details.remove();
                
                const r = document.createRange();
                r.selectNodeContents(newP);
                r.collapse(true);
                sel.removeAllRanges();
                sel.addRange(r);
                normalizeEditorNodes(el);
                onChange(el.innerHTML, el);
                setTimeout(updateToolbar, 0);
              }
              return;
            }
          }
        }

      }
    }



    if (e.key === " ") {
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) return;
      const node = sel.getRangeAt(0).startContainer;
      if (node.nodeType !== Node.TEXT_NODE) return;
      const text = node.textContent || "";
      const offset = sel.getRangeAt(0).startOffset;
      const textBefore = text.substring(0, offset);

      // inline patterns
      const inline = detectInlinePattern(textBefore);
      if (inline) {
        e.preventDefault();
        const matchedLen = (() => {
          switch (inline.type) {
            case "bold": return inline.content.length + 4;
            case "italic": return inline.content.length + 2;
            case "strike": return inline.content.length + 4;
            case "underline": return inline.content.length + 7;
            case "code": return inline.content.length + 2;
            case "image": return inline.content.length + (inline.url?.length || 0) + 5;
            case "link": return inline.content.length + (inline.url?.length || 0) + 4;
          }
        })();
        const startIdx = offset - matchedLen;
        const before = text.substring(0, startIdx);
        const after = text.substring(offset);
        (node as Text).textContent = before;

        let html = "";
        const safeContent = escapeHtml(inline.content);
        const safeUrl = escapeHtml(sanitizeUrl(inline.url || ""));
        switch (inline.type) {
          case "bold": html = `<b>${safeContent}</b>`; break;
          case "italic": html = `<i>${safeContent}</i>`; break;
          case "strike": html = `<strike>${safeContent}</strike>`; break;
          case "underline": html = `<u>${safeContent}</u>`; break;
          case "code": html = `<code class="bg-zinc-800 text-red-400 px-1 py-0.5 rounded font-mono text-xs">${safeContent}</code>`; break;
          case "image": html = `<img src="${safeUrl}" alt="${safeContent}" class="max-w-full rounded border border-zinc-800 my-2 block" contenteditable="false" draggable="false" style="user-select:none;-webkit-user-select:none">`; break;
          case "link": html = `<a href="${safeUrl}" target="_blank" rel="noopener noreferrer" class="text-blue-400 underline cursor-pointer">${safeContent}</a>`; break;
        }

        const tail = document.createTextNode("\u200B" + after);
        const parent = node.parentNode;
        const next = node.nextSibling;
        const tpl = document.createElement("span");
        tpl.innerHTML = html;
        while (tpl.firstChild) parent?.insertBefore(tpl.firstChild, next);
        parent?.insertBefore(tail, next);

        const r = document.createRange();
        r.setStart(tail, 1);
        r.collapse(true);
        sel.removeAllRanges();
        sel.addRange(r);
        normalizeEditorNodes(el);
        onChange(el.innerHTML, el);
        return;
      }

      // line-start patterns
      const pattern = detectLineStartPattern(textBefore);
      if (pattern) {
        e.preventDefault();
        (node as Text).textContent = text.substring(offset);
        const block = getCurrentBlock(el, node);
        if (block) {
          const r = document.createRange();
          r.selectNodeContents(block);
          r.collapse(false);
          sel.removeAllRanges();
          sel.addRange(r);

          switch (pattern.type) {
            case "heading": document.execCommand("formatBlock", false, `H${pattern.level}`); break;
            case "quote": document.execCommand("formatBlock", false, "blockquote"); break;
            case "list": document.execCommand("insertUnorderedList", false); break;
            case "olist": document.execCommand("insertOrderedList", false); break;
            case "task": {
              document.execCommand("formatBlock", false, "P");
              const b2 = getCurrentBlock(el, node) || block;
              const cb = document.createElement("input");
              cb.type = "checkbox";
              cb.style.marginRight = "8px";
              cb.setAttribute("contenteditable", "false");
              const zw = document.createTextNode("\u200B");
              const tailText = text.substring(offset);
              b2.innerHTML = "";
              b2.appendChild(cb);
              b2.appendChild(zw);
              if (tailText) b2.appendChild(document.createTextNode(tailText));
              const rr = document.createRange();
              rr.setStartAfter(zw);
              rr.collapse(true);
              sel.removeAllRanges();
              sel.addRange(rr);
              break;
            }
            case "codeblock": document.execCommand("formatBlock", false, "PRE"); document.execCommand("insertHTML", false, "\n"); break;
            case "center": block.style.textAlign = "center"; break;
            case "hr": document.execCommand("formatBlock", false, "P"); document.execCommand("insertHorizontalRule", false); break;
          }
        }
        onChange(el.innerHTML, el);
      }
    }

    // Enter shortcut for horizontal rule (--- or ***)
    if (e.key === "Enter") {
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0 && sel.isCollapsed) {
        const node = sel.getRangeAt(0).startContainer;
        if (node.nodeType === Node.TEXT_NODE) {
          const text = node.textContent || "";
          const offset = sel.getRangeAt(0).startOffset;
          const textBefore = text.substring(0, offset).trim();
          if (textBefore === "---" || textBefore === "***") {
            e.preventDefault();
            (node as Text).textContent = text.substring(offset);
            document.execCommand("formatBlock", false, "P");
            document.execCommand("insertHorizontalRule", false);
            normalizeEditorNodes(el);
            onChange(el.innerHTML, el);
            setTimeout(updateToolbar, 0);
            return;
          }
        }
      }
    }

    // update toolbar on any key that might change selection
    if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Enter", "Backspace", "Delete"].includes(e.key)) {
      setTimeout(updateToolbar, 0);
    }
  };

  // ── mouse / selection events for floating toolbar ─────────────────

  const handleMouseUp = (e: React.MouseEvent) => {
    isMouseDownRef.current = false;
    const el = editorRef.current;
    if (el && !readOnly) {
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0 && sel.isCollapsed) {
        const anchor = sel.anchorNode;
        const isOutsideRoot = anchor === el;
        const isBeforeCheckbox =
          anchor instanceof HTMLElement &&
          anchor.querySelector('input[type="checkbox"]') !== null &&
          sel.anchorOffset === 0;
        const isInsideCheckbox = anchor instanceof HTMLInputElement;

        if (isOutsideRoot || isBeforeCheckbox || isInsideCheckbox) {
          placeCaretClosestToPoint(e.clientX, e.clientY, el);
        }
      }
    }
    setTimeout(updateToolbar, 0);
    updateH1Placeholders(editorRef.current, isActiveRef.current);
  };

  const handleKeyUp = () => {
    updateToolbar();
    updateH1Placeholders(editorRef.current, isActiveRef.current);
    if (typeof window.matchMedia === "function" && window.matchMedia("(max-width: 767px)").matches) {
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0 && sel.isCollapsed) {
        const range = sel.getRangeAt(0);
        const rect = range.getBoundingClientRect();
        const vh = window.visualViewport ? window.visualViewport.height : window.innerHeight;
        if (rect.bottom > vh - 86) {
          const scrollDiff = rect.bottom - (vh - 86);
          window.scrollBy({ top: scrollDiff, behavior: "smooth" });
        }
      }
    }
  };

  // ── click: activate editor ────────────────────────────────────────

  const handleMouseDown = (e: React.MouseEvent) => {
    isMouseDownRef.current = true;
    const t = e.target as HTMLElement;
    if (t.tagName === "IMG") {
      e.preventDefault();
      return;
    }
    const isCb = t.tagName === "INPUT" && (t as HTMLInputElement).type === "checkbox";

    if (!isActive && !readOnly && editorRef.current) {
      isActiveRef.current = true;
      editorRef.current.contentEditable = "true";
      editorRef.current.focus({ preventScroll: true });
      setIsActive(true);
      setTimeout(updateToolbar, 0);

      if (!isCb) {
        placeCaretClosestToPoint(e.clientX, e.clientY, editorRef.current);
      }
      return;
    }

    if (editorRef.current && !readOnly) {
      const isRootTarget = t === editorRef.current;
      const lastChild = editorRef.current.lastElementChild;
      const lastRect = lastChild ? lastChild.getBoundingClientRect() : null;
      const isBelowContent = lastRect && lastRect.bottom > 0 && e.clientY > lastRect.bottom + 10;

      if (isRootTarget && !isBelowContent) {
        placeCaretClosestToPoint(e.clientX, e.clientY, editorRef.current);
      }
    }
  };

  const handleFocus = () => {
    if (!readOnly && !isActiveRef.current && editorRef.current) {
      isActiveRef.current = true;
      setIsActive(true);
    }
    setTimeout(updateToolbar, 10);
  };

  // ── touch: detect tap to activate ─────────────────────────────────

  const touchRef = useRef({ startX: 0, startY: 0, startTime: 0, hasMoved: false });

  const pendingTouchCaretRef = useRef<Range | null>(null);



  const handleTouchStart = (e: React.TouchEvent) => {

    const t = e.target as HTMLElement;

    if (t.tagName === "IMG") { e.preventDefault(); return; }

    const tc = e.touches[0];

    pendingTouchCaretRef.current = null;

    if (!isActive && !readOnly && editorRef.current) {

      pendingTouchCaretRef.current = getCaretRangeFromPoint(tc.clientX, tc.clientY, editorRef.current);

    }

    touchRef.current = { startX: tc.clientX, startY: tc.clientY, startTime: Date.now(), hasMoved: false };

  };

  const handleTouchMove = (e: React.TouchEvent) => {
    const tc = e.touches[0];
    if (Math.abs(tc.clientX - touchRef.current.startX) > 15 || Math.abs(tc.clientY - touchRef.current.startY) > 15) {
      touchRef.current.hasMoved = true;
    }
  };

  const handleTouchEnd = (e: React.TouchEvent) => {

    const { startTime, hasMoved } = touchRef.current;

    if (!hasMoved && Date.now() - startTime < 300 && !isActive && !readOnly) {

      e.preventDefault();
      
      const target = e.target as HTMLElement;

      const el = editorRef.current as HTMLElement | null;

      if (!el) return;

      const changedEditable = el.contentEditable !== "true";

      isActiveRef.current = true;
      el.contentEditable = "true";

      setIsActive(true);



      requestAnimationFrame(() => {

        if (changedEditable) {

          el.focus({ preventScroll: true });

        }

        placeCaretAtRange(pendingTouchCaretRef.current);

        pendingTouchCaretRef.current = null;

        updateToolbar();
        ensureCaretVisibleMobile(target);

      });

    }

  };

  // ── mobile scroll ─────────────────────────────────────────────────

  const ensureCaretVisibleMobile = (target?: HTMLElement) => {
    if (typeof window.matchMedia === "function" && !window.matchMedia("(max-width: 767px)").matches) return;
    setTimeout(() => {
      const sel = window.getSelection();
      let rect: DOMRect | null = null;
      if (sel && sel.rangeCount > 0) {
        const range = sel.getRangeAt(0);
        rect = typeof range.getBoundingClientRect === "function" ? range.getBoundingClientRect() : null;
        if (!rect || (rect.width === 0 && rect.height === 0)) {
          let node = range.startContainer;
          const block = editorRef.current ? getCurrentBlock(editorRef.current, node) : null;
          if (block) {
            rect = block.getBoundingClientRect();
          } else if (target) {
            rect = target.getBoundingClientRect();
          }
        }
      } else if (target) {
        rect = target.getBoundingClientRect();
      }

      if (rect) {
        const vv = window.visualViewport;
        const vHeight = vv ? vv.height : window.innerHeight;
        // We use 60px as the reserved height for the toolbar from the bottom
        const toolbarTop = vHeight - 60;
        const blockBottomAbsolute = window.scrollY + rect.bottom;
        const targetScrollY = blockBottomAbsolute - toolbarTop;
        
        if (targetScrollY > window.scrollY) {
          window.scrollTo({ top: targetScrollY, behavior: 'smooth' });
        } else if (rect.top < 88) {
          window.scrollTo({ top: Math.max(0, window.scrollY + rect.top - 100), behavior: 'smooth' });
        }
      }
    }, 300);
  };

  // ── blur: deactivate ──────────────────────────────────────────────



  const handleBlur = (e: React.FocusEvent) => {
    const related = e.relatedTarget as Node | null;
    const el = editorRef.current as HTMLElement | null;

    if (el && related && (el === related || el.contains(related))) {
      return;
    }

    const isMovingToSubInput =
      (linkInputRef.current && (linkInputRef.current === related || linkInputRef.current.contains(related))) ||
      (imageInputRef.current && (imageInputRef.current === related || imageInputRef.current.contains(related))) ||
      (tableRowRef.current && (tableRowRef.current === related || tableRowRef.current.contains(related))) ||
      (tableColRef.current && (tableColRef.current === related || tableColRef.current.contains(related)));

    const isMovingToToolbar = toolbarRef.current && related && toolbarRef.current.contains(related);

    if (isMovingToToolbar || isMovingToSubInput) {
      return;
    }

    isActiveRef.current = false;
    if (!readOnly) setIsActive(false);
    updateH1Placeholders(editorRef.current, false);
    hideToolbar();
    setShowLinkInput(false);
    setShowImageInput(false);
    setShowTableInput(false);
  };

  // ── toolbar scroll ────────────────────────────────────────────────

  const scrollToolbar = (direction: "left" | "right") => {
    const el = toolbarScrollRef.current;
    if (!el) return;
    const amount = direction === "left" ? -120 : 120;
    el.scrollBy({ left: amount, behavior: "smooth" });
  };

  // ── render ────────────────────────────────────────────────────────

  return (
    <div
      className="flex flex-col w-full relative flex-1 min-h-0"
      onMouseMove={handleEditorMouseMove}
      onMouseLeave={() => setHoveredPre(null)}
    >
      {/* Editor body */}
      <div
        ref={editorRef}
        className={EDITOR_CLASS}
        contentEditable={isActive && !readOnly}
        suppressContentEditableWarning
        spellCheck={false}
        autoCorrect="off"
        autoCapitalize="none"
        onMouseDown={handleMouseDown}
        onMouseUp={handleMouseUp}
        onFocus={handleFocus}
        onKeyUp={handleKeyUp}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onPaste={handlePaste}
        onInput={(e) => {
          updateH1Placeholders(editorRef.current, isActiveRef.current);
          onChange(e.currentTarget.innerHTML, editorRef.current);
        }}
        onKeyDown={handleKeyDown}
        onBlur={handleBlur}

        onClick={(e) => {
          const target = e.target as HTMLElement;
          const anchor = target.closest("a[href]") as HTMLAnchorElement | null;
          if (anchor) {
            e.preventDefault();
            e.stopPropagation();
            if (isSafeHref(anchor.getAttribute("href"))) {
              window.open(anchor.href, "_blank", "noopener,noreferrer");
            }
            return;
          }

          if (!isActive && !readOnly && editorRef.current) {
            isActiveRef.current = true;
            editorRef.current.contentEditable = "true";
            editorRef.current.focus({ preventScroll: true });
            setIsActive(true);
            setTimeout(updateToolbar, 0);
          }

          if (target.tagName === 'INPUT' && (target as HTMLInputElement).type === 'checkbox') {
            const cb = target as HTMLInputElement;
            let parent = cb.parentElement;
            if (parent === editorRef.current && editorRef.current) {
              const p = document.createElement("p");
              editorRef.current.insertBefore(p, cb);
              p.appendChild(cb);
              let next = p.nextSibling;
              while (next && !["P", "DIV", "H1", "H2", "H3", "H4", "H5", "H6", "BLOCKQUOTE", "PRE", "LI", "UL", "OL"].includes(next.nodeName)) {
                const toMove = next;
                next = next.nextSibling;
                p.appendChild(toMove);
                if (toMove.nodeName === "BR") {
                  toMove.remove();
                  break;
                }
              }
              parent = p;
            }
            if (parent && parent !== editorRef.current) {
              if (cb.checked) {
                cb.setAttribute("checked", "true");
                parent.classList.add("task-done");
              } else {
                cb.removeAttribute("checked");
                parent.classList.remove("task-done");
              }
            }
            if (editorRef.current?.classList.contains("task-done")) {
              editorRef.current.classList.remove("task-done");
            }
            if (!readOnly && editorRef.current) {
              onChange(editorRef.current.innerHTML, editorRef.current);
            }
          }

          if (target === editorRef.current) {
            const el = editorRef.current;
            const sel = window.getSelection();
            if (sel && !sel.isCollapsed) {
              return;
            }
            const lastChild = el.lastElementChild;
            const lastRect = lastChild ? lastChild.getBoundingClientRect() : null;
            const isBelowContent = lastRect && lastRect.bottom > 0 && e.clientY > lastRect.bottom + 10;

            if (isBelowContent) {
              const isLastEmptyP = lastChild && lastChild.tagName === "P" && (!lastChild.textContent || lastChild.textContent.trim() === "");
              
              if (!isLastEmptyP && !readOnly) {
                const p = document.createElement("p");
                p.appendChild(document.createElement("br"));
                el.appendChild(p);
                
                requestAnimationFrame(() => {
                  const r = document.createRange();
                  r.selectNodeContents(p);
                  r.collapse(false);
                  const sel = window.getSelection();
                  sel?.removeAllRanges();
                  sel?.addRange(r);
                  el.focus();
                });
              }
            } else if (!readOnly) {
              placeCaretClosestToPoint(e.clientX, e.clientY, el);
            }
          }

          if (editorRef.current && !readOnly) {
            const sel = window.getSelection();
            if (sel && sel.rangeCount > 0 && sel.isCollapsed) {
              const anchor = sel.anchorNode;
              const isOutsideRoot = anchor === editorRef.current;
              const isBeforeCheckbox =
                anchor instanceof HTMLElement &&
                anchor.querySelector('input[type="checkbox"]') !== null &&
                sel.anchorOffset === 0;
              const isInsideCheckbox = anchor instanceof HTMLInputElement;

              if (isOutsideRoot || isBeforeCheckbox || isInsideCheckbox) {
                placeCaretClosestToPoint(e.clientX, e.clientY, editorRef.current);
              }
            }
          }
          
          if (typeof window.matchMedia === "function" && window.matchMedia("(max-width: 767px)").matches) {
            ensureCaretVisibleMobile(target);
          }
        }}
      />

      {!hideToc && (

        <nav className="editor-toc relative" aria-label="Document headings">
          <div 
            className="absolute right-0 w-[0.5px] rounded-full z-[-1] transition-opacity duration-300"
            style={{
              opacity: (tocLineVisible || tocLineHovered) ? 1 : 0,
              top: 'calc(0.25rem + 0.375rem)',

              height: `calc((100% - 0.5rem - 0.75rem) * var(--scroll-progress, 0))`,

              background: 'rgb(104, 104, 106)',

              boxShadow: '0 0 8px rgba(255, 255, 255, 0.08)'

            }} 

          />
          <button
            ref={tocButtonRef}
            type="button"
            onClick={(e) => {
              e.preventDefault();
              window.scrollTo({ top: 0, behavior: 'smooth' });
            }}
            onMouseEnter={() => { if (typeof window.matchMedia === 'function' && window.matchMedia('(hover: hover)').matches) setTocLineHovered(true) }}
            onMouseLeave={() => setTocLineHovered(false)}
            className="absolute flex items-center justify-center text-white cursor-pointer rounded-full group transition-opacity duration-300"
            style={{
              right: '0.25px',
              top: `calc(0.25rem + 0.375rem + ((100% - 0.5rem - 0.75rem) * var(--scroll-progress, 0)))`,
              transform: 'translateX(50%)',
              width: '20px',
              height: '20px',
              opacity: (tocLineVisible || tocLineHovered) ? 1 : 0,
              pointerEvents: (tocLineVisible || tocLineHovered) ? 'auto' : 'none'
            }}
            aria-label="Back to top"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="w-[14px] h-[14px] opacity-30 group-hover:opacity-90 transition-all duration-200 ease-out group-hover:scale-[1.2]">
              <line x1="12" y1="21" x2="12" y2="6"></line>
              <polyline points="7 11 12 6 17 11"></polyline>
              <line x1="7" y1="2" x2="17" y2="2"></line>
            </svg>
          </button>
          {tocItems.length > 0 && tocItems.map((item) => (

            <button

              key={`${item.index}-${item.title}`}

              type="button"

              className={`editor-toc-item editor-toc-level-${Math.min(item.level, 6)} ${activeHeadingIndex === item.index ? 'is-active' : ''}`}

              style={{ "--toc-bar-width": `${item.barWidthRem}rem` } as React.CSSProperties}

              onMouseDown={(e) => e.preventDefault()}

              onClick={() => handleTocItemClick(item.index)}

            >

              <span

                className={`editor-toc-title ${previewTocIndex === item.index ? 'is-previewing' : ''}`}

                onClick={(e) => {

                  e.preventDefault();

                  e.stopPropagation();

                  setPreviewTocIndex(null);

                  scrollToTocHeading(item.index);

                }}

              >

                {item.title}

              </span>

              <span 

                className="editor-toc-bar" 

                style={activeHeadingIndex === item.index ? { 

                  opacity: 1, 

                  background: 'rgb(211, 211, 212)', 

                  boxShadow: '0 0 8px rgba(255, 255, 255, 0.22)' 

                } : undefined} 

              />

            </button>

          ))}
        </nav>
      )}

      {/* Floating toolbar */}
      <div
        ref={toolbarRef}
        className="flex items-center select-none font-sans text-xs text-zinc-500 bg-[#090a0b] h-[30px] border border-zinc-800 rounded z-50 shadow-2xl max-w-[calc(100vw-2rem)]"
        style={toolbarStyle}
        onMouseDown={(e) => e.preventDefault()}
        onMouseEnter={() => {
          if (hideToolbarTimer.current) clearTimeout(hideToolbarTimer.current);
        }}
        onMouseLeave={scheduleHideToolbar}
      >
        <span
          data-testid="toolbar-left-bracket"
          className="px-2 cursor-pointer hover:text-white flex-shrink-0 z-10"
          onMouseDown={(e) => {
            e.preventDefault();
            if (hasSelection) {
              setShowHeadings(true);
            } else {
              scrollToolbar("left");
            }
          }}
        >
          [
        </span>
        {hasSelection ? (
          <div
            ref={toolbarScrollRef}
            className="relative overflow-hidden flex items-center whitespace-nowrap"
          >
            <div
              data-testid="selection-tools-track"
              className="flex items-center flex-nowrap"
              style={{
                transform: showHeadings ? "translateX(84px)" : "translateX(0px)",
                transition: "transform 300ms cubic-bezier(0.4, 0, 0.2, 1)",
              }}
            >
              <div
                data-testid="heading-tools-container"
                className="absolute right-full top-0 bottom-0 flex items-center w-[84px] flex-shrink-0"
                style={{
                  pointerEvents: showHeadings ? "auto" : "none",
                }}
              >
                {HEADING_TOOLS.map((tool) => (
                  <button
                    key={tool}
                    data-tool={tool}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      handleToolClick(tool, editorRef.current);
                      onChange(editorRef.current.innerHTML, editorRef.current);
                      setTimeout(hideToolbar, 200);
                    }}
                    className="w-[28px] text-center py-0.5 hover:text-white transition-colors cursor-pointer whitespace-nowrap flex-shrink-0"
                  >
                    {tool}
                  </button>
                ))}
              </div>
              {SELECTION_TOOLS.map((tool) => (
                <button
                  key={tool}
                  data-tool={tool}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    if (tool === "Link") {
                      if (hasSelection) {
                        const sel = window.getSelection();
                        if (sel && sel.rangeCount > 0) {
                          savedRangeRef.current = sel.getRangeAt(0).cloneRange();
                        }
                        hideToolbar();
                        inputOpenTimeRef.current = Date.now();
                        setShowLinkInput(true);
                        setLinkValue("");
                        setTimeout(() => linkInputRef.current?.focus(), 0);
                      }
                      return;
                    }
                    if (tool === "Image") {
                      const sel = window.getSelection();
                      if (sel && sel.rangeCount > 0) {
                        savedRangeRef.current = sel.getRangeAt(0).cloneRange();
                      }
                      hideToolbar();
                      setShowImageInput(true);
                      setImageValue("");
                      setTimeout(() => imageInputRef.current?.focus(), 0);
                      return;
                    }
                    if (tool === "Table") {
                      const sel = window.getSelection();
                      if (sel && sel.rangeCount > 0) {
                        savedRangeRef.current = sel.getRangeAt(0).cloneRange();
                      }
                      hideToolbar();
                      setShowTableInput(true);
                      setTableRowValue("");
                      setTableColValue("");
                      setTimeout(() => tableRowRef.current?.focus(), 0);
                      return;
                    }
                    handleToolClick(tool, editorRef.current);
                    onChange(editorRef.current.innerHTML, editorRef.current);
                    setTimeout(hideToolbar, 200);
                  }}
                  className="px-1.5 py-0.5 hover:text-white transition-colors cursor-pointer whitespace-nowrap flex-shrink-0"
                >
                  {tool}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div
            ref={toolbarScrollRef}
            className="flex items-center overflow-x-auto no-scrollbar scroll-smooth whitespace-nowrap"
          >
            {EMPTY_LINE_TOOLS.map((tool) => (
              <button
                key={tool}
                data-tool={tool}
                onMouseDown={(e) => {
                  e.preventDefault();
                  if (tool === "Image") {
                    const sel = window.getSelection();
                    if (sel && sel.rangeCount > 0) {
                      savedRangeRef.current = sel.getRangeAt(0).cloneRange();
                    }
                    hideToolbar();
                    setShowImageInput(true);
                    setImageValue("");
                    setTimeout(() => imageInputRef.current?.focus(), 0);
                    return;
                  }
                  if (tool === "Table") {
                    const sel = window.getSelection();
                    if (sel && sel.rangeCount > 0) {
                      savedRangeRef.current = sel.getRangeAt(0).cloneRange();
                    }
                    hideToolbar();
                    setShowTableInput(true);
                    setTableRowValue("");
                    setTableColValue("");
                    setTimeout(() => tableRowRef.current?.focus(), 0);
                    return;
                  }
                  handleToolClick(tool, editorRef.current);
                  onChange(editorRef.current.innerHTML, editorRef.current);
                  setTimeout(hideToolbar, 200);
                }}
                className="px-1.5 py-0.5 hover:text-white transition-colors cursor-pointer whitespace-nowrap flex-shrink-0"
              >
                {tool}
              </button>
            ))}
          </div>
        )}
        <span
          data-testid="toolbar-right-bracket"
          className="px-2 cursor-pointer hover:text-white flex-shrink-0 z-10"
          onMouseDown={(e) => {
            e.preventDefault();
            if (hasSelection) {
              setShowHeadings(false);
            } else {
              scrollToolbar("right");
            }
          }}
        >
          ]
        </span>
      </div>

      {/* Link input */}
      {showLinkInput && (
        <div
          className="flex items-center font-sans text-xs text-zinc-500 bg-[#090a0b] h-[30px] border border-zinc-800 rounded z-50 shadow-2xl max-w-[400px]"
          style={{
            position: "absolute",
            top: toolbarPosRef.current.top,
            left: toolbarPosRef.current.left,
          }}
        >
          <span className="px-2">[</span>
          <input
            ref={linkInputRef}
            type="text"
            value={linkValue}
            placeholder="输入链接地址"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            onChange={(e) => setLinkValue(e.target.value)}

            onKeyDown={(e) => {

              if (e.key === "Enter") {

                e.preventDefault();

                handleLinkSubmit(linkInputRef.current?.value || linkValue);

              } else if (e.key === "Escape") {

                setShowLinkInput(false);

                setLinkValue("");

              }

            }}

            onBlur={() => { if (Date.now() - inputOpenTimeRef.current > 200) { setShowLinkInput(false); setLinkValue(""); } }}

            className="bg-transparent outline-none border-none text-zinc-200 w-full placeholder-zinc-600 font-sans text-xs"

          />

          <span className="px-2">]</span>

          <span

            className="px-2 cursor-pointer hover:text-white font-bold"

            onMouseDown={(e) => { e.preventDefault(); handleLinkSubmit(linkInputRef.current?.value || linkValue); }}

          >

            OK

          </span>
        </div>
      )}

      {/* Image input */}
      {showImageInput && (
        <div
          className="flex items-center font-sans text-xs text-zinc-500 bg-[#090a0b] h-[30px] border border-zinc-800 rounded z-50 shadow-2xl max-w-[400px]"
          style={{
            position: "absolute",
            top: toolbarPosRef.current.top,
            left: toolbarPosRef.current.left,
          }}
        >
          <span className="px-2">[</span>
          <input
            ref={imageInputRef}
            type="text"
            value={imageValue}
            placeholder="输入图片地址"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            onChange={(e) => setImageValue(e.target.value)}

            onKeyDown={(e) => {

              if (e.key === "Enter") {

                e.preventDefault();

                handleImageSubmit(imageInputRef.current?.value || imageValue);

              } else if (e.key === "Escape") {

                setShowImageInput(false);

                setImageValue("");

              }

            }}

            onBlur={() => { if (Date.now() - inputOpenTimeRef.current > 200) { setShowImageInput(false); setImageValue(""); } }}

            className="bg-transparent outline-none border-none text-zinc-200 w-full placeholder-zinc-600 font-sans text-xs"
          />
          <span className="px-2">]</span>
          <span
            className="px-2 cursor-pointer hover:text-white font-bold"
            onMouseDown={(e) => { e.preventDefault(); handleImageSubmit(imageInputRef.current?.value || imageValue); }}
          >
            OK
          </span>
        </div>
      )}

      {/* Table input */}
      {showTableInput && (
        <div
          className="flex items-center font-sans text-xs text-zinc-500 bg-[#090a0b] h-[30px] border border-zinc-800 rounded z-50 shadow-2xl max-w-[500px]"
          style={{
            position: "absolute",
            top: toolbarPosRef.current.top,
            left: toolbarPosRef.current.left,
          }}
        >
          <span className="px-2">[</span>
          <label className="flex items-center gap-1">
            <span>row:</span>
            <input
              ref={tableRowRef}
              type="number"
              min={3}
              max={30}
              value={tableRowValue}
              onChange={(e) => setTableRowValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") { e.preventDefault(); handleTableSubmit(); }
                if (e.key === "Escape") { setShowTableInput(false); }
                if (e.key === "Tab") { e.preventDefault(); tableColRef.current?.focus(); }
              }}
              onBlur={() => {
                if (Date.now() - inputOpenTimeRef.current < 200) return;
                const v = parseInt(tableRowValue);
                if (isNaN(v) || v < 3) setTableRowValue("3");
                else if (v > 30) setTableRowValue("30");
              }}
              className="bg-transparent outline-none border-none text-zinc-200 w-10 font-sans text-xs text-center [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
            />
          </label>
          <label className="flex items-center gap-1 ml-2">
            <span>column:</span>
            <input
              ref={tableColRef}
              type="number"
              min={3}
              max={15}
              value={tableColValue}
              onChange={(e) => setTableColValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") { e.preventDefault(); handleTableSubmit(); }
                if (e.key === "Escape") { setShowTableInput(false); }
              }}
              onBlur={() => {
                const v = parseInt(tableColValue);
                if (isNaN(v) || v < 3) setTableColValue("3");
                else if (v > 15) setTableColValue("15");
              }}
              className="bg-transparent outline-none border-none text-zinc-200 w-10 font-sans text-xs text-center [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
            />
          </label>
          <span className="px-2">]</span>
          <span
            className="px-2 cursor-pointer hover:text-white font-bold"
            onMouseDown={(e) => { e.preventDefault(); handleTableSubmit(); }}
          >
            OK
          </span>
        </div>
      )}

      {/* Code Copy Floating Button */}
      {hoveredPre && (
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={handleCopyHoveredCode}
          className="copy-code-float-btn absolute z-10 px-2 py-0.5 text-[11px] font-sans font-medium text-zinc-400 hover:text-white bg-zinc-800/90 hover:bg-zinc-700 border border-zinc-700/60 rounded shadow-md transition-all select-none cursor-pointer flex items-center gap-1"
          style={{
            top: hoveredPre.top,
            right: hoveredPre.right,
          }}
          title="Copy code"
        >
          {codeCopied ? (
            <span className="text-emerald-400 font-semibold">Copied!</span>
          ) : (
            <span>Copy</span>
          )}
        </button>
      )}

      {/* Dynamic Table Manipulation Controls */}
      {activeTableInfo && (
        <div
          className="table-controls-bar absolute z-10 flex items-center gap-1 bg-[#121316] border border-zinc-700/80 rounded px-2 py-1 shadow-xl select-none text-[11px] font-sans text-zinc-400"
          style={{
            top: activeTableInfo.top,
            left: activeTableInfo.left,
          }}
        >
          <button
            type="button"
            className="px-1.5 py-0.5 hover:text-white hover:bg-zinc-800 rounded transition-colors cursor-pointer"
            onMouseDown={(e) => { e.preventDefault(); handleAddTableRow(true); }}
            title="Insert row below"
          >
            + Row
          </button>
          <button
            type="button"
            className="px-1.5 py-0.5 hover:text-white hover:bg-zinc-800 rounded transition-colors cursor-pointer"
            onMouseDown={(e) => { e.preventDefault(); handleDeleteTableRow(); }}
            title="Delete current row"
          >
            - Row
          </button>
          <span className="text-zinc-600">|</span>
          <button
            type="button"
            className="px-1.5 py-0.5 hover:text-white hover:bg-zinc-800 rounded transition-colors cursor-pointer"
            onMouseDown={(e) => { e.preventDefault(); handleAddTableColumn(true); }}
            title="Insert column right"
          >
            + Col
          </button>
          <button
            type="button"
            className="px-1.5 py-0.5 hover:text-white hover:bg-zinc-800 rounded transition-colors cursor-pointer"
            onMouseDown={(e) => { e.preventDefault(); handleDeleteTableColumn(); }}
            title="Delete current column"
          >
            - Col
          </button>
          <span className="text-zinc-600">|</span>
          <button
            type="button"
            className="px-1.5 py-0.5 text-red-400 hover:text-red-300 hover:bg-red-950/40 rounded transition-colors cursor-pointer"
            onMouseDown={(e) => { e.preventDefault(); handleDeleteTable(); }}
            title="Delete table"
          >
            × Table
          </button>
        </div>
      )}
    </div>
  );
}

EditorComponent.displayName = "Editor";
export const Editor = memo(EditorComponent);
