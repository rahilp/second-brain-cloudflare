import type { Messages } from "./types";

export const it: Messages = {
  common: {
    continue: "Continua",
    back: "Indietro",
    copy: "Copia",
    copied: "Copiato ✓",
    copyBoth: "Copia entrambi",
    copyLink: "Copia link",
    copyAddress: "Copia indirizzo",
    connect: "Collega",
    connecting: "Collegamento…",
    connected: "Collegato ✓",
    openSettings: "Apri impostazioni",
    emailDetails: "Invia per email",
    notNow: "Non ora",
    tryAgain: "Riprova",
    checking: "Verifica…",
    ready: "Pronto",
    notFound: "Non trovato",
    demoMode: "Modalità demo",
    appTitle: "Second Brain",
    continueToCloudflare: "Continua su Cloudflare",
    continueToConnectionDetails: "Continua ai dettagli di connessione",
    trySetupAgain: "Prova di nuovo la configurazione",
    skipUpdateForNow: "Salta l'aggiornamento per ora",
  },
  settings: {
    title: "Impostazioni",
    language: "Lingua",
    languageDesc: "Scegli come visualizzare l'app Second Brain su questo computer.",
    english: "English",
    italian: "Italiano",
  },
  settingsPanel: {
    title: "Impostazioni avanzate",
    lede: "Come il tuo Second Brain ricorda e recupera. Le modifiche valgono dalla prossima ricerca.",
    sectionRecall: "Recupero",
    sectionRemember: "Ricorda",
    sectionHistory: "Cronologia e cestino",
    sectionAi: "IA",
    sectionMatching: "Corrispondenze",
    historyReadOnly: "Solo il proprietario del Second Brain o un amministratore può cambiare per quanto tempo il cestino conserva i ricordi o quante versioni vengono conservate.",
    historyLede: "La nuova durata del cestino vale dalla prossima pulizia, di solito durante la notte. Il nuovo numero di versioni vale per ogni ricordo alla sua prossima modifica: abbassarlo rimuove allora le versioni più vecchie, alzarlo non recupera quelle già rimosse.",
    custom: "Personalizzato",
    customNote: "Questi valori sono stati impostati fuori dall'app e non corrispondono a nessun livello. Scegliendo un livello qui sotto verranno sostituiti.",
    reset: "Ripristina il valore predefinito",
    save: "Salva le modifiche",
    cancel: "Annulla",
    unsaved: "{count} modifiche non salvate",
    unsavedOne: "1 modifica non salvata",
    saving: "Salvataggio…",
    saved: "Salvato",
    loadFailed: "Non è stato possibile caricare le Impostazioni avanzate. Chiudi questa finestra e riprova.",
    recency: {
      label: "Quanto i ricordi recenti contano più di quelli vecchi",
      desc: "I ricordi più vecchi perdono gradualmente terreno rispetto ai nuovi. Qui decidi con quanta rapidità perdono terreno e quanta protezione ottengono i ricordi consolidati e importanti.",
      levels: {
        timeless: {
          name: "Senza tempo",
          notice: "L'età conta appena. Utile se il tuo Second Brain è soprattutto materiale di riferimento che vuoi ritrovare a prescindere da quando l'hai salvato.",
        },
        balanced: {
          name: "Bilanciato",
          notice: "Il valore predefinito. A parità vince il più recente, ma una buona corrispondenza vecchia batte comunque una debole recente.",
        },
        recent_first: {
          name: "Priorità ai recenti",
          notice: "I ricordi nuovi dominano. Utile per lavoro che cambia in fretta, al prezzo di seppellire il contesto più vecchio.",
        },
      },
    },
    variety: {
      label: "Varietà nei risultati",
      desc: "Quando più ricordi dicono quasi la stessa cosa, Second Brain può restituirli tutti oppure distribuire i risultati.",
      levels: {
        focused: { name: "Mirato", notice: "Le corrispondenze più vicine, anche se alcune si ripetono." },
        balanced: { name: "Bilanciato", notice: "Il valore predefinito." },
        varied: {
          name: "Vario",
          notice: "Una scelta più ampia di ricordi diversi. Alcune corrispondenze molto simili vengono escluse per fare spazio.",
        },
      },
    },
    connections: {
      label: "Quanto seguire i collegamenti",
      desc: "Oltre alle corrispondenze dirette, Second Brain può percorrere i collegamenti tra i ricordi e portare anche ciò a cui sono connessi.",
      levels: {
        off: { name: "Disattivato", notice: "Solo corrispondenze dirette." },
        nearby: { name: "Vicini", notice: "Un passo più in là. Fa emergere contesto ovvio che non avevi cercato." },
        extended: {
          name: "Estesi",
          notice: "Due passi più in là. Contesto più ricco e, di tanto in tanto, qualcosa di forzato.",
        },
      },
    },
    detail: {
      label: "Quanto dettaglio viene restituito",
      desc: "Definisce quanta parte di ogni ricordo viene inviata al tuo assistente.",
      levels: {
        compact: {
          name: "Compatto",
          notice: "Estratti brevi. Lascia più spazio nella finestra di contesto del tuo assistente.",
        },
        standard: {
          name: "Standard",
          notice: "Il valore predefinito. Testo completo per le prime corrispondenze, estratti per le altre.",
        },
        full: {
          name: "Completo",
          notice: "Più contenuto per ogni ricordo. Risposte migliori, con un consumo di contesto molto più alto.",
        },
      },
    },
    duplicates: {
      label: "Blocco dei salvataggi quasi duplicati",
      desc: "Quando qualcosa di molto simile è già salvato, Second Brain può bloccare il salvataggio o lasciarlo passare segnalandolo.",
      note: "Vale per i nuovi salvataggi. I duplicati già presenti nel tuo Second Brain non vengono toccati.",
      levels: {
        permissive: { name: "Permissivo", notice: "Si salva quasi tutto. Le ripetizioni si accumulano." },
        standard: {
          name: "Standard",
          notice: "Il valore predefinito. I salvataggi quasi identici vengono bloccati, quelli simili segnalati.",
        },
        strict: {
          name: "Rigoroso",
          notice: "Blocca in modo aggressivo. A volte rifiuta un aggiornamento legittimo a qualcosa che avevi già salvato.",
        },
      },
    },
    compression: {
      label: "Compressione dei ricordi vecchi",
      desc: "Ogni notte, i ricordi vecchi che recuperi raramente possono essere riassunti perché la ricerca resti efficace.",
      note: "Ha effetto dall'esecuzione di questa notte. I ricordi già compressi restano compressi.",
      levels: {
        conservative: {
          name: "Conservativo",
          notice: "Protegge di più. Il tuo Second Brain cresce e le ricerche diventano via via più lente.",
        },
        standard: {
          name: "Standard",
          notice: "Il valore predefinito. I ricordi importanti o recuperati spesso non vengono mai compressi.",
        },
        aggressive: {
          name: "Aggressivo",
          notice: "Comprime prima. Cervello più snello, ma i dettagli dei ricordi vecchi vengono riassunti via.",
        },
      },
    },
    trash: {
      label: "Per quanto tempo i ricordi dimenticati restano nel cestino",
      desc: "Un ricordo dimenticato resta nel cestino prima di essere eliminato definitivamente, così puoi ancora recuperarlo se volevi tenerlo.",
      levels: {
        short: { name: "1 settimana", notice: "Eliminato definitivamente dopo 7 giorni." },
        standard: { name: "2 settimane", notice: "Il valore predefinito. Eliminato definitivamente dopo 14 giorni." },
        long: { name: "1 mese", notice: "Eliminato definitivamente dopo 30 giorni." },
        extended: { name: "3 mesi", notice: "Eliminato definitivamente dopo 90 giorni." },
      },
    },
    versions: {
      label: "Quante modifiche vengono conservate per ogni ricordo",
      desc: "Second Brain conserva le versioni precedenti di un ricordo, così una modifica può essere annullata. Le versioni più vecchie vengono eliminate man mano che arrivano le nuove.",
      levels: {
        brief: { name: "10", notice: "Vengono conservate le ultime 10 modifiche a un ricordo." },
        standard: { name: "20", notice: "Il valore predefinito. Vengono conservate le ultime 20 modifiche a un ricordo." },
        extended: { name: "50", notice: "Vengono conservate le ultime 50 modifiche a un ricordo." },
      },
    },
    model: {
      label: "Quale modello AI usare",
      desc: "Usato per ordinare, riassumere e individuare contraddizioni nei tuoi ricordi. Non serve per la ricerca in sé né per gli insight che Second Brain trae dal confronto tra i ricordi, che hanno un modello proprio qui sotto. Ogni modello elencato qui gira sul tuo account Cloudflare.",
      sizeNote: "I modelli più grandi scrivono riassunti migliori e costano più Neurons. Quelli più piccoli sono più rapidi ed economici.",
      neuronsNote: "I Neurons sono l'unità di consumo AI di Cloudflare. Il tuo piano include un'assegnazione giornaliera.",
    },
    insightModel: {
      label: "Quale modello AI usare per gli insight",
      desc: "Usato solo quando Second Brain confronta due ricordi e scrive un insight su come si collegano. Il modello qui sopra serve per ordinare, riassumere e individuare contraddizioni.",
      sizeNote: "I modelli più grandi trovano insight più acuti e costano più Neurons. Quelli più piccoli sono più rapidi ed economici.",
      defaultNote: "Confrontare due ricordi è un giudizio più difficile che riassumerne uno solo, perciò qui il valore predefinito è un modello più grande di quello sopra. Poiché il confronto in sé è breve, costa comunque quasi lo stesso.",
    },
    migration: {
      lede: "Come il tuo Second Brain legge i tuoi ricordi e li abbina a ciò che chiedi.",
      label: "Come vengono letti i tuoi ricordi",
      desc:
        "Ogni ricordo viene letto una volta quando lo salvi, e le ricerche vengono " +
        "confrontate con quella lettura. Una lettura diversa può trovare corrispondenze " +
        "più precise, ma prima tutto ciò che hai già salvato va riletto.",
      entries: "{entries} ricordi salvati, tutti da rileggere.",
      entriesOne: "1 ricordo salvato, da rileggere.",
      entriesNone: "Non hai ancora salvato ricordi, quindi non c'è nulla da rileggere.",
      pickLabel: "Modo di leggere",
      inUse: "{name} (in uso ora)",
      unknownValue: "Non ancora noto",
      storageWarning:
        "È più di quanto un account Cloudflare gratuito possa contenere per un " +
        "Second Brain della tua dimensione. Durante la ricostruzione vengono " +
        "conservati sia i vecchi sia i nuovi dati di ricerca, così puoi ancora " +
        "cambiare idea. Ed è lì che lo spazio finirebbe. Il salvataggio di nuovi " +
        "ricordi inizierebbe a fallire. Un'opzione meno dettagliata, o un piano " +
        "Cloudflare a pagamento, lo evita.",
      pickNote:
        "Leggere in modo più dettagliato trova corrispondenze più precise. Ogni opzione indica " +
        "quanto costa. Girano tutte sul tuo account Cloudflare.",
      levels: {
        standard: {
          name: "Standard",
          notice:
            "Tra le opzioni in inglese è la più leggera per la tua assegnazione AI " +
            "giornaliera e la più rapida da ricostruire. Va bene per la maggior parte " +
            "delle ricerche.",
        },
        finer: {
          name: "Più dettagliato",
          notice:
            "Coglie meglio di cosa parla ogni ricordo, così le corrispondenze meno ovvie " +
            "risalgono nei risultati. Consuma una parte maggiore della tua assegnazione " +
            "AI giornaliera.",
        },
        finest: {
          name: "Massimo dettaglio",
          notice:
            "La corrispondenza più precisa, e tra le opzioni in inglese la più esigente " +
            "sia per la tua assegnazione AI giornaliera sia per lo spazio.",
        },
        multilingual: {
          name: "Multilingue",
          notice:
            "Legge i ricordi in oltre 100 lingue, con un dettaglio paragonabile a Massimo " +
            "dettaglio. Le tre opzioni sopra sono tarate solo per l'inglese. Pesa meno di " +
            "Standard sulla tua assegnazione AI giornaliera; occupa lo stesso spazio di Massimo dettaglio.",
        },
      },
      sameAsCurrent: "È già quella in uso. Non c'è nulla da fare.",
      dirtyNote: "Salva o annulla prima le altre modifiche.",
      startButton: "Ricostruisci con questa opzione",
      confirmTitle: "Prima di iniziare",
      confirmLead: "Finché non finisce, la ricerca è incompleta.",
      confirmBody:
        "I tuoi ricordi sono al sicuro: viene ricostruito solo ciò che il tuo Second Brain " +
        "usa per cercare.",
      point1: "I ricordi non ancora riletti non compaiono tra i risultati.",
      point2:
        "Consuma la tua assegnazione AI giornaliera e, se finisce, si mette in pausa per oggi.",
      point3: "{chunks} parti da rileggere: circa {rounds} giri, uno dopo l'altro.",
      point4:
        "Fino alla fine non viene cancellato nulla: i vecchi dati di ricerca restano finché " +
        "non scegli tu di liberarli.",
      targetLine: "Nuovo modo di leggere: {name}",
      modelLine: "Modello: {name}",
      confirmButton: "Sì, ricostruisci",
      cancelButton: "Non ora",
      startingTitle: "Preparazione",
      startingBody:
        "Il nuovo modo di leggere i tuoi ricordi è quasi pronto; subito dopo il tuo Second " +
        "Brain inizierà a usarlo. Ci vuole un minuto o due. Lascia aperta questa finestra.",
      runningTitle: "Rilettura dei tuoi ricordi",
      runningBody:
        "Finché non finisce, la ricerca è incompleta. Lascia aperta questa finestra, " +
        "oppure metti in pausa e torna più tardi: in ogni caso nulla di già riletto va " +
        "perso. Il totale può salire se salvi qualcosa di nuovo durante la rilettura.",
      pauseButton: "Metti in pausa",
      pausing: "Pausa alla fine di questo giro…",
      pausedTitle: "In pausa",
      pausedBody:
        "Tutto ciò che è stato riletto è salvato. La ricerca resta incompleta finché non " +
        "continui, e continuare non costa nulla per la parte già completata.",
      progress: "{done} su {total} ricordi riletti",
      progressPending: "Rilettura in corso…",
      skipped:
        "Ricordi che non è stato possibile rileggere finora: {failed}. Vengono ritentati " +
        "mentre la rilettura continua.",
      stalledTitle: "In pausa per oggi",
      stalledBody:
        "L'assegnazione AI di oggi è esaurita. Tutto ciò che è stato fatto è salvato e " +
        "riprendere non costa nulla per la parte già completata. Torna domani, o quando la " +
        "tua assegnazione si rinnova.",
      stalledFailingTitle: "Un ricordo sta bloccando la ricostruzione",
      stalledFailingBody:
        "Lo stesso ricordo continua a non riuscire, così l'ultimo giro non ha concluso " +
        "nulla. Aspettare non cambia niente: il tentativo successivo rifarebbe esattamente " +
        "lo stesso giro. Riprova, nel caso fosse un intoppo momentaneo, oppure ricomincia " +
        "da capo per dimenticare il punto raggiunto e rileggere tutto dall'inizio.",
      resumeButton: "Continua",
      startOverButton: "Ricomincia da capo",
      startOverNote:
        "Ricominciare da capo rilegge tutti i ricordi, anche quelli già fatti, e consuma " +
        "una seconda volta la tua assegnazione AI per quel lavoro.",
      resettingTitle: "Riavvio della rilettura",
      resettingBody:
        "Il registro di ciò che è già stato riletto viene azzerato, poi la rilettura " +
        "riparte dal tuo primo ricordo.",
      interruptedTitle: "Una ricostruzione è rimasta a metà",
      interruptedBody:
        "Una ricostruzione si è fermata a metà: {done} su {total} completati. La ricerca " +
        "resta incompleta finché non finisce, e continuare non costa nulla per la parte " +
        "già completata.",
      failedTitle: "La ricostruzione si è fermata",
      failedBody:
        "I tuoi ricordi non sono stati toccati e tutto ciò che è stato riletto è salvato. " +
        "Se riprendi, non si ricomincia da zero.",
      stuckTitle: "La ricostruzione ha smesso di avanzare",
      stuck:
        "Niente è andato perso e tutto ciò che è stato riletto è salvato. Riprovare tra " +
        "qualche minuto spesso basta; se non basta, ricomincia da capo.",
      doneTitle: "Tutti i tuoi ricordi sono stati riletti.",
      doneBody:
        "La ricerca è di nuovo completa e il tuo Second Brain abbina i ricordi nel modo nuovo.",
      changeAgain: "Cambia di nuovo",
      freeLabel: "Libera i vecchi dati di ricerca",
      freeDesc:
        "I dati di ricerca precedenti alla ricostruzione occupano ancora spazio. I tuoi " +
        "ricordi non vengono toccati: viene rimosso solo ciò che resta dei vecchi dati di " +
        "ricerca, che il tuo Second Brain non usa più. È il solo passaggio qui che non si " +
        "può annullare.",
      freeButton: "Libera i vecchi dati",
      freeConfirm: "Sì, liberali. So che non si può annullare",
      freeKeep: "Conservali per ora",
      freeing: "Liberazione dei vecchi dati di ricerca",
      freeingBody: "Ci vuole solo un momento.",
      freedTitle: "Tutto fatto",
      freedBody:
        "Il tuo Second Brain legge e abbina i tuoi ricordi nel modo nuovo, e i vecchi dati " +
        "di ricerca non ci sono più. Nient'altro è cambiato.",
      loading: "Verifica di come vengono letti i tuoi ricordi…",
      loadFailed:
        "Non è stato possibile controllare le impostazioni di ricerca in questo momento. Riprova tra poco.",
      barRunning:
        "Rilettura dei tuoi ricordi: {done} su {total} completati. Le altre impostazioni " +
        "sono bloccate fino alla fine.",
      barWorking:
        "Il tuo Second Brain è al lavoro. Le altre impostazioni sono bloccate fino alla fine.",
    },
  },
  steps: {
    navLabel: "Passaggi di configurazione",
    start: "Inizio",
    protect: "Password",
    signIn: "Accesso",
    find: "Ricerca",
    connect: "Connessione",
    build: "Creazione",
    tools: "Strumenti",
    details: "Dettagli",
    backTo: "Torna al passaggio {step}",
    locked: "Già fatto. La configurazione non può tornare a questo passaggio.",
    compact: "Passaggio {n} di {total}",
  },
  value: {
    editorialHeading: "Nelle loro parole",
    label: "Cosa dicono gli utenti di Second Brain",
    sourceProductHunt: "Product Hunt",
    sourceReddit: "Reddit",
    statSetup: "2 minuti di configurazione",
    statCost: "Gratuito e open source",
    statData: "I tuoi dati, il tuo account",
  },
  welcome: {
    title: "Configura il tuo Second Brain",
    lede:
      "Una memoria privata per le app AI che scegli. " +
      "Si trova in un account Cloudflare che controlli.",
    getStarted: "Crea un nuovo Second Brain",
    alreadyHave: "Collega un Second Brain che ho già",
    footnote: "Gratuito per iniziare · I tuoi dati restano nell'account Cloudflare che scegli",
  },
  audience: {
    title: "Lo userai da solo o con un team?",
    lede:
      "Scegli come prevedi di usare questo nuovo Second Brain. Se sei stato invitato nel team di qualcun altro, torna indietro e scegli 'Collega un Second Brain che ho già'.",
    justMe: "Solo per me",
    aTeam: "Crea un Second Brain di team",
    existingTitle: "Userai questo Second Brain con un team?",
    existingLede:
      "Puoi rendere questo un Second Brain di team. Ogni persona ha ricordi privati e può scegliere cosa condividere con il team. Se scegli un team, potrai invitare persone in seguito dalla dashboard.",
    existingFootnote:
      "Questa scelta diventa permanente quando qualcuno entra nel team. I tuoi ricordi personali esistenti restano privati.",
    footnote:
      "In un Second Brain di team, ogni persona ha il proprio accesso e ricordi privati. Le persone scelgono quali ricordi condividere con il team.",
  },
  connectExisting: {
    title: "Collegati a un Second Brain",
    lede:
      "Incolla l'indirizzo web del Second Brain, poi inserisci la sua password oppure il token di accesso del team presente nel tuo invito. Il collegamento salva l'accesso solo su questo computer.",
    addressPlaceholder: "Indirizzo web del Second Brain (incolla il link ricevuto)",
    passwordPlaceholder: "Password o token di accesso del team",
    connect: "Collega questo computer",
    footnote:
      "Trovi l'indirizzo in Dettagli connessione su un altro computer, oppure nell'email di invito o di conferma.",
    chooseLede:
      "Scegli come collegarti. Se è il tuo Second Brain, possiamo cercarlo nel tuo account Cloudflare. Se sei stato invitato a un team, usa l'indirizzo e il token di accesso del tuo invito.",
    signInButton: "Trova il mio Second Brain in Cloudflare",
    signInHint: "Usa questa opzione solo per un Second Brain nel tuo account Cloudflare.",
    signInFootnote:
      "Per un Second Brain che hai configurato tu, Cloudflare ci permette di trovarne l'indirizzo. Cloudflare gestisce l'accesso; questa app non vede mai la tua password Cloudflare. Se qualcuno ti ha invitato nel suo team, non ti serve un account Cloudflare: scegli 'Ho un indirizzo o un token di accesso del team'.",
    manualButton: "Ho un indirizzo o un token di accesso del team",
    accountPickerTitle: "In quale account Cloudflare dobbiamo cercare?",
    accountPickerLede: "Scegli l'account in cui hai creato il tuo Second Brain.",
    searchingTitle: "Ricerca del tuo Second Brain",
    searchingLede: "Cerchiamo in questo account Cloudflare. Può richiedere fino a un minuto.",
    searchingStep: "Cerchiamo Second Brain in questo account",
    pickTitleOne: "È questo il Second Brain a cui vuoi collegarti?",
    pickTitleMany: "A quale Second Brain vuoi collegarti?",
    pickLedeOne: "Sceglilo per continuare, oppure usa un indirizzo da un altro computer o invito.",
    pickLedeMany: "Scegli il Second Brain a cui vuoi collegarti.",
    noneFound:
      "Non abbiamo trovato un Second Brain in quell'account Cloudflare. Potrebbe trovarsi in un altro account, usare un altro indirizzo web oppure appartenere a un team che ti ha invitato. Incolla qui sotto l'indirizzo che hai ricevuto.",
    unlockTitle: "Inserisci i tuoi dati di accesso",
    unlockLede:
      "Usa la password di questo Second Brain oppure il token di accesso del team presente nel tuo invito. Il collegamento salva l'accesso solo su questo computer.",
    lostPassword: "Non ho la mia password",
    memberTokenHelp: "Sono un membro del team. Chiedo all'amministratore un nuovo token",
    memberTokenHelpTitle: "Chiedi al tuo amministratore del team un nuovo token",
    memberTokenHelpLede: "Un token sostituito, o un account sospeso o rimosso, non può essere riparato su questo computer. Chiedi a chi ti ha invitato di emetterne uno nuovo.",
  },
  password: {
    title: "Scegli una password",
    lede: "Usala per collegare i tuoi computer e le app AI.",
    placeholder: "Scegli una password (almeno 12 caratteri)",
    confirmPlaceholder: "Inserisci di nuovo la stessa password",
    generateTitle: "Genera una password sicura",
    tooShort: "Troppo corta",
    checking: "Verifica…",
    foundInBreaches: "Trovata in violazioni",
    strong: "Robusta",
    good: "Buona",
    easyToGuess: "Facile da indovinare",
    breachHint:
      "Questa password è comparsa in violazioni di dati ed è insicura. " +
      "Prova un'altra o genera una nuova.",
    mismatch: "Le password non coincidono.",
    notice:
      "Salvala in un gestore di password. Non potremo mostrartela in seguito.",
    footnote: "Il controllo usa un frammento dell'impronta, mai la password.",
  },
  changePassword: {
    title: "Cambia la tua password",
    lede:
      "Ne scegli una nuova, la salvi, e sostituisce la vecchia ovunque. " +
      "I tuoi ricordi, il tuo indirizzo e gli strumenti AI collegati restano.",
    notice:
      "La vecchia password smette di funzionare appena questa operazione " +
      "finisce. Gli altri tuoi computer chiederanno quella nuova alla prossima " +
      "apertura.",
    signInButton: "Accedi e continua",
    signInFootnote:
      "Il tuo Second Brain si trova nel tuo spazio su Cloudflare, quindi " +
      "accediamo lì per cambiarla. Non vediamo mai la tua password Cloudflare.",
    waitingLede:
      "Completa l'accesso a Cloudflare nel browser aperto, poi torna qui.",
    blockedTitle: "La password non può essere cambiata adesso",
    blockedBody:
      "Il tuo Second Brain sta ricostruendo il modo in cui legge i tuoi ricordi. " +
      "Cambiare la password nel mezzo può fermare la ricostruzione a metà e far " +
      "sembrare un problema di password una ricostruzione fallita, quindi si " +
      "aspetta che finisca.",
    blockedEscape:
      "Se non c'è nessuna ricostruzione in corso, significa che ne è rimasta una " +
      "a metà. Apri le Impostazioni avanzate e continuala: il blocco sparisce " +
      "quando la ricostruzione finisce. Anche ricominciarla da capo ci arriva, " +
      "ma rilegge tutti i ricordi dal primo, quindi ci vuole più tempo.",
    blockedButton: "Apri le Impostazioni avanzate",
    // "non è mai arrivata conferma" riprende alla lettera failUnsureBody: è lo
    // stesso fatto, e due formulazioni diverse leggerebbero come due situazioni
    // diverse.
    blockedMayBeLive:
      "Un tentativo precedente è stato inviato al tuo Second Brain e non è mai " +
      "arrivata conferma, quindi la password qui sotto potrebbe già essere " +
      "quella che funziona. Salvala prima di chiudere questa finestra. " +
      "Riprovare chiarirebbe la situazione, ma è possibile solo quando la " +
      "ricostruzione è finita.",
    lostTitle: "I tuoi ricordi sono al sicuro",
    lostLede:
      "Non hai perso nulla. Né questa app né Cloudflare possono recuperare la tua password " +
      "per te. Può però essere sostituita, ed è così che " +
      "rientri.",
    lostBodySignedIn:
      "Hai già effettuato l'accesso allo spazio Cloudflare in cui si trova il tuo " +
      "Second Brain, ed è quello a decidere chi può entrare. Puoi quindi " +
      "impostare subito una nuova password. Tutto ciò che hai salvato resta " +
      "esattamente dov'è.",
    lostBodySignIn:
      "Il tuo Second Brain si trova nel tuo spazio su Cloudflare, ed è quello a " +
      "decidere chi può entrare. Accedi lì e potrai impostare una nuova password. " +
      "Tutto ciò che hai salvato resta esattamente dov'è.",
    lostNotice:
      "Tutto ciò che ha già la vecchia password chiederà quella nuova: gli altri " +
      "tuoi computer, l'estensione del browser, il plugin di Obsidian.",
    lostContinueButton: "Scegli una nuova password",
    lostSignInButton: "Accedi con Cloudflare",
    pickBrainLedeOne:
      "Imposta una nuova password su questo, oppure torna indietro e scegline un altro.",
    pickBrainLedeMany: "Scegli quello di cui hai perso la password.",
    addressTitle: "Qual è l'indirizzo del tuo Second Brain?",
    addressLede:
      "Non l'abbiamo trovato in quello spazio. Inserisci l'indirizzo e " +
      "imposteremo una nuova password: non serve quella attuale.",
    addressLedeManual:
      "Inserisci l'indirizzo del Second Brain a cui vuoi dare una nuova " +
      "password: non serve quella attuale.",
    pickTitle: "Scegli una nuova password",
    pickLede:
      "Questa sostituisce la vecchia. Cloudflare non potrà più mostrartela, e " +
      "nemmeno noi: conservane una copia tua.",
    generatedNote:
      "Ne abbiamo generata una robusta per te. Scrivici sopra se preferisci " +
      "sceglierne una tua.",
    pickNotice:
      "La vecchia password smette di funzionare nel momento in cui questa entra in vigore.",
    saveTitle: "Salvala da qualche parte",
    saveLede:
      "Una volta impostata, niente in questa app né su Cloudflare te la mostrerà " +
      "di nuovo. Resta visibile in questa finestra finché non la chiudi; dopo, " +
      "ti servirà la copia che hai conservato.",
    passwordLabel: "La tua nuova password",
    saveAdvice:
      "Un gestore password è il posto giusto. Se la tieni altrove, tienila dove " +
      "terresti la chiave di tutto ciò che hai scritto.",
    saveConfirm: "L'ho salvata: cambia la password",
    saveBack: "Scegline un'altra",
    progressTitle: "Cambio della password",
    progressLede: "Ci vogliono fino a un paio di minuti. Lascia aperta questa finestra.",
    stepSend: "Impostazione della nuova password",
    stepConfirm: "Attesa che il tuo Second Brain la accetti",
    stepLocal: "Salvataggio su questo computer",
    doneTitle: "La tua password è stata cambiata",
    doneTitleLost: "Sei di nuovo dentro",
    doneLede:
      "Questo computer sta già usando la nuova password. I tuoi ricordi, il tuo " +
      "indirizzo e tutto ciò che hai collegato non sono cambiati.",
    doneNeedsHead: "Che cosa chiederà la nuova password",
    doneNeeds1: "Gli altri tuoi computer, la prossima volta che ci apri Second Brain.",
    doneNeeds2:
      "L'estensione del browser e il plugin di Obsidian, su questo computer come " +
      "su qualsiasi altro. Ognuno conserva la propria copia e questa modifica " +
      "non li raggiunge.",
    doneNeeds3: "Il comando brain nel terminale di qualsiasi altro computer.",
    doneNeeds4: "Le schede del browser in cui hai aperto la dashboard direttamente.",
    doneKeptHead: "Che cosa resta collegato",
    doneKept:
      "Gli strumenti AI che hai collegato accedendo tramite il tuo link di " +
      "connessione restano collegati e continuano a funzionare. Al momento del " +
      "collegamento ognuno ha ricevuto un accesso proprio, separato dalla tua " +
      "password, quindi cambiarla non li tocca. Ciò che invece hai collegato " +
      "incollando la password si trova nell'elenco qui sopra: chiederà quella " +
      "nuova.",
    // "averla vista" softened EN's "may have had it": vedere una password legge
    // come un'occhiata alle spalle, averla è ciò che la rende pericolosa - e
    // questa è l'unica riga rivolta a chi ha subito una fuga di dati.
    doneLeak:
      "Se hai cambiato la password perché qualcun altro potrebbe averla avuta, " +
      "quelle connessioni sono l'unica cosa che questa operazione non ha chiuso. " +
      "Scollegarle fa sì che ogni strumento chieda di essere collegato di nuovo.",
    doneDisconnectButton: "Scollega gli strumenti AI…",
    doneShow: "Mostra la mia nuova password",
    doneHide: "Nascondila",
    failNotSentTitle: "Non è cambiato nulla",
    failNotSentBody:
      "La nuova password non è mai arrivata al tuo Second Brain, quindi la " +
      "vecchia funziona ancora e tutto è rimasto com'era. Riprovare è sicuro.",
    failNotSentLabel: "La password che hai scelto non è in uso",
    failDetail: "Cosa è andato storto: {detail}",
    failUnsureTitle: "La tua nuova password potrebbe essere già attiva",
    failUnsureBody:
      "La modifica è stata inviata al tuo Second Brain, ma non è arrivata " +
      "conferma in tempo, quindi non possiamo dirti quale password sia in uso. " +
      "Salva quella qui sotto prima di fare qualsiasi altra cosa: potrebbe essere " +
      "quella che funziona adesso.",
    failUnsureRetry:
      "Riprova. Impostare la stessa password una seconda volta non cambia nulla " +
      "se era già passata, e completa l'operazione se non lo era: in entrambi i " +
      "casi saprai come stanno le cose.",
    failUnsureFootnote:
      "Questo computer non è ancora stato aggiornato, quindi potrebbe chiederti " +
      "una password. Se succede, usa quella qui sopra.",
    failUnsureLeave: "Lascia perdere per ora",
    recheckButton: "Controlla di nuovo",
    recheckConfirmed:
      "Il tuo Second Brain risponde alla nuova password, quindi quella parte è " +
      "fatta. Questo computer non l'ha ancora salvata: riprova per completare " +
      "l'operazione, e sul tuo Second Brain non cambierà nulla.",
    recheckUnconfirmed:
      "Il tuo Second Brain non risponde ancora alla nuova password. Forse serve " +
      "ancora un momento, oppure la modifica non è arrivata: riprovare chiarisce " +
      "la situazione in entrambi i casi.",
    recheckUnreachable:
      "Non siamo riusciti a raggiungere il tuo Second Brain per chiederglielo, " +
      "quindi questo non chiarisce nulla in un senso o nell'altro: la modifica " +
      "potrebbe essere comunque passata. Controlla di nuovo tra un momento, " +
      "oppure passa direttamente a riprovare il cambio.",
    failLocalTitle: "La password è stata cambiata, ma non salvata su questo computer",
    failLocalTitlePartial:
      "La password è stata cambiata, ma su questo computer qualcosa ha ancora la vecchia",
    failLocalBody:
      "Il tuo Second Brain sta usando la nuova password. Questo computer non è " +
      "riuscito a memorizzarla, quindi non potrà aprire il tuo Second Brain " +
      "finché non ti ricolleghi con quella nuova: salvala ora, se non l'hai già " +
      "fatto.",
    failLocalCli:
      "Il comando brain nel terminale usa ancora la vecchia password. Esegui " +
      "brain setup per puntarlo a quella nuova.",
    failLocalDashboard:
      "La finestra di Second Brain già aperta usa ancora la vecchia password. " +
      "Chiudila e riaprila.",
    failLocalReconnect: "Ricollega questo computer",
    leaveWarn:
      "Questa è l'ultima schermata che mostra questa password. Se non l'hai " +
      "ancora messa al sicuro, fallo adesso.",
    leaveConfirm: "L'ho salvata: esci",
    leaveKeep: "Resta qui",
  },
  passwordChangedElsewhere: {
    title: "La tua password è stata cambiata su un altro computer",
    lede:
      "Il tuo Second Brain ha una nuova password, quindi quella salvata su questo " +
      "computer non lo apre più. Non è andato perso nulla e non è stato " +
      "cancellato nulla: a questo computer serve solo quella nuova.",
    body:
      "La trovi dove l'hai salvata quando l'hai cambiata. È lo stesso Second " +
      "Brain, allo stesso indirizzo.",
    findAgain: "Trova un Second Brain diverso",
    findAgainHint:
      "Accede a Cloudflare e lo cerca, nel caso tu stia collegando un Second " +
      "Brain diverso.",
    // "non sei stato tu" era l'unico partecipio al maschile singolare rivolto
    // all'utente in tutto il catalogo: ovunque altrove l'accordo è con un
    // oggetto, mai con chi legge.
    footnote:
      "Non hai quella nuova, o non l'hai cambiata tu? Scegliendo una nuova " +
      "password, la vecchia viene chiusa definitivamente.",
  },
  cloudflare: {
    title: "Crea o collega il tuo account Cloudflare",
    lede:
      "Cloudflare ospiterà questo nuovo Second Brain in un account che controlli. Accedi a un account Cloudflare esistente oppure creane uno gratuito nella finestra del browser che si apre.",
    signIn: "Apri Cloudflare per creare il mio Second Brain",
    footnote: "Cloudflare gestisce l'accesso. Questa app non vede mai la tua password Cloudflare.",
    waitingTitle: "Completa l'accesso nel browser",
    waitingLede:
      "Completa l'accesso o la creazione dell'account nella finestra del browser. Quando hai finito, torna qui.",
    watchingSignIn: "In attesa del completamento dell'accesso a Cloudflare",
    pickerTitle: "Scegli un account Cloudflare",
    pickerLede: "Scegli l'account che possiederà e ospiterà questo Second Brain.",
  },
  guard: {
    existingBrainTitle: "Abbiamo trovato il tuo Second Brain esistente",
    existingBrainConnect: "Collegati",
    conflictTitle: "Questo nome è già in uso",
    conflictChooseAnother: "Scegli un altro account",
    unfinishedTitle: "Configurazione non terminata",
    unfinishedLede:
      "Questo account Cloudflare ha ancora lo spazio di memoria di una configurazione non terminata. Completa la configurazione usando lo spazio rimasto.",
    unfinishedFindLede:
      "La configurazione sembra incompleta. Lo spazio di memoria è ancora in questo account, ma manca il Second Brain. Completa la configurazione usando lo spazio rimasto.",
    unfinishedFinish: "Completa la configurazione",
    unfinishedTeam:
      "Questo spazio sembra appartenere a un Second Brain di team. Da qui non è possibile completare la configurazione, così l'accesso del team resta invariato.",
    unfinishedBlocked:
      "Questo spazio non sembra un Second Brain che possiamo completare. Non è stato modificato nulla.",
    unfinishedMemories: "Sono stati trovati dati esistenti. Non è stato modificato nulla.",
    unfinishedMemoriesNext:
      "Scegli un altro account Cloudflare. Se quei dati non ti servono più, rimuovi second-brain-db, second-brain-oauth e second-brain-vectors nella dashboard di Cloudflare, poi riprova.",
  },
  progress: {
    title: "Creazione del Second Brain",
    lede: "Di solito richiede qualche minuto. Tieni aperta questa finestra mentre creiamo il tuo Second Brain; ti mostreremo ogni passaggio quando termina.",
    stepSpace: "Preparazione dell'account Cloudflare",
    stepMemory: "Creazione dello spazio di memoria sicuro",
    stepRecall: "Preparazione della ricerca delle tue memorie",
    stepFinish: "Controlli finali",
    stepInProgress: "in corso",
    stepDone: "completato",
    stepFailed: "fallito",
  },
  tools: {
    title: "Collega app AI",
    lede: "Collega ora le app AI che usi, oppure salta questo passaggio e aggiungile più tardi. Ogni app collegata può usare lo stesso Second Brain.",
    autoSetup: "Aggiunge automaticamente all'app i dettagli di connessione di questo computer.",
    notOnComputer: "Non installato su questo computer. Puoi collegarlo più tardi da Connessioni.",
    doneRestart: "Fatto. Riavvia lo strumento per usare il Second Brain.",
    cliSub: "Facoltativo: permette a script e strumenti per sviluppatori su questo computer di usare il tuo Second Brain.",
    setupCli: "Configura CLI",
    settingUp: "Configurazione…",
    cliDone: "Fatto. È installata e pronta da usare.",
    cliOtherBrain:
      "La CLI di Second Brain su questo computer è configurata per un altro Second Brain ({host}). Vuoi passare a questo?",
    cliOtherBrainHooks: "Anche il salvataggio automatico delle sessioni su questo computer userà questo Second Brain.",
    cliSwitch: "Passa a questo",
    cliKeep: "Mantieni quello attuale",
    cliKept: "Lasciato com'era. La CLI usa ancora l'altro Second Brain.",
    installing: "Installazione…",
    installed: "Installato ✓",
    cliDoneHere:
      "Fatto. È installata nella cartella dell'app Second Brain: {location}. Nient'altro su questo computer è stato modificato.",
    cliInstalling: "Installazione in corso… può volerci un minuto.",
    cliOffline:
      "I dettagli di connessione sono stati salvati, ma il download non è terminato. Controlla la connessione a internet e riprova.",
    cliNeedsMac:
      "I dettagli di connessione sono stati salvati. Per installarla serve macOS 13.5 o successivo, quindi non è stata installata su questo Mac. Il tuo Second Brain funziona comunque nell'app.",
    cliNeedsLinux:
      "I dettagli di connessione sono stati salvati. Per installarla serve una versione di Linux più recente di quella di questo computer, quindi non è stata installata. Il tuo Second Brain funziona comunque nell'app.",
    cliCantRun:
      "I dettagli di connessione sono stati salvati. Non può funzionare su questo computer, quindi non è stata installata. Il tuo Second Brain funziona comunque nell'app.",
    cliFailed:
      "I dettagli di connessione sono stati salvati, ma questa volta non è stato possibile installarla. Il tuo Second Brain funziona comunque nell'app. Riprova.",
    notAvailable: "Non disponibile",
    pasteInSettings: "Copia il link e incollalo nei connettori nelle impostazioni.",
    claudeCode: "Claude Code",
    cursor: "Cursor",
    devin: "Devin",
    codex: "Codex CLI",
    opencode: "OpenCode",
    saveSessions: "Salva automaticamente le mie sessioni",
    saveSessionsHint:
      "Quando colleghi un'app qui sotto, all'inizio di ogni sessione recupera dal tuo Second Brain quello che le serve e alla fine salva un breve riepilogo. In questo modo il testo delle tue conversazioni viene inviato al tuo Second Brain.",
    saveSessionsDownload: "La prima volta, Collega scarica un componente necessario, una volta sola (circa {mb} MB).",
    saveSessionsNeedsMac: "Il salvataggio automatico delle sessioni richiede macOS 13.5 o successivo, quindi su questo Mac è disattivato. Tutto il resto funziona.",
    saveSessionsNeedsLinux: "Il salvataggio automatico delle sessioni richiede una versione di Linux più recente di quella di questo computer, quindi è disattivato. Tutto il resto funziona.",
    saveSessionsCantRun: "Il salvataggio automatico delle sessioni non può funzionare su questo computer, quindi è disattivato. Tutto il resto funziona.",
    runtimeSettingUp: "Configurazione in corso… (una volta sola, circa {mb} MB)",
    runtimeProgress: "Configurazione in corso… {percent}% (una volta sola, circa {mb} MB)",
    doneWithHooks: "Fatto. Riavvia lo strumento. Recupererà il tuo contesto all'inizio di ogni sessione e salverà la sessione alla fine.",
    hooksOffline:
      "Collegato. Il salvataggio automatico richiede un download una tantum che non è stato completato. Controlla la connessione a Internet e fai clic su Collega di nuovo.",
    hooksNeedsNewerMac:
      "Collegato. Il salvataggio automatico delle sessioni richiede macOS 13.5 o successivo, quindi non è stato attivato. Tutto il resto funziona.",
    hooksNeedsNewerLinux:
      "Collegato. Il salvataggio automatico delle sessioni richiede una versione di Linux più recente di quella di questo computer, quindi non è stato attivato. Tutto il resto funziona.",
    hooksCantRun:
      "Collegato. Il salvataggio automatico delle sessioni non può funzionare su questo computer, quindi non è stato attivato. Tutto il resto funziona.",
    hooksFailed: "Collegato, ma questa volta non è stato possibile configurare il salvataggio automatico. Fai clic su Collega di nuovo per riprovare.",
    hooksNeedsAttention:
      "Collegato. Il salvataggio automatico non è stato attivato: uno dei file di impostazioni di questo strumento contiene qualcosa che l'app non può modificare in sicurezza, quindi è rimasto esattamente com'era. Tutto il resto funziona.",
    hooksOtherBrain:
      "Collegato. Il salvataggio automatico non è stato attivato: questo computer salva già le sessioni in un altro Second Brain, e quell'impostazione è rimasta com'era. Per usare invece questo Second Brain, fai clic su Configura CLI nella riga Second Brain CLI, scegli Passa a questo, poi fai di nuovo clic su Collega qui.",
    connectAgain: "Collega di nuovo",
    cliTitle: "Second Brain CLI",
    chatgpt: "ChatGPT",
    claudeWeb: "Claude (web e desktop)",
  },
  details: {
    title: "Connessioni",
    lede:
      "Da qui colleghi le cose al tuo Second Brain. " +
      "Le memorie vivono nella dashboard, che si apre in una finestra dedicata.",
    notSetupTitle: "Non ancora configurato",
    notSetupLede: "Prima completa la creazione o il collegamento del tuo Second Brain. I dettagli di connessione appariranno qui al termine della configurazione.",
    addressLabel: "Indirizzo del Second Brain",
    addressDesc: "La dashboard web privata e dove collegi nuovi strumenti. Salvalo.",
    mcpLabel: "Link di connessione (per strumenti AI)",
    mcpDesc: "Incollalo in qualsiasi strumento AI che supporta i connettori.",
    passwordLabel: "La tua password",
    passwordDesc:
      "È la chiave del tuo Second Brain. Qui non viene mostrata, ma questo " +
      "computer ne conserva una copia: nel suo archivio sicuro e, se hai " +
      "configurato il comando brain, nel file di impostazioni di quel comando. " +
      "Cloudflare invece non può rileggerla in alcun modo. Se ne vuoi una " +
      "diversa, puoi impostarla ora.",
    passwordButton: "Cambia la password",
    disconnectLabel: "Scollega i tuoi strumenti AI",
    disconnectDesc:
      "Gli strumenti AI che hanno effettuato l'accesso tramite il tuo link di " +
      "connessione hanno ricevuto ognuno un accesso proprio, separato dalla tua " +
      "password. Questa azione li chiude tutti insieme. Ciò che invece hai " +
      "collegato incollando la password non viene toccato: quelle connessioni si " +
      "chiudono cambiando la password. I tuoi ricordi e la tua password restano " +
      "come sono.",
    disconnectButton: "Scollega gli strumenti AI…",
    disconnectConfirmDesc:
      "Ogni strumento AI che ha effettuato l'accesso tramite il tuo link di " +
      "connessione, su questo computer e su qualsiasi altro, andrà collegato " +
      "di nuovo, e ognuno ti chiederà la password quando lo farai.",
    disconnectConfirm: "Sì, scollegali tutti",
    disconnectKeep: "Lasciali collegati",
    disconnectWorking: "Scollegamento…",
    // Non "Scollegati.": in apertura di frase si legge prima come imperativo
    // riflessivo - "scollegati tu" - invece che come participio.
    disconnectDone:
      "Connessioni chiuse. Ogni strumento chiederà di essere collegato di nuovo " +
      "la prossima volta che lo usi.",
    disconnectDoneNone:
      "Nessuno strumento aveva effettuato l'accesso tramite il tuo link di " +
      "connessione, quindi qui non c'era nulla da chiudere. Gli strumenti che " +
      "usano la tua password non sono interessati: quelle connessioni si " +
      "chiudono cambiando la password.",
    disconnectFailed:
      "Non è stato possibile chiudere alcune connessioni alle app AI. Quelle già chiuse restano chiuse. Riprova per chiudere quelle rimanenti.",
    connectToolsTitle: "Collega i tuoi strumenti AI",
    connectToolsDesc:
      "Gli strumenti su questo computer si collegano con un clic. Per gli altri, " +
      "incolla il link di connessione nelle impostazioni del connettore. " +
      "chiederà la password la prima volta.",
    integrationsTitle: "Integrazioni",
    integrationsDesc: "Importa note e pagine dagli strumenti che già usi.",
    navConnection: "Connessione",
    navTools: "Strumenti AI",
    navIntegrations: "Integrazioni",
    navComputer: "Questo computer",
    updateLabel: "È disponibile un nuovo Second Brain ({version})",
    updateDesc:
      "Aggiorna per le ultime novità. Memorie, password e strumenti collegati restano.",
    updateDescOther:
      "Chi ha creato questo brain deve aggiornarlo: l'aggiornamento avviene nel " +
      "suo account Cloudflare, quindi non è un'operazione che questo computer " +
      "può fare. Nel frattempo nulla di ciò che hai salvato viene toccato.",
    updateDescLegacy:
      "Questo brain usa una versione più vecchia, che non sa ancora dire a " +
      "questa app chi sei: per questo l'aggiornamento viene proposto a " +
      "chiunque apra questa finestra. Viene eseguito solo nell'account " +
      "Cloudflare in cui il brain è stato creato. Se non è il tuo, si ferma e " +
      "te lo dice. Basta un aggiornamento perché il brain sappia rispondere, e " +
      "questa nota sparisce.",
    updateButton: "Aggiorna il Second Brain",
    allSetTitle: "Il tuo Second Brain è pronto",
    allSetLede: "Salva questi due link se prevedi di collegare altri dispositivi o app AI. Li potrai trovare anche più tardi in questa app, in Connessioni.",
    allSetTeamLede:
      "Salva questi due link, poi invita il tuo team dalla dashboard. Ogni persona riceve il proprio token di accesso.",
    teamCardLabel: "Il Second Brain del tuo team",
    teamCardBody:
      "Hai configurato questo team. Apri la dashboard e scegli Team per invitare persone. Ognuna riceve un token di accesso separato. I loro ricordi privati restano privati; i ricordi che scelgono di condividere sono visibili al team.",
    teamCardBodyAdmin:
      "Puoi invitare persone dalla sezione Team della dashboard. Solo la persona che ha originariamente configurato questo Second Brain può cambiarne la password, perché si trova nel suo account Cloudflare.",
    teamCardBodyMember:
      "Sei collegato come membro del team. I tuoi ricordi personali restano privati. I ricordi che scegli di condividere possono essere trovati da tutte le persone del team. Se questo token smette di funzionare, chiedi a un amministratore del team di emetterne uno nuovo.",
    openDashboard: "Apri la dashboard del mio Second Brain",
    starOnGitHub: "Metti una stella su GitHub",
  },
  integrations: {
    extensionTitle: "Estensione browser",
    extensionSub: "Salva pagine e evidenziazioni. Inserisci indirizzo e password nella configurazione.",
    getExtension: "Ottieni l'estensione",
    obsidianTitle: "Sincronizzazione Obsidian",
    obsidianSub: "Allinea il vault Obsidian con il Second Brain.",
    openObsidian: "Apri in Obsidian",
    getPlugin: "Ottieni il plugin",
    connectedPlain: "Collegato.",
    connectedTo: "Collegato a {workspace}.",
    syncNow: "Sincronizza ora",
    syncing: "Sincronizzazione…",
    manage: "Gestisci",
    setUp: "Configura",
    appsTitle: "App",
    back: "Tutte le integrazioni",
    categoryKnowledge: "Conoscenza",
    categoryCalendar: "Calendari",
    categoryEmail: "Email",
    categoryOther: "Altro",
  },
  logout: {
    button: "Esci da questo computer",
    confirm: "Sì, esci",
    keep: "Resta connesso",
    desc:
      "Puoi ricollegarti con l'indirizzo e la password oppure, per un Second Brain di team, con il token di accesso che ti è stato fornito.",
  },
  workerUpdate: {
    title: "Aggiorna il Second Brain",
    ledeWithVersion:
      "È disponibile una nuova versione ({version}). " +
      "I tuoi ricordi, la password e gli strumenti collegati restano. Nulla viene resettato.",
    ledeGeneric:
      "È disponibile una nuova versione del Second Brain. " +
      "I tuoi ricordi, la password e gli strumenti collegati restano. Nulla viene resettato.",
    notice: "Accederai a Cloudflare una volta per autorizzare l'aggiornamento. Circa un minuto.",
    signInUpdate: "Accedi e aggiorna",
    waitingLede:
      "Completa l'accesso a Cloudflare nel browser aperto, poi torna qui.",
    updatingTitle: "Aggiornamento del Second Brain",
    updatingLede: "Di solito ci vuole un minuto. Tieni aperta questa finestra mentre l'aggiornamento termina.",
    stepMemory: "Aggiornamento deposito memorie",
    stepRecall: "Aggiornamento richiamo intelligente",
    stepFinish: "Completamento",
    doneTitle: "Second Brain aggiornato",
    doneLede:
      "Tutto è all'ultima versione. I tuoi ricordi, la password e gli strumenti collegati non sono cambiati.",
    whatsNew: {
      title: "Novità della versione 4.0",
      undo: "Ogni modifica a un ricordo viene ora conservata, così puoi annullarla, da te o chiedendolo alla tua IA.",
      trash: "I ricordi dimenticati restano nel cestino per 14 giorni prima di essere eliminati definitivamente.",
      notRecorded: "Le modifiche fatte prima di questo aggiornamento non sono state registrate, quindi l'annullamento parte da oggi.",
    },
    doneMajorLine: "I ricordi dimenticati restano ora nel cestino per {days} giorni, e le modifiche si possono annullare da ora in poi.",
  },
  email: {
    subject: "Dettagli del tuo Second Brain",
    bodyAddress: "Indirizzo Second Brain (dashboard privata):",
    bodyMcp: "Link di connessione (incolla negli strumenti AI con connettori):",
  },
  mascot: {
    dismiss: "Chiudi",
    welcome: {
      intro: "Ciao, sono Ridge, memoria extra, al tuo servizio. Scegli una porta qui sotto.",
      guard: "Hai già un brain? Quel pulsante è per te. Uno nuovo qui potrebbe romperne la password.",
    },
    password: {
      intro: "Almeno dodici caratteri, poi dritto in un gestore password.",
      breached: "Questa è già trapelata, si rimedia facile. Provane un'altra, o falla generare a me.",
    },
    cloudflare: {
      why: "L'unico account vero che ti serve: Cloudflare, gratis, davvero tuo.",
      waiting: "Prenditi il tuo tempo nel browser, ti aspetto qui.",
      pickerWhy: "Ci sono più account qui, scegli con cura: la creazione parte lì per davvero.",
    },
    progress: {
      intro: "Sto creando il tuo spazio, l'unico passaggio in cui puoi finalmente aspettare.",
    },
    tools: {
      intro: "Hai Claude Code o Cursor? Un clic li collega. Altrimenti, basta un link.",
    },
    details: {
      allSetSolo: "Sei pronto. Salva questi due link, li ritrovi in Connessioni.",
      allSetTeam: "Il brain del team è pronto. Prendi i link, invita il team dalla scheda Team quando vuoi.",
      allSetMember: "Sei dentro. Le tue memorie restano private finché non scegli di condividerle.",
    },
    connect: {
      fork: "È tuo? Accedi con Cloudflare qui sotto e lo troviamo. Sei stato invitato? Usa il token.",
    },
    discover: {
      searching: "Frugo nel tuo account Cloudflare in cerca di qualcosa a forma di brain.",
    },
    brainPicker: {
      one: "Trovato uno, è questo? Se no, l'opzione manuale è proprio qui sotto.",
      many: "Ne sono comparsi diversi, l'indirizzo li distingue.",
    },
    unlock: {
      hint: "La tua password va qui, o il token d'invito, se entri in un team.",
    },
    manualEntry: {
      combined: "Incolla l'indirizzo esatto. Hai anche un token? Va nel campo password qui sotto.",
      insecureHttp: "Questo è http, non https: refuso facile. Aggiungi la \"s\" e sei pronto a continuare.",
    },
    existingTeam: {
      repeatQuestion: "La rivedi? Forse hai risposto altrove, non è ancora arrivato a questo brain.",
    },
    rotation: {
      intro: "Non hai perso nulla, una password nuova ti fa rientrare subito. Da qui in poi taccio.",
    },
    error: {
      provisioningHonest: "Ops, fermato a metà: alcune parti potrebbero esistere. Riprova; dashboard se si ripete.",
      wrongCredentialMemberAware:
        "Non corrisponde: token vecchio o refuso? Con un token, salta il reset e chiedi al tuo admin.",
      cfSignIn: "Cloudflare ha detto no, proviamo ad accedere di nuovo. Non è stato toccato nulla.",
      discoverFailed: "La ricerca automatica non ha trovato nulla, il campo manuale qui sotto va benissimo.",
      rotateNotSent: "Niente è cambiato, la vecchia password funziona ancora. Riprova pure.",
      rotateUnsure:
        "Inviata, ma il tuo brain non ha confermato in tempo. Salva la password mostrata, riprovare è sicuro.",
      rotateBlocked: "Una ricostruzione tiene occupato il brain, dagli una spinta in Impostazioni avanzate.",
      rotateLocal: "Il tuo brain ha già la nuova password, questo computer deve solo recuperare terreno.",
      staleLocal: "Il tuo brain ha una password nuova da altrove. Nulla si è rotto, serve solo qui.",
      disconnectPartial: "Alcune non si sono chiuse, ma quelle chiuse restano chiuse. Riprova per il resto.",
      clipboard: "La copia non è andata, stavolta seleziona il testo e prendilo a mano.",
    },
  },
};
