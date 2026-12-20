// Helpers shared by the setup flow (main.ts) and the Connection details
// window (details.ts). The webview only ever handles URLs and booleans -
// tokens stay in the Rust core.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { t } from "./i18n";
import { teamCardKeys, type ConnectionRole } from "./connection-role";

export interface ConnectionDetails {
  workerUrl: string;
  mcpUrl: string;
  /** True only when setup provisioned in team mode; absent reads as personal. */
  teamMode: boolean;
}

export interface ToolStatus {
  claudeCode: boolean;
  cursor: boolean;
  devin: boolean;
  codex: boolean;
  opencode: boolean;
  /** A new enough `node` resolves on this computer; the session hooks need it. */
  nodeAvailable: boolean;
  /** MB the first Connect with saving on will download, or null when none. */
  nodeDownloadMb: number | null;
  /** Why automatic saving cannot be set up here at all (nothing would be
   *  downloaded): an old macOS or Linux, or a runtime that did not work. */
  nodeBlocked: NodeBlocked | null;
}

export type NodeBlocked = "macTooOld" | "linuxTooOld" | "other";

/** What `connect_tool` did with the session hooks once MCP was connected. */
export type HooksOutcome =
  | "notRequested"
  | "installed"
  /** The one-time download did not get through; clicking Connect again retries it. */
  | "runtimeOffline"
  /** This computer cannot run it, so nothing was downloaded and retrying changes nothing. */
  | "runtimeNeedsNewerMac"
  | "runtimeNeedsNewerLinux"
  | "runtimeCantRun"
  /** Worth another click. */
  | "failed"
  /** A settings file the app will not touch; retrying changes nothing. */
  | "needsAttention"
  | "otherBrain";

/** `hooks-runtime-progress`: the one-time download behind automatic saving. */
interface RuntimeProgress {
  tool: string;
  received: number;
  total: number;
}

/** The row's line while that download runs. */
export function settingUpMessage(received: number, total: number): string {
  const mb = String(Math.max(1, Math.ceil(total / 1_000_000)));
  if (total <= 0 || received <= 0) return t("tools.runtimeSettingUp", { mb });
  const percent = String(Math.min(100, Math.floor((received * 100) / total)));
  return t("tools.runtimeProgress", { percent, mb });
}

/** Sentence shown under a tool row after a successful Connect. */
export function connectedMessage(hooks: HooksOutcome): string {
  switch (hooks) {
    case "installed":
      return t("tools.doneWithHooks");
    case "runtimeOffline":
      return t("tools.hooksOffline");
    case "runtimeNeedsNewerMac":
      return t("tools.hooksNeedsNewerMac");
    case "runtimeNeedsNewerLinux":
      return t("tools.hooksNeedsNewerLinux");
    case "runtimeCantRun":
      return t("tools.hooksCantRun");
    case "failed":
      return t("tools.hooksFailed");
    case "needsAttention":
      return t("tools.hooksNeedsAttention");
    case "otherBrain":
      return t("tools.hooksOtherBrain");
    default:
      return t("tools.doneRestart");
  }
}

/** Hooks outcomes where this computer cannot do automatic saving at all. */
export function blockedBy(hooks: HooksOutcome): NodeBlocked | null {
  switch (hooks) {
    case "runtimeNeedsNewerMac":
      return "macTooOld";
    case "runtimeNeedsNewerLinux":
      return "linuxTooOld";
    case "runtimeCantRun":
      return "other";
    default:
      return null;
  }
}

/** The line under the checkbox once automatic saving cannot be set up here. */
export function blockedNote(why: NodeBlocked): string {
  switch (why) {
    case "macTooOld":
      return t("tools.saveSessionsNeedsMac");
    case "linuxTooOld":
      return t("tools.saveSessionsNeedsLinux");
    default:
      return t("tools.saveSessionsCantRun");
  }
}

export interface CliStatus {
  /** The `brain` command is already set up: found in the person's shell, or
   *  installed by this app earlier. */
  installed: boolean;
  /** Where the app's own copy is, when that is the only one. */
  appLocation: string | null;
}

