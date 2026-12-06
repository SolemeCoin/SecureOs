const NOTE_TAGS = new Set(["STRONG", "B", "EM", "I", "H2", "UL", "OL", "LI", "P", "DIV", "BR"]);

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function looksLikeNoteHtml(value) {
  return /<\/?(strong|b|em|i|h2|ul|ol|li|input|p|div|br)\b/i.test(String(value || ""));
}

function cleanNoteNode(node) {
  let child = node.firstChild;
  while (child) {
    const next = child.nextSibling;
    if (child.nodeType === Node.TEXT_NODE) {
      child = next;
      continue;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) {
      child.remove();
      child = next;
      continue;
    }
    const tag = child.tagName;
    if (tag === "SCRIPT" || tag === "STYLE") {
      child.remove();
      child = next;
      continue;
    }
    if (tag === "INPUT") {
      const checked = child.hasAttribute("checked") || child.checked;
      const box = document.createElement("input");
      box.type = "checkbox";
      if (checked) box.setAttribute("checked", "");
      child.replaceWith(box);
      child = box.nextSibling;
      continue;
    }
    if (/^H[1-6]$/.test(tag)) {
      const heading = document.createElement("h2");
      while (child.firstChild) heading.append(child.firstChild);
      child.replaceWith(heading);
      cleanNoteNode(heading);
      child = heading.nextSibling;
      continue;
    }
    if (!NOTE_TAGS.has(tag)) {
      const first = child.firstChild;
      while (child.firstChild) node.insertBefore(child.firstChild, child);
      child.remove();
      child = first || next;
      continue;
    }
    [...child.attributes].forEach((attr) => child.removeAttribute(attr.name));
    cleanNoteNode(child);
    child = next;
  }
}

export function sanitizeNoteHtml(html) {
  const root = document.createElement("div");
  root.innerHTML = String(html || "");
  cleanNoteNode(root);
  return root.innerHTML;
}

function inlineMarks(line) {
  let text = escapeHtml(line);
  text = text.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  text = text.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
  return text;
}

