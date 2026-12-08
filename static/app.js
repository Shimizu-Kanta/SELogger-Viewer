"use strict";
// ---- 共通 ----
const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const num = n => n == null ? "–" : Number(n).toLocaleString("ja-JP");
const bytes = n => n == null ? "–" : n >= 1e6 ? (n / 1e6).toFixed(2) + " MB" : n >= 1e3 ? (n / 1e3).toFixed(1) + " KB" : n + " B";
const pct = (a, b) => b ? (100 * a / b).toFixed(1) + "%" : "–";
async function api(name, params = {}) {
  const r = await fetch(`/api/${name}?` + new URLSearchParams(params));
  const d = await r.json();
  if (!r.ok) throw new Error(d.error || r.statusText);
  return d;
}
// 型名を短くする（[Ljava.lang.String; → String[]、[I → int[]）
const PRIM = { I: "int", J: "long", Z: "boolean", B: "byte", C: "char", S: "short", F: "float", D: "double", V: "void" };
function simple(t) {
  if (!t) return "";
  let arr = ""; while (t.startsWith("[")) { arr += "[]"; t = t.slice(1); }
  if (arr) t = t.startsWith("L") ? t.slice(1, t.endsWith(";") ? -1 : undefined) : (PRIM[t] || t);
  return t.slice(t.lastIndexOf(".") + 1) + arr;
}
const splitCls = c => { const i = c.lastIndexOf("."); return i < 0 ? ["", c] : [c.slice(0, i + 1), c.slice(i + 1)]; };

// イベントの系統（色分けとタイムラインの絞り込みに使う）
const CATS = [
  ["method", "メソッド出入り"], ["call", "呼び出し"], ["field", "フィールド"], ["local", "ローカル変数"],
  ["array", "配列"], ["object", "オブジェクト"], ["control", "行・ラベル・その他"],
];
function catOf(ev) {
  if (ev.startsWith("METHOD_")) return "method";
  if (ev.startsWith("CALL") || ev.startsWith("INVOKE")) return "call";
  if (ev.includes("FIELD")) return "field";
  if (ev.startsWith("LOCAL_") || ev.startsWith("RET")) return "local";
  if (ev.includes("ARRAY")) return "array";
  if (ev.startsWith("NEW_") || ev.startsWith("OBJECT_") || ev.startsWith("MONITOR_")) return "object";
  return "control";
}