/** `install_cli`: how installing the `brain` command ended. */
export type CliInstall =
  | {
      status: "installed";
      location: string;
      /** The person's own shell finds it without being told where it is. */
      reachable: boolean;
    }
  /** The download did not get through; trying again can work. */
  | { status: "offline" }
  /** This computer cannot run it, so nothing was downloaded; retrying changes nothing. */
  | { status: "needsNewerMac" }
  | { status: "needsNewerLinux" }
  | { status: "cantRun" }
  /** Worth another click. */
  | { status: "failed" };

/** The sentence under the CLI row once its install has ended. */
export function cliInstallMessage(result: CliInstall): string {
  switch (result.status) {
    case "installed":
      return result.reachable
        ? t("tools.cliDone")
        : t("tools.cliDoneHere", { location: result.location });
    case "offline":
      return t("tools.cliOffline");
    case "needsNewerMac":
      return t("tools.cliNeedsMac");
    case "needsNewerLinux":
      return t("tools.cliNeedsLinux");
    case "cantRun":
      return t("tools.cliCantRun");
    default:
      return t("tools.cliFailed");
  }
}

/** Whether another click on the CLI row can end differently. */
export function cliCanRetry(result: CliInstall): boolean {
  return result.status === "offline" || result.status === "failed";
}

/** `connect_cli`: written, or paused because the file names another brain. */
type CliConnect = { status: "written"; path: string } | { status: "otherBrain"; host: string };

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  children: (Node | string)[] = [],
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    el.setAttribute(key, value);
  }
  el.append(...children);
  return el;
}

import { ICON_PATHS, type IconName } from "./icons";

// Re-exported: `shared.ts` stays the import site for everything icon-related.
export type { IconName };

/**
 * One inline SVG, sized by class and coloured by whatever it sits in.
 *
 * Always `aria-hidden`: every icon in this app sits beside the sentence it
 * illustrates, so announcing it would read the same idea twice - and the two
 * places where the mark carries state on its own (the checklist rows) already
 * publish that state as a live-region sentence of their own.
 */
export function icon(name: IconName, cls = "icon"): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  // Keeps the svg out of the tab order in the browsers that still put it in.
  svg.setAttribute("focusable", "false");
  svg.setAttribute("class", cls);
  svg.innerHTML = ICON_PATHS[name];
  return svg;
}

export async function copyText(text: string, button?: HTMLButtonElement) {
  await invoke("copy_text", { text });
  if (button) {
    const original = button.textContent;
    button.textContent = t("common.copied");
    button.disabled = true;
    setTimeout(() => {
      button.textContent = original;
      button.disabled = false;
    }, 1400);
  }
}

/// A small status pill shown next to a row title. `on` renders it green.
export function badge(text: string, on = false): HTMLElement {
  return h("span", { class: on ? "badge on" : "badge" }, [text]);
}

export function urlCard(label: string, desc: string, value: string): HTMLElement {
  const copyBtn = h("button", { class: "btn-secondary" }, [t("common.copy")]);
  copyBtn.addEventListener("click", () => void copyText(value, copyBtn));
  return h("div", { class: "card url-card" }, [
    h("div", { class: "url-label" }, [label]),
    h("div", { class: "url-desc" }, [desc]),
    h("div", { class: "url-line" }, [h("div", { class: "url-value" }, [value]), copyBtn]),
  ]);
}

/// A password on screen, with a Copy button and no description - the label
/// carries the whole meaning, and it changes with the state (see #235 §4.1,
/// where the same value is "not in use").
///
/// Deliberately separate from `urlCard`: once a password change lands, nothing
/// can read that password back - not this app, not Cloudflare, not Wrangler -
/// so every screen that reports what happened has to carry it. This is the card
/// that does that, and there is no Email button anywhere near it.
export function secretCard(label: string, value: string): HTMLElement {
  const copyBtn = h("button", { class: "btn-secondary" }, [t("common.copy")]);
  copyBtn.addEventListener("click", () => void copyText(value, copyBtn));
  // The feature edge is not decoration here: on every screen this card appears
  // on, it is the only thing that cannot be recovered if the window is closed,
  // and it was previously indistinguishable from the two address cards beside
  // it - which are both recoverable and not secret.
  return h("div", { class: "card url-card card--feature" }, [
    h("div", { class: "url-label" }, [label]),
    h("div", { class: "url-line" }, [h("div", { class: "url-value" }, [value]), copyBtn]),
  ]);
}

