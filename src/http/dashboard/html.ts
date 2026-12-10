/** Tiny server-side HTML kit for the dashboard: escaping, layout, badges, stat tiles, bar chart. */

export function esc(s: unknown): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** Tagged template that leaves nested html`` fragments and arrays alone and escapes everything else. */
export class Html {
  constructor(readonly value: string) {}
  toString() {
    return this.value;
  }
}
export function html(strings: TemplateStringsArray, ...values: unknown[]): Html {
  let out = strings[0]!;
  values.forEach((v, i) => {
    out += render(v) + strings[i + 1]!;
  });
  return new Html(out);
}
function render(v: unknown): string {
  if (v instanceof Html) return v.value;
  if (Array.isArray(v)) return v.map(render).join("");
  if (v === null || v === undefined || v === false) return "";
  return esc(v);
}
export const raw = (s: string) => new Html(s);

// ---------------------------------------------------------------------------------------------
// Status badges. Status colours are reserved for state and always come with an icon and a label.

export type Status = "good" | "warning" | "serious" | "critical" | "neutral" | "info";
const ICON: Record<Status, string> = { good: "✓", warning: "●", serious: "▲", critical: "!", neutral: "–", info: "i" };

export function badge(status: Status, label: string): Html {
  return html`<span class="badge badge-${status}"><span class="badge-icon" aria-hidden="true">${ICON[status]}</span>${label}</span>`;
}

export function clientStatus(active: boolean, unpaidMonths: number, maxUnpaid: number): Html {
  if (!active) return badge("neutral", "Paused");
  if (unpaidMonths === 0) return badge("good", "Paid up");
  if (unpaidMonths > maxUnpaid) return badge("critical", `${unpaidMonths} months unpaid · action needed`);
  return badge(unpaidMonths === 1 ? "warning" : "serious", `${unpaidMonths} month${unpaidMonths > 1 ? "s" : ""} unpaid`);
}

export function messageStatus(status: string): Html {
  const map: Record<string, [Status, string]> = {
    sent: ["good", "Sent"],
    pending: ["info", "Queued"],
    sending: ["info", "Sending"],
    dead: ["critical", "Failed"],
  };
  const [s, label] = map[status] ?? ["neutral", status];
  return badge(s, label);
}

export function invoiceStatus(status: string, prepaid: boolean): Html {
  if (status === "paid") return badge("good", prepaid ? "Prepaid" : "Paid");
  if (status === "void") return badge("neutral", "Waived");
  return badge("warning", "Unpaid");
}

// ---------------------------------------------------------------------------------------------
// Stat tile: label · value · optional sub-line.

export function tile(label: string, value: string, sub?: Html | string): Html {
  return html`<div class="tile"><div class="tile-label">${label}</div><div class="tile-value">${value}</div>${
    sub ? html`<div class="tile-sub">${sub}</div>` : ""
  }</div>`;
}

// ---------------------------------------------------------------------------------------------
// Single-series bar chart (one colour, no legend), with hover tooltips and a table view.

function niceMax(v: number): number {
  if (v <= 0) return 100;
  const pow = 10 ** Math.floor(Math.log10(v));
  const step = [1, 2, 2.5, 5, 10].find((m) => m * pow >= v)! * pow;
  return step;
}

export function barChart(opts: {
  title: string;
  points: { label: string; value: number; display: string }[];
  unit: string;
  caption?: string;
}): Html {
  // Built from HTML boxes rather than SVG so the text stays a readable size on a phone.
  const max = niceMax(Math.max(...opts.points.map((p) => p.value)));
  const pct = (v: number) => `${((v / max) * 100).toFixed(2)}%`;
  const fmt = (v: number) => (v >= 1000 ? `${+(v / 1000).toFixed(1)}K` : String(Math.round(v)));
  const ticks = [0, max / 2, max];
  const last = opts.points.length - 1;
  return html`<figure class="chart">
    <figcaption class="chart-title">${opts.title}</figcaption>
    <div class="chart-wrap" role="img" aria-label="${opts.title}: ${opts.points.map((p) => `${p.label} ${p.display}`).join(", ")}">
      <div class="chart-y" aria-hidden="true">${ticks.map((t) => html`<span style="bottom:${pct(t)}">${fmt(t)}</span>`)}</div>
      <div class="chart-plot" aria-hidden="true">
        ${ticks.map((t) => html`<div class="${t === 0 ? "chart-base" : "chart-grid"}" style="bottom:${pct(t)}"></div>`)}
        ${opts.points.map((p, i) => html`<div class="chart-col" tabindex="0" data-label="${p.label}" data-value="${p.display}">
          ${p.value > 0 ? html`<div class="chart-bar" style="height:${pct(p.value)}">${i === last ? html`<span class="chart-value">${p.display}</span>` : ""}</div>` : ""}
        </div>`)}
      </div>
      <div class="chart-x" aria-hidden="true">${opts.points.map((p) => html`<span>${p.label}</span>`)}</div>
      <div class="tooltip" hidden></div>
    </div>
    ${opts.caption ? html`<p class="chart-caption">${opts.caption}</p>` : ""}
    <details class="table-view"><summary>Show as table</summary>
      <table><thead><tr><th>Month</th><th class="num">${opts.unit}</th></tr></thead><tbody>
      ${opts.points.map((p) => html`<tr><td>${p.label}</td><td class="num">${p.display}</td></tr>`)}
      </tbody></table>
    </details>
  </figure>`;
}

