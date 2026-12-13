/**
 * Memory Explorer styles. MCP Apps hosts pass theme variables in
 * hostContext.styles.variables (--color-background-primary, --color-text-primary,
 * --color-border-primary, --font-sans, --border-radius-md and so on); the view
 * copies them onto :root, and every rule here falls back to system colors when a
 * host sends none.
 *
 * Surfaces and text follow the host. Only the accent is Second Brain's own:
 * brand orange, in the pairs below, each checked against WCAG AA (4.5:1 for text,
 * 3:1 for the focus ring and the selected border) on common host backgrounds.
 *   light: #c43d00 with white text 5.23:1; as ink on white 5.23:1, on #f5f4ed 4.74:1
 *   dark:  #fd540a with #17181b text 5.45:1; #ff9a61 as ink on #30302e 6.33:1, on #171717 8.58:1
 * light-dark() follows the color-scheme the host set; browsers without it keep
 * the light pair.
 */
export const explorerStyles = [
  "*{box-sizing:border-box}[hidden]{display:none!important}",
  ":root{color-scheme:light dark;font:14px/1.5 var(--font-sans,system-ui,-apple-system,sans-serif);",
  "--bg:var(--color-background-primary,Canvas);--bg2:var(--color-background-secondary,color-mix(in srgb,CanvasText 4%,Canvas));",
  "--fg:var(--color-text-primary,CanvasText);--muted:var(--color-text-secondary,GrayText);",
  "--line:var(--color-border-primary,color-mix(in srgb,CanvasText 18%,transparent));--radius:var(--border-radius-md,10px);",
  "--acc:#c43d00;--acc-fg:#fff;--acc-ink:#c43d00;--acc-hi:#a83200}",
  "@supports(color:light-dark(#000,#fff)){:root{--acc:light-dark(#c43d00,#fd540a);--acc-fg:light-dark(#fff,#17181b);--acc-ink:light-dark(#c43d00,#ff9a61);--acc-hi:light-dark(#a83200,#ff7840)}}",
  "body{margin:0;padding:16px;background:var(--bg);color:var(--fg)}",
  "main{max-width:1000px;margin:auto}",
  "header{display:flex;gap:12px;align-items:flex-start;justify-content:space-between}",
  "h1{font-size:20px;line-height:1.25;font-weight:600;margin:4px 0}h2{font-size:14px;font-weight:600;margin:0 0 12px}p{margin:4px 0}",
  ".brand{display:flex;align-items:center;gap:8px}.mark{flex:none;display:block}",
  ".eyebrow{text-transform:uppercase;letter-spacing:.08em;font-size:11px;font-weight:600;color:var(--muted)}",
  ".muted{color:var(--muted);font-size:12px}",
  ".badge{padding:2px 8px;border:1px solid var(--line);border-radius:999px;font-size:11px;color:var(--muted);white-space:nowrap}",
  ".toolbar{display:grid;gap:8px;margin:16px 0 8px}.find,.scope{display:flex;flex-wrap:wrap;gap:8px}",
  "button,input,select{font:inherit;color:inherit;background:var(--bg2);border:1px solid var(--line);border-radius:var(--radius);padding:8px 12px;min-height:38px}",
  "input{flex:1;min-width:0}select{min-width:0;max-width:100%}button{cursor:pointer}button:disabled{opacity:.45;cursor:default}",
  "button,.card{transition:border-color .12s,background-color .12s}",
  "button:hover:not(:disabled){border-color:var(--acc-ink)}",
  "button.primary{background:var(--acc);border-color:var(--acc);color:var(--acc-fg);font-weight:600}",
  "button.primary:hover:not(:disabled){background:var(--acc-hi);border-color:var(--acc-hi)}",
  "button:focus-visible,input:focus-visible,select:focus-visible,summary:focus-visible{outline:2px solid var(--acc-ink);outline-offset:2px}",
  ".notice{font-size:12px;color:var(--muted);min-height:20px;margin:0 0 8px}",
  ".grid{display:grid;grid-template-columns:minmax(0,1.6fr) minmax(220px,1fr);gap:12px;align-items:start}",
  ".panel,.card{border:1px solid var(--line);border-radius:var(--radius);padding:12px 14px;min-width:0}",
  "aside.panel{position:sticky;top:16px}",
  ".cards{display:grid;gap:8px}.card{background:var(--bg2)}.card p{display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}",
  ".card:hover{border-color:color-mix(in srgb,var(--fg) 35%,transparent)}",
  ".card.held{border-style:dashed}",
  ".card.selected{border-color:var(--acc-ink);background:color-mix(in srgb,var(--acc-ink) 9%,var(--bg2));box-shadow:inset 3px 0 0 var(--acc-ink)}",
  ".card button{margin-top:8px;min-height:32px;padding:4px 12px;font-size:13px}",
  ".card.selected button{border-color:var(--acc-ink)}",
  ".state{text-align:center;padding:28px 12px;border:1px dashed var(--line);border-radius:var(--radius)}.state strong{display:block;font-size:14px}.state p{color:var(--muted);max-width:38ch;margin:4px auto 0}",
  ".skel i{display:block;height:68px;margin-bottom:8px;border-radius:var(--radius);border:1px solid var(--line);background:var(--bg2)}",
  "pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px;line-height:1.6;font-family:inherit;max-height:420px;overflow:auto;margin:8px 0}",
  "details{margin-top:12px;padding-top:8px;border-top:1px solid var(--line)}summary{cursor:pointer;width:fit-content}details pre{font-size:12px;color:var(--muted)}",
  "#hint{color:var(--muted);margin:0 0 4px}#share,#full{width:100%;margin-top:8px}aside .muted{margin-top:12px}",
  "@media(prefers-reduced-motion:reduce){*{transition:none!important}}",
  "@media(max-width:640px){body{padding:12px}.grid{grid-template-columns:1fr}aside.panel{position:static}.scope>*{flex:1 1 auto}}",
].join("");
