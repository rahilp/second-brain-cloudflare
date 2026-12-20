/**
 * Memory Explorer styles: a dense list. MCP Apps hosts pass theme variables in
 * hostContext.styles.variables (--color-background-primary, --color-text-primary,
 * --color-border-primary, --font-sans, --border-radius-md and so on); the view
 * copies them onto :root, and every rule here falls back to system colors when a
 * host sends none.
 *
 * Surfaces and text follow the host. Only the accent is Second Brain's own:
 * brand orange, in the pairs below, each checked against WCAG AA (4.5:1 for text,
 * 3:1 for the focus ring and the selected edge) on common host backgrounds.
 *   light: #c43d00 with white text 5.23:1; as ink on white 5.23:1, on #f5f4ed 4.74:1
 *   dark:  #fd540a with #17181b text 5.45:1; #ff9a61 as ink on #30302e 6.33:1, on #171717 8.58:1
 * Project chips use a deeper light ink, #9e2f00, on an 11% accent tint: 5.6:1 light, 5.4:1 dark.
 * The selected row is an 8% accent tint over the background; its meta mixes 18% toward the
 * text color to stay at AA there (5.5:1 light, 5.8:1 dark). Muted text, tags and the held line
 * are host text-secondary on the host background, AA in both themes.
 * light-dark() follows the color-scheme the host set; browsers without it keep
 * the light pair.
 *
 * Icons are CSS masks painted with currentColor, so the page script never builds markup.
 */
const svg = (body: string, box = 16) =>
  `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 ${box} ${box}' fill='none' stroke='%23000' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round'%3E${body}%3C/svg%3E")`;

const ICONS = [
  `--chev:${svg("%3Cpath d='M1.5 3.5 5 7l3.5-3.5'/%3E", 10)}`,
  `--i-send:${svg("%3Cpath d='M8 13V3.5M3.75 7.5 8 3.25l4.25 4.25'/%3E")}`,
  `--i-doc:${svg("%3Cpath d='M4 1.75h5.5L12.25 4.5v9.75H4z'/%3E%3Cpath d='M6.25 8h3.5M6.25 10.75h3.5'/%3E")}`,
  `--i-plus:${svg("%3Cpath d='M8 3v10M3 8h10'/%3E")}`,
  `--i-expand:${svg("%3Cpath d='M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5 9 7M2.5 13.5 7 9'/%3E")}`,
  `--i-collapse:${svg("%3Cpath d='M13.5 6.5h-4v-4M2.5 9.5h4v4M9.5 6.5 14 2M6.5 9.5 2 14'/%3E")}`,
  `--i-hidden:${svg("%3Cpath d='M2 8s2.2-4.25 6-4.25c1.1 0 2.05.35 2.86.86M14 8s-2.2 4.25-6 4.25c-1.1 0-2.05-.35-2.86-.86'/%3E%3Cpath d='m2.5 13.5 11-11'/%3E")}`,
].join(";");

