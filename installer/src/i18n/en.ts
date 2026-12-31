import type { Messages } from "./types";

export const en: Messages = {
  common: {
    continue: "Continue",
    back: "Back",
    copy: "Copy",
    copied: "Copied ✓",
    copyBoth: "Copy both",
    copyLink: "Copy link",
    copyAddress: "Copy address",
    connect: "Connect",
    connecting: "Connecting…",
    connected: "Connected ✓",
    openSettings: "Open settings",
    emailDetails: "Email these to myself",
    notNow: "Not now",
    tryAgain: "Try again",
    checking: "Checking…",
    ready: "Ready",
    notFound: "Not found",
    demoMode: "Demo mode",
    appTitle: "Second Brain",
    continueToCloudflare: "Continue to Cloudflare",
    continueToConnectionDetails: "Continue to connection details",
    trySetupAgain: "Try setup again",
    skipUpdateForNow: "Skip update for now",
  },
  settings: {
    title: "Settings",
    language: "Language",
    languageDesc: "Choose how the Second Brain app is displayed on this computer.",
    english: "English",
    italian: "Italiano",
  },
  settingsPanel: {
    title: "Advanced Settings",
    lede: "How your Second Brain remembers and recalls. Changes apply to your next search.",
    sectionRecall: "Recall",
    sectionRemember: "Remember",
    sectionHistory: "History and trash",
    sectionAi: "AI",
    sectionMatching: "Matching",
    custom: "Custom",
    customNote: "These values were set outside the app and don't match a preset. Picking a level below will replace them.",
    // Shown above the History and trash controls for anyone who can see but
    // not change them (4.0, UX-D.2).
    historyReadOnly: "Only the brain's owner or an admin can change how long the trash keeps memories or how many versions are kept.",
    // The shared lede above is wrong here (it promises "next search"). Trash
    // length and versions kept run on different schedules, so this says both.
    historyLede: "A new trash length applies at the next cleanup, usually overnight. A new versions-kept number applies to each memory the next time it changes; lowering it removes older versions then, and raising it does not bring back ones already removed.",
    reset: "Reset to default",
    save: "Save changes",
    cancel: "Cancel",
    unsaved: "{count} unsaved changes",
    unsavedOne: "1 unsaved change",
    saving: "Saving…",
    saved: "Saved",
    loadFailed: "We couldn't load Advanced Settings. Close this window and try again.",
    recency: {
      label: "How much recent memories outrank older ones",
      desc: "Older memories gradually lose ground to newer ones. This sets how steeply older memories lose ground, and how much protection settled, important memories get.",
      levels: {
        timeless: {
          name: "Timeless",
          notice: "Age barely matters. Good if your brain is mostly reference you want found regardless of when you saved it.",
        },
        balanced: {
          name: "Balanced",
          notice: "The default. Recent wins ties, but a strong old match still beats a weak new one.",
        },
        recent_first: {
          name: "Recent-first",
          notice: "Newer memories dominate. Good for fast-moving work, at the cost of burying older context.",
        },
      },
    },
    variety: {
      label: "Variety in results",
      desc: "When several memories say nearly the same thing, Second Brain can return all of them or spread the results out.",
      levels: {
        focused: { name: "Focused", notice: "The closest matches, even if a few repeat each other." },
        balanced: { name: "Balanced", notice: "The default." },
        varied: {
          name: "Varied",
          notice: "A wider spread of different memories. Some very close matches get dropped to make room.",
        },
      },
    },
    connections: {
      label: "How far to follow connections",
      desc: "Past direct matches, Second Brain can walk the links between memories and pull in what they connect to.",
      levels: {
        off: { name: "Off", notice: "Direct matches only." },
        nearby: { name: "Nearby", notice: "One step out. Surfaces obvious context you didn't search for." },
        extended: {
          name: "Extended",
          notice: "Two steps out. Richer context, and occasionally something you'd call a stretch.",
        },
      },
    },
    detail: {
      label: "How much detail comes back",
      desc: "Sets how much of each memory gets sent to your assistant.",
      levels: {
        compact: {
          name: "Compact",
          notice: "Short snippets. Leaves the most room in your assistant's context window.",
        },
        standard: { name: "Standard", notice: "The default. Full text for the top matches, snippets below." },
        full: { name: "Full", notice: "More of every memory. Best answers, uses noticeably more context." },
      },
    },
    duplicates: {
      label: "Blocking near-duplicate saves",
      desc: "When something very similar is already stored, Second Brain can block the save or let it through with a flag.",
      note: "Applies to new saves. Duplicates already in your brain aren't affected.",
      levels: {
        permissive: { name: "Permissive", notice: "Almost everything saves. Repeats accumulate." },
        standard: {
          name: "Standard",
          notice: "The default. Near-identical saves are blocked, similar ones flagged.",
        },
        strict: {
          name: "Strict",
          notice: "Blocks aggressively. Occasionally rejects a genuine update to something you already stored.",
        },
      },
    },
    compression: {
      label: "Compressing old memories",
      desc: "Each night, old memories you rarely recall can be folded into summaries so search stays sharp.",
      note: "Takes effect on tonight's run. Already-compressed memories stay compressed.",
      levels: {
        conservative: {
          name: "Conservative",
          notice: "Protects more. Your brain grows larger and searches get gradually slower.",
        },
        standard: {
          name: "Standard",
          notice: "The default. Important or frequently-recalled memories are never compressed.",
        },
        aggressive: {
          name: "Aggressive",
          notice: "Compresses sooner. Leaner brain, and detail in old memories is summarized away.",
        },
      },
    },
    trash: {
      label: "How long forgotten memories wait in the trash",
      desc: "A forgotten memory sits in the trash before it's removed for good, so you can still bring it back if you meant to keep it.",
      levels: {
        short: { name: "1 week", notice: "Removed for good after 7 days." },
        standard: { name: "2 weeks", notice: "The default. Removed for good after 14 days." },
        long: { name: "1 month", notice: "Removed for good after 30 days." },
        extended: { name: "3 months", notice: "Removed for good after 90 days." },
      },
    },
    versions: {
      label: "How many changes are kept per memory",
      desc: "Second Brain keeps a memory's past versions so an edit can be undone. Older versions fall off as new ones arrive.",
      levels: {
        brief: { name: "10", notice: "The last 10 changes to a memory are kept." },
        standard: { name: "20", notice: "The default. The last 20 changes to a memory are kept." },
        extended: { name: "50", notice: "The last 50 changes to a memory are kept." },
      },
    },
    model: {
      label: "Which AI model to use",
      desc: "Used for sorting, summarizing, and spotting contradictions in your memories. It is not used for search itself or for the insights Second Brain draws between memories, which have their own model below. Every model here runs on your own Cloudflare account.",
      sizeNote: "Larger models write better summaries and cost more neurons. Smaller ones are faster and cheaper.",
      neuronsNote: "Neurons are Cloudflare's usage unit for AI. Your plan includes a daily allowance.",
    },
    insightModel: {
      label: "Which AI model draws insights",
      desc: "Used only when Second Brain compares two memories and writes an insight about how they connect. The model above handles sorting, summarizing, and spotting contradictions.",
      sizeNote: "Larger models draw sharper insights and cost more neurons. Smaller ones are faster and cheaper.",
      defaultNote: "Comparing two memories is a harder judgment than summarizing one, so this defaults to a larger model than the one above. Since the comparison itself is short, it costs about the same.",
    },
    migration: {
      lede: "How your Second Brain reads your memories and matches them to what you ask for.",
      label: "How your memories are read",
      desc:
        "Each memory is read once when you save it, and searches are matched against that " +
        "reading. A different reader can match more precisely, but everything you have " +
        "already saved has to be read again first.",
      // Counted in memories, the same unit the progress line uses. The piece
      // count appears only where it is about the daily AI allowance, so the two
      // screens never present the same job in two different units.
      entries: "{entries} memories saved, all to be read again.",
      entriesOne: "1 memory saved, to be read again.",
      entriesNone: "No memories saved yet, so there is nothing to read again.",
      pickLabel: "How to read your memories",
      inUse: "{name} (in use now)",
      unknownValue: "Not yet known",
      storageWarning:
        "This is more than a free Cloudflare account can hold for a brain your " +
        "size. While the rebuild runs, both the old and new search data are kept " +
        "so you can still change your mind. That is when it would run out. " +
        "Saving new memories would start failing. A coarser option, or a paid " +
        "Cloudflare plan, avoids it.",
      pickNote:
        "Reading in more detail matches more precisely. Each option says what it costs. " +
        "All of these run on your own Cloudflare account.",
      /**
       * The picker shows these names and never the model id. This is the last
       * label read before a one-way operation, and the position of an opaque
       * string in a list is not something anyone can reason about well.
       */
      levels: {
        standard: {
          name: "Standard",
          notice:
            "The lightest of the English options on your daily AI allowance, and the " +
            "quickest to rebuild. Good enough for most searches.",
        },
        finer: {
          name: "Finer detail",
          notice:
            "Catches more of what each memory is about, so near-misses sort better. Uses " +
            "more of your daily AI allowance.",
        },
        finest: {
          name: "Finest detail",
          notice:
            "The most precise matching, and the heaviest of the English options on both " +
            "your daily AI allowance and your storage.",
        },
        multilingual: {
          name: "Multilingual",
          notice:
            "Reads memories in over 100 languages, at a detail comparable to Finest. The three " +
            "options above are tuned for English only. Lighter on your daily AI allowance than " +
            "Standard; uses the same storage as Finest.",
        },
      },
      sameAsCurrent: "That's the one in use now. Nothing to do.",
      dirtyNote: "Save or cancel your other changes first.",
      startButton: "Rebuild with this",
      confirmTitle: "Before you start",
      // One full-weight sentence. The rest of this screen is a grey block, and a
      // grey block before a one-way operation does not get read.
      confirmLead: "Search will be incomplete until this finishes.",
      confirmBody:
        "Your memories are safe: only what your Second Brain uses to search gets rebuilt.",
      point1: "Memories not read again yet won't come back in results.",
      point2: "It uses your daily AI allowance, and pauses for the day if that runs out.",
      // How long, in the only unit the app can honestly promise: batches are
      // capped by pieces, and the rounds run one after another.
      point3: "{chunks} pieces to read again: about {rounds} rounds, one after another.",
      point4: "Nothing is deleted until you choose to free the old search data at the end.",
      targetLine: "Switching to: {name}",
      // Secondary, and only here: the id earns its place on the screen that
      // commits, where someone may want to check exactly what they are getting.
      modelLine: "Model: {name}",
      confirmButton: "Yes, rebuild it",
      cancelButton: "Not now",
      startingTitle: "Getting ready",
      startingBody:
        "Setting up the new way of reading your memories, then pointing your Second Brain " +
        "at it. This takes a minute or two. Leave this window open.",
      runningTitle: "Reading your memories again",
      runningBody:
        "Search is incomplete until this finishes. Leave this window open, or pause and " +
        "come back. Nothing already read again is lost either way. The total can go up " +
        "if you save something new while this runs.",
      pauseButton: "Pause for now",
      pausing: "Pausing after this round…",
      pausedTitle: "Paused",
      pausedBody:
        "Everything read again so far is saved. Search stays incomplete until you carry " +
        "on, and carrying on costs nothing for what's already done.",
      progress: "{done} of {total} memories read again",
      progressPending: "Working through them now…",
      // Label form on purpose: it reads correctly at any count. Worded as
      // attempts because a memory that failed stays in front of the cursor and
      // is tried again, so this is a count of tries and not a count of losses.
      skipped:
        "Memories that couldn't be read again yet: {failed}. They get another try as this " +
        "carries on.",
      stalledTitle: "Paused for today",
      stalledBody:
        "Today's AI allowance is used up. Everything done so far is saved, and picking it " +
        "up again costs nothing for what's already done. Come back tomorrow, or whenever " +
        "your allowance resets.",
      // The other stall. "Come back tomorrow" is advice that can never work here,
      // and Carry on alone would rerun the identical failing round forever.
      stalledFailingTitle: "One memory is blocking the rebuild",
      stalledFailingBody:
        "The same memory keeps failing, so the last round got nothing done. Waiting won't " +
        "change that. The next try would run the identical round. Try again in case it " +
        "was a blip, or start over to forget where it got to and read everything from the " +
        "beginning.",
      resumeButton: "Carry on",
      startOverButton: "Start over instead",
      startOverNote:
        "Starting over reads every memory again, including the ones already done, and " +
        "spends your AI allowance on that work a second time.",
      resettingTitle: "Starting over",
      resettingBody:
        "Clearing the record of what has been read again, then beginning from your first " +
        "memory.",
      interruptedTitle: "A rebuild was left unfinished",
      interruptedBody:
        "A rebuild stopped partway: {done} of {total} done. Search stays incomplete until " +
        "it finishes, and carrying on costs nothing for what's already done.",
      failedTitle: "The rebuild stopped",
      failedBody:
        "Your memories are untouched and everything read again so far is saved. Carrying " +
        "on picks up where it stopped. It won't start over.",
      // Its own screen. Stacked under the failed copy this said the same thing
      // twice, in two voices, the second in red arguing with the first.
      stuckTitle: "The rebuild stopped making progress",
      stuck:
        "Nothing is lost, and everything read again so far is saved. Trying again in a few " +
        "minutes often clears it; if it doesn't, start over.",
      doneTitle: "Your memories have all been read again",
      doneBody:
        "Search is complete again, and your Second Brain is now matching memories the new way.",
      changeAgain: "Change this again",
      freeLabel: "Free up the old search data",
      freeDesc:
        "The search data from before the rebuild is still taking up space. Your memories " +
        "aren't touched. This only removes the leftover search data your Second Brain no " +
        "longer uses. It is the one step here that can't be undone.",
      freeButton: "Free up the old data",
      freeConfirm: "Yes, free it up. I know this can't be undone",
      freeKeep: "Keep it for now",
      freeing: "Freeing up the old search data",
      freeingBody: "This only takes a moment.",
      freedTitle: "All done",
      freedBody:
        "Your Second Brain reads and matches your memories the new way, and the old search " +
        "data is gone. Nothing else changed.",
      loading: "Checking how your memories are read…",
      loadFailed: "We couldn't check your search settings right now. Try again in a moment.",
      barRunning:
        "Reading your memories again: {done} of {total} done. Other settings are locked " +
        "until it finishes.",
      barWorking: "Working on your Second Brain. Other settings are locked until this finishes.",
    },
  },
  steps: {
    navLabel: "Setup steps",
    start: "Start",
    protect: "Password",
    signIn: "Sign in",
    find: "Find",
    connect: "Connect",
    build: "Build",
    tools: "Tools",
    details: "Details",
    backTo: "Back to {step}",
    locked: "Done already. Setup cannot go back to this step.",
    compact: "Step {n} of {total}",
  },
  value: {
    editorialHeading: "In their own words",
    label: "What people say about Second Brain",
    sourceProductHunt: "Product Hunt",
    sourceReddit: "Reddit",
    statSetup: "2 min setup",
    statCost: "Free and open source",
    statData: "Your data, your account",
  },
  welcome: {
    title: "Set up your Second Brain",
    lede:
      "One private memory for the AI apps you choose. " +
      "It lives in a Cloudflare account you control.",
    getStarted: "Create a new Second Brain",
    alreadyHave: "Connect a Second Brain I already have",
    footnote: "Free to start · Your data stays in the Cloudflare account you choose",
  },
  audience: {
    title: "Will you use this on your own or with a team?",
    lede:
      "Choose how you plan to use this new Second Brain. If you were invited to someone else's team, go back and choose 'Connect a Second Brain I already have.'",
    justMe: "Just me",
    aTeam: "Create a team brain",
    existingTitle: "Will you use this Second Brain with a team?",
    existingLede:
      "You can make this a team brain. Each person has private memories and can choose what to share with the team. If you choose a team, you can invite people later from the dashboard.",
    existingFootnote:
      "This choice becomes permanent once someone joins the team. Your existing personal memories stay private.",
    footnote:
      "On a team brain, each person has their own sign-in and private memories. People choose which memories to share with the team.",
  },
  connectExisting: {
    title: "Connect to a Second Brain",
    // The lede on `manualEntryScreen`, which is where "none found", "Enter the
    // address myself" and a pasted address all land - so it is the screen a
    // team member reaches, their brain being in the owner's Cloudflare account
    // rather than their own. It sits directly above a field that accepts either
    // credential and must name both.
    lede:
      "Paste the Second Brain web address, then enter either its password or the team sign-in token from your invitation. Connecting only saves access on this computer.",
    addressPlaceholder: "Second Brain web address (paste the link you were given)",
    passwordPlaceholder: "Password or team sign-in token",
    connect: "Connect this computer",
    footnote:
      "Find the address in Connection details on another computer, or in the invitation or confirmation email.",
    chooseLede:
      "Choose how to connect. If this is your own Second Brain, we can look for it in your Cloudflare account. If you were invited to a team, use the address and sign-in token from your invitation.",
    signInButton: "Find my Second Brain in Cloudflare",
    signInHint: "Use this only for a Second Brain in your own Cloudflare account.",
    signInFootnote:
      "For a Second Brain you set up yourself, Cloudflare lets us look up its address. Cloudflare handles the sign-in; this app never sees your Cloudflare password. If someone invited you to their team, you do not need a Cloudflare account: choose 'I have an address or team sign-in token.'",
    manualButton: "I have an address or team sign-in token",
    accountPickerTitle: "Which Cloudflare account should we search?",
    accountPickerLede: "Choose the account where you created your Second Brain.",
    searchingTitle: "Looking for your Second Brain",
    searchingLede: "Searching this Cloudflare account. This can take up to a minute.",
    searchingStep: "Looking for Second Brains in this account",
    pickTitleOne: "Is this the Second Brain you want to connect?",
    pickTitleMany: "Which Second Brain do you want to connect?",
    pickLedeOne: "Choose it to continue, or use an address from another computer or invitation.",
    pickLedeMany: "Choose the Second Brain you want to connect to.",
    noneFound:
      "We didn't find a Second Brain in that Cloudflare account. It may be in another account, use a different web address, or belong to a team that invited you. Paste the address you were given below.",
    unlockTitle: "Enter your sign-in details",
    unlockLede:
      "Use the password for this Second Brain, or the team sign-in token from your invitation. Connecting only saves access on this computer.",
    lostPassword: "I don't have my password",
    memberTokenHelp: "I'm a team member. Ask my admin for a new token",
    memberTokenHelpTitle: "Ask your team admin for a new token",
    memberTokenHelpLede: "A token that's been replaced, or an account that's been suspended or removed, can't be repaired on this computer. Ask whoever invited you to issue a new one.",
  },
  password: {
    title: "Choose a password",
    lede: "Use it to connect your computers and AI apps.",
    placeholder: "Choose a password (at least 12 characters)",
    confirmPlaceholder: "Enter the same password again",
    generateTitle: "Generate a strong password",
    tooShort: "Too short",
    checking: "Checking…",
    foundInBreaches: "Found in breaches",
    strong: "Strong",
    good: "Good",
    easyToGuess: "Easy to guess",
    breachHint:
      "This password has appeared in data breaches, so it isn't safe " +
      "to use here. Try another, or let us generate one.",
    mismatch: "Those don't match yet.",
    notice:
      "Save it in a password manager. We cannot show it to you later.",
    footnote: "Breach checks use a fingerprint fragment, never your password.",
  },
  changePassword: {
    title: "Change your password",
    lede:
      "You'll pick a new one, save it, and it replaces the old one everywhere. " +
      "Your memories, your address, and your connected AI tools are all kept.",
    notice:
      "The old password stops working as soon as this finishes. Your other " +
      "computers will ask for the new one the next time you open them.",
    signInButton: "Sign in and continue",
    signInFootnote:
      "Your Second Brain lives in your own space at Cloudflare, so we sign in " +
      "there to change it. We never see your Cloudflare password.",
    waitingLede:
      "Finish signing in to Cloudflare in the browser window that just opened, " +
      "then come back here.",
    blockedTitle: "The password can't be changed right now",
    blockedBody:
      "Your Second Brain is rebuilding how it reads your memories. Changing your " +
      "password in the middle of that can stop the rebuild partway and make a " +
      "password problem look like a failed rebuild, so it waits until the " +
      "rebuild is done.",
    // Carrying on and starting over are not equivalent here, and saying they
    // were sent people to the one that doesn't work: a restarted rebuild writes
    // a fresh unfinished record straight away, so it re-blocks within a second.
    blockedEscape:
      "If nothing is rebuilding, one was left unfinished. Open Advanced Settings " +
      "and carry it on. This clears when the rebuild finishes. Starting it over " +
      "gets there too, but it reads every memory again from the first one, so it " +
      "takes longer.",
    blockedButton: "Open Advanced Settings",
    // Only on the blocked screen, and only after an attempt that may have
    // landed. The rebuild takes away the one thing that would settle it -
    // trying again - so the sentence that says so has to come with the reason
    // the password below is still worth keeping.
    blockedMayBeLive:
      "An earlier attempt was sent to your Second Brain and never confirmed, so " +
      "the password below may already be the one that works. Save it before you " +
      "close this window. Trying again is what would settle that, and it has to " +
      "wait until the rebuild is finished.",
    lostTitle: "Your memories are safe",
    lostLede:
      "Nobody, not this app and not Cloudflare, can look your password up for you. " +
      "It can be replaced, though, and replacing it is how you get " +
      "back in.",
    lostBodySignedIn:
      "You're already signed in to the Cloudflare space your Second Brain lives " +
      "in, which is what decides who gets in. So you can set a new password " +
      "right now. Everything you've stored stays exactly where it is.",
    lostBodySignIn:
      "Your Second Brain lives in your own Cloudflare space, and that's what " +
      "decides who gets in. Sign in there and you can set a new password. " +
      "Everything you've stored stays exactly where it is.",
    lostNotice:
      "Anything that already has the old password will ask for the new one: " +
      "your other computers, the browser extension, the Obsidian plugin.",
    lostContinueButton: "Choose a new password",
    // Word for word the same as connectExisting.signInButton: it is the same
    // act with the same consequence, and two labels would read as two things.
    lostSignInButton: "Sign in with Cloudflare",
    pickBrainLedeOne: "Set a new password on it, or go back and pick another.",
    pickBrainLedeMany: "Pick the one you've lost the password for.",
    addressTitle: "What's your Second Brain's address?",
    addressLede:
      "We couldn't find it in that space. Enter the address and we'll set a new " +
      "password on it. No current password needed.",
    addressLedeManual:
      "Enter the address of the Second Brain you want a new password for. No " +
      "current password needed.",
    pickTitle: "Choose a new password",
    // Not "the copy you keep is the only copy". This computer keeps one too -
    // in secure storage, and in the CLI's plaintext config file when that
    // exists - and someone reasoning about where their secret lives has to be
    // told the truth about that. What is true is that nobody will show it to
    // them again.
    pickLede:
      "This one replaces the old one. Cloudflare can't show it to you again, and " +
      "neither can we, so keep your own copy of it.",
    generatedNote: "We've made a strong one for you. Type over it if you'd rather choose your own.",
    pickNotice: "The old password stops working the moment this takes effect.",
    saveTitle: "Save this somewhere",
    saveLede:
      "Once it's set, nothing in this app or at Cloudflare will show it to you " +
      "again. It stays on screen in this window until you close it, and after " +
      "that you'll need the copy you kept.",
    passwordLabel: "Your new password",
    saveAdvice:
      "A password manager is the right place for it. If you keep it anywhere " +
      "else, keep it somewhere you'd trust with the key to everything you've " +
      "written down.",
    saveConfirm: "I've saved it: change my password",
    saveBack: "Choose a different one",
    progressTitle: "Changing your password",
    progressLede: "This takes up to a minute or two. Leave this window open.",
    stepSend: "Setting the new password",
    stepConfirm: "Waiting for your Second Brain to accept it",
    stepLocal: "Saving it on this computer",
    doneTitle: "Your password has been changed",
    doneTitleLost: "You're back in",
    doneLede:
      "This computer is using the new password already. Your memories, your " +
      "address, and everything you've connected are unchanged.",
    doneNeedsHead: "What will ask for the new password",
    doneNeeds1: "Your other computers, the next time you open Second Brain on them.",
    // On this computer as well: a password change writes to secure storage, the
    // brain command's config and the open dashboard window, and nothing else.
    doneNeeds2:
      "The browser extension and the Obsidian plugin, on this computer as well " +
      "as any other. Each keeps its own copy, and this change doesn't reach them.",
    doneNeeds3: "The brain command in a terminal on any other computer.",
    doneNeeds4: "Any browser tab where you opened your dashboard directly.",
    doneKeptHead: "What is still connected",
    // Not "none of them ever used your password". A tool set up by pasting the
    // password straight in - which is the documented route for anything that
    // can't open a browser - did use it, does break, and cannot be reached by
    // Disconnect either, because it has nothing stored to disconnect.
    doneKept:
      "AI tools you connected by signing in through your connection link are " +
      "still connected and still working. Each one was given its own access at " +
      "the time, separate from your password, so changing it doesn't reach them. " +
      "Anything you connected by pasting the password itself is in the list " +
      "above. It will ask for the new one.",
    doneLeak:
      "If you changed your password because someone else may have had it, those " +
      "connections are the one thing this didn't close. Disconnecting them makes " +
      "every tool ask to be connected again.",
    doneDisconnectButton: "Disconnect AI tools…",
    doneShow: "Show my new password",
    doneHide: "Hide it",
    failNotSentTitle: "Nothing was changed",
    failNotSentBody:
      "The new password never reached your Second Brain, so your old one still " +
      "works and everything is exactly as it was. Trying again is safe.",
    failNotSentLabel: "The password you chose is not in use",
    failDetail: "What went wrong: {detail}",
    failUnsureTitle: "Your new password may already be in use",
    failUnsureBody:
      "The change was sent to your Second Brain, but it didn't confirm in time, " +
      "so we can't tell you which password is live. Save the one below before " +
      "you do anything else. It may be the one that works now.",
    failUnsureRetry:
      "Try again. Setting the same password a second time changes nothing if it " +
      "already went through, and finishes the job if it didn't. Either way, you " +
      "end up knowing.",
    failUnsureFootnote:
      "This computer hasn't been updated yet, so it may ask for a password too. " +
      "If it does, use the one above.",
    failUnsureLeave: "Leave it for now",
    recheckButton: "Check again",
    recheckConfirmed:
      "Your Second Brain answers to the new password, so that part is done. This " +
      "computer hasn't saved it yet. Try again to finish, and nothing on your " +
      "Second Brain changes.",
    recheckUnconfirmed:
      "Your Second Brain still doesn't answer to the new password. It may need " +
      "another moment, or the change may not have landed. Trying again settles " +
      "it either way.",
    // The third answer, and not the same as "no". Collapsing a failed probe
    // into "still doesn't answer" reports a question that was never asked as an
    // answer of no.
    recheckUnreachable:
      "We couldn't reach your Second Brain to ask, so this settles nothing " +
      "either way. The change may still have gone through. Check again in a " +
      "moment, or go straight to trying the change again.",
    failLocalTitle: "Your password was changed, but not saved on this computer",
    failLocalTitlePartial:
      "Your password was changed, but something on this computer still has the old one",
    failLocalBody:
      "Your Second Brain is using the new password. This computer couldn't store " +
      "it, so it can't open your Second Brain until you connect again with the " +
      "new one. Save it now, if you haven't.",
    failLocalCli:
      "The brain command in your terminal is still set to the old password. Run " +
      "brain setup to point it at the new one.",
    failLocalDashboard:
      "The Second Brain window that's already open is still using the old " +
      "password. Close it and open it again.",
    failLocalReconnect: "Connect this computer again",
    leaveWarn:
      "This is the last screen that shows this password. If you haven't put it " +
      "somewhere safe, do it now.",
    leaveConfirm: "I've saved it: leave",
    leaveKeep: "Stay here",
  },
  passwordChangedElsewhere: {
    title: "Your password was changed on another computer",
    lede:
      "Your Second Brain has a new password, so the one saved on this computer " +
      "no longer opens it. Nothing was lost and nothing was deleted. This " +
      "computer just needs the new one.",
    body:
      "You'll find it wherever you saved it when you changed it. It's the same " +
      "Second Brain at the same address.",
    findAgain: "Find a different Second Brain",
    findAgainHint:
      "Signs in to Cloudflare and looks for it, in case you're connecting to a " +
      "different one now.",
    footnote:
      "Don't have the new one, or didn't change it yourself? Choosing a new " +
      "password closes the old one for good.",
  },
  cloudflare: {
    title: "Create or connect your Cloudflare account",
    lede:
      "Cloudflare will host this new Second Brain in an account you control. Sign in to an existing Cloudflare account, or create a free one in the browser window that opens.",
    signIn: "Open Cloudflare to create my Second Brain",
    footnote: "Cloudflare handles the sign-in. This app never sees your Cloudflare password.",
    waitingTitle: "Finish signing in in your browser",
    waitingLede:
      "Complete the sign-in or account creation in the browser window. When it is finished, return here.",
    watchingSignIn: "Waiting for Cloudflare sign-in to finish",
    pickerTitle: "Choose a Cloudflare account",
    pickerLede: "Choose the account that will own and host this Second Brain.",
  },
  /**
   * The two `start_provisioning` preflight guards (#P0-1): a Second Brain
   * already proven to exist on the chosen account, or a fixed resource name
   * already taken by something unproven. Neither screen ever mutates anything
   * - that is the whole point of the guard they render for.
   */
  guard: {
    existingBrainTitle: "We found your existing Second Brain",
    existingBrainConnect: "Connect to it",
    conflictTitle: "That name is already in use",
    conflictChooseAnother: "Choose another account",
    unfinishedTitle: "Setup didn't finish",
    unfinishedLede:
      "This Cloudflare account still has storage from an unfinished setup. Finish setup using the storage it left behind.",
    unfinishedFindLede:
      "Setup looks unfinished. Storage is still in this account, but the Second Brain is missing. Finish setup using the storage it left behind.",
    unfinishedFinish: "Finish setup",
    unfinishedTeam:
      "This storage looks like a team Second Brain. Finishing setup from here is not offered, so team access stays as it is.",
    unfinishedBlocked:
      "This storage does not look like a Second Brain we can finish. Nothing was changed.",
    unfinishedMemories: "Existing data was found. Nothing was changed.",
    unfinishedMemoriesNext:
      "Choose another Cloudflare account. If you no longer need that data, remove second-brain-db, second-brain-oauth, and second-brain-vectors in the Cloudflare dashboard, then try again.",
  },
  progress: {
    title: "Creating your Second Brain",
    lede: "This usually takes a few minutes. Keep this window open while we create your Second Brain; we'll show each step as it finishes.",
    stepSpace: "Preparing your Cloudflare account",
    stepMemory: "Creating secure memory storage",
    stepRecall: "Preparing search for your memories",
    stepFinish: "Final checks",
    /** Appended after the step label as `${label}: ${word}` for a screen
     *  reader - the icon swap alone (bullet/spinner/check/bang) says nothing
     *  to VoiceOver (#P0-7). */
    stepInProgress: "in progress",
    stepDone: "done",
    stepFailed: "failed",
  },
  tools: {
    title: "Connect AI apps",
    lede: "Connect any AI apps you use now, or skip this step and add them later. Each connected app can use the same Second Brain.",
    autoSetup: "Adds this computer's connection details to the app automatically.",
    notOnComputer: "Not installed on this computer. You can connect it later from Connections.",
    doneRestart: "Done. Restart the tool to start using your Second Brain.",
    cliSub: "Optional: lets scripts and developer tools on this computer use your Second Brain.",
    setupCli: "Set up CLI",
    settingUp: "Setting up…",
    cliDone: "Done. It's installed and ready to use.",
    cliOtherBrain:
      "The Second Brain CLI on this computer is set up for a different Second Brain ({host}). Switch it to this one?",
    cliOtherBrainHooks: "Automatic session saving on this computer will also use this Second Brain.",
    cliSwitch: "Switch",
    cliKeep: "Keep the current one",
    cliKept: "Left as it was. The CLI still uses the other Second Brain.",
    installing: "Installing…",
    installed: "Installed ✓",
    cliDoneHere:
      "Done. It's installed inside the Second Brain app's own folder: {location}. Nothing else on this computer was changed.",
    cliInstalling: "Installing… this can take a minute.",
    cliOffline:
      "Your connection details were saved, but the download didn't finish. Check your internet connection and try again.",
    cliNeedsMac:
      "Your connection details were saved. Installing this needs macOS 13.5 or later, so it wasn't installed on this Mac. Your Second Brain still works in the app.",
    cliNeedsLinux:
      "Your connection details were saved. Installing this needs a newer version of Linux than this computer has, so it wasn't installed. Your Second Brain still works in the app.",
    cliCantRun:
      "Your connection details were saved. This can't run on this computer, so it wasn't installed. Your Second Brain still works in the app.",
    cliFailed:
      "Your connection details were saved, but it couldn't be installed this time. Your Second Brain still works in the app. Try again.",
    notAvailable: "Not available",
    pasteInSettings: "Copy the link, then paste it under connectors in settings.",
    claudeCode: "Claude Code",
    cursor: "Cursor",
    devin: "Devin",
    codex: "Codex CLI",
    opencode: "OpenCode",
    saveSessions: "Save my sessions automatically",
    saveSessionsHint:
      "When you connect an app below, it also recalls what it needs from your Second Brain at the start of each session and saves a short summary when the session ends. This sends text from your conversations to your own Second Brain.",
    saveSessionsDownload: "The first time, Connect downloads a one-time component this needs (about {mb} MB).",
    saveSessionsNeedsMac: "Automatic session saving needs macOS 13.5 or later, so it's switched off on this Mac. Everything else works.",
    saveSessionsNeedsLinux: "Automatic session saving needs a newer version of Linux than this computer has, so it's switched off. Everything else works.",
    saveSessionsCantRun: "Automatic session saving can't run on this computer, so it's switched off. Everything else works.",
    runtimeSettingUp: "Setting up… (one-time, about {mb} MB)",
    runtimeProgress: "Setting up… {percent}% (one-time, about {mb} MB)",
    doneWithHooks: "Done. Restart the tool. It will recall your context when a session starts and save the session when it ends.",
    hooksOffline:
      "Connected. Automatic saving needs a one-time download that didn't finish. Check your internet connection and click Connect again.",
    hooksNeedsNewerMac:
      "Connected. Automatic session saving needs macOS 13.5 or later, so it wasn't turned on. Everything else works.",
    hooksNeedsNewerLinux:
      "Connected. Automatic session saving needs a newer version of Linux than this computer has, so it wasn't turned on. Everything else works.",
    hooksCantRun:
      "Connected. Automatic session saving can't run on this computer, so it wasn't turned on. Everything else works.",
    hooksFailed: "Connected, but automatic saving couldn't be set up this time. Click Connect again to retry.",
    hooksNeedsAttention:
      "Connected. Automatic saving wasn't turned on: one of this tool's settings files has something this app can't safely change, so it was left exactly as it is. Everything else works.",
    hooksOtherBrain:
      "Connected. Automatic saving wasn't turned on: this computer already saves sessions to a different Second Brain, and that setting was left as it is. To use this Second Brain instead, click Set up CLI on the Second Brain CLI row, choose Switch, then click Connect again here.",
    connectAgain: "Connect again",
    cliTitle: "Second Brain CLI",
    chatgpt: "ChatGPT",
    claudeWeb: "Claude (web & desktop)",
  },
  details: {
    title: "Connections",
    lede:
      "This window is where you connect things to your Second Brain. " +
      "Your memories themselves live in the dashboard, which opens in its own window.",
    notSetupTitle: "Not set up yet",
    notSetupLede: "Finish creating or connecting your Second Brain first. Connection details will appear here when setup is complete.",
    addressLabel: "Your Second Brain address",
    addressDesc: "Your private web dashboard, and where you connect new tools. Save it somewhere safe.",
    mcpLabel: "Your connection link (for AI tools)",
    mcpDesc: "Paste this into any AI tool that supports connectors.",
    passwordLabel: "Your password",
    // "Nothing can read it back, not even this app" was true of Cloudflare and
    // false of the app: it is in this computer's secure storage, and this very
    // feature writes it as plain text to the brain command's config file. A
    // card whose whole job is to explain where a secret lives has to say so.
    passwordDesc:
      "The key to your Second Brain. It isn't shown here, but this computer " +
      "keeps a copy: in its secure storage, and in the brain command's settings " +
      "file if you set that up. Cloudflare can't read it back at all. If you " +
      "want a different one, you can set one now.",
    passwordButton: "Change my password",
    disconnectLabel: "Disconnect your AI tools",
    // Not "this closes all of it at once". Tools set up by pasting the password
    // have no keys here to delete, so this route cannot reach them at all -
    // changing the password is what closes those.
    disconnectDesc:
      "AI tools that signed in through your connection link were each given " +
      "their own access, separate from your password. This closes all of those " +
      "at once. Anything you connected by pasting your password instead isn't " +
      "affected. Changing your password is what closes those. Your memories " +
      "and your password stay as they are.",
    disconnectButton: "Disconnect AI tools…",
    disconnectConfirmDesc:
      "Every AI tool that signed in through your connection link, on this " +
      "computer and any other, will need connecting again, and each one " +
      "will ask for your password when you do.",
    disconnectConfirm: "Yes, disconnect them all",
    disconnectKeep: "Keep them connected",
    disconnectWorking: "Disconnecting…",
    disconnectDone: "Disconnected. Each tool will ask to be connected again the next time you use it.",
    disconnectDoneNone:
      "No tool had signed in through your connection link, so there was nothing " +
      "to close here. Tools that use your password are unaffected. Changing " +
      "your password is what closes those.",
    disconnectFailed:
      "Some AI-app connections could not be closed. Connections already closed stay closed. Try again to close the remaining connections.",
    connectToolsTitle: "Connect your AI tools",
    connectToolsDesc:
      "Tools on this computer connect with one click. For anything else, " +
      "paste your connection link into the tool's connector settings. " +
      "it will ask for your password the first time.",
    integrationsTitle: "Integrations",
    integrationsDesc: "Bring in notes and pages from the tools you already use.",
    navConnection: "Connection",
    navTools: "AI tools",
    navIntegrations: "Integrations",
    navComputer: "This computer",
    updateLabel: "A newer Second Brain is available ({version})",
    updateDesc:
      "Update to get the latest improvements. Your memories, password, and connected tools are kept.",
    // Read by anyone who cannot perform the update: the redeploy happens inside
    // the Cloudflare account the brain lives in, and only the person who
    // created it has one. Says who can, rather than going quiet - a member
    // whose brain is behind is missing features and deserves the reason.
    updateDescOther:
      "Whoever set this brain up needs to update it. The update runs in their " +
      "own Cloudflare account, so it isn't something this computer can do. " +
      "Nothing you've saved is affected in the meantime.",
    // The third case, and the honest version of it: this brain is running a
    // version that predates the check, so the app genuinely does not know
    // whether the person reading this created it. The button is offered anyway
    // because updating is the only thing that fixes the check - but the copy
    // must not pretend the app has confirmed anything.
    updateDescLegacy:
      "This brain is running an older version that can't yet tell this app who " +
      "you are, so the update is offered to everyone who opens this window. It " +
      "only runs in the Cloudflare account the brain was created in. If that " +
      "isn't yours, it will stop and say so. Updating once teaches this brain " +
      "to answer, and this note goes away.",
    updateButton: "Update my Second Brain",
    allSetTitle: "Your Second Brain is ready",
    allSetLede: "Save these two links if you plan to connect more devices or AI apps. You can also find them later in this app under Connections.",
    allSetTeamLede:
      "Save these two links, then invite your team from the dashboard. Each person gets their own sign-in token.",
    teamCardLabel: "Your team's Second Brain",
    teamCardBody:
      "You set up this team. Open the dashboard and choose Team to invite people. Each person receives a separate sign-in token. Their private memories stay private; memories they choose to share are visible to the team.",
    teamCardBodyAdmin:
      "You can invite people from the dashboard's Team area. Only the person who originally set up this Second Brain can change its password, because it is in their Cloudflare account.",
    teamCardBodyMember:
      "You are connected as a team member. Your personal memories stay private. Memories you choose to share can be found by everyone on the team. Ask a team administrator for a new sign-in token if this one stops working.",
    openDashboard: "Open my Second Brain dashboard",
    starOnGitHub: "Star on GitHub",
  },
  integrations: {
    extensionTitle: "Browser extension",
    extensionSub: "Capture any page or highlight. Paste your address and password into its setup.",
    getExtension: "Get the extension",
    obsidianTitle: "Obsidian sync",
    obsidianSub: "Keep your vault notes and your Second Brain in sync.",
    openObsidian: "Open in Obsidian",
    getPlugin: "Get the plugin",
    connectedPlain: "Connected.",
    connectedTo: "Connected to {workspace}.",
    syncNow: "Sync now",
    syncing: "Syncing…",
    manage: "Manage",
    setUp: "Set up",
    appsTitle: "Apps",
    back: "All integrations",
    categoryKnowledge: "Knowledge",
    categoryCalendar: "Calendars",
    categoryEmail: "Email",
    categoryOther: "Other",
  },
  logout: {
    button: "Log out of this computer",
    confirm: "Yes, log out",
    keep: "Keep me signed in",
    desc:
      "You can reconnect with the address and password, or with the sign-in token provided to you for a team brain.",
  },
  workerUpdate: {
    title: "Update your Second Brain",
    ledeWithVersion:
      "A newer version of your Second Brain (version {version}) is ready to install. " +
      "Your memories, password, and connected tools are all kept. Nothing is reset.",
    ledeGeneric:
      "A newer version of your Second Brain is ready to install. " +
      "Your memories, password, and connected tools are all kept. Nothing is reset.",
    notice: "You'll sign in to Cloudflare once to authorize the update. It takes about a minute.",
    signInUpdate: "Sign in and update",
    waitingLede:
      "Finish signing in to Cloudflare in the browser window that just opened, then come back here.",
    updatingTitle: "Updating your Second Brain",
    updatingLede: "This usually takes a minute. Keep this window open while the update finishes.",
    stepMemory: "Updating your memory store",
    stepRecall: "Refreshing smart recall",
    stepFinish: "Finishing up",
    doneTitle: "Your Second Brain is up to date",
    doneLede:
      "Everything's on the latest version. Your memories, password, and connected tools are unchanged.",
    // Shown only to the owner, only when the update crosses a major version
    // (UX-D.1). Each line must stay true of what that version actually ships.
    whatsNew: {
      title: "What's new in 4.0",
      undo: "Every change to a memory is now kept, so you can undo it, yourself or by asking your AI.",
      trash: "Forgotten memories wait in the trash for 14 days before they are removed for good.",
      notRecorded: "Edits made before this update were not recorded, so undo starts from today.",
    },
    // The Done screen's own line, separate from the block above. Reads the
    // freshly-updated brain's actual retention setting when it can; {days}
    // falls back to the shipped default of 14 if that read fails.
    doneMajorLine: "Forgotten memories now wait in the trash for {days} days, and changes can be undone from now on.",
  },
  email: {
    subject: "Your Second Brain details",
    bodyAddress: "Your Second Brain address (your private dashboard):",
    bodyMcp: "Your connection link (paste into AI tools that support connectors):",
  },
  mascot: {
    dismiss: "Dismiss",
    welcome: {
      intro: "Hi, I'm Ridge, extra memory, at your service. Pick a door below to start.",
      guard: "Already have a brain? That button's yours. A new one here could break its password.",
    },
    password: {
      intro: "Twelve-plus characters, then straight into a password manager.",
      breached: "That one's already leaked, easy fix. Try another, or let the generator make one.",
    },
    cloudflare: {
      why: "The one real account you need: Cloudflare, free, and genuinely yours.",
      waiting: "Take your time in the browser, I'll be here when you're back.",
      pickerWhy: "A few accounts here, choose carefully since this really builds there.",
    },
    progress: {
      intro: "Building your space now, the one step where you actually get to wait.",
    },
    tools: {
      intro: "Got Claude Code or Cursor? One click hooks them up. Otherwise, just one link.",
    },
    details: {
      allSetSolo: "You're all set. Save these two links, you'll find them again in Connections.",
      allSetTeam: "Your team brain's ready. Grab the links, invite people from the Team tab whenever.",
      allSetMember: "You're in. Your memories stay private until you choose to share them.",
    },
    connect: {
      fork: "Is this yours? Sign in with Cloudflare below and we'll find it. Invited? Use your token.",
    },
    discover: {
      searching: "Poking around your Cloudflare account for anything brain-shaped.",
    },
    brainPicker: {
      one: "Found one, is this it? If not, the manual option's just below.",
      many: "A few turned up, the address is what tells them apart.",
    },
    unlock: {
      hint: "Your password goes here, or your invite token, if you're joining a team.",
    },
    manualEntry: {
      combined: "Paste the address exactly. Got a token too? It goes in the password box below.",
      insecureHttp: "That's http, not https: easy typo. Add the 's' and you're good to continue.",
    },
    existingTeam: {
      repeatQuestion: "Seeing this again? You may have answered elsewhere, it hasn't reached this brain yet.",
    },
    rotation: {
      intro: "Nothing's lost, a new password gets you right back in. I'll go quiet from here.",
    },
    error: {
      provisioningHonest: "Uh-oh, stopped partway: parts may exist. Retry's fine; dashboard if it repeats.",
      wrongCredentialMemberAware:
        "No match: old token, or a small typo? Token folks, skip the reset and ask your admin.",
      cfSignIn: "Cloudflare said no, let's try signing in again. Nothing's been touched yet.",
      discoverFailed: "Auto-search came up empty, the manual box below works just as well.",
      rotateNotSent: "Nothing changed, your old password still works. Go ahead and retry.",
      rotateUnsure: "Sent, but your brain didn't confirm in time. Save the password shown, retry's safe.",
      rotateBlocked: "A rebuild's got the brain busy right now, nudge it along in Advanced Settings.",
      rotateLocal: "Your brain's already on the new password, this computer just needs to catch up.",
      staleLocal: "Your brain got a new password elsewhere. Nothing broke, just needs it here too.",
      disconnectPartial: "Some didn't close, but the ones that did stay closed. Retry chases the rest.",
      clipboard: "Copy didn't take, just this once, select the text and grab it by hand.",
    },
  },
};