/// The two URL cards used on the final setup screen AND in Connection details.
export function detailCards(details: ConnectionDetails): HTMLElement[] {
  return [
    urlCard(t("details.addressLabel"), t("details.addressDesc"), details.workerUrl),
    urlCard(t("details.mcpLabel"), t("details.mcpDesc"), details.mcpUrl),
  ];
}

/// Shown when setup chose team mode - on the setup's last screen and in the
/// Connection pane. Pure copy: what this role can do that the others cannot,
/// and where to do it. Administration itself lives in the dashboard's Team
/// panel, so there is nothing to invoke here.
///
/// The role is a parameter rather than something this function works out,
/// because it is derived from a probe the caller makes and must never be
/// cached: a member promoted to admin next month has to see the admin card the
/// next time they connect, not the one written on install day.
export function teamCard(role: ConnectionRole): HTMLElement {
  const keys = teamCardKeys(role);
  // `connection-role.ts` imports nothing - that is what makes it testable
  // outside a webview - so it cannot name `t`'s key type and returns plain
  // strings. Both keys are `details.*` by construction, and
  // test/unit/connection-role.test.ts asserts that prefix on all three roles;
  // the catalogs themselves are checked by test/unit/installer-i18n-parity.
  const key = (path: string) => path as `details.${string}`;
  // Both call sites deliberately place this above the address cards because it
  // is what the reader is expected to act on; the feature edge makes that
  // ordering visible instead of leaving it to be inferred from position.
  return h("div", { class: "card url-card card--feature" }, [
    h("div", { class: "url-label" }, [t(key(keys.label))]),
    h("div", { class: "url-desc" }, [t(key(keys.body))]),
  ]);
}

export function copyBothButton(details: ConnectionDetails): HTMLButtonElement {
  const btn = h("button", { class: "btn-ghost" }, [t("common.copyBoth")]);
  btn.addEventListener("click", () =>
    void copyText(
      `${t("details.addressLabel")}: ${details.workerUrl}\n${t("details.mcpLabel")}: ${details.mcpUrl}`,
      btn,
    ),
  );
  return btn;
}

export function emailButton(details: ConnectionDetails): HTMLButtonElement {
  const btn = h("button", { class: "btn-ghost" }, [t("common.emailDetails")]);
  btn.addEventListener("click", () => {
    const subject = encodeURIComponent(t("email.subject"));
    const body = encodeURIComponent(
      `${t("email.bodyAddress")}\n${details.workerUrl}\n\n${t("email.bodyMcp")}\n${details.mcpUrl}\n`,
    );
    void invoke("open_external", { url: `mailto:?subject=${subject}&body=${body}` });
  });
  return btn;
}