// ---------------------------------------------------------------------------------------------
// Page layout.

export interface LayoutOpts {
  title: string;
  business: string;
  active?: "overview" | "clients" | "payments" | "messages";
  flash?: { type: "ok" | "err"; text: string } | null;
  banner?: Html | null;
  authed?: boolean;
}

export function layout(opts: LayoutOpts, body: Html): string {
  const nav = (key: LayoutOpts["active"], href: string, label: string) =>
    html`<a href="${href}" class="${opts.active === key ? "active" : ""}">${label}</a>`;
  return `<!DOCTYPE html>${html`<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${opts.title} · ${opts.business} Billing</title>
<style>${raw(CSS)}</style>
</head><body>
${opts.authed === false ? "" : html`<header class="topbar"><div class="topbar-inner">
  <a class="brand" href="/dashboard"><span class="brand-mark" aria-hidden="true">${opts.business.slice(0, 1)}</span>${opts.business}<span class="brand-sub">Billing</span></a>
  <nav>${nav("overview", "/dashboard", "Overview")}${nav("clients", "/dashboard/clients", "Clients")}${nav("payments", "/dashboard/payments", "Payments")}${nav("messages", "/dashboard/messages", "Messages")}</nav>
  <form method="post" action="/dashboard/logout"><button class="btn-link" type="submit">Log out</button></form>
</div></header>`}
<main>
${opts.banner ?? ""}
${opts.flash ? html`<div class="flash flash-${opts.flash.type}" role="status">${opts.flash.text}</div>` : ""}
${body}
</main>
<script>${raw(JS)}</script>
</body></html>`}`;
}

