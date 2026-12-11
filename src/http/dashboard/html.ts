/** Tiny server-side HTML kit for the dashboard: escaping, layout, badges, stat tiles, bar chart. */
import { scriptHash } from "../security.js";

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
  return html`<div class="tile bk"><div class="tile-label">${label}</div><div class="tile-value">${value}</div>${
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
    html`<a href="${href}" class="${opts.active === key ? "active bk bk-hi" : ""}">${label}</a>`;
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

/** Colours, fonts and corner brackets shared by the dashboard and the client payment pages. */
export const THEME_CSS = `
:root{color-scheme:dark;
  --page:#000000;--panel:#0c0c0c;--panel-2:#111111;--text:#f2f2f2;--text-2:#8a8a8a;--text-3:#5c5c5c;
  --hair:#1f1f1f;--hair-2:#2c2c2c;--bracket:#5a5a5a;--bracket-hi:#e6e6e6;
  --accent:#f26522;--accent-ink:#ff8a4c;--on-accent:#0c0c0c;--series:#f26522;
  --good:#1fc77e;--warning:#fbb315;--serious:#f18a59;--critical:#ef4444;--info:#9aa4b2;--neutral:#6b6b6b;
  --mono:"JetBrains Mono","SFMono-Regular",ui-monospace,Menlo,Consolas,"Liberation Mono",monospace;
  --sans:Inter,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
*{box-sizing:border-box}
html{background:var(--page)}
body{margin:0;background:var(--page);color:var(--text);font:14px/1.5 var(--sans);-webkit-font-smoothing:antialiased}
a{color:var(--text);text-decoration-color:var(--text-3);text-underline-offset:3px} a:hover{color:var(--accent-ink);text-decoration-color:currentColor}
main{max-width:1180px;margin:0 auto;padding:24px 20px 64px}
h1{font:600 24px/1.25 var(--sans);margin:0 0 6px;letter-spacing:-.01em}
.eyebrow,.tile-label,th,label,.tabs a,nav a,.chart-title,.kv dt,.hint-mono{font-family:var(--mono);text-transform:uppercase;letter-spacing:.14em}
.eyebrow{font-size:11px;color:var(--text-2);margin-bottom:6px}
.muted{color:var(--text-2)} .small{font-size:12px}

/* Corner brackets: the "selected box" look. Any .bk element gets four L-shaped corner marks. */
.bk{position:relative}
.bk::before{content:"";position:absolute;inset:-1px;pointer-events:none;--c:var(--bracket);--l:10px;--w:1.5px;
  background:
   linear-gradient(var(--c),var(--c)) top left/var(--l) var(--w) no-repeat,
   linear-gradient(var(--c),var(--c)) top left/var(--w) var(--l) no-repeat,
   linear-gradient(var(--c),var(--c)) top right/var(--l) var(--w) no-repeat,
   linear-gradient(var(--c),var(--c)) top right/var(--w) var(--l) no-repeat,
   linear-gradient(var(--c),var(--c)) bottom left/var(--l) var(--w) no-repeat,
   linear-gradient(var(--c),var(--c)) bottom left/var(--w) var(--l) no-repeat,
   linear-gradient(var(--c),var(--c)) bottom right/var(--l) var(--w) no-repeat,
   linear-gradient(var(--c),var(--c)) bottom right/var(--w) var(--l) no-repeat;
  transition:opacity .15s}
.bk-hi::before,.bk:hover::before,.bk:focus-within::before{--c:var(--bracket-hi)}

`;

const CSS = THEME_CSS + `
.topbar{background:var(--page);border-bottom:1px solid var(--hair);position:sticky;top:0;z-index:5}
.topbar-inner{max-width:1180px;margin:0 auto;padding:12px 20px;display:flex;gap:24px;align-items:center;flex-wrap:wrap}
.brand{display:flex;align-items:center;gap:10px;font:600 15px/1 var(--sans);color:var(--text);text-decoration:none}
.brand-mark{width:28px;height:28px;background:var(--accent);color:var(--on-accent);display:grid;place-items:center;font:700 14px/1 var(--mono)}
.brand-sub{font:11px/1 var(--mono);text-transform:uppercase;letter-spacing:.18em;color:var(--text-2);margin-left:2px}
nav{display:flex;gap:6px;flex:1}
nav a{padding:8px 12px;color:var(--text-2);text-decoration:none;font-size:11.5px;border:1px solid transparent}
nav a:hover{color:var(--text)}
nav a.active{color:var(--text);background:var(--panel-2);border-color:var(--hair-2)}
.page-head{display:flex;justify-content:space-between;align-items:flex-end;gap:16px;margin-bottom:20px;flex-wrap:wrap}
.card{background:var(--panel);border:1px solid var(--hair-2);padding:0 18px 18px;margin-bottom:16px}
.card>h2:first-child,.card-head{margin:0 -18px 16px;padding:13px 18px;border-bottom:1px solid var(--hair);
  font:500 11px/1.4 var(--mono);text-transform:uppercase;letter-spacing:.18em;color:var(--text-2);display:flex;justify-content:space-between;gap:12px}
.card>h2:not(:first-child){font:500 11px/1.4 var(--mono);text-transform:uppercase;letter-spacing:.18em;color:var(--text-2);margin:20px 0 10px}
.card.flush{padding-top:18px}
.grid-2{display:grid;grid-template-columns:3fr 2fr;gap:16px} .grid-2>.card{margin-bottom:0}
@media (max-width:860px){.grid-2{grid-template-columns:1fr}}
.tiles{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-bottom:16px}
@media (max-width:860px){.tiles{grid-template-columns:repeat(2,1fr)}}
.tile{background:var(--panel);border:1px solid var(--hair-2);padding:14px 16px 16px}
.tile-label{color:var(--text-2);font-size:10.5px}
.tile-value{font:600 26px/1.2 var(--sans);margin-top:8px;font-variant-numeric:tabular-nums;letter-spacing:-.01em}
.tile-sub{color:var(--text-2);font-size:12px;margin-top:6px}
table{width:100%;border-collapse:collapse} th,td{text-align:left;padding:10px;border-bottom:1px solid var(--hair);vertical-align:middle}
th{font-size:10.5px;color:var(--text-2);font-weight:500} tr:last-child td{border-bottom:0}
tbody tr:hover td{background:var(--panel-2)}
.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.grid-2>*,.tiles>*{min-width:0}
.list{list-style:none;margin:0;padding:0} .list li{padding:12px 0;border-bottom:1px solid var(--hair)} .list li:last-child{border-bottom:0}
.list-row{display:flex;justify-content:space-between;gap:12px;align-items:baseline;flex-wrap:wrap}
.list-row+.list-row{margin-top:6px}
.table-scroll{overflow-x:auto}
.badge{display:inline-flex;align-items:center;gap:7px;font-size:12.5px;font-weight:500;white-space:nowrap}
.badge-icon{width:16px;height:16px;border-radius:50%;display:grid;place-items:center;font:800 10px/1 var(--sans);color:#0c0c0c}
.badge-good .badge-icon{background:var(--good)} .badge-warning .badge-icon{background:var(--warning)}
.badge-serious .badge-icon{background:var(--serious)} .badge-critical .badge-icon{background:var(--critical);color:#fff}
.badge-info .badge-icon{background:var(--info)} .badge-neutral .badge-icon{background:var(--neutral);color:#fff}
.btn{display:inline-flex;align-items:center;gap:8px;border:1px solid var(--hair-2);background:var(--panel);color:var(--text);
  padding:9px 14px;font:500 11.5px/1 var(--mono);text-transform:uppercase;letter-spacing:.12em;cursor:pointer;text-decoration:none;white-space:nowrap}
.btn:hover{border-color:var(--text-3);color:var(--text)}
.btn-primary{background:var(--accent);border-color:var(--accent);color:var(--on-accent);font-weight:600}
.btn-primary:hover{background:var(--accent-ink);border-color:var(--accent-ink);color:var(--on-accent)}
.btn-sm{padding:6px 10px;font-size:10.5px} .btn-danger{color:var(--critical)} .btn-danger:hover{border-color:var(--critical);color:var(--critical)}
.btn-link{background:none;border:0;color:var(--text-2);cursor:pointer;font:11.5px/1 var(--mono);text-transform:uppercase;letter-spacing:.14em}
.btn-link:hover{color:var(--text)}
.actions{display:flex;gap:6px;flex-wrap:wrap;align-items:center} form.inline{display:inline}
.flash{padding:12px 14px;margin-bottom:16px;border:1px solid var(--hair-2);border-left:3px solid var(--good);background:var(--panel)}
.flash-err{border-left-color:var(--critical)}
.banner{border:1px solid var(--hair-2);background:var(--panel);padding:10px 14px;margin-bottom:20px;display:flex;gap:18px;flex-wrap:wrap;align-items:center;
  font:11px/1.4 var(--mono);text-transform:uppercase;letter-spacing:.12em;color:var(--text-2)}
.banner .badge{font:11px/1.4 var(--mono);letter-spacing:.12em;color:var(--text)}
.banner strong{color:var(--warning);font-weight:600}
label{display:block;font-size:10.5px;color:var(--text-2);margin:0 0 6px;font-weight:500}
input,select,textarea{width:100%;min-width:0;max-width:100%;font:14px/1.4 var(--sans);padding:10px 12px;border:1px solid var(--hair-2);
  background:var(--page);color:var(--text);border-radius:0;color-scheme:dark}
input:focus,select:focus,textarea:focus{outline:none;border-color:var(--accent)}
input[type=month]{font-family:var(--mono);font-size:13px}
input[type=month]::-webkit-calendar-picker-indicator{filter:invert(.8);cursor:pointer}
textarea{min-height:76px;resize:vertical}
.form-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px 20px} .form-grid>*{min-width:0} .form-grid .full{grid-column:1/-1}
@media (max-width:640px){.form-grid{grid-template-columns:minmax(0,1fr)}}
.checks{display:flex;gap:18px;flex-wrap:wrap} .checks label{display:flex;gap:8px;align-items:center;margin:0;font:14px/1.4 var(--sans);text-transform:none;letter-spacing:0;color:var(--text)}
.checks input{width:16px;height:16px;accent-color:var(--accent)}
.hint{color:var(--text-2);font-size:12px;margin-top:6px}
details summary{cursor:pointer;color:var(--text-2);font:11px/1.4 var(--mono);text-transform:uppercase;letter-spacing:.14em}
.empty{color:var(--text-2);padding:20px 0;text-align:center}
.copy{display:flex;gap:8px;flex-wrap:wrap;align-items:stretch} .copy form.inline{display:flex} .copy input{flex:1 1 260px;width:auto;font:12.5px/1.4 var(--mono)}
.tabs{display:flex;gap:6px;margin-bottom:14px;flex-wrap:wrap} .tabs a{padding:8px 12px;text-decoration:none;color:var(--text-2);font-size:11px;border:1px solid transparent}
.tabs a:hover{color:var(--text)} .tabs a.active{background:var(--panel-2);color:var(--text);border-color:var(--hair-2)}
.kv{display:grid;grid-template-columns:max-content 1fr;gap:10px 20px;margin:0} .kv dt{color:var(--text-2);font-size:10.5px;padding-top:2px} .kv dd{margin:0}
.chart{margin:0} .chart-title{display:none}
.chart-wrap{position:relative;display:grid;grid-template-columns:44px 1fr;grid-template-rows:200px auto;margin-top:26px}
.chart-y{position:relative} .chart-y span{position:absolute;right:10px;transform:translateY(50%);font:11px/1 var(--mono);color:var(--text-2)}
.chart-plot{position:relative;display:flex;border-left:1px solid var(--hair-2)}
.chart-grid,.chart-base{position:absolute;left:0;right:0;height:0;border-top:1px dashed var(--hair-2)} .chart-base{border-top:1px solid var(--text-3)}
.chart-col{position:relative;flex:1;display:flex;align-items:flex-end;justify-content:center;outline:none}
.chart-col:hover,.chart-col:focus-visible{background:rgba(255,255,255,.035)}
.chart-bar{position:relative;width:min(56px,58%);background:var(--series);border-radius:4px 4px 0 0;min-height:1px}
.chart-value{position:absolute;bottom:100%;left:50%;transform:translateX(-50%);padding-bottom:6px;font:600 12px/1 var(--mono);white-space:nowrap;color:var(--text)}
.chart-x{grid-column:2;display:flex} .chart-x span{flex:1;text-align:center;font:11px/1 var(--mono);color:var(--text-2);padding-top:8px;text-transform:uppercase;letter-spacing:.08em}
.chart-caption{color:var(--text-2);font-size:12px;margin:14px 0 0}
.tooltip{position:absolute;z-index:2;pointer-events:none;background:var(--panel-2);border:1px solid var(--hair-2);color:var(--text);padding:8px 10px;
  font:11px/1.4 var(--mono);white-space:nowrap;transform:translate(-50%,-100%);text-transform:uppercase;letter-spacing:.08em}
.tooltip b{display:block;font:600 14px/1.3 var(--sans);text-transform:none;letter-spacing:0}
.table-view{margin-top:10px;font-size:12.5px}
.login{max-width:380px;margin:14vh auto 0;padding-top:24px}
.login .brand{justify-content:center;margin-bottom:22px}
@media (max-width:520px){main{padding:16px 12px 48px}.tile{padding:12px}.tile-value{font-size:21px}.hide-sm{display:none}
  th,td{padding:8px 6px}.topbar-inner{gap:10px 16px}nav{order:3;flex-basis:100%;gap:2px;justify-content:space-between}
  nav a{padding:8px 7px;font-size:10.5px;letter-spacing:.08em}}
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

/** CSP hash of the dashboard's one inline script. */
export const DASHBOARD_SCRIPT_HASH = scriptHash(JS);