export function markdownToNoteHtml(value) {
  const lines = String(value || "").replace(/\r\n/g, "\n").split("\n");
  const parts = [];
  let list = null;
  const flush = () => {
    if (!list) return;
    parts.push(`<ul>${list.join("")}</ul>`);
    list = null;
  };
  for (const line of lines) {
    const check = line.match(/^- \[([ xX])\] (.*)$/);
    const bullet = line.match(/^- (.*)$/);
    const head = line.match(/^#{1,3} (.*)$/);
    if (check) {
      flush();
      const mark = /x/i.test(check[1]) ? " checked" : "";
      parts.push(`<div><input type="checkbox"${mark}> ${inlineMarks(check[2])}</div>`);
    } else if (bullet) {
      if (!list) list = [];
      list.push(`<li>${inlineMarks(bullet[1])}</li>`);
    } else if (head) {
      flush();
      parts.push(`<h2>${inlineMarks(head[1])}</h2>`);
    } else {
      flush();
      parts.push(line ? `<div>${inlineMarks(line)}</div>` : "<div><br></div>");
    }
  }
  flush();
  return parts.join("");
}

export function notePlain(value) {
  const raw = String(value || "");
  if (!raw) return "";
  if (!looksLikeNoteHtml(raw)) return raw;
  const probe = document.createElement("div");
  probe.innerHTML = sanitizeNoteHtml(raw);
  return (probe.innerText || "").replace(/\u00a0/g, " ");
}

export function noteBodyIsEmpty(el) {
  const text = (el?.innerText || "").replace(/\u00a0/g, " ").trim();
  return !text && !el?.querySelector("h2, ul, ol, input");
}

export function syncNotePlaceholder(el) {
  if (!el) return;
  el.classList.toggle("is-empty", noteBodyIsEmpty(el));
}

export function setNoteBody(el, value) {
  if (!el) return;
  const raw = String(value || "");
  if (!raw.trim()) el.innerHTML = "";
  else if (looksLikeNoteHtml(raw)) el.innerHTML = sanitizeNoteHtml(raw);
  else el.innerHTML = sanitizeNoteHtml(markdownToNoteHtml(raw));
  syncNotePlaceholder(el);
}

export function noteBodyStored(el) {
  if (!el) return "";
  el.querySelectorAll("input[type=checkbox]").forEach((box) => {
    if (box.checked) box.setAttribute("checked", "");
    else box.removeAttribute("checked");
  });
  if (noteBodyIsEmpty(el)) return "";
  return sanitizeNoteHtml(el.innerHTML);
}

function selectionInNote(body) {
  const sel = document.getSelection();
  return Boolean(sel && sel.anchorNode && body.contains(sel.anchorNode));
}

function topBlocks(body) {
  const sel = document.getSelection();
  if (!sel?.rangeCount || !selectionInNote(body)) return [];
  const kids = [...body.children];
  if (!kids.length) return [];
  if (sel.isCollapsed) {
    let el = sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement;
    while (el && el.parentElement !== body) el = el.parentElement;
    return el && el !== body ? [el] : [];
  }
  const range = sel.getRangeAt(0);
  return kids.filter((kid) => range.intersectsNode(kid));
}

function blockLines(block) {
  if (!block) return ["<br>"];
  if (block.tagName === "UL" || block.tagName === "OL") {
    const lines = [...block.children].map((item) => item.innerHTML || "<br>");
    return lines.length ? lines : ["<br>"];
  }
  return [block.innerHTML || "<br>"];
}

function placeCaret(el) {
  const range = document.createRange();
  range.selectNodeContents(el);
  range.collapse(false);
  const sel = document.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
}

function blocksForMark(body) {
  body.focus();
  let blocks = topBlocks(body);
  if (blocks.length) return blocks;
  if (!body.firstElementChild) body.append(document.createElement("div"));
  placeCaret(body.lastElementChild);
  return [body.lastElementChild];
}

function applyHeading(body) {
  const blocks = blocksForMark(body);
  let last = null;
  for (const block of blocks) {
    const lines = blockLines(block);
    const first = document.createElement("h2");
    first.innerHTML = lines[0];
    block.replaceWith(first);
    last = first;
    let after = first;
    for (const line of lines.slice(1)) {
      const heading = document.createElement("h2");
      heading.innerHTML = line;
      after.after(heading);
      after = heading;
      last = heading;
    }
  }
  if (last) placeCaret(last);
}

function applyList(body) {
  const blocks = blocksForMark(body);
  const lines = blocks.flatMap((block) => blockLines(block));
  const list = document.createElement("ul");
  for (const line of lines) {
    const item = document.createElement("li");
    item.innerHTML = line;
    list.append(item);
  }
  blocks[0].replaceWith(list);
  for (const extra of blocks.slice(1)) extra.remove();
  placeCaret(list.lastElementChild || list);
}

function applyCheck(body) {
  const blocks = blocksForMark(body);
  const lines = blocks.flatMap((block) => blockLines(block));
  const rows = lines.map((line) => {
    const row = document.createElement("div");
    const box = document.createElement("input");
    box.type = "checkbox";
    const holder = document.createElement("span");
    holder.innerHTML = line === "<br>" ? "" : line;
    row.append(box, document.createTextNode("\u00a0"));
    row.append(...holder.childNodes);
    return row;
  });
  blocks[0].replaceWith(rows[0]);
  let after = rows[0];
  for (const row of rows.slice(1)) {
    after.after(row);
    after = row;
  }
  for (const extra of blocks.slice(1)) extra.remove();
  placeCaret(rows[rows.length - 1]);
}

export function applyNoteMark(kind) {
  const body = document.getElementById("note-body");
  if (!body) return;
  if (kind === "b" || kind === "i") {
    if (!selectionInNote(body)) {
      body.focus();
      if (body.lastChild) placeCaret(body);
    } else {
      body.focus();
    }
    document.execCommand(kind === "b" ? "bold" : "italic");
  } else if (kind === "h") applyHeading(body);
  else if (kind === "list") applyList(body);
  else if (kind === "check") applyCheck(body);
  syncNotePlaceholder(body);
}

export function noteMarkState() {
  const body = document.getElementById("note-body");
  const sel = document.getSelection();
  const inside = Boolean(body && sel?.anchorNode && body.contains(sel.anchorNode));
  const el = inside ? (sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement) : null;
  let bold = false;
  let italic = false;
  if (inside) {
    try {
      bold = document.queryCommandState("bold");
      italic = document.queryCommandState("italic");
    } catch {
      bold = false;
      italic = false;
    }
  }
  return {
    b: bold,
    i: italic,
    h: Boolean(el?.closest("h2")),
    list: Boolean(el?.closest("ul, ol")),
  };
}
