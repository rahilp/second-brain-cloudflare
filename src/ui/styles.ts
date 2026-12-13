/**
 * Memory Explorer styles. MCP Apps hosts pass theme variables in
 * hostContext.styles.variables (--color-background-primary, --color-text-primary,
 * --color-border-primary, --font-sans, --border-radius-md and so on); the view
 * copies them onto :root, and every rule here falls back to system colors when a
 * host sends none.
 */
export const explorerStyles = [
  "*{box-sizing:border-box}",
  ":root{color-scheme:light dark;font:14px/1.5 var(--font-sans,system-ui,-apple-system,sans-serif);",
  "--bg:var(--color-background-primary,Canvas);--bg2:var(--color-background-secondary,color-mix(in srgb,CanvasText 4%,Canvas));",
  "--fg:var(--color-text-primary,CanvasText);--muted:var(--color-text-secondary,GrayText);",
  "--line:var(--color-border-primary,color-mix(in srgb,CanvasText 18%,transparent));--radius:var(--border-radius-md,10px)}",
  "body{margin:0;padding:16px;background:var(--bg);color:var(--fg)}",
  "main{max-width:1000px;margin:auto}",
  "header{display:flex;gap:12px;align-items:start;justify-content:space-between}",
  "h1{font-size:20px;line-height:1.25;margin:2px 0}h2{font-size:15px;margin:0 0 10px}p{margin:6px 0}",
  ".eyebrow{text-transform:uppercase;letter-spacing:.08em;font-size:11px;font-weight:600;color:var(--muted)}",
  ".muted{color:var(--muted);font-size:12px}",
  ".badge{padding:3px 9px;border:1px solid var(--line);border-radius:999px;font-size:12px;white-space:nowrap}",
  ".toolbar{display:flex;flex-wrap:wrap;gap:8px;margin:14px 0 8px}",
  "button,input,select{font:inherit;color:inherit;background:var(--bg2);border:1px solid var(--line);border-radius:var(--radius);padding:8px 10px;min-height:38px}",
  "input{flex:1;min-width:140px}button{cursor:pointer}button:disabled{opacity:.45;cursor:default}",
  "button:focus-visible,input:focus-visible,select:focus-visible{outline:2px solid Highlight;outline-offset:2px}",
  ".grid{display:grid;grid-template-columns:minmax(0,1.6fr) minmax(220px,1fr);gap:12px}",
  ".panel,.card{border:1px solid var(--line);border-radius:var(--radius);padding:12px;min-width:0}",
  ".cards{display:grid;gap:8px}.card{background:var(--bg2)}.card.held{border-style:dashed}",
  ".card button{margin-top:8px}.notice{font-size:13px;min-height:20px}",
  "pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px;line-height:1.6;font-family:inherit;max-height:420px;overflow:auto;margin:8px 0}",
  "#share,#full{width:100%;margin-top:8px}",
  "@media(max-width:640px){.grid{grid-template-columns:1fr}.toolbar>*{flex:1 1 100%}}",
].join("");