export const explorerStyles = [
  "*{box-sizing:border-box}[hidden]{display:none!important}",
  ":root{color-scheme:light dark;font:13px/1.45 var(--font-sans,system-ui,-apple-system,sans-serif);-webkit-font-smoothing:antialiased;",
  "--bg:var(--color-background-primary,Canvas);--bg2:var(--color-background-secondary,color-mix(in srgb,CanvasText 4%,Canvas));",
  "--fg:var(--color-text-primary,CanvasText);--muted:var(--color-text-secondary,GrayText);",
  "--line:var(--color-border-primary,color-mix(in srgb,CanvasText 18%,transparent));",
  "--hair:color-mix(in srgb,var(--fg) 10%,transparent);--soft:color-mix(in srgb,var(--fg) 6%,transparent);--skel:color-mix(in srgb,var(--fg) 8%,transparent);",
  "--seg-on:var(--bg);--tint:color-mix(in srgb,var(--acc) 8%,var(--bg));",
  "--acc:#c43d00;--acc-fg:#fff;--acc-ink:#c43d00;--acc-hi:#a83200;--chip-ink:#9e2f00;",
  ICONS, "}",
  "@supports(color:light-dark(#000,#fff)){:root{--acc:light-dark(#c43d00,#fd540a);--acc-fg:light-dark(#fff,#17181b);--acc-ink:light-dark(#c43d00,#ff9a61);--acc-hi:light-dark(#a83200,#ff7840);--chip-ink:light-dark(#9e2f00,#ff9a61);--seg-on:light-dark(var(--bg),color-mix(in srgb,var(--fg) 14%,var(--bg)))}}",
  // No height on html, body or main: the page is as tall as its content, and the view reports
  // that height to the host (ui/notifications/size-changed). Nothing here uses vh or height:100%.
  "html,body{height:auto}body{margin:0;padding:12px;background:var(--bg);color:var(--fg)}",
  "main{max-width:1000px;margin:0 auto}",
  "button,input,select{font:inherit;color:inherit}button{cursor:pointer}",
  ".sr{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0}",
  "button:focus-visible,select:focus-visible,.field:has(input:focus-visible){outline:2px solid var(--acc-ink);outline-offset:2px}",
  // Header: one 32px line.
  ".hd{display:flex;align-items:center;gap:8px;height:32px;min-width:0}.mark{display:block;flex:none}",
  "h1{margin:0;font-size:13px;line-height:20px;font-weight:600;white-space:nowrap;letter-spacing:-.005em}",
  ".spacer{flex:1}",
  ".ro{display:inline-flex;align-items:center;gap:4px;font-size:12px;line-height:16px;color:var(--muted);white-space:nowrap}.ro svg{flex:none}",
  ".ibtn{width:28px;height:28px;flex:none;display:inline-grid;place-items:center;padding:0;border:0;border-radius:6px;background:transparent;color:var(--muted)}",
  ".ibtn:hover{background:var(--soft);color:var(--fg)}",
  ".ibtn::before{content:'';width:14px;height:14px;background:currentColor;-webkit-mask:var(--i-expand) center/14px no-repeat;mask:var(--i-expand) center/14px no-repeat}",
  "#expand[data-mode=fullscreen]::before{-webkit-mask-image:var(--i-collapse);mask-image:var(--i-collapse)}",
  // Segmented controls: the view (Recent / Projects) and the layer (All / Mine / Team).
  ".seg{display:inline-flex;flex:none;height:32px;padding:2px;gap:2px;border-radius:8px;background:var(--soft)}",
  ".seg button{height:28px;padding:0 10px;border:0;border-radius:6px;background:transparent;color:var(--muted);font-size:12.5px;line-height:28px;font-weight:500;white-space:nowrap}",
  ".seg button:hover:not(:disabled){color:var(--fg)}",
  ".seg button[aria-pressed=true]{background:var(--seg-on);color:var(--fg);box-shadow:0 0 0 1px var(--hair),0 1px 2px rgba(0,0,0,.1)}",
  ".seg.sm{height:28px;margin-left:8px}.seg.sm button{height:24px;line-height:24px;padding:0 8px;font-size:12px}",
  ".seg button:disabled{cursor:not-allowed}",
  // Underline tabs: the view switch on a phone, under the toolbar.
  ".tabs{display:none;gap:16px;height:32px;align-items:stretch}",
  ".tabs button{border:0;background:transparent;padding:0;font-size:13px;font-weight:500;color:var(--muted);box-shadow:inset 0 -2px 0 transparent}",
  ".tabs button[aria-pressed=true]{color:var(--fg);font-weight:600;box-shadow:inset 0 -2px 0 var(--acc)}",
  ".tabs button:focus-visible{outline-offset:-2px}",
  // Toolbar: search with Search inside it, the layer control, the project pill.
  ".tb{display:flex;gap:8px;margin-top:8px;min-width:0}",
  ".field{flex:1;display:flex;align-items:center;gap:8px;height:32px;min-width:0;padding:0 3px 0 10px;border:1px solid var(--line);border-radius:8px;background:var(--bg2)}",
  ".field>svg{flex:none;color:var(--muted)}",
  ".field input{flex:1;min-width:0;align-self:stretch;padding:0;border:0;outline:0;background:transparent;font-size:13px}",
  ".field input::placeholder{color:var(--muted);opacity:1}",
  ".go{flex:none;height:24px;padding:0 10px;border:0;border-radius:5px;background:var(--soft);color:var(--fg);font-size:12px;font-weight:500;box-shadow:inset 0 0 0 1px var(--hair)}",
  ".go:hover:not(:disabled){background:color-mix(in srgb,var(--fg) 12%,transparent)}",
  // The project picker is a pill with its own chevron: a 10px stroke in the muted text color
  // (a mask painted with var(--muted), so it follows the host), 10px from the right edge.
  ".sel{position:relative;display:inline-flex;flex:none;min-width:0;max-width:40%}.sel>select{flex:1}",
  ".sel::after{content:'';position:absolute;right:10px;top:50%;width:10px;height:10px;margin-top:-5px;pointer-events:none;background:var(--muted);-webkit-mask:var(--chev) center/10px 10px no-repeat;mask:var(--chev) center/10px 10px no-repeat}",
  ".sel:has(>select[hidden]){display:none}",
  "select{-webkit-appearance:none;appearance:none;field-sizing:content;height:32px;min-width:0;max-width:100%;padding:0 26px 0 10px;border:1px solid var(--line);border-radius:8px;background:var(--bg2);font-size:12.5px;cursor:pointer;text-overflow:ellipsis;white-space:nowrap}",
  // Status line: only while there is something to say (an error, a nudge). Otherwise it is read to screen readers only.
  ".notice{margin:8px 0 0;font-size:12px;line-height:16px;color:var(--fg)}",
  // The list: two-line rows split by hairlines, edge to edge.
  ".list{margin:12px -12px -12px;border-top:1px solid var(--hair);transition:opacity .12s}",
  ".list[aria-busy=true]{opacity:.6}",
  ".row+.row{border-top:1px solid var(--hair)}",
  ".hit{display:block;width:100%;margin:0;padding:8px 12px;border:0;border-radius:0;background:transparent;color:inherit;text-align:left;transition:background-color .12s}",
  ".hit:focus-visible{outline-offset:-2px}",
  ".row:not(.selected)>.hit:hover{background:color-mix(in srgb,var(--fg) 3%,transparent)}",
  ".l1{display:block;font-size:13px;line-height:20px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
  ".l2{display:flex;align-items:center;gap:8px;margin-top:2px;height:16px;min-width:0}",
  ".meta{flex:0 1 auto;min-width:4ch;font-size:12px;line-height:16px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
  // Chips that do not fit fold into the +N count (the page drops them whole), so none is cut mid-word.
  ".chips{display:flex;gap:4px;flex:0 1000 auto;min-width:0;overflow:hidden}",
  ".chip{flex:none;max-width:24ch;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;line-height:16px;height:16px;padding:0 6px;border-radius:4px;color:var(--muted);background:var(--soft)}",
  ".chip.p{color:var(--chip-ink);background:color-mix(in srgb,var(--acc-ink) 11%,transparent)}",
  ".chip.more{background:transparent;padding:0 2px}",
  // A held memory: one quiet line, not selectable.
  ".held-t{display:flex;align-items:center;gap:8px;padding:8px 12px;color:var(--muted);font-size:12.5px;line-height:20px;min-width:0}",
  ".held-t>span:last-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
  ".ic{flex:none;width:14px;height:14px;background:currentColor;-webkit-mask:var(--i-hidden) center/14px no-repeat;mask:var(--i-hidden) center/14px no-repeat}",
  // The selected row opens in place: accent edge, tinted, meta on top, the full text, then the actions.
  ".row.selected{background:var(--tint);box-shadow:inset 2px 0 0 var(--acc)}",
  ".row.selected>.hit{padding:12px 12px 0}",
  ".row.selected .l1{display:none}",
  ".row.selected .l2{margin:0;height:auto;flex-wrap:wrap;row-gap:4px}.row.selected .chips{flex-wrap:wrap;overflow:visible}",
  ".row.selected .meta{color:color-mix(in srgb,var(--muted) 82%,var(--fg))}",
  ".detail{padding:8px 12px 12px}",
  "#selection{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font:inherit;font-size:13px;line-height:20px;max-height:420px;overflow:auto}",
  // The confirmation sits beside the buttons when it fits, else on its own line under them.
  ".acts{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:12px;min-width:0}",
  ".add{display:contents}",
  ".added{flex:1 1 auto;font-size:12px;line-height:16px;color:var(--muted)}",
  ".btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:32px;padding:0 12px;border-radius:8px;border:1px solid var(--line);background:transparent;color:var(--fg);font-size:13px;font-weight:500;white-space:nowrap;transition:border-color .12s,background-color .12s}",
  ".btn::before{content:'';flex:none;width:12px;height:12px;background:currentColor;-webkit-mask:var(--ic) center/12px no-repeat;mask:var(--ic) center/12px no-repeat}",
  "#ask{--ic:var(--i-send)}#full{--ic:var(--i-doc)}#share{--ic:var(--i-plus)}#share[data-added=true]::before{display:none}",
  ".btn:hover:not(:disabled){border-color:var(--acc-ink)}",
  ".btn.pri{background:var(--acc);border-color:var(--acc);color:var(--acc-fg);font-weight:600}",
  ".btn.pri:hover:not(:disabled){background:var(--acc-hi);border-color:var(--acc-hi)}",
  ".btn.quiet{border-color:transparent;color:var(--acc-ink);padding:0 8px}",
  ".btn.quiet:hover:not(:disabled){border-color:transparent;text-decoration:underline;text-underline-offset:3px}",
  // Disabled reads as disabled in both themes: a flat neutral fill, muted text, no accent.
  "button:disabled,.btn.pri:disabled{background:color-mix(in srgb,var(--fg) 6%,var(--bg));border-color:color-mix(in srgb,var(--fg) 10%,transparent);color:color-mix(in srgb,var(--muted) 80%,var(--bg));font-weight:400;cursor:not-allowed}",
  ".seg button:disabled,.tabs button:disabled{background:transparent;box-shadow:none}",
  ".btn.quiet:disabled{background:transparent;border-color:transparent;color:var(--muted)}",
  // Empty, error and loading states, compact.
  ".state{padding:16px 12px}.state strong{display:block;font-size:13px;line-height:20px;font-weight:600}.state p{margin:0;font-size:12px;line-height:16px;color:var(--muted)}",
  ".status{margin:0;padding:8px 12px 0;font-size:12px;line-height:16px;color:var(--muted)}",
  ".skel{padding:8px 12px}.skel+.skel{border-top:1px solid var(--hair)}.skel i{display:block;height:10px;margin:5px 0;border-radius:4px;background:var(--skel)}.skel i+i{height:8px;margin:8px 0 4px}",
  "pre.raw{margin:0;padding:8px 12px 12px;white-space:pre-wrap;overflow-wrap:anywhere;font:inherit;font-size:12px;line-height:18px;color:var(--muted);max-height:420px;overflow:auto}",
  // Shown only while the document is taller than the frame and not yet scrolled to its end. Fixed, so it never changes the page height.
  "#more{position:fixed;left:0;right:0;bottom:0;padding:26px 0 8px;text-align:center;font-size:12px;color:var(--muted);pointer-events:none;background:linear-gradient(to bottom,transparent,var(--bg) 65%)}",
  "@media(prefers-reduced-motion:reduce){*{transition:none!important}}",
  // Phone: the toolbar wraps (search, then layer and project), the view switch moves under it as
  // underline tabs, the open row stacks its actions full width, and every target is 44px.
  "@media(max-width:479px){.hd{height:36px}.hd .seg{display:none}.ibtn{width:36px;height:36px;margin:-4px -4px -4px 0}",
  ".tb{flex-wrap:wrap}.field{flex:1 1 100%;height:44px;padding-right:5px;border-radius:10px}.field input{font-size:15px}.go{height:32px;padding:0 12px;font-size:13px;border-radius:7px}",
  ".tb .seg{flex:1;height:44px;padding:3px;border-radius:10px}.tb .seg button{flex:1;height:38px;line-height:38px;padding:0 12px;font-size:13.5px;border-radius:7px}",
  ".sel{max-width:50%}select{height:44px;border-radius:10px;padding:0 30px 0 12px;font-size:13.5px}.sel::after{right:12px}",
  ".tabs{display:flex;height:44px;gap:24px;margin-top:4px}.tabs button{font-size:14px}",
  ".list{margin-top:0}.hit,.held-t,.skel{padding:12px}.l1{font-size:14px}.row.selected>.hit{padding:12px 12px 0}",
  ".acts{flex-wrap:wrap}.btn{height:44px;border-radius:10px;font-size:14px}#ask{flex:1 1 100%}#full{flex:1 1 0}#share{flex:1 1 100%}.added{flex-basis:100%;margin-top:-6px;text-align:center}}",
].join("");