/// One-click connect rows for screen 5 and the details window.
export function toolRows(details: ConnectionDetails, tools: ToolStatus): HTMLElement {
  const container = h("div", { class: "card" });

  // Checked by default; the hint beneath says plainly that conversation text
  // goes to the person's own brain, and unticking it before Connect opts out.
  const saveSessions = h("input", { type: "checkbox", id: "save-sessions", checked: "" });
  const optIn = h("div", { class: "opt-in" }, [
    h("label", { class: "opt-in-label", for: "save-sessions" }, [
      saveSessions,
      h("span", {}, [t("tools.saveSessions")]),
    ]),
    h("div", { class: "row-sub" }, [t("tools.saveSessionsHint")]),
  ]);
  // Removed once a Connect has set automatic saving up (the download is done),
  // and hidden while the box is unticked (nothing will be downloaded).
  const downloadNote = tools.nodeDownloadMb
    ? h("div", { class: "row-sub" }, [t("tools.saveSessionsDownload", { mb: String(tools.nodeDownloadMb) })])
    : null;
  if (downloadNote) {
    optIn.append(downloadNote);
    saveSessions.addEventListener("change", () => {
      downloadNote.hidden = !saveSessions.checked;
    });
  }
  // When this computer cannot do automatic saving at all (an old macOS, a
  // runtime that does not work here) the box is off and says why, instead of
  // promising a download that would fail. Applied up front when known, and
  // after a Connect finds out.
  const blockSaving = (why: NodeBlocked) => {
    saveSessions.checked = false;
    saveSessions.disabled = true;
    downloadNote?.remove();
    optIn.querySelector(".opt-in-blocked")?.remove();
    optIn.append(h("div", { class: "row-sub row-note opt-in-blocked" }, [blockedNote(why)]));
  };
  if (tools.nodeBlocked) blockSaving(tools.nodeBlocked);

  const localTool = (title: string, id: string, installed: boolean) => {
    const sub = h("div", { class: "row-sub" }, [
      installed ? t("tools.autoSetup") : t("tools.notOnComputer"),
    ]);
    const actions = h("div", { class: "row-actions" });
    if (installed) {
      const btn = h(
        "button",
        { class: "btn-secondary", "aria-label": `${t("common.connect")} ${title}` },
        [t("common.connect")],
      );
      // When the app could not update the tool's settings, the link can still
      // be pasted by hand: this button appears beside Connect then.
      let copyFallback: HTMLButtonElement | null = null;
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        btn.textContent = t("common.connecting");
        sub.classList.remove("row-note");
        copyFallback?.remove();
        copyFallback = null;
        // Only the first Connect with saving on, on a computer without Node.js,
        // downloads anything; this row shows it while it runs. There is one
        // download at a time, so a Connect that waits for another tool's shows
        // that one's progress too, whichever row started it.
        const wantsHooks = saveSessions.checked;
        let unlisten: (() => void) | undefined;
        try {
          unlisten = await listen<RuntimeProgress>("hooks-runtime-progress", (e) => {
            if (!wantsHooks) return;
            sub.textContent = settingUpMessage(e.payload.received, e.payload.total);
          });
          const result = await invoke<{ hooks: HooksOutcome }>("connect_tool", {
            tool: id,
            installHooks: wantsHooks,
          });
          sub.textContent = connectedMessage(result.hooks);
          // MCP is connected either way. The button stays live so the person
          // can tick "Save my sessions automatically" afterwards, or retry the
          // automatic saving part (a failed download included), and click again.
          const warn = result.hooks !== "notRequested" && result.hooks !== "installed";
          sub.classList.toggle("row-note", warn);
          btn.textContent = t("tools.connectAgain");
          btn.setAttribute("aria-label", `${t("tools.connectAgain")} ${title}`);
          btn.disabled = false;
          if (result.hooks === "installed") downloadNote?.remove();
          const blocked = blockedBy(result.hooks);
          if (blocked) blockSaving(blocked);
        } catch (e) {
          btn.textContent = t("common.connect");
          btn.disabled = false;
          sub.textContent = String(e);
          sub.classList.add("row-note");
          copyFallback = h(
            "button",
            { class: "btn-ghost", "aria-label": `${t("common.copyLink")} ${title}` },
            [t("common.copyLink")],
          );
          const fallback = copyFallback;
          fallback.addEventListener("click", () => void copyText(details.mcpUrl, fallback));
          actions.append(fallback);
        } finally {
          unlisten?.();
        }
      });
      actions.append(btn);
    } else {
      const copy = h(
        "button",
        { class: "btn-ghost", "aria-label": `${t("common.copyLink")} ${title}` },
        [t("common.copyLink")],
      );
      copy.addEventListener("click", () => void copyText(details.mcpUrl, copy));
      actions.append(copy);
    }
    return h("div", { class: "row" }, [
      h("div", {}, [
        h("div", { class: "row-title" }, [
          title,
          badge(installed ? t("common.ready") : t("common.notFound"), installed),
        ]),
        sub,
      ]),
      actions,
    ]);
  };

  const cliRow = () => {
    const cliTitle = t("tools.cliTitle");
    const sub = h("div", { class: "row-sub" }, [t("tools.cliSub")]);
    const actions = h("div", { class: "row-actions" });
    const setupBtn = h(
      "button",
      { class: "btn-secondary", "aria-label": `${t("tools.setupCli")} ${cliTitle}` },
      [t("tools.setupCli")],
    );
    actions.append(setupBtn);
    const row = h("div", { class: "row" }, [
      h("div", {}, [h("div", { class: "row-title" }, [cliTitle]), sub]),
      actions,
    ]);

    void (async () => {
      let status: CliStatus;
      try {
        status = await invoke<CliStatus>("detect_cli");
      } catch {
        status = { installed: false, appLocation: null };
      }

      // After the config file is written: set the command up if it is not yet.
      const finishSetup = async () => {
        if (status.installed) {
          setupBtn.textContent = t("common.connected");
          sub.textContent = status.appLocation
            ? t("tools.cliDoneHere", { location: status.appLocation })
            : t("tools.cliDone");
          return;
        }

        setupBtn.textContent = t("tools.installing");
        sub.textContent = t("tools.cliInstalling");
        // The one-time download, when this computer needs one, is the same
        // one the session hooks use; "cli" marks it as this row's.
        let unlisten: (() => void) | undefined;
        try {
          unlisten = await listen<RuntimeProgress>("hooks-runtime-progress", (e) => {
            if (e.payload.tool === "cli") {
              sub.textContent = settingUpMessage(e.payload.received, e.payload.total);
            }
          });
        } catch {
          // Without progress the row still says it is installing.
        }
        let result: CliInstall = { status: "failed" };
        try {
          result = await invoke<CliInstall>("install_cli");
        } catch {
          // Stays "failed": worth another click.
        } finally {
          unlisten?.();
        }

        sub.textContent = cliInstallMessage(result);
        if (result.status === "installed") {
          setupBtn.textContent = t("tools.installed");
          return;
        }
        // The connection details are saved either way. When trying again can
        // work the button says so; when it cannot, it says that instead.
        sub.classList.add("row-note");
        if (cliCanRetry(result)) {
          setupBtn.textContent = t("common.tryAgain");
          setupBtn.disabled = false;
        } else {
          setupBtn.textContent = t("tools.notAvailable");
        }
      };

      const runSetup = async (force: boolean) => {
        setupBtn.disabled = true;
        setupBtn.textContent = t("tools.settingUp");
        actions.replaceChildren(setupBtn);
        row.classList.remove("row--ask");
        sub.classList.remove("row-note");
        let result: CliConnect;
        try {
          result = await invoke<CliConnect>("connect_cli", { force });
        } catch (e) {
          setupBtn.disabled = false;
          setupBtn.textContent = t("tools.setupCli");
          sub.textContent = String(e);
          return;
        }

        if (result.status === "otherBrain") {
          // The shared settings file names another Second Brain: nothing was
          // written. Ask, in plain words, before moving it.
          const switchBtn = h("button", { class: "btn-secondary" }, [t("tools.cliSwitch")]);
          const keepBtn = h("button", { class: "btn-ghost" }, [t("tools.cliKeep")]);
          switchBtn.addEventListener("click", () => {
            switchBtn.disabled = true;
            keepBtn.disabled = true;
            void runSetup(true);
          });
          keepBtn.addEventListener("click", () => {
            row.classList.remove("row--ask");
            setupBtn.disabled = false;
            setupBtn.textContent = t("tools.setupCli");
            actions.replaceChildren(setupBtn);
            sub.textContent = t("tools.cliKept");
          });
          sub.replaceChildren(
            t("tools.cliOtherBrain", { host: result.host }),
            h("div", { class: "row-sub-note" }, [t("tools.cliOtherBrainHooks")]),
          );
          actions.replaceChildren(switchBtn, keepBtn);
          row.classList.add("row--ask");
          return;
        }

        await finishSetup();
      };

      setupBtn.addEventListener("click", () => void runSetup(false));
    })();

    return row;
  };

  const webTool = (title: string, settingsUrl: string) => {
    const copy = h(
      "button",
      { class: "btn-secondary", "aria-label": `${t("common.copyLink")} ${title}` },
      [t("common.copyLink")],
    );
    copy.addEventListener("click", () => void copyText(details.mcpUrl, copy));
    const open = h(
      "button",
      { class: "btn-ghost", "aria-label": `${t("common.openSettings")} ${title}` },
      [t("common.openSettings")],
    );
    open.addEventListener("click", () => void invoke("open_external", { url: settingsUrl }));
    return h("div", { class: "row" }, [
      h("div", {}, [
        h("div", { class: "row-title" }, [title]),
        h("div", { class: "row-sub" }, [t("tools.pasteInSettings")]),
      ]),
      h("div", { class: "row-actions" }, [copy, open]),
    ]);
  };

  container.append(
    optIn,
    localTool(t("tools.claudeCode"), "claude-code", tools.claudeCode),
    localTool(t("tools.cursor"), "cursor", tools.cursor),
    localTool(t("tools.devin"), "devin", tools.devin),
    localTool(t("tools.codex"), "codex", tools.codex),
    localTool(t("tools.opencode"), "opencode", tools.opencode),
    cliRow(),
    webTool(t("tools.chatgpt"), "https://chatgpt.com/#settings/Connectors"),
    webTool(t("tools.claudeWeb"), "https://claude.ai/settings/connectors"),
  );
  return container;
}