// attr を1行に要約する
function attrText(ev, a) {
  if (!a) return "";
  if (ev === "CALL") return `${simple(a.owner?.replace(/\//g, "."))}.${a.name}`;
  if (a.owner && a.name) return `${simple(a.owner.replace(/\//g, "."))}.${a.name}`;
  if (ev.startsWith("LOCAL_")) return a.name ?? `local#${a.varindex}`;
  if (a.name) return a.name;
  if (ev === "CALL_PARAM") return `引数${a.index}`;
  if (a.objecttype) return simple(a.objecttype.replace(/\//g, "."));
  if (ev === "METHOD_ENTRY" && a.methodtype) return a.methodtype;
  return "";
}

// 値の表示
const CLIP = 160;
function valHTML(v, valuetype) {
  if (valuetype === "void") return "";
  if (v.k === "null") return `<span class="val-null">null</span>`;
  if (v.k === "prim") return `<span class="val-prim">${esc(JSON.stringify(v.v))}</span>`;
  const obj = `<button class="lnk val-obj" data-obj="${esc(v.id)}">${esc(simple(v.type))}<span class="oid">@${esc(v.id)}</span></button>`;
  if (v.str == null) return obj;
  const s = v.str;
  const body = s.length > CLIP
    ? `${esc(s.slice(0, CLIP))}<span class="clip">…（全${num(s.length)}文字）</span>`
    : esc(s);
  return `${obj} <span class="val-str" data-full="${s.length > CLIP ? esc(s) : ""}">"${body}"</span>`;
}

// ---- 状態 ----
let SUMMARY = null;
const state = { tab: "overview", selType: null };

function showTab(name) {
  state.tab = name;
  for (const b of document.querySelectorAll(".tabs button")) b.setAttribute("aria-selected", b.dataset.tab === name);
  for (const s of document.querySelectorAll(".tab")) s.hidden = s.id !== "tab-" + name;
}
document.querySelector(".tabs").addEventListener("click", e => {
  const b = e.target.closest("button[data-tab]");
  if (b) showTab(b.dataset.tab);
});

// 値・オブジェクト・seqnum のリンクはどこに出てきても同じ動きにする
document.addEventListener("click", e => {
  const o = e.target.closest("[data-obj]");
  if (o) { e.stopPropagation(); openObject(o.dataset.obj); return; }
  const sv = e.target.closest("[data-src]");
  if (sv) { e.stopPropagation(); openSource(sv.dataset.src, sv.dataset.line ? +sv.dataset.line : null); return; }
  const vf = e.target.closest("[data-vflow]");
  if (vf) { e.stopPropagation(); const [fid, seq] = vf.dataset.vflow.split(":").map(Number); openValueFlow(fid, seq); return; }
  const vn = e.target.closest("[data-vnode]");
  if (vn) { e.stopPropagation(); const [fid, seq] = vn.dataset.vnode.split(":").map(Number); openFrame(fid, Number.isNaN(seq) ? null : seq, true); return; }
  const fr = e.target.closest("[data-frame]");
  if (fr) { e.stopPropagation(); openFrame(+fr.dataset.frame); return; }
  const s = e.target.closest("[data-seq]");
  if (s) { e.stopPropagation(); openTimeline(+s.dataset.seq); return; }
  const t = e.target.closest("[data-et]");
  if (t) { e.stopPropagation(); openType(+t.dataset.et); return; }
  const str = e.target.closest(".val-str[data-full]");
  if (str && str.dataset.full) { str.textContent = `"${str.dataset.full}"`; str.dataset.full = ""; }
});

// ---- 概要 ----
function renderOverview() {
  const s = SUMMARY;
  const totalFreq = s.vclasses.reduce((a, v) => a + v.freq, 0);
  const totalRec = s.vclasses.reduce((a, v) => a + v.records, 0);
  const VC = { void: "void", primitive: "プリミティブ型", object: "object", string: "文字列を含む" };
  const checks = s.checks.map(c => {
    const sev = c.count === 0 ? "ok" : c.severity;
    const label = { ok: "問題なし", error: "エラー", warning: "警告", info: "情報" }[sev];
    return `<div class="check" data-code="${c.code}">
      <span class="sev ${sev}">${label}</span><span>${esc(c.title)}</span><span class="n">${num(c.count)}</span>
      ${c.count ? `<details><summary>該当箇所を見る</summary><ul class="items"><li class="hint">読み込み中</li></ul></details>` : ""}
    </div>`;
  }).join("");
  const SRC = { capacity: "ファイルの capacity", "--budget": "--budget で指定" };
  const budget = s.budget
    ? `<dt>容量 B</dt><dd>${bytes(s.budget)}（${SRC[s.budget_source] ?? "指定"}、使用率 ${pct(s.file_size, s.budget)}）</dd>` : "";
  const lists = [s.methods_listed ? `methods ${num(s.methods_listed)} 件` : "", s.objects_listed ? `objects ${num(s.objects_listed)} 件` : ""].filter(Boolean).join("、");
  $("#tab-overview").innerHTML = `<div class="ov">
    <section>
      <h2>ファイル</h2>
      <dl class="kv">
        <dt>形式</dt><dd>${esc(s.format_label)}</dd>
        ${lists ? `<dt>一覧</dt><dd>${lists}</dd>` : ""}
        <dt>サイズ</dt><dd>${bytes(s.file_size)}</dd>${budget}
        <dt>イベント種類</dt><dd>${num(s.n_types)}</dd>
        <dt>メソッド</dt><dd>${num(s.n_methods)}</dd>
        <dt>記録</dt><dd>${num(s.n_records)}（全体の保存率 ${pct(totalRec, totalFreq)}）</dd>
        <dt>オブジェクト</dt><dd>${num(s.n_objects)}</dd>
        <dt>seqnum</dt><dd>${num(s.seq_min)} 〜 ${num(s.seq_max)}</dd>
        <dt>スレッド</dt><dd>${s.threads.length}（${s.threads.join(", ")}）</dd>
        <dt>メソッドの実行</dt><dd>${num(s.n_frames)} 回（最大の深さ ${s.max_depth}${s.n_inferred ? `、入口が欠けた推定 ${num(s.n_inferred)} 回` : ""}）</dd>
        <dt>元ファイル</dt><dd class="mono">${esc(s.source)}</dd>
      </dl>
    </section>
    ${s.sources ? `<section class="wide">
      <h2>ソースコード</h2>
      <p class="hint">--src のフォルダから .java を ${num(s.sources.n_java)} 件読み込み、トレースのクラスのうち ${num(s.sources.matched.length)} 件に対応させました。
        対応しなかった ${num(s.sources.missing)} 件（ライブラリなど）は今までどおり行番号だけで表示します。一致率は、トレースで実行された行がソースのコードの行に当たっている割合です。</p>
      <div class="scroll"><table class="srcfiles"><thead><tr><th>ファイル</th><th class="n">一致率</th><th class="n">記録のある行</th><th class="n">保存率</th></tr></thead><tbody>
      ${s.sources.matched.map(m => `<tr><td><button class="lnk mono" data-src="${esc(m.file)}">${esc(m.path)}</button></td>
        <td class="n${m.rate < 0.95 ? " sev warning" : ""}">${pct(m.rate, 1)}</td><td class="n">${num(m.lines)}</td><td class="n">${pct(m.records, m.freq)}</td></tr>`).join("")}
      </tbody></table></div>
      ${s.sources.matched.some(m => m.rate < 0.95) ? `<p class="issue">一致率の低いファイルがあります。トレースを取ったときと違う版のソースの可能性があります。</p>` : ""}
    </section>` : ""}
    <section>
      <h2>整合性チェック</h2>
      ${checks}
    </section>
    <section class="bytes-sec">
      <h2>容量の内訳</h2>
      <div class="bytes-box"></div>
    </section>
    <section>
      <h2>値の型ごとの内訳</h2>
      <div class="scroll"><table><thead><tr><th>型</th><th class="n">種類</th><th class="n">記録</th><th class="n">保存率</th><th class="n">バイト</th><th class="n">record 部</th></tr></thead><tbody>
      ${s.vclasses.map(v => `<tr><td>${VC[v.vclass] ?? v.vclass}</td><td class="n">${num(v.types)}</td><td class="n">${num(v.records)}</td>
        <td class="n">${pct(v.records, v.freq)}</td><td class="n">${bytes(v.bytes)}</td><td class="n">${bytes(v.rec_bytes)}</td></tr>`).join("")}
      </tbody></table></div>
      <p class="hint">バイトは各イベント種類の行がファイル中で占めるUTF-8バイト数。record 部はそのうち value・seqnum・thread の中身。</p>
    </section>
    <section class="wide">
      <h2>イベントの内訳</h2>
      <div class="evgrid">
        <div class="evrow evhead"><span>イベント</span><span class="n">種類</span><span class="n">記録</span></div>
        ${s.events.map(e => `<div class="evrow"><span class="ev cat-${catOf(e.event)}">${esc(e.event)}</span><span class="n">${num(e.types)}</span><span class="n">${num(e.records)}</span></div>`).join("")}
      </div>
    </section>
  </div>`;
  renderBytes($(".bytes-box"), s);
  for (const d of document.querySelectorAll(".check details")) {
    d.addEventListener("toggle", async () => {
      if (!d.open || d.dataset.loaded) return;
      d.dataset.loaded = 1;
      const code = d.closest(".check").dataset.code;
      const c = (await api("checks")).find(x => x.code === code);
      const more = c.count > c.items.length ? `<li class="hint">ほか ${num(c.count - c.items.length)} 件</li>` : "";
      $(".items", d).innerHTML = c.items.map(i =>
        `<li>${i.et != null ? `<button class="lnk" data-et="${i.et}">種類 ${i.et}</button>：` : ""}${esc(i.message)}</li>`).join("") + more;
    });
  }
}

// ---- 容量の内訳 ----
// ファイル全体を「record（value・seqnum・thread の中身）」「イベントの固定費」「methods 一覧」
// 「objects 一覧」「その他（ヘッダ・区切り）」に分け、容量 B に対する横棒で示す
function renderBytes(box, s) {
  const b = s.bytes;
  const parts = [
    { key: "record", label: "record（value・seqnum・thread の中身）", v: b.record, c: "s1" },
    { key: "fixed", label: "イベントの固定費（line・event・attr・freq など）", v: b.event_fixed, c: "s2" },
    { key: "methods", label: "methods 一覧", v: b.methods, c: "s3" },
    { key: "objects", label: "objects 一覧", v: b.objects, c: "s4" },
    { key: "other", label: "その他（ヘッダ・区切り）", v: b.other, c: "s0" },
  ].filter(p => p.v > 0);
  const total = s.file_size;
  const scale = Math.max(total, s.budget || 0);
  const fixedAll = total - b.record;
  const seg = (p, i) => `<div class="seg ${p.c}${i === parts.length - 1 && !(s.budget > total) ? " end" : ""}" style="flex-basis:${(100 * p.v / scale).toFixed(3)}%"
      data-tip="${esc(p.label)}：${bytes(p.v)}（ファイルの ${pct(p.v, total)}）" tabindex="0"></div>`;
  const free = s.budget && s.budget > total
    ? `<div class="seg free end" style="flex-basis:${(100 * (s.budget - total) / scale).toFixed(3)}%" data-tip="容量の空き：${bytes(s.budget - total)}" tabindex="0"></div>` : "";
  const over = s.budget && total > s.budget
    ? `<div class="cap-line" style="left:${(100 * s.budget / scale).toFixed(3)}%"></div>` : "";
  box.innerHTML = `
    <p class="bytes-head"><b>${bytes(total)}</b>${s.budget ? ` / 容量 ${bytes(s.budget)}（${pct(total, s.budget)}）` : ""}　固定費の比率 <b>${pct(fixedAll, total)}</b></p>
    <div class="bytes-bar" role="img" aria-label="容量の内訳。数値は下の表">${parts.map(seg).join("")}${free}${over}</div>
    <div class="bytes-scale"><span style="left:0">0</span>${s.budget
      ? `<span class="cap${total > s.budget ? " over" : ""}" style="left:${(100 * s.budget / scale).toFixed(3)}%">容量 B ${bytes(s.budget)}</span>${total > s.budget ? `<span style="right:0">${bytes(total)}</span>` : ""}`
      : `<span style="right:0">${bytes(total)}</span>`}</div>
    <table class="bytes-table"><tbody>
      ${parts.map(p => `<tr><td><span class="sw2 ${p.c}"></span>${esc(p.label)}</td><td class="n">${num(p.v)} B</td><td class="n">${pct(p.v, total)}</td></tr>`).join("")}
    </tbody></table>
    <p class="hint">固定費は record 以外のすべて（methods・objects 一覧、各イベント種類の line・event・attr・freq/record 欄、JSON の構文、ヘッダ）。</p>
    <div class="tip" hidden></div>`;
  const tip = $(".tip", box);
  const show = el => {
    const r = el.getBoundingClientRect(), br = box.getBoundingClientRect();
    tip.textContent = el.dataset.tip; tip.hidden = false;
    tip.style.left = Math.min(Math.max(r.left + r.width / 2 - br.left, 120), br.width - 120) + "px";
    tip.style.top = (r.top - br.top - 8) + "px";
  };
  for (const el of box.querySelectorAll(".seg")) {
    el.addEventListener("mouseenter", () => show(el)); el.addEventListener("focus", () => show(el));
    el.addEventListener("mouseleave", () => tip.hidden = true); el.addEventListener("blur", () => tip.hidden = true);
  }
}

// ---- ブラウズ ----
let treeTimer = null;
$("#tree-q").addEventListener("input", () => { clearTimeout(treeTimer); treeTimer = setTimeout(loadTree, 250); });

async function loadTree() {
  const q = $("#tree-q").value.trim();
  const cls = await api("classes", { q });
  $("#tree-count").textContent = `${num(cls.length)} クラス${cls.length >= 5000 ? "（先頭5,000件）" : ""}`;
  $("#tree").innerHTML = cls.map(c => {
    const [pkg, name] = splitCls(c.cname);
    return `<div class="cls"><button class="node l0" data-cname="${esc(c.cname)}" aria-expanded="false">
      <span class="tw">▸</span><span class="name"><span class="pkg">${esc(pkg)}</span>${esc(name)}</span>
      <span class="cnt">${num(c.records)} / ${num(c.freq)}</span></button><div class="kids"></div></div>`;
  }).join("");
}

$("#tree").addEventListener("click", async e => {
  const n = e.target.closest(".node");
  if (!n) return;
  if (n.dataset.typeId) { openType(+n.dataset.typeId); return; }
  const kids = n.nextElementSibling;
  const open = n.getAttribute("aria-expanded") === "true";
  n.setAttribute("aria-expanded", !open);
  $(".tw", n).textContent = open ? "▸" : "▾";
  if (open) { kids.innerHTML = ""; return; }
  if (n.dataset.cname) {
    const ms = await api("methods", { cname: n.dataset.cname, q: $("#tree-q").value.trim() });
    kids.innerHTML = ms.map(m => `<div><button class="node l1" data-method="${m.id}" aria-expanded="false" title="${esc(m.mname + m.mdesc)}">
      <span class="tw">▸</span><span class="name"><code>${esc(m.mname)}</code> <span class="pkg mono">${esc(shortDesc(m.mdesc))}</span></span>
      <span class="cnt">${num(m.records)} / ${num(m.freq)}</span></button><div class="kids"></div></div>`).join("");
  } else if (n.dataset.method) {
    openMethod(+n.dataset.method);
    const ts = await api("types", { method: n.dataset.method });
    kids.innerHTML = ts.map(t => `<button class="node l2${state.selType === t.id ? " sel" : ""}" data-type-id="${t.id}">
      <span class="tw"></span><span class="name"><span class="pkg mono">L${t.line} #${t.inst}</span>
      <span class="ev cat-${catOf(t.event)}">${esc(t.event)}</span> <span class="pkg">${esc(attrText(t.event, t.attr))}</span></span>
      <span class="cnt${t.record === 0 ? " lost" : ""}">${num(t.record)} / ${num(t.freq)}</span></button>`).join("");
  }
});

// (Ljava/lang/String;I)V → (String, int) void
function shortDesc(d) {
  const m = /^\((.*)\)(.*)$/.exec(d || "");
  if (!m) return d || "";
  const P = { I: "int", J: "long", Z: "boolean", B: "byte", C: "char", S: "short", F: "float", D: "double", V: "void" };
  const parse = s => {
    const out = []; let i = 0;
    while (i < s.length) {
      let arr = ""; while (s[i] === "[") { arr += "[]"; i++; }
      if (s[i] === "L") { const j = s.indexOf(";", i); out.push(simple(s.slice(i + 1, j).replace(/\//g, ".")) + arr); i = j + 1; }
      else { out.push((P[s[i]] || s[i]) + arr); i++; }
    }
    return out;
  };
  return `(${parse(m[1]).join(", ")}) ${parse(m[2]).join("")}`;
}

const PAGE = 200;
async function openType(id) {
  showTab("browse");
  state.selType = id;
  for (const n of document.querySelectorAll(".node.sel")) n.classList.remove("sel");
  document.querySelector(`.node[data-type-id="${id}"]`)?.classList.add("sel");
  const t = await api("type", { id });
  const m = t.method;
  const attrs = Object.entries(t.attr).map(([k, v]) => `<dt>${esc(k)}</dt><dd class="mono">${esc(typeof v === "string" ? v : JSON.stringify(v))}</dd>`).join("");
  $("#detail").innerHTML = `
    <h2><span class="ev cat-${catOf(t.event)}">${esc(t.event)}</span> ${esc(simple(m.cname))}.${esc(m.mname)} L${t.line}</h2>
    <p class="sub mono">${esc(m.cname)}.${esc(m.mname)}${esc(m.mdesc)}</p>
    ${t.code != null ? `<div class="code1"><span class="ln">${t.line}</span><code>${hlLine(t.code)}</code><button class="lnk" data-src="${esc(t.src_file)}" data-line="${t.line}">ソースで見る</button></div>` : ""}
    ${t.issues.map(i => `<p class="issue">${esc(i.message)}</p>`).join("")}
    <dl class="kv">
      <dt>イベント種類</dt><dd>${t.id}（inst ${t.inst}）</dd>
      <dt>保存</dt><dd class="ratio">record ${num(t.record)} / freq ${num(t.freq)}（${pct(t.record, t.freq)}）
        <div class="bar"><i style="width:${t.freq ? 100 * t.record / t.freq : 0}%"></i></div></dd>
      <dt>valuetype</dt><dd class="mono">${esc(t.valuetype)}</dd>
      <dt>バイト数</dt><dd>${bytes(t.bytes)}（record 部 ${bytes(t.rec_bytes)}、固定費 ${bytes(t.bytes - t.rec_bytes)}）</dd>
      ${attrs}
      <dt>ファイル</dt><dd class="mono">${esc(m.filename)}</dd>
      <dt>読み込み元</dt><dd class="mono">${esc(m.loadedFrom)}</dd>
      <dt>mhash</dt><dd class="mono">${esc(m.mhash)}</dd>
      ${m.ref != null ? `<dt>methods の id</dt><dd class="mono">m = ${m.ref}</dd>` : ""}
    </dl>
    <table class="recs"><thead><tr><th class="n">#</th><th class="n">seqnum</th><th class="n">thread</th><th>値</th><th>実行</th></tr></thead><tbody></tbody></table>
    <div class="more"></div>`;
  await moreRecords(t, 0);
}
async function moreRecords(t, offset) {
  const rows = await api("records", { id: t.id, offset, limit: PAGE });
  $("#detail .recs tbody").insertAdjacentHTML("beforeend", rows.map(r => `<tr>
    <td class="n">${r.idx}</td><td class="n"><button class="lnk mono" data-seq="${r.seqnum}" title="タイムラインで見る">${r.seqnum}</button></td>
    <td class="n">${r.thread}</td><td class="v">${valHTML(r.value, t.valuetype) || '<span class="pkg">（値なし）</span>'}</td>
    <td><button class="lnk" data-frame="${r.frame}" title="このメソッド実行の変数・呼び出しを見る">開く</button></td></tr>`).join(""));
  const next = offset + rows.length;
  const box = $("#detail .more");
  box.innerHTML = next < t.record ? `<button class="btn">さらに ${num(Math.min(PAGE, t.record - next))} 件を表示（${num(next)} / ${num(t.record)}）</button>` : "";
  box.firstElementChild?.addEventListener("click", () => moreRecords(t, next));
}

async function openObject(id, offset = 0) {
  showTab("browse");
  const o = await api("object", { id, offset, limit: 500 });
  $("#detail").innerHTML = `
    <h2>${esc(simple(o.type))}<span class="pkg">@${esc(o.id)}</span></h2>
    <p class="sub mono">${esc(o.type)}</p>
    ${o.array ? `<div class="arr-panel"></div>` : ""}
    ${o.str != null ? `<dl class="kv"><dt>文字列</dt><dd class="val-str">"${esc(o.str)}"</dd><dt>長さ</dt><dd>${num(o.str.length)} 文字</dd></dl>` : ""}
    <p>このオブジェクトが値として現れる記録：${num(o.total)} 件${o.total > o.uses.length ? `（先頭 ${num(o.uses.length)} 件を表示）` : ""}</p>
    <table class="recs"><thead><tr><th class="n">seqnum</th><th>場所</th><th>イベント</th><th>実行</th></tr></thead><tbody>
    ${o.uses.map(u => `<tr><td class="n"><button class="lnk mono" data-seq="${u.seqnum}">${u.seqnum}</button></td>
      <td class="mono">${esc(simple(u.cname))}.${esc(u.mname)} L${u.line}</td>
      <td><button class="lnk ev cat-${catOf(u.event)}" data-et="${u.et}">${esc(u.event)}</button> <span class="pkg">${esc(attrText(u.event, u.attr))}</span></td>
      <td><button class="lnk" data-frame="${u.frame}">開く</button></td></tr>`).join("")}
    </tbody></table>`;
  if (o.array) renderArray($("#detail .arr-panel"), o, null);
}

// ---- タイムライン ----
const tl = { rows: [], hasPrev: false, hasNext: false, hl: null, filtered: false };

function tlParams() {
  const p = {};
  const th = $("#tl-thread").value; if (th !== "") p.thread = th;
  const cls = $("#tl-cls").value.trim(); if (cls) p.cls = cls;
  const checked = [...document.querySelectorAll("#tl-cats input:checked")].map(i => i.value);
  if (checked.length < CATS.length) {
    p.event = SUMMARY.events.map(e => e.event).filter(e => checked.includes(catOf(e))).join(",") || "__none__";
  }
  tl.filtered = Object.keys(p).length > 0;
  return p;
}

function initTimelineControls() {
  $("#tl-cats").insertAdjacentHTML("beforeend", CATS.map(([c, label]) =>
    `<label class="cat-${c}"><input type="checkbox" value="${c}" checked><span class="sw"></span>${label}</label>`).join(""));
  if (SUMMARY.threads.length > 1) {
    $("#tl-thread-wrap").hidden = false;
    $("#tl-thread").innerHTML = `<option value="">すべて</option>` + SUMMARY.threads.map(t => `<option>${t}</option>`).join("");
  }
  $("#tl-form").addEventListener("submit", () => {
    const s = $("#tl-seq").value;
    loadTimeline(s === "" ? {} : { around: +s }, s === "" ? null : +s);
  });
  $("#timeline").addEventListener("click", e => {
    const r = e.target.closest(".tl-row");
    if (r && !e.target.closest("button")) openType(+r.dataset.et);
  });
}

function openTimeline(seq) {
  showTab("timeline");
  $("#tl-seq").value = seq;
  loadTimeline({ around: seq }, seq);
}

async function loadTimeline(where, hl) {
  tl.hl = hl;
  const d = await api("timeline", { ...tlParams(), ...where, limit: 300 });
  tl.rows = d.rows; tl.hasPrev = d.has_prev; tl.hasNext = d.has_next;
  // 指定した seqnum が記録されていなければ、その直後の記録を強調する
  if (hl != null) tl.hl = (tl.rows.find(r => r.seqnum >= hl) || tl.rows.at(-1))?.seqnum ?? null;
  renderTimeline();
  const h = $("#timeline .tl-row.hl");
  if (h) h.scrollIntoView({ block: "center" }); else $("#timeline").scrollTop = 0;
}
async function extendTimeline(dir) {
  const box = $("#timeline");
  if (dir < 0) {
    const d = await api("timeline", { ...tlParams(), before: tl.rows[0].seqnum, limit: 300 });
    const h0 = box.scrollHeight;
    tl.rows = d.rows.concat(tl.rows); tl.hasPrev = d.has_prev;
    renderTimeline();
    box.scrollTop += box.scrollHeight - h0;
  } else {
    const d = await api("timeline", { ...tlParams(), after: tl.rows.at(-1).seqnum, limit: 300 });
    tl.rows = tl.rows.concat(d.rows); tl.hasNext = d.has_next;
    renderTimeline();
  }
}

function renderTimeline() {
  const multi = SUMMARY.threads.length > 1;
  const out = [];
  if (tl.hasPrev) out.push(`<div class="tl-edge"><button class="btn" data-dir="-1">前を読み込む</button></div>`);
  else if (tl.rows.length) out.push(`<p class="hint tl-edge">先頭の記録です。</p>`);
  if (!tl.rows.length) out.push(`<p class="empty">条件に合う記録がありません。絞り込みを緩めてください。</p>`);
  let prev = null, open = false;
  for (const r of tl.rows) {
    if (prev && !tl.filtered && r.seqnum - prev.seqnum > 1) {
      if (open) { out.push(`</div>`); open = false; }
      const n = r.seqnum - prev.seqnum - 1;
      out.push(`<div class="tl-gap">seqnum ${num(prev.seqnum + 1)}〜${num(r.seqnum - 1)}：記録なし（${num(n)} 件）</div>`);
    }
    if (!open || !prev || r.frame !== prev.frame) {
      if (open) out.push(`</div>`);
      const [pkg, name] = splitCls(r.cname);
      const d = Math.min(r.depth, 40);
      out.push(`<div class="tl-block" style="--d:${d}"><div class="tl-head">${r.depth > 40 ? `<span class="pkg">深さ${r.depth} </span>` : ""}<span class="pkg">${esc(pkg)}</span><button class="lnk m" data-frame="${r.frame}" title="この実行の変数・呼び出しを見る">${esc(name)}.${esc(r.mname)}</button>${multi ? ` <span class="pkg">thread ${r.thread}</span>` : ""}</div>`);
      open = true;
    }
    if (r.code != null && (!prev || r.frame !== prev.frame || r.line !== prev.line || !open)) {
      out.push(`<div class="tl-code"><span class="ln">L${r.line}</span><code>${hlLine(r.code)}</code></div>`);
    }
    const cat = catOf(r.event);
    out.push(`<div class="tl-row cat-${cat}${multi ? " thr" : ""}${r.seqnum === tl.hl ? " hl" : ""}" data-et="${r.et}" title="イベント種類 ${r.et} を開く">
      <span class="g"></span><span class="s">${r.seqnum}</span>${multi ? `<span class="t">t${r.thread}</span>` : ""}
      <span class="ln">L${r.line}</span><span class="e">${esc(r.event)}</span>
      <span class="d">${(a => a ? `<span class="a">${esc(a)}</span>` : "")(attrText(r.event, r.attr))}${valHTML(r.value, r.valuetype)}</span></div>`);
    prev = r;
  }
  if (open) out.push(`</div>`);
  if (tl.hasNext) out.push(`<div class="tl-edge"><button class="btn" data-dir="1">続きを読み込む</button></div>`);
  else if (tl.rows.length) out.push(`<p class="hint tl-edge">最後の記録です。</p>`);
  $("#timeline").innerHTML = out.join("");
  for (const b of document.querySelectorAll("#timeline [data-dir]")) b.addEventListener("click", () => extendTimeline(+b.dataset.dir));
}

// ---- 値の短い表示（表や図の中で使う）----
function valShort(v, max = 22) {
  if (v == null) return `<span class="pkg">?</span>`;
  if (v.k === "null") return `<span class="val-null">null</span>`;
  if (v.k === "prim") return `<span class="val-prim">${esc(JSON.stringify(v.v))}</span>`;
  if (v.str != null) {
    const s = v.str.length > max ? v.str.slice(0, max) + "…" : v.str;
    return `<span class="val-str" data-obj="${esc(v.id)}" title="${esc(v.str)}">"${esc(s)}"</span>`;
  }
  return `<button class="lnk val-obj" data-obj="${esc(v.id)}">${esc(simple(v.type))}<span class="oid">@${esc(v.id)}</span></button>`;
}
function valText(v, max = 18) {  // SVG用の文字列
  if (v == null) return "?";
  if (v.k === "null") return "null";
  if (v.k === "prim") return JSON.stringify(v.v);
  if (v.str != null) return `"${v.str.length > max ? v.str.slice(0, max) + "…" : v.str}"`;
  return `${simple(v.type)}@${v.id}`;
}
const methodName = (c, m) => `${simple(c)}.${m}`;

// 同じオブジェクトを指す値をまとめて強調する
document.addEventListener("mouseover", e => {
  const o = e.target.closest("[data-obj]");
  const id = o?.dataset.obj ?? null;
  if (id === state.hoverObj) return;
  for (const x of document.querySelectorAll(".same-obj")) x.classList.remove("same-obj");
  state.hoverObj = id;
  if (id) for (const x of document.querySelectorAll(`[data-obj="${CSS.escape(id)}"]`)) x.classList.add("same-obj");
});

// ---- メソッドの実行一覧 ----
async function openMethod(mid, offset = 0) {
  showTab("browse");
  const d = await api("frames", { method: mid, offset, limit: 100 });
  const m = d.method;
  $("#detail").innerHTML = `
    <h2>${esc(methodName(m.cname, m.mname))}</h2>
    <p class="sub mono">${esc(m.cname)}.${esc(m.mname)}${esc(m.mdesc)}
      ${srcKeyOf(m.cname) ? `<button class="lnk" data-src="${esc(srcKeyOf(m.cname))}">ソースで見る</button>` : ""}</p>
    <p>記録に残っているこのメソッドの実行は ${num(d.total)} 回です${d.total > d.frames.length ? `（${num(offset + 1)}〜${num(offset + d.frames.length)} 回目を表示）` : ""}。行を選ぶと、その実行での変数の変化と呼び出しを表示します。</p>
    <div class="scroll"><table class="recs"><thead><tr><th class="n">回</th><th class="n">seqnum</th><th>引数</th><th>戻り値</th></tr></thead><tbody>
    ${d.frames.map((f, i) => `<tr class="pick" data-frame="${f.id}">
      <td class="n">${num(offset + i + 1)}</td><td class="n mono">${f.start}〜${f.end}</td>
      <td>${f.params.filter(p => p.name !== "this").map(p => `<span class="pname">${esc(p.name)}</span>=${valShort(p.value)}`).join("、 ") || '<span class="pkg">なし</span>'}
        ${f.inferred_entry ? '<span class="badge">入口なし（推定）</span>' : ""}</td>
      <td>${f.exit_kind === "exception" ? '<span class="sev error">例外で終了</span>' : f.ret ? valShort(f.ret) : f.exit_seq == null ? '<span class="pkg">出口の記録なし</span>' : '<span class="pkg">—</span>'}</td></tr>`).join("")}
    </tbody></table></div>
    <div class="more">${offset + d.frames.length < d.total ? `<button class="btn" id="more-frames">次の100回</button>` : ""}</div>`;
  $("#more-frames")?.addEventListener("click", () => openMethod(mid, offset + 100));
}

// ---- メソッドの1回の実行（フレーム）----
async function openFrame(id, focusSeq = null, fromFlow = false) {
  showTab("browse");
  const f = await api("frame", { id });
  state.frame = f;
  if (!fromFlow) state.vflowBack = null;
  const m = f.method;
  const crumbs = f.ancestors.map(a => `<button class="lnk" data-frame="${a.id}">${esc(methodName(a.cname, a.mname))}</button>`);
  crumbs.push(`<b>${esc(methodName(m.cname, m.mname))}</b>`);
  const notes = [];
  if (f.inferred_entry) notes.push("このメソッドの入口（METHOD_ENTRY）の記録が残っていないため、実行の範囲は推定です。");
  if (f.exit_seq == null) notes.push("出口の記録が残っていません。");
  if (f.truncated) notes.push("記録が多いため、先頭5万件だけを使っています。");
  $("#detail").innerHTML = `
    ${state.vflowBack ? `<p class="back"><button class="btn" id="back-vflow">← 値の追跡に戻る</button></p>` : ""}
    <nav class="crumbs" aria-label="呼び出し元">${crumbs.join('<span class="sep">›</span>')}</nav>
    <h2>${esc(methodName(m.cname, m.mname))}<span class="pkg">（seqnum ${f.start}〜${f.end}）</span></h2>
    <p class="sub mono">${esc(m.cname)}.${esc(m.mname)}${esc(m.mdesc)}　thread ${f.thread}、深さ ${f.depth}、記録 ${num(f.n)} 件</p>
    ${notes.map(n => `<p class="issue">${esc(n)}</p>`).join("")}
    <dl class="kv">
      ${f.params.map(p => `<dt>${esc(p.name)}</dt><dd>${valShort(p.value, 60)}</dd>`).join("") || `<dt>引数</dt><dd>${f.inferred_entry ? "記録なし" : "なし"}</dd>`}
      <dt>戻り値</dt><dd>${f.exit_kind === "exception" ? '<span class="sev error">例外で終了</span>' : f.ret ? valShort(f.ret, 60) : "—"}</dd>
      <dt>一覧</dt><dd><button class="lnk" id="to-method">このメソッドの実行一覧</button>　<button class="lnk" data-seq="${f.start}">タイムラインで見る</button></dd>
    </dl>
    ${f.src ? `<h3>ソース <span class="pkg mono">${esc(f.src.path)}</span> <button class="lnk" data-src="${esc(f.src.file)}" data-line="${f.src.start}">ファイル全体を見る</button></h3>
    <div class="src-wrap"></div>` : ""}
    <h3>呼び出し</h3>
    <div class="seq-wrap"></div>
    <h3>変数の流れ</h3>
    <div class="flow-bar">
      <div class="seg-btns" role="group" aria-label="表示の切り替え">
        <button class="btn on" data-view="lanes" aria-pressed="true">レーン</button><button class="btn" data-view="table" aria-pressed="false">表</button>
      </div>
      <label class="toggle lanes-only"><input type="checkbox" id="compact-axis" checked> 呼び出し先の実行を詰めて表示</label>
      <label class="toggle table-only" hidden><input type="checkbox" id="show-reads"> 読み取りも表示する</label>
    </div>
    <div class="vars-wrap"></div>
    ${f.arrays.length ? `<h3>この実行で操作した配列</h3><div class="arrs"></div>` : ""}`;
  $("#to-method").addEventListener("click", () => openMethod(m.id));
  renderSeqDiagram($(".seq-wrap"), f);
  if (f.src) renderFrameSource($(".src-wrap"), f, focusSeq);
  const flow = { view: "lanes", compact: true, reads: false, sel: null };
  const drawFlow = () => flow.view === "lanes" ? renderFlow($(".vars-wrap"), f, flow) : renderVars($(".vars-wrap"), f, flow.reads);
  for (const b of document.querySelectorAll(".flow-bar [data-view]")) b.addEventListener("click", () => {
    flow.view = b.dataset.view;
    for (const x of document.querySelectorAll(".flow-bar [data-view]")) { x.classList.toggle("on", x === b); x.setAttribute("aria-pressed", x === b); }
    $(".flow-bar .lanes-only").hidden = flow.view !== "lanes";
    $(".flow-bar .table-only").hidden = flow.view !== "table";
    drawFlow();
  });
  $("#compact-axis").addEventListener("change", e => { flow.compact = e.target.checked; drawFlow(); });
  $("#show-reads").addEventListener("change", e => { flow.reads = e.target.checked; drawFlow(); });
  if (focusSeq != null) {
    const i = f.vars.findIndex(o => o.seq === focusSeq);
    if (i >= 0) flow.sel = i;
  }
  drawFlow();
  $("#back-vflow")?.addEventListener("click", () => openValueFlow(...state.vflowBack));
  if (focusSeq != null && flow.sel != null) $(".flow-bar").scrollIntoView({ block: "start" });
  state.flowRedraw = () => { if (state.frame === f && flow.view === "lanes" && $(".vars-wrap")) drawFlow(); };
  // 配列は、この実行が終わった時点の中身を表示する
  for (const a of f.arrays.slice(0, 6)) {
    const box = document.createElement("div");
    box.className = "arr-mini";
    $(".arrs").append(box);
    api("object", { id: a.id, limit: 1 }).then(o => renderArray(box, o, f.end, true));
  }
  if (f.arrays.length > 6) $(".arrs").insertAdjacentHTML("beforeend", `<p class="hint">ほか ${f.arrays.length - 6} 個：${f.arrays.slice(6).map(a => valShort({ k: "obj", id: a.id, type: a.type })).join("、")}</p>`);
}

// 呼び出しのシーケンス図（SVG）
function renderSeqDiagram(box, f) {
  const MAXC = 150;
  const calls = f.calls.slice(0, MAXC);
  if (!calls.length && !f.orphans.length) { box.innerHTML = `<p class="hint">この実行の中でメソッド呼び出しの記録はありません。</p>`; return; }
  const self = f.method.cname;
  const cols = [self];
  const colOf = owner => {
    const o = (owner || "?").replace(/\//g, ".");
    if (o === self) return 0;
    let i = cols.indexOf(o);
    if (i < 0) { if (cols.length >= 7) { i = cols.indexOf("…"); if (i < 0) { cols.push("…"); i = cols.length - 1; } } else { cols.push(o); i = cols.length - 1; } }
    return i;
  };
  const traced = new Set([0]);
  const rows = calls.map(c => { const col = colOf(c.owner); if (c.frame != null) traced.add(col); return { ...c, col }; });
  const CW = 190, X0 = 70, TOP = 52, RH = 46;
  const W = X0 + cols.length * CW + 40;
  const H = TOP + rows.length * RH + 24;
  const cx = i => X0 + i * CW + CW / 2 - 40;
  const t = (x, y, str, cls = "", anchor = "middle") => `<text x="${x}" y="${y}" text-anchor="${anchor}" class="${cls}">${esc(str)}</text>`;
  const parts = [`<defs><marker id="ah" viewBox="0 0 10 10" refX="9" refY="5" markerUnits="userSpaceOnUse" markerWidth="9" markerHeight="9" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" class="ah"/></marker></defs>`];
  cols.forEach((c, i) => {
    const x = cx(i);
    const name = c === "…" ? "その他" : simple(c);
    const label = name.length > 22 ? name.slice(0, 21) + "…" : name;
    parts.push(`<line x1="${x}" y1="${TOP - 10}" x2="${x}" y2="${H - 6}" class="life${traced.has(i) ? "" : " untraced"}"/>`);
    parts.push(`<rect x="${x - CW / 2 + 12}" y="6" width="${CW - 24}" height="30" rx="4" class="lbox${i === 0 ? " me" : ""}${traced.has(i) ? "" : " untraced"}"><title>${esc(c)}${traced.has(i) ? "" : "（記録対象外）"}</title></rect>`);
    parts.push(t(x, 26, label, "lname"));
  });
  rows.forEach((c, k) => {
    const y = TOP + k * RH + 14;
    const x1 = cx(0), x2 = cx(c.col);
    const args = c.args.map(a => valText(a, 12)).join(", ");
    let lab = `${c.name}(${args})`;
    if (lab.length > 34) lab = lab.slice(0, 33) + "…";
    const link = c.frame != null ? ` data-frame="${c.frame}" class="call linked"` : ` class="call"`;
    const lcode = srcCode(f, c.line);
    parts.push(lcode != null ? `<g><title>${esc(lcode)}</title>${t(12, y + 4, `L${c.line}`, "lno", "start")}</g>` : t(12, y + 4, `L${c.line}`, "lno", "start"));
    if (c.col === 0) {  // 自分自身のクラスへの呼び出し
      parts.push(`<g${link}><title>${esc(c.name)}（seqnum ${c.seq}）${c.frame != null ? "：クリックで開く" : ""}</title>
        <path d="M${x1},${y} h36 v16 h-34" class="arrow" marker-end="url(#ah)"/>${t(x1 + 44, y + 4, lab, "clab", "start")}</g>`);
      if (c.ret) parts.push(t(x1 + 44, y + 22, `→ ${valText(c.ret)}`, "rlab", "start"));
    } else {
      const mid = (x1 + x2) / 2;
      parts.push(`<g${link}><title>${esc(c.owner)}.${esc(c.name)}（seqnum ${c.seq}）${c.frame != null ? "：クリックで開く" : "：記録対象外"}</title>
        <line x1="${x1}" y1="${y}" x2="${x2 - 2}" y2="${y}" class="arrow" marker-end="url(#ah)"/>
        <rect x="${Math.min(x1, x2)}" y="${y - 16}" width="${Math.abs(x2 - x1)}" height="20" class="hit"/>${t(mid, y - 5, lab, "clab")}</g>`);
      if (c.returned) {
        parts.push(`<line x1="${x2}" y1="${y + 18}" x2="${x1 + 2}" y2="${y + 18}" class="ret" marker-end="url(#ah)"/>`);
        if (c.ret) parts.push(t(mid, y + 14, valText(c.ret), "rlab"));
      }
    }
  });
  const more = f.calls.length > MAXC ? `<p class="hint">ほか ${num(f.calls.length - MAXC)} 件の呼び出しは省略しました。</p>` : "";
  const orph = f.orphans.length ? `<p class="hint">呼び出し元の CALL が残っていない実行：${f.orphans.map(o => `<button class="lnk" data-frame="${o.frame}">${esc(methodName(o.owner, o.name))}</button>`).join("、")}</p>` : "";
  box.innerHTML = `<p class="hint">実線の矢印が呼び出し、破線が戻り値です。色の付いた矢印は記録のあるメソッドで、クリックするとその実行を開きます。点線のクラスは記録対象外です。</p>
    <div class="scroll"><svg class="seq" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="呼び出しのシーケンス図">${parts.join("")}</svg></div>${more}${orph}`;
}




// ---- ソースコード ----
const JAVA_KW = new Set(("abstract assert boolean break byte case catch char class const continue default do double else enum extends " +
  "final finally float for goto if implements import instanceof int interface long native new package private protected public " +
  "return short static strictfp super switch synchronized this throw throws transient try void volatile while true false null var").split(" "));
// 1行ずつの簡単な色分け。複数行のコメントは state で引き継ぐ
function hlLine(text, st = { inComment: false }) {
  let out = "", i = 0;
  const n = text.length;
  while (i < n) {
    if (st.inComment) {
      const j = text.indexOf("*/", i);
      const end = j < 0 ? n : j + 2;
      out += `<span class="j-cm">${esc(text.slice(i, end))}</span>`;
      if (j >= 0) st.inComment = false;
      i = end; continue;
    }
    const c = text[i];
    if (text.startsWith("//", i)) { out += `<span class="j-cm">${esc(text.slice(i))}</span>`; break; }
    if (text.startsWith("/*", i)) { st.inComment = true; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && text[j] !== c) j += text[j] === "\\" ? 2 : 1;
      out += `<span class="j-st">${esc(text.slice(i, j + 1))}</span>`; i = j + 1; continue;
    }
    if (/[A-Za-z_$@]/.test(c)) {
      let j = i + 1;
      while (j < n && /[\w$]/.test(text[j])) j++;
      const w = text.slice(i, j);
      out += c === "@" ? `<span class="j-an">${esc(w)}</span>` : JAVA_KW.has(w) ? `<span class="j-kw">${w}</span>` : esc(w);
      i = j; continue;
    }
    if (/\d/.test(c)) {
      let j = i + 1;
      while (j < n && /[\w.]/.test(text[j])) j++;
      out += `<span class="j-nm">${esc(text.slice(i, j))}</span>`; i = j; continue;
    }
    out += esc(c); i++;
  }
  return out;
}
const hlLines = lines => { const st = { inComment: false }; return lines.map(l => hlLine(l, st)); };
function srcCode(f, line) {
  const s = f && f.src;
  if (!s || line < s.start || line > s.end) return null;
  return s.lines[line - s.start].trim();
}
// クラス名からソースのキー（内部クラスは外側のファイル）。ソースが対応していなければ null
function srcKeyOf(cname) {
  const keys = SUMMARY.sources ? new Set(SUMMARY.sources.matched.map(m => m.file)) : null;
  if (!keys) return null;
  const k = cname.split("$")[0].replace(/\./g, "/");
  return keys.has(k) ? k : null;
}

// 実行画面のソース：実行された行・行ごとの実行回数・行末の値と、1記録ずつ進める再生
function renderFrameSource(box, f, focusSeq) {
  const S = f.src, own = f.own;
  if (!own.length) { box.innerHTML = `<p class="hint">この実行には記録がありません。</p>`; return; }
  const html = hlLines(S.lines);
  const codeSet = new Set(S.code);
  // 行ごとの実行回数（同じ行が続く記録をひとまとまりで1回と数える）
  const visits = {};
  own.forEach((r, k) => { if (k === 0 || own[k - 1][1] !== r[1]) visits[r[1]] = (visits[r[1]] || 0) + 1; });
  const varsByLine = {};
  f.vars.forEach(o => (varsByLine[o.line] ||= []).push(o));
  const callsByLine = {};
  f.calls.forEach(c => (callsByLine[c.line] ||= []).push(c));
  const idxOf = seq => { let lo = 0, hi = own.length - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (own[m][0] < seq) lo = m + 1; else hi = m; } return lo; };
  const P = { k: focusSeq != null ? idxOf(focusSeq) : own.length - 1 };

  box.innerHTML = `
    <div class="player" tabindex="0" aria-label="再生（←→キーで1記録ずつ、Shift+←→で1行ずつ）">
      <button class="btn" data-go="first" title="最初の記録">|◀</button>
      <button class="btn" data-go="pline" title="前の行へ">◀◀</button>
      <button class="btn" data-go="prev" title="1つ前の記録（←）">◀</button>
      <input type="range" min="0" max="${own.length - 1}" aria-label="記録の位置">
      <button class="btn" data-go="next" title="1つ後の記録（→）">▶</button>
      <button class="btn" data-go="nline" title="次の行へ">▶▶</button>
      <button class="btn" data-go="last" title="最後の記録">▶|</button>
      <span class="pos"></span>
    </div>
    <div class="src-split">
      <div class="src-code" role="list">${S.lines.map((_, i) => {
        const ln = S.start + i;
        return `<div class="sl${codeSet.has(ln) ? "" : " nc"}${visits[ln] ? " ex" : ""}" data-ln="${ln}" role="listitem">
          <span class="vc">${visits[ln] ? "×" + visits[ln] : ""}</span><span class="ln">${ln}</span><span class="pt"></span>
          <code>${html[i] || " "}</code><span class="iv"></span></div>`;
      }).join("")}</div>
      <aside class="src-state"><h4>この時点の変数</h4><div class="vars-now"></div><h4>この記録</h4><div class="rec-now"></div></aside>
    </div>
    <p class="hint">色の付いた行がこの実行で実行された行、左の「×n」はその行を実行した回数です。行の右端にはその時点までに書き込まれた値と、呼び出しの戻り値を出しています。
      行をクリックすると、その行を次に実行した位置へ移ります。変数の流れで印や履歴を選んでも、ここの位置が動きます。</p>`;

  const keys = [], meta = {};
  for (const o of f.vars) if (!(o.key in meta)) { meta[o.key] = o; keys.push(o.key); }
  const slider = $("input[type=range]", box);
  const draw = (scroll = true) => {
    const [seq, line, ev] = own[P.k];
    const prevSeq = P.k > 0 ? own[P.k - 1][0] : -Infinity;
    slider.value = P.k;
    $(".pos", box).innerHTML = `記録 ${P.k + 1} / ${own.length}・seqnum <button class="lnk mono" data-seq="${seq}">${seq}</button>・L${line}・<span class="ev cat-${catOf(ev)}">${esc(ev)}</span>`;
    for (const el of box.querySelectorAll(".sl.cur, .sl.done")) el.classList.remove("cur", "done");
    const doneLines = new Set(own.slice(0, P.k + 1).map(r => r[1]));
    for (const el of box.querySelectorAll(".sl.ex")) if (doneLines.has(+el.dataset.ln)) el.classList.add("done");
    const cur = box.querySelector(`.sl[data-ln="${line}"]`);
    if (cur) { cur.classList.add("cur"); if (scroll) cur.scrollIntoView({ block: "nearest" }); }
    // 行末の値：その時点までの書き込み（変数ごとに最後のもの）と、呼び出しの戻り値
    for (const el of box.querySelectorAll(".sl .iv")) {
      const ln = +el.parentElement.dataset.ln;
      const items = [];
      const last = {};
      for (const o of varsByLine[ln] || []) if (o.seq <= seq && o.op !== "read") { last[o.key] = last[o.key] || { n: 0 }; last[o.key].o = o; last[o.key].n++; }
      for (const k in last) {
        const { o, n } = last[k];
        items.push(`<span class="ivv${o.seq > prevSeq ? " fresh" : ""}" title="${esc(o.label)} = ${esc(valText(o.value, 200))}${n > 1 ? `（この行で ${n} 回書き込み、最後の値）` : ""}">${esc(o.label)} = ${valShort(o.value, 18)}${n > 1 ? `<span class="pkg">×${n}</span>` : ""}</span>`);
      }
      for (const c of callsByLine[ln] || []) {
        if (c.seq > seq || !c.returned || c.ret == null) continue;
        const nm = `${c.name}()`;
        items.push(`<span class="ivc">${c.frame != null ? `<button class="lnk" data-frame="${c.frame}">${esc(nm)}</button>` : esc(nm)} → ${valShort(c.ret, 16)}</span>`);
      }
      el.innerHTML = items.slice(0, 4).join("") + (items.length > 4 ? `<span class="pkg">ほか${items.length - 4}</span>` : "");
    }
    // この時点の変数
    const rows = keys.map(k => {
      let o = null;
      for (const x of f.vars) { if (x.seq > seq) break; if (x.key === k && (x.op !== "read" || !o)) o = x; else if (x.key === k && o.op === "read") o = x; }
      if (!o) return "";
      const fresh = o.seq > prevSeq && o.seq <= seq;
      return `<div class="vn-row${fresh ? " fresh" : ""}${/^local#\d+$/.test(meta[k].label) ? " synth" : ""}"><span class="mono">${esc(meta[k].label)}</span>${valShort(o.value, 26)}</div>`;
    }).join("");
    $(".vars-now", box).innerHTML = rows || `<p class="hint">まだ値の分かる変数はありません。</p>`;
    // この記録の内容
    const vo = f.vars.find(o => o.seq === seq);
    const co = f.calls.find(c => c.seq === seq);
    const code = srcCode(f, line);
    $(".rec-now", box).innerHTML = `${code != null ? `<div class="code1 small"><code>${hlLine(code)}</code></div>` : ""}
      <p><span class="ev cat-${catOf(ev)}">${esc(ev)}</span>
      ${vo ? `：${esc(vo.label)} を${OP_LABEL[vo.op]} ${valShort(vo.value, 30)}${vo.to ? ` → ${esc(flowDest(vo))}` : ""}` : ""}
      ${co ? `：${co.frame != null ? `<button class="lnk" data-frame="${co.frame}">${esc(co.name)}()</button> を呼ぶ（中に入る）` : `${esc(co.name)}() を呼ぶ（記録対象外）`}` : ""}</p>`;
  };
  const go = to => { P.k = Math.max(0, Math.min(own.length - 1, to)); draw(); };
  const nextLine = dir => {
    let k = P.k; const ln = own[k][1];
    while (k + dir >= 0 && k + dir < own.length && own[k + dir][1] === ln) k += dir;
    k += dir;
    if (dir < 0) { const l2 = own[Math.max(k, 0)]?.[1]; while (k - 1 >= 0 && own[k - 1][1] === l2) k--; }
    go(k);
  };
  for (const b of box.querySelectorAll("[data-go]")) b.addEventListener("click", () => {
    const g = b.dataset.go;
    if (g === "first") go(0); else if (g === "last") go(own.length - 1);
    else if (g === "prev") go(P.k - 1); else if (g === "next") go(P.k + 1);
    else if (g === "pline") nextLine(-1); else nextLine(1);
  });
  slider.addEventListener("input", () => go(+slider.value));
  $(".player", box).addEventListener("keydown", e => {
    if (e.key === "ArrowRight") { e.shiftKey ? nextLine(1) : go(P.k + 1); e.preventDefault(); }
    if (e.key === "ArrowLeft") { e.shiftKey ? nextLine(-1) : go(P.k - 1); e.preventDefault(); }
  });
  $(".src-code", box).addEventListener("click", e => {
    if (e.target.closest("button")) return;
    const el = e.target.closest(".sl.ex");
    if (!el) return;
    const ln = +el.dataset.ln;
    let k = own.findIndex((r, i) => i > P.k && r[1] === ln && (i === 0 || own[i - 1][1] !== ln));
    if (k < 0) k = own.findIndex(r => r[1] === ln);
    go(k);
  });
  state.playerGoto = seq => { if (state.frame === f) go(idxOf(seq)); };
  draw(focusSeq != null);
}

// ファイル全体のソース：行ごとに記録の保存状況（全部残っている・一部消えた・全部消えた）を色で示す
async function openSource(file, line = null) {
  showTab("browse");
  const d = await api("source", { file });
  const html = hlLines(d.lines);
  const codeSet = new Set(d.code);
  const cls = st => !st ? "" : st.record === 0 ? " lost" : st.record < st.freq ? " part" : " kept";
  const reduced = Object.values(d.stats).some(st => st.record < st.freq);
  $("#detail").innerHTML = `
    <h2 class="mono">${esc(d.path)}</h2>
    <p class="sub">一致率 ${pct(d.rate, 1)}（トレースで実行された行がコードの行に当たっている割合）${d.rate < 0.95 ? `<span class="sev warning">　トレースと違う版のソースの可能性があります</span>` : ""}</p>
    <div class="src-legend">
      <span><i class="kept"></i>記録が全部残っている行</span>${reduced ? `<span><i class="part"></i>一部が削減で消えた行</span><span><i class="lost"></i>イベント種類まるごと消えたものがある行</span>` : ""}
      <span><i></i>記録の無い行</span>
    </div>
    <div class="src-file">
      <nav class="src-outline" aria-label="メソッド">${d.methods.map(m => `<button class="lnk mono" data-jump="${m.first}" title="${esc(m.cname)}.${esc(m.mname)}${esc(m.mdesc)}">${esc(m.mname)}</button>
        <span class="pkg">${m.frames ? `<button class="lnk" data-method="${m.id}">${m.frames} 回</button>` : "0 回"}</span>`).join("")}</nav>
      <div class="src-code full">${d.lines.map((_, i) => {
        const ln = i + 1, st = d.stats[ln];
        return `<div class="sl${codeSet.has(ln) ? "" : " nc"}${cls(st)}" data-ln="${ln}"${st ? ` title="${st.types} 種類・記録 ${num(st.record)} / ${num(st.freq)}${st.lost ? `・まるごと消えた種類 ${st.lost}` : ""}"` : ""}>
          <span class="vc">${st ? (st.record < st.freq ? `${num(st.record)}/${num(st.freq)}` : num(st.record)) : ""}</span><span class="ln">${ln}</span><span class="pt"></span><code>${html[i] || " "}</code></div>`;
      }).join("")}</div>
    </div>
    <div class="src-line-panel" hidden></div>`;
  const panel = $(".src-line-panel");
  const showLine = async ln => {
    const r = await api("srcline", { file, line: ln });
    for (const el of document.querySelectorAll(".src-file .sl.cur")) el.classList.remove("cur");
    document.querySelector(`.src-file .sl[data-ln="${ln}"]`)?.classList.add("cur");
    panel.hidden = false;
    panel.innerHTML = `<button class="btn close" aria-label="閉じる">×</button>
      <div class="code1"><span class="ln">${ln}</span><code>${hlLine(r.code || "")}</code></div>
      ${r.types.length ? `<h4>この行のイベント種類</h4><ul>${r.types.map(t => `<li><button class="lnk ev cat-${catOf(t.event)}" data-et="${t.id}">${esc(t.event)}</button>
        <span class="pkg">${esc(attrText(t.event, t.attr))}　記録 ${num(t.record)} / ${num(t.freq)}</span></li>`).join("")}</ul>
      <h4>この行を実行したメソッドの実行</h4>${r.frames.length ? `<ul>${r.frames.map(x => `<li><button class="lnk" data-vnode="${x.frame}:${x.seq}">${esc(simple(x.cname))}.${esc(x.mname)}</button> <span class="pkg">seqnum ${x.seq}</span></li>`).join("")}</ul>` : `<p class="hint">記録が残っていません。</p>`}`
      : `<p class="hint">この行の記録はありません。</p>`}`;
    $(".close", panel).addEventListener("click", () => { panel.hidden = true; });
  };
  $(".src-file .src-code").addEventListener("click", e => { const el = e.target.closest(".sl"); if (el && !e.target.closest("button")) showLine(+el.dataset.ln); });
  for (const b of document.querySelectorAll(".src-outline [data-jump]")) b.addEventListener("click", () => {
    document.querySelector(`.src-file .sl[data-ln="${b.dataset.jump}"]`)?.scrollIntoView({ block: "center" });
  });
  for (const b of document.querySelectorAll(".src-outline [data-method]")) b.addEventListener("click", () => openMethod(+b.dataset.method));
  if (line) { document.querySelector(`.src-file .sl[data-ln="${line}"]`)?.scrollIntoView({ block: "center" }); showLine(line); }
}

// ---- メソッドをまたいだ値の追跡 ----
// 上流（その値の出どころ）を左に、選んだ変数を中央に、下流（渡っていった先）を右へ並べた流れ図
async function openValueFlow(fid, seq) {
  showTab("browse");
  state.vflowBack = [fid, seq];
  const d = await api("valueflow", { frame: fid, seq });
  const N = d.nodes, root = N[d.root];
  const nodeTitle = n => n.type === "var" ? `${simple(n.method.cname)}.${n.method.mname}` : n.label;
  const nodeVal = n => n.type === "var" ? `${n.label} = ${valText(n.value, 22)}` : (n.value ? valText(n.value, 26) : "");
  const nodeMeta = n => n.type === "var"
    ? `seqnum ${n.seq}・L${n.line}・${{ init: "定義", write: "書き込み", inc: "増減", read: "読み" }[n.op]}${n.reads ? `・読み ${n.reads} 回` : ""}`
    : n.note;
  // 配置：上流の鎖は左から根の行に並べ、下流は根を起点にした木（最初に見つかった辺）で右へ広げる
  const kids = {}, treeParent = {}, extra = [];
  for (const e of d.edges) {
    if (treeParent[e.to] === undefined && e.to !== d.root) { treeParent[e.to] = e.from; (kids[e.from] ||= []).push(e); }
    else extra.push(e);
  }
  const pos = {};
  let row = 0;
  const place = (id, col) => {
    pos[id] = { col, row };
    const cs = kids[id] || [];
    cs.forEach((e, k) => { if (k > 0) row++; place(e.to, col + 1); });
  };
  const U = d.up.length;
  place(d.root, U);
  const rootRow = pos[d.root].row;
  d.up.forEach((u, k) => { pos[u.node] = { col: k, row: rootRow }; });
  const NW = 232, NH = 62, CG = 146, RG = 22, PAD = 16;
  const cols = Math.max(...Object.values(pos).map(p => p.col)) + 1;
  const rows = Math.max(...Object.values(pos).map(p => p.row)) + 1;
  const W = PAD * 2 + cols * NW + (cols - 1) * CG, H = PAD * 2 + rows * NH + (rows - 1) * RG;
  const xy = id => ({ x: PAD + pos[id].col * (NW + CG), y: PAD + pos[id].row * (NH + RG) });
  const clip = (t, n) => t.length > n ? t.slice(0, n - 1) + "…" : t;
  // 表示幅（px）で切る：全角はおよそ11px、半角はおよそ6.6px
  const clipPx = (t, px, ascii = 7.3) => {
    let w = 0, out = "";
    for (const ch of t) { w += ch.charCodeAt(0) > 255 ? 12 : ascii; if (w > px) return out.slice(0, -1) + "…"; out += ch; }
    return out;
  };
  const parts = [`<defs><marker id="vah" viewBox="0 0 10 10" refX="9" refY="5" markerUnits="userSpaceOnUse" markerWidth="9" markerHeight="9" orient="auto"><path d="M0,0 L10,5 L0,10 z" class="ah"/></marker></defs>`];
  const edge = (a, b, label, kind, dashed) => {
    const p = xy(a), q = xy(b);
    const x1 = p.x + NW, y1 = p.y + NH / 2, x2 = q.x - 2, y2 = q.y + NH / 2;
    const mx = (x1 + x2) / 2;
    parts.push(`<path d="M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}" class="ve ${kind}${dashed ? " extra" : ""}" marker-end="url(#vah)"/>`);
    const short = label.replace(/ \S+\(\) へ$/, "");  // 呼び出し先の名前はノードに出るので省く
    // ラベルは矢印の先端の手前（水平になる部分）に右寄せで置き、曲線との重なりを避ける
    parts.push(`<text x="${x2 - 8}" y="${y2 - 6}" text-anchor="end" class="vel"><title>${esc(label)}</title>${esc(clipPx(short, CG - 22, 6.2))}</text>`);
  };
  d.up.forEach(u => edge(u.node, u.to, u.label, u.kind));
  for (const id in kids) for (const e of kids[id]) edge(e.from, e.to, e.label, e.kind);
  for (const e of extra) if (pos[e.from] && pos[e.to]) edge(e.from, e.to, e.label, e.kind, true);
  for (const id in pos) {
    const n = N[id], { x, y } = xy(id);
    const link = n.type === "var" ? `${n.frame}:${n.seq}` : n.frame != null ? `${n.frame}:${n.seq ?? ""}` : null;
    const cls = `vn ${n.type}${id === d.root ? " root" : ""}${n.type === "var" ? " " + KIND_CLASS[n.kind] : ""}${link ? " link" : ""}`;
    parts.push(`<g class="${cls}"${link ? ` data-vnode="${link}" tabindex="0"` : ""}>
      <title>${esc(nodeTitle(n))}\n${esc(nodeVal(n))}\n${esc(nodeMeta(n))}${n.code ? "\n" + esc(n.code) : ""}${link ? "\nクリックでこの実行を開く" : ""}</title>
      <rect x="${x}" y="${y}" width="${NW}" height="${NH}" rx="6"/>
      ${n.type === "var" ? `<rect x="${x}" y="${y}" width="5" height="${NH}" rx="2" class="kbar"/>` : ""}
      <text x="${x + 12}" y="${y + 18}" class="vt">${n.type === "var"
        ? `${esc(clipPx(n.method.mname, NW - 24))}<tspan class="vc"> ${esc(clipPx(simple(n.method.cname), Math.max(NW - 34 - n.method.mname.length * 7.3, 0)))}</tspan>`
        : esc(clipPx(nodeTitle(n), NW - 24))}</text>
      <text x="${x + 12}" y="${y + 36}" class="vv">${esc(clipPx(nodeVal(n), NW - 20))}</text>
      <text x="${x + 12}" y="${y + 53}" class="vm">${esc(clipPx(nodeMeta(n), NW - 20))}</text></g>`);
  }
  // 同じ内容の文章版（読み上げ・コピー用、図で省略した文字も全部出す）
  const line = (a, lab, b, code) => `<li><span class="mono">${esc(nodeTitle(N[a]))}</span> ${N[a].type === "var" ? `<b>${esc(N[a].label)}</b>` : ""}
    <span class="pkg">─ ${esc(lab)} →</span> <span class="mono">${esc(nodeTitle(N[b]))}</span> ${N[b].type === "var" ? `<b>${esc(N[b].label)}</b>` : `<span class="pkg">${esc(N[b].note)}</span>`}
    ${code ? `<div class="code1 small"><code>${hlLine(code)}</code></div>` : ""}</li>`;
  $("#detail").innerHTML = `
    <p class="back"><button class="btn" data-frame="${fid}">← ${esc(simple(root.method.cname))}.${esc(root.method.mname)} に戻る</button></p>
    <h2>値の追跡：${esc(root.label)} <span class="pkg">= ${esc(valText(root.value, 40))}</span></h2>
    <p class="sub">${esc(root.method.cname)}.${esc(root.method.mname)}　seqnum ${root.seq}・L${root.line}</p>
    ${root.code ? `<div class="code1"><span class="ln">${root.line}</span><code>${hlLine(root.code)}</code></div>` : ""}
    <p class="hint">左がこの値の出どころ、右が渡っていった先です。引数・レシーバとしての受け渡し、戻り値、変数への代入、フィールドを経由した読み取りをたどります。
      値の受け渡しは同じ行で同じ値が続くことからの推定です。ノードをクリックするとその実行を開きます（そこから「値の追跡に戻る」で戻れます）。</p>
    <div class="vflow-svg"><svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="値の流れ図（文章版は下）">${parts.join("")}</svg></div>
    ${d.truncated ? `<p class="hint">たどった先が多いため、${Object.keys(N).length} ノードで打ち切りました。</p>` : ""}
    <h3>出どころ</h3>
    ${d.up.length ? `<ol class="vflow-list">${d.up.map(u => line(u.node, u.label, u.to, u.code)).join("")}</ol>` : `<p class="hint">この値より前の出どころは記録から分かりませんでした。</p>`}
    <h3>渡っていった先</h3>
    ${d.edges.length ? `<ul class="vflow-list">${d.edges.map(e => line(e.from, e.label, e.to, e.code)).join("")}</ul>` : `<p class="hint">この値を他へ渡した記録はありません。</p>`}`;
  for (const g of document.querySelectorAll(".vn.link")) g.addEventListener("keydown", e => { if (e.key === "Enter") g.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
}

// ---- 変数の流れ（レーン表示）----
// 横軸は seqnum。1変数1行で、書き込みから次の書き込みまでを「その値を持っていた期間」の帯で描き、
// 読み取りを帯の上の小さな印で示す。下に変数ごとの履歴（いつ・どの行で・何をしたか）を並べる。
const KIND_LABEL = { this: "this", param: "引数", local: "ローカル", field: "フィールド", static: "static" };
const KIND_CLASS = { this: "k-param", param: "k-param", local: "k-local", field: "k-field", static: "k-field" };
const OP_LABEL = { init: "定義", write: "書き込み", inc: "増減", read: "読み" };
const sameVal = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function flowVars(f) {
  const vars = [], byKey = {};
  f.vars.forEach((o, i) => {
    let v = byKey[o.key];
    if (!v) { v = byKey[o.key] = { key: o.key, label: o.label, kind: o.kind, ops: [] }; vars.push(v); }
    v.ops.push({ ...o, i });
  });
  for (const v of vars) {
    v.synthetic = /^local#\d+$/.test(v.label);
    const declared = v.ops.find(o => o.vtype)?.vtype;
    const actual = v.ops.find(o => o.value && o.value.k === "obj")?.value.type;
    v.type = declared ? simple(declared) : actual ? simple(actual) : "";
    v.writes = v.ops.filter(o => o.op !== "read").length;
    v.reads = v.ops.length - v.writes;
    // 値を持っていた期間：書き込み（定義）ごとに区切る。書き込みが記録に無い変数は最初の読み取りから
    v.spans = [];
    let cur = null;
    for (const o of v.ops) {
      if (o.op !== "read" || !cur) {
        if (cur) cur.end = o.seq;
        cur = { start: o.seq, end: o.seq, value: o.value, from: o, known: o.op !== "read" };
        v.spans.push(cur);
      } else {
        cur.end = o.seq;
        if (!cur.known && !sameVal(cur.value, o.value)) { cur = { start: o.seq, end: o.seq, value: o.value, from: o, known: false }; v.spans.push(cur); }
      }
    }
  }
  return vars;
}

function flowDest(o) {
  const t = o.to;
  if (!t) return "";
  if (t.ret) return "戻り値として返す";
  if (t.var) return `${t.var} へ代入`;
  const name = `${simple((t.owner || "").replace(/\//g, "."))}.${t.call}()`;
  return t.receiver ? `${name} を呼ぶ` : `${name} の引数${t.arg}`;
}
function flowSrc(o) {
  const s = o.from;
  if (!s) return "";
  if (s.caller) return "呼び出し元から";
  if (s.const) return "定数から";
  if ("new" in s) return `new ${simple(s.new || "")} で作成`;
  if (s.var) return `${s.var} から`;
  return `${simple((s.owner || "").replace(/\//g, "."))}.${s.call}() の戻り値`;
}
function flowLink(x) {
  const t = x && (x.to || x.from);
  return t && t.frame != null ? `<button class="lnk" data-frame="${t.frame}">呼び出し先を開く</button>` : "";
}

function renderFlow(box, f, flow) {
  const vars = flowVars(f);
  if (!vars.length) { box.innerHTML = `<p class="hint">この実行には変数やフィールドの記録がありません。</p>`; return; }
  // 横軸：seqnum そのまま、または「この実行自身の記録の何件目か」（呼び出し先の実行の間を詰める）
  const own = f.own.map(r => r[0]);
  const rank = seq => { let lo = 0, hi = own.length - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (own[m] < seq) lo = m + 1; else hi = m; } return lo; };
  const W = Math.max(box.clientWidth || 900, 560);
  const LW = Math.min(190, W * 0.28), X0 = LW + 14, X1 = W - 18, RH = 36, TOP = 44;
  const span = flow.compact ? Math.max(own.length - 1, 1) : Math.max(f.end - f.start, 1);
  const xOf = seq => X0 + (X1 - X0) * (flow.compact ? rank(seq) : seq - f.start) / span;
  const H = TOP + vars.length * RH + 10;
  const parts = [];
  // 行番号の目盛り（行が変わる所。重なる所は省く）
  let lastLine = null, lastX = -99;
  for (const [seq, line] of f.own) {
    if (line === lastLine) continue;
    lastLine = line;
    const x = xOf(seq);
    parts.push(`<line x1="${x}" y1="${TOP - 8}" x2="${x}" y2="${TOP - 3}" class="tick"/>`);
    if (x - lastX >= 38) { parts.push(`<text x="${x}" y="${TOP - 13}" class="tlab">L${line}</text>`); lastX = x; }
  }
  parts.push(`<line x1="${X0}" y1="${TOP - 3}" x2="${X1}" y2="${TOP - 3}" class="axis"/>`);
  // 記録のある呼び出し先の実行（詰めた表示では線、seqnum そのままなら幅のある帯）
  for (const c of f.calls) {
    if (c.frame == null) continue;
    const x = xOf(c.seq), x2 = flow.compact ? x : xOf(c.end ?? c.seq);
    const name = esc(`${simple((c.owner || "").replace(/\//g, "."))}.${c.name}()`);
    parts.push(flow.compact
      ? `<line x1="${x}" y1="${TOP - 3}" x2="${x}" y2="${H - 6}" class="callmark" data-frame="${c.frame}"><title>${name}（seqnum ${c.seq}）：クリックで開く</title></line>`
      : `<rect x="${x}" y="${TOP - 3}" width="${Math.max(x2 - x, 1)}" height="${H - TOP - 3}" class="callband" data-frame="${c.frame}"><title>${name}（seqnum ${c.seq}〜${c.end}）：クリックで開く</title></rect>`);
  }
  vars.forEach((v, r) => {
    const y = TOP + r * RH + RH / 2;
    const kc = KIND_CLASS[v.kind];
    parts.push(`<g class="lane ${kc}${v.synthetic ? " synth" : ""}">`);
    const lab = v.label.length > 22 ? v.label.slice(0, 21) + "…" : v.label;
    parts.push(`<text x="${LW}" y="${y + 8}" class="vlab" text-anchor="end"><title>${esc(v.label)}（${KIND_LABEL[v.kind]}）</title>${esc(lab)}</text>`);
    const yb = y + 4;  // 帯の中心。値のラベルは帯の上に置く
    parts.push(`<line x1="${X0}" y1="${yb}" x2="${X1}" y2="${yb}" class="guide"/>`);
    // 値を持っていた期間の帯と、その値（次の帯のラベルと重なるときは短くするか省く）
    v.spans.forEach((sp, k) => {
      const xa = xOf(sp.start), xb = Math.max(xOf(sp.end), xa + 3);
      parts.push(`<rect x="${xa}" y="${yb - 6}" width="${xb - xa}" height="12" rx="3" class="span${sp.known ? "" : " unknown"}${k % 2 ? " alt" : ""}"/>`);
      const next = v.spans[k + 1] ? xOf(v.spans[k + 1].start) : X1 + 40;
      const room = next - xa - 6;
      for (const max of [24, 12, 5]) {
        const txt = valText(sp.value, max);
        if (txt.length * 6.4 <= room) { parts.push(`<text x="${xa - 3}" y="${yb - 9}" class="sval">${esc(txt)}</text>`); break; }
      }
    });
    // 個々の操作の印
    for (const o of v.ops) {
      const x = xOf(o.seq), y = yb;
      const tip = esc(`${srcCode(f, o.line) != null ? srcCode(f, o.line) + "\n" : ""}seqnum ${o.seq}・L${o.line}：${v.label} を${OP_LABEL[o.op]}${o.op === "read" ? "" : " = " + valText(o.value, 30)}${o.from ? "（" + flowSrc(o) + "）" : ""}${o.to ? " → " + flowDest(o) : ""}`);
      const sel = flow.sel === o.i ? " sel" : "";
      const m = o.op === "read"
        ? `<circle cx="${x}" cy="${y}" r="3.2" class="mk rd${o.to ? " out" : ""}${sel}"/>`
        : o.op === "inc"
          ? `<path d="M${x - 5},${y + 6} L${x},${y - 6} L${x + 5},${y + 6} z" class="mk wr${sel}"/>`
          : o.op === "init"
            ? `<circle cx="${x}" cy="${y}" r="5.5" class="mk wr${sel}"/>`
            : `<rect x="${x - 4.5}" y="${y - 7.5}" width="9" height="15" rx="1.5" class="mk wr${sel}"/>`;
      parts.push(`<g class="hit" data-i="${o.i}" data-tip="${tip}">${m}<rect x="${x - 6}" y="${y - 11}" width="12" height="22" class="hitbox"/></g>`);
    }
    parts.push(`</g>`);
  });
  const axisNote = flow.compact
    ? "横軸はこの実行自身の記録の順番です（呼び出し先の実行は縦線1本に詰めています。線をクリックすると開きます）。"
    : `横軸は seqnum（${f.start}〜${f.end}）です。薄い帯は呼び出し先の実行中の期間です。`;
  box.innerHTML = `
    <div class="flow-legend">
      <span><svg width="14" height="14"><circle cx="7" cy="7" r="5" class="mk wr"/></svg>定義（引数・this）</span>
      <span><svg width="12" height="16"><rect x="2" y="1" width="8" height="14" rx="1.5" class="mk wr"/></svg>書き込み</span>
      <span><svg width="12" height="14"><path d="M1,13 L6,1 L11,13 z" class="mk wr"/></svg>増減（i++ など）</span>
      <span><svg width="12" height="12"><circle cx="6" cy="6" r="3.2" class="mk rd"/></svg>読み</span>
      <span><svg width="12" height="12"><circle cx="6" cy="6" r="3.2" class="mk rd out"/></svg>読んで他へ渡した</span>
      <span><svg width="22" height="12"><rect x="1" y="1" width="20" height="10" rx="3" class="span"/></svg>その値を持っていた期間</span>
    </div>
    <div class="flow-svg"><svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="変数ごとの値の変化（数値は下の履歴）">${parts.join("")}</svg><div class="tip" hidden></div></div>
    <p class="hint">${axisNote}印にマウスを乗せると内容が、クリックすると下の履歴の該当箇所が出ます。点線の帯は、書き込みが記録に無く読み取りから分かった値です。名前の無い変数（local#N）は for-each などでコンパイラが作った変数です。</p>
    <div class="flow-detail"></div>
    <div class="flow-hist">${vars.map(v => histHTML(v, flow)).join("")}</div>`;

  const svgBox = $(".flow-svg", box), tip = $(".tip", svgBox);
  svgBox.addEventListener("mouseover", e => {
    const g = e.target.closest(".hit");
    if (!g) { tip.hidden = true; return; }
    const r = g.getBoundingClientRect(), br = svgBox.getBoundingClientRect();
    tip.textContent = g.dataset.tip; tip.hidden = false;
    tip.style.left = Math.min(Math.max(r.left + r.width / 2 - br.left, 160), br.width - 160) + "px";
    tip.style.top = (r.top - br.top - 4) + "px";
  });
  svgBox.addEventListener("mouseleave", () => tip.hidden = true);
  const select = i => { flow.sel = i; renderFlow(box, f, flow); showDetail(box, f, i); };
  svgBox.addEventListener("click", e => { const g = e.target.closest(".hit"); if (g) select(+g.dataset.i); });
  for (const c of box.querySelectorAll(".chip[data-i]")) c.addEventListener("click", e => { if (!e.target.closest("button")) select(+c.dataset.i); });
  for (const b of box.querySelectorAll(".more-chips")) b.addEventListener("click", () => { flow.all = { ...(flow.all || {}), [b.dataset.key]: true }; renderFlow(box, f, flow); });
  if (flow.sel != null) showDetail(box, f, flow.sel, false);
}

function showDetail(box, f, i, scroll = true) {
  const o = f.vars[i];
  const el = $(".flow-detail", box);
  if (scroll) state.playerGoto?.(o.seq);
  const code = srcCode(f, o.line);
  el.innerHTML = `${code != null ? `<div class="code1"><span class="ln">${o.line}</span><code>${hlLine(code)}</code></div>` : ""}<p><b>${esc(o.label)}</b>　seqnum <button class="lnk mono" data-seq="${o.seq}">${o.seq}</button>・L${o.line}：${OP_LABEL[o.op]}
    ${o.op === "read" ? "" : `= ${valShort(o.value, 60)}`}${o.op === "read" ? `（値 ${valShort(o.value, 60)}）` : ""}
    ${o.from ? `<span class="pkg">${esc(flowSrc(o))}</span>` : ""}${o.to ? ` → <b>${esc(flowDest(o))}</b>` : ""} ${flowLink(o)}
    <button class="btn vf-btn" data-vflow="${f.id}:${o.seq}">この値をメソッドをまたいでたどる</button></p>`;
  const chip = box.querySelector(`.chip[data-i="${i}"]`);
  if (chip) { chip.classList.add("sel"); if (scroll) chip.scrollIntoView({ block: "nearest" }); }
}

// 変数ごとの履歴：{ 名前, 定義 → 読み → 書き換え … } を時間順に並べる。同じ行で続く読み取りはまとめる
function histHTML(v, flow) {
  const groups = [];
  for (const o of v.ops) {
    const g = groups.at(-1);
    if (g && o.op === "read" && g.op === "read" && g.line === o.line && flowDest(o) === flowDest(g)) { g.n++; g.last = o.seq; continue; }
    groups.push({ ...o, n: 1, last: o.seq });
  }
  // 読み取りだけが同じ並びで繰り返す部分（ループ）を1つにまとめる。書き込みは値が分かるよう残す
  const sig = g => g.op === "read" ? `${g.line}|${flowDest(g)}` : null;
  const folded = [];
  for (let i = 0; i < groups.length;) {
    let done = false;
    for (let k = 1; k <= 4 && !done; k++) {
      const pat = groups.slice(i, i + k).map(sig);
      if (pat.length < k || pat.includes(null)) continue;
      let reps = 1;
      while (groups.slice(i + reps * k, i + (reps + 1) * k).map(sig).join("\n") === pat.join("\n")) reps++;
      if (reps >= 3) {
        const body = groups.slice(i, i + k);
        folded.push({ loop: true, body, reps, i: groups[i].i, seq: groups[i].seq, last: groups[i + reps * k - 1].last });
        i += reps * k; done = true;
      }
    }
    if (!done) folded.push(groups[i++]);
  }
  const LIMIT = 40, all = flow.all?.[v.key];
  const shown = all ? folded : folded.slice(0, LIMIT);
  const first = v.ops[0];
  const chips = shown.map(g => {
    if (g.loop) {
      const inner = g.body.map(b => `<span class="cl">L${b.line}</span>読み${b.n > 1 ? `×${b.n}` : ""}${b.to ? `<span class="cf">→ ${esc(flowDest(b))}</span>` : ""}`).join(`<span class="cf">、</span>`);
      return `<span class="chip rd loop${flow.sel === g.i ? " sel" : ""}" data-i="${g.i}" title="seqnum ${g.seq}〜${g.last}">
        <span class="cs">${g.seq}〜${g.last}</span>${inner}<b class="rep">を繰り返し ×${g.reps}</b></span>`;
    }
    const cls = g.op === "read" ? "rd" : "wr";
    const val = g.op === "read" ? "" : ` <span class="cv">${valShort(g.value, 18)}</span>`;
    const extra = g.op !== "read" && g.from ? `<span class="cf">${esc(flowSrc(g))}</span>` : g.to ? `<span class="cf">→ ${esc(flowDest(g))}</span>` : "";
    return `<span class="chip ${cls}${flow.sel === g.i ? " sel" : ""}" data-i="${g.i}" title="seqnum ${g.n > 1 ? `${g.seq}〜${g.last}` : g.seq}${srcCode(state.frame, g.line) != null ? "\n" + esc(srcCode(state.frame, g.line)) : ""}">
      <span class="cs">${g.n > 1 ? `${g.seq}〜${g.last}` : g.seq}</span><span class="cl">L${g.line}</span>${OP_LABEL[g.op]}${g.n > 1 ? `×${g.n}` : ""}${val}${extra}</span>`;
  }).join("");
  return `<div class="hist-row ${KIND_CLASS[v.kind]}${v.synthetic ? " synth" : ""}">
    <div class="hist-head"><button class="lnk vf-lnk" data-vflow="${state.frame?.id}:${first.seq}" title="この変数の値をメソッドをまたいでたどる">たどる</button> <b class="mono">${esc(v.label)}</b> <span class="pkg">${KIND_LABEL[v.kind]}${v.type ? "・" + esc(v.type) : ""}</span>
      <span class="pkg">　${first.op === "read" ? "最初の記録" : "定義"} ${first.seq}（L${first.line}）・書き込み ${v.writes} 回・読み ${v.reads} 回</span></div>
    <div class="chips">${chips}${folded.length > shown.length ? `<button class="btn more-chips" data-key="${esc(v.key)}">ほか ${folded.length - shown.length} 件を表示</button>` : ""}</div>
  </div>`;
}

let flowResizeTimer = null;
window.addEventListener("resize", () => { clearTimeout(flowResizeTimer); flowResizeTimer = setTimeout(() => state.flowRedraw?.(), 200); });

// 変数の変化表：行が時間、列が変数。値が変わったセルを強調し、他のセルにはその時点の値を薄く残す
function renderVars(box, f, showReads) {
  const ops = f.vars;
  if (!ops.length) { box.innerHTML = `<p class="hint">この実行には変数やフィールドの記録がありません。</p>`; return; }
  const cols = [], meta = {};
  for (const o of ops) if (!(o.key in meta)) { meta[o.key] = o; cols.push(o.key); }
  const KIND = { this: "this", param: "引数", local: "ローカル", field: "フィールド", static: "static" };
  const shown = ops.filter(o => showReads || o.op !== "read");
  const MAXR = 2000;
  const cur = {};
  const rows = [];
  let n = 0;
  for (const o of ops) {
    const before = cur[o.key];
    cur[o.key] = o.value;
    if (!showReads && o.op === "read") continue;
    if (++n > MAXR) break;
    const changed = o.op !== "read" && !(before && JSON.stringify(before) === JSON.stringify(o.value));
    const cells = cols.map(k => {
      if (k === o.key) {
        const v = o.op === "inc" ? `<span class="pkg">${o.amount >= 0 ? "+" : ""}${o.amount} →</span> ${valShort(o.value)}` : valShort(o.value);
        const cls = o.op === "read" ? "vr" : changed ? "vw" : "vs";
        return `<td class="${cls}" title="${o.op === "read" ? "読み取り" : changed ? "値が変わった" : "同じ値を書き込み"}">${v}</td>`;
      }
      return `<td class="vk">${k in cur && k !== o.key ? valShort(cur[k]) : ""}</td>`;
    });
    rows.push(`<tr><td class="n"><button class="lnk mono" data-seq="${o.seq}">${o.seq}</button></td><td class="n mono">L${o.line}</td>${cells.join("")}</tr>`);
  }
  box.innerHTML = `<div class="vars-scroll"><table class="vars"><thead><tr><th class="n">seqnum</th><th class="n">行</th>
    ${cols.map(k => `<th title="${esc(meta[k].label)}">${esc(meta[k].label)}<span class="kind">${KIND[meta[k].kind]}</span></th>`).join("")}</tr></thead>
    <tbody>${rows.join("")}</tbody></table></div>
    <p class="hint">${shown.length > MAXR ? `先頭 ${num(MAXR)} 行を表示しています。` : ""}濃いセルは値が変わった書き込み、点線のセルは読み取りです。薄い文字はその時点で分かっている値です。</p>`;
}

// ---- 配列の中身 ----
function arrayModel(o) {
  const ops = o.array.ops;
  const created = ops.find(x => x.op === "new");
  let len = created?.length ?? null;
  for (const x of ops) {
    if (x.op === "length" && x.length != null) len = Math.max(len ?? 0, x.length);
    if (x.idx != null) len = Math.max(len ?? 0, x.idx + 1);
  }
  const el = o.type.slice(1);
  const init = !created ? null : el === "Z" ? { k: "prim", v: false } : /^[IJSBCFD]$/.test(el) ? { k: "prim", v: 0 } : { k: "null" };
  return { ops, len: len ?? 0, init, created: !!created };
}
function renderArray(box, o, uptoSeq, mini = false) {
  const A = arrayModel(o);
  const MAXCELL = 400;
  const n = Math.min(A.len, MAXCELL);
  let step = uptoSeq == null ? A.ops.length : A.ops.filter(x => x.seqnum <= uptoSeq).length;
  const draw = () => {
    const vals = Array(n).fill(A.init), wrote = Array(n).fill(false);
    for (let i = 0; i < step; i++) {
      const x = A.ops[i];
      if (x.op === "store" && x.idx != null && x.idx < n) { vals[x.idx] = x.value; wrote[x.idx] = true; }
      if (x.op === "load" && x.idx != null && x.idx < n && vals[x.idx] == null) vals[x.idx] = x.value;
    }
    const last = A.ops[step - 1];
    const cells = vals.map((v, i) => {
      const hot = !mini && last && last.idx === i ? (last.op === "store" ? " hot-w" : last.op === "load" ? " hot-r" : "") : "";
      return `<div class="cell${wrote[i] ? " w" : ""}${hot}" data-i="${i}"><span class="ci">${i}</span><span class="cv">${v == null ? '<span class="pkg">?</span>' : valShort(v, 16)}</span></div>`;
    }).join("");
    const OPN = { new: "作成", store: "書き込み", load: "読み取り", length: "長さの取得" };
    const desc = last ? `seqnum <button class="lnk mono" data-seq="${last.seqnum}">${last.seqnum}</button>：${OPN[last.op]}${last.idx != null ? ` [${last.idx}]` : ""}${last.op === "store" ? ` ← ${valShort(last.value, 30)}` : last.op === "load" ? ` → ${valShort(last.value, 30)}` : last.op === "new" ? `（長さ ${last.length ?? "?"}）` : ""}
      ${last.frame != null ? `<button class="lnk" data-frame="${last.frame}">実行を開く</button>` : ""}` : "操作前";
    box.innerHTML = `
      ${mini ? `<p class="arr-title">${valShort({ k: "obj", id: o.id, type: o.type })}<span class="pkg">（長さ ${A.len}）</span></p>` : `<h3>配列の中身</h3>`}
      ${A.created ? "" : `<p class="hint">この配列の作成は記録にないため、長さは記録された添字から推定し、書き込まれていない要素は「?」と表示します。</p>`}
      <div class="cells">${cells}</div>
      ${A.len > MAXCELL ? `<p class="hint">先頭 ${MAXCELL} 要素を表示しています（長さ ${num(A.len)}）。</p>` : ""}
      ${mini ? "" : `<div class="stepper">
        <button class="btn" data-d="-1" aria-label="1つ前の操作">◀</button>
        <input type="range" min="0" max="${A.ops.length}" value="${step}" aria-label="操作の位置">
        <button class="btn" data-d="1" aria-label="1つ後の操作">▶</button>
        <span class="pkg">${step} / ${A.ops.length} 操作</span></div>
      <p class="arr-desc">${desc}</p>
      <div class="cell-hist"></div>
      ${o.array.truncated ? `<p class="hint">操作が多いため、先頭2万件までを使っています。</p>` : ""}`}`;
    if (mini) return;
    $("input[type=range]", box).addEventListener("input", e => { step = +e.target.value; draw(); });
    for (const b of box.querySelectorAll("[data-d]")) b.addEventListener("click", () => { step = Math.max(0, Math.min(A.ops.length, step + +b.dataset.d)); draw(); });
    box.querySelector(".cells").addEventListener("click", e => {
      const c = e.target.closest(".cell");
      if (!c || e.target.closest("button")) return;
      const i = +c.dataset.i;
      const hist = A.ops.filter(x => x.idx === i);
      $(".cell-hist", box).innerHTML = `<p><b>[${i}]</b> の操作 ${hist.length} 件</p><ul>${hist.map(x =>
        `<li><button class="lnk mono" data-seq="${x.seqnum}">${x.seqnum}</button> ${x.op === "store" ? "書き込み ←" : "読み取り →"} ${valShort(x.value, 40)}</li>`).join("")}</ul>`;
    });
  };
  draw();
}

// ---- 起動 ----
(async () => {
  try {
    SUMMARY = await api("summary");
  } catch (e) {
    $("#fname").textContent = "サーバに接続できません";
    $("#fstats").textContent = "viewer.py が動いているか確認してください。" + e.message;
    return;
  }
  const s = SUMMARY;
  document.title = `${s.source.split("/").pop()} – promet viewer`;
  $("#fname").textContent = s.source.split("/").pop();
  const bad = s.checks.filter(c => c.count && c.severity === "error").length;
  $("#fstats").innerHTML = `${esc(s.format_label)}、${bytes(s.file_size)}${s.budget ? `（容量 ${bytes(s.budget)} の ${pct(s.file_size, s.budget)}）` : ""}、イベント種類 <b>${num(s.n_types)}</b>、記録 <b>${num(s.n_records)}</b>、` +
    (bad ? `<span class="sev error">エラーのあるチェック ${bad} 項目</span>` : `<span class="sev ok">整合性チェックのエラーなし</span>`);
  renderOverview();
  initTimelineControls();
  loadTree();
  loadTimeline({});
})();