const CSS = `
:root{color-scheme:light;
  --page:#f5f5f3;--surface:#ffffff;--text:#191919;--text-2:#666666;--hair:#e7e7e7;--hair-2:#d6d6d6;
  --accent:#257de0;--accent-ink:#1b64be;--series:#257de0;
  --good:#0aac23;--warning:#fbb315;--serious:#f18a59;--critical:#dc3c3d;--info:#257de0;--neutral:#9c9c9c;
  --ok-bg:#e9f7ec;--err-bg:#fdecec;--warn-bg:#fff7e0}
@media (prefers-color-scheme:dark){:root{color-scheme:dark;
  --page:#111111;--surface:#191919;--text:#efefef;--text-2:#9c9c9c;--hair:#303030;--hair-2:#3d3d3d;
  --accent:#338ced;--accent-ink:#84b9f3;--series:#338ced;--info:#338ced;--neutral:#7a7a7a;
  --ok-bg:#13301a;--err-bg:#3a1a1a;--warn-bg:#3a3014}}
*{box-sizing:border-box}
body{margin:0;background:var(--page);color:var(--text);font:14px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
a{color:var(--accent-ink)} a:hover{text-decoration:none}
main{max-width:1120px;margin:0 auto;padding:24px 20px 64px}
h1{font-size:22px;margin:0 0 4px;font-weight:650} h2{font-size:15px;margin:0 0 12px;font-weight:650}
.muted{color:var(--text-2)} .small{font-size:12px}
.topbar{background:var(--surface);border-bottom:1px solid var(--hair);position:sticky;top:0;z-index:5}
.topbar-inner{max-width:1120px;margin:0 auto;padding:10px 20px;display:flex;gap:20px;align-items:center;flex-wrap:wrap}
.brand{display:flex;align-items:center;gap:8px;font-weight:700;color:var(--text);text-decoration:none}
.brand-mark{width:28px;height:28px;border-radius:8px;background:var(--accent);color:#fff;display:grid;place-items:center;font-size:14px}
.brand-sub{font-weight:500;color:var(--text-2);margin-left:2px}
nav{display:flex;gap:4px;flex:1}
nav a{padding:6px 10px;border-radius:6px;color:var(--text-2);text-decoration:none;font-weight:550}
nav a.active,nav a:hover{background:var(--page);color:var(--text)}
.page-head{display:flex;justify-content:space-between;align-items:flex-end;gap:16px;margin-bottom:20px;flex-wrap:wrap}
.card{background:var(--surface);border:1px solid var(--hair);border-radius:10px;padding:18px;margin-bottom:16px}
.grid-2{display:grid;grid-template-columns:3fr 2fr;gap:16px} .grid-2>.card{margin-bottom:0}
@media (max-width:860px){.grid-2{grid-template-columns:1fr}}
.tiles{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-bottom:16px}
@media (max-width:860px){.tiles{grid-template-columns:repeat(2,1fr)}}
@media (max-width:520px){main{padding:16px 12px 48px}.tile{padding:12px}.tile-value{font-size:19px}.hide-sm{display:none}
  th,td{padding:8px 6px}.topbar-inner{gap:8px 16px}nav{order:3;flex-basis:100%}}
.tile{background:var(--surface);border:1px solid var(--hair);border-radius:10px;padding:14px 16px}
.tile-label{color:var(--text-2);font-size:12.5px} .tile-value{font-size:24px;font-weight:650;margin-top:2px;font-variant-numeric:tabular-nums}
.tile-sub{color:var(--text-2);font-size:12px;margin-top:2px}
table{width:100%;border-collapse:collapse} th,td{text-align:left;padding:9px 10px;border-bottom:1px solid var(--hair);vertical-align:middle}
th{font-size:12px;color:var(--text-2);font-weight:600} tr:last-child td{border-bottom:0}
.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.grid-2>*,.tiles>*{min-width:0}
.list{list-style:none;margin:0;padding:0} .list li{padding:10px 0;border-bottom:1px solid var(--hair)} .list li:last-child{border-bottom:0}
.list-row{display:flex;justify-content:space-between;gap:12px;align-items:baseline}
.list-row+.list-row{margin-top:4px}
.table-scroll{overflow-x:auto}
.badge{display:inline-flex;align-items:center;gap:6px;font-size:12.5px;font-weight:550;white-space:nowrap}
.badge-icon{width:16px;height:16px;border-radius:50%;display:grid;place-items:center;font-size:10px;font-weight:800;color:#fff}
.badge-good .badge-icon{background:var(--good)} .badge-warning .badge-icon{background:var(--warning);color:#191919}
.badge-serious .badge-icon{background:var(--serious);color:#191919} .badge-critical .badge-icon{background:var(--critical)}
.badge-info .badge-icon{background:var(--info)} .badge-neutral .badge-icon{background:var(--neutral)}
.btn{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--hair-2);background:var(--surface);color:var(--text);
  padding:7px 12px;border-radius:7px;font:inherit;font-weight:550;cursor:pointer;text-decoration:none}
.btn:hover{border-color:var(--text-2)} .btn-primary{background:var(--accent);border-color:var(--accent);color:#fff}
.btn-primary:hover{filter:brightness(1.08);border-color:var(--accent)} .btn-sm{padding:4px 9px;font-size:12.5px}
.btn-danger{color:var(--critical)} .btn-link{background:none;border:0;color:var(--text-2);cursor:pointer;font:inherit}
.actions{display:flex;gap:6px;flex-wrap:wrap} form.inline{display:inline}
.flash{padding:10px 14px;border-radius:8px;margin-bottom:16px;font-weight:550}
.flash-ok{background:var(--ok-bg)} .flash-err{background:var(--err-bg)}
.banner{background:var(--warn-bg);border-radius:8px;padding:10px 14px;margin-bottom:16px;display:flex;gap:16px;flex-wrap:wrap;align-items:center}
label{display:block;font-weight:600;font-size:12.5px;margin:0 0 4px}
input,select,textarea{width:100%;font:inherit;padding:8px 10px;border:1px solid var(--hair-2);border-radius:7px;background:var(--surface);color:var(--text)}
textarea{min-height:72px;resize:vertical}
.form-grid{display:grid;grid-template-columns:repeat(2,1fr);gap:12px 16px} .form-grid .full{grid-column:1/-1}
@media (max-width:640px){.form-grid{grid-template-columns:1fr}}
.checks{display:flex;gap:16px} .checks label{display:flex;gap:6px;align-items:center;font-weight:500;margin:0}
.checks input{width:auto}
.hint{color:var(--text-2);font-size:12px;margin-top:4px}
.empty{color:var(--text-2);padding:16px 0;text-align:center}
.copy{display:flex;gap:6px;flex-wrap:wrap} .copy input{flex:1 1 260px;width:auto;font-family:ui-monospace,Consolas,monospace;font-size:12px}
.tabs{display:flex;gap:4px;margin-bottom:12px} .tabs a{padding:5px 10px;border-radius:6px;text-decoration:none;color:var(--text-2);font-weight:550}
.tabs a.active{background:var(--surface);color:var(--text);border:1px solid var(--hair)}
.kv{display:grid;grid-template-columns:max-content 1fr;gap:6px 16px} .kv dt{color:var(--text-2)} .kv dd{margin:0}
.chart{margin:0} .chart-title{font-weight:650;font-size:15px;margin-bottom:8px}
.chart-wrap{position:relative;display:grid;grid-template-columns:40px 1fr;grid-template-rows:190px auto;margin-top:22px}
.chart-y{position:relative} .chart-y span{position:absolute;right:8px;transform:translateY(50%);font-size:11px;color:var(--text-2)}
.chart-plot{position:relative;display:flex}
.chart-grid,.chart-base{position:absolute;left:0;right:0;height:0;border-top:1px solid var(--hair)} .chart-base{border-top-color:var(--hair-2)}
.chart-col{position:relative;flex:1;display:flex;align-items:flex-end;justify-content:center;outline:none}
.chart-col:hover,.chart-col:focus-visible{background:color-mix(in srgb,var(--text) 4%,transparent)}
.chart-bar{position:relative;width:min(56px,58%);background:var(--series);border-radius:4px 4px 0 0;min-height:1px}
.chart-value{position:absolute;bottom:100%;left:50%;transform:translateX(-50%);padding-bottom:4px;font-size:12px;font-weight:600;white-space:nowrap}
.chart-x{grid-column:2;display:flex} .chart-x span{flex:1;text-align:center;font-size:11px;color:var(--text-2);padding-top:6px}
.chart-caption{color:var(--text-2);font-size:12px;margin:6px 0 0}
.tooltip{position:absolute;z-index:2;pointer-events:none;background:var(--text);color:var(--surface);padding:6px 9px;border-radius:6px;font-size:12px;white-space:nowrap;transform:translate(-50%,-100%)}
.tooltip b{display:block;font-size:13px}
.table-view{margin-top:8px;font-size:12.5px} .table-view summary{cursor:pointer;color:var(--text-2)}
.login{max-width:360px;margin:12vh auto 0}
.login .brand{justify-content:center;margin-bottom:16px;font-size:16px}
`;