interface IntegrationStatus {
  provider: string;
  name: string;
  connected: boolean;
  category: string | null;
  workspaceName: string | null;
}

// Grouping mirrors the dashboard's own integrations screen, so the two surfaces
// read the same way. The order is fixed rather than discovered, so the list does
// not reshuffle as providers connect.
const CATEGORY_ORDER = ["knowledge", "calendar", "email"] as const;

function categoryLabel(id: string): string {
  if (id === "knowledge") return t("integrations.categoryKnowledge");
  if (id === "calendar") return t("integrations.categoryCalendar");
  if (id === "email") return t("integrations.categoryEmail");
  return t("integrations.categoryOther");
}

/// One provider inside a category: status on the left, what you can do on the
/// right. Connecting happens in the dashboard (it needs a secret pasted), so the
/// desktop app deep-links there rather than duplicating those forms.
function providerRow(status: IntegrationStatus): HTMLElement {
  const title = h("div", { class: "row-title" }, [status.name]);
  const sub = h("div", { class: "row-sub" }, []);
  const actions = h("div", { class: "row-actions" });

  if (status.connected) {
    title.append(badge(t("common.connected"), true));
    sub.textContent = status.workspaceName
      ? t("integrations.connectedTo", { workspace: status.workspaceName })
      : t("integrations.connectedPlain");
    // Only Notion has a desktop-side sync command; everything else syncs on the
    // Worker's own schedule, so offering a button here would be a lie.
    if (status.provider === "notion") {
      const sync = h("button", { class: "btn-secondary" }, [t("integrations.syncNow")]);
      sync.addEventListener("click", async () => {
        sync.disabled = true;
        sync.textContent = t("integrations.syncing");
        try {
          sub.textContent = await invoke<string>("sync_notion");
        } catch (e) {
          sub.textContent = String(e);
        } finally {
          sync.disabled = false;
          sync.textContent = t("integrations.syncNow");
        }
      });
      actions.append(sync);
    }
    const manage = h("button", { class: "btn-ghost" }, [t("integrations.manage")]);
    manage.addEventListener("click", () => void invoke("open_dashboard_integrations"));
    actions.append(manage);
  } else {
    const setup = h("button", { class: "btn-secondary" }, [t("integrations.setUp")]);
    setup.addEventListener("click", () => void invoke("open_dashboard_integrations"));
    actions.append(setup);
  }

  return h("div", { class: "row" }, [h("div", {}, [title, sub]), actions]);
}

