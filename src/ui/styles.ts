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
 * Project chips use a deeper light ink, #9e2f00: 5.12:1 on its tint over the selected card
 * (#c43d00 there was 3.65:1). Meta on a selected card mixes 20% toward the text color: 5.63:1
 * light, 5.93:1 dark. Card meta, tags and body text are all at AA or better in both themes.
 * light-dark() follows the color-scheme the host set; browsers without it keep
 * the light pair.
 */
export const explorerStyles = [
  "*{box-sizing:border-box}[hidden]{display:none!important}",
  ":root{color-scheme:light dark;font:14px/1.5 var(--font-sans,system-ui,-apple-system,sans-serif);",
  "--bg:var(--color-background-primary,Canvas);--bg2:var(--color-background-secondary,color-mix(in srgb,CanvasText 4%,Canvas));",
  "--fg:var(--color-text-primary,CanvasText);--muted:var(--color-text-secondary,GrayText);",
  "--line:var(--color-border-primary,color-mix(in srgb,CanvasText 18%,transparent));--radius:var(--border-radius-md,10px);",
  "--acc:#c43d00;--acc-fg:#fff;--acc-ink:#c43d00;--acc-hi:#a83200;--chip-ink:#9e2f00;",
  "--chev:url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 10 10'%3E%3Cpath d='M1.5 3.5 5 7l3.5-3.5' fill='none' stroke='%23000' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E\")}",
  "@supports(color:light-dark(#000,#fff)){:root{--acc:light-dark(#c43d00,#fd540a);--acc-fg:light-dark(#fff,#17181b);--acc-ink:light-dark(#c43d00,#ff9a61);--acc-hi:light-dark(#a83200,#ff7840);--chip-ink:light-dark(#9e2f00,#ff9a61)}}",
  // No height on html, body or main: the page is as tall as its content, and the view reports
  // that height to the host (ui/notifications/size-changed). Nothing here uses vh or height:100%.
  "html,body{height:auto}body{margin:0;padding:12px 16px 16px;background:var(--bg);color:var(--fg)}",
  "main{max-width:1000px;margin:0 auto}",
  "header{display:flex;gap:8px 12px;align-items:center;justify-content:space-between;flex-wrap:wrap}.head-r{display:flex;align-items:center;gap:8px}",
  "h1{font-size:16px;line-height:1.25;font-weight:600;margin:0}h2{font-size:13px;font-weight:600;margin:0 0 8px}p{margin:4px 0}",
  ".brand{display:flex;align-items:center;gap:4px 8px;flex-wrap:wrap}.mark{flex:none;display:block}",
  ".eyebrow{text-transform:uppercase;letter-spacing:.08em;font-size:11px;font-weight:600;color:var(--muted)}",
  ".muted{color:var(--muted);font-size:12px}",
  ".badge{padding:2px 8px;border:1px solid var(--line);border-radius:999px;font-size:11px;color:var(--muted);white-space:nowrap}",
  ".toolbar{display:flex;flex-wrap:wrap;gap:8px;margin:10px 0 4px}.find{flex:1 1 260px;display:flex;gap:8px;min-width:0}.scope{flex:0 1 auto;display:flex;flex-wrap:wrap;gap:8px}",
  "button,input,select{font:inherit;line-height:20px;color:inherit;background:var(--bg2);border:1px solid var(--line);border-radius:var(--radius);padding:8px 12px;min-height:38px}",
  // Search field, Search button and both pickers share one height, radius and border, so the row lines up.
  ".toolbar :is(button,input,select){height:38px;padding-top:0;padding-bottom:0}",
  "input{flex:1;min-width:0}button{cursor:pointer}",
  // A picker draws its own chevron: a 10px stroke, in the muted text color of the theme (a mask
  // painted with var(--muted), so it follows the host), 12px from the right edge and centred.
  ".sel{position:relative;display:inline-flex;min-width:0;max-width:100%}.sel>select{flex:1}",
  ".sel::after{content:'';position:absolute;right:12px;top:50%;width:10px;height:10px;margin-top:-5px;pointer-events:none;background:var(--muted);-webkit-mask:var(--chev) center/10px 10px no-repeat;mask:var(--chev) center/10px 10px no-repeat}",
  ".sel:has(>select[hidden]){display:none}",
  "select{-webkit-appearance:none;appearance:none;field-sizing:content;min-width:0;max-width:100%;padding-right:32px;cursor:pointer;text-overflow:ellipsis}",
  // Disabled reads as disabled in both themes: a flat neutral fill, muted text, no accent.
  "button:disabled,button.primary:disabled{background:color-mix(in srgb,var(--fg) 6%,var(--bg));border-color:color-mix(in srgb,var(--fg) 10%,transparent);color:color-mix(in srgb,var(--muted) 80%,var(--bg));font-weight:400;cursor:not-allowed}",
  "button,.card{transition:border-color .12s,background-color .12s}",
  "button:hover:not(:disabled){border-color:var(--acc-ink)}",
  "button.primary{background:var(--acc);border-color:var(--acc);color:var(--acc-fg);font-weight:600}",
  "button.primary:hover:not(:disabled){background:var(--acc-hi);border-color:var(--acc-hi)}",
  "button:focus-visible,input:focus-visible,select:focus-visible,summary:focus-visible{outline:2px solid var(--acc-ink);outline-offset:2px}",
  ".notice{font-size:12px;color:var(--muted);min-height:18px;margin:0 0 6px}",
  ".grid{display:grid;grid-template-columns:minmax(0,1.6fr) minmax(220px,1fr);gap:12px;align-items:start}",
  ".panel,.card{border:1px solid var(--line);border-radius:var(--radius);padding:12px 14px;min-width:0}",
  // The results sit straight under the search row, with no frame of their own.
  "section.panel{border:0;padding:0}",
  "aside.panel{position:sticky;top:12px}",
  // A card is a two-column grid: eyebrow and action share the first row, the preview (at most 3 lines) spans below.
  ".cards{display:grid;gap:8px}.card{background:var(--bg2);display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;column-gap:8px;row-gap:2px}",
  // Meta: date and source in sentence case, small, regular, muted, one line.
  ".card>.meta{grid-column:1;grid-row:1;font-size:12px;line-height:16px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.card>button{grid-column:2;grid-row:1}",
  ".card>p,.card>.tags{grid-column:1/-1}.card>p{grid-row:2;margin:2px 0 0;font-size:14px;line-height:1.45;display:-webkit-box;-webkit-line-clamp:3;line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}",
  // Tags: small chips on a single line, never wrapping; a long one is cut with an ellipsis.
  ".card>.tags{grid-row:3;display:flex;gap:4px;margin-top:6px;overflow:hidden;min-width:0}",
  ".chip{flex:0 1 auto;min-width:0;max-width:16ch;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11.5px;line-height:18px;padding:0 7px;border-radius:999px;color:var(--fg);background:color-mix(in srgb,var(--fg) 7%,transparent);border:1px solid color-mix(in srgb,var(--fg) 8%,transparent)}",
  ".chip.project{color:var(--chip-ink);background:color-mix(in srgb,var(--acc-ink) 10%,transparent);border-color:color-mix(in srgb,var(--acc-ink) 28%,transparent);max-width:22ch}",
  ".chip.more{flex:none;color:var(--muted);background:transparent}",
  ".card.held>button{grid-column:1/-1;grid-row:4;justify-self:start}",
  ".card:hover{border-color:color-mix(in srgb,var(--fg) 35%,transparent)}",
  ".card.held{border-style:dashed}",
  ".card.selected{border-color:var(--acc-ink);background:color-mix(in srgb,var(--acc-ink) 9%,var(--bg2));box-shadow:inset 3px 0 0 var(--acc-ink)}",
  ".card button{min-height:30px;padding:3px 12px;font-size:13px}",
  ".card.selected button{border-color:var(--acc-ink)}",
  // The selected tint darkens the card a little: the meta moves toward the text color to stay at AA.
  ".card.selected>.meta{color:color-mix(in srgb,var(--muted) 80%,var(--fg))}",
  ".state{text-align:center;padding:28px 12px;border:1px dashed var(--line);border-radius:var(--radius)}.state strong{display:block;font-size:14px}.state p{color:var(--muted);max-width:38ch;margin:4px auto 0}",
  ".skel i{display:block;height:68px;margin-bottom:8px;border-radius:var(--radius);border:1px solid var(--line);background:var(--bg2)}",
  "pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px;line-height:1.6;font-family:inherit;max-height:420px;overflow:auto;margin:8px 0}",
  "details{margin-top:12px;padding-top:8px;border-top:1px solid var(--line)}summary{cursor:pointer;width:fit-content}details pre{font-size:12px;color:var(--muted)}",
  "#hint{color:var(--muted);margin:0 0 4px}",
  ".actions{display:grid;gap:8px;margin-top:10px}.actions>button{width:100%}",
  // The quiet way: a text button with its confirmation beside it (wrapping below on a narrow panel).
  ".add{display:flex;flex-wrap:wrap;align-items:center;gap:2px 8px;min-width:0}",
  "button.quiet{background:transparent;border-color:transparent;color:var(--acc-ink);font-weight:500;padding:4px 6px;margin-left:-6px;min-height:30px}",
  "button.quiet:hover:not(:disabled){border-color:transparent;text-decoration:underline;text-underline-offset:3px}",
  "button.quiet:disabled{background:transparent;border-color:transparent;color:var(--muted)}",
  ".added{font-size:12px;color:var(--muted)}",
  "aside .muted{margin-top:12px;line-height:1.45}",
  "#expand{min-height:28px;padding:2px 10px;font-size:12px}",
  // Shown only while the document is taller than the frame and not yet scrolled to its end. Fixed, so it never changes the page height.
  "#more{position:fixed;left:0;right:0;bottom:0;padding:26px 0 8px;text-align:center;font-size:12px;color:var(--muted);pointer-events:none;background:linear-gradient(to bottom,transparent,var(--bg) 65%)}",
  "@media(prefers-reduced-motion:reduce){*{transition:none!important}}",
  "@media(max-width:640px){body{padding:10px 12px 14px}.grid{grid-template-columns:1fr}aside.panel{position:static}.scope>*{flex:1 1 auto}}",
].join("");