const JS = `
document.querySelectorAll('.chart-wrap').forEach(function(w){
  var tip=w.querySelector('.tooltip');
  w.querySelectorAll('.chart-col').forEach(function(r){
    function show(){
      tip.innerHTML='';var b=document.createElement('b');b.textContent=r.dataset.value;
      tip.appendChild(b);tip.appendChild(document.createTextNode(r.dataset.label));tip.hidden=false;
      var wb=w.getBoundingClientRect(),rb=r.getBoundingClientRect();
      var bar=r.querySelector('.chart-bar'),top=bar?bar.getBoundingClientRect().top:rb.bottom;
      tip.style.left=(rb.left-wb.left+rb.width/2)+'px';tip.style.top=(top-wb.top-8)+'px';
    }
    function hide(){tip.hidden=true}
    r.addEventListener('mouseenter',show);r.addEventListener('focus',show);
    r.addEventListener('mouseleave',hide);r.addEventListener('blur',hide);
  });
});
document.querySelectorAll('[data-copy]').forEach(function(b){
  b.addEventListener('click',function(){
    var i=document.getElementById(b.dataset.copy);navigator.clipboard.writeText(i.value).then(function(){
      var t=b.textContent;b.textContent='Copied';setTimeout(function(){b.textContent=t},1500);
    });
  });
});
document.querySelectorAll('form[data-confirm]').forEach(function(f){
  f.addEventListener('submit',function(e){if(!confirm(f.dataset.confirm))e.preventDefault()});
});
`;