/// Renders the category list, and swaps itself for that category's providers
/// when one is chosen. Drilling in keeps the window short: without it the list
/// would be every provider at once, which is what made this panel long.
function renderIntegrationBrowser(host: HTMLElement, all: IntegrationStatus[]): void {
  const groups = new Map<string, IntegrationStatus[]>();
  for (const item of all) {
    const key = item.category ?? "other";
    const bucket = groups.get(key);
    if (bucket) bucket.push(item);
    else groups.set(key, [item]);
  }
  const ordered = [...groups.keys()].sort((a, b) => {
    const ai = CATEGORY_ORDER.indexOf(a as (typeof CATEGORY_ORDER)[number]);
    const bi = CATEGORY_ORDER.indexOf(b as (typeof CATEGORY_ORDER)[number]);
    return (ai < 0 ? CATEGORY_ORDER.length : ai) - (bi < 0 ? CATEGORY_ORDER.length : bi);
  });

  // Everything is on screen at once under its category heading. An earlier
  // version made each category a tappable row you drilled into, which meant a
  // hidden second level with nothing on screen to say how to get back out.
  const blocks: HTMLElement[] = [];
  for (const id of ordered) {
    blocks.push(h("div", { class: "group-head" }, [categoryLabel(id)]));
    blocks.push(...(groups.get(id) ?? []).map(providerRow));
  }
  host.replaceChildren(...blocks);
}

export function integrationRows(details: ConnectionDetails): HTMLElement {
  const container = h("div", { class: "card" });

  const extGet = h("button", { class: "btn-secondary" }, [t("integrations.getExtension")]);
  extGet.addEventListener("click", () =>
    void invoke("open_external", {
      url: "https://github.com/rahilp/second-brain-browser-extension",
    }),
  );
  const extCopy = h("button", { class: "btn-ghost" }, [t("common.copyAddress")]);
  extCopy.addEventListener("click", () => void copyText(details.workerUrl, extCopy));
  const extension = h("div", { class: "row" }, [
    h("div", {}, [
      h("div", { class: "row-title" }, [t("integrations.extensionTitle")]),
      h("div", { class: "row-sub" }, [t("integrations.extensionSub")]),
    ]),
    h("div", { class: "row-actions" }, [extGet, extCopy]),
  ]);

  const obsidianActions = h("div", { class: "row-actions" });
  const obsidian = h("div", { class: "row" }, [
    h("div", {}, [
      h("div", { class: "row-title" }, [t("integrations.obsidianTitle")]),
      h("div", { class: "row-sub" }, [t("integrations.obsidianSub")]),
    ]),
    obsidianActions,
  ]);
  void (async () => {
    const installed = await invoke<boolean>("detect_obsidian").catch(() => false);
    const open = h("button", { class: "btn-secondary" }, [
      installed ? t("integrations.openObsidian") : t("integrations.getPlugin"),
    ]);
    open.addEventListener("click", () =>
      void invoke("open_external", {
        url: installed
          ? "obsidian://show-plugin?id=second-brain-sync"
          : "https://community.obsidian.md/plugins/second-brain-sync",
      }),
    );
    const copy = h("button", { class: "btn-ghost" }, [t("common.copyAddress")]);
    copy.addEventListener("click", () => void copyText(details.workerUrl, copy));
    obsidianActions.append(open, copy);
  })();

  // Worker-side integrations are discovered from the Worker rather than listed
  // here, so providers added to the Worker (calendar, email) show up without a
  // desktop release. Grouped by category and drilled into, which keeps this
  // panel short as the provider list grows.
  const integrations = h("div", {});
  void (async () => {
    try {
      const list = await invoke<IntegrationStatus[]>("integration_status");
      if (list.length) renderIntegrationBrowser(integrations, list);
    } catch {
      /* offline: the rest of the panel still works */
    }
  })();

  // Apps are installed on this computer; everything below is connected to the
  // Worker. Both get a heading so neither looks like a loose row.
  container.append(
    h("div", { class: "group-head" }, [t("integrations.appsTitle")]),
    extension,
    obsidian,
    integrations,
  );
  return container;
}
